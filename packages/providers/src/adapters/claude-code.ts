import crypto from "node:crypto";
import readline from "node:readline";
import type {
  ModelDescriptor,
  ProviderAdapter,
  ProviderAvailability,
  ProviderEvent,
  ProviderInstanceConfig,
  ProviderSessionRuntime,
  RuntimeRequestResolution,
  TurnInput,
} from "@q3code/contracts";
import { LocalModelCatalog, normalizeModelSelection } from "../catalog.js";
import {
  buildCleanProviderEnv,
  safeKillProcessGroup,
  sanitizeProviderError,
} from "../env-hygiene.js";
import {
  type AnyPermissionMode,
  type ExtendedProviderCapabilities,
  toRuntimeMode,
} from "../transition.js";
import {
  type ChildProcessLike,
  type SpawnFn,
  defaultSpawnFn,
  probeCliVersion,
} from "./subprocess.js";

export type ClaudeNativePermissionMode = "default" | "acceptEdits" | "plan" | "bypassPermissions";

export interface ClaudeCodeAdapterOptions {
  spawnFn?: SpawnFn;
  catalog?: LocalModelCatalog;
  getUid?: () => number | undefined;
  baseEnv?: Record<string, string | undefined>;
}

export function resolveClaudeNativePermissionMode(
  mode: AnyPermissionMode,
  getUid: () => number | undefined = () => process.getuid?.(),
): ClaudeNativePermissionMode {
  const runtimeMode = toRuntimeMode(mode);
  switch (runtimeMode) {
    case "supervised":
      return "default";
    case "accept-edits":
      return "acceptEdits";
    case "plan":
      return "plan";
    case "full-access": {
      if (getUid() === 0) {
        const err = new Error(
          "bypassPermissions mode is refused when running as root (uid 0).",
        ) as Error & { code: string };
        err.code = "UNSUPPORTED_MODE";
        throw err;
      }
      return "bypassPermissions";
    }
  }
}

export function buildClaudeCodeArgs(options: {
  permissionMode: AnyPermissionMode;
  modelId?: string;
  resumeSessionId?: string;
  extraArgs?: readonly string[];
  getUid?: () => number | undefined;
}): string[] {
  const nativeMode = resolveClaudeNativePermissionMode(options.permissionMode, options.getUid);
  const args: string[] = [
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    nativeMode,
  ];

  const normalizedModel = normalizeModelSelection(options.modelId);
  if (normalizedModel) {
    args.push("--model", normalizedModel);
  }

  if (options.resumeSessionId && options.resumeSessionId.trim().length > 0) {
    args.push("--resume", options.resumeSessionId.trim());
  }

  if (options.extraArgs && options.extraArgs.length > 0) {
    args.push(...options.extraArgs);
  }

  return args;
}

class ClaudeCodeSessionRuntime implements ProviderSessionRuntime {
  readonly sessionId: string;
  readonly providerId: string;

  private readonly config: ProviderInstanceConfig;
  private readonly cwd: string;
  private readonly spawnFn: SpawnFn;
  private readonly getUid: () => number | undefined;
  private readonly baseEnv: Record<string, string | undefined>;
  private readonly listeners = new Set<(event: ProviderEvent) => void>();

  private child: ChildProcessLike | null = null;
  private activeTurnId: string | null = null;
  private activeThreadId: string | null = null;
  private disposed = false;

  constructor(
    config: ProviderInstanceConfig,
    cwd: string,
    spawnFn: SpawnFn,
    getUid: () => number | undefined,
    baseEnv: Record<string, string | undefined>,
  ) {
    this.sessionId = `claude_${config.id}_${crypto.randomUUID()}`;
    this.providerId = config.id;
    this.config = config;
    this.cwd = cwd;
    this.spawnFn = spawnFn;
    this.getUid = getUid;
    this.baseEnv = baseEnv;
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

  async startTurn(input: TurnInput): Promise<void> {
    if (this.disposed) {
      throw new Error("ClaudeCodeSessionRuntime has been disposed.");
    }

    const args = buildClaudeCodeArgs({
      permissionMode: input.permissionMode,
      modelId: input.modelId ?? this.config.defaultModelId,
      resumeSessionId: input.resumeSessionId,
      extraArgs: this.config.args,
      getUid: this.getUid,
    });

    const env = buildCleanProviderEnv(this.baseEnv, this.config.env);
    const command = this.config.command ?? "claude";
    const turnId = input.runId;
    this.activeTurnId = turnId;
    this.activeThreadId = input.threadId;

    if (!this.child) {
      const child = this.spawnFn(command, args, {
        cwd: input.cwd || this.cwd,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        shell: false,
      });
      this.child = child;
      this.attachChildListeners(child);
    }

    this.emit({ type: "turn_started", turnId });

    const promptText = input.handoff ? `${input.handoff.summary}\n\n${input.prompt}` : input.prompt;

    const payload = JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: promptText,
      },
    });

    this.child.stdin?.write(`${payload}\n`);
  }

  private attachChildListeners(child: ChildProcessLike): void {
    if (child.stdout) {
      const rl = readline.createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        this.handleStreamJsonLine(line);
      });
    }

    child.on("error", (err) => {
      const sanitized = sanitizeProviderError(err);
      this.emit({
        type: "error",
        code: sanitized.code,
        message: sanitized.message,
        recoverable: sanitized.recoverable,
      });
    });

    child.on("close", (code) => {
      const turnId = this.activeTurnId;
      this.child = null;
      if (turnId) {
        this.activeTurnId = null;
        this.emit({
          type: "turn_completed",
          turnId,
          status: code === 0 ? "completed" : "failed",
          error: code === 0 ? undefined : sanitizeProviderError({ code: "PROCESS_EXITED" }).message,
        });
      }
    });
  }

  private handleStreamJsonLine(rawLine: string): void {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0) {
      return;
    }
    let msg: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return;
      }
      msg = parsed as Record<string, unknown>;
    } catch {
      const sanitized = sanitizeProviderError({ code: "PROTOCOL_ERROR" });
      this.emit({
        type: "error",
        code: sanitized.code,
        message: sanitized.message,
        recoverable: sanitized.recoverable,
      });
      return;
    }

    const type = typeof msg.type === "string" ? msg.type : "";
    if (type === "system" && msg.subtype === "init") {
      const sid = typeof msg.session_id === "string" ? msg.session_id : this.sessionId;
      const modelId = typeof msg.model === "string" ? msg.model : undefined;
      this.emit({ type: "session_started", sessionId: sid, modelId });
      return;
    }

    if (type === "assistant" && typeof msg.message === "object" && msg.message !== null) {
      const message = msg.message as Record<string, unknown>;
      const itemId = typeof message.id === "string" ? message.id : `item_${crypto.randomUUID()}`;
      const content = Array.isArray(message.content) ? message.content : [];
      for (const block of content) {
        if (typeof block !== "object" || block === null) {
          continue;
        }
        const b = block as Record<string, unknown>;
        if (b.type === "text" && typeof b.text === "string") {
          this.emit({ type: "text_delta", itemId, delta: b.text });
        } else if (b.type === "thinking" && typeof b.thinking === "string") {
          this.emit({ type: "reasoning_delta", itemId, delta: b.thinking });
        } else if (b.type === "tool_use" && typeof b.name === "string") {
          this.emit({
            type: "tool_call",
            callId: typeof b.id === "string" ? b.id : `call_${crypto.randomUUID()}`,
            toolName: b.name,
            input: b.input ?? {},
          });
        }
      }

      if (typeof message.usage === "object" && message.usage !== null) {
        const u = message.usage as Record<string, unknown>;
        this.emit({
          type: "usage_updated",
          inputTokens: typeof u.input_tokens === "number" ? u.input_tokens : 0,
          outputTokens: typeof u.output_tokens === "number" ? u.output_tokens : 0,
          cacheReadTokens:
            typeof u.cache_read_input_tokens === "number" ? u.cache_read_input_tokens : undefined,
          cacheWriteTokens:
            typeof u.cache_creation_input_tokens === "number"
              ? u.cache_creation_input_tokens
              : undefined,
        });
      }
      return;
    }

    if (type === "control_request") {
      const requestId =
        typeof msg.request_id === "string" ? msg.request_id : `req_${crypto.randomUUID()}`;
      const reqBody =
        typeof msg.request === "object" && msg.request !== null
          ? (msg.request as Record<string, unknown>)
          : {};
      this.emit({
        type: "runtime_request",
        request: {
          id: requestId,
          runId: this.activeTurnId ?? "unknown",
          threadId: this.activeThreadId ?? "unknown",
          kind: "command_approval",
          title:
            typeof reqBody.tool_name === "string"
              ? `Approve ${reqBody.tool_name}`
              : "Provider approval required",
          description: typeof reqBody.description === "string" ? reqBody.description : undefined,
          capability: {
            canApprove: true,
            canApproveSession: true,
            canDeny: true,
            canReplyText: false,
            canSelectOption: false,
          },
          status: "pending",
          createdAt: new Date().toISOString(),
        },
      });
      return;
    }

    if (type === "result") {
      const turnId = this.activeTurnId ?? "unknown";
      this.activeTurnId = null;
      const isError = msg.is_error === true;
      this.emit({
        type: "turn_completed",
        turnId,
        status: isError ? "failed" : "completed",
        error: isError ? "Claude Code turn reported an error." : undefined,
      });
    }
  }

  async respondToRequest(requestId: string, response: RuntimeRequestResolution): Promise<void> {
    if (!this.child?.stdin) {
      return;
    }
    const payload = JSON.stringify({
      type: "control_response",
      response: {
        request_id: requestId,
        behavior: response.decision === "deny" ? "deny" : "allow",
        scope: response.decision === "approve_session" ? "session" : "once",
        message: response.text,
      },
    });
    this.child.stdin.write(`${payload}\n`);
  }

  async interrupt(): Promise<void> {
    if (this.child?.pid) {
      safeKillProcessGroup(this.child.pid, "SIGINT");
    }
    if (this.activeTurnId) {
      const turnId = this.activeTurnId;
      this.activeTurnId = null;
      this.emit({
        type: "turn_completed",
        turnId,
        status: "cancelled",
      });
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.child?.pid) {
      safeKillProcessGroup(this.child.pid, "SIGTERM");
    }
    this.child = null;
    this.listeners.clear();
  }
}

/**
 * Local Claude Code CLI adapter operating strictly over stdio stream-json.
 * Keyed by `instanceId` with isolated `CLAUDE_CONFIG_DIR` and native permission modes only.
 */
export class ClaudeCodeAdapter implements ProviderAdapter {
  readonly driver = "claude-code" as const;
  readonly capabilities: ExtendedProviderCapabilities = {
    supportsStreaming: true,
    supportsResume: true,
    supportsInterrupt: true,
    supportsSubagents: true,
    supportsPlanMode: true,
    supportsToolApprovals: true,
    supportsImages: true,
    supportsLocalModels: false,
    supportsMultiThreadPerSession: false,
    supportsActiveSteering: false,
    canRollbackThread: false,
    supportsNativeHistoryInjection: false,
    supportsInSessionModelSwitch: false,
    runtimePolicy: "native",
    offeredRuntimeModes: ["supervised", "accept-edits", "plan", "full-access"],
  };

  private readonly spawnFn: SpawnFn;
  private readonly catalog: LocalModelCatalog;
  private readonly getUid: () => number | undefined;
  private readonly baseEnv: Record<string, string | undefined>;

  constructor(options?: ClaudeCodeAdapterOptions) {
    this.spawnFn = options?.spawnFn ?? defaultSpawnFn;
    this.catalog = options?.catalog ?? new LocalModelCatalog();
    this.getUid = options?.getUid ?? (() => process.getuid?.());
    this.baseEnv = options?.baseEnv ?? process.env;
  }

  async probe(config: ProviderInstanceConfig): Promise<ProviderAvailability> {
    const env = buildCleanProviderEnv(this.baseEnv, config.env);
    return probeCliVersion(config.command ?? "claude", env, this.spawnFn);
  }

  async checkAvailability(config: ProviderInstanceConfig): Promise<ProviderAvailability> {
    return this.probe(config);
  }

  async listModels(_config: ProviderInstanceConfig): Promise<ModelDescriptor[]> {
    return this.catalog.listModels("claude-code");
  }

  async createSession(
    config: ProviderInstanceConfig,
    cwd: string,
  ): Promise<ProviderSessionRuntime> {
    return new ClaudeCodeSessionRuntime(config, cwd, this.spawnFn, this.getUid, this.baseEnv);
  }
}
