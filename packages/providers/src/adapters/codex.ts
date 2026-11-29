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
import { type ExtendedProviderCapabilities, toRuntimeMode } from "../transition.js";
import {
  type ChildProcessLike,
  type SpawnFn,
  defaultSpawnFn,
  probeCliVersion,
} from "./subprocess.js";

export interface CodexAdapterOptions {
  spawnFn?: SpawnFn;
  catalog?: LocalModelCatalog;
  baseEnv?: Record<string, string | undefined>;
}

export interface CodexSessionRuntime extends ProviderSessionRuntime {
  steerTurn(text: string): Promise<void>;
  rollbackThread(turns?: number): Promise<void>;
}

interface PendingRpcCall {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

class CodexAppServerSession implements CodexSessionRuntime {
  readonly sessionId: string;
  readonly providerId: string;

  private readonly config: ProviderInstanceConfig;
  private readonly cwd: string;
  private readonly spawnFn: SpawnFn;
  private readonly baseEnv: Record<string, string | undefined>;
  private readonly listeners = new Set<(event: ProviderEvent) => void>();
  private readonly pendingCalls = new Map<string, PendingRpcCall>();
  private readonly pendingServerRequests = new Map<string, string | number>();

  private child: ChildProcessLike | null = null;
  private rpcCounter = 0;
  private nativeThreadId: string | null = null;
  private activeTurnId: string | null = null;
  private activeThreadId: string | null = null;
  private disposed = false;

  constructor(
    config: ProviderInstanceConfig,
    cwd: string,
    spawnFn: SpawnFn,
    baseEnv: Record<string, string | undefined>,
  ) {
    this.sessionId = `codex_${config.id}_${crypto.randomUUID()}`;
    this.providerId = config.id;
    this.config = config;
    this.cwd = cwd;
    this.spawnFn = spawnFn;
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

  private ensureProcess(cwd: string): ChildProcessLike {
    if (this.child) {
      return this.child;
    }
    const env = buildCleanProviderEnv(this.baseEnv, this.config.env);
    const command = this.config.command ?? "codex";
    const args = ["app-server", ...(this.config.args ?? [])];
    const child = this.spawnFn(command, args, {
      cwd: cwd || this.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
    });
    this.child = child;

    if (child.stdout) {
      const rl = readline.createInterface({ input: child.stdout });
      rl.on("line", (line) => {
        this.handleRpcLine(line);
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
      this.child = null;
      for (const [, pending] of this.pendingCalls) {
        pending.reject(new Error("Codex app-server exited before responding."));
      }
      this.pendingCalls.clear();

      if (this.activeTurnId) {
        const turnId = this.activeTurnId;
        this.activeTurnId = null;
        this.emit({
          type: "turn_completed",
          turnId,
          status: code === 0 ? "completed" : "failed",
          error: code === 0 ? undefined : sanitizeProviderError({ code: "PROCESS_EXITED" }).message,
        });
      }
    });

    return child;
  }

  private sendRequest(
    method: string,
    params: Record<string, unknown>,
    cwd?: string,
  ): Promise<unknown> {
    const child = this.ensureProcess(cwd ?? this.cwd);
    const id = `rpc_${++this.rpcCounter}`;
    const message = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    });
    return new Promise<unknown>((resolve, reject) => {
      this.pendingCalls.set(id, { resolve, reject });
      child.stdin?.write(`${message}\n`);
    });
  }

  private handleRpcLine(rawLine: string): void {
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

    // JSON-RPC response to our outgoing request
    if (typeof msg.id === "string" && this.pendingCalls.has(msg.id) && !("method" in msg)) {
      const pending = this.pendingCalls.get(msg.id);
      this.pendingCalls.delete(msg.id);
      if (pending) {
        if ("error" in msg && msg.error) {
          pending.reject(new Error("JSON-RPC error response"));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    // Server-initiated notification or request
    const method = typeof msg.method === "string" ? msg.method : "";
    const params =
      typeof msg.params === "object" && msg.params !== null
        ? (msg.params as Record<string, unknown>)
        : {};

    if (method === "approval/request" || method === "item/approval") {
      const requestId =
        typeof params.requestId === "string" ? params.requestId : `req_${crypto.randomUUID()}`;
      if (typeof msg.id === "string" || typeof msg.id === "number") {
        this.pendingServerRequests.set(requestId, msg.id);
      }
      this.emit({
        type: "runtime_request",
        request: {
          id: requestId,
          runId: this.activeTurnId ?? "unknown",
          threadId: this.activeThreadId ?? "unknown",
          kind: params.kind === "file_write_approval" ? "file_write_approval" : "command_approval",
          title: typeof params.title === "string" ? params.title : "Codex approval required",
          command: typeof params.command === "string" ? params.command : undefined,
          filePath: typeof params.filePath === "string" ? params.filePath : undefined,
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

    if (method === "item/delta" && typeof params.delta === "string") {
      this.emit({
        type: "text_delta",
        itemId: typeof params.itemId === "string" ? params.itemId : `item_${crypto.randomUUID()}`,
        delta: params.delta,
      });
      return;
    }

    if (method === "reasoning/delta" && typeof params.delta === "string") {
      this.emit({
        type: "reasoning_delta",
        itemId: typeof params.itemId === "string" ? params.itemId : `reason_${crypto.randomUUID()}`,
        delta: params.delta,
      });
      return;
    }

    if (method === "tool/call" && typeof params.toolName === "string") {
      this.emit({
        type: "tool_call",
        callId: typeof params.callId === "string" ? params.callId : `call_${crypto.randomUUID()}`,
        toolName: params.toolName,
        input: params.input ?? {},
      });
      return;
    }

    if (method === "tool/result" && typeof params.toolName === "string") {
      this.emit({
        type: "tool_result",
        callId: typeof params.callId === "string" ? params.callId : "unknown",
        toolName: params.toolName,
        output: params.output ?? null,
        isError: params.isError === true,
      });
      return;
    }

    if (method === "usage/updated") {
      this.emit({
        type: "usage_updated",
        inputTokens: typeof params.inputTokens === "number" ? params.inputTokens : 0,
        outputTokens: typeof params.outputTokens === "number" ? params.outputTokens : 0,
        cacheReadTokens:
          typeof params.cachedInputTokens === "number" ? params.cachedInputTokens : undefined,
      });
      return;
    }

    if (method === "turn/completed") {
      const turnId =
        typeof params.turnId === "string" ? params.turnId : (this.activeTurnId ?? "unknown");
      this.activeTurnId = null;
      const status =
        params.status === "failed" || params.status === "cancelled" ? params.status : "completed";
      this.emit({
        type: "turn_completed",
        turnId,
        status,
        error: typeof params.error === "string" ? params.error : undefined,
      });
    }
  }

  async startTurn(input: TurnInput): Promise<void> {
    if (this.disposed) {
      throw new Error("CodexAppServerSession has been disposed.");
    }

    this.activeThreadId = input.threadId;
    this.activeTurnId = input.runId;
    const normalizedModel = normalizeModelSelection(input.modelId ?? this.config.defaultModelId);
    const runtimeMode = toRuntimeMode(input.permissionMode);

    if (!this.nativeThreadId) {
      if (input.resumeSessionId) {
        const resumed = (await this.sendRequest(
          "thread/resume",
          {
            threadId: input.resumeSessionId,
            cwd: input.cwd || this.cwd,
            runtimeMode,
            ...(normalizedModel ? { model: normalizedModel } : {}),
          },
          input.cwd,
        )) as Record<string, unknown> | undefined;
        this.nativeThreadId =
          typeof resumed?.threadId === "string" ? resumed.threadId : input.resumeSessionId;
      } else {
        const started = (await this.sendRequest(
          "thread/start",
          {
            cwd: input.cwd || this.cwd,
            runtimeMode,
            ...(normalizedModel ? { model: normalizedModel } : {}),
            ...(input.handoff ? { history: input.handoff.recentTurns } : {}),
          },
          input.cwd,
        )) as Record<string, unknown> | undefined;
        this.nativeThreadId =
          typeof started?.threadId === "string" ? started.threadId : this.sessionId;
      }

      this.emit({
        type: "session_started",
        sessionId: this.nativeThreadId,
        modelId: normalizedModel,
      });
    }

    this.emit({ type: "turn_started", turnId: input.runId });

    await this.sendRequest(
      "turn/start",
      {
        threadId: this.nativeThreadId,
        turnId: input.runId,
        prompt: input.handoff ? `${input.handoff.summary}\n\n${input.prompt}` : input.prompt,
        runtimeMode,
        ...(normalizedModel ? { model: normalizedModel } : {}),
      },
      input.cwd,
    );
  }

  async steerTurn(text: string): Promise<void> {
    if (!this.nativeThreadId || !this.activeTurnId) {
      throw new Error("Cannot steer turn when no active turn exists.");
    }
    await this.sendRequest("turn/steer", {
      threadId: this.nativeThreadId,
      turnId: this.activeTurnId,
      input: text,
    });
  }

  async rollbackThread(turns = 1): Promise<void> {
    if (!this.nativeThreadId) {
      throw new Error("Cannot rollback thread before thread is initialized.");
    }
    await this.sendRequest("thread/rollback", {
      threadId: this.nativeThreadId,
      turns: Math.max(1, Math.floor(turns)),
    });
  }

  async respondToRequest(requestId: string, response: RuntimeRequestResolution): Promise<void> {
    if (!this.child?.stdin) {
      return;
    }
    const serverRpcId = this.pendingServerRequests.get(requestId);
    if (serverRpcId !== undefined) {
      this.pendingServerRequests.delete(requestId);
      const rpcResponse = JSON.stringify({
        jsonrpc: "2.0",
        id: serverRpcId,
        result: {
          requestId,
          decision: response.decision,
          text: response.text,
        },
      });
      this.child.stdin.write(`${rpcResponse}\n`);
      return;
    }

    await this.sendRequest("approval/respond", {
      requestId,
      decision: response.decision,
      text: response.text,
    });
  }

  async interrupt(): Promise<void> {
    if (this.nativeThreadId && this.activeTurnId && this.child?.stdin) {
      try {
        await this.sendRequest("turn/interrupt", {
          threadId: this.nativeThreadId,
          turnId: this.activeTurnId,
        });
      } catch {
        // Fall through to signal if RPC fails
      }
    } else if (this.child?.pid) {
      safeKillProcessGroup(this.child.pid, "SIGINT");
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.child?.pid) {
      safeKillProcessGroup(this.child.pid, "SIGTERM");
    }
    this.child = null;
    this.pendingCalls.clear();
    this.pendingServerRequests.clear();
    this.listeners.clear();
  }
}

/**
 * Local Codex `app-server` adapter over bidirectional newline-delimited JSON-RPC.
 * Keyed by `instanceId` with `~`-expanded `CODEX_HOME`.
 */
export class CodexAdapter implements ProviderAdapter {
  readonly driver = "codex" as const;
  readonly capabilities: ExtendedProviderCapabilities = {
    supportsStreaming: true,
    supportsResume: true,
    supportsInterrupt: true,
    supportsSubagents: true,
    supportsPlanMode: true,
    supportsToolApprovals: true,
    supportsImages: true,
    supportsLocalModels: false,
    supportsMultiThreadPerSession: true,
    supportsActiveSteering: true,
    canRollbackThread: true,
    supportsNativeHistoryInjection: true,
    supportsInSessionModelSwitch: true,
    runtimePolicy: "native",
    offeredRuntimeModes: ["supervised", "accept-edits", "plan", "full-access"],
  };

  private readonly spawnFn: SpawnFn;
  private readonly catalog: LocalModelCatalog;
  private readonly baseEnv: Record<string, string | undefined>;

  constructor(options?: CodexAdapterOptions) {
    this.spawnFn = options?.spawnFn ?? defaultSpawnFn;
    this.catalog = options?.catalog ?? new LocalModelCatalog();
    this.baseEnv = options?.baseEnv ?? process.env;
  }

  async probe(config: ProviderInstanceConfig): Promise<ProviderAvailability> {
    const env = buildCleanProviderEnv(this.baseEnv, config.env);
    return probeCliVersion(config.command ?? "codex", env, this.spawnFn);
  }

  async checkAvailability(config: ProviderInstanceConfig): Promise<ProviderAvailability> {
    return this.probe(config);
  }

  async listModels(_config: ProviderInstanceConfig): Promise<ModelDescriptor[]> {
    return this.catalog.listModels("codex");
  }

  async createSession(config: ProviderInstanceConfig, cwd: string): Promise<CodexSessionRuntime> {
    return new CodexAppServerSession(config, cwd, this.spawnFn, this.baseEnv);
  }
}
