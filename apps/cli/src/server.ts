import { existsSync } from "node:fs";
import { chmod, readFile, realpath, stat, unlink } from "node:fs/promises";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, extname, isAbsolute, normalize, relative, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import type { HealthSnapshot, IpcRequest, IpcResponse, ServerEvent } from "@q3code/contracts";
import { type WebSocket, WebSocketServer } from "ws";
import { type BackendDispatcher, createDefaultBackend } from "./backend.js";
import {
  type AllowedLoopbackHost,
  LoopbackSecurityError,
  applySecurityHeaders,
  assertLoopbackHost,
  buildLocalCsp,
  extractBearerToken,
  generateSessionToken,
  isAllowedLoopbackHostHeader,
  isAllowedLoopbackOrigin,
  verifyBearerToken,
} from "./security.js";

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024; // 2 MB

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

export interface Q3LocalServerOptions {
  host?: string;
  port?: number;
  socketPath?: string;
  token?: string;
  staticDir?: string;
  backend?: BackendDispatcher;
  dataDir?: string;
  maxBodyBytes?: number;
  requireWsOrigin?: boolean;
}

export interface Q3ServerAddress {
  host: AllowedLoopbackHost;
  port?: number;
  socketPath?: string;
  url: string;
  wsUrl: string;
  token: string;
}

export interface LocalHealthResponse extends HealthSnapshot {
  localOnly: true;
  remoteAccess: false;
  telemetry: false;
}

function getDefaultStaticDir(): string {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(currentDir, "../../../packages/ui/dist"),
    resolve(currentDir, "../../../../packages/ui/dist"),
    resolve(process.cwd(), "packages/ui/dist"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0] ?? resolve(currentDir, "../../../packages/ui/dist");
}

function writeJson(res: ServerResponse, statusCode: number, payload: unknown, csp: string): void {
  applySecurityHeaders(res, csp);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

function writeHttpRejection(socket: Duplex, statusCode: number, reason: string): void {
  socket.write(
    `HTTP/1.1 ${statusCode} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
  );
  socket.destroy();
}

function isValidIpcRequest(value: unknown): value is IpcRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "string" &&
    record.id.length > 0 &&
    typeof record.method === "string" &&
    record.method.length > 0
  );
}

const SAFE_TOKEN_PATTERN = /^[A-Za-z0-9._-]+$/;

function escapeHtmlAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function injectMetaToken(html: string, token: string): string {
  const safeToken = escapeHtmlAttr(token);
  const metaTag = `<meta name="q3-token" content="${safeToken}">`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, `<head$1>\n\t\t${metaTag}`);
  }
  return `${metaTag}\n${html}`;
}

function buildFallbackIndexHtml(authenticatedToken?: string): string {
  const meta = authenticatedToken
    ? `\n\t\t<meta name="q3-token" content="${escapeHtmlAttr(authenticatedToken)}">`
    : "";
  return `<!doctype html>
<html lang="en">
\t<head>
\t\t<meta charset="utf-8">${meta}
\t\t<title>q3code</title>
\t</head>
\t<body>
\t\t<div id="root">q3code local server running</div>
\t</body>
</html>
`;
}

export class Q3LocalServer {
  private readonly host: AllowedLoopbackHost;
  private readonly requestedPort: number;
  private readonly socketPath?: string;
  private readonly token: string;
  private readonly staticDir: string;
  private readonly maxBodyBytes: number;
  private readonly requireWsOrigin: boolean;
  private readonly dataDir?: string;

  private backend: BackendDispatcher | null;
  private ownsBackend = false;
  private server: Server | null = null;
  private wss: WebSocketServer | null = null;
  private readonly wsClients = new Set<WebSocket>();
  private unsubscribeEvents: (() => void) | null = null;
  private boundPort: number | undefined;
  private started = false;

  constructor(options: Q3LocalServerOptions = {}) {
    this.host = assertLoopbackHost(options.host ?? "127.0.0.1");
    this.requestedPort = options.port ?? 0;
    this.socketPath = options.socketPath;
    const token = options.token ?? generateSessionToken();
    if (!SAFE_TOKEN_PATTERN.test(token)) {
      throw new LoopbackSecurityError(
        "INVALID_TOKEN",
        "Session token must match /^[A-Za-z0-9._-]+$/",
      );
    }
    this.token = token;
    this.staticDir = resolve(options.staticDir ?? getDefaultStaticDir());
    this.backend = options.backend ?? null;
    this.dataDir = options.dataDir;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.requireWsOrigin = options.requireWsOrigin ?? false;
  }

  get sessionToken(): string {
    return this.token;
  }

  get port(): number | undefined {
    return this.boundPort;
  }

  get csp(): string {
    return buildLocalCsp(this.boundPort);
  }

  async start(): Promise<Q3ServerAddress> {
    if (this.started) {
      return this.getAddress();
    }

    // Re-assert loopback invariant before binding.
    assertLoopbackHost(this.host);

    if (!this.backend) {
      this.backend = await createDefaultBackend({ dataDir: this.dataDir });
      this.ownsBackend = true;
    }

    const wss = new WebSocketServer({ noServer: true });
    this.wss = wss;

    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    this.server = server;

    server.on("upgrade", (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });

    this.unsubscribeEvents = this.backend.onEvent((event: ServerEvent) => {
      this.broadcastEvent(event);
    });

    if (this.socketPath) {
      await this.listenUnixSocket(server, this.socketPath);
    } else {
      await this.listenLoopbackTcp(server, this.host, this.requestedPort);
    }

    this.started = true;
    return this.getAddress();
  }

  async stop(): Promise<void> {
    if (!this.started && !this.server) {
      return;
    }
    this.started = false;

    if (this.unsubscribeEvents) {
      this.unsubscribeEvents();
      this.unsubscribeEvents = null;
    }

    for (const client of this.wsClients) {
      try {
        client.terminate();
      } catch {
        // Ignore errors during teardown.
      }
    }
    this.wsClients.clear();

    if (this.wss) {
      const wss = this.wss;
      this.wss = null;
      await new Promise<void>((resolveClose) => {
        wss.close(() => resolveClose());
      });
    }

    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolveClose) => {
        srv.close(() => resolveClose());
      });
    }

    if (this.socketPath) {
      try {
        await unlink(this.socketPath);
      } catch {
        // Socket file may already be removed.
      }
    }

    if (this.ownsBackend && this.backend?.close) {
      await this.backend.close();
    }
    if (this.ownsBackend) {
      this.backend = null;
      this.ownsBackend = false;
    }

    this.boundPort = undefined;
  }

  getAddress(): Q3ServerAddress {
    if (this.socketPath) {
      return {
        host: this.host,
        socketPath: this.socketPath,
        url: `unix://${this.socketPath}`,
        wsUrl: `ws+unix://${this.socketPath}:/api/events`,
        token: this.token,
      };
    }
    const port = this.boundPort ?? this.requestedPort;
    return {
      host: this.host,
      port,
      url: `http://${this.host}:${port}`,
      wsUrl: `ws://${this.host}:${port}/api/events`,
      token: this.token,
    };
  }

  private async listenLoopbackTcp(
    server: Server,
    host: AllowedLoopbackHost,
    port: number,
  ): Promise<void> {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        rejectListen(err);
      };
      const onListening = () => {
        server.off("error", onError);
        const addr = server.address() as AddressInfo | null;
        if (!addr || typeof addr === "string") {
          rejectListen(new Error("Failed to determine bound TCP port"));
          return;
        }
        this.boundPort = addr.port;
        resolveListen();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });
  }

  private async listenUnixSocket(server: Server, socketPath: string): Promise<void> {
    try {
      await unlink(socketPath);
    } catch {
      // No stale socket present.
    }
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        rejectListen(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolveListen();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(socketPath);
    });
    await chmod(socketPath, 0o600);
  }

  private broadcastEvent(event: ServerEvent): void {
    if (this.wsClients.size === 0) {
      return;
    }
    const payload = JSON.stringify(event);
    for (const client of this.wsClients) {
      if (client.readyState === client.OPEN) {
        client.send(payload);
      }
    }
  }

  private parseRequestUrl(req: IncomingMessage): URL | null {
    try {
      const base = this.boundPort ? `http://${this.host}:${this.boundPort}` : `http://${this.host}`;
      return new URL(req.url ?? "/", base);
    } catch {
      return null;
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!this.wss) {
      writeHttpRejection(socket, 503, "Service Unavailable");
      return;
    }

    if (!isAllowedLoopbackHostHeader(req.headers.host, this.boundPort)) {
      writeHttpRejection(socket, 403, "Forbidden");
      return;
    }

    const originHeader = Array.isArray(req.headers.origin)
      ? req.headers.origin[0]
      : req.headers.origin;
    if (
      !isAllowedLoopbackOrigin(originHeader, this.boundPort, {
        requireOrigin: this.requireWsOrigin,
      })
    ) {
      writeHttpRejection(socket, 403, "Forbidden");
      return;
    }

    const parsedUrl = this.parseRequestUrl(req);
    if (!parsedUrl || (parsedUrl.pathname !== "/api/events" && parsedUrl.pathname !== "/ws")) {
      writeHttpRejection(socket, 404, "Not Found");
      return;
    }

    const headerToken = extractBearerToken(req.headers.authorization);
    const queryToken = parsedUrl.searchParams.get("token");
    const candidateToken = headerToken ?? queryToken;
    if (!verifyBearerToken(this.token, candidateToken)) {
      writeHttpRejection(socket, 401, "Unauthorized");
      return;
    }

    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.wsClients.add(ws);
      ws.on("close", () => {
        this.wsClients.delete(ws);
      });
      ws.on("error", () => {
        this.wsClients.delete(ws);
      });
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const csp = this.csp;

    if (!isAllowedLoopbackHostHeader(req.headers.host, this.boundPort)) {
      writeJson(res, 403, { error: "Forbidden: invalid Host header" }, csp);
      return;
    }

    const originHeader = Array.isArray(req.headers.origin)
      ? req.headers.origin[0]
      : req.headers.origin;
    if (!isAllowedLoopbackOrigin(originHeader, this.boundPort)) {
      writeJson(res, 403, { error: "Forbidden: invalid Origin header" }, csp);
      return;
    }

    const parsedUrl = this.parseRequestUrl(req);
    if (!parsedUrl) {
      writeJson(res, 400, { error: "Bad Request" }, csp);
      return;
    }

    const method = (req.method ?? "GET").toUpperCase();
    const pathname = parsedUrl.pathname;

    if (method === "GET" && pathname === "/api/health") {
      await this.handleHealth(res, csp);
      return;
    }

    if (method === "POST" && (pathname === "/api/rpc" || pathname === "/api/ipc")) {
      await this.handleRpc(req, res, csp);
      return;
    }

    if (method === "GET" || method === "HEAD") {
      await this.handleStatic(req, res, parsedUrl, csp, method === "HEAD");
      return;
    }

    writeJson(res, 405, { error: "Method Not Allowed" }, csp);
  }

  private async handleHealth(res: ServerResponse, csp: string): Promise<void> {
    const baseHealth: HealthSnapshot = this.backend?.getHealth
      ? await this.backend.getHealth()
      : {
          status: "ok",
          version: "0.1.0",
          uptimeSeconds: 0,
          dbReady: true,
          providers: [],
          activeRuns: 0,
          activeTerminals: 0,
          timestamp: new Date().toISOString(),
        };

    const payload: LocalHealthResponse = {
      ...baseHealth,
      localOnly: true,
      remoteAccess: false,
      telemetry: false,
    };

    writeJson(res, 200, payload, csp);
  }

  private async handleRpc(req: IncomingMessage, res: ServerResponse, csp: string): Promise<void> {
    const bearer = extractBearerToken(req.headers.authorization);
    if (!verifyBearerToken(this.token, bearer)) {
      writeJson(res, 401, { error: "Unauthorized" }, csp);
      return;
    }

    let rawBody: string;
    try {
      rawBody = await this.readBodyWithLimit(req, this.maxBodyBytes);
    } catch (err) {
      const code = err instanceof Error && err.message === "BODY_TOO_LARGE" ? 413 : 400;
      writeJson(
        res,
        code,
        {
          error:
            code === 413
              ? `Payload exceeds ${this.maxBodyBytes} byte limit`
              : "Failed to read request body",
        },
        csp,
      );
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      writeJson(res, 400, { error: "Invalid JSON payload" }, csp);
      return;
    }

    if (!isValidIpcRequest(parsed)) {
      writeJson(res, 400, { error: "Invalid IPC request: requires non-empty id and method" }, csp);
      return;
    }

    if (!this.backend) {
      const response: IpcResponse = {
        id: parsed.id,
        ok: false,
        error: {
          code: "BACKEND_UNAVAILABLE",
          message: "Backend dispatcher is not initialized",
        },
      };
      writeJson(res, 503, response, csp);
      return;
    }

    try {
      const response = await this.backend.dispatch(parsed);
      writeJson(res, 200, response, csp);
    } catch (err) {
      const response: IpcResponse = {
        id: parsed.id,
        ok: false,
        error: {
          code: "INTERNAL_ERROR",
          message: err instanceof Error ? err.message : String(err),
        },
      };
      writeJson(res, 500, response, csp);
    }
  }

  private readBodyWithLimit(req: IncomingMessage, maxBytes: number): Promise<string> {
    return new Promise<string>((resolveBody, rejectBody) => {
      const chunks: Buffer[] = [];
      let total = 0;
      let settled = false;

      req.on("data", (chunk: Buffer) => {
        if (settled) {
          return;
        }
        total += chunk.length;
        if (total > maxBytes) {
          settled = true;
          req.resume();
          rejectBody(new Error("BODY_TOO_LARGE"));
          return;
        }
        chunks.push(chunk);
      });

      req.on("end", () => {
        if (settled) {
          return;
        }
        settled = true;
        resolveBody(Buffer.concat(chunks).toString("utf8"));
      });

      req.on("error", (err) => {
        if (settled) {
          return;
        }
        settled = true;
        rejectBody(err);
      });
    });
  }

  private async handleStatic(
    req: IncomingMessage,
    res: ServerResponse,
    parsedUrl: URL,
    csp: string,
    headOnly: boolean,
  ): Promise<void> {
    let decodedPath: string;
    try {
      decodedPath = decodeURIComponent(parsedUrl.pathname);
    } catch {
      writeJson(res, 400, { error: "Malformed URI" }, csp);
      return;
    }

    if (decodedPath.includes("\0")) {
      writeJson(res, 400, { error: "Invalid path" }, csp);
      return;
    }

    const relativePath = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
    const normalized = normalize(relativePath);
    const candidatePath = resolve(this.staticDir, normalized);

    if (candidatePath !== this.staticDir && !candidatePath.startsWith(`${this.staticDir}/`)) {
      writeJson(res, 403, { error: "Forbidden" }, csp);
      return;
    }

    const isIndex =
      decodedPath === "/" ||
      normalized === "index.html" ||
      candidatePath === resolve(this.staticDir, "index.html");

    const headerToken = extractBearerToken(req.headers.authorization);
    const queryToken = parsedUrl.searchParams.get("token");
    const authenticated = verifyBearerToken(this.token, headerToken ?? queryToken);

    try {
      const realStaticDir = await realpath(this.staticDir);
      const realCandidate = await realpath(candidatePath);
      const rel = relative(realStaticDir, realCandidate);
      if (rel.startsWith("..") || isAbsolute(rel)) {
        writeJson(res, 403, { error: "Forbidden" }, csp);
        return;
      }

      const fileStats = await stat(realCandidate);
      if (!fileStats.isFile()) {
        throw new Error("NOT_A_FILE");
      }
      const ext = extname(realCandidate).toLowerCase();
      const contentType = MIME_TYPES[ext] ?? "application/octet-stream";

      applySecurityHeaders(res, csp);
      res.statusCode = 200;
      res.setHeader("Content-Type", contentType);

      if (isIndex) {
        res.setHeader("Cache-Control", "no-store");
        const html = await readFile(realCandidate, "utf8");
        const body = authenticated ? injectMetaToken(html, this.token) : html;
        res.end(headOnly ? undefined : body);
        return;
      }

      const content = await readFile(realCandidate);
      res.end(headOnly ? undefined : content);
    } catch {
      if (isIndex) {
        applySecurityHeaders(res, csp);
        res.statusCode = 200;
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        res.setHeader("Cache-Control", "no-store");
        const html = buildFallbackIndexHtml(authenticated ? this.token : undefined);
        res.end(headOnly ? undefined : html);
        return;
      }
      writeJson(res, 404, { error: "Not Found" }, csp);
    }
  }
}
