import path from "node:path";
import type {
  PermissionMode,
  ProviderCapabilities,
  ProviderDriverKind,
  TransitionDecision,
} from "@q3code/contracts";
import { normalizeModelSelection } from "./catalog.js";

export type RuntimeMode = "supervised" | "accept-edits" | "plan" | "full-access";

export type AnyPermissionMode = PermissionMode | RuntimeMode;

export type RuntimePolicyKind = "native" | "client-boundary";

export interface ExtendedProviderCapabilities extends ProviderCapabilities {
  supportsMultiThreadPerSession?: boolean;
  supportsActiveSteering?: boolean;
  canRollbackThread?: boolean;
  supportsNativeHistoryInjection?: boolean;
  supportsInSessionModelSwitch?: boolean;
  runtimePolicy?: RuntimePolicyKind;
  offeredRuntimeModes?: readonly RuntimeMode[];
}

export function toRuntimeMode(mode: AnyPermissionMode): RuntimeMode {
  switch (mode) {
    case "ask":
    case "supervised":
      return "supervised";
    case "auto-edit":
    case "accept-edits":
      return "accept-edits";
    case "plan":
      return "plan";
    case "full-auto":
    case "full-access":
      return "full-access";
  }
}

export function toPermissionMode(mode: AnyPermissionMode): PermissionMode {
  switch (mode) {
    case "ask":
    case "supervised":
      return "ask";
    case "auto-edit":
    case "accept-edits":
      return "auto-edit";
    case "plan":
      return "plan";
    case "full-auto":
    case "full-access":
      return "full-auto";
  }
}

export interface SelectionState {
  instanceId: string;
  driver: ProviderDriverKind;
  modelId?: string;
  runtimeMode: AnyPermissionMode;
  workspacePath: string;
  sessionId?: string;
  capabilities: ExtendedProviderCapabilities;
  continuationCompatible?: boolean;
}

export type TransitionAction =
  | "reuse"
  | "switch_model_in_session"
  | "restart_and_resume"
  | "create_with_handoff"
  | "reject";

export interface PlanSelectionTransitionOptions {
  allowCrossProviderHandoff?: boolean;
  allowWorkspaceChange?: boolean;
}

export interface SelectionTransitionPlan {
  action: TransitionAction;
  reason: string;
  warnings: string[];
  requiresHandoff: boolean;
  requiresRestart: boolean;
  normalizedTargetModelId?: string;
  normalizedTargetRuntimeMode: RuntimeMode;
  toContractDecision(): TransitionDecision;
}

function normalizeWorkspacePath(workspacePath: string): string {
  const trimmed = workspacePath.trim();
  if (trimmed.length === 0) {
    return "";
  }
  return path.resolve(trimmed);
}

/**
 * Deterministic 5-way mid-thread provider/model/mode transition planner.
 *
 * Returns one of:
 * - `reuse`: active session can continue untouched.
 * - `switch_model_in_session`: same session can switch models live.
 * - `restart_and_resume`: restart subprocess and resume native provider session.
 * - `create_with_handoff`: start fresh session with a portable context handoff.
 * - `reject`: transition is disallowed by workspace, mode, or policy constraints.
 */
export function planSelectionTransition(
  current: SelectionState,
  target: SelectionState,
  options?: PlanSelectionTransitionOptions,
): SelectionTransitionPlan {
  const warnings: string[] = [];
  const currentWorkspace = normalizeWorkspacePath(current.workspacePath);
  const targetWorkspace = normalizeWorkspacePath(target.workspacePath);
  const currentMode = toRuntimeMode(current.runtimeMode);
  const targetMode = toRuntimeMode(target.runtimeMode);
  const currentModel = normalizeModelSelection(current.modelId);
  const targetModel = normalizeModelSelection(target.modelId);

  const makePlan = (action: TransitionAction, reason: string): SelectionTransitionPlan => {
    const requiresHandoff = action === "create_with_handoff";
    const requiresRestart = action === "restart_and_resume" || action === "create_with_handoff";
    return {
      action,
      reason,
      warnings,
      requiresHandoff,
      requiresRestart,
      normalizedTargetModelId: targetModel,
      normalizedTargetRuntimeMode: targetMode,
      toContractDecision(): TransitionDecision {
        const strategy: TransitionDecision["strategy"] =
          action === "create_with_handoff" ? "handoff" : action === "reject" ? "fresh" : "resume";
        return {
          allowed: action !== "reject",
          fromDriver: current.driver,
          toDriver: target.driver,
          strategy,
          reason,
          warnings: [...warnings],
        };
      },
    };
  };

  if (currentWorkspace.length === 0 || targetWorkspace.length === 0) {
    return makePlan("reject", "Workspace path must be non-empty for both selections.");
  }

  if (currentWorkspace !== targetWorkspace && !options?.allowWorkspaceChange) {
    return makePlan(
      "reject",
      "Mid-thread workspace path changes are rejected unless explicitly permitted.",
    );
  }

  if (
    target.capabilities.offeredRuntimeModes &&
    !target.capabilities.offeredRuntimeModes.includes(targetMode)
  ) {
    return makePlan("reject", `Target provider does not offer runtime mode "${targetMode}".`);
  }

  const sameInstance = current.instanceId === target.instanceId && current.driver === target.driver;
  const sameWorkspace = currentWorkspace === targetWorkspace;
  const sameMode = currentMode === targetMode;
  const sameModel = currentModel === targetModel;
  const continuationCompatible =
    current.continuationCompatible !== false && target.continuationCompatible !== false;

  if (!sameInstance) {
    if (options?.allowCrossProviderHandoff === false) {
      return makePlan("reject", "Cross-provider or cross-instance handoff is disabled by policy.");
    }
    warnings.push(
      `Switching provider instance from "${current.instanceId}" (${current.driver}) to "${target.instanceId}" (${target.driver}) via portable handoff.`,
    );
    return makePlan(
      "create_with_handoff",
      "Provider instance or driver changed; creating new session with portable handoff.",
    );
  }

  if (!sameWorkspace) {
    warnings.push("Workspace path changed; creating new session with portable handoff.");
    return makePlan(
      "create_with_handoff",
      "Workspace path changed; native session cannot be reused directly.",
    );
  }

  if (!continuationCompatible) {
    if (options?.allowCrossProviderHandoff === false) {
      return makePlan("reject", "Continuation is incompatible and handoff fallback is disabled.");
    }
    warnings.push("Native continuation is marked incompatible; falling back to handoff.");
    return makePlan(
      "create_with_handoff",
      "Continuation state is incompatible; creating new session with portable handoff.",
    );
  }

  if (sameMode && sameModel) {
    return makePlan("reuse", "Instance, driver, workspace, runtime mode, and model are unchanged.");
  }

  if (sameMode && !sameModel && target.capabilities.supportsInSessionModelSwitch) {
    return makePlan(
      "switch_model_in_session",
      "Provider supports live in-session model switching.",
    );
  }

  if (target.capabilities.supportsResume && current.sessionId) {
    return makePlan(
      "restart_and_resume",
      sameMode
        ? "Model changed on provider without live model switching; restarting and resuming session."
        : "Runtime mode changed; restarting subprocess and resuming native session.",
    );
  }

  warnings.push(
    "Provider cannot resume the prior session natively; creating new session with portable handoff.",
  );
  return makePlan(
    "create_with_handoff",
    "Native resume unavailable for this transition; creating new session with portable handoff.",
  );
}
