import { EventEmitter } from "node:events";
import type { HealthSnapshot, IpcRequest, IpcResponse, ServerEvent } from "@q3code/contracts";
import { createQ3Backend } from "@q3code/core";
import { ProviderRegistry } from "@q3code/providers";
import type { MessagePortLike } from "./electron-types.js";

export interface UtilityBackendDispatcher {
  dispatch(request: IpcRequest): Promise<IpcResponse>;
  onEvent(listener: (event: ServerEvent) => void): () => void;
  close?(): Promise<void> | void;
}

export type UtilityPortInboundMessage = { kind: "rpc.request"; request: IpcRequest } | IpcRequest;

export type UtilityPortOutboundMessage =
  | { kind: "rpc.response"; response: IpcResponse }
  | { kind: "server.event"; event: ServerEvent };

export interface UtilityBackendFactoryOptions {
  dataDir?: string;
  version?: string;
}

export type UtilityBackendFactory = (
  options?: UtilityBackendFactoryOptions,
) => Promise<UtilityBackendDispatcher> | UtilityBackendDispatcher;

let registeredUtilityBackendFactory: UtilityBackendFactory | null = null;

/**
 * Registers the Phase C integration backend factory for the Electron utilityProcess.
 */
export function registerUtilityBackendFactory(factory: UtilityBackendFactory | null): void {
  registeredUtilityBackendFactory = factory;
}

export class UtilityFallbackBackend implements UtilityBackendDispatcher {
  private readonly emitter = new EventEmitter();
  private readonly startedAtMs = Date.now();
  private readonly version: string;

  constructor(options: UtilityBackendFactoryOptions = {}) {
    this.version = options.version ?? "0.1.0";
  }

  emitEvent(event: ServerEvent): void {
    this.emitter.emit("event", event);
  }

  onEvent(listener: (event: ServerEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => {
      this.emitter.off("event", listener);
    };
  }

  async dispatch(request: IpcRequest): Promise<IpcResponse> {
    if (request.method === "health.get") {
      const health: HealthSnapshot = {
        status: "ok",
        version: this.version,
        uptimeSeconds: Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000)),
        dbReady: true,
        providers: [],
        activeRuns: 0,
        activeTerminals: 0,
        timestamp: new Date().toISOString(),
      };
      return {
        id: request.id,
        ok: true,
        result: health,
      };
    }

    return {
      id: request.id,
      ok: false,
      error: {
        code: "METHOD_NOT_WIRED",
        message: `Method "${request.method}" is not wired in the fallback utility backend`,
      },
    };
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}

function createDesktopProviderRegistry(): ProviderRegistry {
  const registry = new ProviderRegistry();
  const now = new Date().toISOString();
  for (const entry of [
    { id: "claude-code", name: "Claude Code", driver: "claude-code" as const },
    { id: "codex", name: "Codex", driver: "codex" as const },
    { id: "local-acp", name: "Local ACP", driver: "local-acp" as const },
    { id: "mock", name: "Mock Driver", driver: "mock" as const },
  ]) {
    registry.registerInstance({
      id: entry.id,
      name: entry.name,
      driver: entry.driver,
      defaultPermissionMode: "ask",
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });
  }
  return registry;
}

export async function createDefaultUtilityBackend(
  options: UtilityBackendFactoryOptions = {},
): Promise<UtilityBackendDispatcher> {
  if (registeredUtilityBackendFactory) {
    return await registeredUtilityBackendFactory(options);
  }
  return await createQ3Backend({
    dataDir: options.dataDir,
    version: options.version,
    providers: createDesktopProviderRegistry(),
  });
}

function unwrapPortData(dataOrEvent: unknown): unknown {
  if (
    dataOrEvent &&
    typeof dataOrEvent === "object" &&
    "data" in dataOrEvent &&
    Object.keys(dataOrEvent as Record<string, unknown>).length <= 3
  ) {
    return (dataOrEvent as { data: unknown }).data;
  }
  return dataOrEvent;
}

function extractIpcRequest(payload: unknown): IpcRequest | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const record = payload as Record<string, unknown>;
  if (record.kind === "rpc.request" && record.request && typeof record.request === "object") {
    const inner = record.request as Record<string, unknown>;
    if (typeof inner.id === "string" && typeof inner.method === "string") {
      return inner as unknown as IpcRequest;
    }
    return null;
  }
  if (typeof record.id === "string" && typeof record.method === "string") {
    return record as unknown as IpcRequest;
  }
  return null;
}

/**
 * Attaches a MessagePort to a UtilityBackendDispatcher so IpcRequest -> IpcResponse
 * and ServerEvent streams run directly between renderer and utilityProcess with zero TCP ports.
 */
export function attachUtilityPort(
  port: MessagePortLike,
  backend: UtilityBackendDispatcher,
): () => void {
  const handleMessage = (raw: unknown) => {
    const payload = unwrapPortData(raw);
    const request = extractIpcRequest(payload);
    if (!request) {
      return;
    }
    void backend
      .dispatch(request)
      .then((response) => {
        const outbound: UtilityPortOutboundMessage = {
          kind: "rpc.response",
          response,
        };
        port.postMessage(outbound);
      })
      .catch((err: unknown) => {
        const outbound: UtilityPortOutboundMessage = {
          kind: "rpc.response",
          response: {
            id: request.id,
            ok: false,
            error: {
              code: "INTERNAL_ERROR",
              message: err instanceof Error ? err.message : String(err),
            },
          },
        };
        port.postMessage(outbound);
      });
  };

  if (port.on) {
    port.on("message", handleMessage);
  } else if (port.addEventListener) {
    port.addEventListener("message", handleMessage);
  }

  const unsubscribe = backend.onEvent((event: ServerEvent) => {
    const outbound: UtilityPortOutboundMessage = {
      kind: "server.event",
      event,
    };
    port.postMessage(outbound);
  });

  port.start?.();

  return () => {
    unsubscribe();
    if (port.off) {
      port.off("message", handleMessage);
    } else if (port.removeEventListener) {
      port.removeEventListener("message", handleMessage);
    }
    port.close?.();
  };
}

export interface ParentPortLike {
  on(
    event: "message",
    listener: (event: { data?: unknown; ports?: MessagePortLike[] }) => void,
  ): unknown;
}

/**
 * Entrypoint for Electron's `utilityProcess` worker.
 * Receives transferred MessagePorts from the main process and binds them to the backend.
 */
export async function startUtilityProcessWorker(
  parentPort: ParentPortLike,
  options: UtilityBackendFactoryOptions & {
    backend?: UtilityBackendDispatcher;
  } = {},
): Promise<{ dispose: () => Promise<void> }> {
  const backend = options.backend ?? (await createDefaultUtilityBackend(options));
  const disposers = new Set<() => void>();

  parentPort.on("message", (event) => {
    const transferred = event.ports?.[0];
    if (!transferred) {
      return;
    }
    const disposePort = attachUtilityPort(transferred, backend);
    disposers.add(disposePort);
  });

  return {
    dispose: async () => {
      for (const disposePort of disposers) {
        disposePort();
      }
      disposers.clear();
      await backend.close?.();
    },
  };
}
