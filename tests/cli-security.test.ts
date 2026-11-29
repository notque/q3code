import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { ServerEvent } from "@q3code/contracts";
import { afterEach, describe, expect, it } from "vitest";
import {
  FallbackBackend,
  LoopbackSecurityError,
  Q3LocalServer,
  WsClient as WebSocket,
  assertLoopbackHost,
  isAllowedLoopbackHostHeader,
} from "../apps/cli/src/index.js";

interface RawHttpResult {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

function rawHttpRequest(options: {
  port: number;
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: string;
}): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (options.body) {
      req.write(options.body);
    }
    req.end();
  });
}

function expectWsRejected(url: string, headers?: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { headers });
    ws.on("open", () => {
      ws.close();
      reject(new Error("Expected WebSocket upgrade to be rejected"));
    });
    ws.on("unexpected-response", (_req, res) => {
      resolve(res.statusCode ?? 0);
    });
    ws.on("error", () => {
      // Wait for unexpected-response when server writes HTTP status line.
    });
  });
}

describe("CLI loopback server security", () => {
  const servers: Q3LocalServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const srv = servers.pop();
      await srv?.stop();
    }
  });

  it("hard-rejects 0.0.0.0, ::, ::0, and any non-loopback host immediately", () => {
    expect(assertLoopbackHost("127.0.0.1")).toBe("127.0.0.1");
    expect(assertLoopbackHost("localhost")).toBe("localhost");

    for (const badHost of ["0.0.0.0", "::", "::0", "192.168.1.10", "10.0.0.5", "example.com", ""]) {
      expect(() => assertLoopbackHost(badHost)).toThrowError(LoopbackSecurityError);
      expect(() => new Q3LocalServer({ host: badHost })).toThrowError(LoopbackSecurityError);
    }
  });

  it("returns 401 for missing or wrong bearer token on HTTP RPC and WebSocket upgrade", async () => {
    const server = new Q3LocalServer({ host: "127.0.0.1", port: 0 });
    servers.push(server);
    const addr = await server.start();
    const port = addr.port as number;

    const missingToken = await rawHttpRequest({
      port,
      method: "POST",
      path: "/api/rpc",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: "1", method: "health.get" }),
    });
    expect(missingToken.statusCode).toBe(401);

    const wrongToken = await rawHttpRequest({
      port,
      method: "POST",
      path: "/api/rpc",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer deadbeef",
      },
      body: JSON.stringify({ id: "2", method: "health.get" }),
    });
    expect(wrongToken.statusCode).toBe(401);

    const wsMissingStatus = await expectWsRejected(addr.wsUrl);
    expect(wsMissingStatus).toBe(401);

    const wsWrongStatus = await expectWsRejected(`${addr.wsUrl}?token=wrong`);
    expect(wsWrongStatus).toBe(401);
  });

  it("rejects evil Origin and DNS-rebinding Host headers with 403 on HTTP and WebSocket", async () => {
    const server = new Q3LocalServer({ host: "127.0.0.1", port: 0 });
    servers.push(server);
    const addr = await server.start();
    const port = addr.port as number;

    // Evil Origin on HTTP RPC
    const evilOriginHttp = await rawHttpRequest({
      port,
      method: "POST",
      path: "/api/rpc",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${addr.token}`,
        Origin: "https://evil.example",
      },
      body: JSON.stringify({ id: "3", method: "health.get" }),
    });
    expect(evilOriginHttp.statusCode).toBe(403);

    // DNS-rebinding Host on HTTP RPC
    const evilHostHttp = await rawHttpRequest({
      port,
      method: "POST",
      path: "/api/rpc",
      headers: {
        Host: "evil.example",
        "Content-Type": "application/json",
        Authorization: `Bearer ${addr.token}`,
      },
      body: JSON.stringify({ id: "4", method: "health.get" }),
    });
    expect(evilHostHttp.statusCode).toBe(403);

    // Evil Origin on WebSocket upgrade
    const evilOriginWs = await expectWsRejected(`${addr.wsUrl}?token=${addr.token}`, {
      Origin: "https://evil.example",
    });
    expect(evilOriginWs).toBe(403);

    // DNS-rebinding Host on WebSocket upgrade
    const evilHostWs = await expectWsRejected(`${addr.wsUrl}?token=${addr.token}`, {
      Host: "evil.example",
    });
    expect(evilHostWs).toBe(403);
  });

  it("sends hardened CSP with default-src 'none', frame-src 'none', object-src 'none', and zero external origins", async () => {
    const server = new Q3LocalServer({ host: "127.0.0.1", port: 0 });
    servers.push(server);
    const addr = await server.start();
    const port = addr.port as number;

    const indexRes = await rawHttpRequest({
      port,
      method: "GET",
      path: "/",
    });
    expect(indexRes.statusCode).toBe(200);

    const csp = String(indexRes.headers["content-security-policy"] ?? "");
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain(`http://127.0.0.1:${port}`);
    expect(csp).toContain(`ws://127.0.0.1:${port}`);
    expect(csp).toContain(`http://localhost:${port}`);
    expect(csp).toContain(`ws://localhost:${port}`);
    expect(csp).not.toMatch(/https?:\/\/(?!127\.0\.0\.1|localhost)/i);
    expect(indexRes.headers["x-content-type-options"]).toBe("nosniff");
    expect(indexRes.headers["referrer-policy"]).toBe("no-referrer");
  });

  it("enforces strict Host port matching, safe token validation, and staticDir realpath symlink containment", async () => {
    // Strict Host port check
    expect(isAllowedLoopbackHostHeader("127.0.0.1:4319", 4319)).toBe(true);
    expect(isAllowedLoopbackHostHeader("localhost:4319", 4319)).toBe(true);
    expect(isAllowedLoopbackHostHeader("127.0.0.1", 4319)).toBe(false);
    expect(isAllowedLoopbackHostHeader("localhost", 4319)).toBe(false);
    expect(isAllowedLoopbackHostHeader("127.0.0.1", 80)).toBe(true);

    // Reject unsafe custom tokens that could break HTML meta attribute
    expect(() => new Q3LocalServer({ token: 'bad"token><script>' })).toThrowError(
      LoopbackSecurityError,
    );

    // Reject symlinks escaping staticDir with 403
    const tmpBase = await fs.mkdtemp(path.join(os.tmpdir(), "q3-static-sec-"));
    const staticDir = path.join(tmpBase, "public");
    const secretFile = path.join(tmpBase, "secret.txt");
    await fs.mkdir(staticDir, { recursive: true });
    await fs.writeFile(secretFile, "TOP_SECRET", "utf8");
    await fs.symlink(secretFile, path.join(staticDir, "leak.txt"));

    const server = new Q3LocalServer({
      host: "127.0.0.1",
      port: 0,
      staticDir,
    });
    servers.push(server);
    try {
      const addr = await server.start();
      const port = addr.port as number;
      const res = await rawHttpRequest({
        port,
        method: "GET",
        path: "/leak.txt",
      });
      expect(res.statusCode).toBe(403);
      expect(res.body).not.toContain("TOP_SECRET");
    } finally {
      await fs.rm(tmpBase, { recursive: true, force: true });
    }
  });

  it("supports valid loopback RPC and live WebSocket event streaming end-to-end", async () => {
    const backend = new FallbackBackend({ version: "0.1.0" });
    const server = new Q3LocalServer({
      host: "127.0.0.1",
      port: 0,
      backend,
    });
    servers.push(server);
    const addr = await server.start();
    const port = addr.port as number;

    const rpcRes = await rawHttpRequest({
      port,
      method: "POST",
      path: "/api/rpc",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${addr.token}`,
        Origin: `http://127.0.0.1:${port}`,
      },
      body: JSON.stringify({ id: "rpc-ok", method: "projects.list" }),
    });
    expect(rpcRes.statusCode).toBe(200);
    expect(JSON.parse(rpcRes.body)).toEqual({
      id: "rpc-ok",
      ok: true,
      result: [],
    });

    const eventPromise = new Promise<ServerEvent>((resolve, reject) => {
      const ws = new WebSocket(addr.wsUrl, {
        headers: {
          Authorization: `Bearer ${addr.token}`,
          Origin: `http://127.0.0.1:${port}`,
        },
      });
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new Error("Timed out waiting for WS event"));
      }, 3000);

      ws.on("open", () => {
        backend.emitEvent({
          type: "turn.delta",
          threadId: "t-1",
          runId: "r-1",
          itemId: "i-1",
          delta: "hello",
        });
      });

      ws.on("message", (data) => {
        clearTimeout(timer);
        const parsed = JSON.parse(data.toString("utf8")) as ServerEvent;
        ws.close();
        resolve(parsed);
      });

      ws.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const evt = await eventPromise;
    expect(evt).toEqual({
      type: "turn.delta",
      threadId: "t-1",
      runId: "r-1",
      itemId: "i-1",
      delta: "hello",
    });

    await backend.close();
  });
});
