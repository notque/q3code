import type { IpcRequest, IpcResponse, ServerEvent } from "@q3code/contracts";
import type { ContextBridgeLike, IpcRendererLike, MessagePortLike } from "./electron-types.js";
import { isAllowedExternalUrl } from "./security.js";
import type { UtilityPortOutboundMessage } from "./utility-worker.js";

export const IPC_CHANNEL_PORT = "q3:port";
export const IPC_CHANNEL_OPEN_EXTERNAL = "q3:open-external";
export const IPC_CHANNEL_PICK_DIRECTORY = "q3:pick-directory";

export interface Q3DesktopBridge {
  sendRequest<T = unknown>(request: IpcRequest): Promise<IpcResponse<T>>;
  request<T = unknown>(request: IpcRequest): Promise<IpcResponse<T>>;
  onEvent(listener: (event: ServerEvent) => void): () => void;
  subscribe(listener: (event: ServerEvent) => void): () => void;
  openExternal(url: string): Promise<boolean>;
  pickDirectory(): Promise<string | null>;
  isPortReady(): boolean;
}

interface PendingRpc {
  resolve: (response: IpcResponse) => void;
  reject: (error: Error) => void;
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

/**
 * Creates the minimal preload bridge backed by a transferred MessagePort
 * connecting the sandboxed renderer directly to the utilityProcess backend.
 */
export function createPreloadBridge(
  ipcRenderer: IpcRendererLike,
  initialPort?: MessagePortLike,
): Q3DesktopBridge {
  let activePort: MessagePortLike | null = null;
  const pending = new Map<string, PendingRpc>();
  const eventListeners = new Set<(event: ServerEvent) => void>();

  const bindPort = (port: MessagePortLike) => {
    activePort = port;
    const onMessage = (raw: unknown) => {
      const payload = unwrapPortData(raw) as UtilityPortOutboundMessage | null;
      if (!payload || typeof payload !== "object") {
        return;
      }
      if (payload.kind === "rpc.response" && payload.response) {
        const entry = pending.get(payload.response.id);
        if (entry) {
          pending.delete(payload.response.id);
          entry.resolve(payload.response);
        }
        return;
      }
      if (payload.kind === "server.event" && payload.event) {
        for (const listener of eventListeners) {
          listener(payload.event);
        }
      }
    };

    if (port.on) {
      port.on("message", onMessage);
    } else if (port.addEventListener) {
      port.addEventListener("message", onMessage);
    }
    port.start?.();
  };

  if (initialPort) {
    bindPort(initialPort);
  }

  ipcRenderer.on(IPC_CHANNEL_PORT, (event) => {
    const transferred = event.ports?.[0];
    if (transferred) {
      bindPort(transferred);
    }
  });

  const sendRequest = <T = unknown>(request: IpcRequest): Promise<IpcResponse<T>> => {
    if (!activePort) {
      return Promise.reject(new Error("Desktop MessagePort is not connected to utilityProcess"));
    }
    return new Promise<IpcResponse<T>>((resolve, reject) => {
      pending.set(request.id, {
        resolve: resolve as (response: IpcResponse) => void,
        reject,
      });
      activePort?.postMessage({
        kind: "rpc.request",
        request,
      });
    });
  };

  const onEvent = (listener: (event: ServerEvent) => void): (() => void) => {
    eventListeners.add(listener);
    return () => {
      eventListeners.delete(listener);
    };
  };

  return {
    isPortReady(): boolean {
      return activePort !== null;
    },

    sendRequest,
    request: sendRequest,
    onEvent,
    subscribe: onEvent,

    async openExternal(url: string): Promise<boolean> {
      if (!isAllowedExternalUrl(url)) {
        return false;
      }
      const result = await ipcRenderer.invoke(IPC_CHANNEL_OPEN_EXTERNAL, url);
      return Boolean(result);
    },

    async pickDirectory(): Promise<string | null> {
      const result = await ipcRenderer.invoke(IPC_CHANNEL_PICK_DIRECTORY);
      return typeof result === "string" && result.length > 0 ? result : null;
    },
  };
}

/**
 * Exposes `window.q3DesktopBridge` into the isolated renderer world via Electron contextBridge.
 */
export function exposeDesktopBridge(
  contextBridge: ContextBridgeLike,
  ipcRenderer: IpcRendererLike,
): Q3DesktopBridge {
  const bridge = createPreloadBridge(ipcRenderer);
  contextBridge.exposeInMainWorld("q3DesktopBridge", bridge);
  return bridge;
}
