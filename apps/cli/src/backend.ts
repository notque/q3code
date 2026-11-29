import { EventEmitter } from "node:events";
import type { HealthSnapshot, IpcRequest, IpcResponse, ServerEvent } from "@q3code/contracts";
import { createQ3Backend } from "@q3code/core";
import { ProviderRegistry } from "@q3code/providers";

export interface BackendDispatcher {
  dispatch(request: IpcRequest): Promise<IpcResponse>;
  onEvent(listener: (event: ServerEvent) => void): () => void;
  getHealth?(): Promise<HealthSnapshot> | HealthSnapshot;
  close?(): Promise<void> | void;
}

export interface DefaultBackendOptions {
  dataDir?: string;
  version?: string;
}

export type BackendFactory = (
  options?: DefaultBackendOptions,
) => Promise<BackendDispatcher> | BackendDispatcher;

let registeredBackendFactory: BackendFactory | null = null;

/**
 * Registers a custom backend factory override.
 */
export function registerDefaultBackendFactory(factory: BackendFactory | null): void {
  registeredBackendFactory = factory;
}

export function createDefaultProviderRegistry(): ProviderRegistry {
  const registry = new ProviderRegistry();
  const now = new Date().toISOString();

  registry.registerInstance({
    id: "claude-code",
    name: "Claude Code",
    driver: "claude-code",
    defaultPermissionMode: "ask",
    enabled: true,
    createdAt: now,
    updatedAt: now,
  });

  registry.registerInstance({
    id: "codex",
    name: "Codex",
    driver: "codex",
    defaultPermissionMode: "ask",
    enabled: true,
    createdAt: now,
    updatedAt: now,
  });

  registry.registerInstance({
    id: "local-acp",
    name: "Local ACP",
    driver: "local-acp",
    defaultPermissionMode: "ask",
    enabled: true,
    createdAt: now,
    updatedAt: now,
  });

  registry.registerInstance({
    id: "mock",
    name: "Mock Driver",
    driver: "mock",
    defaultPermissionMode: "ask",
    enabled: true,
    createdAt: now,
    updatedAt: now,
  });

  return registry;
}

export class FallbackBackend implements BackendDispatcher {
  private readonly emitter = new EventEmitter();
  private readonly startedAtMs = Date.now();
  private readonly version: string;

  constructor(options: DefaultBackendOptions = {}) {
    this.version = options.version ?? "0.1.0";
  }

  getHealth(): HealthSnapshot {
    return {
      status: "ok",
      version: this.version,
      uptimeSeconds: Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000)),
      dbReady: true,
      providers: [],
      activeRuns: 0,
      activeTerminals: 0,
      timestamp: new Date().toISOString(),
    };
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
    switch (request.method) {
      case "health.get":
        return {
          id: request.id,
          ok: true,
          result: this.getHealth(),
        };
      case "projects.list":
      case "threads.list":
      case "providers.list":
      case "runs.list":
      case "turns.list":
      case "checkpoints.list":
      case "reviewComments.list":
        return {
          id: request.id,
          ok: true,
          result: [],
        };
      default:
        return {
          id: request.id,
          ok: false,
          error: {
            code: "METHOD_NOT_WIRED",
            message: `Method "${request.method}" is not wired in the fallback backend`,
          },
        };
    }
  }

  async close(): Promise<void> {
    this.emitter.removeAllListeners();
  }
}

export async function createDefaultBackend(
  options: DefaultBackendOptions = {},
): Promise<BackendDispatcher> {
  if (registeredBackendFactory) {
    return await registeredBackendFactory(options);
  }
  return await createQ3Backend({
    dataDir: options.dataDir,
    version: options.version,
    providers: createDefaultProviderRegistry(),
  });
}
