export const UI_VERSION = "0.1.0";

export { App, type AppProps } from "./App.js";
export {
  DesktopPortClient,
  LoopbackHttpClient,
  type LoopbackClientOptions,
  type Q3Client,
  type Q3DesktopBridge,
  type TransportMode,
  createQ3Client,
  createRequestId,
  extractAndClearLoopbackToken,
} from "./api/client.js";
export {
  ApprovalBar,
  type ApprovalBarProps,
} from "./components/ApprovalBar.js";
export {
  CommandPalette,
  type CommandPaletteProps,
} from "./components/CommandPalette.js";
export {
  Composer,
  type ComposerProps,
  PERMISSION_MODE_LABELS,
} from "./components/Composer.js";
export {
  DiffPanel,
  type DiffPanelProps,
  type WorkingTreeAction,
} from "./components/DiffPanel.js";
export { Sidebar, type SidebarProps } from "./components/Sidebar.js";
export {
  TerminalDrawer,
  type TerminalDrawerProps,
  type TerminalTab,
} from "./components/TerminalDrawer.js";
export { Timeline, type TimelineProps } from "./components/Timeline.js";
export { ToolkitModal, type ToolkitModalProps } from "./components/ToolkitModal.js";
