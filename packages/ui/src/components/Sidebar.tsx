import type { Project, Thread, ThreadStatus, WorktreeInfo } from "@q3code/contracts";
import {
  ChevronDown,
  ChevronRight,
  FolderGit2,
  FolderPlus,
  GitBranch,
  Package,
  Plus,
  Search,
  ShieldCheck,
} from "lucide-react";
import { useMemo, useState } from "react";

export interface SidebarProps {
  projects: Project[];
  activeProjectId: string | null;
  threads: Thread[];
  activeThreadId: string | null;
  worktrees: WorktreeInfo[];
  onSelectProject: (projectId: string) => void;
  onOpenProject: (name: string, rootPath: string) => Promise<void> | void;
  onSelectThread: (threadId: string) => void;
  onCreateThread: (options: { useWorktree: boolean }) => Promise<void> | void;
  onOpenToolkit?: () => void;
}

function StatusIndicator({ status }: { status: ThreadStatus }) {
  switch (status) {
    case "running":
      return (
        <span
          title="Running"
          className="inline-flex h-2 w-2 shrink-0 rounded-full bg-emerald-400 animate-pulse"
        />
      );
    case "waiting_approval":
      return (
        <span
          title="Waiting for approval"
          className="inline-flex shrink-0 items-center rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-300"
        >
          Approval
        </span>
      );
    case "error":
      return (
        <span title="Error" className="inline-flex h-2 w-2 shrink-0 rounded-full bg-red-400" />
      );
    case "archived":
      return (
        <span title="Archived" className="inline-flex h-2 w-2 shrink-0 rounded-full bg-slate-600" />
      );
    default:
      return (
        <span title="Idle" className="inline-flex h-2 w-2 shrink-0 rounded-full bg-slate-500" />
      );
  }
}

export function Sidebar({
  projects,
  activeProjectId,
  threads,
  activeThreadId,
  worktrees,
  onSelectProject,
  onOpenProject,
  onSelectThread,
  onCreateThread,
  onOpenToolkit,
}: SidebarProps) {
  const [searchQuery, setSearchQuery] = useState("");
  const [showOpenProject, setShowOpenProject] = useState(false);
  const [newProjectPath, setNewProjectPath] = useState("");
  const [newProjectName, setNewProjectName] = useState("");
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [isSubmittingProject, setIsSubmittingProject] = useState(false);

  const activeProject = useMemo(
    () => projects.find((project) => project.id === activeProjectId) ?? null,
    [projects, activeProjectId],
  );

  const worktreeByBranch = useMemo(() => {
    const map = new Map<string, WorktreeInfo>();
    for (const wt of worktrees) {
      map.set(wt.branch, wt);
    }
    return map;
  }, [worktrees]);

  const groupedThreads = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    const filtered = threads.filter((thread) => {
      if (thread.status === "archived") {
        return false;
      }
      if (!query) {
        return true;
      }
      return (
        thread.title.toLowerCase().includes(query) ||
        (thread.branchName ?? "").toLowerCase().includes(query)
      );
    });

    const groups = new Map<string, Thread[]>();
    for (const thread of filtered) {
      const groupKey = thread.branchName || activeProject?.defaultBranch || "main";
      const existing = groups.get(groupKey);
      if (existing) {
        existing.push(thread);
      } else {
        groups.set(groupKey, [thread]);
      }
    }

    return Array.from(groups.entries()).sort(([a], [b]) => {
      const defaultBranch = activeProject?.defaultBranch ?? "main";
      if (a === defaultBranch) return -1;
      if (b === defaultBranch) return 1;
      return a.localeCompare(b);
    });
  }, [threads, searchQuery, activeProject]);

  const toggleGroup = (groupKey: string) => {
    setCollapsedGroups((prev) => ({
      ...prev,
      [groupKey]: !prev[groupKey],
    }));
  };

  const handleSubmitProject = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmedPath = newProjectPath.trim();
    if (!trimmedPath) {
      return;
    }
    const derivedName =
      newProjectName.trim() || trimmedPath.split("/").filter(Boolean).pop() || "workspace";
    setIsSubmittingProject(true);
    try {
      await onOpenProject(derivedName, trimmedPath);
      setNewProjectPath("");
      setNewProjectName("");
      setShowOpenProject(false);
    } finally {
      setIsSubmittingProject(false);
    }
  };

  return (
    <aside
      aria-label="Workspace sidebar"
      className="flex h-full w-64 shrink-0 flex-col border-r border-[#222938] bg-[#131720] text-[#e6edf3]"
    >
      <div className="border-b border-[#222938] p-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="font-mono text-xs font-semibold tracking-wider text-slate-300 uppercase">
            q3code
          </span>
          <button
            type="button"
            onClick={() => setShowOpenProject((prev) => !prev)}
            className="inline-flex items-center gap-1 rounded border border-[#222938] bg-[#0c0e12] px-2 py-1 text-[11px] text-slate-300 hover:border-[#2e374a] hover:text-white"
          >
            <FolderPlus className="h-3.5 w-3.5 text-emerald-400" />
            <span>+ Open Project</span>
          </button>
        </div>

        <label className="sr-only" htmlFor="q3-project-select">
          Active project
        </label>
        <div className="relative flex items-center">
          <FolderGit2 className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-slate-400" />
          <select
            id="q3-project-select"
            value={activeProjectId ?? ""}
            onChange={(e) => onSelectProject(e.target.value)}
            className="w-full appearance-none rounded border border-[#222938] bg-[#0c0e12] py-1.5 pr-7 pl-8 text-xs text-slate-200 focus:border-emerald-500/60 focus:outline-none"
          >
            {projects.length === 0 ? (
              <option value="">No local projects</option>
            ) : (
              projects.map((project) => (
                <option key={project.id} value={project.id}>
                  {project.name}
                </option>
              ))
            )}
          </select>
          <ChevronDown className="pointer-events-none absolute right-2 h-3.5 w-3.5 text-slate-400" />
        </div>

        {activeProject && (
          <p
            title={activeProject.rootPath}
            className="mt-1.5 truncate font-mono text-[11px] text-slate-500"
          >
            {activeProject.rootPath}
          </p>
        )}

        {showOpenProject && (
          <form
            onSubmit={handleSubmitProject}
            className="mt-2.5 space-y-2 rounded border border-[#222938] bg-[#0c0e12] p-2.5"
          >
            <input
              type="text"
              value={newProjectPath}
              onChange={(e) => setNewProjectPath(e.target.value)}
              placeholder="/path/to/local/repo"
              aria-label="Local project path"
              className="w-full rounded border border-[#222938] bg-[#131720] px-2 py-1 font-mono text-xs text-slate-200 placeholder:text-slate-500 focus:border-emerald-500/60 focus:outline-none"
            />
            <input
              type="text"
              value={newProjectName}
              onChange={(e) => setNewProjectName(e.target.value)}
              placeholder="Display name (optional)"
              aria-label="Project name"
              className="w-full rounded border border-[#222938] bg-[#131720] px-2 py-1 text-xs text-slate-200 placeholder:text-slate-500 focus:border-emerald-500/60 focus:outline-none"
            />
            <div className="flex justify-end gap-1.5">
              <button
                type="button"
                onClick={() => setShowOpenProject(false)}
                className="rounded border border-[#222938] px-2 py-1 text-[11px] text-slate-400 hover:text-slate-200"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={isSubmittingProject || !newProjectPath.trim()}
                className="rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                Open
              </button>
            </div>
          </form>
        )}
      </div>

      <div className="border-b border-[#222938] p-2.5 space-y-2">
        <div className="relative flex items-center">
          <Search className="pointer-events-none absolute left-2.5 h-3.5 w-3.5 text-slate-500" />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Filter threads..."
            aria-label="Filter threads"
            className="w-full rounded border border-[#222938] bg-[#0c0e12] py-1 pr-2 pl-8 text-xs text-slate-200 placeholder:text-slate-500 focus:border-emerald-500/60 focus:outline-none"
          />
        </div>

        <div className="flex gap-1.5">
          <button
            type="button"
            onClick={() => void onCreateThread({ useWorktree: false })}
            disabled={!activeProjectId}
            className="flex flex-1 items-center justify-center gap-1 rounded border border-[#222938] bg-[#181d28] px-2 py-1.5 text-xs font-medium text-slate-200 hover:border-emerald-500/50 hover:text-white disabled:opacity-50"
          >
            <Plus className="h-3.5 w-3.5 text-emerald-400" />
            <span>New Thread</span>
          </button>
          <button
            type="button"
            title="New isolated worktree thread"
            onClick={() => void onCreateThread({ useWorktree: true })}
            disabled={!activeProjectId}
            className="inline-flex items-center justify-center rounded border border-[#222938] bg-[#0c0e12] px-2 py-1.5 text-xs text-slate-300 hover:border-emerald-500/50 hover:text-emerald-300 disabled:opacity-50"
          >
            <GitBranch className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto px-2 py-2">
        {groupedThreads.length === 0 ? (
          <p className="px-2 py-6 text-center text-xs text-slate-500">No matching threads</p>
        ) : (
          groupedThreads.map(([branch, branchThreads]) => {
            const isCollapsed = Boolean(collapsedGroups[branch]);
            const wt = worktreeByBranch.get(branch);
            return (
              <div key={branch} className="mb-2">
                <button
                  type="button"
                  onClick={() => toggleGroup(branch)}
                  className="flex w-full items-center gap-1.5 rounded px-1.5 py-1 text-left text-[11px] font-medium text-slate-400 hover:bg-[#181d28] hover:text-slate-200"
                >
                  {isCollapsed ? (
                    <ChevronRight className="h-3.5 w-3.5 shrink-0" />
                  ) : (
                    <ChevronDown className="h-3.5 w-3.5 shrink-0" />
                  )}
                  <GitBranch className="h-3 w-3 shrink-0 text-slate-500" />
                  <span className="truncate font-mono">{branch}</span>
                  {wt?.isDirty && (
                    <span
                      title="Dirty worktree"
                      className="ml-auto h-1.5 w-1.5 rounded-full bg-amber-400"
                    />
                  )}
                  <span className="ml-auto text-[10px] text-slate-500">{branchThreads.length}</span>
                </button>

                {!isCollapsed && (
                  <ul className="mt-1 space-y-0.5 pl-2">
                    {branchThreads.map((thread) => {
                      const isActive = thread.id === activeThreadId;
                      return (
                        <li key={thread.id}>
                          <button
                            type="button"
                            onClick={() => onSelectThread(thread.id)}
                            aria-current={isActive ? "true" : undefined}
                            className={`flex w-full items-center justify-between gap-2 rounded border px-2 py-1.5 text-left text-xs transition-colors ${
                              isActive
                                ? "border-emerald-500/40 bg-[#181d28] text-white"
                                : "border-transparent text-slate-300 hover:bg-[#181d28]/60 hover:text-white"
                            }`}
                          >
                            <span className="truncate">{thread.title}</span>
                            <StatusIndicator status={thread.status} />
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </div>
            );
          })
        )}
      </div>

      <div className="space-y-1.5 border-t border-[#222938] bg-[#0c0e12]/80 px-3 py-2">
        {onOpenToolkit && (
          <button
            type="button"
            onClick={onOpenToolkit}
            className="flex w-full items-center gap-1.5 rounded border border-[#222938] bg-[#131720] px-2 py-1.5 text-[11px] font-medium text-slate-300 hover:border-emerald-500/50 hover:text-white"
          >
            <Package className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
            <span className="truncate">VexJoy Toolkit</span>
          </button>
        )}
        <div className="flex items-center gap-1.5 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-1.5 text-[11px] font-medium text-emerald-300">
          <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
          <span className="truncate">Local-only · 0 remote · 0 telemetry</span>
        </div>
      </div>
    </aside>
  );
}
