import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelDescriptor, ProviderDriverKind } from "@q3code/contracts";

export const DEFAULT_MODEL_SENTINEL = "Default" as const;

export type ReasoningEffortLevel = "low" | "medium" | "high" | "max";

export interface CatalogModelEntry extends ModelDescriptor {
  contextWindow: number;
  effortLevels?: readonly ReasoningEffortLevel[];
  defaultEffort?: ReasoningEffortLevel;
  thinkingBudgetTokens?: number;
  aliases?: readonly string[];
}

const VALID_DRIVERS: ReadonlySet<string> = new Set<ProviderDriverKind>([
  "claude-code",
  "codex",
  "local-acp",
  "mock",
]);

const VALID_EFFORTS: ReadonlySet<string> = new Set<ReasoningEffortLevel>([
  "low",
  "medium",
  "high",
  "max",
]);

/**
 * Bundled static model catalog. Zero network calls are ever performed.
 */
export const BUNDLED_MODEL_CATALOG: readonly CatalogModelEntry[] = [
  {
    id: "claude-sonnet-4-5",
    label: "Claude Sonnet 4.5",
    provider: "claude-code",
    contextWindow: 200_000,
    supportsReasoning: true,
    supportsVision: true,
    isDefault: true,
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "medium",
    thinkingBudgetTokens: 16_000,
    aliases: ["sonnet", "claude-sonnet"],
  },
  {
    id: "claude-opus-4-1",
    label: "Claude Opus 4.1",
    provider: "claude-code",
    contextWindow: 200_000,
    supportsReasoning: true,
    supportsVision: true,
    isDefault: false,
    effortLevels: ["low", "medium", "high", "max"],
    defaultEffort: "high",
    thinkingBudgetTokens: 32_000,
    aliases: ["opus", "claude-opus"],
  },
  {
    id: "claude-haiku-4-5",
    label: "Claude Haiku 4.5",
    provider: "claude-code",
    contextWindow: 200_000,
    supportsReasoning: false,
    supportsVision: true,
    isDefault: false,
    aliases: ["haiku", "claude-haiku"],
  },
  {
    id: "gpt-5-codex",
    label: "GPT-5 Codex",
    provider: "codex",
    contextWindow: 200_000,
    supportsReasoning: true,
    supportsVision: true,
    isDefault: true,
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "medium",
    aliases: ["codex-default"],
  },
  {
    id: "o4-mini",
    label: "o4-mini",
    provider: "codex",
    contextWindow: 200_000,
    supportsReasoning: true,
    supportsVision: true,
    isDefault: false,
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "medium",
  },
  {
    id: "local-acp-default",
    label: "Local ACP Agent",
    provider: "local-acp",
    contextWindow: 128_000,
    supportsReasoning: true,
    supportsVision: false,
    isDefault: true,
  },
  {
    id: "mock-deterministic-v1",
    label: "Mock Deterministic v1",
    provider: "mock",
    contextWindow: 128_000,
    supportsReasoning: true,
    supportsVision: false,
    isDefault: true,
    effortLevels: ["low", "medium", "high"],
    defaultEffort: "medium",
  },
];

/**
 * Normalizes a user or config model selection.
 *
 * Treats `"Default"` (case-insensitive) and empty/whitespace strings as a
 * sentinel meaning "use provider default" and returns `undefined`, ensuring
 * `"Default"` is never forwarded to a provider CLI.
 */
export function normalizeModelSelection(modelId: string | undefined | null): string | undefined {
  if (typeof modelId !== "string") {
    return undefined;
  }
  const trimmed = modelId.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  if (trimmed.toLowerCase() === DEFAULT_MODEL_SENTINEL.toLowerCase()) {
    return undefined;
  }
  return trimmed;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateModelEntry(raw: unknown): CatalogModelEntry | null {
  if (!isPlainRecord(raw)) {
    return null;
  }

  const id = typeof raw.id === "string" ? normalizeModelSelection(raw.id) : undefined;
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  const provider = typeof raw.provider === "string" ? raw.provider : "";

  if (!id || label.length === 0 || !VALID_DRIVERS.has(provider)) {
    return null;
  }

  const rawWindow = raw.contextWindow;
  const contextWindow =
    typeof rawWindow === "number" && Number.isFinite(rawWindow) && rawWindow >= 1024
      ? Math.floor(rawWindow)
      : 128_000;

  let effortLevels: ReasoningEffortLevel[] | undefined;
  if (Array.isArray(raw.effortLevels)) {
    const filtered = raw.effortLevels.filter(
      (item): item is ReasoningEffortLevel => typeof item === "string" && VALID_EFFORTS.has(item),
    );
    if (filtered.length > 0) {
      effortLevels = filtered;
    }
  }

  const defaultEffort =
    typeof raw.defaultEffort === "string" && VALID_EFFORTS.has(raw.defaultEffort)
      ? (raw.defaultEffort as ReasoningEffortLevel)
      : undefined;

  const thinkingBudgetTokens =
    typeof raw.thinkingBudgetTokens === "number" &&
    Number.isFinite(raw.thinkingBudgetTokens) &&
    raw.thinkingBudgetTokens > 0
      ? Math.floor(raw.thinkingBudgetTokens)
      : undefined;

  let aliases: string[] | undefined;
  if (Array.isArray(raw.aliases)) {
    const validAliases = raw.aliases
      .filter((a): a is string => typeof a === "string")
      .map((a) => normalizeModelSelection(a))
      .filter((a): a is string => a !== undefined);
    if (validAliases.length > 0) {
      aliases = validAliases;
    }
  }

  return {
    id,
    label,
    provider: provider as ProviderDriverKind,
    contextWindow,
    supportsReasoning:
      typeof raw.supportsReasoning === "boolean" ? raw.supportsReasoning : undefined,
    supportsVision: typeof raw.supportsVision === "boolean" ? raw.supportsVision : undefined,
    isDefault: typeof raw.isDefault === "boolean" ? raw.isDefault : undefined,
    effortLevels,
    defaultEffort,
    thinkingBudgetTokens,
    aliases,
  };
}

export interface LocalModelCatalogOptions {
  overrideFilePath?: string;
  bundledModels?: readonly CatalogModelEntry[];
}

export interface OverrideLoadResult {
  models: CatalogModelEntry[];
  warnings: string[];
}

/**
 * Local-only model catalog combining bundled static descriptors with optional
 * user overrides stored in `~/.q3code/models.json`.
 */
export class LocalModelCatalog {
  private readonly overrideFilePath: string;
  private readonly bundledModels: readonly CatalogModelEntry[];
  private overrideWarnings: string[] = [];

  constructor(options?: LocalModelCatalogOptions) {
    this.overrideFilePath =
      options?.overrideFilePath ?? path.join(os.homedir(), ".q3code", "models.json");
    this.bundledModels = options?.bundledModels ?? BUNDLED_MODEL_CATALOG;
  }

  getOverrideFilePath(): string {
    return this.overrideFilePath;
  }

  getLastWarnings(): readonly string[] {
    return [...this.overrideWarnings];
  }

  /**
   * Safely reads and validates local user overrides from `~/.q3code/models.json`.
   * Returns an empty list if the file does not exist or fails schema validation.
   */
  loadOverrides(): OverrideLoadResult {
    const warnings: string[] = [];
    if (!fs.existsSync(this.overrideFilePath)) {
      this.overrideWarnings = [];
      return { models: [], warnings: [] };
    }

    let parsed: unknown;
    try {
      const rawText = fs.readFileSync(this.overrideFilePath, "utf8");
      parsed = JSON.parse(rawText);
    } catch {
      warnings.push("Failed to parse local models override JSON.");
      this.overrideWarnings = warnings;
      return { models: [], warnings };
    }

    let rawEntries: unknown[];
    if (Array.isArray(parsed)) {
      rawEntries = parsed;
    } else if (isPlainRecord(parsed) && Array.isArray(parsed.models)) {
      rawEntries = parsed.models;
    } else {
      warnings.push("Local models override file must be a JSON array or { models: [] }.");
      this.overrideWarnings = warnings;
      return { models: [], warnings };
    }

    const models: CatalogModelEntry[] = [];
    for (let i = 0; i < rawEntries.length; i += 1) {
      const entry = validateModelEntry(rawEntries[i]);
      if (entry) {
        models.push(entry);
      } else {
        warnings.push(`Skipped invalid model override at index ${i}.`);
      }
    }

    this.overrideWarnings = warnings;
    return { models, warnings };
  }

  /**
   * Lists all models (optionally filtered by driver), merging local overrides
   * on top of the bundled static catalog.
   */
  listModels(driver?: ProviderDriverKind): CatalogModelEntry[] {
    const merged = new Map<string, CatalogModelEntry>();
    for (const model of this.bundledModels) {
      merged.set(`${model.provider}:${model.id}`, { ...model });
    }

    const { models: overrides } = this.loadOverrides();
    for (const override of overrides) {
      const key = `${override.provider}:${override.id}`;
      if (override.isDefault) {
        for (const existing of merged.values()) {
          if (existing.provider === override.provider) {
            existing.isDefault = false;
          }
        }
      }
      merged.set(key, { ...override });
    }

    const all = Array.from(merged.values());
    return driver ? all.filter((m) => m.provider === driver) : all;
  }

  /**
   * Resolves a model descriptor for the given driver.
   * Passing `"Default"` or `undefined` resolves to the driver's default model.
   */
  getModel(driver: ProviderDriverKind, modelId?: string | null): CatalogModelEntry | undefined {
    const models = this.listModels(driver);
    const normalized = normalizeModelSelection(modelId);
    if (!normalized) {
      return models.find((m) => m.isDefault) ?? models[0];
    }

    const exact = models.find((m) => m.id === normalized);
    if (exact) {
      return exact;
    }

    return models.find((m) => m.aliases?.includes(normalized));
  }

  /**
   * Returns the effective context window in tokens for a driver + model selection.
   */
  getEffectiveContextWindow(driver: ProviderDriverKind, modelId?: string | null): number {
    return this.getModel(driver, modelId)?.contextWindow ?? 128_000;
  }
}
