export {
  buildCleanProviderEnv,
  expandLeadingTilde,
  safeKillProcessGroup,
  sanitizeProviderError,
  STRIPPED_HOST_ENV_VARS,
  type BuildCleanProviderEnvOptions,
  type KillFn,
  type ProviderErrorCode,
  type SanitizedProviderError,
} from "./env-hygiene.js";

export {
  BUNDLED_MODEL_CATALOG,
  DEFAULT_MODEL_SENTINEL,
  LocalModelCatalog,
  normalizeModelSelection,
  type CatalogModelEntry,
  type LocalModelCatalogOptions,
  type OverrideLoadResult,
  type ReasoningEffortLevel,
} from "./catalog.js";

export {
  planSelectionTransition,
  toPermissionMode,
  toRuntimeMode,
  type AnyPermissionMode,
  type ExtendedProviderCapabilities,
  type PlanSelectionTransitionOptions,
  type RuntimeMode,
  type RuntimePolicyKind,
  type SelectionState,
  type SelectionTransitionPlan,
  type TransitionAction,
} from "./transition.js";

export {
  buildPortableHandoff,
  calculateHandoffBudgetBytes,
  DEFAULT_HANDOFF_CAP_BYTES,
  DEFAULT_PESSIMISTIC_BYTES_PER_TOKEN,
  DEFAULT_WORK_RESERVE_RATIO,
  MAX_WORK_RESERVE_RATIO,
  MIN_WORK_RESERVE_RATIO,
  type PortableHandoffOptions,
  type PortableHandoffResult,
} from "./handoff.js";

export {
  LocalUsageReader,
  type AggregatedUsageReport,
  type DetailedTokenUsage,
} from "./usage.js";

export {
  probeCliVersion,
  type ChildProcessLike,
  type SpawnFn,
} from "./adapters/subprocess.js";

export {
  buildClaudeCodeArgs,
  ClaudeCodeAdapter,
  resolveClaudeNativePermissionMode,
  type ClaudeCodeAdapterOptions,
  type ClaudeNativePermissionMode,
} from "./adapters/claude-code.js";

export {
  CodexAdapter,
  type CodexAdapterOptions,
  type CodexSessionRuntime,
} from "./adapters/codex.js";

export {
  evaluateClientBoundaryApproval,
  LocalAcpAdapter,
  MAX_CLIENT_BOUNDARY_PATHS,
  type ClientBoundaryApprovalRequest,
  type ClientBoundaryDecision,
  type ClientBoundaryOperation,
  type EvaluateClientBoundaryOptions,
  type LocalAcpAdapterOptions,
} from "./adapters/local-acp.js";

export {
  MockProviderAdapter,
  type MockProviderAdapterOptions,
  type MockProviderBehavior,
} from "./adapters/mock.js";

export {
  ProviderRegistry,
  type EffectiveRuntimeModeResolution,
  type ProviderRegistryOptions,
  type RegisteredProviderAdapter,
  type ResolvedProvider,
} from "./registry.js";
