import type {
  RuntimeRequest,
  RuntimeRequestResolution,
  SubagentRecord,
  TurnItem,
  TurnItemKind,
} from "./domain.js";

export type ProviderDriverKind = "claude-code" | "codex" | "local-acp" | "mock";

export type PermissionMode = "plan" | "ask" | "auto-edit" | "full-auto";

export interface ProviderInstanceConfig {
  id: string;
  name: string;
  driver: ProviderDriverKind;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  defaultModelId?: string;
  defaultPermissionMode?: PermissionMode;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ProviderCapabilities {
  supportsStreaming: boolean;
  supportsResume: boolean;
  supportsInterrupt: boolean;
  supportsSubagents: boolean;
  supportsPlanMode: boolean;
  supportsToolApprovals: boolean;
  supportsImages: boolean;
  supportsLocalModels: boolean;
}

export interface ModelDescriptor {
  id: string;
  label: string;
  provider: ProviderDriverKind;
  contextWindow?: number;
  supportsReasoning?: boolean;
  supportsVision?: boolean;
  isDefault?: boolean;
}

export interface TurnAttachment {
  kind: "file" | "image" | "diff";
  path?: string;
  mimeType?: string;
  content?: string;
}

export interface HandoffBundle {
  id: string;
  threadId: string;
  fromProviderId: string;
  toProviderId: string;
  createdAt: string;
  summary: string;
  recentTurns: Array<{
    role: "user" | "assistant";
    text: string;
  }>;
  changedFiles: string[];
  pendingInstructions?: string;
  baseCommit?: string;
}

export interface TurnInput {
  threadId: string;
  runId: string;
  prompt: string;
  cwd: string;
  modelId?: string;
  permissionMode: PermissionMode;
  attachments?: TurnAttachment[];
  handoff?: HandoffBundle;
  resumeSessionId?: string;
}

export type ProviderEvent =
  | {
      type: "session_started";
      sessionId: string;
      modelId?: string;
    }
  | {
      type: "turn_started";
      turnId: string;
    }
  | {
      type: "text_delta";
      itemId: string;
      delta: string;
    }
  | {
      type: "reasoning_delta";
      itemId: string;
      delta: string;
    }
  | {
      type: "item_started";
      item: Partial<TurnItem> & { id: string; kind: TurnItemKind };
    }
  | {
      type: "item_completed";
      item: TurnItem;
    }
  | {
      type: "tool_call";
      callId: string;
      toolName: string;
      input: unknown;
    }
  | {
      type: "tool_result";
      callId: string;
      toolName: string;
      output: unknown;
      isError?: boolean;
    }
  | {
      type: "runtime_request";
      request: RuntimeRequest;
    }
  | {
      type: "subagent_updated";
      subagent: SubagentRecord;
    }
  | {
      type: "usage_updated";
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
    }
  | {
      type: "turn_completed";
      turnId: string;
      status: "completed" | "failed" | "cancelled";
      error?: string;
    }
  | {
      type: "error";
      message: string;
      code?: string;
      recoverable?: boolean;
    };

export interface ProviderAvailability {
  available: boolean;
  version?: string;
  reason?: string;
}

export interface ProviderSessionRuntime {
  readonly sessionId: string;
  readonly providerId: string;
  startTurn(input: TurnInput): Promise<void>;
  respondToRequest(requestId: string, response: RuntimeRequestResolution): Promise<void>;
  interrupt(): Promise<void>;
  dispose(): Promise<void>;
  onEvent(listener: (event: ProviderEvent) => void): () => void;
}

export interface ProviderAdapter {
  readonly driver: ProviderDriverKind;
  readonly capabilities: ProviderCapabilities;
  checkAvailability(config: ProviderInstanceConfig): Promise<ProviderAvailability>;
  listModels(config: ProviderInstanceConfig): Promise<ModelDescriptor[]>;
  createSession(config: ProviderInstanceConfig, cwd: string): Promise<ProviderSessionRuntime>;
}

export interface TransitionDecision {
  allowed: boolean;
  fromDriver: ProviderDriverKind;
  toDriver: ProviderDriverKind;
  strategy: "resume" | "handoff" | "fresh";
  reason: string;
  warnings: string[];
}
