import type { IpcRequest, IpcResponse, ServerEvent } from "@q3code/contracts";

export type TransportMode = "desktop-port" | "loopback-http" | "mock";

export interface Q3Client {
  readonly transportMode: TransportMode;
  request<T = unknown>(req: IpcRequest): Promise<IpcResponse<T>>;
  subscribe(listener: (ev: ServerEvent) => void): () => void;
  dispose(): void;
}

export interface Q3DesktopBridge {
  getPort?: () => Promise<MessagePort>;
  onPort?: (callback: (port: MessagePort) => void) => () => void;
  request?: <T = unknown>(req: IpcRequest) => Promise<IpcResponse<T>>;
  sendRequest?: <T = unknown>(req: IpcRequest) => Promise<IpcResponse<T>>;
  subscribe?: (listener: (ev: ServerEvent) => void) => () => void;
  onEvent?: (listener: (ev: ServerEvent) => void) => () => void;
}

declare global {
  interface Window {
    q3DesktopBridge?: Q3DesktopBridge;
  }
}

let requestCounter = 0;

export function createRequestId(prefix = "req"): string {
  requestCounter += 1;
  return `${prefix}-${Date.now().toString(36)}-${requestCounter.toString(36)}`;
}

/**
 * Extracts the per-launch loopback bearer token from either a `<meta name="q3-token">`
 * element or a `#token=...` URL hash fragment. If found in the URL hash, immediately
 * strips the token via `history.replaceState` so it never lingers in browser history.
 */
export function extractAndClearLoopbackToken(): string | null {
  if (typeof document !== "undefined") {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="q3-token"]');
    const metaToken = meta?.content?.trim();
    if (metaToken) {
      return metaToken;
    }
  }

  if (typeof window === "undefined") {
    return null;
  }

  const rawHash = window.location.hash;
  if (!rawHash || rawHash.length <= 1) {
    return null;
  }

  const hashParams = new URLSearchParams(rawHash.slice(1));
  const hashToken = hashParams.get("token")?.trim() ?? null;
  if (!hashToken) {
    return null;
  }

  hashParams.delete("token");
  const remaining = hashParams.toString();
  const nextUrl = `${window.location.pathname}${window.location.search}${remaining ? `#${remaining}` : ""}`;
  try {
    window.history.replaceState(null, "", nextUrl);
  } catch {
    // Ignore history API restrictions in sandboxed environments
  }
  return hashToken;
}

function isIpcResponse(value: unknown): value is IpcResponse {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof (value as { id: unknown }).id === "string" &&
    "ok" in value &&
    typeof (value as { ok: unknown }).ok === "boolean"
  );
}

function isServerEvent(value: unknown): value is ServerEvent {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof (value as { type: unknown }).type === "string"
  );
}

interface PendingCall {
  resolve: (response: IpcResponse) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class DesktopPortClient implements Q3Client {
  readonly transportMode: TransportMode = "desktop-port";
  private readonly bridge: Q3DesktopBridge;
  private readonly listeners = new Set<(ev: ServerEvent) => void>();
  private readonly pending = new Map<string, PendingCall>();
  private port: MessagePort | null = null;
  private portPromise: Promise<MessagePort | null> | null = null;
  private unsubscribeBridgeEvents: (() => void) | null = null;
  private unsubscribeBridgePort: (() => void) | null = null;
  private disposed = false;

  constructor(bridge: Q3DesktopBridge) {
    this.bridge = bridge;
    if (bridge.onPort) {
      this.unsubscribeBridgePort = bridge.onPort((incomingPort) => {
        this.attachPort(incomingPort);
      });
    }
    const subscribeFn = bridge.subscribe ?? bridge.onEvent;
    if (subscribeFn) {
      this.unsubscribeBridgeEvents = subscribeFn((ev) => {
        this.emit(ev);
      });
    }
  }

  private attachPort(port: MessagePort): void {
    if (this.disposed) {
      port.close();
      return;
    }
    if (this.port && this.port !== port) {
      this.port.close();
    }
    this.port = port;
    port.onmessage = (event: MessageEvent<unknown>) => {
      this.handlePortMessage(event.data);
    };
    port.start?.();
  }

  private handlePortMessage(payload: unknown): void {
    if (
      typeof payload === "object" &&
      payload !== null &&
      "kind" in payload &&
      (payload as { kind: unknown }).kind === "rpc.response" &&
      "response" in payload &&
      isIpcResponse((payload as { response: unknown }).response)
    ) {
      const response = (payload as { response: IpcResponse }).response;
      const entry = this.pending.get(response.id);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(response.id);
        entry.resolve(response);
      }
      return;
    }
    if (isIpcResponse(payload)) {
      const entry = this.pending.get(payload.id);
      if (entry) {
        clearTimeout(entry.timer);
        this.pending.delete(payload.id);
        entry.resolve(payload);
      }
      return;
    }
    if (
      typeof payload === "object" &&
      payload !== null &&
      "event" in payload &&
      isServerEvent((payload as { event: unknown }).event)
    ) {
      this.emit((payload as { event: ServerEvent }).event);
      return;
    }
    if (isServerEvent(payload)) {
      this.emit(payload);
    }
  }

  private async ensurePort(): Promise<MessagePort | null> {
    if (this.port) {
      return this.port;
    }
    if (!this.bridge.getPort) {
      return null;
    }
    if (!this.portPromise) {
      this.portPromise = this.bridge
        .getPort()
        .then((acquired) => {
          this.attachPort(acquired);
          return acquired;
        })
        .catch(() => null);
    }
    return this.portPromise;
  }

  async request<T = unknown>(req: IpcRequest): Promise<IpcResponse<T>> {
    if (this.disposed) {
      return {
        id: req.id,
        ok: false,
        error: {
          code: "CLIENT_DISPOSED",
          message: "Desktop IPC client is disposed",
        },
      };
    }

    const port = await this.ensurePort();
    if (port) {
      return new Promise<IpcResponse<T>>((resolve) => {
        const timer = setTimeout(() => {
          this.pending.delete(req.id);
          resolve({
            id: req.id,
            ok: false,
            error: {
              code: "IPC_TIMEOUT",
              message: `IPC request ${req.method} timed out`,
            },
          });
        }, 30_000);

        this.pending.set(req.id, {
          resolve: resolve as (response: IpcResponse) => void,
          timer,
        });
        port.postMessage(req);
      });
    }

    const requestFn = this.bridge.request ?? this.bridge.sendRequest;
    if (requestFn) {
      return requestFn<T>(req);
    }

    return {
      id: req.id,
      ok: false,
      error: {
        code: "DESKTOP_BRIDGE_UNAVAILABLE",
        message: "Desktop MessagePort is not connected",
      },
    };
  }

  subscribe(listener: (ev: ServerEvent) => void): () => void {
    this.listeners.add(listener);
    void this.ensurePort();
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(ev: ServerEvent): void {
    for (const listener of this.listeners) {
      listener(ev);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer);
      entry.resolve({
        id,
        ok: false,
        error: {
          code: "CLIENT_DISPOSED",
          message: "Desktop IPC client disposed",
        },
      });
    }
    this.pending.clear();
    this.listeners.clear();
    this.unsubscribeBridgeEvents?.();
    this.unsubscribeBridgePort?.();
    this.port?.close();
    this.port = null;
  }
}

export interface LoopbackClientOptions {
  baseUrl?: string;
  token?: string | null;
}

export class LoopbackHttpClient implements Q3Client {
  readonly transportMode: TransportMode = "loopback-http";
  private readonly baseUrl: string;
  private readonly token: string | null;
  private readonly listeners = new Set<(ev: ServerEvent) => void>();
  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private disposed = false;

  constructor(options: LoopbackClientOptions = {}) {
    this.token = options.token !== undefined ? options.token : extractAndClearLoopbackToken();
    if (options.baseUrl) {
      this.baseUrl = options.baseUrl.replace(/\/$/, "");
    } else if (typeof window !== "undefined" && window.location.origin !== "null") {
      this.baseUrl = window.location.origin;
    } else {
      this.baseUrl = "http://127.0.0.1:4319";
    }
  }

  async request<T = unknown>(req: IpcRequest): Promise<IpcResponse<T>> {
    if (this.disposed) {
      return {
        id: req.id,
        ok: false,
        error: {
          code: "CLIENT_DISPOSED",
          message: "Loopback HTTP client is disposed",
        },
      };
    }

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.token) {
      headers.Authorization = `Bearer ${this.token}`;
    }

    try {
      const response = await fetch(`${this.baseUrl}/api/rpc`, {
        method: "POST",
        headers,
        body: JSON.stringify(req),
      });

      if (!response.ok) {
        return {
          id: req.id,
          ok: false,
          error: {
            code: `HTTP_${response.status}`,
            message: `Local server returned HTTP ${response.status}`,
          },
        };
      }

      const json = (await response.json()) as IpcResponse<T>;
      return json;
    } catch (err) {
      return {
        id: req.id,
        ok: false,
        error: {
          code: "NETWORK_ERROR",
          message: err instanceof Error ? err.message : "Failed to reach local server",
        },
      };
    }
  }

  subscribe(listener: (ev: ServerEvent) => void): () => void {
    this.listeners.add(listener);
    this.ensureSocket();
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.closeSocket();
      }
    };
  }

  private buildWsUrl(): string {
    const wsBase = this.baseUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:");
    const url = new URL(`${wsBase}/api/events`);
    if (this.token) {
      url.searchParams.set("token", this.token);
    }
    return url.toString();
  }

  private ensureSocket(): void {
    if (this.disposed || this.socket || typeof WebSocket === "undefined") {
      return;
    }
    try {
      const ws = new WebSocket(this.buildWsUrl());
      this.socket = ws;

      ws.onopen = () => {
        this.reconnectAttempt = 0;
      };

      ws.onmessage = (event: MessageEvent<unknown>) => {
        if (typeof event.data !== "string") {
          return;
        }
        try {
          const parsed: unknown = JSON.parse(event.data);
          if (isServerEvent(parsed)) {
            for (const listener of this.listeners) {
              listener(parsed);
            }
          }
        } catch {
          // Ignore malformed frames
        }
      };

      ws.onclose = () => {
        if (this.socket === ws) {
          this.socket = null;
        }
        if (!this.disposed && this.listeners.size > 0) {
          this.scheduleReconnect();
        }
      };

      ws.onerror = () => {
        ws.close();
      };
    } catch {
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.disposed) {
      return;
    }
    const delayMs = Math.min(5000, 300 * 2 ** this.reconnectAttempt);
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.ensureSocket();
    }, delayMs);
  }

  private closeSocket(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      const ws = this.socket;
      this.socket = null;
      ws.close();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.closeSocket();
  }
}

export function createQ3Client(options?: LoopbackClientOptions): Q3Client {
  if (typeof window !== "undefined" && window.q3DesktopBridge) {
    return new DesktopPortClient(window.q3DesktopBridge);
  }
  return new LoopbackHttpClient(options);
}
