import { spawn } from "node:child_process";

export class GitCommandError extends Error {
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly stdout: string;
  readonly args: string[];

  constructor(
    message: string,
    details: {
      exitCode: number | null;
      stderr: string;
      stdout: string;
      args: string[];
    },
  ) {
    super(message);
    this.name = "GitCommandError";
    this.exitCode = details.exitCode;
    this.stderr = details.stderr;
    this.stdout = details.stdout;
    this.args = details.args;
  }
}

export class InvalidGitRefError extends Error {
  readonly refName: string;

  constructor(refName: string, reason: string) {
    super(`Invalid Git ref "${refName}": ${reason}`);
    this.name = "InvalidGitRefError";
    this.refName = refName;
  }
}

export interface GitExecOptions {
  cwd: string;
  stdin?: string | Buffer;
  envOverrides?: Record<string, string | undefined>;
  allowNonZero?: boolean;
  allowApprovedHooks?: boolean;
  timeoutMs?: number;
  maxBufferBytes?: number;
}

export interface GitExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface GitRunnerOptions {
  gitBinary?: string;
  maxConcurrent?: number;
  defaultTimeoutMs?: number;
}

const STRIPPED_GIT_ENV_VARS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_NAMESPACE",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_EXEC_PATH",
  "GIT_TEMPLATE_DIR",
  "GIT_ASKPASS",
  "GIT_EXTERNAL_DIFF",
] as const;

const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024; // 16 MiB

/**
 * Validates a Git ref name (branch, tag, hidden ref) to prevent option injection
 * (`-`-prefixed refs) and malformed ref patterns.
 */
export function assertSafeRefName(refName: string): void {
  if (!refName || refName.length === 0) {
    throw new InvalidGitRefError(refName, "ref name must not be empty");
  }
  if (refName.startsWith("-")) {
    throw new InvalidGitRefError(refName, "ref name must not start with '-'");
  }
  if (refName.includes("\0")) {
    throw new InvalidGitRefError(refName, "ref name must not contain NUL bytes");
  }
  for (let i = 0; i < refName.length; i++) {
    const code = refName.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new InvalidGitRefError(refName, "ref name contains control characters");
    }
  }
  if (/[\s~^:?*[\]\\]/.test(refName)) {
    throw new InvalidGitRefError(refName, "ref name contains forbidden characters");
  }
  if (
    refName.includes("..") ||
    refName.includes("@{") ||
    refName.startsWith("/") ||
    refName.endsWith("/") ||
    refName.endsWith(".") ||
    refName.endsWith(".lock") ||
    refName.includes("//") ||
    refName === "@"
  ) {
    throw new InvalidGitRefError(refName, "ref name violates Git ref formatting rules");
  }
}

export function assertSafePathspec(filePath: string): void {
  if (!filePath || filePath.includes("\0")) {
    throw new Error(`Invalid Git pathspec: ${filePath}`);
  }
}

class ConcurrencySemaphore {
  private active = 0;
  private readonly queue: Array<() => void> = [];
  readonly maxConcurrent: number;

  constructor(maxConcurrent: number) {
    this.maxConcurrent = Math.max(1, Math.floor(maxConcurrent));
  }

  async acquire(): Promise<void> {
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.queue.push(() => {
        this.active += 1;
        resolve();
      });
    });
  }

  release(): void {
    this.active = Math.max(0, this.active - 1);
    const next = this.queue.shift();
    if (next) {
      next();
    }
  }

  get inFlight(): number {
    return this.active;
  }
}

export class GitRunner {
  private readonly gitBinary: string;
  private readonly semaphore: ConcurrencySemaphore;
  private readonly defaultTimeoutMs: number;

  constructor(options: GitRunnerOptions = {}) {
    this.gitBinary = options.gitBinary ?? "git";
    this.semaphore = new ConcurrencySemaphore(options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  get activeCount(): number {
    return this.semaphore.inFlight;
  }

  get maxConcurrent(): number {
    return this.semaphore.maxConcurrent;
  }

  buildSanitizedEnv(overrides?: Record<string, string | undefined>): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of STRIPPED_GIT_ENV_VARS) {
      delete env[key];
    }
    env.GIT_OPTIONAL_LOCKS = "0";
    env.GIT_TERMINAL_PROMPT = "0";
    env.LC_ALL = "C";

    if (overrides) {
      for (const [key, value] of Object.entries(overrides)) {
        if (value === undefined) {
          delete env[key];
        } else {
          env[key] = value;
        }
      }
    }
    return env;
  }

  buildHardenedArgs(args: string[], allowApprovedHooks = false): string[] {
    const prefix: string[] = [];
    if (!allowApprovedHooks) {
      prefix.push("-c", "core.hooksPath=/dev/null");
    }
    prefix.push(
      "-c",
      "safe.bareRepository=explicit",
      "-c",
      "maintenance.auto=false",
      "-c",
      "gc.auto=0",
    );
    return [...prefix, ...args];
  }

  async exec(args: string[], options: GitExecOptions): Promise<GitExecResult> {
    await this.semaphore.acquire();
    try {
      return await this.spawnGit(args, options);
    } finally {
      this.semaphore.release();
    }
  }

  private spawnGit(args: string[], options: GitExecOptions): Promise<GitExecResult> {
    const fullArgs = this.buildHardenedArgs(args, options.allowApprovedHooks ?? false);
    const env = this.buildSanitizedEnv(options.envOverrides);
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;

    return new Promise<GitExecResult>((resolve, reject) => {
      const child = spawn(this.gitBinary, fullArgs, {
        cwd: options.cwd,
        env,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let settled = false;

      const finishReject = (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      };

      const finishResolve = (res: GitExecResult) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(res);
        }
      };

      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        finishReject(
          new GitCommandError(`git ${args[0] ?? ""} timed out after ${timeoutMs}ms`, {
            exitCode: null,
            stdout: Buffer.concat(stdoutChunks).toString("utf8"),
            stderr: Buffer.concat(stderrChunks).toString("utf8"),
            args,
          }),
        );
      }, timeoutMs);

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > maxBufferBytes) {
          child.kill("SIGKILL");
          finishReject(
            new GitCommandError(`git ${args[0] ?? ""} stdout exceeded ${maxBufferBytes} bytes`, {
              exitCode: null,
              stdout: "",
              stderr: Buffer.concat(stderrChunks).toString("utf8"),
              args,
            }),
          );
          return;
        }
        stdoutChunks.push(chunk);
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderrBytes += chunk.length;
        if (stderrBytes > maxBufferBytes) {
          child.kill("SIGKILL");
          finishReject(
            new GitCommandError(`git ${args[0] ?? ""} stderr exceeded ${maxBufferBytes} bytes`, {
              exitCode: null,
              stdout: Buffer.concat(stdoutChunks).toString("utf8"),
              stderr: "",
              args,
            }),
          );
          return;
        }
        stderrChunks.push(chunk);
      });

      child.on("error", (err) => {
        finishReject(err);
      });

      child.on("close", (code) => {
        const exitCode = code ?? 1;
        const stdout = Buffer.concat(stdoutChunks).toString("utf8");
        const stderr = Buffer.concat(stderrChunks).toString("utf8");
        if (exitCode !== 0 && !options.allowNonZero) {
          finishReject(
            new GitCommandError(
              `git ${args.join(" ")} failed with exit code ${exitCode}: ${stderr.trim()}`,
              { exitCode, stdout, stderr, args },
            ),
          );
          return;
        }
        finishResolve({ stdout, stderr, exitCode });
      });

      if (options.stdin !== undefined) {
        child.stdin.write(options.stdin);
      }
      child.stdin.end();
    });
  }
}
