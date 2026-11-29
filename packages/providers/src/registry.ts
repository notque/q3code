import type {
  ModelDescriptor,
  ProviderAdapter,
  ProviderAvailability,
  ProviderDriverKind,
  ProviderHealthEntry,
  ProviderInstanceConfig,
  ProviderSessionRuntime,
} from "@q3code/contracts";
import { ClaudeCodeAdapter } from "./adapters/claude-code.js";
import { CodexAdapter } from "./adapters/codex.js";
import { LocalAcpAdapter } from "./adapters/local-acp.js";
import { MockProviderAdapter } from "./adapters/mock.js";
import { LocalModelCatalog } from "./catalog.js";
import {
  type AnyPermissionMode,
  type ExtendedProviderCapabilities,
  type RuntimeMode,
  toRuntimeMode,
} from "./transition.js";

export interface RegisteredProviderAdapter extends ProviderAdapter {
  readonly capabilities: ExtendedProviderCapabilities;
}

export interface ResolvedProvider {
  config: ProviderInstanceConfig;
  adapter: RegisteredProviderAdapter;
}

export interface EffectiveRuntimeModeResolution {
  mode: RuntimeMode;
  fellBack: boolean;
  reason?: string;
}

export interface ProviderRegistryOptions {
  catalog?: LocalModelCatalog;
  adapters?: readonly RegisteredProviderAdapter[];
  getUid?: () => number | undefined;
}

/**
 * Registry managing local provider instances keyed strictly by `instanceId`.
 * Runs passive availability probes, resolves adapters, and enforces native
 * permission fallback (`unoffered -> "supervised"`).
 */
export class ProviderRegistry {
  private readonly catalog: LocalModelCatalog;
  private readonly getUid: () => number | undefined;
  private readonly adapters = new Map<ProviderDriverKind, RegisteredProviderAdapter>();
  private readonly instances = new Map<string, ProviderInstanceConfig>();

  constructor(options?: ProviderRegistryOptions) {
    this.catalog = options?.catalog ?? new LocalModelCatalog();
    this.getUid = options?.getUid ?? (() => process.getuid?.());

    const initialAdapters: readonly RegisteredProviderAdapter[] = options?.adapters ?? [
      new ClaudeCodeAdapter({ catalog: this.catalog, getUid: this.getUid }),
      new CodexAdapter({ catalog: this.catalog }),
      new LocalAcpAdapter({ catalog: this.catalog }),
      new MockProviderAdapter({ catalog: this.catalog }),
    ];

    for (const adapter of initialAdapters) {
      this.adapters.set(adapter.driver, adapter);
    }
  }

  registerAdapter(adapter: RegisteredProviderAdapter): void {
    this.adapters.set(adapter.driver, adapter);
  }

  getAdapterByDriver(driver: ProviderDriverKind): RegisteredProviderAdapter | undefined {
    return this.adapters.get(driver);
  }

  registerInstance(config: ProviderInstanceConfig): void {
    if (!config.id || config.id.trim().length === 0) {
      throw new Error("Provider instance config requires a non-empty id.");
    }
    this.instances.set(config.id, { ...config });
  }

  removeInstance(instanceId: string): boolean {
    return this.instances.delete(instanceId);
  }

  getInstance(instanceId: string): ProviderInstanceConfig | undefined {
    const found = this.instances.get(instanceId);
    return found ? { ...found } : undefined;
  }

  listInstances(): ProviderInstanceConfig[] {
    return Array.from(this.instances.values(), (cfg) => ({ ...cfg }));
  }

  resolveAdapter(instanceId: string): ResolvedProvider {
    const config = this.instances.get(instanceId);
    if (!config) {
      throw new Error(`Unknown provider instanceId: "${instanceId}".`);
    }
    const adapter = this.adapters.get(config.driver);
    if (!adapter) {
      throw new Error(`No adapter registered for driver "${config.driver}".`);
    }
    return { config: { ...config }, adapter };
  }

  /**
   * Enforces native permission fallback: if the requested runtime mode is not
   * offered by the provider instance (or is disallowed in the current environment,
   * such as `full-access` on `claude-code` as root), falls back to `"supervised"`.
   */
  resolveEffectiveRuntimeMode(
    instanceId: string,
    requestedMode: AnyPermissionMode,
  ): EffectiveRuntimeModeResolution {
    const { config, adapter } = this.resolveAdapter(instanceId);
    const normalized = toRuntimeMode(requestedMode);
    const offered = adapter.capabilities.offeredRuntimeModes;

    if (offered && !offered.includes(normalized)) {
      return {
        mode: "supervised",
        fellBack: true,
        reason: `Mode "${normalized}" is not offered by driver "${config.driver}"; falling back to "supervised".`,
      };
    }

    if (config.driver === "claude-code" && normalized === "full-access" && this.getUid() === 0) {
      return {
        mode: "supervised",
        fellBack: true,
        reason:
          'Mode "full-access" (bypassPermissions) is refused as root; falling back to "supervised".',
      };
    }

    return { mode: normalized, fellBack: false };
  }

  async probeInstance(instanceId: string): Promise<ProviderAvailability> {
    const { config, adapter } = this.resolveAdapter(instanceId);
    if (!config.enabled) {
      return { available: false, reason: "Provider instance is disabled." };
    }
    return adapter.checkAvailability(config);
  }

  async probeAll(): Promise<ProviderHealthEntry[]> {
    const entries = await Promise.all(
      this.listInstances().map(async (config): Promise<ProviderHealthEntry> => {
        if (!config.enabled) {
          return {
            id: config.id,
            driver: config.driver,
            available: false,
            reason: "Provider instance is disabled.",
          };
        }
        const adapter = this.adapters.get(config.driver);
        if (!adapter) {
          return {
            id: config.id,
            driver: config.driver,
            available: false,
            reason: `No adapter registered for driver "${config.driver}".`,
          };
        }
        const availability = await adapter.checkAvailability(config);
        return {
          id: config.id,
          driver: config.driver,
          available: availability.available,
          version: availability.version,
          reason: availability.reason,
        };
      }),
    );
    return entries;
  }

  async listModels(instanceId: string): Promise<ModelDescriptor[]> {
    const { config, adapter } = this.resolveAdapter(instanceId);
    return adapter.listModels(config);
  }

  async createSession(instanceId: string, cwd: string): Promise<ProviderSessionRuntime> {
    const { config, adapter } = this.resolveAdapter(instanceId);
    if (!config.enabled) {
      throw new Error(`Provider instance "${instanceId}" is disabled.`);
    }
    return adapter.createSession(config, cwd);
  }
}
