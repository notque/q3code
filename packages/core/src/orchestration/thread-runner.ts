import path from "node:path";
import type {
  PermissionMode,
  Run,
  RunAttempt,
  ServerEvent,
  Thread,
  TokenUsage,
} from "@q3code/contracts";
import type { CheckpointRecord, Q3Database, StartedModesSnapshot } from "../db/database.js";
import type { CheckpointStore } from "../git/checkpoint-store.js";

export type TurnLifecyclePhase =
  | "queued"
  | "starting"
  | "running"
  | "completed"
  | "interrupted"
  | "failed"
  | "cancelled";

export class SharedWorkspaceGuardError extends Error {
  readonly workspacePath: string;
  readonly conflictingThreadIds: string[];
  readonly conflictingSubagentIds: string[];
  readonly canConversationOnlyRewind = true;

  constructor(
    workspacePath: string,
    conflictingThreadIds: string[],
    conflictingSubagentIds: string[],
  ) {
    super(
      `Refusing file rollback on shared workspace "${workspacePath}": active threads [${conflictingThreadIds.join(", ")}] or subagents [${conflictingSubagentIds.join(", ")}] are using this checkout. Use mode="conversation-only" to rewind conversation history only.`,
    );
    this.name = "SharedWorkspaceGuardError";
    this.workspacePath = workspacePath;
    this.conflictingThreadIds = conflictingThreadIds;
    this.conflictingSubagentIds = conflictingSubagentIds;
  }
}

export interface TurnExecutionContext {
  thread: Thread;
  run: Run;
  attempt: RunAttempt;
  startedModes: StartedModesSnapshot;
  workspacePath: string;
  signal: AbortSignal;
  markProviderAccepted: (providerTurnId: string, providerSessionId?: string) => void;
  emitDelta: (itemId: string, delta: string) => void;
  appendAssistantText: (text: string) => void;
}

export interface TurnExecutionResult {
  status: "completed" | "interrupted" | "failed" | "cancelled";
  assistantText?: string;
  error?: string;
  exitCode?: number;
  tokenUsage?: TokenUsage;
}

export type TurnExecutor = (ctx: TurnExecutionContext) => Promise<TurnExecutionResult>;

export interface EnqueueTurnInput {
  threadId: string;
  prompt: string;
  modelId?: string;
  permissionMode?: PermissionMode;
  executor: TurnExecutor;
  captureCheckpoint?: boolean;
  checkpointLabel?: string;
}

export interface EnqueuedTurnHandle {
  run: Run;
  /** Resolves as soon as the provider turn finishes (BEFORE async checkpoint completes). */
  turnFinished: Promise<Run>;
  /** Resolves after the turn AND its async checkpoint capture complete on the thread lane. */
  laneFinished: Promise<{ run: Run; checkpoint?: CheckpointRecord }>;
}

export interface RollbackInput {
  threadId: string;
  checkpointId: string;
  mode?: "full" | "conversation-only";
}

export interface RollbackResult {
  mode: "full" | "conversation-only";
  checkpoint: CheckpointRecord;
  deletedTurnItems: number;
  restoredFiles: boolean;
}

export interface ThreadRunnerOptions {
  db: Q3Database;
  checkpointStore?: CheckpointStore;
  onCheckpointError?: (threadId: string, runId: string, err: unknown) => void;
}

type EventListener = (event: ServerEvent) => void;

export class ThreadRunner {
  private readonly db: Q3Database;
  private readonly checkpointStore?: CheckpointStore;
  private readonly onCheckpointError?: (threadId: string, runId: string, err: unknown) => void;

  private readonly threadLanes = new Map<string, Promise<void>>();
  private readonly workspaceLocks = new Map<string, Promise<void>>();
  private readonly activeLaneThreads = new Set<string>();
  private readonly activeAbortControllers = new Map<string, AbortController>();
  private readonly listeners = new Set<EventListener>();

  constructor(options: ThreadRunnerOptions) {
    this.db = options.db;
    this.checkpointStore = options.checkpointStore;
    this.onCheckpointError = options.onCheckpointError;
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(event: ServerEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors from runner execution
      }
    }
  }

  /**
   * Serializes async operations per threadId.
   */
  enqueueOnThreadLane<T>(threadId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.threadLanes.get(threadId) ?? Promise.resolve();
    let releaseResult!: (value: T | PromiseLike<T>) => void;
    let rejectResult!: (reason?: unknown) => void;

    const resultPromise = new Promise<T>((resolve, reject) => {
      releaseResult = resolve;
      rejectResult = reject;
    });

    const next = prev
      .catch(() => {})
      .then(async () => {
        this.activeLaneThreads.add(threadId);
        try {
          const val = await task();
          releaseResult(val);
        } catch (err) {
          rejectResult(err);
        } finally {
          this.activeLaneThreads.delete(threadId);
        }
      });

    const tracked = next.finally(() => {
      if (this.threadLanes.get(threadId) === tracked) {
        this.threadLanes.delete(threadId);
      }
    });
    this.threadLanes.set(threadId, tracked);

    return resultPromise;
  }

  /**
   * Serializes Git mutations per canonical workspace path across threads.
   */
  withWorkspaceGitLock<T>(workspacePath: string, task: () => Promise<T>): Promise<T> {
    const key = path.resolve(workspacePath);
    const prev = this.workspaceLocks.get(key) ?? Promise.resolve();
    let releaseResult!: (value: T | PromiseLike<T>) => void;
    let rejectResult!: (reason?: unknown) => void;

    const resultPromise = new Promise<T>((resolve, reject) => {
      releaseResult = resolve;
      rejectResult = reject;
    });

    const next = prev
      .catch(() => {})
      .then(async () => {
        try {
          const val = await task();
          releaseResult(val);
        } catch (err) {
          rejectResult(err);
        }
      });

    const tracked = next.finally(() => {
      if (this.workspaceLocks.get(key) === tracked) {
        this.workspaceLocks.delete(key);
      }
    });
    this.workspaceLocks.set(key, tracked);

    return resultPromise;
  }

  private resolveWorkspacePath(thread: Thread): string {
    if (thread.worktreePath) {
      return path.resolve(thread.worktreePath);
    }
    const project = this.db.getProject(thread.projectId);
    if (!project) {
      throw new Error(`Project not found for thread ${thread.id}: ${thread.projectId}`);
    }
    return path.resolve(project.rootPath);
  }

  enqueueTurn(input: EnqueueTurnInput): EnqueuedTurnHandle {
    const thread = this.db.getThread(input.threadId);
    if (!thread) {
      throw new Error(`Thread not found: ${input.threadId}`);
    }

    const effectiveModelId = input.modelId ?? thread.modelId;
    const effectivePermissionMode = input.permissionMode ?? thread.permissionMode;
    const startedModes: StartedModesSnapshot = {
      permissionMode: effectivePermissionMode,
      providerInstanceId: thread.providerInstanceId,
      ...(effectiveModelId !== undefined ? { modelId: effectiveModelId } : {}),
    };

    const run = this.db.createRun({
      threadId: thread.id,
      status: "queued",
      providerInstanceId: thread.providerInstanceId,
      prompt: input.prompt,
      startedModes,
      ...(effectiveModelId !== undefined ? { modelId: effectiveModelId } : {}),
    });

    const userItem = this.db.createTurnItem({
      runId: run.id,
      threadId: thread.id,
      kind: "user_message",
      role: "user",
      text: input.prompt,
    });

    this.emit({ type: "run.updated", run });
    this.emit({ type: "turn.item", item: userItem });

    let resolveTurnFinished!: (run: Run) => void;
    let rejectTurnFinished!: (err: unknown) => void;
    const turnFinished = new Promise<Run>((resolve, reject) => {
      resolveTurnFinished = resolve;
      rejectTurnFinished = reject;
    });

    const shouldCaptureCheckpoint = input.captureCheckpoint ?? this.checkpointStore !== undefined;

    const laneFinished = this.enqueueOnThreadLane(thread.id, async () => {
      const freshThread = this.db.getThread(thread.id);
      if (!freshThread) {
        const err = new Error(`Thread disappeared before execution: ${thread.id}`);
        rejectTurnFinished(err);
        throw err;
      }
      const workspacePath = this.resolveWorkspacePath(freshThread);

      // Phase: starting -> create RunAttempt with immutable startedModes snapshot
      const attempt = this.db.createRunAttempt({
        runId: run.id,
        attemptNumber: 1,
        status: "running",
        startedModes,
      });

      const runningRun =
        this.db.updateRun(run.id, {
          status: "running",
          attemptCount: 1,
          activeAttemptId: attempt.id,
        }) ?? run;
      const runningThread =
        this.db.updateThread(thread.id, {
          status: "running",
          activeRunId: run.id,
        }) ?? freshThread;

      this.emit({ type: "run.updated", run: runningRun });
      this.emit({ type: "thread.updated", thread: runningThread });

      const abortController = new AbortController();
      this.activeAbortControllers.set(run.id, abortController);

      let execResult: TurnExecutionResult;
      try {
        execResult = await input.executor({
          thread: runningThread,
          run: runningRun,
          attempt,
          startedModes,
          workspacePath,
          signal: abortController.signal,
          markProviderAccepted: (providerTurnId: string, providerSessionId?: string) => {
            this.db.updateRun(run.id, { providerTurnId });
            this.db.updateRunAttempt(attempt.id, {
              providerTurnId,
              ...(providerSessionId !== undefined ? { providerSessionId } : {}),
            });
          },
          emitDelta: (itemId: string, delta: string) => {
            this.emit({
              type: "turn.delta",
              threadId: thread.id,
              runId: run.id,
              itemId,
              delta,
            });
          },
          appendAssistantText: (text: string) => {
            const item = this.db.createTurnItem({
              runId: run.id,
              threadId: thread.id,
              kind: "assistant_message",
              role: "assistant",
              text,
            });
            this.emit({ type: "turn.item", item });
          },
        });
      } catch (err) {
        execResult = {
          status: abortController.signal.aborted ? "cancelled" : "failed",
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        this.activeAbortControllers.delete(run.id);
      }

      if (execResult.assistantText) {
        const item = this.db.createTurnItem({
          runId: run.id,
          threadId: thread.id,
          kind: "assistant_message",
          role: "assistant",
          text: execResult.assistantText,
        });
        this.emit({ type: "turn.item", item });
      }

      const finishedAt = new Date().toISOString();
      const mappedStatus: Run["status"] =
        execResult.status === "interrupted" ? "cancelled" : execResult.status;

      // Turn-end vs async checkpoint decoupling:
      // Mark run completed immediately when provider finishes so UI/observers are unblocked,
      // while holding the thread lane until the checkpoint snapshot is persisted.
      const needsCheckpoint =
        shouldCaptureCheckpoint &&
        this.checkpointStore !== undefined &&
        mappedStatus === "completed";

      this.db.updateRunAttempt(attempt.id, {
        status: mappedStatus,
        finishedAt,
        ...(execResult.exitCode !== undefined ? { exitCode: execResult.exitCode } : {}),
        ...(execResult.error !== undefined ? { error: execResult.error } : {}),
      });

      const completedRun =
        this.db.updateRun(run.id, {
          status: mappedStatus,
          finishedAt,
          checkpointPending: needsCheckpoint,
          ...(execResult.error !== undefined ? { error: execResult.error } : {}),
          ...(execResult.tokenUsage !== undefined ? { tokenUsage: execResult.tokenUsage } : {}),
        }) ?? runningRun;

      const idleThread =
        this.db.updateThread(thread.id, {
          status: mappedStatus === "failed" ? "error" : "idle",
          activeRunId: undefined,
        }) ?? runningThread;

      this.emit({ type: "run.updated", run: completedRun });
      this.emit({ type: "thread.updated", thread: idleThread });

      // Unblock callers awaiting turn completion immediately BEFORE checkpoint git I/O
      resolveTurnFinished(completedRun);

      let capturedCheckpoint: CheckpointRecord | undefined;
      const store = this.checkpointStore;
      if (needsCheckpoint && store) {
        try {
          const captured = await this.withWorkspaceGitLock(workspacePath, () =>
            store.captureCheckpoint({
              repoPath: workspacePath,
              threadId: thread.id,
              runId: run.id,
              label: input.checkpointLabel ?? `Turn ${run.id.slice(0, 8)}`,
            }),
          );
          capturedCheckpoint = captured.checkpoint;
          this.db.updateRun(run.id, { checkpointPending: false });
          if (capturedCheckpoint) {
            this.emit({
              type: "checkpoint.created",
              checkpoint: capturedCheckpoint,
            });
          }
        } catch (err) {
          this.onCheckpointError?.(thread.id, run.id, err);
        }
      }

      return {
        run: completedRun,
        ...(capturedCheckpoint !== undefined ? { checkpoint: capturedCheckpoint } : {}),
      };
    });

    return {
      run,
      turnFinished,
      laneFinished,
    };
  }

  cancelRun(runId: string): boolean {
    const controller = this.activeAbortControllers.get(runId);
    if (controller) {
      controller.abort();
      return true;
    }
    const run = this.db.getRun(runId);
    if (run && run.status === "queued") {
      const updated = this.db.updateRun(runId, {
        status: "cancelled",
        finishedAt: new Date().toISOString(),
      });
      if (updated) {
        this.emit({ type: "run.updated", run: updated });
      }
      return true;
    }
    return false;
  }

  /**
   * Checks whether another active thread or active subagent shares the same checkout path.
   */
  findSharedWorkspaceConflicts(
    threadId: string,
    workspacePath: string,
  ): { threadIds: string[]; subagentIds: string[] } {
    const canonicalTarget = path.resolve(workspacePath);
    const threadIds: string[] = [];
    const subagentIds: string[] = [];

    const allThreads = this.db.listThreads();
    for (const other of allThreads) {
      if (other.id === threadId) continue;
      const otherPath = this.resolveWorkspacePath(other);
      if (otherPath !== canonicalTarget) continue;
      const isOtherActive =
        other.status === "running" ||
        other.status === "waiting_approval" ||
        other.activeRunId !== undefined ||
        this.activeLaneThreads.has(other.id);
      if (isOtherActive) {
        threadIds.push(other.id);
      }
    }

    const activeSubagents = this.db.listSubagents();
    for (const sub of activeSubagents) {
      if (sub.status !== "queued" && sub.status !== "running" && sub.status !== "waiting_input") {
        continue;
      }
      const subPath = sub.workspacePath ? path.resolve(sub.workspacePath) : undefined;
      if (subPath === canonicalTarget) {
        subagentIds.push(sub.id);
      }
    }

    return { threadIds, subagentIds };
  }

  /**
   * Conversation-first atomic rollback with shared-workspace isolation guard.
   */
  rollbackToCheckpoint(input: RollbackInput): Promise<RollbackResult> {
    return this.enqueueOnThreadLane(input.threadId, async () => {
      const thread = this.db.getThread(input.threadId);
      if (!thread) {
        throw new Error(`Thread not found: ${input.threadId}`);
      }
      const checkpoint = this.db.getCheckpoint(input.checkpointId);
      if (!checkpoint || checkpoint.threadId !== thread.id) {
        throw new Error(`Checkpoint not found for thread ${thread.id}: ${input.checkpointId}`);
      }

      const mode = input.mode ?? "full";
      const workspacePath = this.resolveWorkspacePath(thread);

      if (mode === "full") {
        const conflicts = this.findSharedWorkspaceConflicts(thread.id, workspacePath);
        if (conflicts.threadIds.length > 0 || conflicts.subagentIds.length > 0) {
          throw new SharedWorkspaceGuardError(
            workspacePath,
            conflicts.threadIds,
            conflicts.subagentIds,
          );
        }
      }

      // 1. Conversation-first atomic DB rollback
      const deletedTurnItems = this.db.transaction(() => {
        const deleted = this.db.deleteTurnItemsAfterCreatedAt(thread.id, checkpoint.createdAt);
        const now = new Date().toISOString();
        const allCheckpoints = this.db.listCheckpoints(thread.id);
        for (const cp of allCheckpoints) {
          if (cp.ordinal > checkpoint.ordinal) {
            this.db.updateCheckpoint(cp.id, { status: "superseded" });
          }
        }
        this.db.updateCheckpoint(checkpoint.id, {
          status: "restored",
          restoredAt: now,
        });
        return deleted;
      });

      // 2. Restore files only if mode === "full" and checkpointStore is configured
      let restoredFiles = false;
      const store = this.checkpointStore;
      if (mode === "full" && store) {
        await this.withWorkspaceGitLock(workspacePath, () =>
          store.restoreCheckpoint({
            repoPath: workspacePath,
            threadId: thread.id,
            checkpointId: checkpoint.id,
          }),
        );
        restoredFiles = true;
      }

      const updatedCheckpoint = this.db.getCheckpoint(checkpoint.id) ?? checkpoint;
      return {
        mode,
        checkpoint: updatedCheckpoint,
        deletedTurnItems,
        restoredFiles,
      };
    });
  }

  /**
   * Resumes pending checkpoint captures returned by `reconcileOnStartup`.
   */
  async resumePendingCheckpoint(
    threadId: string,
    runId: string,
  ): Promise<CheckpointRecord | undefined> {
    const store = this.checkpointStore;
    if (!store) {
      return undefined;
    }
    return this.enqueueOnThreadLane(threadId, async () => {
      const thread = this.db.getThread(threadId);
      if (!thread) return undefined;
      const workspacePath = this.resolveWorkspacePath(thread);
      const captured = await this.withWorkspaceGitLock(workspacePath, () =>
        store.captureCheckpoint({
          repoPath: workspacePath,
          threadId,
          runId,
          label: `Recovered turn ${runId.slice(0, 8)}`,
        }),
      );
      this.db.updateRun(runId, { checkpointPending: false });
      if (captured.checkpoint) {
        this.emit({
          type: "checkpoint.created",
          checkpoint: captured.checkpoint,
        });
      }
      return captured.checkpoint;
    });
  }
}
