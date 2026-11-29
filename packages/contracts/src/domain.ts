export type ThreadStatus = "idle" | "running" | "waiting_approval" | "error" | "archived";

export type RunStatus =
  | "queued"
  | "running"
  | "waiting_input"
  | "completed"
  | "failed"
  | "cancelled";

export type TurnItemKind =
  | "user_message"
  | "assistant_message"
  | "reasoning"
  | "tool_call"
  | "tool_result"
  | "plan"
  | "diff_summary"
  | "approval_request"
  | "approval_response"
  | "error"
  | "system_notice";

export type CheckpointStatus = "active" | "restored" | "superseded" | "discarded";

export interface Project {
  id: string;
  name: string;
  rootPath: string;
  defaultBranch: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
  metadata?: Record<string, unknown>;
}

export interface Thread {
  id: string;
  projectId: string;
  title: string;
  status: ThreadStatus;
  providerInstanceId: string;
  modelId?: string;
  permissionMode: "plan" | "ask" | "auto-edit" | "full-auto";
  worktreePath?: string;
  branchName?: string;
  baseCommit?: string;
  activeRunId?: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export interface Run {
  id: string;
  threadId: string;
  status: RunStatus;
  providerInstanceId: string;
  modelId?: string;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  attemptCount: number;
  activeAttemptId?: string;
  tokenUsage?: TokenUsage;
}

export interface RunAttempt {
  id: string;
  runId: string;
  attemptNumber: number;
  status: RunStatus;
  providerSessionId?: string;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number;
  error?: string;
}

export interface TurnItem {
  id: string;
  runId: string;
  threadId: string;
  sequence: number;
  kind: TurnItemKind;
  role?: "user" | "assistant" | "system" | "tool";
  text?: string;
  toolName?: string;
  toolCallId?: string;
  toolInput?: unknown;
  toolOutput?: unknown;
  isError?: boolean;
  diffPaths?: string[];
  createdAt: string;
  updatedAt?: string;
  metadata?: Record<string, unknown>;
}

export interface ResponseCapability {
  canApprove: boolean;
  canApproveSession: boolean;
  canDeny: boolean;
  canReplyText: boolean;
  canSelectOption: boolean;
}

export interface RuntimeRequestOption {
  id: string;
  label: string;
  description?: string;
}

export type RuntimeRequestKind =
  | "command_approval"
  | "file_write_approval"
  | "hook_approval"
  | "user_question"
  | "plan_approval";

export type RuntimeRequestStatus = "pending" | "approved" | "denied" | "expired" | "answered";

export interface RuntimeRequest {
  id: string;
  runId: string;
  threadId: string;
  kind: RuntimeRequestKind;
  title: string;
  description?: string;
  command?: string;
  cwd?: string;
  filePath?: string;
  sha256?: string;
  options?: RuntimeRequestOption[];
  capability: ResponseCapability;
  status: RuntimeRequestStatus;
  createdAt: string;
  resolvedAt?: string;
  responsePayload?: RuntimeRequestResolution;
}

export interface RuntimeRequestResolution {
  decision: "approve" | "approve_session" | "deny" | "answer";
  selectedOptionId?: string;
  text?: string;
}

export interface Checkpoint {
  id: string;
  threadId: string;
  runId?: string;
  label: string;
  commitSha: string;
  treeSha?: string;
  status: CheckpointStatus;
  createdAt: string;
  restoredAt?: string;
  summary?: string;
}

export interface ApprovedCommand {
  id: string;
  projectId: string;
  pattern: string;
  sha256?: string;
  scope: "once" | "session" | "project";
  approvedAt: string;
  approvedBy?: string;
}

export interface SubagentRecord {
  id: string;
  parentThreadId: string;
  parentRunId: string;
  childThreadId?: string;
  role: string;
  status: RunStatus;
  modelId?: string;
  promptSummary?: string;
  startedAt: string;
  finishedAt?: string;
  resultSummary?: string;
}

export interface UsageBucket {
  runs: number;
  inputTokens: number;
  outputTokens: number;
}

export interface LocalUsageSnapshot {
  capturedAt: string;
  windowDays: number;
  totalRuns: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheWriteTokens: number;
  byProvider: Record<string, UsageBucket>;
  byModel: Record<string, UsageBucket>;
}
