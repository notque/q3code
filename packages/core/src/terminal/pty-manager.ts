import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { TerminalEvent } from "@q3code/contracts";
import type { Q3Database } from "../db/database.js";

export const SCRUBBED_TERMINAL_ENV_VARS = [
  "TMUX",
  "TMUX_PANE",
  "STY",
  "WINDOW",
  "ZELLIJ",
  "ZELLIJ_SESSION_NAME",
  "ZELLIJ_PANE_ID",
  "PORT",
  "ELECTRON_RUN_AS_NODE",
  "ELECTRON_RENDERER_PORT",
] as const;

export const MAX_SCROLLBACK_LINES = 5_000;
export const MAX_SCROLLBACK_BYTES = 8 * 1024 * 1024; // 8 MiB
export const OUTPUT_COALESCE_MS = 2;

export interface PtySpawnOptions {
  sessionId?: string;
  threadId?: string;
  cwd: string;
  shell?: string;
  args?: string[];
  cols?: number;
  rows?: number;
  env?: Record<string, string>;
}

export interface PtySessionInfo {
  sessionId: string;
  threadId?: string;
  cwd: string;
  pid: number;
  cols: number;
  rows: number;
  backend: "node-pty" | "pipe-fallback";
  closed: boolean;
}

interface NodePtyLike {
  pid: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): {
    dispose(): void;
  };
}

interface NodePtyModule {
  spawn(
    file: string,
    args: string[],
    options: {
      name?: string;
      cols?: number;
      rows?: number;
      cwd?: string;
      env?: Record<string, string>;
    },
  ): NodePtyLike;
}

export function scrubTerminalEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  extraEnv?: Record<string, string>,
): Record<string, string> {
  const clean: Record<string, string> = {};
  const blocked = new Set<string>(SCRUBBED_TERMINAL_ENV_VARS);

  for (const [key, value] of Object.entries(baseEnv)) {
    if (value !== undefined && !blocked.has(key)) {
      clean[key] = value;
    }
  }
  if (extraEnv) {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (!blocked.has(key)) {
        clean[key] = value;
      }
    }
  }
  clean.TERM = clean.TERM || "xterm-256color";
  return clean;
}

/**
 * Bounded scrollback buffer enforcing both line count (default 5,000 lines)
 * and total byte budget (default 8 MiB).
 */
export class BoundedScrollback {
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private lines: string[] = [];
  private totalBytes = 0;
  private partialLine = "";

  constructor(maxLines = MAX_SCROLLBACK_LINES, maxBytes = MAX_SCROLLBACK_BYTES) {
    this.maxLines = Math.max(1, maxLines);
    this.maxBytes = Math.max(1024, maxBytes);
  }

  append(chunk: string): void {
    if (!chunk) return;
    const combined = this.partialLine + chunk;
    const parts = combined.split("\n");
    this.partialLine = parts.pop() ?? "";

    for (const line of parts) {
      const withNewline = `${line}\n`;
      this.lines.push(withNewline);
      this.totalBytes += Buffer.byteLength(withNewline, "utf8");
    }

    // Trim if partialLine itself exceeds maxBytes
    const partialBytes = Buffer.byteLength(this.partialLine, "utf8");
    if (partialBytes > this.maxBytes) {
      const buf = Buffer.from(this.partialLine, "utf8");
      this.partialLine = buf.subarray(buf.length - this.maxBytes).toString("utf8");
    }

    this.enforceLimits();
  }

  private enforceLimits(): void {
    while (this.lines.length > this.maxLines) {
      const removed = this.lines.shift();
      if (removed === undefined) break;
      this.totalBytes -= Buffer.byteLength(removed, "utf8");
    }
    const partialBytes = Buffer.byteLength(this.partialLine, "utf8");
    while (this.lines.length > 0 && this.totalBytes + partialBytes > this.maxBytes) {
      const removed = this.lines.shift();
      if (removed === undefined) break;
      this.totalBytes -= Buffer.byteLength(removed, "utf8");
    }
    if (this.totalBytes < 0) {
      this.totalBytes = 0;
    }
  }

  getLineCount(): number {
    return this.lines.length + (this.partialLine.length > 0 ? 1 : 0);
  }

  getByteSize(): number {
    return this.totalBytes + Buffer.byteLength(this.partialLine, "utf8");
  }

  getText(): string {
    return this.lines.join("") + this.partialLine;
  }

  clear(): void {
    this.lines = [];
    this.partialLine = "";
    this.totalBytes = 0;
  }
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

function sendProcessGroupSignal(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 1) {
    return;
  }
  try {
    // On POSIX, negative PID targets the entire process group
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited
    }
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * Escalating POSIX process-group teardown (`SIGHUP -> SIGTERM -> SIGKILL`)
 * with strict `pid <= 1` guard.
 */
export async function terminateProcessGroup(
  pid: number,
  options: { graceMs?: number } = {},
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 1) {
    return;
  }
  const graceMs = options.graceMs ?? 150;

  if (!isProcessAlive(pid)) {
    return;
  }

  sendProcessGroupSignal(pid, "SIGHUP");
  await sleep(graceMs);
  if (!isProcessAlive(pid)) {
    return;
  }

  sendProcessGroupSignal(pid, "SIGTERM");
  await sleep(graceMs);
  if (!isProcessAlive(pid)) {
    return;
  }

  sendProcessGroupSignal(pid, "SIGKILL");
}

interface ManagedSession {
  info: PtySessionInfo;
  scrollback: BoundedScrollback;
  writeRaw: (data: string) => void;
  resizeRaw: (cols: number, rows: number) => void;
  disposeHandles: () => void;
  pendingOutput: string[];
  coalesceTimer: ReturnType<typeof setTimeout> | null;
  exitedPromise: Promise<void>;
  resolveExited: () => void;
}

type TerminalEventListener = (event: TerminalEvent) => void;

export interface PtyManagerOptions {
  db?: Q3Database;
  maxScrollbackLines?: number;
  maxScrollbackBytes?: number;
  coalesceMs?: number;
  forcePipeFallback?: boolean;
}

export class PtyManager {
  private readonly db?: Q3Database;
  private readonly maxScrollbackLines: number;
  private readonly maxScrollbackBytes: number;
  private readonly coalesceMs: number;
  private readonly forcePipeFallback: boolean;

  private readonly sessions = new Map<string, ManagedSession>();
  private readonly activePids = new Set<number>();
  private readonly listeners = new Set<TerminalEventListener>();
  private nodePtyModulePromise?: Promise<NodePtyModule | null>;

  constructor(options: PtyManagerOptions = {}) {
    this.db = options.db;
    this.maxScrollbackLines = options.maxScrollbackLines ?? MAX_SCROLLBACK_LINES;
    this.maxScrollbackBytes = options.maxScrollbackBytes ?? MAX_SCROLLBACK_BYTES;
    this.coalesceMs = options.coalesceMs ?? OUTPUT_COALESCE_MS;
    this.forcePipeFallback = options.forcePipeFallback ?? false;
  }

  onEvent(listener: TerminalEventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: TerminalEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures
      }
    }
  }

  private async loadNodePty(): Promise<NodePtyModule | null> {
    if (this.forcePipeFallback) {
      return null;
    }
    if (!this.nodePtyModulePromise) {
      const moduleName = "node-pty";
      this.nodePtyModulePromise = import(moduleName)
        .then((mod) => (mod.default ?? mod) as NodePtyModule)
        .catch(() => null);
    }
    return this.nodePtyModulePromise;
  }

  async spawnSession(options: PtySpawnOptions): Promise<PtySessionInfo> {
    const sessionId = options.sessionId ?? randomUUID();
    const cols = Math.max(2, options.cols ?? 80);
    const rows = Math.max(2, options.rows ?? 24);
    const shell = options.shell ?? process.env.SHELL ?? "/bin/sh";
    const args = options.args ?? [];
    const env = scrubTerminalEnv(process.env, options.env);
    const scrollback = new BoundedScrollback(this.maxScrollbackLines, this.maxScrollbackBytes);

    let resolveExited!: () => void;
    const exitedPromise = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });

    const flushOutput = (session: ManagedSession) => {
      if (session.coalesceTimer) {
        clearTimeout(session.coalesceTimer);
        session.coalesceTimer = null;
      }
      if (session.pendingOutput.length === 0) {
        return;
      }
      const combined = session.pendingOutput.join("");
      session.pendingOutput = [];
      this.emit({
        sessionId,
        type: "data",
        data: combined,
      });
    };

    const queueOutput = (session: ManagedSession, chunk: string) => {
      if (!chunk) return;
      session.scrollback.append(chunk);
      session.pendingOutput.push(chunk);
      if (!session.coalesceTimer) {
        session.coalesceTimer = setTimeout(() => {
          flushOutput(session);
        }, this.coalesceMs);
      }
    };

    const markExited = (session: ManagedSession, exitCode: number, signal?: number) => {
      if (session.info.closed) return;
      flushOutput(session);
      session.info.closed = true;
      this.unregisterPid(session.info.pid);
      session.disposeHandles();
      this.emit({
        sessionId,
        type: "exit",
        exitCode,
        ...(signal !== undefined ? { signal } : {}),
      });
      session.resolveExited();
    };

    const nodePty = await this.loadNodePty();
    let session: ManagedSession;

    if (nodePty) {
      const ptyProc = nodePty.spawn(shell, args, {
        name: "xterm-256color",
        cols,
        rows,
        cwd: options.cwd,
        env,
      });

      const info: PtySessionInfo = {
        sessionId,
        cwd: options.cwd,
        pid: ptyProc.pid,
        cols,
        rows,
        backend: "node-pty",
        closed: false,
        ...(options.threadId !== undefined ? { threadId: options.threadId } : {}),
      };

      const dataSub = ptyProc.onData((data) => {
        queueOutput(session, data);
      });
      const exitSub = ptyProc.onExit(({ exitCode, signal }) => {
        markExited(session, exitCode, signal);
      });

      session = {
        info,
        scrollback,
        writeRaw: (data) => ptyProc.write(data),
        resizeRaw: (c, r) => ptyProc.resize(c, r),
        disposeHandles: () => {
          dataSub.dispose();
          exitSub.dispose();
        },
        pendingOutput: [],
        coalesceTimer: null,
        exitedPromise,
        resolveExited,
      };
    } else {
      // Graceful fallback using child_process.spawn in its own POSIX process group
      const child: ChildProcessWithoutNullStreams = spawn(shell, args, {
        cwd: options.cwd,
        env,
        detached: true,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });

      const pid = child.pid ?? -1;
      const info: PtySessionInfo = {
        sessionId,
        cwd: options.cwd,
        pid,
        cols,
        rows,
        backend: "pipe-fallback",
        closed: false,
        ...(options.threadId !== undefined ? { threadId: options.threadId } : {}),
      };

      session = {
        info,
        scrollback,
        writeRaw: (data) => {
          if (!child.stdin.destroyed) {
            child.stdin.write(data);
          }
        },
        resizeRaw: () => {
          // Pipe fallback has no ioctl TIOCSWINSZ; dimensions are still tracked in session.info
        },
        disposeHandles: () => {
          child.stdout.removeAllListeners();
          child.stderr.removeAllListeners();
          child.removeAllListeners();
        },
        pendingOutput: [],
        coalesceTimer: null,
        exitedPromise,
        resolveExited,
      };

      child.stdout.on("data", (buf: Buffer) => {
        queueOutput(session, buf.toString("utf8"));
      });
      child.stderr.on("data", (buf: Buffer) => {
        queueOutput(session, buf.toString("utf8"));
      });
      child.on("error", (err) => {
        this.emit({
          sessionId,
          type: "error",
          message: err.message,
        });
      });
      child.on("close", (code, signal) => {
        markExited(session, code ?? 0, signal ? 1 : undefined);
      });
    }

    this.sessions.set(sessionId, session);
    this.registerPid(session.info);
    return { ...session.info };
  }

  private registerPid(info: PtySessionInfo): void {
    if (info.pid > 1) {
      this.activePids.add(info.pid);
      this.db?.registerActivePid({
        pid: info.pid,
        kind: "terminal",
        sessionId: info.sessionId,
        cwd: info.cwd,
        ...(info.threadId !== undefined ? { threadId: info.threadId } : {}),
      });
    }
  }

  private unregisterPid(pid: number): void {
    if (pid > 1) {
      this.activePids.delete(pid);
      this.db?.unregisterActivePid(pid);
    }
  }

  write(sessionId: string, data: string): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.info.closed) {
      throw new Error(`Terminal session not active: ${sessionId}`);
    }
    session.writeRaw(data);
  }

  resize(sessionId: string, cols: number, rows: number): void {
    const session = this.sessions.get(sessionId);
    if (!session || session.info.closed) {
      throw new Error(`Terminal session not active: ${sessionId}`);
    }
    const safeCols = Math.max(2, Math.floor(cols));
    const safeRows = Math.max(2, Math.floor(rows));
    session.info.cols = safeCols;
    session.info.rows = safeRows;
    session.resizeRaw(safeCols, safeRows);
    this.emit({
      sessionId,
      type: "resize",
      cols: safeCols,
      rows: safeRows,
    });
  }

  getScrollback(sessionId: string): string {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`Terminal session not found: ${sessionId}`);
    }
    return session.scrollback.getText();
  }

  getSession(sessionId: string): PtySessionInfo | undefined {
    const session = this.sessions.get(sessionId);
    return session ? { ...session.info } : undefined;
  }

  listSessions(): PtySessionInfo[] {
    return [...this.sessions.values()].map((s) => ({ ...s.info }));
  }

  getActivePids(): number[] {
    return [...this.activePids];
  }

  async closeSession(sessionId: string, options: { graceMs?: number } = {}): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    if (!session.info.closed) {
      await terminateProcessGroup(session.info.pid, options);
      // Wait briefly for close event to settle
      await Promise.race([session.exitedPromise, sleep(200)]);
      if (!session.info.closed) {
        if (session.coalesceTimer) {
          clearTimeout(session.coalesceTimer);
          session.coalesceTimer = null;
        }
        session.info.closed = true;
        this.unregisterPid(session.info.pid);
        session.disposeHandles();
        session.resolveExited();
      }
    }
    this.sessions.delete(sessionId);
  }

  async shutdownAll(options: { graceMs?: number } = {}): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.closeSession(id, options)));
    this.activePids.clear();
    this.db?.clearActivePids();
  }
}
