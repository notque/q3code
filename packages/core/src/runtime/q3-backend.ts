import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  HealthSnapshot,
  InlineReviewComment,
  IpcRequest,
  IpcResponse,
  ModelDescriptor,
  ProviderEvent,
  ProviderHealthEntry,
  ProviderInstanceConfig,
  ProviderSessionRuntime,
  ServerEvent,
  TokenUsage,
} from "@q3code/contracts";
import { Q3Database } from "../db/database.js";
import { ApprovalGate } from "../git/approval-gate.js";
import { CheckpointStore } from "../git/checkpoint-store.js";
import { DiffService } from "../git/diff-service.js";
import { GitRunner } from "../git/git-runner.js";
import { WorktreeManager } from "../git/worktree-manager.js";
import { type CrashRecoveryReport, reconcileOnStartup } from "../orchestration/crash-recovery.js";
import { ThreadRunner } from "../orchestration/thread-runner.js";
import { WorkspaceFS } from "../security/workspace-fs.js";
import { PtyManager } from "../terminal/pty-manager.js";
import { VexjoyToolkitManager } from "../toolkit/vexjoy-toolkit.js";

export interface ProviderRegistryLike {
  listInstances(): ProviderInstanceConfig[];
  registerInstance(config: ProviderInstanceConfig): void;
  probeAll(): Promise<ProviderHealthEntry[]>;
  listModels(instanceId: string): Promise<ModelDescriptor[]>;
  createSession(instanceId: string, cwd: string): Promise<ProviderSessionRuntime>;
}

export interface Q3BackendOptions {
  dataDir?: string;
  version?: string;
  providers: ProviderRegistryLike;
  toolkit?: VexjoyToolkitManager;
}

export class Q3Backend {
  readonly dataDir: string;
  readonly db: Q3Database;
  readonly git: GitRunner;
  readonly approvalGate: ApprovalGate;
  readonly checkpointStore: CheckpointStore;
  readonly worktreeManager: WorktreeManager;
  readonly diffService: DiffService;
  readonly workspaceFS: WorkspaceFS;
  readonly threadRunner: ThreadRunner;
  readonly ptyManager: PtyManager;
  readonly toolkit: VexjoyToolkitManager;
  readonly recoveryReport: CrashRecoveryReport;

  private readonly providers: ProviderRegistryLike;
  private readonly version: string;
  private readonly startedAtMs = Date.now();
  private readonly emitter = new EventEmitter();
  private readonly sessionsByThread = new Map<string, ProviderSessionRuntime>();
  private readonly requestSessionMap = new Map<string, ProviderSessionRuntime>();
  private readonly reviewComments = new Map<string, InlineReviewComment>();
  private readonly unsubscribers: Array<() => void> = [];
  private closed = false;

  constructor(options: Q3BackendOptions) {
    this.version = options.version ?? "0.1.0";
    this.providers = options.providers;
    this.dataDir =
      options.dataDir === ":memory:"
        ? ":memory:"
        : path.resolve(options.dataDir ?? path.join(os.homedir(), ".q3code"));

    const dbPath = this.dataDir === ":memory:" ? ":memory:" : path.join(this.dataDir, "q3code.db");
    this.db = new Q3Database(dbPath);
    this.recoveryReport = reconcileOnStartup(this.db);

    this.git = new GitRunner();
    this.approvalGate = new ApprovalGate(this.db, this.git);
    this.checkpointStore = new CheckpointStore(this.git, this.db);
    this.worktreeManager = new WorktreeManager(
      this.git,
      this.dataDir === ":memory:" ? path.join(os.tmpdir(), "q3code-memory") : this.dataDir,
    );
    this.diffService = new DiffService(this.git);
    this.workspaceFS = new WorkspaceFS({
      dataDir: this.dataDir === ":memory:" ? undefined : this.dataDir,
    });
    for (const project of this.db.listProjects()) {
      try {
        this.workspaceFS.registerRoot(project.rootPath);
      } catch {
        // Ignore stale roots on startup
      }
    }

    this.threadRunner = new ThreadRunner({
      db: this.db,
      checkpointStore: this.checkpointStore,
    });
    this.ptyManager = new PtyManager({ db: this.db });
    this.toolkit = options.toolkit ?? new VexjoyToolkitManager();

    this.unsubscribers.push(
      this.threadRunner.subscribe((event) => {
        this.emitEvent(event);
      }),
    );
    this.unsubscribers.push(
      this.ptyManager.onEvent((event) => {
        this.emitEvent({ type: "terminal.event", event });
      }),
    );
  }

  emitEvent(event: ServerEvent): void {
    this.emitter.emit("event", event);
  }

  onEvent(listener: (event: ServerEvent) => void): () => void {
    this.emitter.on("event", listener);
    return () => {
      this.emitter.off("event", listener);
    };
  }

  async getHealth(): Promise<HealthSnapshot> {
    const activeRuns = this.db.listRunsByStatus(["running", "waiting_input"]).length;
    const activeTerminals = this.ptyManager.listSessions().filter((s) => !s.closed).length;
    const providers = await this.providers.probeAll().catch(() => []);
    return {
      status: "ok",
      version: this.version,
      uptimeSeconds: Math.max(0, Math.floor((Date.now() - this.startedAtMs) / 1000)),
      dbReady: !this.closed,
      providers,
      activeRuns,
      activeTerminals,
      timestamp: new Date().toISOString(),
    };
  }

  private resolveRepoPath(projectId: string, threadId?: string): string {
    if (threadId) {
      const thread = this.db.getThread(threadId);
      if (thread?.worktreePath) {
        return path.resolve(thread.worktreePath);
      }
    }
    const project = this.db.getProject(projectId);
    if (!project) {
      throw new Error(`Project not found: ${projectId}`);
    }
    return path.resolve(project.rootPath);
  }

  private async getOrCreateSession(
    threadId: string,
    providerInstanceId: string,
    cwd: string,
  ): Promise<ProviderSessionRuntime> {
    const existing = this.sessionsByThread.get(threadId);
    if (existing && existing.providerId === providerInstanceId) {
      return existing;
    }
    if (existing) {
      await existing.dispose().catch(() => {});
      this.sessionsByThread.delete(threadId);
    }
    const session = await this.providers.createSession(providerInstanceId, cwd);
    this.sessionsByThread.set(threadId, session);
    return session;
  }

  async dispatch(request: IpcRequest): Promise<IpcResponse> {
    try {
      const result = await this.handleMethod(request);
      return {
        id: request.id,
        ok: true,
        result,
      };
    } catch (err) {
      return {
        id: request.id,
        ok: false,
        error: {
          code: "BACKEND_ERROR",
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  private async handleMethod(request: IpcRequest): Promise<unknown> {
    switch (request.method) {
      case "health.get":
        return await this.getHealth();

      case "projects.list":
        return this.db.listProjects();

      case "projects.create": {
        const resolvedRoot = path.resolve(request.params.rootPath);
        const existing = this.db.getProjectByRootPath(resolvedRoot);
        if (existing) {
          this.workspaceFS.registerRoot(existing.rootPath);
          return existing;
        }
        const project = this.db.createProject({
          name: request.params.name,
          rootPath: resolvedRoot,
          defaultBranch: request.params.defaultBranch,
        });
        this.workspaceFS.registerRoot(project.rootPath);
        return project;
      }

      case "projects.delete": {
        const existing = this.db.getProject(request.params.projectId);
        if (existing) {
          this.workspaceFS.unregisterRoot(existing.rootPath);
        }
        return { deleted: this.db.deleteProject(request.params.projectId) };
      }

      case "threads.list":
        return this.db.listThreads(request.params.projectId);

      case "threads.create": {
        const project = this.db.getProject(request.params.projectId);
        if (!project) {
          throw new Error(`Project not found: ${request.params.projectId}`);
        }
        let worktreePath: string | undefined;
        let branchName: string | undefined;
        let baseCommit: string | undefined;

        if (request.params.useWorktree) {
          const slug = `q3/${randomUUID().slice(0, 8)}`;
          const wt = await this.worktreeManager.createWorktree({
            repoPath: project.rootPath,
            branchName: slug,
            baseRef: project.defaultBranch,
            repoName: project.name,
          });
          worktreePath = wt.path;
          branchName = wt.branch;
          baseCommit = wt.headSha;
          this.workspaceFS.registerRoot(wt.path);
        }

        const thread = this.db.createThread({
          projectId: request.params.projectId,
          title: request.params.title,
          providerInstanceId: request.params.providerInstanceId,
          modelId: request.params.modelId,
          permissionMode: request.params.permissionMode,
          worktreePath,
          branchName,
          baseCommit,
        });
        this.emitEvent({ type: "thread.updated", thread });
        return thread;
      }

      case "threads.get": {
        const thread = this.db.getThread(request.params.threadId);
        if (!thread) {
          throw new Error(`Thread not found: ${request.params.threadId}`);
        }
        return thread;
      }

      case "threads.archive": {
        const updated = this.db.updateThread(request.params.threadId, {
          status: "archived",
          archivedAt: new Date().toISOString(),
        });
        if (!updated) {
          throw new Error(`Thread not found: ${request.params.threadId}`);
        }
        this.emitEvent({ type: "thread.updated", thread: updated });
        return updated;
      }

      case "runs.start": {
        const { threadId, prompt, modelId, permissionMode } = request.params;
        const handle = this.threadRunner.enqueueTurn({
          threadId,
          prompt,
          modelId,
          permissionMode,
          executor: async (ctx) => {
            const session = await this.getOrCreateSession(
              ctx.thread.id,
              ctx.startedModes.providerInstanceId,
              ctx.workspacePath,
            );

            let assistantBuffer = "";
            let tokenUsage: TokenUsage | undefined;

            return await new Promise((resolveTurn) => {
              let settled = false;
              const finish = (result: {
                status: "completed" | "interrupted" | "failed" | "cancelled";
                assistantText?: string;
                error?: string;
                tokenUsage?: TokenUsage;
              }) => {
                if (settled) return;
                settled = true;
                unsubscribe();
                ctx.signal.removeEventListener("abort", onAbort);
                resolveTurn(result);
              };

              const onAbort = () => {
                void session.interrupt().catch(() => {});
                finish({
                  status: "cancelled",
                  assistantText: assistantBuffer || undefined,
                  tokenUsage,
                });
              };
              ctx.signal.addEventListener("abort", onAbort, { once: true });

              const unsubscribe = session.onEvent((ev: ProviderEvent) => {
                switch (ev.type) {
                  case "turn_started":
                    ctx.markProviderAccepted(ev.turnId, session.sessionId);
                    break;
                  case "text_delta":
                    assistantBuffer += ev.delta;
                    ctx.emitDelta(ev.itemId, ev.delta);
                    break;
                  case "tool_call": {
                    const item = this.db.createTurnItem({
                      runId: ctx.run.id,
                      threadId: ctx.thread.id,
                      kind: "tool_call",
                      toolName: ev.toolName,
                      toolCallId: ev.callId,
                      toolInput: ev.input,
                    });
                    this.emitEvent({ type: "turn.item", item });
                    break;
                  }
                  case "tool_result": {
                    const item = this.db.createTurnItem({
                      runId: ctx.run.id,
                      threadId: ctx.thread.id,
                      kind: "tool_result",
                      toolName: ev.toolName,
                      toolCallId: ev.callId,
                      toolOutput: ev.output,
                      isError: ev.isError,
                    });
                    this.emitEvent({ type: "turn.item", item });
                    break;
                  }
                  case "runtime_request": {
                    const savedReq = this.db.createRuntimeRequest({
                      id: ev.request.id,
                      runId: ctx.run.id,
                      threadId: ctx.thread.id,
                      kind: ev.request.kind,
                      title: ev.request.title,
                      description: ev.request.description,
                      command: ev.request.command,
                      cwd: ev.request.cwd,
                      filePath: ev.request.filePath,
                      sha256: ev.request.sha256,
                      options: ev.request.options,
                      capability: ev.request.capability,
                    });
                    this.requestSessionMap.set(savedReq.id, session);
                    this.emitEvent({ type: "runtime.request", request: savedReq });
                    break;
                  }
                  case "usage_updated":
                    tokenUsage = {
                      inputTokens: ev.inputTokens,
                      outputTokens: ev.outputTokens,
                      cacheReadTokens: ev.cacheReadTokens,
                      cacheWriteTokens: ev.cacheWriteTokens,
                    };
                    break;
                  case "turn_completed":
                    finish({
                      status: ev.status,
                      assistantText: assistantBuffer || undefined,
                      error: ev.error,
                      tokenUsage,
                    });
                    break;
                  case "error":
                    if (!ev.recoverable) {
                      finish({
                        status: "failed",
                        assistantText: assistantBuffer || undefined,
                        error: ev.message,
                        tokenUsage,
                      });
                    }
                    break;
                  default:
                    break;
                }
              });

              void session
                .startTurn({
                  threadId: ctx.thread.id,
                  runId: ctx.run.id,
                  prompt,
                  cwd: ctx.workspacePath,
                  modelId: ctx.startedModes.modelId,
                  permissionMode: ctx.startedModes.permissionMode,
                })
                .catch((err) => {
                  finish({
                    status: "failed",
                    assistantText: assistantBuffer || undefined,
                    error: err instanceof Error ? err.message : String(err),
                    tokenUsage,
                  });
                });
            });
          },
        });
        return handle.run;
      }

      case "runs.cancel":
        return { cancelled: this.threadRunner.cancelRun(request.params.runId) };

      case "runs.list":
        return this.db.listRuns(request.params.threadId);

      case "turns.list":
        return this.db.listTurnItems(request.params.threadId, request.params.runId);

      case "requests.resolve": {
        const resolved = this.db.resolveRuntimeRequest(
          request.params.requestId,
          request.params.resolution,
        );
        const session = this.requestSessionMap.get(request.params.requestId);
        if (session) {
          this.requestSessionMap.delete(request.params.requestId);
          await session.respondToRequest(request.params.requestId, request.params.resolution);
        }
        return resolved ?? { ok: true };
      }

      case "providers.list":
        return this.providers.listInstances();

      case "providers.upsert": {
        this.providers.registerInstance(request.params.config);
        return request.params.config;
      }

      case "providers.models":
        return await this.providers.listModels(request.params.providerInstanceId);

      case "git.status": {
        const repoPath = this.resolveRepoPath(request.params.projectId, request.params.threadId);
        const status = await this.diffService.getStatusSummary(repoPath);
        this.emitEvent({
          type: "git.status",
          projectId: request.params.projectId,
          threadId: request.params.threadId,
          status,
        });
        return status;
      }

      case "git.diffSummary": {
        const repoPath = this.resolveRepoPath(request.params.projectId, request.params.threadId);
        const project = this.db.getProject(request.params.projectId);
        if (request.params.scope === "turn") {
          return await this.diffService.getDiffSummary({
            repoPath,
            scope: "working-tree",
          });
        }
        return await this.diffService.getDiffSummary({
          repoPath,
          scope: request.params.scope,
          baseBranch: project?.defaultBranch,
        });
      }

      case "git.diffPatch": {
        const repoPath = this.resolveRepoPath(request.params.projectId, request.params.threadId);
        const project = this.db.getProject(request.params.projectId);
        const scope = request.params.scope === "turn" ? "working-tree" : request.params.scope;
        return (
          (await this.diffService.getDiffPatch({
            repoPath,
            scope,
            baseBranch: project?.defaultBranch,
            filePath: request.params.filePath,
          })) ?? null
        );
      }

      case "git.worktrees": {
        const repoPath = this.resolveRepoPath(request.params.projectId);
        return await this.worktreeManager.listWorktrees(repoPath);
      }

      case "git.hooks": {
        const repoPath = this.resolveRepoPath(request.params.projectId);
        return await this.approvalGate.inspectHooks(repoPath, request.params.projectId);
      }

      case "git.approveHook":
        return this.approvalGate.approveCommand({
          projectId: request.params.projectId,
          pattern: `git-hook:${request.params.hookName}`,
          sha256: request.params.sha256,
          scope: "project",
          approvedBy: "local-user",
        });

      case "git.stageFile": {
        const repoPath = this.resolveRepoPath(request.params.projectId, request.params.threadId);
        await this.diffService.stageFile(repoPath, request.params.filePath);
        return await this.diffService.getStatusSummary(repoPath);
      }

      case "git.unstageFile": {
        const repoPath = this.resolveRepoPath(request.params.projectId, request.params.threadId);
        await this.diffService.unstageFile(repoPath, request.params.filePath);
        return await this.diffService.getStatusSummary(repoPath);
      }

      case "git.discardFile": {
        const repoPath = this.resolveRepoPath(request.params.projectId, request.params.threadId);
        await this.diffService.discardFile(repoPath, request.params.filePath);
        return await this.diffService.getStatusSummary(repoPath);
      }

      case "git.commit": {
        const repoPath = this.resolveRepoPath(request.params.projectId, request.params.threadId);
        return await this.diffService.commit(repoPath, request.params.message);
      }

      case "file.read": {
        const repoPath = this.resolveRepoPath(request.params.projectId, request.params.threadId);
        this.workspaceFS.registerRoot(repoPath);
        const content = await this.workspaceFS.readTextFile(request.params.filePath, {
          root: repoPath,
        });
        return { path: request.params.filePath, content };
      }

      case "file.list": {
        const repoPath = this.resolveRepoPath(request.params.projectId, request.params.threadId);
        this.workspaceFS.registerRoot(repoPath);
        const targetDir = request.params.dirPath
          ? (await this.workspaceFS.resolveConfinedPath(request.params.dirPath, "read", repoPath))
              .resolvedPath
          : repoPath;
        const entries = await fs.readdir(targetDir, { withFileTypes: true });
        return entries
          .filter((entry) => entry.name !== ".git" && entry.name !== "node_modules")
          .map((entry) => ({
            name: entry.name,
            type: entry.isDirectory() ? "directory" : "file",
          }))
          .sort((a, b) => a.name.localeCompare(b.name));
      }

      case "checkpoints.list":
        return this.db.listCheckpoints(request.params.threadId);

      case "checkpoints.create": {
        const thread = this.db.getThread(request.params.threadId);
        if (!thread) {
          throw new Error(`Thread not found: ${request.params.threadId}`);
        }
        const repoPath = this.resolveRepoPath(thread.projectId, thread.id);
        const captured = await this.checkpointStore.captureCheckpoint({
          repoPath,
          threadId: thread.id,
          label: request.params.label,
        });
        if (captured.checkpoint) {
          this.emitEvent({ type: "checkpoint.created", checkpoint: captured.checkpoint });
        }
        return captured.checkpoint ?? captured;
      }

      case "checkpoints.restore": {
        const cp = this.db.getCheckpoint(request.params.checkpointId);
        if (!cp) {
          throw new Error(`Checkpoint not found: ${request.params.checkpointId}`);
        }
        return await this.threadRunner.rollbackToCheckpoint({
          threadId: cp.threadId,
          checkpointId: cp.id,
          mode: "full",
        });
      }

      case "reviewComments.list":
        return [...this.reviewComments.values()].filter(
          (c) => c.threadId === request.params.threadId,
        );

      case "reviewComments.create": {
        const now = new Date().toISOString();
        const comment: InlineReviewComment = {
          id: randomUUID(),
          threadId: request.params.threadId,
          filePath: request.params.filePath,
          line: request.params.line,
          side: request.params.side,
          body: request.params.body,
          resolved: false,
          createdAt: now,
          updatedAt: now,
        };
        this.reviewComments.set(comment.id, comment);
        return comment;
      }

      case "reviewComments.resolve": {
        const existing = this.reviewComments.get(request.params.commentId);
        if (!existing) {
          throw new Error(`Review comment not found: ${request.params.commentId}`);
        }
        const updated: InlineReviewComment = {
          ...existing,
          resolved: request.params.resolved,
          updatedAt: new Date().toISOString(),
        };
        this.reviewComments.set(updated.id, updated);
        return updated;
      }

      case "terminal.open": {
        const cwd = this.resolveRepoPath(request.params.projectId, request.params.threadId);
        return await this.ptyManager.spawnSession({
          cwd,
          threadId: request.params.threadId,
          cols: request.params.cols,
          rows: request.params.rows,
        });
      }

      case "terminal.write": {
        this.ptyManager.write(request.params.sessionId, request.params.data);
        return { ok: true };
      }

      case "terminal.resize": {
        this.ptyManager.resize(request.params.sessionId, request.params.cols, request.params.rows);
        return { ok: true };
      }

      case "terminal.close": {
        await this.ptyManager.closeSession(request.params.sessionId);
        return { ok: true };
      }

      case "usage.snapshot":
        return this.db.getLocalUsageSnapshot(request.params?.windowDays ?? 30);

      case "toolkit.status":
        return await this.toolkit.getStatus(request.params?.repoDir);

      case "toolkit.previewInstall":
        return await this.toolkit.previewInstall({
          repoDir: request.params?.repoDir,
          target: request.params?.target,
        });

      case "toolkit.install":
        return await this.toolkit.install({
          repoDir: request.params.repoDir,
          target: request.params.target,
          confirmed: request.params.confirmed,
        });

      case "toolkit.doctor":
        return await this.toolkit.doctor({
          repoDir: request.params?.repoDir,
          target: request.params?.target,
        });
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;

    for (const session of this.sessionsByThread.values()) {
      await session.dispose().catch(() => {});
    }
    this.sessionsByThread.clear();
    this.requestSessionMap.clear();

    await this.ptyManager.shutdownAll();
    this.db.close();
    this.emitter.removeAllListeners();
  }
}

export async function createQ3Backend(options: Q3BackendOptions): Promise<Q3Backend> {
  if (options.dataDir && options.dataDir !== ":memory:") {
    await fs.mkdir(path.resolve(options.dataDir), { recursive: true, mode: 0o700 });
  } else if (!options.dataDir) {
    await fs.mkdir(path.join(os.homedir(), ".q3code"), { recursive: true, mode: 0o700 });
  }
  return new Q3Backend(options);
}
