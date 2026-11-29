import type {
  DiffHunk,
  DiffLine,
  DiffScope,
  FileDiffPatch,
  FileDiffStatus,
  FileDiffSummary,
  GitStatusSummary,
  InlineReviewComment,
} from "@q3code/contracts";
import { Columns2, GitCommit, MessageSquarePlus, Minus, Plus, Rows3, Undo2, X } from "lucide-react";
import { useMemo, useState } from "react";

export interface WorkingTreeAction {
  action: "stage" | "unstage" | "discard";
  filePath: string;
  hunkHeader?: string;
}

export interface DiffPanelProps {
  scope: DiffScope;
  onChangeScope: (scope: DiffScope) => void;
  files: FileDiffSummary[];
  selectedFilePath: string | null;
  onSelectFile: (filePath: string) => void;
  patch: FileDiffPatch | null;
  gitStatus: GitStatusSummary | null;
  comments: InlineReviewComment[];
  onAddReviewComment: (input: {
    filePath: string;
    line: number;
    side: "old" | "new";
    body: string;
  }) => Promise<void> | void;
  onWorkingTreeAction?: (action: WorkingTreeAction) => Promise<void> | void;
  onCommit?: (message: string) => Promise<void> | void;
}

const SCOPE_OPTIONS: Array<{ value: DiffScope; label: string }> = [
  { value: "turn", label: "Turn / Checkpoint" },
  { value: "working-tree", label: "Working Tree" },
  { value: "branch", label: "Branch" },
];

function statusBadge(status: FileDiffStatus): {
  code: string;
  className: string;
} {
  switch (status) {
    case "added":
      return {
        code: "A",
        className: "border-emerald-500/40 bg-emerald-500/15 text-emerald-300",
      };
    case "deleted":
      return {
        code: "D",
        className: "border-red-500/40 bg-red-500/15 text-red-300",
      };
    case "renamed":
      return {
        code: "R",
        className: "border-sky-500/40 bg-sky-500/15 text-sky-300",
      };
    case "copied":
      return {
        code: "C",
        className: "border-sky-500/40 bg-sky-500/15 text-sky-300",
      };
    case "untracked":
      return {
        code: "?",
        className: "border-amber-500/40 bg-amber-500/15 text-amber-300",
      };
    default:
      return {
        code: "M",
        className: "border-amber-500/40 bg-amber-500/15 text-amber-300",
      };
  }
}

interface ActiveCommentTarget {
  filePath: string;
  line: number;
  side: "old" | "new";
}

interface SplitRow {
  left: DiffLine | null;
  right: DiffLine | null;
}

function buildSplitRows(lines: DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line) {
      i += 1;
      continue;
    }
    if (line.type === "context") {
      rows.push({ left: line, right: line });
      i += 1;
      continue;
    }
    if (line.type === "delete") {
      const next = lines[i + 1];
      if (next && next.type === "add") {
        rows.push({ left: line, right: next });
        i += 2;
      } else {
        rows.push({ left: line, right: null });
        i += 1;
      }
      continue;
    }
    rows.push({ left: null, right: line });
    i += 1;
  }
  return rows;
}

export function DiffPanel({
  scope,
  onChangeScope,
  files,
  selectedFilePath,
  onSelectFile,
  patch,
  gitStatus,
  comments,
  onAddReviewComment,
  onWorkingTreeAction,
  onCommit,
}: DiffPanelProps) {
  const [viewMode, setViewMode] = useState<"unified" | "split">("unified");
  const [commentTarget, setCommentTarget] = useState<ActiveCommentTarget | null>(null);
  const [commentBody, setCommentBody] = useState("");
  const [commitMessage, setCommitMessage] = useState("");
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const commentsByFileLine = useMemo(() => {
    const map = new Map<string, InlineReviewComment[]>();
    for (const comment of comments) {
      const key = `${comment.filePath}:${comment.side}:${comment.line}`;
      const existing = map.get(key);
      if (existing) existing.push(comment);
      else map.set(key, [comment]);
    }
    return map;
  }, [comments]);

  const openCommentEditor = (filePath: string, line: DiffLine) => {
    const side: "old" | "new" = line.type === "delete" ? "old" : "new";
    const lineNumber = side === "old" ? (line.oldLineNumber ?? 1) : (line.newLineNumber ?? 1);
    setCommentTarget({ filePath, line: lineNumber, side });
    setCommentBody("");
  };

  const submitComment = async () => {
    if (!commentTarget || !commentBody.trim()) {
      return;
    }
    await onAddReviewComment({
      filePath: commentTarget.filePath,
      line: commentTarget.line,
      side: commentTarget.side,
      body: commentBody.trim(),
    });
    setCommentTarget(null);
    setCommentBody("");
  };

  const triggerWorkingTreeAction = async (action: WorkingTreeAction) => {
    if (onWorkingTreeAction) {
      await onWorkingTreeAction(action);
    }
    const target = action.hunkHeader
      ? `${action.filePath} (${action.hunkHeader})`
      : action.filePath;
    setActionNotice(`${action.action} requested for ${target}`);
  };

  const handleCommit = async (event: React.FormEvent) => {
    event.preventDefault();
    const msg = commitMessage.trim();
    if (!msg) return;
    if (onCommit) {
      await onCommit(msg);
    }
    setCommitMessage("");
    setActionNotice(`Commit queued: "${msg}"`);
  };

  const renderHunkUnified = (hunk: DiffHunk, filePath: string) => (
    <div key={hunk.header} className="border-b border-[#222938]">
      <div className="flex items-center justify-between gap-2 bg-[#131720] px-3 py-1 font-mono text-[11px] text-slate-400">
        <span className="truncate">{hunk.header}</span>
        {scope === "working-tree" && (
          <div className="flex shrink-0 items-center gap-1">
            <button
              type="button"
              onClick={() =>
                void triggerWorkingTreeAction({
                  action: "stage",
                  filePath,
                  hunkHeader: hunk.header,
                })
              }
              className="rounded border border-[#222938] bg-[#0c0e12] px-1.5 py-0.5 text-[10px] text-emerald-300 hover:border-emerald-500/50"
            >
              Stage hunk
            </button>
            <button
              type="button"
              onClick={() =>
                void triggerWorkingTreeAction({
                  action: "unstage",
                  filePath,
                  hunkHeader: hunk.header,
                })
              }
              className="rounded border border-[#222938] bg-[#0c0e12] px-1.5 py-0.5 text-[10px] text-slate-300 hover:border-slate-500"
            >
              Unstage hunk
            </button>
            <button
              type="button"
              onClick={() =>
                void triggerWorkingTreeAction({
                  action: "discard",
                  filePath,
                  hunkHeader: hunk.header,
                })
              }
              className="rounded border border-red-500/30 bg-[#0c0e12] px-1.5 py-0.5 text-[10px] text-red-300 hover:border-red-500/60"
            >
              Discard hunk
            </button>
          </div>
        )}
      </div>

      <div className="font-mono text-xs">
        {hunk.lines.map((line, index) => {
          const side: "old" | "new" = line.type === "delete" ? "old" : "new";
          const lineNumber = side === "old" ? (line.oldLineNumber ?? 1) : (line.newLineNumber ?? 1);
          const isCommenting =
            commentTarget?.filePath === filePath &&
            commentTarget.line === lineNumber &&
            commentTarget.side === side;
          const lineComments = commentsByFileLine.get(`${filePath}:${side}:${lineNumber}`) ?? [];

          const rowClass =
            line.type === "add"
              ? "q3-diff-add text-emerald-100"
              : line.type === "delete"
                ? "q3-diff-del text-red-100"
                : "text-slate-300";

          return (
            <div key={`${hunk.header}-${index}`}>
              <div className={`group flex items-stretch ${rowClass}`}>
                <button
                  type="button"
                  title={`Comment on line ${lineNumber}`}
                  aria-label={`Comment on ${filePath} line ${lineNumber}`}
                  onClick={() => openCommentEditor(filePath, line)}
                  className="flex w-6 shrink-0 items-center justify-center text-slate-600 opacity-70 hover:text-emerald-400 hover:opacity-100"
                >
                  <MessageSquarePlus className="h-3 w-3" />
                </button>
                <span className="w-9 shrink-0 select-none pr-2 text-right text-[11px] text-slate-500">
                  {line.oldLineNumber ?? ""}
                </span>
                <span className="w-9 shrink-0 select-none pr-2 text-right text-[11px] text-slate-500">
                  {line.newLineNumber ?? ""}
                </span>
                <span className="w-4 shrink-0 select-none text-center">
                  {line.type === "add" ? "+" : line.type === "delete" ? "-" : " "}
                </span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-all pr-3">
                  {line.content}
                </span>
              </div>

              {lineComments.map((comment) => (
                <div
                  key={comment.id}
                  className="border-y border-emerald-500/30 bg-[#131720] px-4 py-1.5 font-sans text-xs text-slate-200"
                >
                  <span className="mr-2 font-mono text-[10px] text-emerald-400">
                    L{comment.line}
                  </span>
                  <span>{comment.body}</span>
                </div>
              ))}

              {isCommenting && (
                <div className="border-y border-emerald-500/40 bg-[#131720] p-2.5 font-sans">
                  <div className="mb-1 flex items-center justify-between text-[11px] text-emerald-300">
                    <span>
                      Inline review comment · {filePath}:{lineNumber}
                    </span>
                    <button
                      type="button"
                      aria-label="Close inline comment editor"
                      onClick={() => setCommentTarget(null)}
                      className="text-slate-400 hover:text-white"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                  <textarea
                    rows={2}
                    value={commentBody}
                    onChange={(e) => setCommentBody(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                        e.preventDefault();
                        void submitComment();
                      } else if (e.key === "Escape") {
                        setCommentTarget(null);
                      }
                    }}
                    placeholder="Write review feedback... (Cmd/Ctrl+Enter to add to composer draft)"
                    aria-label="Inline review comment"
                    className="w-full rounded border border-[#222938] bg-[#0c0e12] p-2 text-xs text-slate-100 placeholder:text-slate-500 focus:border-emerald-500/60 focus:outline-none"
                  />
                  <div className="mt-1.5 flex items-center justify-between">
                    <span className="text-[10px] text-slate-500">
                      Cmd/Ctrl+Enter adds to composer draft
                    </span>
                    <button
                      type="button"
                      disabled={!commentBody.trim()}
                      onClick={() => void submitComment()}
                      className="rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500 disabled:opacity-40"
                    >
                      Add to draft
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );

  const renderHunkSplit = (hunk: DiffHunk, filePath: string) => {
    const rows = buildSplitRows(hunk.lines);
    return (
      <div key={hunk.header} className="border-b border-[#222938]">
        <div className="bg-[#131720] px-3 py-1 font-mono text-[11px] text-slate-400">
          {hunk.header}
        </div>
        <div className="divide-y divide-[#222938]/40 font-mono text-xs">
          {rows.map((row, idx) => (
            <div key={`${hunk.header}-split-${idx}`} className="grid grid-cols-2">
              <div
                className={`flex border-r border-[#222938] px-2 py-0.5 ${
                  row.left?.type === "delete" ? "q3-diff-del text-red-100" : "text-slate-300"
                }`}
              >
                <span className="w-8 shrink-0 select-none pr-2 text-right text-[11px] text-slate-500">
                  {row.left?.oldLineNumber ?? ""}
                </span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">
                  {row.left?.content ?? ""}
                </span>
              </div>
              <div
                className={`flex px-2 py-0.5 ${
                  row.right?.type === "add" ? "q3-diff-add text-emerald-100" : "text-slate-300"
                }`}
              >
                {row.right && (
                  <button
                    type="button"
                    aria-label={`Comment on ${filePath} line ${row.right.newLineNumber ?? 1}`}
                    onClick={() => row.right && openCommentEditor(filePath, row.right)}
                    className="mr-1 text-slate-600 hover:text-emerald-400"
                  >
                    <MessageSquarePlus className="h-3 w-3" />
                  </button>
                )}
                <span className="w-8 shrink-0 select-none pr-2 text-right text-[11px] text-slate-500">
                  {row.right?.newLineNumber ?? ""}
                </span>
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">
                  {row.right?.content ?? ""}
                </span>
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  };

  return (
    <section
      aria-label="Diff panel"
      className="flex h-full min-w-[340px] flex-col border-l border-[#222938] bg-[#0c0e12]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#222938] bg-[#131720] px-3 py-2">
        <div role="tablist" aria-label="Diff scope" className="flex items-center gap-1">
          {SCOPE_OPTIONS.map((opt) => {
            const active = scope === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onChangeScope(opt.value)}
                className={`rounded px-2 py-1 text-[11px] font-medium transition-colors ${
                  active
                    ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                    : "border border-transparent text-slate-400 hover:bg-[#181d28] hover:text-slate-200"
                }`}
              >
                {opt.label}
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            title="Unified diff"
            aria-pressed={viewMode === "unified"}
            onClick={() => setViewMode("unified")}
            className={`rounded border p-1 ${
              viewMode === "unified"
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                : "border-[#222938] text-slate-400 hover:text-slate-200"
            }`}
          >
            <Rows3 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            title="Split diff"
            aria-pressed={viewMode === "split"}
            onClick={() => setViewMode("split")}
            className={`rounded border p-1 ${
              viewMode === "split"
                ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                : "border-[#222938] text-slate-400 hover:text-slate-200"
            }`}
          >
            <Columns2 className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {gitStatus && (
        <div className="flex items-center justify-between border-b border-[#222938] bg-[#131720]/50 px-3 py-1 font-mono text-[11px] text-slate-400">
          <span>
            {gitStatus.branch} · {gitStatus.headSha.slice(0, 7)}
          </span>
          <span>
            {gitStatus.staged} staged · {gitStatus.unstaged} unstaged · {gitStatus.untracked}{" "}
            untracked
          </span>
        </div>
      )}

      {actionNotice && (
        <div className="flex items-center justify-between border-b border-[#222938] bg-emerald-500/10 px-3 py-1 text-[11px] text-emerald-300">
          <span className="truncate">{actionNotice}</span>
          <button
            type="button"
            onClick={() => setActionNotice(null)}
            className="text-emerald-400 hover:text-white"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      <div className="max-h-44 overflow-y-auto border-b border-[#222938] bg-[#131720]/60">
        {files.length === 0 ? (
          <div className="px-3 py-4 text-center text-xs text-slate-500">
            No changes in {scope} scope
          </div>
        ) : (
          <ul className="divide-y divide-[#222938]/60">
            {files.map((file) => {
              const badge = statusBadge(file.status);
              const isSelected = file.path === selectedFilePath;
              return (
                <li
                  key={file.path}
                  className={`flex items-center gap-2 px-2.5 py-1.5 text-xs ${
                    isSelected ? "bg-[#181d28] text-white" : "text-slate-300 hover:bg-[#181d28]/50"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => onSelectFile(file.path)}
                    className="flex min-w-0 flex-1 items-center gap-2 text-left"
                  >
                    <span
                      className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border font-mono text-[10px] font-semibold ${badge.className}`}
                    >
                      {badge.code}
                    </span>
                    <span className="truncate font-mono">{file.path}</span>
                    <span className="ml-auto shrink-0 font-mono text-[11px]">
                      <span className="text-emerald-400">+{file.additions}</span>{" "}
                      <span className="text-red-400">-{file.deletions}</span>
                    </span>
                  </button>

                  {scope === "working-tree" && (
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        title={`Stage ${file.path}`}
                        aria-label={`Stage ${file.path}`}
                        onClick={() =>
                          void triggerWorkingTreeAction({
                            action: "stage",
                            filePath: file.path,
                          })
                        }
                        className="rounded border border-[#222938] p-0.5 text-emerald-400 hover:border-emerald-500/50"
                      >
                        <Plus className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        title={`Unstage ${file.path}`}
                        aria-label={`Unstage ${file.path}`}
                        onClick={() =>
                          void triggerWorkingTreeAction({
                            action: "unstage",
                            filePath: file.path,
                          })
                        }
                        className="rounded border border-[#222938] p-0.5 text-slate-300 hover:border-slate-500"
                      >
                        <Minus className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        title={`Discard ${file.path}`}
                        aria-label={`Discard ${file.path}`}
                        onClick={() =>
                          void triggerWorkingTreeAction({
                            action: "discard",
                            filePath: file.path,
                          })
                        }
                        className="rounded border border-red-500/30 p-0.5 text-red-400 hover:border-red-500/60"
                      >
                        <Undo2 className="h-3 w-3" />
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto">
        {!patch ? (
          <div className="flex h-full items-center justify-center p-4 text-xs text-slate-500">
            Select a file to inspect its diff
          </div>
        ) : patch.binary ? (
          <div className="p-4 text-xs text-slate-400">Binary file changed ({patch.path})</div>
        ) : (
          <div>
            {patch.hunks.map((hunk) =>
              viewMode === "split"
                ? renderHunkSplit(hunk, patch.path)
                : renderHunkUnified(hunk, patch.path),
            )}
          </div>
        )}
      </div>

      {scope === "working-tree" && (
        <form
          onSubmit={handleCommit}
          className="flex items-center gap-2 border-t border-[#222938] bg-[#131720] p-2.5"
        >
          <input
            type="text"
            value={commitMessage}
            onChange={(e) => setCommitMessage(e.target.value)}
            placeholder="Commit message for staged changes..."
            aria-label="Commit message"
            className="min-w-0 flex-1 rounded border border-[#222938] bg-[#0c0e12] px-2.5 py-1.5 text-xs text-slate-200 placeholder:text-slate-500 focus:border-emerald-500/60 focus:outline-none"
          />
          <button
            type="submit"
            disabled={!commitMessage.trim()}
            className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-40"
          >
            <GitCommit className="h-3.5 w-3.5" />
            <span>Commit</span>
          </button>
        </form>
      )}
    </section>
  );
}
