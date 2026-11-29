import type {
  Checkpoint,
  DiffScope,
  FileDiffPatch,
  FileDiffSummary,
  GitStatusSummary,
  HealthSnapshot,
  InlineReviewComment,
  ModelDescriptor,
  PermissionMode,
  Project,
  ProviderInstanceConfig,
  RuntimeRequest,
  RuntimeRequestResolution,
  ServerEvent,
  Thread,
  TurnAttachment,
  TurnItem,
  WorktreeInfo,
} from "@q3code/contracts";
import { Command, PanelLeft, PanelRight, Terminal as TerminalIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Q3Client, createQ3Client, createRequestId } from "./api/client.js";
import { ApprovalBar } from "./components/ApprovalBar.js";
import { CommandPalette } from "./components/CommandPalette.js";
import { Composer } from "./components/Composer.js";
import { DiffPanel, type WorkingTreeAction } from "./components/DiffPanel.js";
import { Sidebar } from "./components/Sidebar.js";
import { TerminalDrawer } from "./components/TerminalDrawer.js";
import { Timeline } from "./components/Timeline.js";
import { ToolkitModal } from "./components/ToolkitModal.js";

export interface AppProps {
  client?: Q3Client;
}

export function App({ client: injectedClient }: AppProps = {}) {
  const ownedClientRef = useRef<Q3Client | null>(null);
  const client = useMemo(() => {
    if (injectedClient) return injectedClient;
    if (!ownedClientRef.current) {
      ownedClientRef.current = createQ3Client();
    }
    return ownedClientRef.current;
  }, [injectedClient]);

  useEffect(() => {
    return () => {
      if (!injectedClient && ownedClientRef.current) {
        ownedClientRef.current.dispose();
        ownedClientRef.current = null;
      }
    };
  }, [injectedClient]);

  const [health, setHealth] = useState<HealthSnapshot | null>(null);
  const [projects, setProjects] = useState<Project[]>([]);
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [activeThreadId, setActiveThreadId] = useState<string | null>(null);
  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);

  const [providers, setProviders] = useState<ProviderInstanceConfig[]>([]);
  const [selectedProviderId, setSelectedProviderId] = useState<string>("");
  const [models, setModels] = useState<ModelDescriptor[]>([]);
  const [selectedModelId, setSelectedModelId] = useState<string>("");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("ask");

  const [turnItems, setTurnItems] = useState<TurnItem[]>([]);
  const [checkpoints, setCheckpoints] = useState<Checkpoint[]>([]);
  const [runtimeRequests, setRuntimeRequests] = useState<RuntimeRequest[]>([]);
  const [queuedPrompts, setQueuedPrompts] = useState<string[]>([]);

  const [diffScope, setDiffScope] = useState<DiffScope>("turn");
  const [diffFiles, setDiffFiles] = useState<FileDiffSummary[]>([]);
  const [selectedDiffFile, setSelectedDiffFile] = useState<string | null>(null);
  const [diffPatch, setDiffPatch] = useState<FileDiffPatch | null>(null);
  const [gitStatus, setGitStatus] = useState<GitStatusSummary | null>(null);
  const [reviewComments, setReviewComments] = useState<InlineReviewComment[]>([]);
  const [stagedReviewComments, setStagedReviewComments] = useState<InlineReviewComment[]>([]);

  const [showSidebar, setShowSidebar] = useState(true);
  const [showDiffPanel, setShowDiffPanel] = useState(true);
  const [showTerminal, setShowTerminal] = useState(false);
  const [diffWidth, setDiffWidth] = useState(460);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [toolkitOpen, setToolkitOpen] = useState(false);

  const activeThreadIdRef = useRef<string | null>(activeThreadId);
  activeThreadIdRef.current = activeThreadId;

  const activeThread = useMemo(
    () => threads.find((t) => t.id === activeThreadId) ?? null,
    [threads, activeThreadId],
  );

  const isRunning = activeThread?.status === "running";

  const refreshHealth = useCallback(async () => {
    const res = await client.request<HealthSnapshot>({
      id: createRequestId("health"),
      method: "health.get",
    });
    if (res.ok && res.result) {
      setHealth(res.result);
    }
  }, [client]);

  // Initial bootstrap
  useEffect(() => {
    let cancelled = false;
    const bootstrap = async () => {
      const [healthRes, projectsRes, providersRes] = await Promise.all([
        client.request<HealthSnapshot>({
          id: createRequestId("health"),
          method: "health.get",
        }),
        client.request<Project[]>({
          id: createRequestId("projects"),
          method: "projects.list",
        }),
        client.request<ProviderInstanceConfig[]>({
          id: createRequestId("providers"),
          method: "providers.list",
        }),
      ]);

      if (cancelled) return;

      if (healthRes.ok && healthRes.result) {
        setHealth(healthRes.result);
      }
      if (projectsRes.ok && Array.isArray(projectsRes.result)) {
        setProjects(projectsRes.result);
        const firstProject = projectsRes.result[0];
        if (firstProject) {
          setActiveProjectId((prev) => prev ?? firstProject.id);
        }
      }
      if (providersRes.ok && Array.isArray(providersRes.result)) {
        setProviders(providersRes.result);
        const firstEnabled = providersRes.result.find((p) => p.enabled) ?? providersRes.result[0];
        if (firstEnabled) {
          setSelectedProviderId((prev) => prev || firstEnabled.id);
          if (firstEnabled.defaultPermissionMode) {
            setPermissionMode(firstEnabled.defaultPermissionMode);
          }
        }
      }
    };

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [client]);

  // Load models when selected provider changes
  useEffect(() => {
    if (!selectedProviderId) return;
    let cancelled = false;
    const loadModels = async () => {
      const res = await client.request<ModelDescriptor[]>({
        id: createRequestId("models"),
        method: "providers.models",
        params: { providerInstanceId: selectedProviderId },
      });
      if (cancelled || !res.ok || !Array.isArray(res.result)) return;
      setModels(res.result);
      const defaultModel = res.result.find((m) => m.isDefault) ?? res.result[0];
      if (defaultModel) {
        setSelectedModelId(defaultModel.id);
      }
    };
    void loadModels();
    return () => {
      cancelled = true;
    };
  }, [client, selectedProviderId]);

  // Load project threads & worktrees
  useEffect(() => {
    if (!activeProjectId) return;
    let cancelled = false;
    const loadProjectData = async () => {
      const [threadsRes, worktreesRes, statusRes] = await Promise.all([
        client.request<Thread[]>({
          id: createRequestId("threads"),
          method: "threads.list",
          params: { projectId: activeProjectId },
        }),
        client.request<WorktreeInfo[]>({
          id: createRequestId("worktrees"),
          method: "git.worktrees",
          params: { projectId: activeProjectId },
        }),
        client.request<GitStatusSummary>({
          id: createRequestId("git-status"),
          method: "git.status",
          params: { projectId: activeProjectId },
        }),
      ]);

      if (cancelled) return;

      if (threadsRes.ok && Array.isArray(threadsRes.result)) {
        setThreads(threadsRes.result);
        setActiveThreadId((prev) => {
          if (prev && threadsRes.result.some((t) => t.id === prev)) {
            return prev;
          }
          return threadsRes.result[0]?.id ?? null;
        });
      }
      if (worktreesRes.ok && Array.isArray(worktreesRes.result)) {
        setWorktrees(worktreesRes.result);
      }
      if (statusRes.ok && statusRes.result) {
        setGitStatus(statusRes.result);
      }
    };

    void loadProjectData();
    return () => {
      cancelled = true;
    };
  }, [client, activeProjectId]);

  // Load active thread turns, checkpoints, review comments
  useEffect(() => {
    if (!activeThreadId) {
      setTurnItems([]);
      setCheckpoints([]);
      setReviewComments([]);
      setStagedReviewComments([]);
      return;
    }
    let cancelled = false;
    const loadThreadData = async () => {
      const [turnsRes, checkpointsRes, commentsRes] = await Promise.all([
        client.request<TurnItem[]>({
          id: createRequestId("turns"),
          method: "turns.list",
          params: { threadId: activeThreadId },
        }),
        client.request<Checkpoint[]>({
          id: createRequestId("checkpoints"),
          method: "checkpoints.list",
          params: { threadId: activeThreadId },
        }),
        client.request<InlineReviewComment[]>({
          id: createRequestId("comments"),
          method: "reviewComments.list",
          params: { threadId: activeThreadId },
        }),
      ]);

      if (cancelled) return;

      if (turnsRes.ok && Array.isArray(turnsRes.result)) {
        setTurnItems(turnsRes.result);
      }
      if (checkpointsRes.ok && Array.isArray(checkpointsRes.result)) {
        setCheckpoints(checkpointsRes.result);
      }
      if (commentsRes.ok && Array.isArray(commentsRes.result)) {
        setReviewComments(commentsRes.result);
      }
    };

    void loadThreadData();
    return () => {
      cancelled = true;
    };
  }, [client, activeThreadId]);

  // Load diff summary when project, thread, or scope changes
  useEffect(() => {
    if (!activeProjectId) return;
    let cancelled = false;
    const loadDiffSummary = async () => {
      const res = await client.request<FileDiffSummary[]>({
        id: createRequestId("diff-summary"),
        method: "git.diffSummary",
        params: {
          projectId: activeProjectId,
          threadId: activeThreadId ?? undefined,
          scope: diffScope,
        },
      });
      if (cancelled || !res.ok || !Array.isArray(res.result)) return;
      setDiffFiles(res.result);
      setSelectedDiffFile((prev) => {
        if (prev && res.result.some((f) => f.path === prev)) {
          return prev;
        }
        return res.result[0]?.path ?? null;
      });
    };

    void loadDiffSummary();
    return () => {
      cancelled = true;
    };
  }, [client, activeProjectId, activeThreadId, diffScope]);

  // Load diff patch for selected file
  useEffect(() => {
    if (!activeProjectId || !selectedDiffFile) {
      setDiffPatch(null);
      return;
    }
    let cancelled = false;
    const loadPatch = async () => {
      const res = await client.request<FileDiffPatch>({
        id: createRequestId("diff-patch"),
        method: "git.diffPatch",
        params: {
          projectId: activeProjectId,
          threadId: activeThreadId ?? undefined,
          scope: diffScope,
          filePath: selectedDiffFile,
        },
      });
      if (cancelled) return;
      if (res.ok && res.result) {
        setDiffPatch(res.result);
      } else {
        setDiffPatch(null);
      }
    };

    void loadPatch();
    return () => {
      cancelled = true;
    };
  }, [client, activeProjectId, activeThreadId, diffScope, selectedDiffFile]);

  // Subscribe to real-time server events
  useEffect(() => {
    return client.subscribe((event: ServerEvent) => {
      switch (event.type) {
        case "thread.updated":
          setThreads((prev) => {
            const exists = prev.some((t) => t.id === event.thread.id);
            return exists
              ? prev.map((t) => (t.id === event.thread.id ? event.thread : t))
              : [event.thread, ...prev];
          });
          break;
        case "turn.item":
          if (event.item.threadId === activeThreadIdRef.current) {
            setTurnItems((prev) => {
              const idx = prev.findIndex((i) => i.id === event.item.id);
              if (idx >= 0) {
                const next = [...prev];
                next[idx] = event.item;
                return next;
              }
              return [...prev, event.item];
            });
          }
          break;
        case "turn.delta":
          if (event.threadId === activeThreadIdRef.current) {
            setTurnItems((prev) => {
              const idx = prev.findIndex((i) => i.id === event.itemId);
              if (idx >= 0) {
                const existing = prev[idx];
                if (!existing) return prev;
                const next = [...prev];
                next[idx] = {
                  ...existing,
                  text: `${existing.text ?? ""}${event.delta}`,
                };
                return next;
              }
              const maxSeq = prev.reduce((max, item) => Math.max(max, item.sequence), 0);
              return [
                ...prev,
                {
                  id: event.itemId,
                  runId: event.runId,
                  threadId: event.threadId,
                  sequence: maxSeq + 1,
                  kind: "assistant_message",
                  role: "assistant",
                  text: event.delta,
                  createdAt: new Date().toISOString(),
                },
              ];
            });
          }
          break;
        case "runtime.request":
          setRuntimeRequests((prev) => {
            const exists = prev.some((r) => r.id === event.request.id);
            return exists
              ? prev.map((r) => (r.id === event.request.id ? event.request : r))
              : [...prev, event.request];
          });
          break;
        case "checkpoint.created":
          if (event.checkpoint.threadId === activeThreadIdRef.current) {
            setCheckpoints((prev) => [...prev, event.checkpoint]);
          }
          break;
        case "git.status":
          setGitStatus(event.status);
          break;
        case "health.updated":
          setHealth(event.health);
          break;
        default:
          break;
      }
    });
  }, [client]);

  // Global keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey)) return;
      const key = event.key.toLowerCase();
      if (key === "k") {
        event.preventDefault();
        setPaletteOpen((prev) => !prev);
      } else if (key === "d") {
        event.preventDefault();
        setShowDiffPanel((prev) => !prev);
      } else if (key === "j") {
        event.preventDefault();
        setShowTerminal((prev) => !prev);
      } else if (key === "b") {
        event.preventDefault();
        setShowSidebar((prev) => !prev);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleOpenProject = useCallback(
    async (name: string, rootPath: string) => {
      const res = await client.request<Project>({
        id: createRequestId("project-create"),
        method: "projects.create",
        params: { name, rootPath },
      });
      if (res.ok && res.result) {
        setProjects((prev) => [...prev, res.result]);
        setActiveProjectId(res.result.id);
      }
    },
    [client],
  );

  const handleCreateThread = useCallback(
    async ({ useWorktree }: { useWorktree: boolean }) => {
      if (!activeProjectId) return;
      const providerId = selectedProviderId || providers[0]?.id || "default";
      const res = await client.request<Thread>({
        id: createRequestId("thread-create"),
        method: "threads.create",
        params: {
          projectId: activeProjectId,
          title: useWorktree ? "Worktree task" : "New thread",
          providerInstanceId: providerId,
          modelId: selectedModelId || undefined,
          permissionMode,
          useWorktree,
        },
      });
      if (res.ok && res.result) {
        setThreads((prev) => [res.result, ...prev]);
        setActiveThreadId(res.result.id);
      }
    },
    [client, activeProjectId, selectedProviderId, providers, selectedModelId, permissionMode],
  );

  const handleSendPrompt = useCallback(
    async (payload: {
      prompt: string;
      attachments: TurnAttachment[];
      reviewComments: InlineReviewComment[];
      mode: "send" | "queue" | "steer";
    }) => {
      if (!activeThreadId) return;

      const parts: string[] = [];
      if (payload.prompt) {
        parts.push(payload.prompt);
      }
      if (payload.reviewComments.length > 0) {
        const formattedComments = payload.reviewComments
          .map((c) => `- ${c.filePath}:${c.line} (${c.side}): ${c.body}`)
          .join("\n");
        parts.push(`Inline diff review feedback:\n${formattedComments}`);
      }
      if (payload.attachments.length > 0) {
        const attachmentList = payload.attachments.map((a) => a.path ?? a.kind).join(", ");
        parts.push(`Attached files: ${attachmentList}`);
      }
      const combinedPrompt = parts.join("\n\n").trim();
      if (!combinedPrompt) return;

      setStagedReviewComments([]);

      if (payload.mode === "queue") {
        setQueuedPrompts((prev) => [...prev, combinedPrompt]);
        return;
      }

      await client.request({
        id: createRequestId("run-start"),
        method: "runs.start",
        params: {
          threadId: activeThreadId,
          prompt: combinedPrompt,
          modelId: selectedModelId || undefined,
          permissionMode,
        },
      });
    },
    [client, activeThreadId, selectedModelId, permissionMode],
  );

  const handleStopRun = useCallback(async () => {
    if (!activeThread?.activeRunId) return;
    await client.request({
      id: createRequestId("run-cancel"),
      method: "runs.cancel",
      params: { runId: activeThread.activeRunId },
    });
  }, [client, activeThread?.activeRunId]);

  const handleResolveRequest = useCallback(
    async (requestId: string, resolution: RuntimeRequestResolution) => {
      const res = await client.request({
        id: createRequestId("req-resolve"),
        method: "requests.resolve",
        params: { requestId, resolution },
      });
      if (res.ok) {
        setRuntimeRequests((prev) =>
          prev.map((req) =>
            req.id === requestId
              ? {
                  ...req,
                  status:
                    resolution.decision === "deny"
                      ? "denied"
                      : resolution.decision === "answer"
                        ? "answered"
                        : "approved",
                  responsePayload: resolution,
                }
              : req,
          ),
        );
      }
    },
    [client],
  );

  const handleRestoreCheckpoint = useCallback(
    async (checkpointId: string) => {
      const res = await client.request({
        id: createRequestId("cp-restore"),
        method: "checkpoints.restore",
        params: { checkpointId },
      });
      if (res.ok) {
        setCheckpoints((prev) =>
          prev.map((cp) => (cp.id === checkpointId ? { ...cp, status: "restored" } : cp)),
        );
      }
    },
    [client],
  );

  const handleAddReviewComment = useCallback(
    async (input: {
      filePath: string;
      line: number;
      side: "old" | "new";
      body: string;
    }) => {
      if (!activeThreadId) return;
      const res = await client.request<InlineReviewComment>({
        id: createRequestId("comment-create"),
        method: "reviewComments.create",
        params: {
          threadId: activeThreadId,
          filePath: input.filePath,
          line: input.line,
          side: input.side,
          body: input.body,
        },
      });

      const now = new Date().toISOString();
      const created: InlineReviewComment =
        res.ok && res.result
          ? res.result
          : {
              id: createRequestId("local-comment"),
              threadId: activeThreadId,
              filePath: input.filePath,
              line: input.line,
              side: input.side,
              body: input.body,
              resolved: false,
              createdAt: now,
              updatedAt: now,
            };

      setReviewComments((prev) => [...prev, created]);
      setStagedReviewComments((prev) => [...prev, created]);
    },
    [client, activeThreadId],
  );

  const handleWorkingTreeAction = useCallback(
    async (action: WorkingTreeAction) => {
      if (!activeProjectId) return;
      // Refresh git status after working tree action
      const res = await client.request<GitStatusSummary>({
        id: createRequestId(`git-${action.action}`),
        method: "git.status",
        params: {
          projectId: activeProjectId,
          threadId: activeThreadId ?? undefined,
        },
      });
      if (res.ok && res.result) {
        setGitStatus(res.result);
      }
    },
    [client, activeProjectId, activeThreadId],
  );

  const startResizeDiff = (event: React.MouseEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = diffWidth;

    const onMove = (moveEvent: MouseEvent) => {
      const delta = startX - moveEvent.clientX;
      setDiffWidth(Math.max(340, Math.min(780, startWidth + delta)));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const activeThreadRequests = useMemo(
    () => runtimeRequests.filter((r) => !activeThreadId || r.threadId === activeThreadId),
    [runtimeRequests, activeThreadId],
  );

  const availableFiles = useMemo(() => diffFiles.map((f) => f.path), [diffFiles]);

  const worktreeLabel =
    activeThread?.branchName ||
    gitStatus?.branch ||
    projects.find((p) => p.id === activeProjectId)?.defaultBranch ||
    "main";

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[#0c0e12] text-[#e6edf3]">
      {showSidebar && (
        <Sidebar
          projects={projects}
          activeProjectId={activeProjectId}
          threads={threads}
          activeThreadId={activeThreadId}
          worktrees={worktrees}
          onSelectProject={setActiveProjectId}
          onOpenProject={handleOpenProject}
          onSelectThread={setActiveThreadId}
          onCreateThread={handleCreateThread}
          onOpenToolkit={() => setToolkitOpen(true)}
        />
      )}

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-11 shrink-0 items-center justify-between border-b border-[#222938] bg-[#131720] px-3">
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              title="Toggle sidebar (Cmd/Ctrl+B)"
              aria-label="Toggle sidebar"
              onClick={() => setShowSidebar((prev) => !prev)}
              className="rounded border border-[#222938] p-1 text-slate-400 hover:border-[#2e374a] hover:text-white"
            >
              <PanelLeft className="h-3.5 w-3.5" />
            </button>
            <h1 className="truncate text-xs font-semibold text-slate-100">
              {activeThread?.title ?? "Select or create a thread"}
            </h1>
            {activeThread?.branchName && (
              <span className="rounded border border-[#222938] bg-[#0c0e12] px-1.5 py-0.5 font-mono text-[11px] text-slate-400">
                {activeThread.branchName}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setPaletteOpen(true)}
              className="inline-flex items-center gap-1.5 rounded border border-[#222938] bg-[#0c0e12] px-2 py-1 text-[11px] text-slate-300 hover:border-emerald-500/50 hover:text-white"
            >
              <Command className="h-3 w-3 text-emerald-400" />
              <span>Command Palette</span>
              <kbd className="font-mono text-[10px] text-slate-500">⌘K</kbd>
            </button>
            <button
              type="button"
              title="Toggle terminal drawer (Cmd/Ctrl+J)"
              aria-label="Toggle terminal drawer"
              aria-pressed={showTerminal}
              onClick={() => setShowTerminal((prev) => !prev)}
              className={`rounded border p-1 ${
                showTerminal
                  ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                  : "border-[#222938] text-slate-400 hover:text-white"
              }`}
            >
              <TerminalIcon className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              title="Toggle diff panel (Cmd/Ctrl+D)"
              aria-label="Toggle diff panel"
              aria-pressed={showDiffPanel}
              onClick={() => setShowDiffPanel((prev) => !prev)}
              className={`rounded border p-1 ${
                showDiffPanel
                  ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                  : "border-[#222938] text-slate-400 hover:text-white"
              }`}
            >
              <PanelRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </header>

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <main className="flex min-w-0 flex-1 flex-col">
            <Timeline
              items={turnItems}
              checkpoints={checkpoints}
              isRunning={isRunning}
              onRestoreCheckpoint={handleRestoreCheckpoint}
            />

            <ApprovalBar requests={activeThreadRequests} onResolve={handleResolveRequest} />

            <Composer
              disabled={!activeThreadId}
              isRunning={isRunning}
              providers={providers}
              selectedProviderId={selectedProviderId}
              models={models}
              selectedModelId={selectedModelId}
              permissionMode={permissionMode}
              availableFiles={availableFiles}
              stagedReviewComments={stagedReviewComments}
              queuedPrompts={queuedPrompts}
              onChangeProvider={setSelectedProviderId}
              onChangeModel={setSelectedModelId}
              onChangePermissionMode={setPermissionMode}
              onRemoveReviewComment={(id) =>
                setStagedReviewComments((prev) => prev.filter((c) => c.id !== id))
              }
              onRemoveQueuedPrompt={(idx) =>
                setQueuedPrompts((prev) => prev.filter((_, i) => i !== idx))
              }
              onSend={handleSendPrompt}
              onStop={handleStopRun}
            />
          </main>

          {showDiffPanel && (
            <>
              <div
                role="separator"
                tabIndex={0}
                aria-orientation="vertical"
                aria-label="Resize diff panel"
                aria-valuenow={diffWidth}
                aria-valuemin={340}
                aria-valuemax={780}
                onMouseDown={startResizeDiff}
                onKeyDown={(e) => {
                  if (e.key === "ArrowLeft") {
                    setDiffWidth((w) => Math.min(780, w + 24));
                  } else if (e.key === "ArrowRight") {
                    setDiffWidth((w) => Math.max(340, w - 24));
                  }
                }}
                className="w-1 cursor-col-resize bg-transparent hover:bg-emerald-500/40 focus:bg-emerald-500/50 focus:outline-none"
              />
              <div style={{ width: diffWidth }} className="h-full shrink-0">
                <DiffPanel
                  scope={diffScope}
                  onChangeScope={setDiffScope}
                  files={diffFiles}
                  selectedFilePath={selectedDiffFile}
                  onSelectFile={setSelectedDiffFile}
                  patch={diffPatch}
                  gitStatus={gitStatus}
                  comments={reviewComments}
                  onAddReviewComment={handleAddReviewComment}
                  onWorkingTreeAction={handleWorkingTreeAction}
                />
              </div>
            </>
          )}
        </div>

        <TerminalDrawer
          client={client}
          projectId={activeProjectId}
          threadId={activeThreadId}
          worktreeLabel={worktreeLabel}
          isOpen={showTerminal}
          onToggleOpen={() => setShowTerminal((prev) => !prev)}
        />
      </div>

      <CommandPalette
        isOpen={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        projects={projects}
        threads={threads}
        health={health}
        transportMode={client.transportMode}
        onSelectProject={setActiveProjectId}
        onSelectThread={setActiveThreadId}
        onCreateWorktreeThread={() => void handleCreateThread({ useWorktree: true })}
        onToggleDiff={() => setShowDiffPanel((prev) => !prev)}
        onToggleTerminal={() => setShowTerminal((prev) => !prev)}
        onRefreshHealth={() => void refreshHealth()}
        onOpenToolkit={() => setToolkitOpen(true)}
      />

      <ToolkitModal isOpen={toolkitOpen} onClose={() => setToolkitOpen(false)} client={client} />
    </div>
  );
}
