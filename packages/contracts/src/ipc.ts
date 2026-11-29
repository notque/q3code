import type {
  Checkpoint,
  LocalUsageSnapshot,
  Run,
  RuntimeRequest,
  RuntimeRequestResolution,
  Thread,
  TurnItem,
} from "./domain.js";
import type { DiffScope, GitStatusSummary } from "./git.js";
import type { PermissionMode, ProviderDriverKind, ProviderInstanceConfig } from "./providers.js";

export interface IpcError {
  code: string;
  message: string;
  details?: unknown;
}

export type ToolkitTarget =
  | "all"
  | "claude"
  | "codex"
  | "factory"
  | "hermes"
  | "reasonix"
  | "antigravity";

export interface ToolkitRuntimeStatus {
  target: Exclude<ToolkitTarget, "all">;
  label: string;
  configDir: string;
  detected: boolean;
}

export interface ToolkitStatus {
  repoDir: string;
  repoUrl: string;
  installed: boolean;
  hasInstaller: boolean;
  runtimes: ToolkitRuntimeStatus[];
  checkedAt: string;
}

export interface ToolkitPlannedCommand {
  step: "clone" | "apply" | "doctor";
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  display: string;
}

export interface ToolkitInstallPlan {
  repoDir: string;
  repoUrl: string;
  target: ToolkitTarget;
  willClone: boolean;
  commands: ToolkitPlannedCommand[];
  planSha256: string;
  createdAt: string;
}

export interface ToolkitCommandResult {
  step: "clone" | "apply" | "doctor";
  display: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  ok: boolean;
}

export interface ToolkitInstallResult {
  ok: boolean;
  repoDir: string;
  target: ToolkitTarget;
  planSha256: string;
  steps: ToolkitCommandResult[];
  doctor?: ToolkitCommandResult;
}

export type IpcRequest =
  | { id: string; method: "health.get"; params?: Record<string, never> }
  | { id: string; method: "projects.list"; params?: Record<string, never> }
  | {
      id: string;
      method: "projects.create";
      params: { name: string; rootPath: string; defaultBranch?: string };
    }
  | { id: string; method: "projects.delete"; params: { projectId: string } }
  | { id: string; method: "threads.list"; params: { projectId?: string } }
  | {
      id: string;
      method: "threads.create";
      params: {
        projectId: string;
        title: string;
        providerInstanceId: string;
        modelId?: string;
        permissionMode?: PermissionMode;
        useWorktree?: boolean;
      };
    }
  | { id: string; method: "threads.get"; params: { threadId: string } }
  | { id: string; method: "threads.archive"; params: { threadId: string } }
  | {
      id: string;
      method: "runs.start";
      params: {
        threadId: string;
        prompt: string;
        modelId?: string;
        permissionMode?: PermissionMode;
      };
    }
  | { id: string; method: "runs.cancel"; params: { runId: string } }
  | { id: string; method: "runs.list"; params: { threadId: string } }
  | { id: string; method: "turns.list"; params: { threadId: string; runId?: string } }
  | {
      id: string;
      method: "requests.resolve";
      params: { requestId: string; resolution: RuntimeRequestResolution };
    }
  | { id: string; method: "providers.list"; params?: Record<string, never> }
  | { id: string; method: "providers.upsert"; params: { config: ProviderInstanceConfig } }
  | { id: string; method: "providers.models"; params: { providerInstanceId: string } }
  | {
      id: string;
      method: "git.status";
      params: { projectId: string; threadId?: string };
    }
  | {
      id: string;
      method: "git.diffSummary";
      params: { projectId: string; threadId?: string; scope: DiffScope };
    }
  | {
      id: string;
      method: "git.diffPatch";
      params: { projectId: string; threadId?: string; scope: DiffScope; filePath: string };
    }
  | {
      id: string;
      method: "git.worktrees";
      params: { projectId: string };
    }
  | {
      id: string;
      method: "git.hooks";
      params: { projectId: string };
    }
  | {
      id: string;
      method: "git.approveHook";
      params: { projectId: string; hookName: string; sha256: string };
    }
  | {
      id: string;
      method: "git.stageFile";
      params: { projectId: string; threadId?: string; filePath: string };
    }
  | {
      id: string;
      method: "git.unstageFile";
      params: { projectId: string; threadId?: string; filePath: string };
    }
  | {
      id: string;
      method: "git.discardFile";
      params: { projectId: string; threadId?: string; filePath: string };
    }
  | {
      id: string;
      method: "git.commit";
      params: { projectId: string; threadId?: string; message: string };
    }
  | {
      id: string;
      method: "file.read";
      params: { projectId: string; threadId?: string; filePath: string };
    }
  | {
      id: string;
      method: "file.list";
      params: { projectId: string; threadId?: string; dirPath?: string };
    }
  | {
      id: string;
      method: "checkpoints.list";
      params: { threadId: string };
    }
  | {
      id: string;
      method: "checkpoints.create";
      params: { threadId: string; label: string };
    }
  | {
      id: string;
      method: "checkpoints.restore";
      params: { checkpointId: string };
    }
  | {
      id: string;
      method: "reviewComments.list";
      params: { threadId: string };
    }
  | {
      id: string;
      method: "reviewComments.create";
      params: {
        threadId: string;
        filePath: string;
        line: number;
        side: "old" | "new";
        body: string;
      };
    }
  | {
      id: string;
      method: "reviewComments.resolve";
      params: { commentId: string; resolved: boolean };
    }
  | {
      id: string;
      method: "terminal.open";
      params: { projectId: string; threadId?: string; cols: number; rows: number };
    }
  | {
      id: string;
      method: "terminal.write";
      params: { sessionId: string; data: string };
    }
  | {
      id: string;
      method: "terminal.resize";
      params: { sessionId: string; cols: number; rows: number };
    }
  | {
      id: string;
      method: "terminal.close";
      params: { sessionId: string };
    }
  | {
      id: string;
      method: "usage.snapshot";
      params?: { windowDays?: number };
    }
  | {
      id: string;
      method: "toolkit.status";
      params?: { repoDir?: string };
    }
  | {
      id: string;
      method: "toolkit.previewInstall";
      params?: { repoDir?: string; target?: ToolkitTarget };
    }
  | {
      id: string;
      method: "toolkit.install";
      params: { repoDir?: string; target?: ToolkitTarget; confirmed: boolean };
    }
  | {
      id: string;
      method: "toolkit.doctor";
      params?: { repoDir?: string; target?: ToolkitTarget };
    };

export type IpcResponse<T = unknown> =
  | {
      id: string;
      ok: true;
      result: T;
    }
  | {
      id: string;
      ok: false;
      error: IpcError;
    };

export interface TerminalEvent {
  sessionId: string;
  type: "data" | "exit" | "resize" | "error";
  data?: string;
  exitCode?: number;
  signal?: number;
  cols?: number;
  rows?: number;
  message?: string;
}

export interface ProviderHealthEntry {
  id: string;
  driver: ProviderDriverKind;
  available: boolean;
  version?: string;
  reason?: string;
}

export interface HealthSnapshot {
  status: "ok" | "degraded";
  version: string;
  uptimeSeconds: number;
  dbReady: boolean;
  providers: ProviderHealthEntry[];
  activeRuns: number;
  activeTerminals: number;
  timestamp: string;
}

export type ServerEvent =
  | { type: "thread.updated"; thread: Thread }
  | { type: "run.updated"; run: Run }
  | { type: "turn.item"; item: TurnItem }
  | { type: "turn.delta"; threadId: string; runId: string; itemId: string; delta: string }
  | { type: "runtime.request"; request: RuntimeRequest }
  | { type: "checkpoint.created"; checkpoint: Checkpoint }
  | { type: "git.status"; projectId: string; threadId?: string; status: GitStatusSummary }
  | { type: "terminal.event"; event: TerminalEvent }
  | { type: "health.updated"; health: HealthSnapshot }
  | { type: "usage.updated"; usage: LocalUsageSnapshot };
