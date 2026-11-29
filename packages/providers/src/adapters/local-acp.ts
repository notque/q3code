import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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
import { LocalModelCatalog } from "../catalog.js";
import {
  buildCleanProviderEnv,
  safeKillProcessGroup,
  sanitizeProviderError,
} from "../env-hygiene.js";
import type { ExtendedProviderCapabilities } from "../transition.js";
import {
  type ChildProcessLike,
  type SpawnFn,
  defaultSpawnFn,
  probeCliVersion,
} from "./subprocess.js";

export const MAX_CLIENT_BOUNDARY_PATHS = 256;

export type ClientBoundaryOperation = "read" | "write" | "delete" | "execute" | "unknown";

export interface ClientBoundaryApprovalRequest {
  operation: ClientBoundaryOperation;
  locations?: ReadonlyArray<{ path?: string } | string>;
  diffs?: ReadonlyArray<{
    path?: string;
    oldPath?: string;
    newPath?: string;
  }>;
  rawInput?: unknown;
}

export interface ClientBoundaryDecision {
  allowed: boolean;
  reason: string;
  checkedPaths: string[];
  rejectedPath?: string;
}

export interface EvaluateClientBoundaryOptions {
  realpathSync?: (targetPath: string) => string;
}

const URL_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:[\\/]/;
const UNC_PATH_PATTERN = /^\\\\/;

const PATH_FIELD_KEYS: ReadonlySet<string> = new Set([
  "path",
  "filePath",
  "file_path",
  "targetPath",
  "target_path",
  "sourcePath",
  "source_path",
  "oldPath",
  "old_path",
  "newPath",
  "new_path",
  "cwd",
  "directory",
  "dir",
  "filename",
  "file",
]);

function extractPathsFromUnknown(value: unknown, out: string[], depth = 0): void {
  if (depth > 8 || out.length > MAX_CLIENT_BOUNDARY_PATHS + 1) {
    return;
  }
  if (typeof value !== "object" || value === null) {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      extractPathsFromUnknown(item, out, depth + 1);
    }
    return;
  }

  const record = value as Record<string, unknown>;
  for (const [key, fieldVal] of Object.entries(record)) {
    if (PATH_FIELD_KEYS.has(key)) {
      if (typeof fieldVal === "string") {
        out.push(fieldVal);
      } else if (Array.isArray(fieldVal)) {
        for (const entry of fieldVal) {
          if (typeof entry === "string") {
            out.push(entry);
          }
        }
      }
    } else if (typeof fieldVal === "object" && fieldVal !== null) {
      extractPathsFromUnknown(fieldVal, out, depth + 1);
    }
  }
}

function canonicalizeWithExistingAncestor(
  targetPath: string,
  realpathSync: (p: string) => string,
): string {
  const resolved = path.resolve(targetPath);
  const trailingSegments: string[] = [];
  let cursor = resolved;

  while (true) {
    try {
      const realBase = realpathSync(cursor);
      return trailingSegments.length === 0
        ? realBase
        : path.join(realBase, ...trailingSegments.reverse());
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        // Reached filesystem root without finding an existing ancestor
        return resolved;
      }
      trailingSegments.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isWithinRoot(canonicalTarget: string, canonicalRoot: string): boolean {
  const rel = path.relative(canonicalRoot, canonicalTarget);
  if (rel === "") {
    return true;
  }
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

/**
 * Fail-closed client-boundary approval evaluator for Local ACP providers.
 *
 * - Never auto-approves `"unknown"` operations.
 * - Extracts all touched paths from `locations`, `diffs`, and `rawInput`.
 * - Rejects requests referencing >256 paths.
 * - Rejects empty paths, NUL bytes, leading `~`, URL schemes, Windows drive prefixes, and UNC paths.
 * - Canonicalizes nearest existing ancestors via `realpath` to block symlink escapes outside `workspaceRoot`.
 */
export function evaluateClientBoundaryApproval(
  request: ClientBoundaryApprovalRequest,
  workspaceRoot: string,
  options?: EvaluateClientBoundaryOptions,
): ClientBoundaryDecision {
  const realpathSync = options?.realpathSync ?? fs.realpathSync;

  if (request.operation === "unknown") {
    return {
      allowed: false,
      reason: "Client-boundary policy never auto-approves unknown operations.",
      checkedPaths: [],
    };
  }

  if (!workspaceRoot || workspaceRoot.trim().length === 0) {
    return {
      allowed: false,
      reason: "Workspace root is missing or empty.",
      checkedPaths: [],
    };
  }

  let canonicalWorkspaceRoot: string;
  try {
    canonicalWorkspaceRoot = canonicalizeWithExistingAncestor(workspaceRoot, realpathSync);
  } catch {
    return {
      allowed: false,
      reason: "Failed to canonicalize workspace root.",
      checkedPaths: [],
    };
  }

  const extractedPaths: string[] = [];

  if (request.locations) {
    for (const loc of request.locations) {
      if (typeof loc === "string") {
        extractedPaths.push(loc);
      } else if (typeof loc.path === "string") {
        extractedPaths.push(loc.path);
      }
    }
  }

  if (request.diffs) {
    for (const diff of request.diffs) {
      if (typeof diff.path === "string") {
        extractedPaths.push(diff.path);
      }
      if (typeof diff.oldPath === "string") {
        extractedPaths.push(diff.oldPath);
      }
      if (typeof diff.newPath === "string") {
        extractedPaths.push(diff.newPath);
      }
    }
  }

  if (request.rawInput !== undefined) {
    extractPathsFromUnknown(request.rawInput, extractedPaths);
  }

  if (extractedPaths.length > MAX_CLIENT_BOUNDARY_PATHS) {
    return {
      allowed: false,
      reason: `Request exceeds maximum allowed path count (${MAX_CLIENT_BOUNDARY_PATHS}).`,
      checkedPaths: extractedPaths.slice(0, MAX_CLIENT_BOUNDARY_PATHS),
    };
  }

  const checkedPaths: string[] = [];

  for (const rawPath of extractedPaths) {
    if (rawPath.length === 0) {
      return {
        allowed: false,
        reason: "Rejected empty path in client-boundary request.",
        checkedPaths,
        rejectedPath: rawPath,
      };
    }

    if (rawPath.includes("\0")) {
      return {
        allowed: false,
        reason: "Rejected path containing NUL byte.",
        checkedPaths,
        rejectedPath: rawPath,
      };
    }

    if (rawPath.startsWith("~")) {
      return {
        allowed: false,
        reason: "Rejected path with tilde home prefix.",
        checkedPaths,
        rejectedPath: rawPath,
      };
    }

    if (URL_SCHEME_PATTERN.test(rawPath)) {
      return {
        allowed: false,
        reason: "Rejected path with URL scheme prefix.",
        checkedPaths,
        rejectedPath: rawPath,
      };
    }

    if (WINDOWS_DRIVE_PATTERN.test(rawPath) || UNC_PATH_PATTERN.test(rawPath)) {
      return {
        allowed: false,
        reason: "Rejected path with Windows drive or UNC prefix.",
        checkedPaths,
        rejectedPath: rawPath,
      };
    }

    const candidateAbs = path.isAbsolute(rawPath)
      ? path.resolve(rawPath)
      : path.resolve(canonicalWorkspaceRoot, rawPath);

    const canonicalCandidate = canonicalizeWithExistingAncestor(candidateAbs, realpathSync);

    if (!isWithinRoot(canonicalCandidate, canonicalWorkspaceRoot)) {
      return {
        allowed: false,
        reason: "Rejected path escaping canonical workspace root.",
        checkedPaths,
        rejectedPath: rawPath,
      };
    }

    checkedPaths.push(canonicalCandidate);
  }

  return {
    allowed: true,
    reason: "All touched paths reside within the canonical workspace root.",
    checkedPaths,
  };
}

export interface LocalAcpAdapterOptions {
  spawnFn?: SpawnFn;
  catalog?: LocalModelCatalog;
  baseEnv?: Record<string, string | undefined>;
  realpathSync?: (targetPath: string) => string;
}

interface PendingRpc {
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
}

class LocalAcpSessionRuntime implements ProviderSessionRuntime {
  readonly sessionId: string;
  readonly providerId: string;

  private readonly config: ProviderInstanceConfig;
  private readonly cwd: string;
  private readonly spawnFn: SpawnFn;
  private readonly baseEnv: Record<string, string | undefined>;
  private readonly realpathSync?: (targetPath: string) => string;
  private readonly listeners = new Set<(event: ProviderEvent) => void>();
  private readonly pendingCalls = new Map<string, PendingRpc>();
  private readonly pendingPermissions = new Map<string, string | number>();

  private child: ChildProcessLike | null = null;
  private rpcCounter = 0;
  private acpSessionId: string | null = null;
  private activeTurnId: string | null = null;
  private activeThreadId: string | null = null;
  private disposed = false;

  constructor(
    config: ProviderInstanceConfig,
    cwd: string,
    spawnFn: SpawnFn,
    baseEnv: Record<string, string | undefined>,
    realpathSync?: (targetPath: string) => string,
  ) {
    this.sessionId = `acp_${config.id}_${crypto.randomUUID()}`;
    this.providerId = config.id;
    this.config = config;
    this.cwd = cwd;
    this.spawnFn = spawnFn;
    this.baseEnv = baseEnv;
    this.realpathSync = realpathSync;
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
    const command = this.config.command?.trim();
    if (!command) {
      const err = new Error("Local ACP provider requires an explicit command.") as Error & {
        code: string;
      };
      err.code = "INVALID_CONFIG";
      throw err;
    }

    // Strictly literal argv array, shell: false — zero shell expansion, zero remote downloaders.
    const args = [...(this.config.args ?? [])];
    const env = buildCleanProviderEnv(this.baseEnv, this.config.env);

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
        pending.reject(new Error("Local ACP subprocess exited."));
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
    const id = `acp_rpc_${++this.rpcCounter}`;
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    });
    return new Promise<unknown>((resolve, reject) => {
      this.pendingCalls.set(id, { resolve, reject });
      child.stdin?.write(`${payload}\n`);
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

    if (typeof msg.id === "string" && this.pendingCalls.has(msg.id) && !("method" in msg)) {
      const pending = this.pendingCalls.get(msg.id);
      this.pendingCalls.delete(msg.id);
      if (pending) {
        if ("error" in msg && msg.error) {
          pending.reject(new Error("ACP JSON-RPC error response"));
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    const method = typeof msg.method === "string" ? msg.method : "";
    const params =
      typeof msg.params === "object" && msg.params !== null
        ? (msg.params as Record<string, unknown>)
        : {};

    if (method === "session/request_permission") {
      const requestId = `acp_perm_${crypto.randomUUID()}`;
      const operation =
        params.operation === "read" ||
        params.operation === "write" ||
        params.operation === "delete" ||
        params.operation === "execute"
          ? params.operation
          : "unknown";

      const decision = evaluateClientBoundaryApproval(
        {
          operation,
          locations: Array.isArray(params.locations)
            ? (params.locations as Array<{ path?: string } | string>)
            : undefined,
          diffs: Array.isArray(params.diffs)
            ? (params.diffs as Array<{
                path?: string;
                oldPath?: string;
                newPath?: string;
              }>)
            : undefined,
          rawInput: params.rawInput,
        },
        this.cwd,
        { realpathSync: this.realpathSync },
      );

      if (!decision.allowed && (typeof msg.id === "string" || typeof msg.id === "number")) {
        // Fail closed immediately on boundary violations
        const denyPayload = JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            outcome: "denied",
            reason: decision.reason,
          },
        });
        this.child?.stdin?.write(`${denyPayload}\n`);
        this.emit({
          type: "error",
          code: "APPROVAL_DENIED",
          message: decision.reason,
          recoverable: true,
        });
        return;
      }

      if (typeof msg.id === "string" || typeof msg.id === "number") {
        this.pendingPermissions.set(requestId, msg.id);
      }
      this.emit({
        type: "runtime_request",
        request: {
          id: requestId,
          runId: this.activeTurnId ?? "unknown",
          threadId: this.activeThreadId ?? "unknown",
          kind: operation === "execute" ? "command_approval" : "file_write_approval",
          title: `ACP ${operation} approval`,
          description: decision.reason,
          capability: {
            canApprove: true,
            canApproveSession: false,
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

    if (method === "session/update") {
      const update =
        typeof params.update === "object" && params.update !== null
          ? (params.update as Record<string, unknown>)
          : params;
      if (typeof update.text === "string") {
        this.emit({
          type: "text_delta",
          itemId:
            typeof update.itemId === "string" ? update.itemId : `acp_item_${crypto.randomUUID()}`,
          delta: update.text,
        });
      }
    }
  }

  async startTurn(input: TurnInput): Promise<void> {
    if (this.disposed) {
      throw new Error("LocalAcpSessionRuntime has been disposed.");
    }
    this.activeThreadId = input.threadId;
    this.activeTurnId = input.runId;

    if (!this.acpSessionId) {
      await this.sendRequest(
        "initialize",
        {
          protocolVersion: 1,
          clientInfo: { name: "q3code", version: "0.1.0" },
        },
        input.cwd,
      );
      const created = (await this.sendRequest(
        "session/new",
        {
          cwd: input.cwd || this.cwd,
        },
        input.cwd,
      )) as Record<string, unknown> | undefined;
      this.acpSessionId =
        typeof created?.sessionId === "string" ? created.sessionId : this.sessionId;
      this.emit({
        type: "session_started",
        sessionId: this.acpSessionId,
      });
    }

    this.emit({ type: "turn_started", turnId: input.runId });

    const promptText = input.handoff ? `${input.handoff.summary}\n\n${input.prompt}` : input.prompt;

    await this.sendRequest(
      "session/prompt",
      {
        sessionId: this.acpSessionId,
        prompt: [{ type: "text", text: promptText }],
      },
      input.cwd,
    );

    if (this.activeTurnId === input.runId) {
      this.activeTurnId = null;
      this.emit({
        type: "turn_completed",
        turnId: input.runId,
        status: "completed",
      });
    }
  }

  async respondToRequest(requestId: string, response: RuntimeRequestResolution): Promise<void> {
    const rpcId = this.pendingPermissions.get(requestId);
    if (rpcId === undefined || !this.child?.stdin) {
      return;
    }
    this.pendingPermissions.delete(requestId);
    const payload = JSON.stringify({
      jsonrpc: "2.0",
      id: rpcId,
      result: {
        outcome: response.decision === "deny" ? "denied" : "approved",
      },
    });
    this.child.stdin.write(`${payload}\n`);
  }

  async interrupt(): Promise<void> {
    if (this.acpSessionId && this.child?.stdin) {
      const notification = JSON.stringify({
        jsonrpc: "2.0",
        method: "session/cancel",
        params: { sessionId: this.acpSessionId },
      });
      this.child.stdin.write(`${notification}\n`);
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
    this.pendingCalls.clear();
    this.pendingPermissions.clear();
    this.listeners.clear();
  }
}

/**
 * Strict local Agent Client Protocol (ACP) adapter over stdio JSON-RPC.
 * Spawns a user-configured local binary with literal argv (no shell, no remote downloads).
 */
export class LocalAcpAdapter implements ProviderAdapter {
  readonly driver = "local-acp" as const;
  readonly capabilities: ExtendedProviderCapabilities = {
    supportsStreaming: true,
    supportsResume: false,
    supportsInterrupt: true,
    supportsSubagents: false,
    supportsPlanMode: false,
    supportsToolApprovals: true,
    supportsImages: false,
    supportsLocalModels: true,
    supportsMultiThreadPerSession: false,
    supportsActiveSteering: false,
    canRollbackThread: false,
    supportsNativeHistoryInjection: false,
    supportsInSessionModelSwitch: false,
    runtimePolicy: "client-boundary",
    offeredRuntimeModes: ["supervised", "accept-edits"],
  };

  private readonly spawnFn: SpawnFn;
  private readonly catalog: LocalModelCatalog;
  private readonly baseEnv: Record<string, string | undefined>;
  private readonly realpathSync?: (targetPath: string) => string;

  constructor(options?: LocalAcpAdapterOptions) {
    this.spawnFn = options?.spawnFn ?? defaultSpawnFn;
    this.catalog = options?.catalog ?? new LocalModelCatalog();
    this.baseEnv = options?.baseEnv ?? process.env;
    this.realpathSync = options?.realpathSync;
  }

  async probe(config: ProviderInstanceConfig): Promise<ProviderAvailability> {
    const command = config.command?.trim();
    if (!command) {
      return {
        available: false,
        reason: sanitizeProviderError({ code: "INVALID_CONFIG" }).message,
      };
    }
    const env = buildCleanProviderEnv(this.baseEnv, config.env);
    return probeCliVersion(command, env, this.spawnFn);
  }

  async checkAvailability(config: ProviderInstanceConfig): Promise<ProviderAvailability> {
    return this.probe(config);
  }

  async listModels(_config: ProviderInstanceConfig): Promise<ModelDescriptor[]> {
    return this.catalog.listModels("local-acp");
  }

  async createSession(
    config: ProviderInstanceConfig,
    cwd: string,
  ): Promise<ProviderSessionRuntime> {
    return new LocalAcpSessionRuntime(config, cwd, this.spawnFn, this.baseEnv, this.realpathSync);
  }
}
