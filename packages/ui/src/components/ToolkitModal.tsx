import type {
  ToolkitCommandResult,
  ToolkitInstallPlan,
  ToolkitInstallResult,
  ToolkitStatus,
  ToolkitTarget,
} from "@q3code/contracts";
import { CheckCircle2, Package, RefreshCw, ShieldCheck, Stethoscope, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { type Q3Client, createRequestId } from "../api/client.js";

const TOOLKIT_TARGETS: readonly { value: ToolkitTarget; label: string }[] = [
  { value: "all", label: "All detected runtimes" },
  { value: "claude", label: "Claude Code" },
  { value: "codex", label: "Codex" },
  { value: "antigravity", label: "Antigravity" },
  { value: "factory", label: "Factory" },
  { value: "hermes", label: "Hermes" },
  { value: "reasonix", label: "Reasonix" },
];

export interface ToolkitModalProps {
  isOpen: boolean;
  onClose: () => void;
  client: Q3Client;
}

export function ToolkitModal({ isOpen, onClose, client }: ToolkitModalProps) {
  const [status, setStatus] = useState<ToolkitStatus | null>(null);
  const [plan, setPlan] = useState<ToolkitInstallPlan | null>(null);
  const [target, setTarget] = useState<ToolkitTarget>("all");
  const [loading, setLoading] = useState(false);
  const [runningAction, setRunningAction] = useState<"install" | "doctor" | null>(null);
  const [outputLines, setOutputLines] = useState<string[]>([]);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const loadStatusAndPlan = useCallback(
    async (selectedTarget: ToolkitTarget) => {
      setLoading(true);
      setErrorMessage(null);
      try {
        const [statusRes, planRes] = await Promise.all([
          client.request<ToolkitStatus>({
            id: createRequestId("toolkit-status"),
            method: "toolkit.status",
          }),
          client.request<ToolkitInstallPlan>({
            id: createRequestId("toolkit-preview"),
            method: "toolkit.previewInstall",
            params: { target: selectedTarget },
          }),
        ]);
        if (statusRes.ok && statusRes.result) {
          setStatus(statusRes.result);
        } else if (!statusRes.ok) {
          setErrorMessage(statusRes.error.message);
        }
        if (planRes.ok && planRes.result) {
          setPlan(planRes.result);
        } else if (!planRes.ok) {
          setErrorMessage(planRes.error.message);
        }
      } finally {
        setLoading(false);
      }
    },
    [client],
  );

  useEffect(() => {
    if (!isOpen) return;
    void loadStatusAndPlan(target);
  }, [isOpen, target, loadStatusAndPlan]);

  if (!isOpen) {
    return null;
  }

  const handleConfirmInstall = async () => {
    setRunningAction("install");
    setErrorMessage(null);
    setOutputLines([`Running VexJoy Agent install/sync for target "${target}"...`]);
    try {
      const res = await client.request<ToolkitInstallResult>({
        id: createRequestId("toolkit-install"),
        method: "toolkit.install",
        params: { target, confirmed: true },
      });
      if (!res.ok) {
        setErrorMessage(res.error.message);
        setOutputLines((prev) => [...prev, `Error: ${res.error.message}`]);
        return;
      }
      const lines: string[] = [];
      for (const step of res.result.steps) {
        lines.push(`$ ${step.display} (exit ${step.exitCode})`);
        if (step.stdout.trim()) lines.push(step.stdout.trimEnd());
        if (step.stderr.trim()) lines.push(step.stderr.trimEnd());
      }
      lines.push(res.result.ok ? "Install and doctor completed successfully." : "Install failed.");
      setOutputLines(lines);
      await loadStatusAndPlan(target);
    } finally {
      setRunningAction(null);
    }
  };

  const handleRunDoctor = async () => {
    setRunningAction("doctor");
    setErrorMessage(null);
    setOutputLines([`Running local VexJoy Agent doctor for target "${target}"...`]);
    try {
      const res = await client.request<ToolkitCommandResult>({
        id: createRequestId("toolkit-doctor"),
        method: "toolkit.doctor",
        params: { target },
      });
      if (!res.ok) {
        setErrorMessage(res.error.message);
        setOutputLines((prev) => [...prev, `Error: ${res.error.message}`]);
        return;
      }
      const lines = [`$ ${res.result.display} (exit ${res.result.exitCode})`];
      if (res.result.stdout.trim()) lines.push(res.result.stdout.trimEnd());
      if (res.result.stderr.trim()) lines.push(res.result.stderr.trimEnd());
      setOutputLines(lines);
    } finally {
      setRunningAction(null);
    }
  };

  return (
    <dialog
      open
      aria-label="VexJoy Agent Toolkit"
      className="fixed inset-0 z-50 m-0 flex h-full w-full max-w-none items-start justify-center border-0 bg-black/65 px-4 pt-12 text-inherit"
    >
      <div className="w-full max-w-2xl overflow-hidden rounded-lg border border-[#2e374a] bg-[#131720] shadow-2xl">
        <div className="flex items-center justify-between border-b border-[#222938] px-4 py-3">
          <div className="flex items-center gap-2">
            <Package className="h-4 w-4 text-emerald-400" />
            <h2 className="text-sm font-semibold text-slate-100">VexJoy Agent Toolkit</h2>
            <span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-emerald-300">
              Opt-in · Local passive check
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => void loadStatusAndPlan(target)}
              disabled={loading || runningAction !== null}
              aria-label="Refresh toolkit status"
              className="rounded border border-[#222938] p-1 text-slate-400 hover:text-white disabled:opacity-50"
            >
              <RefreshCw className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close toolkit modal"
              className="rounded p-1 text-slate-400 hover:bg-[#181d28] hover:text-white"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="max-h-[75vh] space-y-4 overflow-y-auto p-4 text-xs">
          <div className="rounded border border-[#222938] bg-[#0c0e12] p-3">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-medium text-slate-500 uppercase">
                Local Installation Status
              </span>
              <span
                data-testid="toolkit-install-badge"
                className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium ${
                  status?.installed && status.hasInstaller
                    ? "border border-emerald-500/40 bg-emerald-500/15 text-emerald-300"
                    : "border border-amber-500/40 bg-amber-500/15 text-amber-300"
                }`}
              >
                {status?.installed && status.hasInstaller ? (
                  <>
                    <CheckCircle2 className="h-3 w-3" />
                    <span>Installed</span>
                  </>
                ) : (
                  <span>Not installed</span>
                )}
              </span>
            </div>
            <div className="mt-1.5 font-mono text-[11px] text-slate-300">
              {status ? status.repoDir : "Checking local path..."}
            </div>
          </div>

          <div className="space-y-1.5">
            <div className="text-[10px] font-medium text-slate-500 uppercase">
              Detected Local Runtimes
            </div>
            <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-3">
              {(status?.runtimes ?? []).map((rt) => (
                <div
                  key={rt.target}
                  className="flex items-center justify-between rounded border border-[#222938] bg-[#0c0e12] px-2.5 py-1.5"
                >
                  <span className="text-slate-200">{rt.label}</span>
                  <span
                    className={`font-mono text-[10px] ${
                      rt.detected ? "text-emerald-400" : "text-slate-500"
                    }`}
                  >
                    {rt.detected ? "detected" : "absent"}
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="q3-toolkit-target"
                className="text-[10px] font-medium text-slate-500 uppercase"
              >
                Target Runtime
              </label>
              <select
                id="q3-toolkit-target"
                aria-label="Toolkit target runtime"
                value={target}
                onChange={(e) => setTarget(e.target.value as ToolkitTarget)}
                className="rounded border border-[#222938] bg-[#0c0e12] px-2.5 py-1 text-xs text-slate-200 focus:border-emerald-500/60 focus:outline-none"
              >
                {TOOLKIT_TARGETS.map((item) => (
                  <option key={item.value} value={item.value}>
                    {item.label}
                  </option>
                ))}
              </select>
            </div>

            <div className="rounded border border-[#222938] bg-[#0c0e12] p-3">
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-[10px] font-medium text-slate-500 uppercase">
                  Command Preview (Nothing runs until you confirm)
                </span>
                {plan && (
                  <span
                    data-testid="toolkit-plan-sha256"
                    className="font-mono text-[10px] text-slate-500"
                  >
                    sha256:{plan.planSha256.slice(0, 12)}
                  </span>
                )}
              </div>
              <div className="space-y-1 font-mono text-[11px] text-emerald-300">
                {plan ? (
                  plan.commands.map((cmd) => (
                    <div key={`${cmd.step}-${cmd.display}`} className="break-all">
                      <span className="text-slate-500">[{cmd.step}] </span>
                      <span>{cmd.display}</span>
                    </div>
                  ))
                ) : (
                  <div className="text-slate-500">Loading command plan...</div>
                )}
              </div>
            </div>
          </div>

          {errorMessage && (
            <div className="rounded border border-red-500/40 bg-red-500/10 px-3 py-2 text-red-300">
              {errorMessage}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#222938] pt-3">
            <div className="flex items-center gap-1.5 text-[11px] text-slate-400">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
              <span>Zero unsolicited network calls</span>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleRunDoctor()}
                disabled={runningAction !== null || !status?.hasInstaller}
                className="inline-flex items-center gap-1.5 rounded border border-[#222938] bg-[#181d28] px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-emerald-500/50 hover:text-white disabled:opacity-50"
              >
                <Stethoscope className="h-3.5 w-3.5 text-emerald-400" />
                <span>{runningAction === "doctor" ? "Running Doctor..." : "Run Doctor"}</span>
              </button>
              <button
                type="button"
                onClick={() => void handleConfirmInstall()}
                disabled={runningAction !== null || !plan}
                className="rounded bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
              >
                {runningAction === "install"
                  ? "Installing..."
                  : "Confirm & Install / Sync VexJoy Agent"}
              </button>
            </div>
          </div>

          {outputLines.length > 0 && (
            <pre
              data-testid="toolkit-output"
              className="max-h-44 overflow-y-auto rounded border border-[#222938] bg-[#080a0d] p-2.5 font-mono text-[11px] whitespace-pre-wrap text-slate-300"
            >
              {outputLines.join("\n")}
            </pre>
          )}
        </div>
      </div>
    </dialog>
  );
}
