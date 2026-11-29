import type { HealthSnapshot, Project, Thread } from "@q3code/contracts";
import {
  FolderGit2,
  GitBranch,
  HeartPulse,
  MessageSquare,
  Package,
  PanelRight,
  Search,
  ShieldCheck,
  Terminal,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { TransportMode } from "../api/client.js";

export interface CommandPaletteProps {
  isOpen: boolean;
  onClose: () => void;
  projects: Project[];
  threads: Thread[];
  health: HealthSnapshot | null;
  transportMode: TransportMode;
  onSelectProject: (projectId: string) => void;
  onSelectThread: (threadId: string) => void;
  onCreateWorktreeThread: () => void;
  onToggleDiff: () => void;
  onToggleTerminal: () => void;
  onRefreshHealth: () => void;
  onOpenToolkit?: () => void;
}

interface PaletteCommand {
  id: string;
  category: string;
  label: string;
  detail?: string;
  icon: typeof Search;
  run: () => void;
}

export function CommandPalette({
  isOpen,
  onClose,
  projects,
  threads,
  health,
  transportMode,
  onSelectProject,
  onSelectThread,
  onCreateWorktreeThread,
  onToggleDiff,
  onToggleTerminal,
  onRefreshHealth,
  onOpenToolkit,
}: CommandPaletteProps) {
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [showHealthView, setShowHealthView] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (isOpen) {
      setQuery("");
      setSelectedIndex(0);
      setShowHealthView(false);
      requestAnimationFrame(() => inputRef.current?.focus());
    }
  }, [isOpen]);

  const commands = useMemo<PaletteCommand[]>(() => {
    const list: PaletteCommand[] = [
      {
        id: "action-new-worktree-thread",
        category: "Workspace",
        label: "Create Worktree Thread",
        detail: "Isolate changes on a new git worktree",
        icon: GitBranch,
        run: () => {
          onCreateWorktreeThread();
          onClose();
        },
      },
      {
        id: "action-toggle-diff",
        category: "View",
        label: "Toggle Diff Panel",
        detail: "Cmd/Ctrl+D",
        icon: PanelRight,
        run: () => {
          onToggleDiff();
          onClose();
        },
      },
      {
        id: "action-toggle-terminal",
        category: "View",
        label: "Toggle Terminal Drawer",
        detail: "Cmd/Ctrl+J",
        icon: Terminal,
        run: () => {
          onToggleTerminal();
          onClose();
        },
      },
      {
        id: "action-health-security",
        category: "Security",
        label: "Inspect Local Health & Security Status",
        detail: "Local-only transport, providers, active runs",
        icon: HeartPulse,
        run: () => {
          onRefreshHealth();
          setShowHealthView(true);
        },
      },
      ...(onOpenToolkit
        ? [
            {
              id: "action-open-toolkit",
              category: "Toolkit",
              label: "Open VexJoy Agent Toolkit",
              detail: "Check status, preview commands, sync, or run doctor",
              icon: Package,
              run: () => {
                onOpenToolkit();
                onClose();
              },
            },
          ]
        : []),
    ];

    for (const project of projects) {
      list.push({
        id: `project-${project.id}`,
        category: "Project",
        label: `Switch project: ${project.name}`,
        detail: project.rootPath,
        icon: FolderGit2,
        run: () => {
          onSelectProject(project.id);
          onClose();
        },
      });
    }

    for (const thread of threads) {
      list.push({
        id: `thread-${thread.id}`,
        category: "Thread",
        label: `Switch thread: ${thread.title}`,
        detail: thread.branchName ?? thread.status,
        icon: MessageSquare,
        run: () => {
          onSelectThread(thread.id);
          onClose();
        },
      });
    }

    return list;
  }, [
    projects,
    threads,
    onSelectProject,
    onSelectThread,
    onCreateWorktreeThread,
    onToggleDiff,
    onToggleTerminal,
    onRefreshHealth,
    onOpenToolkit,
    onClose,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter(
      (cmd) =>
        cmd.label.toLowerCase().includes(q) ||
        cmd.category.toLowerCase().includes(q) ||
        (cmd.detail ?? "").toLowerCase().includes(q),
    );
  }, [commands, query]);

  if (!isOpen) {
    return null;
  }

  const handleKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (showHealthView) return;

    if (event.key === "ArrowDown" && filtered.length > 0) {
      event.preventDefault();
      setSelectedIndex((prev) => (prev + 1) % filtered.length);
    } else if (event.key === "ArrowUp" && filtered.length > 0) {
      event.preventDefault();
      setSelectedIndex((prev) => (prev - 1 + filtered.length) % filtered.length);
    } else if (event.key === "Enter" && filtered.length > 0) {
      event.preventDefault();
      const target = filtered[selectedIndex] ?? filtered[0];
      target?.run();
    }
  };

  return (
    <dialog
      open
      aria-label="Command palette"
      onKeyDown={handleKeyDown}
      className="fixed inset-0 z-50 m-0 flex h-full w-full max-w-none items-start justify-center border-0 bg-black/65 pt-20 px-4 text-inherit"
    >
      <div className="w-full max-w-xl overflow-hidden rounded-lg border border-[#2e374a] bg-[#131720] shadow-2xl">
        <div className="flex items-center gap-2 border-b border-[#222938] px-3 py-2.5">
          <Search className="h-4 w-4 text-emerald-400" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setSelectedIndex(0);
              setShowHealthView(false);
            }}
            placeholder="Type a command, project, or thread..."
            aria-label="Command palette search"
            className="flex-1 bg-transparent text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none"
          />
          <button
            type="button"
            aria-label="Close command palette"
            onClick={onClose}
            className="rounded p-1 text-slate-400 hover:bg-[#181d28] hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {showHealthView ? (
          <div className="space-y-3 p-4 text-xs">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 font-semibold text-emerald-300">
                <ShieldCheck className="h-4 w-4 text-emerald-400" />
                <span>Local Health & Security Status</span>
              </div>
              <button
                type="button"
                onClick={() => setShowHealthView(false)}
                className="rounded border border-[#222938] px-2 py-0.5 text-[11px] text-slate-300 hover:text-white"
              >
                Back
              </button>
            </div>

            <div className="grid grid-cols-2 gap-2 font-mono">
              <div className="rounded border border-[#222938] bg-[#0c0e12] p-2.5">
                <div className="text-[10px] text-slate-500 uppercase">Transport</div>
                <div className="mt-0.5 text-emerald-300">{transportMode}</div>
              </div>
              <div className="rounded border border-[#222938] bg-[#0c0e12] p-2.5">
                <div className="text-[10px] text-slate-500 uppercase">Status</div>
                <div className="mt-0.5 text-slate-200">{health?.status ?? "unknown"}</div>
              </div>
              <div className="rounded border border-[#222938] bg-[#0c0e12] p-2.5">
                <div className="text-[10px] text-slate-500 uppercase">Active Runs</div>
                <div className="mt-0.5 text-slate-200">{health?.activeRuns ?? 0}</div>
              </div>
              <div className="rounded border border-[#222938] bg-[#0c0e12] p-2.5">
                <div className="text-[10px] text-slate-500 uppercase">Telemetry</div>
                <div className="mt-0.5 text-emerald-300">0 remote · 0 telemetry</div>
              </div>
            </div>

            {health && health.providers.length > 0 && (
              <div className="space-y-1">
                <div className="text-[10px] font-medium text-slate-500 uppercase">
                  Local Providers
                </div>
                {health.providers.map((provider) => (
                  <div
                    key={provider.id}
                    className="flex items-center justify-between rounded border border-[#222938] bg-[#0c0e12] px-2.5 py-1.5 font-mono"
                  >
                    <span className="text-slate-200">{provider.id}</span>
                    <span className={provider.available ? "text-emerald-400" : "text-amber-400"}>
                      {provider.available
                        ? `available ${provider.version ?? ""}`.trim()
                        : (provider.reason ?? "unavailable")}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        ) : (
          <div className="max-h-80 overflow-y-auto p-1.5">
            {filtered.length === 0 ? (
              <p className="py-6 text-center text-xs text-slate-500">No matching commands</p>
            ) : (
              filtered.map((cmd, index) => {
                const Icon = cmd.icon;
                const isSelected = index === selectedIndex;
                return (
                  <button
                    key={cmd.id}
                    type="button"
                    onClick={cmd.run}
                    onMouseEnter={() => setSelectedIndex(index)}
                    className={`flex w-full items-center gap-2.5 rounded px-2.5 py-2 text-left text-xs ${
                      isSelected
                        ? "bg-emerald-500/15 text-white"
                        : "text-slate-300 hover:bg-[#181d28]"
                    }`}
                  >
                    <Icon className="h-4 w-4 shrink-0 text-emerald-400" />
                    <div className="min-w-0 flex-1">
                      <div className="truncate font-medium">{cmd.label}</div>
                      {cmd.detail && (
                        <div className="truncate font-mono text-[11px] text-slate-500">
                          {cmd.detail}
                        </div>
                      )}
                    </div>
                    <span className="shrink-0 rounded border border-[#222938] bg-[#0c0e12] px-1.5 py-0.5 text-[10px] text-slate-400">
                      {cmd.category}
                    </span>
                  </button>
                );
              })
            )}
          </div>
        )}
      </div>
    </dialog>
  );
}
