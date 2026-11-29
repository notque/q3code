import crypto from "node:crypto";
import type {
  ModelDescriptor,
  ProviderAdapter,
  ProviderAvailability,
  ProviderEvent,
  ProviderInstanceConfig,
  ProviderSessionRuntime,
  RuntimeRequest,
  RuntimeRequestResolution,
  TurnInput,
} from "@q3code/contracts";
import { LocalModelCatalog, normalizeModelSelection } from "../catalog.js";
import type { ExtendedProviderCapabilities } from "../transition.js";

export interface MockProviderBehavior {
  requireApproval?: boolean;
  askStructuredQuestion?: boolean;
  changedFiles?: string[];
  stepDelayMs?: number;
}

export interface MockProviderAdapterOptions {
  catalog?: LocalModelCatalog;
  behavior?: MockProviderBehavior;
}

function delay(ms: number): Promise<void> {
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise((resolve) => setTimeout(resolve, ms));
}

class MockSessionRuntime implements ProviderSessionRuntime {
  readonly sessionId: string;
  readonly providerId: string;

  private readonly config: ProviderInstanceConfig;
  private readonly behavior: MockProviderBehavior;
  private readonly listeners = new Set<(event: ProviderEvent) => void>();
  private readonly pendingResolvers = new Map<
    string,
    (resolution: RuntimeRequestResolution) => void
  >();

  private started = false;
  private cancelled = false;
  private disposed = false;
  private sequence = 0;

  constructor(config: ProviderInstanceConfig, behavior: MockProviderBehavior) {
    this.sessionId = `mock_${config.id}_${crypto.randomUUID()}`;
    this.providerId = config.id;
    this.config = config;
    this.behavior = behavior;
  }

  onEvent(listener: (event: ProviderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ProviderEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private waitForResolution(request: RuntimeRequest): Promise<RuntimeRequestResolution> {
    return new Promise<RuntimeRequestResolution>((resolve) => {
      this.pendingResolvers.set(request.id, resolve);
      this.emit({ type: "runtime_request", request });
    });
  }

  async startTurn(input: TurnInput): Promise<void> {
    if (this.disposed) {
      throw new Error("MockSessionRuntime has been disposed.");
    }
    this.cancelled = false;
    const stepDelay = this.behavior.stepDelayMs ?? 0;
    const modelId =
      normalizeModelSelection(input.modelId ?? this.config.defaultModelId) ??
      "mock-deterministic-v1";

    if (!this.started) {
      this.started = true;
      this.emit({
        type: "session_started",
        sessionId: this.sessionId,
        modelId,
      });
    }

    this.emit({ type: "turn_started", turnId: input.runId });

    // 1. Reasoning stream
    const reasoningId = `mock_reason_${++this.sequence}`;
    const reasoningText = `Analyzing request for "${input.prompt.slice(0, 60)}" in ${input.cwd}.`;
    this.emit({
      type: "reasoning_delta",
      itemId: reasoningId,
      delta: reasoningText,
    });
    this.emit({
      type: "item_completed",
      item: {
        id: reasoningId,
        runId: input.runId,
        threadId: input.threadId,
        sequence: this.sequence,
        kind: "reasoning",
        role: "assistant",
        text: reasoningText,
        createdAt: new Date().toISOString(),
      },
    });

    await delay(stepDelay);
    if (this.cancelled) {
      this.emit({
        type: "turn_completed",
        turnId: input.runId,
        status: "cancelled",
      });
      return;
    }

    // 2. Optional approval request
    let approvalNote = "";
    if (this.behavior.requireApproval) {
      const approvalReq: RuntimeRequest = {
        id: `mock_approval_${++this.sequence}`,
        runId: input.runId,
        threadId: input.threadId,
        kind: "command_approval",
        title: "Run local verification command",
        command: "pnpm test",
        cwd: input.cwd,
        capability: {
          canApprove: true,
          canApproveSession: true,
          canDeny: true,
          canReplyText: false,
          canSelectOption: false,
        },
        status: "pending",
        createdAt: new Date().toISOString(),
      };
      const resolution = await this.waitForResolution(approvalReq);
      if (this.cancelled) {
        this.emit({
          type: "turn_completed",
          turnId: input.runId,
          status: "cancelled",
        });
        return;
      }
      if (resolution.decision === "deny") {
        this.emit({
          type: "turn_completed",
          turnId: input.runId,
          status: "cancelled",
          error: "User denied approval request.",
        });
        return;
      }
      approvalNote = ` Approved (${resolution.decision}).`;
    }

    // 3. Optional structured question
    let questionNote = "";
    if (this.behavior.askStructuredQuestion) {
      const questionReq: RuntimeRequest = {
        id: `mock_question_${++this.sequence}`,
        runId: input.runId,
        threadId: input.threadId,
        kind: "user_question",
        title: "Select target format",
        options: [
          { id: "compact", label: "Compact" },
          { id: "detailed", label: "Detailed" },
        ],
        capability: {
          canApprove: false,
          canApproveSession: false,
          canDeny: true,
          canReplyText: true,
          canSelectOption: true,
        },
        status: "pending",
        createdAt: new Date().toISOString(),
      };
      const answer = await this.waitForResolution(questionReq);
      if (this.cancelled) {
        this.emit({
          type: "turn_completed",
          turnId: input.runId,
          status: "cancelled",
        });
        return;
      }
      questionNote = ` Selected: ${answer.selectedOptionId ?? answer.text ?? "none"}.`;
    }

    // 4. Deterministic tool call + tool result
    const callId = `mock_call_${++this.sequence}`;
    const changedFiles = this.behavior.changedFiles ?? ["src/example.ts"];
    this.emit({
      type: "tool_call",
      callId,
      toolName: "apply_patch",
      input: { files: changedFiles },
    });
    this.emit({
      type: "tool_result",
      callId,
      toolName: "apply_patch",
      output: { updated: changedFiles },
      isError: false,
    });

    // 5. File change diff summary
    const diffId = `mock_diff_${++this.sequence}`;
    this.emit({
      type: "item_completed",
      item: {
        id: diffId,
        runId: input.runId,
        threadId: input.threadId,
        sequence: this.sequence,
        kind: "diff_summary",
        role: "assistant",
        text: `Updated ${changedFiles.join(", ")}`,
        diffPaths: [...changedFiles],
        createdAt: new Date().toISOString(),
      },
    });

    // 6. Assistant response stream
    const msgId = `mock_msg_${++this.sequence}`;
    const reply = `Completed deterministic mock turn for: ${input.prompt}.${approvalNote}${questionNote}`;
    this.emit({ type: "text_delta", itemId: msgId, delta: reply });
    this.emit({
      type: "item_completed",
      item: {
        id: msgId,
        runId: input.runId,
        threadId: input.threadId,
        sequence: this.sequence,
        kind: "assistant_message",
        role: "assistant",
        text: reply,
        createdAt: new Date().toISOString(),
      },
    });

    // 7. Usage snapshot
    const inputTokens = Math.max(16, Math.ceil(input.prompt.length / 4));
    const outputTokens = Math.max(24, Math.ceil(reply.length / 4));
    this.emit({
      type: "usage_updated",
      inputTokens,
      outputTokens,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
    });

    // 8. Turn completion
    this.emit({
      type: "turn_completed",
      turnId: input.runId,
      status: "completed",
    });
  }

  async respondToRequest(requestId: string, response: RuntimeRequestResolution): Promise<void> {
    const resolver = this.pendingResolvers.get(requestId);
    if (resolver) {
      this.pendingResolvers.delete(requestId);
      resolver(response);
    }
  }

  async interrupt(): Promise<void> {
    this.cancelled = true;
    for (const [reqId, resolver] of this.pendingResolvers) {
      this.pendingResolvers.delete(reqId);
      resolver({ decision: "deny", text: "Interrupted" });
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.interrupt();
    this.listeners.clear();
  }
}

/**
 * Deterministic in-memory local provider for tests, offline demos, and UI
 * development. Zero network calls and zero subprocesses.
 */
export class MockProviderAdapter implements ProviderAdapter {
  readonly driver = "mock" as const;
  readonly capabilities: ExtendedProviderCapabilities = {
    supportsStreaming: true,
    supportsResume: true,
    supportsInterrupt: true,
    supportsSubagents: false,
    supportsPlanMode: true,
    supportsToolApprovals: true,
    supportsImages: false,
    supportsLocalModels: true,
    supportsMultiThreadPerSession: false,
    supportsActiveSteering: false,
    canRollbackThread: false,
    supportsNativeHistoryInjection: false,
    supportsInSessionModelSwitch: true,
    runtimePolicy: "native",
    offeredRuntimeModes: ["supervised", "accept-edits", "plan", "full-access"],
  };

  private readonly catalog: LocalModelCatalog;
  private readonly behavior: MockProviderBehavior;

  constructor(options?: MockProviderAdapterOptions) {
    this.catalog = options?.catalog ?? new LocalModelCatalog();
    this.behavior = options?.behavior ?? {};
  }

  async probe(_config: ProviderInstanceConfig): Promise<ProviderAvailability> {
    return { available: true, version: "mock-1.0.0" };
  }

  async checkAvailability(config: ProviderInstanceConfig): Promise<ProviderAvailability> {
    return this.probe(config);
  }

  async listModels(_config: ProviderInstanceConfig): Promise<ModelDescriptor[]> {
    return this.catalog.listModels("mock");
  }

  async createSession(
    config: ProviderInstanceConfig,
    _cwd: string,
  ): Promise<ProviderSessionRuntime> {
    return new MockSessionRuntime(config, this.behavior);
  }
}
