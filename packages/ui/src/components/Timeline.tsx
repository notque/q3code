import type { Checkpoint, TurnItem } from "@q3code/contracts";
import {
  AlertTriangle,
  ArrowDown,
  Bot,
  Brain,
  ChevronDown,
  ChevronRight,
  FileCode2,
  Flag,
  GitCommitHorizontal,
  ListChecks,
  RotateCcw,
  Terminal,
  User,
  Wrench,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

export interface TimelineProps {
  items: TurnItem[];
  checkpoints: Checkpoint[];
  isRunning: boolean;
  onRestoreCheckpoint: (checkpointId: string) => Promise<void> | void;
}

type CardVariant =
  | "command_execution"
  | "file_change"
  | "tool_call"
  | "reasoning"
  | "proposed_plan"
  | "subagent";

function classifyCollapsibleCard(item: TurnItem): CardVariant | null {
  if (item.kind === "reasoning") return "reasoning";
  if (item.kind === "plan") return "proposed_plan";
  if (item.kind === "diff_summary") return "file_change";

  if (item.kind === "tool_call" || item.kind === "tool_result") {
    const name = (item.toolName ?? "").toLowerCase();
    const metaKind = typeof item.metadata?.cardKind === "string" ? item.metadata.cardKind : "";
    if (metaKind === "subagent" || name.includes("subagent") || name.includes("agent")) {
      return "subagent";
    }
    if (
      metaKind === "command_execution" ||
      name === "bash" ||
      name === "shell" ||
      name === "command_execution" ||
      name === "run_command"
    ) {
      return "command_execution";
    }
    if (
      metaKind === "file_change" ||
      (item.diffPaths && item.diffPaths.length > 0) ||
      name.includes("write") ||
      name.includes("edit")
    ) {
      return "file_change";
    }
    return "tool_call";
  }

  return null;
}

function formatJsonPreview(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

function CollapsibleTurnCard({
  item,
  variant,
}: {
  item: TurnItem;
  variant: CardVariant;
}) {
  const [expanded, setExpanded] = useState(variant === "proposed_plan");

  const meta = useMemo(() => {
    switch (variant) {
      case "command_execution":
        return {
          label: item.toolName ? `Command · ${item.toolName}` : "Command Execution",
          icon: Terminal,
          accent: item.isError ? "text-red-400" : "text-emerald-400",
        };
      case "file_change":
        return {
          label:
            item.diffPaths && item.diffPaths.length > 0
              ? `File Change · ${item.diffPaths.join(", ")}`
              : "File Change",
          icon: FileCode2,
          accent: "text-sky-400",
        };
      case "reasoning":
        return {
          label: "Reasoning",
          icon: Brain,
          accent: "text-slate-400",
        };
      case "proposed_plan":
        return {
          label: "Proposed Plan",
          icon: ListChecks,
          accent: "text-emerald-400",
        };
      case "subagent":
        return {
          label: item.toolName ? `Subagent · ${item.toolName}` : "Subagent",
          icon: Bot,
          accent: "text-amber-400",
        };
      default:
        return {
          label: item.toolName ? `Tool · ${item.toolName}` : "Tool Call",
          icon: Wrench,
          accent: item.isError ? "text-red-400" : "text-slate-300",
        };
    }
  }, [variant, item.toolName, item.diffPaths, item.isError]);

  const Icon = meta.icon;
  const inputText = formatJsonPreview(item.toolInput);
  const outputText = formatJsonPreview(item.toolOutput);

  return (
    <div
      data-card-variant={variant}
      className="rounded-md border border-[#222938] bg-[#131720] text-xs"
    >
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 px-3 py-2 text-left hover:bg-[#181d28]"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
        )}
        <Icon className={`h-3.5 w-3.5 shrink-0 ${meta.accent}`} />
        <span className="truncate font-mono font-medium text-slate-200">{meta.label}</span>
        {item.isError && (
          <span className="ml-auto rounded border border-red-500/40 bg-red-500/15 px-1.5 py-0.5 text-[10px] text-red-300">
            Error
          </span>
        )}
      </button>

      {expanded && (
        <div className="space-y-2 border-t border-[#222938] bg-[#0c0e12] px-3 py-2.5">
          {item.text && (
            <pre className="whitespace-pre-wrap break-words font-mono text-xs text-slate-300">
              {item.text}
            </pre>
          )}
          {item.diffPaths && item.diffPaths.length > 0 && (
            <div className="flex flex-wrap gap-1">
              {item.diffPaths.map((filePath) => (
                <span
                  key={filePath}
                  className="rounded border border-[#222938] bg-[#131720] px-1.5 py-0.5 font-mono text-[11px] text-sky-300"
                >
                  {filePath}
                </span>
              ))}
            </div>
          )}
          {inputText && (
            <div>
              <div className="mb-1 text-[10px] font-medium text-slate-500 uppercase">Input</div>
              <pre className="max-h-48 overflow-auto rounded border border-[#222938] bg-[#131720] p-2 font-mono text-[11px] text-slate-300">
                {inputText}
              </pre>
            </div>
          )}
          {outputText && (
            <div>
              <div className="mb-1 text-[10px] font-medium text-slate-500 uppercase">Output</div>
              <pre className="max-h-56 overflow-auto rounded border border-[#222938] bg-[#131720] p-2 font-mono text-[11px] text-slate-300">
                {outputText}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function CheckpointMarker({
  checkpoint,
  onRestore,
}: {
  checkpoint: Checkpoint;
  onRestore: (checkpointId: string) => Promise<void> | void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [restoring, setRestoring] = useState(false);

  const handleConfirm = async () => {
    setRestoring(true);
    try {
      await onRestore(checkpoint.id);
      setConfirming(false);
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div className="my-2 flex flex-wrap items-center justify-between gap-2 rounded-md border border-[#222938] bg-[#131720]/80 px-3 py-1.5 text-xs">
      <div className="flex items-center gap-2 text-slate-300">
        <Flag className="h-3.5 w-3.5 text-emerald-400" />
        <span className="font-medium">{checkpoint.label}</span>
        <span className="inline-flex items-center gap-1 font-mono text-[11px] text-slate-500">
          <GitCommitHorizontal className="h-3 w-3" />
          {checkpoint.commitSha.slice(0, 7)}
        </span>
        {checkpoint.status === "restored" && (
          <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-300">
            Restored
          </span>
        )}
      </div>

      {confirming ? (
        <div className="flex items-center gap-1.5">
          <span className="text-[11px] text-amber-300">Revert working tree?</span>
          <button
            type="button"
            disabled={restoring}
            onClick={() => void handleConfirm()}
            className="rounded bg-amber-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-amber-500 disabled:opacity-50"
          >
            Confirm Revert
          </button>
          <button
            type="button"
            onClick={() => setConfirming(false)}
            className="rounded border border-[#222938] px-2 py-0.5 text-[11px] text-slate-400 hover:text-slate-200"
          >
            Cancel
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setConfirming(true)}
          className="inline-flex items-center gap-1 rounded border border-[#222938] bg-[#0c0e12] px-2 py-0.5 text-[11px] text-slate-300 hover:border-amber-500/50 hover:text-amber-300"
        >
          <RotateCcw className="h-3 w-3" />
          <span>Revert to checkpoint</span>
        </button>
      )}
    </div>
  );
}

export function Timeline({ items, checkpoints, isRunning, onRestoreCheckpoint }: TimelineProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [autoFollow, setAutoFollow] = useState(true);

  const scrollToBottom = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    setAutoFollow(true);
  }, []);

  const handleScroll = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setAutoFollow(distanceFromBottom <= 40);
  }, []);

  const itemCount = items.length;
  const lastItemTextLen = items[items.length - 1]?.text?.length ?? 0;

  useEffect(() => {
    if (!autoFollow) return;
    const el = containerRef.current;
    if (el && itemCount >= 0 && lastItemTextLen >= 0) {
      el.scrollTop = el.scrollHeight;
    }
  }, [autoFollow, itemCount, lastItemTextLen]);

  const sortedItems = useMemo(() => [...items].sort((a, b) => a.sequence - b.sequence), [items]);

  const checkpointsByRun = useMemo(() => {
    const map = new Map<string, Checkpoint[]>();
    const standalone: Checkpoint[] = [];
    for (const cp of checkpoints) {
      if (cp.runId) {
        const list = map.get(cp.runId);
        if (list) list.push(cp);
        else map.set(cp.runId, [cp]);
      } else {
        standalone.push(cp);
      }
    }
    return { byRun: map, standalone };
  }, [checkpoints]);

  const renderedRuns = new Set<string>();

  return (
    <div className="relative flex min-h-0 flex-1 flex-col bg-[#0c0e12]">
      <div
        ref={containerRef}
        onScroll={handleScroll}
        aria-label="Conversation timeline"
        className="flex-1 space-y-3 overflow-y-auto px-5 py-4"
      >
        {sortedItems.length === 0 && checkpoints.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center text-center text-slate-500">
            <p className="text-sm font-medium text-slate-300">Ready for local execution</p>
            <p className="mt-1 max-w-md text-xs text-slate-500">
              Start a turn below with{" "}
              <kbd className="rounded border border-[#222938] px-1">Enter</kbd> or open the command
              palette with <kbd className="rounded border border-[#222938] px-1">Ctrl/Cmd+K</kbd>.
            </p>
          </div>
        ) : (
          <>
            {sortedItems.map((item, idx) => {
              const nextItem = sortedItems[idx + 1];
              const isLastInRun = !nextItem || nextItem.runId !== item.runId;
              const runCheckpoints =
                isLastInRun && !renderedRuns.has(item.runId)
                  ? (checkpointsByRun.byRun.get(item.runId) ?? [])
                  : [];
              if (isLastInRun) {
                renderedRuns.add(item.runId);
              }

              const cardVariant = classifyCollapsibleCard(item);

              return (
                <div key={item.id} className="space-y-2">
                  {cardVariant ? (
                    <CollapsibleTurnCard item={item} variant={cardVariant} />
                  ) : item.kind === "user_message" ? (
                    <div className="flex items-start gap-2.5 rounded-md border border-[#222938] bg-[#181d28] px-3.5 py-2.5">
                      <User className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
                      <div className="min-w-0 flex-1 whitespace-pre-wrap break-words text-sm text-slate-100">
                        {item.text}
                      </div>
                    </div>
                  ) : item.kind === "assistant_message" ? (
                    <div className="flex items-start gap-2.5 px-1 py-1">
                      <Bot className="mt-0.5 h-4 w-4 shrink-0 text-slate-400" />
                      <div className="min-w-0 flex-1 whitespace-pre-wrap break-words text-sm text-slate-200">
                        {item.text}
                      </div>
                    </div>
                  ) : item.kind === "error" ? (
                    <div className="flex items-start gap-2 rounded-md border border-red-500/40 bg-red-500/10 px-3 py-2 text-xs text-red-200">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
                      <div className="whitespace-pre-wrap break-words">{item.text}</div>
                    </div>
                  ) : (
                    <div className="rounded border border-[#222938] bg-[#131720]/70 px-3 py-1.5 text-xs text-slate-400">
                      {item.text}
                    </div>
                  )}

                  {runCheckpoints.map((cp) => (
                    <CheckpointMarker key={cp.id} checkpoint={cp} onRestore={onRestoreCheckpoint} />
                  ))}
                </div>
              );
            })}

            {checkpointsByRun.standalone.map((cp) => (
              <CheckpointMarker key={cp.id} checkpoint={cp} onRestore={onRestoreCheckpoint} />
            ))}

            {isRunning && (
              <div className="flex items-center gap-2 px-1 py-1 text-xs text-emerald-400">
                <span className="h-2 w-2 rounded-full bg-emerald-400 animate-pulse" />
                <span>Streaming response...</span>
              </div>
            )}
          </>
        )}
      </div>

      {!autoFollow && (
        <button
          type="button"
          onClick={scrollToBottom}
          className="absolute right-5 bottom-4 inline-flex items-center gap-1.5 rounded-full border border-[#2e374a] bg-[#181d28] px-3 py-1.5 text-xs font-medium text-slate-200 shadow-lg hover:border-emerald-500/50 hover:text-white"
        >
          <ArrowDown className="h-3.5 w-3.5 text-emerald-400" />
          <span>Jump to bottom</span>
        </button>
      )}
    </div>
  );
}
