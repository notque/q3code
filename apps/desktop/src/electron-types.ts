/**
 * Structural TypeScript interfaces for Electron main, preload, and utilityProcess APIs.
 * Keeps @q3code/desktop type-safe and testable in headless CI environments where the
 * optional `electron` peerDependency is not installed.
 */

export interface MessagePortLike {
  postMessage(message: unknown, transfer?: unknown[]): void;
  on?(event: "message", listener: (dataOrEvent: unknown) => void): unknown;
  off?(event: "message", listener: (dataOrEvent: unknown) => void): unknown;
  addEventListener?(event: "message", listener: (event: { data: unknown }) => void): void;
  removeEventListener?(event: "message", listener: (event: { data: unknown }) => void): void;
  start?(): void;
  close?(): void;
}

export interface MessageChannelMainLike {
  port1: MessagePortLike;
  port2: MessagePortLike;
}

export interface UtilityProcessLike {
  readonly pid?: number;
  postMessage(message: unknown, transfer?: MessagePortLike[]): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  kill(signal?: string): boolean;
}

export interface UtilityProcessModuleLike {
  fork(
    modulePath: string,
    args?: string[],
    options?: {
      serviceName?: string;
      env?: Record<string, string | undefined>;
      stdio?: "inherit" | "pipe" | "ignore";
    },
  ): UtilityProcessLike;
}

export interface HeadersReceivedDetails {
  url: string;
  responseHeaders?: Record<string, string | string[]>;
}

export interface WebRequestLike {
  onHeadersReceived(
    listener: (
      details: HeadersReceivedDetails,
      callback: (response: {
        cancel?: boolean;
        responseHeaders?: Record<string, string | string[]>;
      }) => void,
    ) => void,
  ): void;
}

export interface SessionLike {
  webRequest: WebRequestLike;
}

export interface WebContentsLike {
  setWindowOpenHandler(handler: (details: { url: string }) => { action: "deny" | "allow" }): void;
  on(
    event: "will-navigate",
    listener: (event: { preventDefault(): void }, url: string) => void,
  ): unknown;
  postMessage(channel: string, message: unknown, transfer?: MessagePortLike[]): void;
  getURL(): string;
}

export interface BrowserWindowOptionsLike {
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
  title?: string;
  show?: boolean;
  webPreferences: {
    contextIsolation: true;
    nodeIntegration: false;
    sandbox: true;
    webviewTag: false;
    webSecurity: true;
    allowRunningInsecureContent: false;
    navigateOnDragDrop?: boolean;
    preload: string;
  };
}

export interface BrowserWindowLike {
  readonly webContents: WebContentsLike;
  loadFile(filePath: string): Promise<void>;
  loadURL(url: string): Promise<void>;
  focus(): void;
  isMinimized(): boolean;
  restore(): void;
  isDestroyed(): boolean;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface ElectronAppLike {
  requestSingleInstanceLock(): boolean;
  whenReady(): Promise<void>;
  quit(): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

export interface IpcMainLike {
  handle(
    channel: string,
    listener: (event: unknown, ...args: unknown[]) => Promise<unknown> | unknown,
  ): void;
  removeHandler?(channel: string): void;
}

export interface ShellLike {
  openExternal(url: string): Promise<void>;
}

export interface DialogLike {
  showOpenDialog(options: {
    properties: Array<"openDirectory" | "createDirectory">;
  }): Promise<{ canceled: boolean; filePaths: string[] }>;
}

export interface ContextBridgeLike {
  exposeInMainWorld(apiKey: string, api: unknown): void;
}

export interface IpcRendererEventLike {
  ports?: MessagePortLike[];
}

export interface IpcRendererLike {
  on(channel: string, listener: (event: IpcRendererEventLike, ...args: unknown[]) => void): unknown;
  invoke(channel: string, ...args: unknown[]): Promise<unknown>;
}

export interface ElectronMainRuntime {
  app: ElectronAppLike;
  BrowserWindow: new (options: BrowserWindowOptionsLike) => BrowserWindowLike;
  MessageChannelMain: new () => MessageChannelMainLike;
  utilityProcess: UtilityProcessModuleLike;
  session: { defaultSession: SessionLike };
  ipcMain: IpcMainLike;
  shell: ShellLike;
  dialog: DialogLike;
}
