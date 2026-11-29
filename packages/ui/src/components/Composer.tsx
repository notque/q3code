import type {
  InlineReviewComment,
  ModelDescriptor,
  PermissionMode,
  ProviderInstanceConfig,
  TurnAttachment,
} from "@q3code/contracts";
import {
  CornerDownLeft,
  FileText,
  ListPlus,
  MessageSquareCode,
  Navigation,
  Paperclip,
  Square,
  X,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";

export const PERMISSION_MODE_LABELS: Record<PermissionMode, string> = {
  plan: "Plan (read-only)",
  ask: "Ask before edits & commands",
  "auto-edit": "Auto-edit (ask on commands)",
  "full-auto": "Full auto (unsupervised)",
};

export interface ComposerProps {
  disabled?: boolean;
  isRunning: boolean;
  providers: ProviderInstanceConfig[];
  selectedProviderId: string;
  models: ModelDescriptor[];
  selectedModelId: string;
  permissionMode: PermissionMode;
  availableFiles: string[];
  stagedReviewComments: InlineReviewComment[];
  queuedPrompts: string[];
  onChangeProvider: (providerId: string) => void;
  onChangeModel: (modelId: string) => void;
  onChangePermissionMode: (mode: PermissionMode) => void;
  onRemoveReviewComment: (commentId: string) => void;
  onRemoveQueuedPrompt: (index: number) => void;
  onSend: (payload: {
    prompt: string;
    attachments: TurnAttachment[];
    reviewComments: InlineReviewComment[];
    mode: "send" | "queue" | "steer";
  }) => Promise<void> | void;
  onStop: () => Promise<void> | void;
}

export function Composer({
  disabled = false,
  isRunning,
  providers,
  selectedProviderId,
  models,
  selectedModelId,
  permissionMode,
  availableFiles,
  stagedReviewComments,
  queuedPrompts,
  onChangeProvider,
  onChangeModel,
  onChangePermissionMode,
  onRemoveReviewComment,
  onRemoveQueuedPrompt,
  onSend,
  onStop,
}: ComposerProps) {
  const [draft, setDraft] = useState("");
  const [attachments, setAttachments] = useState<TurnAttachment[]>([]);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number>(-1);
  const [mentionIndex, setMentionIndex] = useState<number>(0);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const mentionMatch = useMemo(() => {
    const match = draft.match(/(?:^|\s)@([^\s@]*)$/);
    if (!match) return null;
    const query = (match[1] ?? "").toLowerCase();
    const matches = availableFiles
      .filter((filePath) => filePath.toLowerCase().includes(query))
      .slice(0, 8);
    return {
      query,
      matches,
    };
  }, [draft, availableFiles]);

  const insertMention = (filePath: string) => {
    const nextDraft = draft.replace(/(^|\s)@([^\s@]*)$/, `$1@${filePath} `);
    setDraft(nextDraft);
    setMentionIndex(0);
    if (!attachments.some((att) => att.path === filePath)) {
      setAttachments((prev) => [...prev, { kind: "file", path: filePath }]);
    }
    textareaRef.current?.focus();
  };

  const removeAttachment = (index: number) => {
    setAttachments((prev) => prev.filter((_, i) => i !== index));
  };

  const addManualAttachment = () => {
    const candidate = availableFiles.find(
      (filePath) => !attachments.some((att) => att.path === filePath),
    );
    if (candidate) {
      setAttachments((prev) => [...prev, { kind: "file", path: candidate }]);
    }
  };

  const submitPrompt = async (mode: "send" | "queue" | "steer") => {
    const trimmed = draft.trim();
    if (!trimmed && stagedReviewComments.length === 0) {
      return;
    }
    if (trimmed) {
      setHistory((prev) => [trimmed, ...prev.slice(0, 49)]);
    }
    setHistoryIndex(-1);
    setDraft("");
    const currentAttachments = attachments;
    setAttachments([]);
    await onSend({
      prompt: trimmed,
      attachments: currentAttachments,
      reviewComments: stagedReviewComments,
      mode,
    });
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mentionMatch && mentionMatch.matches.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setMentionIndex((prev) => (prev + 1) % mentionMatch.matches.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setMentionIndex(
          (prev) => (prev - 1 + mentionMatch.matches.length) % mentionMatch.matches.length,
        );
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        const chosen = mentionMatch.matches[mentionIndex] ?? mentionMatch.matches[0];
        if (chosen) {
          insertMention(chosen);
        }
        return;
      }
    }

    if (event.key === "ArrowUp" && !draft.includes("\n") && history.length > 0) {
      const nextIdx = Math.min(history.length - 1, historyIndex + 1);
      const entry = history[nextIdx];
      if (entry !== undefined) {
        event.preventDefault();
        setHistoryIndex(nextIdx);
        setDraft(entry);
      }
      return;
    }

    if (event.key === "ArrowDown" && historyIndex >= 0 && !draft.includes("\n")) {
      event.preventDefault();
      const nextIdx = historyIndex - 1;
      setHistoryIndex(nextIdx);
      setDraft(nextIdx >= 0 ? (history[nextIdx] ?? "") : "");
      return;
    }

    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void submitPrompt(isRunning ? "queue" : "send");
    }
  };

  const canSubmit = Boolean(draft.trim() || stagedReviewComments.length > 0);

  return (
    <div className="relative border-t border-[#222938] bg-[#131720] px-4 py-3">
      {mentionMatch && mentionMatch.matches.length > 0 && (
        <div
          aria-label="File suggestions"
          className="absolute right-4 bottom-full left-4 z-20 mb-1 max-h-48 overflow-y-auto rounded-md border border-[#2e374a] bg-[#181d28] p-1 shadow-xl"
        >
          {mentionMatch.matches.map((filePath, idx) => (
            <button
              key={filePath}
              type="button"
              aria-current={idx === mentionIndex ? "true" : undefined}
              onClick={() => insertMention(filePath)}
              className={`flex w-full items-center gap-2 rounded px-2.5 py-1.5 text-left font-mono text-xs ${
                idx === mentionIndex
                  ? "bg-emerald-500/20 text-emerald-200"
                  : "text-slate-300 hover:bg-[#131720]"
              }`}
            >
              <FileText className="h-3.5 w-3.5 shrink-0 text-slate-400" />
              <span className="truncate">{filePath}</span>
            </button>
          ))}
        </div>
      )}

      {stagedReviewComments.length > 0 && (
        <div
          data-testid="composer-review-comments"
          className="mb-2 space-y-1.5 rounded border border-emerald-500/30 bg-emerald-500/5 p-2"
        >
          <div className="flex items-center gap-1.5 text-[11px] font-medium text-emerald-300">
            <MessageSquareCode className="h-3.5 w-3.5" />
            <span>
              Staged Diff Review Comments ({stagedReviewComments.length}) — sent together on next
              turn
            </span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {stagedReviewComments.map((comment) => (
              <div
                key={comment.id}
                className="inline-flex max-w-full items-center gap-1.5 rounded border border-[#222938] bg-[#0c0e12] px-2 py-1 text-[11px] text-slate-200"
              >
                <span className="font-mono text-emerald-400">
                  {comment.filePath}:{comment.line}
                </span>
                <span className="truncate max-w-[260px] text-slate-300">{comment.body}</span>
                <button
                  type="button"
                  aria-label={`Remove review comment on ${comment.filePath}:${comment.line}`}
                  onClick={() => onRemoveReviewComment(comment.id)}
                  className="text-slate-500 hover:text-slate-200"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {queuedPrompts.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] text-slate-400">Queued:</span>
          {queuedPrompts.map((prompt, index) => (
            <span
              key={`${index}-${prompt.slice(0, 12)}`}
              className="inline-flex items-center gap-1 rounded border border-[#222938] bg-[#0c0e12] px-2 py-0.5 text-[11px] text-slate-300"
            >
              <span className="max-w-[200px] truncate">{prompt}</span>
              <button
                type="button"
                aria-label="Remove queued prompt"
                onClick={() => onRemoveQueuedPrompt(index)}
                className="text-slate-500 hover:text-slate-200"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}

      {attachments.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-1.5">
          {attachments.map((att, index) => (
            <span
              key={`${att.kind}-${att.path ?? index}`}
              className="inline-flex items-center gap-1 rounded border border-[#222938] bg-[#0c0e12] px-2 py-0.5 font-mono text-[11px] text-slate-300"
            >
              <Paperclip className="h-3 w-3 text-slate-400" />
              <span>{att.path ?? att.kind}</span>
              <button
                type="button"
                aria-label="Remove attachment"
                onClick={() => removeAttachment(index)}
                className="text-slate-500 hover:text-slate-200"
              >
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}

      <div className="rounded-md border border-[#222938] bg-[#0c0e12] focus-within:border-emerald-500/60">
        <textarea
          ref={textareaRef}
          rows={3}
          value={draft}
          disabled={disabled}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="Ask the agent to edit, test, or explain... Use @file to reference paths"
          aria-label="Prompt composer"
          className="w-full resize-none bg-transparent px-3 py-2.5 text-sm text-slate-100 placeholder:text-slate-500 focus:outline-none disabled:opacity-50"
        />

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#222938] px-2.5 py-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              title="Attach file"
              onClick={addManualAttachment}
              disabled={availableFiles.length === 0}
              className="inline-flex items-center gap-1 rounded border border-[#222938] bg-[#131720] px-2 py-1 text-[11px] text-slate-300 hover:border-[#2e374a] disabled:opacity-40"
            >
              <Paperclip className="h-3 w-3" />
              <span>Attach</span>
            </button>

            <select
              aria-label="Provider instance"
              value={selectedProviderId}
              onChange={(e) => onChangeProvider(e.target.value)}
              className="rounded border border-[#222938] bg-[#131720] px-2 py-1 text-[11px] text-slate-200 focus:border-emerald-500/60 focus:outline-none"
            >
              {providers.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.name}
                </option>
              ))}
            </select>

            <select
              aria-label="Model"
              value={selectedModelId}
              onChange={(e) => onChangeModel(e.target.value)}
              className="rounded border border-[#222938] bg-[#131720] px-2 py-1 text-[11px] text-slate-200 focus:border-emerald-500/60 focus:outline-none"
            >
              {models.length === 0 ? (
                <option value="">Default model</option>
              ) : (
                models.map((model) => (
                  <option key={model.id} value={model.id}>
                    {model.label}
                  </option>
                ))
              )}
            </select>

            <select
              aria-label="Permission mode"
              value={permissionMode}
              onChange={(e) => onChangePermissionMode(e.target.value as PermissionMode)}
              className="rounded border border-[#222938] bg-[#131720] px-2 py-1 text-[11px] text-slate-200 focus:border-emerald-500/60 focus:outline-none"
            >
              {(Object.keys(PERMISSION_MODE_LABELS) as PermissionMode[]).map((mode) => (
                <option key={mode} value={mode}>
                  {PERMISSION_MODE_LABELS[mode]}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-1.5">
            {isRunning ? (
              <>
                <button
                  type="button"
                  disabled={!canSubmit}
                  onClick={() => void submitPrompt("steer")}
                  className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-xs font-medium text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-40"
                >
                  <Navigation className="h-3.5 w-3.5" />
                  <span>Steer</span>
                </button>
                <button
                  type="button"
                  disabled={!canSubmit}
                  onClick={() => void submitPrompt("queue")}
                  className="inline-flex items-center gap-1 rounded border border-[#222938] bg-[#131720] px-2.5 py-1 text-xs font-medium text-slate-200 hover:border-[#2e374a] disabled:opacity-40"
                >
                  <ListPlus className="h-3.5 w-3.5" />
                  <span>Queue</span>
                </button>
                <button
                  type="button"
                  onClick={() => void onStop()}
                  className="inline-flex items-center gap-1 rounded bg-red-600 px-2.5 py-1 text-xs font-medium text-white hover:bg-red-500"
                >
                  <Square className="h-3 w-3 fill-current" />
                  <span>Stop</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={disabled || !canSubmit}
                onClick={() => void submitPrompt("send")}
                className="inline-flex items-center gap-1.5 rounded bg-emerald-600 px-3 py-1 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-40"
              >
                <span>Send</span>
                <CornerDownLeft className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
