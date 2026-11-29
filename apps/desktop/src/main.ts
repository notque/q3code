import type {
  BrowserWindowLike,
  ElectronMainRuntime,
  UtilityProcessLike,
} from "./electron-types.js";
import {
  IPC_CHANNEL_OPEN_EXTERNAL,
  IPC_CHANNEL_PICK_DIRECTORY,
  IPC_CHANNEL_PORT,
} from "./preload.js";
import {
  buildDesktopResponseHeaders,
  createHardenedWebPreferences,
  isAllowedExternalUrl,
  isAllowedNavigationUrl,
} from "./security.js";

export interface Q3DesktopShellOptions {
  preloadPath: string;
  utilityWorkerPath: string;
  rendererIndexPath: string;
  allowedOrigin?: string;
  shutdownGraceMs?: number;
}

export class Q3DesktopShell {
  private readonly runtime: ElectronMainRuntime;
  private readonly options: Q3DesktopShellOptions;
  private mainWindow: BrowserWindowLike | null = null;
  private worker: UtilityProcessLike | null = null;
  private workerExited = false;

  constructor(runtime: ElectronMainRuntime, options: Q3DesktopShellOptions) {
    this.runtime = runtime;
    this.options = options;
  }

  get window(): BrowserWindowLike | null {
    return this.mainWindow;
  }

  get utilityWorker(): UtilityProcessLike | null {
    return this.worker;
  }

  /**
   * Starts the hardened desktop shell:
   * 1. Enforces single-instance lock
   * 2. Registers strict desktop CSP headers on session.defaultSession
   * 3. Spawns utilityProcess backend
   * 4. Connects renderer <-> utilityProcess via transferred MessageChannelMain ports (zero TCP ports)
   * 5. Denies all popups and cross-origin navigations
   */
  async start(): Promise<boolean> {
    const acquired = this.runtime.app.requestSingleInstanceLock();
    if (!acquired) {
      this.runtime.app.quit();
      return false;
    }

    this.runtime.app.on("second-instance", () => {
      if (this.mainWindow && !this.mainWindow.isDestroyed()) {
        if (this.mainWindow.isMinimized()) {
          this.mainWindow.restore();
        }
        this.mainWindow.focus();
      }
    });

    this.runtime.app.on("before-quit", () => {
      void this.stopUtilityWorker();
    });

    await this.runtime.app.whenReady();

    this.installSecurityHeaders();
    this.registerIpcHandlers();
    this.spawnUtilityWorker();
    await this.createMainWindow();
    return true;
  }

  async stopUtilityWorker(): Promise<void> {
    const proc = this.worker;
    if (!proc || this.workerExited) {
      this.worker = null;
      return;
    }

    const graceMs = this.options.shutdownGraceMs ?? 3000;
    proc.kill("SIGTERM");

    await new Promise<void>((resolveStop) => {
      if (this.workerExited) {
        resolveStop();
        return;
      }
      const timer = setTimeout(() => {
        if (!this.workerExited) {
          proc.kill("SIGKILL");
        }
        resolveStop();
      }, graceMs);

      proc.on("exit", () => {
        clearTimeout(timer);
        this.workerExited = true;
        resolveStop();
      });
    });

    this.worker = null;
  }

  private installSecurityHeaders(): void {
    this.runtime.session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
      callback({
        responseHeaders: buildDesktopResponseHeaders(details.responseHeaders),
      });
    });
  }

  private registerIpcHandlers(): void {
    this.runtime.ipcMain.handle(IPC_CHANNEL_OPEN_EXTERNAL, async (_event, rawUrl) => {
      if (typeof rawUrl !== "string" || !isAllowedExternalUrl(rawUrl)) {
        return false;
      }
      await this.runtime.shell.openExternal(rawUrl);
      return true;
    });

    this.runtime.ipcMain.handle(IPC_CHANNEL_PICK_DIRECTORY, async () => {
      const result = await this.runtime.dialog.showOpenDialog({
        properties: ["openDirectory", "createDirectory"],
      });
      if (result.canceled || result.filePaths.length === 0) {
        return null;
      }
      return result.filePaths[0] ?? null;
    });
  }

  private spawnUtilityWorker(): void {
    this.workerExited = false;
    const proc = this.runtime.utilityProcess.fork(this.options.utilityWorkerPath, [], {
      serviceName: "q3code-backend",
    });
    proc.on("exit", () => {
      this.workerExited = true;
    });
    this.worker = proc;
  }

  private async createMainWindow(): Promise<void> {
    const win = new this.runtime.BrowserWindow({
      width: 1440,
      height: 920,
      minWidth: 960,
      minHeight: 640,
      title: "q3code",
      webPreferences: createHardenedWebPreferences(this.options.preloadPath),
    });

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (isAllowedExternalUrl(url)) {
        void this.runtime.shell.openExternal(url);
      }
      return { action: "deny" };
    });

    win.webContents.on("will-navigate", (event, targetUrl) => {
      const allowedOrigin = this.options.allowedOrigin ?? win.webContents.getURL();
      if (!isAllowedNavigationUrl(targetUrl, allowedOrigin)) {
        event.preventDefault();
      }
    });

    await win.loadFile(this.options.rendererIndexPath);

    if (this.worker) {
      const channel = new this.runtime.MessageChannelMain();
      this.worker.postMessage({ type: "init-port" }, [channel.port1]);
      win.webContents.postMessage(IPC_CHANNEL_PORT, null, [channel.port2]);
    }

    this.mainWindow = win;
  }
}
