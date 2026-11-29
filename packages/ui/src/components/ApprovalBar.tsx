import type { RuntimeRequest, RuntimeRequestResolution } from "@q3code/contracts";
import { Check, FileWarning, HelpCircle, ShieldAlert, Terminal, X } from "lucide-react";
import { useState } from "react";

export interface ApprovalBarProps {
  requests: RuntimeRequest[];
  onResolve: (requestId: string, resolution: RuntimeRequestResolution) => Promise<void> | void;
}

function RequestCard({
  request,
  onResolve,
}: {
  request: RuntimeRequest;
  onResolve: (requestId: string, resolution: RuntimeRequestResolution) => Promise<void> | void;
}) {
  const [feedback, setFeedback] = useState("");
  const [selectedOptionId, setSelectedOptionId] = useState<string>(request.options?.[0]?.id ?? "");
  const [submitting, setSubmitting] = useState(false);

  const submit = async (decision: RuntimeRequestResolution["decision"]) => {
    setSubmitting(true);
    try {
      await onResolve(request.id, {
        decision,
        selectedOptionId: decision === "answer" && selectedOptionId ? selectedOptionId : undefined,
        text: feedback.trim() || undefined,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const isQuestion = request.kind === "user_question";

  const Icon =
    request.kind === "command_approval"
      ? Terminal
      : request.kind === "file_write_approval"
        ? FileWarning
        : request.kind === "user_question"
          ? HelpCircle
          : ShieldAlert;

  return (
    <section
      aria-label={`Approval request: ${request.title}`}
      className="rounded-md border border-amber-500/40 bg-[#131720] p-3 text-xs shadow-sm"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          <Icon className="h-4 w-4 shrink-0 text-amber-400" />
          <span className="font-semibold text-amber-200">{request.title}</span>
          <span className="rounded border border-amber-500/30 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
            {request.kind}
          </span>
        </div>
      </div>

      {request.description && <p className="mt-1.5 text-slate-300">{request.description}</p>}

      {request.command && (
        <div className="mt-2 rounded border border-[#222938] bg-[#0c0e12] px-2.5 py-1.5 font-mono text-[11px] text-slate-200">
          <span className="select-none text-slate-500">$ </span>
          {request.command}
        </div>
      )}

      {request.filePath && (
        <div className="mt-1.5 font-mono text-[11px] text-sky-300">File: {request.filePath}</div>
      )}

      {request.cwd && (
        <div className="mt-1 font-mono text-[11px] text-slate-400">CWD: {request.cwd}</div>
      )}

      {request.sha256 && (
        <div className="mt-2 rounded border border-amber-500/30 bg-amber-500/10 px-2.5 py-1.5 font-mono text-[11px] text-amber-200">
          <span className="font-sans text-[10px] font-semibold tracking-wide text-amber-300 uppercase">
            Hook SHA-256:{" "}
          </span>
          <span data-testid="approval-sha256" className="break-all">
            {request.sha256}
          </span>
        </div>
      )}

      {request.options && request.options.length > 0 && (
        <div className="mt-2.5 space-y-1">
          {request.options.map((opt) => (
            <label
              key={opt.id}
              className={`flex cursor-pointer items-start gap-2 rounded border px-2.5 py-1.5 ${
                selectedOptionId === opt.id
                  ? "border-emerald-500/50 bg-emerald-500/10 text-white"
                  : "border-[#222938] bg-[#0c0e12] text-slate-300 hover:border-[#2e374a]"
              }`}
            >
              <input
                type="radio"
                name={`req-opt-${request.id}`}
                value={opt.id}
                checked={selectedOptionId === opt.id}
                onChange={() => setSelectedOptionId(opt.id)}
                className="mt-0.5 accent-emerald-500"
              />
              <div>
                <div className="font-medium">{opt.label}</div>
                {opt.description && (
                  <div className="text-[11px] text-slate-400">{opt.description}</div>
                )}
              </div>
            </label>
          ))}
        </div>
      )}

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        {(request.capability.canReplyText || request.capability.canDeny) && (
          <input
            type="text"
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            placeholder={isQuestion ? "Type your answer..." : "Optional feedback or reason..."}
            aria-label="Approval feedback"
            className="min-w-[180px] flex-1 rounded border border-[#222938] bg-[#0c0e12] px-2.5 py-1.5 text-xs text-slate-200 placeholder:text-slate-500 focus:border-amber-500/60 focus:outline-none"
          />
        )}

        {isQuestion ? (
          <button
            type="button"
            disabled={submitting}
            onClick={() => void submit("answer")}
            className="inline-flex items-center gap-1 rounded bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
          >
            <Check className="h-3.5 w-3.5" />
            <span>Submit Answer</span>
          </button>
        ) : (
          <>
            {request.capability.canApprove && (
              <button
                type="button"
                disabled={submitting}
                onClick={() => void submit("approve")}
                className="inline-flex items-center gap-1 rounded bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                <Check className="h-3.5 w-3.5" />
                <span>Approve</span>
              </button>
            )}
            {request.capability.canApproveSession && (
              <button
                type="button"
                disabled={submitting}
                onClick={() => void submit("approve_session")}
                className="rounded border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1.5 font-medium text-emerald-300 hover:bg-emerald-500/25 disabled:opacity-50"
              >
                Approve Session
              </button>
            )}
            {request.capability.canDeny && (
              <button
                type="button"
                disabled={submitting}
                onClick={() => void submit("deny")}
                className="inline-flex items-center gap-1 rounded border border-red-500/40 bg-red-500/15 px-3 py-1.5 font-medium text-red-200 hover:bg-red-500/25 disabled:opacity-50"
              >
                <X className="h-3.5 w-3.5" />
                <span>Deny</span>
              </button>
            )}
          </>
        )}
      </div>
    </section>
  );
}

export function ApprovalBar({ requests, onResolve }: ApprovalBarProps) {
  const pending = requests.filter((req) => req.status === "pending");
  if (pending.length === 0) {
    return null;
  }

  return (
    <div className="space-y-2 border-t border-amber-500/30 bg-[#0c0e12] px-4 py-2.5">
      {pending.map((request) => (
        <RequestCard key={request.id} request={request} onResolve={onResolve} />
      ))}
    </div>
  );
}
