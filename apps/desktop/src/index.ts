export const DESKTOP_VERSION = "0.1.0";

export type {
  BrowserWindowLike,
  BrowserWindowOptionsLike,
  ContextBridgeLike,
  DialogLike,
  ElectronAppLike,
  ElectronMainRuntime,
  HeadersReceivedDetails,
  IpcMainLike,
  IpcRendererEventLike,
  IpcRendererLike,
  MessageChannelMainLike,
  MessagePortLike,
  SessionLike,
  ShellLike,
  UtilityProcessLike,
  UtilityProcessModuleLike,
  WebContentsLike,
  WebRequestLike,
} from "./electron-types.js";
export {
  Q3DesktopShell,
  type Q3DesktopShellOptions,
} from "./main.js";
export {
  createPreloadBridge,
  exposeDesktopBridge,
  IPC_CHANNEL_OPEN_EXTERNAL,
  IPC_CHANNEL_PICK_DIRECTORY,
  IPC_CHANNEL_PORT,
  type Q3DesktopBridge,
} from "./preload.js";
export {
  buildDesktopCsp,
  buildDesktopResponseHeaders,
  createHardenedWebPreferences,
  DESKTOP_CSP,
  type HardenedWebPreferences,
  isAllowedExternalUrl,
  isAllowedNavigationUrl,
} from "./security.js";
export {
  attachUtilityPort,
  createDefaultUtilityBackend,
  type ParentPortLike,
  registerUtilityBackendFactory,
  startUtilityProcessWorker,
  type UtilityBackendDispatcher,
  type UtilityBackendFactory,
  type UtilityBackendFactoryOptions,
  UtilityFallbackBackend,
  type UtilityPortInboundMessage,
  type UtilityPortOutboundMessage,
} from "./utility-worker.js";
