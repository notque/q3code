import fs from "node:fs";
import type { LocalUsageSnapshot, TokenUsage, UsageBucket } from "@q3code/contracts";

export interface DetailedTokenUsage {
  id?: string;
  providerId?: string;
  modelId?: string;
  timestamp?: string;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  /**
   * Total output tokens, which ALREADY includes `reasoningTokens`.
   * Reasoning tokens are strictly a subset of `outputTokens` and are never
   * added on top of `outputTokens`.
   */
  outputTokens: number;
  reasoningTokens: number;
}

export interface AggregatedUsageReport {
  totalEntries: number;
  deduplicatedEntries: number;
  uncachedInputTokens: number;
  cachedInputTokens: number;
  cacheCreationTokens: number;
  totalInputTokens: number;
  outputTokens: number;
  reasoningTokens: number;
  byProvider: Record<string, UsageBucket>;
  byModel: Record<string, UsageBucket>;
}

function safeNonNegInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return 0;
  }
  return Math.floor(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeDetailedUsage(entry: DetailedTokenUsage): DetailedTokenUsage {
  const uncachedInputTokens = safeNonNegInt(entry.uncachedInputTokens);
  const cachedInputTokens = safeNonNegInt(entry.cachedInputTokens);
  const cacheCreationTokens = safeNonNegInt(entry.cacheCreationTokens);
  const rawOutput = safeNonNegInt(entry.outputTokens);
  const rawReasoning = safeNonNegInt(entry.reasoningTokens);

  // Strictly enforce reasoningTokens <= outputTokens (subset invariant; never double-count).
  const outputTokens = Math.max(rawOutput, rawReasoning);
  const reasoningTokens = Math.min(rawReasoning, outputTokens);

  return {
    id: entry.id,
    providerId: entry.providerId,
    modelId: entry.modelId,
    timestamp: entry.timestamp,
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
  };
}

function extractUsageFromJsonlRecord(raw: unknown): DetailedTokenUsage | null {
  if (!isRecord(raw)) {
    return null;
  }

  const message = isRecord(raw.message) ? raw.message : undefined;
  const usage = isRecord(raw.usage)
    ? raw.usage
    : message && isRecord(message.usage)
      ? message.usage
      : undefined;

  if (!usage) {
    return null;
  }

  const id =
    typeof raw.id === "string"
      ? raw.id
      : typeof raw.requestId === "string"
        ? raw.requestId
        : typeof raw.uuid === "string"
          ? raw.uuid
          : message && typeof message.id === "string"
            ? message.id
            : undefined;

  const providerId =
    typeof raw.providerId === "string"
      ? raw.providerId
      : typeof raw.provider === "string"
        ? raw.provider
        : undefined;

  const modelId =
    typeof raw.modelId === "string"
      ? raw.modelId
      : typeof raw.model === "string"
        ? raw.model
        : message && typeof message.model === "string"
          ? message.model
          : undefined;

  const timestamp =
    typeof raw.timestamp === "string"
      ? raw.timestamp
      : typeof raw.createdAt === "string"
        ? raw.createdAt
        : undefined;

  const uncachedInputTokens = safeNonNegInt(
    usage.uncachedInputTokens ??
      usage.uncached_input_tokens ??
      usage.inputTokens ??
      usage.input_tokens,
  );
  const cachedInputTokens = safeNonNegInt(
    usage.cachedInputTokens ??
      usage.cached_input_tokens ??
      usage.cacheReadTokens ??
      usage.cache_read_input_tokens,
  );
  const cacheCreationTokens = safeNonNegInt(
    usage.cacheCreationTokens ??
      usage.cache_creation_tokens ??
      usage.cacheWriteTokens ??
      usage.cache_creation_input_tokens,
  );
  const outputTokens = safeNonNegInt(usage.outputTokens ?? usage.output_tokens);
  const reasoningTokens = safeNonNegInt(
    usage.reasoningTokens ??
      usage.reasoning_tokens ??
      (isRecord(usage.output_tokens_details)
        ? usage.output_tokens_details.reasoning_tokens
        : undefined),
  );

  return normalizeDetailedUsage({
    id,
    providerId,
    modelId,
    timestamp,
    uncachedInputTokens,
    cachedInputTokens,
    cacheCreationTokens,
    outputTokens,
    reasoningTokens,
  });
}

/**
 * Local-only token usage aggregator supporting in-memory `TokenUsage` snapshots
 * and local JSONL transcript files with cross-file ID deduplication.
 *
 * Guarantees `reasoningTokens` is always accounted as a subset of `outputTokens`
 * and never double-counted.
 */
export class LocalUsageReader {
  private readonly seenIds = new Set<string>();
  private readonly entries: DetailedTokenUsage[] = [];
  private deduplicatedCount = 0;

  addTokenUsage(
    usage: TokenUsage,
    meta?: {
      id?: string;
      providerId?: string;
      modelId?: string;
      timestamp?: string;
      reasoningTokens?: number;
    },
  ): boolean {
    return this.addDetailedUsage({
      id: meta?.id,
      providerId: meta?.providerId,
      modelId: meta?.modelId,
      timestamp: meta?.timestamp,
      uncachedInputTokens: usage.inputTokens,
      cachedInputTokens: usage.cacheReadTokens ?? 0,
      cacheCreationTokens: usage.cacheWriteTokens ?? 0,
      outputTokens: usage.outputTokens,
      reasoningTokens: meta?.reasoningTokens ?? 0,
    });
  }

  addDetailedUsage(entry: DetailedTokenUsage): boolean {
    if (entry.id) {
      if (this.seenIds.has(entry.id)) {
        this.deduplicatedCount += 1;
        return false;
      }
      this.seenIds.add(entry.id);
    }
    this.entries.push(normalizeDetailedUsage(entry));
    return true;
  }

  ingestJsonlContent(
    content: string,
    defaults?: { providerId?: string; modelId?: string },
  ): number {
    let added = 0;
    const lines = content.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.length === 0) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const extracted = extractUsageFromJsonlRecord(parsed);
      if (!extracted) {
        continue;
      }
      const merged: DetailedTokenUsage = {
        ...extracted,
        providerId: extracted.providerId ?? defaults?.providerId,
        modelId: extracted.modelId ?? defaults?.modelId,
      };
      if (this.addDetailedUsage(merged)) {
        added += 1;
      }
    }
    return added;
  }

  ingestJsonlFiles(
    filePaths: readonly string[],
    defaults?: { providerId?: string; modelId?: string },
  ): number {
    let added = 0;
    for (const filePath of filePaths) {
      if (!fs.existsSync(filePath)) {
        continue;
      }
      try {
        const content = fs.readFileSync(filePath, "utf8");
        added += this.ingestJsonlContent(content, defaults);
      } catch {
        // Ignore unreadable local files gracefully.
      }
    }
    return added;
  }

  getReport(): AggregatedUsageReport {
    let uncachedInputTokens = 0;
    let cachedInputTokens = 0;
    let cacheCreationTokens = 0;
    let outputTokens = 0;
    let reasoningTokens = 0;

    const byProvider: Record<string, UsageBucket> = {};
    const byModel: Record<string, UsageBucket> = {};

    for (const entry of this.entries) {
      uncachedInputTokens += entry.uncachedInputTokens;
      cachedInputTokens += entry.cachedInputTokens;
      cacheCreationTokens += entry.cacheCreationTokens;
      // Strictly never add reasoningTokens on top of outputTokens
      outputTokens += entry.outputTokens;
      reasoningTokens += entry.reasoningTokens;

      const entryInput =
        entry.uncachedInputTokens + entry.cachedInputTokens + entry.cacheCreationTokens;

      if (entry.providerId) {
        const bucket = byProvider[entry.providerId] ?? {
          runs: 0,
          inputTokens: 0,
          outputTokens: 0,
        };
        bucket.runs += 1;
        bucket.inputTokens += entryInput;
        bucket.outputTokens += entry.outputTokens;
        byProvider[entry.providerId] = bucket;
      }

      if (entry.modelId) {
        const bucket = byModel[entry.modelId] ?? {
          runs: 0,
          inputTokens: 0,
          outputTokens: 0,
        };
        bucket.runs += 1;
        bucket.inputTokens += entryInput;
        bucket.outputTokens += entry.outputTokens;
        byModel[entry.modelId] = bucket;
      }
    }

    return {
      totalEntries: this.entries.length,
      deduplicatedEntries: this.deduplicatedCount,
      uncachedInputTokens,
      cachedInputTokens,
      cacheCreationTokens,
      totalInputTokens: uncachedInputTokens + cachedInputTokens + cacheCreationTokens,
      outputTokens,
      reasoningTokens,
      byProvider,
      byModel,
    };
  }

  toSnapshot(
    windowDays = 30,
    now: () => string = () => new Date().toISOString(),
  ): LocalUsageSnapshot {
    const report = this.getReport();
    return {
      capturedAt: now(),
      windowDays,
      totalRuns: report.totalEntries,
      totalInputTokens: report.totalInputTokens,
      totalOutputTokens: report.outputTokens,
      totalCacheReadTokens: report.cachedInputTokens,
      totalCacheWriteTokens: report.cacheCreationTokens,
      byProvider: report.byProvider,
      byModel: report.byModel,
    };
  }
}
