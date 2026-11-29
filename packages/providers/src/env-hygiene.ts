import os from "node:os";
import path from "node:path";

/**
 * Host session, multiplexer, and runtime environment variables that must never
 * leak into spawned provider subprocesses.
 */
export const STRIPPED_HOST_ENV_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_HOST_SESSION_ID",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CLAUDE_AGENT_SDK_VERSION",
  "ELECTRON_RUN_AS_NODE",
  "ELECTRON_RENDERER_PORT",
  "LD_LIBRARY_PATH",
  "TMUX",
  "TMUX_PANE",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
] as const;

const STRIPPED_HOST_ENV_SET: ReadonlySet<string> = new Set(STRIPPED_HOST_ENV_VARS);

/**
 * Patterns identifying unrelated ambient credentials that should not be
 * inherited implicitly from the parent process environment.
 */
const AMBIENT_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /^AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|SECURITY_TOKEN)$/i,
  /^(GITHUB|GH|GITLAB|NPM|PNPM|PYPI|DOCKER|SLACK|STRIPE|TWILIO)_TOKEN$/i,
  /^(DATABASE|REDIS|POSTGRES|MONGO)_URL$/i,
  /_(SECRET|SECRET_KEY|ACCESS_TOKEN|REFRESH_TOKEN|PRIVATE_KEY|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS)$/i,
];

const TILDE_EXPAND_ENV_KEYS: ReadonlySet<string> = new Set(["CODEX_HOME", "CLAUDE_CONFIG_DIR"]);

export interface BuildCleanProviderEnvOptions {
  homeDir?: string;
  preserveKeys?: readonly string[];
}

/**
 * Expands a leading `~` or `~/` (or `~\` on Windows) against the supplied home directory.
 */
export function expandLeadingTilde(value: string, homeDir?: string): string {
  if (value === "~") {
    return homeDir ?? os.homedir();
  }
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    const resolvedHome = homeDir ?? os.homedir();
    return path.join(resolvedHome, value.slice(2));
  }
  return value;
}

function isAmbientCredentialVar(key: string): boolean {
  for (const pattern of AMBIENT_CREDENTIAL_PATTERNS) {
    if (pattern.test(key)) {
      return true;
    }
  }
  return false;
}

/**
 * Builds a sanitized environment object for provider subprocess execution.
 *
 * - Strips host session, multiplexer, and runtime variables.
 * - Drops unrelated ambient credentials from `baseEnv`.
 * - Applies explicit `overrides` (still blocking stripped host session vars).
 * - Expands leading `~` in `CODEX_HOME` and `CLAUDE_CONFIG_DIR`.
 */
export function buildCleanProviderEnv(
  baseEnv: Record<string, string | undefined>,
  overrides?: Record<string, string | undefined>,
  options?: BuildCleanProviderEnvOptions,
): Record<string, string> {
  const homeDir = options?.homeDir ?? baseEnv.HOME ?? baseEnv.USERPROFILE ?? os.homedir();
  const preserveSet = new Set(options?.preserveKeys ?? []);
  const result: Record<string, string> = {};

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) {
      continue;
    }
    if (STRIPPED_HOST_ENV_SET.has(key)) {
      continue;
    }
    if (!preserveSet.has(key) && isAmbientCredentialVar(key)) {
      continue;
    }
    result[key] = TILDE_EXPAND_ENV_KEYS.has(key) ? expandLeadingTilde(value, homeDir) : value;
  }

  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (STRIPPED_HOST_ENV_SET.has(key)) {
        continue;
      }
      if (value === undefined) {
        delete result[key];
        continue;
      }
      result[key] = TILDE_EXPAND_ENV_KEYS.has(key) ? expandLeadingTilde(value, homeDir) : value;
    }
  }

  return result;
}

export type KillFn = (pid: number, signal?: NodeJS.Signals | number) => true;

/**
 * Terminates a subprocess and its process group safely.
 *
 * Guards strictly against `pid <= 1` (which would signal the current process
 * group or init/PID 1) before calling `kill(-pid, signal)`, falling back to
 * `kill(pid, signal)` on Windows or when `EPERM` is returned.
 */
export function safeKillProcessGroup(
  pid: number | undefined | null,
  signal: NodeJS.Signals | number = "SIGTERM",
  killFn: KillFn = process.kill.bind(process),
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 1) {
    return false;
  }

  if (platform === "win32") {
    try {
      killFn(pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  try {
    killFn(-pid, signal);
    return true;
  } catch (error: unknown) {
    const code = extractErrorCode(error);
    if (code === "EPERM" || code === "ESRCH") {
      try {
        killFn(pid, signal);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }
}

export type ProviderErrorCode =
  | "BINARY_NOT_FOUND"
  | "PERMISSION_DENIED"
  | "SPAWN_FAILED"
  | "PROCESS_EXITED"
  | "PROTOCOL_ERROR"
  | "TIMEOUT"
  | "INVALID_CONFIG"
  | "APPROVAL_DENIED"
  | "UNSUPPORTED_MODE"
  | "INTERNAL_ERROR";

export interface SanitizedProviderError {
  code: ProviderErrorCode;
  message: string;
  recoverable: boolean;
}

const FIXED_ERROR_MESSAGES: Record<ProviderErrorCode, { message: string; recoverable: boolean }> = {
  BINARY_NOT_FOUND: {
    message: "Provider executable was not found on the local PATH.",
    recoverable: false,
  },
  PERMISSION_DENIED: {
    message: "Provider operation was denied due to insufficient permissions.",
    recoverable: false,
  },
  SPAWN_FAILED: {
    message: "Failed to start the local provider subprocess.",
    recoverable: true,
  },
  PROCESS_EXITED: {
    message: "Local provider subprocess exited unexpectedly.",
    recoverable: true,
  },
  PROTOCOL_ERROR: {
    message: "Provider emitted a malformed or unexpected protocol message.",
    recoverable: true,
  },
  TIMEOUT: {
    message: "Provider operation timed out before completing.",
    recoverable: true,
  },
  INVALID_CONFIG: {
    message: "Provider instance configuration is invalid.",
    recoverable: false,
  },
  APPROVAL_DENIED: {
    message: "Provider request was rejected by approval policy.",
    recoverable: true,
  },
  UNSUPPORTED_MODE: {
    message: "Requested permission mode is not supported in the current environment.",
    recoverable: false,
  },
  INTERNAL_ERROR: {
    message: "An unexpected local provider error occurred.",
    recoverable: true,
  },
};

function extractErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") {
      return code;
    }
  }
  return undefined;
}

function extractRawMessage(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  if (typeof err === "string") {
    return err;
  }
  if (typeof err === "object" && err !== null && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string") {
      return msg;
    }
  }
  return "";
}

/**
 * Maps arbitrary spawn, OS, or protocol errors to fixed safe reason codes and
 * messages without ever leaking tokens, credentials, or raw environment dumps.
 */
export function sanitizeProviderError(err: unknown): SanitizedProviderError {
  const rawCode = extractErrorCode(err);
  if (rawCode && rawCode in FIXED_ERROR_MESSAGES) {
    const typedCode = rawCode as ProviderErrorCode;
    const fixed = FIXED_ERROR_MESSAGES[typedCode];
    return {
      code: typedCode,
      message: fixed.message,
      recoverable: fixed.recoverable,
    };
  }

  let mappedCode: ProviderErrorCode = "INTERNAL_ERROR";
  const rawMessage = extractRawMessage(err).toLowerCase();

  if (rawCode === "ENOENT" || rawMessage.includes("enoent")) {
    mappedCode = "BINARY_NOT_FOUND";
  } else if (
    rawCode === "EACCES" ||
    rawCode === "EPERM" ||
    rawMessage.includes("eacces") ||
    rawMessage.includes("eperm")
  ) {
    mappedCode = "PERMISSION_DENIED";
  } else if (
    rawCode === "ETIMEDOUT" ||
    rawCode === "ABORT_ERR" ||
    rawMessage.includes("timeout") ||
    rawMessage.includes("timed out")
  ) {
    mappedCode = "TIMEOUT";
  } else if (
    rawMessage.includes("json") ||
    rawMessage.includes("protocol") ||
    rawMessage.includes("rpc") ||
    rawMessage.includes("unexpected token")
  ) {
    mappedCode = "PROTOCOL_ERROR";
  } else if (rawMessage.includes("spawn") || rawCode === "EAGAIN" || rawCode === "EMFILE") {
    mappedCode = "SPAWN_FAILED";
  } else if (rawMessage.includes("exit") || rawMessage.includes("closed")) {
    mappedCode = "PROCESS_EXITED";
  } else if (rawMessage.includes("invalid config") || rawMessage.includes("missing command")) {
    mappedCode = "INVALID_CONFIG";
  } else if (rawMessage.includes("unsupported") || rawMessage.includes("root")) {
    mappedCode = "UNSUPPORTED_MODE";
  } else if (rawMessage.includes("approval") || rawMessage.includes("denied")) {
    mappedCode = "APPROVAL_DENIED";
  }

  const fixed = FIXED_ERROR_MESSAGES[mappedCode];
  return {
    code: mappedCode,
    message: fixed.message,
    recoverable: fixed.recoverable,
  };
}
