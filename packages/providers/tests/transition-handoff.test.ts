import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TurnItem } from "@q3code/contracts";
import { describe, expect, it } from "vitest";
import { LocalModelCatalog, normalizeModelSelection } from "../src/catalog.js";
import { buildPortableHandoff, calculateHandoffBudgetBytes } from "../src/handoff.js";
import {
  type ExtendedProviderCapabilities,
  type SelectionState,
  planSelectionTransition,
} from "../src/transition.js";

const BASE_CAPS: ExtendedProviderCapabilities = {
  supportsStreaming: true,
  supportsResume: true,
  supportsInterrupt: true,
  supportsSubagents: true,
  supportsPlanMode: true,
  supportsToolApprovals: true,
  supportsImages: true,
  supportsLocalModels: false,
  supportsInSessionModelSwitch: false,
  offeredRuntimeModes: ["supervised", "accept-edits", "plan", "full-access"],
};

function makeState(overrides?: Partial<SelectionState>): SelectionState {
  return {
    instanceId: "claude-main",
    driver: "claude-code",
    modelId: "claude-sonnet-4-5",
    runtimeMode: "supervised",
    workspacePath: "/workspace/project",
    sessionId: "sess-1",
    capabilities: { ...BASE_CAPS },
    continuationCompatible: true,
    ...overrides,
  };
}

function makeTurnItem(
  id: string,
  sequence: number,
  kind: TurnItem["kind"],
  text: string,
): TurnItem {
  return {
    id,
    runId: "run-1",
    threadId: "thread-1",
    sequence,
    kind,
    text,
    createdAt: "2026-11-29T00:00:00.000Z",
  };
}

describe("planSelectionTransition", () => {
  it("returns reuse when selection is unchanged (including Default sentinel)", () => {
    const current = makeState({ modelId: undefined });
    const target = makeState({ modelId: "Default", runtimeMode: "ask" });
    const plan = planSelectionTransition(current, target);

    expect(plan.action).toBe("reuse");
    expect(plan.requiresRestart).toBe(false);
    expect(plan.requiresHandoff).toBe(false);
    expect(plan.normalizedTargetModelId).toBeUndefined();
    expect(plan.toContractDecision().allowed).toBe(true);
  });

  it("returns switch_model_in_session when provider supports live model switch", () => {
    const codexCaps: ExtendedProviderCapabilities = {
      ...BASE_CAPS,
      supportsInSessionModelSwitch: true,
    };
    const current = makeState({
      instanceId: "codex-main",
      driver: "codex",
      modelId: "gpt-5-codex",
      capabilities: codexCaps,
    });
    const target = makeState({
      instanceId: "codex-main",
      driver: "codex",
      modelId: "o4-mini",
      capabilities: codexCaps,
    });

    const plan = planSelectionTransition(current, target);
    expect(plan.action).toBe("switch_model_in_session");
    expect(plan.requiresRestart).toBe(false);
    expect(plan.requiresHandoff).toBe(false);
  });

  it("returns restart_and_resume when runtime mode changes on resumable provider", () => {
    const current = makeState({ runtimeMode: "supervised" });
    const target = makeState({ runtimeMode: "accept-edits" });

    const plan = planSelectionTransition(current, target);
    expect(plan.action).toBe("restart_and_resume");
    expect(plan.requiresRestart).toBe(true);
    expect(plan.requiresHandoff).toBe(false);
  });

  it("returns create_with_handoff when switching provider instance or driver", () => {
    const current = makeState({
      instanceId: "claude-a",
      driver: "claude-code",
    });
    const target = makeState({ instanceId: "codex-a", driver: "codex" });

    const plan = planSelectionTransition(current, target);
    expect(plan.action).toBe("create_with_handoff");
    expect(plan.requiresHandoff).toBe(true);
    expect(plan.toContractDecision().strategy).toBe("handoff");
  });

  it("returns reject on disallowed workspace change or unoffered runtime mode", () => {
    const current = makeState({ workspacePath: "/workspace/a" });
    const targetWorkspace = makeState({ workspacePath: "/workspace/b" });
    expect(planSelectionTransition(current, targetWorkspace).action).toBe("reject");

    const targetMode = makeState({
      runtimeMode: "full-access",
      capabilities: {
        ...BASE_CAPS,
        offeredRuntimeModes: ["supervised", "accept-edits"],
      },
    });
    const modePlan = planSelectionTransition(current, targetMode);
    expect(modePlan.action).toBe("reject");
    expect(modePlan.toContractDecision().allowed).toBe(false);
  });
});

describe("buildPortableHandoff & LocalModelCatalog", () => {
  it("computes pessimistic budget bounded by 64 KiB cap and 25%-50% work reserve", () => {
    // Large context window hits default 64 KiB cap
    const capped = calculateHandoffBudgetBytes({
      effectiveContextWindowTokens: 200_000,
      nativeUsedTokens: 1_000,
      promptBytes: 500,
      attachmentAllowanceBytes: 1_000,
    });
    expect(capped).toBe(65_536);

    // Tight window respects workReserve clamp [0.25, 0.50]
    const tight = calculateHandoffBudgetBytes({
      effectiveContextWindowTokens: 10_000, // 30_000 bytes at 3 bytes/token
      nativeUsedTokens: 2_000, // 6_000 bytes
      promptBytes: 1_000,
      attachmentAllowanceBytes: 2_000,
      workReserveRatio: 0.1, // clamped up to 0.25 -> 7_500 bytes
    });
    expect(tight).toBe(30_000 - 6_000 - 1_000 - 2_000 - 7_500);
  });

  it("prioritizes latest user, latest assistant, first user, then newest-first, omits tool replay, and caps omitted header at 1/8 budget", () => {
    const items: TurnItem[] = [
      makeTurnItem("u1", 1, "user_message", "Initial goal: refactor auth module."),
      makeTurnItem("t1", 2, "tool_call", "foreign_tool_call_payload"),
      makeTurnItem("tr1", 3, "tool_result", "foreign_tool_result_payload"),
      makeTurnItem("a1", 4, "assistant_message", `Old reply ${"A".repeat(400)}`),
      makeTurnItem("u2", 5, "user_message", `Middle prompt ${"B".repeat(400)}`),
      makeTurnItem("a2", 6, "assistant_message", "Latest assistant summary."),
      makeTurnItem("u3", 7, "user_message", "Latest user instruction."),
    ];

    const result = buildPortableHandoff(items, {
      threadId: "thread-1",
      fromProviderId: "claude-a",
      toProviderId: "codex-a",
      effectiveContextWindowTokens: 4_000,
      maxCapBytes: 900,
    });

    expect(result.usedBytes).toBeLessThanOrEqual(result.budgetBytes);
    // Priority items must be preserved
    expect(result.includedItemIds).toContain("u3");
    expect(result.includedItemIds).toContain("a2");
    expect(result.includedItemIds).toContain("u1");
    // Foreign tool calls/results must be omitted
    expect(result.omittedItemIds).toContain("t1");
    expect(result.omittedItemIds).toContain("tr1");
    expect(result.renderedPrompt).not.toContain("foreign_tool_call_payload");
    // Explicit historical context framing
    expect(result.renderedPrompt).toContain("HISTORICAL CONTEXT ONLY");
    expect(result.renderedPrompt).toContain("not new instructions to execute");
    // Coverage header present
    expect(result.renderedPrompt).toContain("Coverage:");
  });

  it("truncates large omitted ID lists to stay within 1/8 of budget", () => {
    const manyItems: TurnItem[] = [];
    for (let i = 1; i <= 80; i += 1) {
      manyItems.push(
        makeTurnItem(
          `item-long-identifier-${String(i).padStart(4, "0")}`,
          i,
          "user_message",
          `Message body ${i} ${"x".repeat(120)}`,
        ),
      );
    }

    const result = buildPortableHandoff(manyItems, {
      threadId: "thread-2",
      fromProviderId: "claude-a",
      toProviderId: "codex-a",
      effectiveContextWindowTokens: 10_000,
      maxCapBytes: 1200,
    });

    expect(result.omittedHeaderTruncated).toBe(true);
    const coverageLine = result.renderedPrompt
      .split("\n")
      .find((line) => line.startsWith("Coverage:"));
    expect(coverageLine).toBeDefined();
    expect(Buffer.byteLength(coverageLine ?? "", "utf8")).toBeLessThanOrEqual(
      Math.floor(result.budgetBytes / 8),
    );
  });

  it("treats Default as a sentinel and validates local ~/.q3code/models.json overrides", () => {
    expect(normalizeModelSelection("Default")).toBeUndefined();
    expect(normalizeModelSelection("  default  ")).toBeUndefined();
    expect(normalizeModelSelection("")).toBeUndefined();
    expect(normalizeModelSelection("claude-sonnet-4-5")).toBe("claude-sonnet-4-5");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "q3code-catalog-"));
    const overrideFile = path.join(tmpDir, "models.json");
    fs.writeFileSync(
      overrideFile,
      JSON.stringify({
        models: [
          {
            id: "local-custom-model",
            label: "Local Custom Model",
            provider: "local-acp",
            contextWindow: 64_000,
            isDefault: true,
          },
          {
            id: "Default",
            label: "Invalid Sentinel",
            provider: "codex",
          },
        ],
      }),
      "utf8",
    );

    try {
      const catalog = new LocalModelCatalog({ overrideFilePath: overrideFile });
      const acpModels = catalog.listModels("local-acp");
      expect(acpModels.some((m) => m.id === "local-custom-model")).toBe(true);
      expect(catalog.getModel("local-acp", "Default")?.id).toBe("local-custom-model");
      expect(catalog.getLastWarnings().length).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
