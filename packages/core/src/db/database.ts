import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
  ApprovedCommand,
  Checkpoint,
  CheckpointStatus,
  LocalUsageSnapshot,
  Project,
  ResponseCapability,
  Run,
  RunAttempt,
  RunStatus,
  RuntimeRequest,
  RuntimeRequestKind,
  RuntimeRequestOption,
  RuntimeRequestResolution,
  RuntimeRequestStatus,
  SubagentRecord,
  Thread,
  ThreadStatus,
  TokenUsage,
  TurnItem,
  TurnItemKind,
  UsageBucket,
} from "@q3code/contracts";
import type { PermissionMode } from "@q3code/contracts";

export class DatabaseCorruptError extends Error {
  readonly dbPath: string;
  readonly code = "SQLITE_CORRUPT";

  constructor(dbPath: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "DatabaseCorruptError";
    this.dbPath = dbPath;
  }
}

export interface QuarantineResult {
  quarantinedFiles: string[];
  quarantineDir: string;
  timestamp: string;
}

export interface RunOrchestrationRecord {
  run: Run;
  prompt?: string;
  providerTurnId?: string;
  checkpointPending: boolean;
  checkpointBaseSha?: string;
  startedModes?: StartedModesSnapshot;
}

export interface StartedModesSnapshot {
  permissionMode: PermissionMode;
  modelId?: string;
  providerInstanceId: string;
}

export interface CheckpointRecord extends Checkpoint {
  ordinal: number;
  refName?: string;
  headSha?: string;
  scopeHash?: string;
}

export interface ActivePidRecord {
  pid: number;
  kind: string;
  threadId?: string;
  sessionId?: string;
  cwd?: string;
  startedAt: string;
}

export interface DatabaseOptions {
  busyTimeoutMs?: number;
  journalSizeLimitBytes?: number;
  runQuickCheck?: boolean;
}

const DEFAULT_BUSY_TIMEOUT_MS = 5000;
const DEFAULT_JOURNAL_SIZE_LIMIT_BYTES = 134_217_728; // 128 MiB

function isSqliteCorruptError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const record = err as Error & {
    errcode?: number;
    errstr?: string;
    code?: string;
  };
  const haystack = `${record.message} ${record.errstr ?? ""} ${record.code ?? ""}`.toLowerCase();
  if (
    record.errcode === 11 || // SQLITE_CORRUPT
    record.errcode === 26 || // SQLITE_NOTADB
    haystack.includes("sqlite_corrupt") ||
    haystack.includes("sqlite_notadb") ||
    haystack.includes("database disk image is malformed") ||
    haystack.includes("file is not a database") ||
    haystack.includes("not a database")
  ) {
    return true;
  }
  return false;
}

async function moveFileSafe(src: string, dst: string): Promise<boolean> {
  try {
    await fs.access(src, fsConstants.F_OK);
  } catch {
    return false;
  }
  try {
    await fs.rename(src, dst);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EXDEV") {
      await fs.copyFile(src, dst);
      await fs.unlink(src);
    } else {
      throw err;
    }
  }
  return true;
}

export async function quarantineCorruptDatabase(
  dbPath: string,
  quarantineBaseDir?: string,
): Promise<QuarantineResult> {
  const resolvedDbPath = path.resolve(dbPath);
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const baseDir = quarantineBaseDir
    ? path.resolve(quarantineBaseDir)
    : path.join(path.dirname(resolvedDbPath), "quarantine");
  const quarantineDir = path.join(baseDir, `corrupt-${timestamp}-${randomUUID().slice(0, 8)}`);
  await fs.mkdir(quarantineDir, { recursive: true, mode: 0o700 });

  const baseName = path.basename(resolvedDbPath);
  const candidates = [
    { src: resolvedDbPath, dst: path.join(quarantineDir, baseName) },
    {
      src: `${resolvedDbPath}-wal`,
      dst: path.join(quarantineDir, `${baseName}-wal`),
    },
    {
      src: `${resolvedDbPath}-shm`,
      dst: path.join(quarantineDir, `${baseName}-shm`),
    },
  ];

  const quarantinedFiles: string[] = [];
  for (const candidate of candidates) {
    const moved = await moveFileSafe(candidate.src, candidate.dst);
    if (moved) {
      quarantinedFiles.push(candidate.dst);
    }
  }

  return {
    quarantinedFiles,
    quarantineDir,
    timestamp,
  };
}

function safeJsonParse<T>(raw: string | null | undefined): T | undefined {
  if (!raw) {
    return undefined;
  }
  return JSON.parse(raw) as T;
}

function safeJsonStringify(value: unknown): string | null {
  if (value === undefined) {
    return null;
  }
  return JSON.stringify(value);
}

const MIGRATION_001_SQL = `
CREATE TABLE IF NOT EXISTS projects (
	id TEXT PRIMARY KEY,
	name TEXT NOT NULL,
	root_path TEXT NOT NULL UNIQUE,
	default_branch TEXT NOT NULL DEFAULT 'main',
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	archived_at TEXT,
	metadata_json TEXT
);

CREATE TABLE IF NOT EXISTS threads (
	id TEXT PRIMARY KEY,
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	title TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'idle',
	provider_instance_id TEXT NOT NULL,
	model_id TEXT,
	permission_mode TEXT NOT NULL DEFAULT 'ask',
	worktree_path TEXT,
	branch_name TEXT,
	base_commit TEXT,
	active_run_id TEXT,
	queue_held INTEGER NOT NULL DEFAULT 0,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	archived_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_threads_project_id ON threads(project_id);

CREATE TABLE IF NOT EXISTS runs (
	id TEXT PRIMARY KEY,
	thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
	status TEXT NOT NULL,
	provider_instance_id TEXT NOT NULL,
	model_id TEXT,
	prompt TEXT,
	provider_turn_id TEXT,
	checkpoint_pending INTEGER NOT NULL DEFAULT 0,
	checkpoint_base_sha TEXT,
	started_modes_json TEXT,
	started_at TEXT NOT NULL,
	finished_at TEXT,
	error TEXT,
	attempt_count INTEGER NOT NULL DEFAULT 0,
	active_attempt_id TEXT,
	token_usage_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_runs_thread_id ON runs(thread_id);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);

CREATE TABLE IF NOT EXISTS run_attempts (
	id TEXT PRIMARY KEY,
	run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
	attempt_number INTEGER NOT NULL,
	status TEXT NOT NULL,
	provider_session_id TEXT,
	provider_turn_id TEXT,
	started_modes_json TEXT,
	started_at TEXT NOT NULL,
	finished_at TEXT,
	exit_code INTEGER,
	error TEXT
);
CREATE INDEX IF NOT EXISTS idx_run_attempts_run_id ON run_attempts(run_id);

CREATE TABLE IF NOT EXISTS turn_items (
	id TEXT PRIMARY KEY,
	run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
	thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
	sequence INTEGER NOT NULL,
	kind TEXT NOT NULL,
	role TEXT,
	text TEXT,
	tool_name TEXT,
	tool_call_id TEXT,
	tool_input_json TEXT,
	tool_output_json TEXT,
	is_error INTEGER,
	diff_paths_json TEXT,
	created_at TEXT NOT NULL,
	updated_at TEXT,
	metadata_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_turn_items_thread_seq ON turn_items(thread_id, sequence);
CREATE INDEX IF NOT EXISTS idx_turn_items_run_id ON turn_items(run_id);

CREATE TABLE IF NOT EXISTS runtime_requests (
	id TEXT PRIMARY KEY,
	run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
	thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
	kind TEXT NOT NULL,
	title TEXT NOT NULL,
	description TEXT,
	command TEXT,
	cwd TEXT,
	file_path TEXT,
	sha256 TEXT,
	options_json TEXT,
	capability_json TEXT NOT NULL,
	response_capability_mode TEXT NOT NULL DEFAULT 'live',
	status TEXT NOT NULL DEFAULT 'pending',
	created_at TEXT NOT NULL,
	resolved_at TEXT,
	response_payload_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_runtime_requests_thread_id ON runtime_requests(thread_id);
CREATE INDEX IF NOT EXISTS idx_runtime_requests_status ON runtime_requests(status);

CREATE TABLE IF NOT EXISTS checkpoints (
	id TEXT PRIMARY KEY,
	thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
	run_id TEXT REFERENCES runs(id) ON DELETE SET NULL,
	ordinal INTEGER NOT NULL DEFAULT 0,
	ref_name TEXT,
	head_sha TEXT,
	scope_hash TEXT,
	label TEXT NOT NULL,
	commit_sha TEXT NOT NULL,
	tree_sha TEXT,
	status TEXT NOT NULL DEFAULT 'active',
	created_at TEXT NOT NULL,
	restored_at TEXT,
	summary TEXT
);
CREATE INDEX IF NOT EXISTS idx_checkpoints_thread_ordinal ON checkpoints(thread_id, ordinal);

CREATE TABLE IF NOT EXISTS subagents (
	id TEXT PRIMARY KEY,
	parent_thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
	parent_run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
	child_thread_id TEXT,
	workspace_path TEXT,
	role TEXT NOT NULL,
	status TEXT NOT NULL,
	model_id TEXT,
	prompt_summary TEXT,
	started_at TEXT NOT NULL,
	finished_at TEXT,
	result_summary TEXT
);
CREATE INDEX IF NOT EXISTS idx_subagents_parent_thread ON subagents(parent_thread_id);

CREATE TABLE IF NOT EXISTS approved_commands (
	id TEXT PRIMARY KEY,
	project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
	pattern TEXT NOT NULL,
	sha256 TEXT,
	scope TEXT NOT NULL,
	approved_at TEXT NOT NULL,
	approved_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_approved_commands_lookup ON approved_commands(project_id, pattern);

CREATE TABLE IF NOT EXISTS active_pids (
	pid INTEGER PRIMARY KEY,
	kind TEXT NOT NULL,
	thread_id TEXT,
	session_id TEXT,
	cwd TEXT,
	started_at TEXT NOT NULL
);
`;

export class Q3Database {
  readonly dbPath: string;
  private readonly db: DatabaseSync;
  private transactionDepth = 0;
  private closed = false;

  constructor(dbPath: string, options: DatabaseOptions = {}) {
    this.dbPath = dbPath;
    const busyTimeout = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
    const journalSizeLimit = options.journalSizeLimitBytes ?? DEFAULT_JOURNAL_SIZE_LIMIT_BYTES;

    try {
      this.db = new DatabaseSync(dbPath);
    } catch (err) {
      if (isSqliteCorruptError(err)) {
        throw new DatabaseCorruptError(
          dbPath,
          `SQLite database at ${dbPath} is corrupt or not a database`,
          { cause: err },
        );
      }
      throw err;
    }

    try {
      this.applyHardenedPragmas(busyTimeout, journalSizeLimit, options.runQuickCheck ?? true);
      this.runMigrations();
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // ignore close error during failed open
      }
      if (err instanceof DatabaseCorruptError) {
        throw err;
      }
      if (isSqliteCorruptError(err)) {
        throw new DatabaseCorruptError(
          dbPath,
          `SQLite database at ${dbPath} failed integrity or pragma initialization`,
          { cause: err },
        );
      }
      throw err;
    }
  }

  private applyHardenedPragmas(
    busyTimeout: number,
    journalSizeLimit: number,
    runQuickCheck: boolean,
  ): void {
    // Check whether this is a brand-new empty DB before creating tables so auto_vacuum takes effect
    const tableCountRow = this.db.prepare("SELECT COUNT(*) AS cnt FROM sqlite_master").get() as {
      cnt: number;
    };
    if (tableCountRow.cnt === 0) {
      this.db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
    }

    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(busyTimeout))};`);
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA checkpoint_fullfsync = ON;");
    this.db.exec(`PRAGMA journal_size_limit = ${Math.max(0, Math.floor(journalSizeLimit))};`);
    this.db.exec("PRAGMA temp_store = MEMORY;");

    if (runQuickCheck) {
      const qc = this.db.prepare("PRAGMA quick_check(1)").get() as
        | { quick_check?: string }
        | undefined;
      const result = qc?.quick_check;
      if (result !== undefined && result.toLowerCase() !== "ok") {
        throw new DatabaseCorruptError(
          this.dbPath,
          `SQLite quick_check failed for ${this.dbPath}: ${result}`,
        );
      }
    }
  }

  private runMigrations(): void {
    this.transaction(() => {
      this.db.exec(`
				CREATE TABLE IF NOT EXISTS schema_migrations (
					version TEXT PRIMARY KEY,
					applied_at TEXT NOT NULL
				);
			`);

      const applied = this.db
        .prepare("SELECT version FROM schema_migrations WHERE version = ?")
        .get("001_initial") as { version: string } | undefined;

      if (!applied) {
        this.db.exec(MIGRATION_001_SQL);
        this.db
          .prepare("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
          .run("001_initial", new Date().toISOString());
      }
    });
  }

  /**
   * Executes `fn` inside an atomic `BEGIN IMMEDIATE` transaction (or SAVEPOINT if nested).
   */
  transaction<T>(fn: () => T): T {
    if (this.transactionDepth === 0) {
      this.db.exec("BEGIN IMMEDIATE");
      this.transactionDepth = 1;
      try {
        const result = fn();
        this.db.exec("COMMIT");
        return result;
      } catch (err) {
        try {
          this.db.exec("ROLLBACK");
        } catch {
          // ignore rollback errors when already rolled back
        }
        throw err;
      } finally {
        this.transactionDepth = 0;
      }
    }

    const sp = `q3_sp_${this.transactionDepth}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    this.transactionDepth += 1;
    try {
      const result = fn();
      this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      return result;
    } catch (err) {
      try {
        this.db.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.db.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        // ignore
      }
      throw err;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  getPragma(name: string): unknown {
    if (!/^[a-z_]+$/i.test(name)) {
      throw new Error(`Invalid pragma name: ${name}`);
    }
    const row = this.db.prepare(`PRAGMA ${name}`).get() as Record<string, unknown> | undefined;
    if (!row) {
      return undefined;
    }
    const values = Object.values(row);
    return values[0];
  }

  close(): void {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }

  // =========================================================================
  // Projects
  // =========================================================================

  createProject(input: {
    id?: string;
    name: string;
    rootPath: string;
    defaultBranch?: string;
    metadata?: Record<string, unknown>;
  }): Project {
    const now = new Date().toISOString();
    const project: Project = {
      id: input.id ?? randomUUID(),
      name: input.name,
      rootPath: input.rootPath,
      defaultBranch: input.defaultBranch ?? "main",
      createdAt: now,
      updatedAt: now,
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    };

    this.db
      .prepare(
        `INSERT INTO projects (id, name, root_path, default_branch, created_at, updated_at, archived_at, metadata_json)
				 VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        project.id,
        project.name,
        project.rootPath,
        project.defaultBranch,
        project.createdAt,
        project.updatedAt,
        safeJsonStringify(project.metadata),
      );

    return project;
  }

  getProject(id: string): Project | undefined {
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapProject(row) : undefined;
  }

  getProjectByRootPath(rootPath: string): Project | undefined {
    const row = this.db.prepare("SELECT * FROM projects WHERE root_path = ?").get(rootPath) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapProject(row) : undefined;
  }

  listProjects(includeArchived = false): Project[] {
    const sql = includeArchived
      ? "SELECT * FROM projects ORDER BY updated_at DESC"
      : "SELECT * FROM projects WHERE archived_at IS NULL ORDER BY updated_at DESC";
    const rows = this.db.prepare(sql).all() as Record<string, unknown>[];
    return rows.map((r) => this.mapProject(r));
  }

  updateProject(
    id: string,
    patch: Partial<Pick<Project, "name" | "defaultBranch" | "archivedAt" | "metadata">>,
  ): Project | undefined {
    const existing = this.getProject(id);
    if (!existing) {
      return undefined;
    }
    const updated: Project = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `UPDATE projects
				 SET name = ?, default_branch = ?, updated_at = ?, archived_at = ?, metadata_json = ?
				 WHERE id = ?`,
      )
      .run(
        updated.name,
        updated.defaultBranch,
        updated.updatedAt,
        updated.archivedAt ?? null,
        safeJsonStringify(updated.metadata),
        id,
      );
    return updated;
  }

  deleteProject(id: string): boolean {
    const res = this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  private mapProject(row: Record<string, unknown>): Project {
    const project: Project = {
      id: String(row.id),
      name: String(row.name),
      rootPath: String(row.root_path),
      defaultBranch: String(row.default_branch),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
    if (row.archived_at != null) {
      project.archivedAt = String(row.archived_at);
    }
    const meta = safeJsonParse<Record<string, unknown>>(row.metadata_json as string | null);
    if (meta !== undefined) {
      project.metadata = meta;
    }
    return project;
  }

  // =========================================================================
  // Threads
  // =========================================================================

  createThread(input: {
    id?: string;
    projectId: string;
    title: string;
    status?: ThreadStatus;
    providerInstanceId: string;
    modelId?: string;
    permissionMode?: PermissionMode;
    worktreePath?: string;
    branchName?: string;
    baseCommit?: string;
  }): Thread {
    const now = new Date().toISOString();
    const thread: Thread = {
      id: input.id ?? randomUUID(),
      projectId: input.projectId,
      title: input.title,
      status: input.status ?? "idle",
      providerInstanceId: input.providerInstanceId,
      permissionMode: input.permissionMode ?? "ask",
      createdAt: now,
      updatedAt: now,
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
      ...(input.branchName !== undefined ? { branchName: input.branchName } : {}),
      ...(input.baseCommit !== undefined ? { baseCommit: input.baseCommit } : {}),
    };

    this.db
      .prepare(
        `INSERT INTO threads (
					id, project_id, title, status, provider_instance_id, model_id,
					permission_mode, worktree_path, branch_name, base_commit,
					active_run_id, queue_held, created_at, updated_at, archived_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 0, ?, ?, NULL)`,
      )
      .run(
        thread.id,
        thread.projectId,
        thread.title,
        thread.status,
        thread.providerInstanceId,
        thread.modelId ?? null,
        thread.permissionMode,
        thread.worktreePath ?? null,
        thread.branchName ?? null,
        thread.baseCommit ?? null,
        thread.createdAt,
        thread.updatedAt,
      );

    return thread;
  }

  getThread(id: string): Thread | undefined {
    const row = this.db.prepare("SELECT * FROM threads WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapThread(row) : undefined;
  }

  listThreads(projectId?: string, includeArchived = false): Thread[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (projectId !== undefined) {
      conditions.push("project_id = ?");
      params.push(projectId);
    }
    if (!includeArchived) {
      conditions.push("archived_at IS NULL");
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM threads ${where} ORDER BY updated_at DESC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.mapThread(r));
  }

  updateThread(
    id: string,
    patch: Partial<
      Pick<
        Thread,
        | "title"
        | "status"
        | "providerInstanceId"
        | "modelId"
        | "permissionMode"
        | "worktreePath"
        | "branchName"
        | "baseCommit"
        | "activeRunId"
        | "archivedAt"
      >
    > & { activeRunId?: string | undefined },
  ): Thread | undefined {
    const existing = this.getThread(id);
    if (!existing) {
      return undefined;
    }
    const updated: Thread = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    if ("activeRunId" in patch && patch.activeRunId === undefined) {
      updated.activeRunId = undefined;
    }

    this.db
      .prepare(
        `UPDATE threads
				 SET title = ?, status = ?, provider_instance_id = ?, model_id = ?,
				     permission_mode = ?, worktree_path = ?, branch_name = ?, base_commit = ?,
				     active_run_id = ?, updated_at = ?, archived_at = ?
				 WHERE id = ?`,
      )
      .run(
        updated.title,
        updated.status,
        updated.providerInstanceId,
        updated.modelId ?? null,
        updated.permissionMode,
        updated.worktreePath ?? null,
        updated.branchName ?? null,
        updated.baseCommit ?? null,
        updated.activeRunId ?? null,
        updated.updatedAt,
        updated.archivedAt ?? null,
        id,
      );
    return updated;
  }

  setThreadQueueHeld(threadId: string, held: boolean): void {
    this.db
      .prepare("UPDATE threads SET queue_held = ?, updated_at = ? WHERE id = ?")
      .run(held ? 1 : 0, new Date().toISOString(), threadId);
  }

  isThreadQueueHeld(threadId: string): boolean {
    const row = this.db.prepare("SELECT queue_held FROM threads WHERE id = ?").get(threadId) as
      | { queue_held: number }
      | undefined;
    return Boolean(row?.queue_held);
  }

  deleteThread(id: string): boolean {
    const res = this.db.prepare("DELETE FROM threads WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  private mapThread(row: Record<string, unknown>): Thread {
    const thread: Thread = {
      id: String(row.id),
      projectId: String(row.project_id),
      title: String(row.title),
      status: String(row.status) as ThreadStatus,
      providerInstanceId: String(row.provider_instance_id),
      permissionMode: String(row.permission_mode) as PermissionMode,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
    if (row.model_id != null) thread.modelId = String(row.model_id);
    if (row.worktree_path != null) thread.worktreePath = String(row.worktree_path);
    if (row.branch_name != null) thread.branchName = String(row.branch_name);
    if (row.base_commit != null) thread.baseCommit = String(row.base_commit);
    if (row.active_run_id != null) thread.activeRunId = String(row.active_run_id);
    if (row.archived_at != null) thread.archivedAt = String(row.archived_at);
    return thread;
  }

  // =========================================================================
  // Runs
  // =========================================================================

  createRun(input: {
    id?: string;
    threadId: string;
    status?: RunStatus;
    providerInstanceId: string;
    modelId?: string;
    prompt?: string;
    providerTurnId?: string;
    checkpointPending?: boolean;
    checkpointBaseSha?: string;
    startedModes?: StartedModesSnapshot;
  }): Run {
    const now = new Date().toISOString();
    const run: Run = {
      id: input.id ?? randomUUID(),
      threadId: input.threadId,
      status: input.status ?? "queued",
      providerInstanceId: input.providerInstanceId,
      startedAt: now,
      attemptCount: 0,
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
    };

    this.db
      .prepare(
        `INSERT INTO runs (
					id, thread_id, status, provider_instance_id, model_id, prompt,
					provider_turn_id, checkpoint_pending, checkpoint_base_sha,
					started_modes_json, started_at, finished_at, error, attempt_count,
					active_attempt_id, token_usage_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, NULL, NULL)`,
      )
      .run(
        run.id,
        run.threadId,
        run.status,
        run.providerInstanceId,
        run.modelId ?? null,
        input.prompt ?? null,
        input.providerTurnId ?? null,
        input.checkpointPending ? 1 : 0,
        input.checkpointBaseSha ?? null,
        safeJsonStringify(input.startedModes),
        run.startedAt,
      );

    return run;
  }

  getRun(id: string): Run | undefined {
    const row = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRun(row) : undefined;
  }

  getRunOrchestrationRecord(id: string): RunOrchestrationRecord | undefined {
    const row = this.db.prepare("SELECT * FROM runs WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRunOrchestrationRecord(row) : undefined;
  }

  listRuns(threadId: string): Run[] {
    const rows = this.db
      .prepare("SELECT * FROM runs WHERE thread_id = ? ORDER BY started_at ASC")
      .all(threadId) as Record<string, unknown>[];
    return rows.map((r) => this.mapRun(r));
  }

  listRunsByStatus(statuses: RunStatus[]): RunOrchestrationRecord[] {
    if (statuses.length === 0) {
      return [];
    }
    const placeholders = statuses.map(() => "?").join(", ");
    const rows = this.db
      .prepare(`SELECT * FROM runs WHERE status IN (${placeholders}) ORDER BY started_at ASC`)
      .all(...statuses) as Record<string, unknown>[];
    return rows.map((r) => this.mapRunOrchestrationRecord(r));
  }

  listPendingCheckpointRuns(): RunOrchestrationRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM runs WHERE checkpoint_pending = 1 ORDER BY started_at ASC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => this.mapRunOrchestrationRecord(r));
  }

  updateRun(
    id: string,
    patch: Partial<
      Pick<
        Run,
        | "status"
        | "modelId"
        | "finishedAt"
        | "error"
        | "attemptCount"
        | "activeAttemptId"
        | "tokenUsage"
      >
    > & {
      providerTurnId?: string | null;
      checkpointPending?: boolean;
      checkpointBaseSha?: string | null;
      startedModes?: StartedModesSnapshot;
    },
  ): Run | undefined {
    const existing = this.getRunOrchestrationRecord(id);
    if (!existing) {
      return undefined;
    }
    const mergedRun: Run = {
      ...existing.run,
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.modelId !== undefined ? { modelId: patch.modelId } : {}),
      ...(patch.finishedAt !== undefined ? { finishedAt: patch.finishedAt } : {}),
      ...(patch.error !== undefined ? { error: patch.error } : {}),
      ...(patch.attemptCount !== undefined ? { attemptCount: patch.attemptCount } : {}),
      ...(patch.activeAttemptId !== undefined ? { activeAttemptId: patch.activeAttemptId } : {}),
      ...(patch.tokenUsage !== undefined ? { tokenUsage: patch.tokenUsage } : {}),
    };
    const providerTurnId =
      patch.providerTurnId === undefined ? (existing.providerTurnId ?? null) : patch.providerTurnId;
    const checkpointPending =
      patch.checkpointPending === undefined ? existing.checkpointPending : patch.checkpointPending;
    const checkpointBaseSha =
      patch.checkpointBaseSha === undefined
        ? (existing.checkpointBaseSha ?? null)
        : patch.checkpointBaseSha;
    const startedModes =
      patch.startedModes === undefined ? existing.startedModes : patch.startedModes;

    this.db
      .prepare(
        `UPDATE runs
				 SET status = ?, model_id = ?, finished_at = ?, error = ?,
				     attempt_count = ?, active_attempt_id = ?, token_usage_json = ?,
				     provider_turn_id = ?, checkpoint_pending = ?, checkpoint_base_sha = ?,
				     started_modes_json = ?
				 WHERE id = ?`,
      )
      .run(
        mergedRun.status,
        mergedRun.modelId ?? null,
        mergedRun.finishedAt ?? null,
        mergedRun.error ?? null,
        mergedRun.attemptCount,
        mergedRun.activeAttemptId ?? null,
        safeJsonStringify(mergedRun.tokenUsage),
        providerTurnId,
        checkpointPending ? 1 : 0,
        checkpointBaseSha,
        safeJsonStringify(startedModes),
        id,
      );
    return mergedRun;
  }

  deleteRun(id: string): boolean {
    const res = this.db.prepare("DELETE FROM runs WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  private mapRun(row: Record<string, unknown>): Run {
    const run: Run = {
      id: String(row.id),
      threadId: String(row.thread_id),
      status: String(row.status) as RunStatus,
      providerInstanceId: String(row.provider_instance_id),
      startedAt: String(row.started_at),
      attemptCount: Number(row.attempt_count),
    };
    if (row.model_id != null) run.modelId = String(row.model_id);
    if (row.finished_at != null) run.finishedAt = String(row.finished_at);
    if (row.error != null) run.error = String(row.error);
    if (row.active_attempt_id != null) run.activeAttemptId = String(row.active_attempt_id);
    const usage = safeJsonParse<TokenUsage>(row.token_usage_json as string | null);
    if (usage !== undefined) run.tokenUsage = usage;
    return run;
  }

  private mapRunOrchestrationRecord(row: Record<string, unknown>): RunOrchestrationRecord {
    const record: RunOrchestrationRecord = {
      run: this.mapRun(row),
      checkpointPending: Boolean(row.checkpoint_pending),
    };
    if (row.prompt != null) record.prompt = String(row.prompt);
    if (row.provider_turn_id != null) record.providerTurnId = String(row.provider_turn_id);
    if (row.checkpoint_base_sha != null) record.checkpointBaseSha = String(row.checkpoint_base_sha);
    const modes = safeJsonParse<StartedModesSnapshot>(row.started_modes_json as string | null);
    if (modes !== undefined) record.startedModes = modes;
    return record;
  }

  // =========================================================================
  // Run Attempts
  // =========================================================================

  createRunAttempt(input: {
    id?: string;
    runId: string;
    attemptNumber: number;
    status?: RunStatus;
    providerSessionId?: string;
    providerTurnId?: string;
    startedModes?: StartedModesSnapshot;
  }): RunAttempt {
    const now = new Date().toISOString();
    const attempt: RunAttempt = {
      id: input.id ?? randomUUID(),
      runId: input.runId,
      attemptNumber: input.attemptNumber,
      status: input.status ?? "running",
      startedAt: now,
      ...(input.providerSessionId !== undefined
        ? { providerSessionId: input.providerSessionId }
        : {}),
    };

    this.db
      .prepare(
        `INSERT INTO run_attempts (
					id, run_id, attempt_number, status, provider_session_id,
					provider_turn_id, started_modes_json, started_at, finished_at, exit_code, error
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`,
      )
      .run(
        attempt.id,
        attempt.runId,
        attempt.attemptNumber,
        attempt.status,
        attempt.providerSessionId ?? null,
        input.providerTurnId ?? null,
        safeJsonStringify(input.startedModes),
        attempt.startedAt,
      );

    return attempt;
  }

  getRunAttempt(id: string): RunAttempt | undefined {
    const row = this.db.prepare("SELECT * FROM run_attempts WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRunAttempt(row) : undefined;
  }

  getRunAttemptStartedModes(id: string): StartedModesSnapshot | undefined {
    const row = this.db
      .prepare("SELECT started_modes_json FROM run_attempts WHERE id = ?")
      .get(id) as { started_modes_json: string | null } | undefined;
    return safeJsonParse<StartedModesSnapshot>(row?.started_modes_json);
  }

  listRunAttempts(runId: string): RunAttempt[] {
    const rows = this.db
      .prepare("SELECT * FROM run_attempts WHERE run_id = ? ORDER BY attempt_number ASC")
      .all(runId) as Record<string, unknown>[];
    return rows.map((r) => this.mapRunAttempt(r));
  }

  updateRunAttempt(
    id: string,
    patch: Partial<
      Pick<RunAttempt, "status" | "providerSessionId" | "finishedAt" | "exitCode" | "error">
    > & {
      providerTurnId?: string;
    },
  ): RunAttempt | undefined {
    const existing = this.getRunAttempt(id);
    if (!existing) {
      return undefined;
    }
    const updated: RunAttempt = {
      ...existing,
      ...patch,
    };
    this.db
      .prepare(
        `UPDATE run_attempts
				 SET status = ?, provider_session_id = ?, finished_at = ?, exit_code = ?, error = ?,
				     provider_turn_id = COALESCE(?, provider_turn_id)
				 WHERE id = ?`,
      )
      .run(
        updated.status,
        updated.providerSessionId ?? null,
        updated.finishedAt ?? null,
        updated.exitCode ?? null,
        updated.error ?? null,
        patch.providerTurnId ?? null,
        id,
      );
    return updated;
  }

  private mapRunAttempt(row: Record<string, unknown>): RunAttempt {
    const attempt: RunAttempt = {
      id: String(row.id),
      runId: String(row.run_id),
      attemptNumber: Number(row.attempt_number),
      status: String(row.status) as RunStatus,
      startedAt: String(row.started_at),
    };
    if (row.provider_session_id != null) {
      attempt.providerSessionId = String(row.provider_session_id);
    }
    if (row.finished_at != null) attempt.finishedAt = String(row.finished_at);
    if (row.exit_code != null) attempt.exitCode = Number(row.exit_code);
    if (row.error != null) attempt.error = String(row.error);
    return attempt;
  }

  // =========================================================================
  // Turn Items
  // =========================================================================

  createTurnItem(input: {
    id?: string;
    runId: string;
    threadId: string;
    sequence?: number;
    kind: TurnItemKind;
    role?: "user" | "assistant" | "system" | "tool";
    text?: string;
    toolName?: string;
    toolCallId?: string;
    toolInput?: unknown;
    toolOutput?: unknown;
    isError?: boolean;
    diffPaths?: string[];
    metadata?: Record<string, unknown>;
  }): TurnItem {
    const now = new Date().toISOString();
    let sequence = input.sequence;
    if (sequence === undefined) {
      const row = this.db
        .prepare("SELECT COALESCE(MAX(sequence), 0) AS max_seq FROM turn_items WHERE thread_id = ?")
        .get(input.threadId) as { max_seq: number };
      sequence = row.max_seq + 1;
    }

    const item: TurnItem = {
      id: input.id ?? randomUUID(),
      runId: input.runId,
      threadId: input.threadId,
      sequence,
      kind: input.kind,
      createdAt: now,
      ...(input.role !== undefined ? { role: input.role } : {}),
      ...(input.text !== undefined ? { text: input.text } : {}),
      ...(input.toolName !== undefined ? { toolName: input.toolName } : {}),
      ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
      ...(input.toolInput !== undefined ? { toolInput: input.toolInput } : {}),
      ...(input.toolOutput !== undefined ? { toolOutput: input.toolOutput } : {}),
      ...(input.isError !== undefined ? { isError: input.isError } : {}),
      ...(input.diffPaths !== undefined ? { diffPaths: input.diffPaths } : {}),
      ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    };

    this.db
      .prepare(
        `INSERT INTO turn_items (
					id, run_id, thread_id, sequence, kind, role, text,
					tool_name, tool_call_id, tool_input_json, tool_output_json,
					is_error, diff_paths_json, created_at, updated_at, metadata_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        item.id,
        item.runId,
        item.threadId,
        item.sequence,
        item.kind,
        item.role ?? null,
        item.text ?? null,
        item.toolName ?? null,
        item.toolCallId ?? null,
        safeJsonStringify(item.toolInput),
        safeJsonStringify(item.toolOutput),
        item.isError === undefined ? null : item.isError ? 1 : 0,
        safeJsonStringify(item.diffPaths),
        item.createdAt,
        safeJsonStringify(item.metadata),
      );

    return item;
  }

  getTurnItem(id: string): TurnItem | undefined {
    const row = this.db.prepare("SELECT * FROM turn_items WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapTurnItem(row) : undefined;
  }

  listTurnItems(threadId: string, runId?: string): TurnItem[] {
    const rows =
      runId !== undefined
        ? (this.db
            .prepare(
              "SELECT * FROM turn_items WHERE thread_id = ? AND run_id = ? ORDER BY sequence ASC",
            )
            .all(threadId, runId) as Record<string, unknown>[])
        : (this.db
            .prepare("SELECT * FROM turn_items WHERE thread_id = ? ORDER BY sequence ASC")
            .all(threadId) as Record<string, unknown>[]);
    return rows.map((r) => this.mapTurnItem(r));
  }

  updateTurnItem(
    id: string,
    patch: Partial<Pick<TurnItem, "text" | "toolOutput" | "isError" | "diffPaths" | "metadata">>,
  ): TurnItem | undefined {
    const existing = this.getTurnItem(id);
    if (!existing) {
      return undefined;
    }
    const updated: TurnItem = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.db
      .prepare(
        `UPDATE turn_items
				 SET text = ?, tool_output_json = ?, is_error = ?, diff_paths_json = ?, updated_at = ?, metadata_json = ?
				 WHERE id = ?`,
      )
      .run(
        updated.text ?? null,
        safeJsonStringify(updated.toolOutput),
        updated.isError === undefined ? null : updated.isError ? 1 : 0,
        safeJsonStringify(updated.diffPaths),
        updated.updatedAt ?? null,
        safeJsonStringify(updated.metadata),
        id,
      );
    return updated;
  }

  deleteTurnItemsAfterCreatedAt(threadId: string, createdAtIso: string): number {
    const res = this.db
      .prepare("DELETE FROM turn_items WHERE thread_id = ? AND created_at > ?")
      .run(threadId, createdAtIso);
    return Number(res.changes);
  }

  private mapTurnItem(row: Record<string, unknown>): TurnItem {
    const item: TurnItem = {
      id: String(row.id),
      runId: String(row.run_id),
      threadId: String(row.thread_id),
      sequence: Number(row.sequence),
      kind: String(row.kind) as TurnItemKind,
      createdAt: String(row.created_at),
    };
    if (row.role != null) item.role = String(row.role) as TurnItem["role"];
    if (row.text != null) item.text = String(row.text);
    if (row.tool_name != null) item.toolName = String(row.tool_name);
    if (row.tool_call_id != null) item.toolCallId = String(row.tool_call_id);
    const toolInput = safeJsonParse<unknown>(row.tool_input_json as string | null);
    if (toolInput !== undefined) item.toolInput = toolInput;
    const toolOutput = safeJsonParse<unknown>(row.tool_output_json as string | null);
    if (toolOutput !== undefined) item.toolOutput = toolOutput;
    if (row.is_error != null) item.isError = Boolean(row.is_error);
    const diffPaths = safeJsonParse<string[]>(row.diff_paths_json as string | null);
    if (diffPaths !== undefined) item.diffPaths = diffPaths;
    if (row.updated_at != null) item.updatedAt = String(row.updated_at);
    const meta = safeJsonParse<Record<string, unknown>>(row.metadata_json as string | null);
    if (meta !== undefined) item.metadata = meta;
    return item;
  }

  // =========================================================================
  // Runtime Requests
  // =========================================================================

  createRuntimeRequest(input: {
    id?: string;
    runId: string;
    threadId: string;
    kind: RuntimeRequestKind;
    title: string;
    description?: string;
    command?: string;
    cwd?: string;
    filePath?: string;
    sha256?: string;
    options?: RuntimeRequestOption[];
    capability: ResponseCapability;
    responseCapabilityMode?: "live" | "message";
  }): RuntimeRequest {
    const now = new Date().toISOString();
    const req: RuntimeRequest = {
      id: input.id ?? randomUUID(),
      runId: input.runId,
      threadId: input.threadId,
      kind: input.kind,
      title: input.title,
      capability: input.capability,
      status: "pending",
      createdAt: now,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.command !== undefined ? { command: input.command } : {}),
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      ...(input.filePath !== undefined ? { filePath: input.filePath } : {}),
      ...(input.sha256 !== undefined ? { sha256: input.sha256 } : {}),
      ...(input.options !== undefined ? { options: input.options } : {}),
    };

    this.db
      .prepare(
        `INSERT INTO runtime_requests (
					id, run_id, thread_id, kind, title, description, command, cwd,
					file_path, sha256, options_json, capability_json, response_capability_mode,
					status, created_at, resolved_at, response_payload_json
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, NULL, NULL)`,
      )
      .run(
        req.id,
        req.runId,
        req.threadId,
        req.kind,
        req.title,
        req.description ?? null,
        req.command ?? null,
        req.cwd ?? null,
        req.filePath ?? null,
        req.sha256 ?? null,
        safeJsonStringify(req.options),
        JSON.stringify(req.capability),
        input.responseCapabilityMode ?? "live",
        req.createdAt,
      );

    return req;
  }

  getRuntimeRequest(id: string): RuntimeRequest | undefined {
    const row = this.db.prepare("SELECT * FROM runtime_requests WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapRuntimeRequest(row) : undefined;
  }

  getRuntimeRequestCapabilityMode(id: string): "live" | "message" | undefined {
    const row = this.db
      .prepare("SELECT response_capability_mode FROM runtime_requests WHERE id = ?")
      .get(id) as { response_capability_mode: string } | undefined;
    return row?.response_capability_mode as "live" | "message" | undefined;
  }

  listRuntimeRequests(filter?: {
    threadId?: string;
    status?: RuntimeRequestStatus;
  }): RuntimeRequest[] {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.threadId !== undefined) {
      conditions.push("thread_id = ?");
      params.push(filter.threadId);
    }
    if (filter?.status !== undefined) {
      conditions.push("status = ?");
      params.push(filter.status);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM runtime_requests ${where} ORDER BY created_at ASC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map((r) => this.mapRuntimeRequest(r));
  }

  resolveRuntimeRequest(
    id: string,
    resolution: RuntimeRequestResolution,
  ): RuntimeRequest | undefined {
    const existing = this.getRuntimeRequest(id);
    if (!existing) {
      return undefined;
    }
    const status: RuntimeRequestStatus =
      resolution.decision === "approve" || resolution.decision === "approve_session"
        ? "approved"
        : resolution.decision === "deny"
          ? "denied"
          : "answered";
    const resolvedAt = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE runtime_requests
				 SET status = ?, resolved_at = ?, response_payload_json = ?
				 WHERE id = ?`,
      )
      .run(status, resolvedAt, JSON.stringify(resolution), id);
    return {
      ...existing,
      status,
      resolvedAt,
      responsePayload: resolution,
    };
  }

  updateRuntimeRequest(
    id: string,
    patch: {
      status?: RuntimeRequestStatus;
      capability?: ResponseCapability;
      responseCapabilityMode?: "live" | "message";
      resolvedAt?: string;
    },
  ): RuntimeRequest | undefined {
    const existing = this.getRuntimeRequest(id);
    if (!existing) {
      return undefined;
    }
    const status = patch.status ?? existing.status;
    const capability = patch.capability ?? existing.capability;
    const resolvedAt = patch.resolvedAt ?? existing.resolvedAt;
    this.db
      .prepare(
        `UPDATE runtime_requests
				 SET status = ?, capability_json = ?,
				     response_capability_mode = COALESCE(?, response_capability_mode),
				     resolved_at = ?
				 WHERE id = ?`,
      )
      .run(
        status,
        JSON.stringify(capability),
        patch.responseCapabilityMode ?? null,
        resolvedAt ?? null,
        id,
      );
    return {
      ...existing,
      status,
      capability,
      ...(resolvedAt !== undefined ? { resolvedAt } : {}),
    };
  }

  private mapRuntimeRequest(row: Record<string, unknown>): RuntimeRequest {
    const req: RuntimeRequest = {
      id: String(row.id),
      runId: String(row.run_id),
      threadId: String(row.thread_id),
      kind: String(row.kind) as RuntimeRequestKind,
      title: String(row.title),
      capability: JSON.parse(String(row.capability_json)) as ResponseCapability,
      status: String(row.status) as RuntimeRequestStatus,
      createdAt: String(row.created_at),
    };
    if (row.description != null) req.description = String(row.description);
    if (row.command != null) req.command = String(row.command);
    if (row.cwd != null) req.cwd = String(row.cwd);
    if (row.file_path != null) req.filePath = String(row.file_path);
    if (row.sha256 != null) req.sha256 = String(row.sha256);
    const options = safeJsonParse<RuntimeRequestOption[]>(row.options_json as string | null);
    if (options !== undefined) req.options = options;
    if (row.resolved_at != null) req.resolvedAt = String(row.resolved_at);
    const payload = safeJsonParse<RuntimeRequestResolution>(
      row.response_payload_json as string | null,
    );
    if (payload !== undefined) req.responsePayload = payload;
    return req;
  }

  // =========================================================================
  // Checkpoints
  // =========================================================================

  getNextCheckpointOrdinal(threadId: string): number {
    const row = this.db
      .prepare("SELECT COALESCE(MAX(ordinal), 0) AS max_ord FROM checkpoints WHERE thread_id = ?")
      .get(threadId) as { max_ord: number };
    return row.max_ord + 1;
  }

  createCheckpoint(input: {
    id?: string;
    threadId: string;
    runId?: string;
    ordinal?: number;
    refName?: string;
    headSha?: string;
    scopeHash?: string;
    label: string;
    commitSha: string;
    treeSha?: string;
    status?: CheckpointStatus;
    summary?: string;
  }): CheckpointRecord {
    const now = new Date().toISOString();
    const ordinal = input.ordinal ?? this.getNextCheckpointOrdinal(input.threadId);
    const cp: CheckpointRecord = {
      id: input.id ?? randomUUID(),
      threadId: input.threadId,
      ordinal,
      label: input.label,
      commitSha: input.commitSha,
      status: input.status ?? "active",
      createdAt: now,
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.refName !== undefined ? { refName: input.refName } : {}),
      ...(input.headSha !== undefined ? { headSha: input.headSha } : {}),
      ...(input.scopeHash !== undefined ? { scopeHash: input.scopeHash } : {}),
      ...(input.treeSha !== undefined ? { treeSha: input.treeSha } : {}),
      ...(input.summary !== undefined ? { summary: input.summary } : {}),
    };

    this.db
      .prepare(
        `INSERT INTO checkpoints (
					id, thread_id, run_id, ordinal, ref_name, head_sha, scope_hash,
					label, commit_sha, tree_sha, status, created_at, restored_at, summary
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        cp.id,
        cp.threadId,
        cp.runId ?? null,
        cp.ordinal,
        cp.refName ?? null,
        cp.headSha ?? null,
        cp.scopeHash ?? null,
        cp.label,
        cp.commitSha,
        cp.treeSha ?? null,
        cp.status,
        cp.createdAt,
        cp.summary ?? null,
      );

    return cp;
  }

  getCheckpoint(id: string): CheckpointRecord | undefined {
    const row = this.db.prepare("SELECT * FROM checkpoints WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapCheckpoint(row) : undefined;
  }

  listCheckpoints(threadId: string): CheckpointRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM checkpoints WHERE thread_id = ? ORDER BY ordinal ASC")
      .all(threadId) as Record<string, unknown>[];
    return rows.map((r) => this.mapCheckpoint(r));
  }

  updateCheckpoint(
    id: string,
    patch: Partial<Pick<Checkpoint, "status" | "restoredAt" | "summary">>,
  ): CheckpointRecord | undefined {
    const existing = this.getCheckpoint(id);
    if (!existing) {
      return undefined;
    }
    const updated: CheckpointRecord = {
      ...existing,
      ...patch,
    };
    this.db
      .prepare("UPDATE checkpoints SET status = ?, restored_at = ?, summary = ? WHERE id = ?")
      .run(updated.status, updated.restoredAt ?? null, updated.summary ?? null, id);
    return updated;
  }

  deleteCheckpoint(id: string): boolean {
    const res = this.db.prepare("DELETE FROM checkpoints WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  private mapCheckpoint(row: Record<string, unknown>): CheckpointRecord {
    const cp: CheckpointRecord = {
      id: String(row.id),
      threadId: String(row.thread_id),
      ordinal: Number(row.ordinal),
      label: String(row.label),
      commitSha: String(row.commit_sha),
      status: String(row.status) as CheckpointStatus,
      createdAt: String(row.created_at),
    };
    if (row.run_id != null) cp.runId = String(row.run_id);
    if (row.ref_name != null) cp.refName = String(row.ref_name);
    if (row.head_sha != null) cp.headSha = String(row.head_sha);
    if (row.scope_hash != null) cp.scopeHash = String(row.scope_hash);
    if (row.tree_sha != null) cp.treeSha = String(row.tree_sha);
    if (row.restored_at != null) cp.restoredAt = String(row.restored_at);
    if (row.summary != null) cp.summary = String(row.summary);
    return cp;
  }

  // =========================================================================
  // Subagents
  // =========================================================================

  createSubagent(input: {
    id?: string;
    parentThreadId: string;
    parentRunId: string;
    childThreadId?: string;
    workspacePath?: string;
    role: string;
    status?: RunStatus;
    modelId?: string;
    promptSummary?: string;
  }): SubagentRecord {
    const now = new Date().toISOString();
    const sub: SubagentRecord = {
      id: input.id ?? randomUUID(),
      parentThreadId: input.parentThreadId,
      parentRunId: input.parentRunId,
      role: input.role,
      status: input.status ?? "queued",
      startedAt: now,
      ...(input.childThreadId !== undefined ? { childThreadId: input.childThreadId } : {}),
      ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      ...(input.promptSummary !== undefined ? { promptSummary: input.promptSummary } : {}),
    };

    this.db
      .prepare(
        `INSERT INTO subagents (
					id, parent_thread_id, parent_run_id, child_thread_id, workspace_path,
					role, status, model_id, prompt_summary, started_at, finished_at, result_summary
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)`,
      )
      .run(
        sub.id,
        sub.parentThreadId,
        sub.parentRunId,
        sub.childThreadId ?? null,
        input.workspacePath ?? null,
        sub.role,
        sub.status,
        sub.modelId ?? null,
        sub.promptSummary ?? null,
        sub.startedAt,
      );

    return sub;
  }

  getSubagent(id: string): SubagentRecord | undefined {
    const row = this.db.prepare("SELECT * FROM subagents WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapSubagent(row) : undefined;
  }

  listSubagents(filter?: {
    parentThreadId?: string;
    status?: RunStatus;
    workspacePath?: string;
  }): Array<SubagentRecord & { workspacePath?: string }> {
    const conditions: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter?.parentThreadId !== undefined) {
      conditions.push("parent_thread_id = ?");
      params.push(filter.parentThreadId);
    }
    if (filter?.status !== undefined) {
      conditions.push("status = ?");
      params.push(filter.status);
    }
    if (filter?.workspacePath !== undefined) {
      conditions.push("workspace_path = ?");
      params.push(filter.workspacePath);
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const rows = this.db
      .prepare(`SELECT * FROM subagents ${where} ORDER BY started_at ASC`)
      .all(...params) as Record<string, unknown>[];
    return rows.map((r) => ({
      ...this.mapSubagent(r),
      ...(r.workspace_path != null ? { workspacePath: String(r.workspace_path) } : {}),
    }));
  }

  updateSubagent(
    id: string,
    patch: Partial<
      Pick<SubagentRecord, "status" | "finishedAt" | "resultSummary" | "childThreadId">
    >,
  ): SubagentRecord | undefined {
    const existing = this.getSubagent(id);
    if (!existing) {
      return undefined;
    }
    const updated: SubagentRecord = {
      ...existing,
      ...patch,
    };
    this.db
      .prepare(
        `UPDATE subagents
				 SET status = ?, finished_at = ?, result_summary = ?, child_thread_id = ?
				 WHERE id = ?`,
      )
      .run(
        updated.status,
        updated.finishedAt ?? null,
        updated.resultSummary ?? null,
        updated.childThreadId ?? null,
        id,
      );
    return updated;
  }

  private mapSubagent(row: Record<string, unknown>): SubagentRecord {
    const sub: SubagentRecord = {
      id: String(row.id),
      parentThreadId: String(row.parent_thread_id),
      parentRunId: String(row.parent_run_id),
      role: String(row.role),
      status: String(row.status) as RunStatus,
      startedAt: String(row.started_at),
    };
    if (row.child_thread_id != null) sub.childThreadId = String(row.child_thread_id);
    if (row.model_id != null) sub.modelId = String(row.model_id);
    if (row.prompt_summary != null) sub.promptSummary = String(row.prompt_summary);
    if (row.finished_at != null) sub.finishedAt = String(row.finished_at);
    if (row.result_summary != null) sub.resultSummary = String(row.result_summary);
    return sub;
  }

  // =========================================================================
  // Approved Commands
  // =========================================================================

  createApprovedCommand(input: {
    id?: string;
    projectId: string;
    pattern: string;
    sha256?: string;
    scope: "once" | "session" | "project";
    approvedBy?: string;
  }): ApprovedCommand {
    const now = new Date().toISOString();
    const cmd: ApprovedCommand = {
      id: input.id ?? randomUUID(),
      projectId: input.projectId,
      pattern: input.pattern,
      scope: input.scope,
      approvedAt: now,
      ...(input.sha256 !== undefined ? { sha256: input.sha256 } : {}),
      ...(input.approvedBy !== undefined ? { approvedBy: input.approvedBy } : {}),
    };

    this.db
      .prepare(
        `INSERT INTO approved_commands (id, project_id, pattern, sha256, scope, approved_at, approved_by)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        cmd.id,
        cmd.projectId,
        cmd.pattern,
        cmd.sha256 ?? null,
        cmd.scope,
        cmd.approvedAt,
        cmd.approvedBy ?? null,
      );

    return cmd;
  }

  getApprovedCommand(id: string): ApprovedCommand | undefined {
    const row = this.db.prepare("SELECT * FROM approved_commands WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapApprovedCommand(row) : undefined;
  }

  findApprovedCommand(
    projectId: string,
    pattern: string,
    sha256?: string,
  ): ApprovedCommand | undefined {
    const row =
      sha256 !== undefined
        ? (this.db
            .prepare(
              `SELECT * FROM approved_commands
							 WHERE project_id = ? AND pattern = ? AND sha256 = ?
							 ORDER BY approved_at DESC LIMIT 1`,
            )
            .get(projectId, pattern, sha256) as Record<string, unknown> | undefined)
        : (this.db
            .prepare(
              `SELECT * FROM approved_commands
							 WHERE project_id = ? AND pattern = ?
							 ORDER BY approved_at DESC LIMIT 1`,
            )
            .get(projectId, pattern) as Record<string, unknown> | undefined);
    return row ? this.mapApprovedCommand(row) : undefined;
  }

  listApprovedCommands(projectId: string): ApprovedCommand[] {
    const rows = this.db
      .prepare("SELECT * FROM approved_commands WHERE project_id = ? ORDER BY approved_at DESC")
      .all(projectId) as Record<string, unknown>[];
    return rows.map((r) => this.mapApprovedCommand(r));
  }

  deleteApprovedCommand(id: string): boolean {
    const res = this.db.prepare("DELETE FROM approved_commands WHERE id = ?").run(id);
    return Number(res.changes) > 0;
  }

  private mapApprovedCommand(row: Record<string, unknown>): ApprovedCommand {
    const cmd: ApprovedCommand = {
      id: String(row.id),
      projectId: String(row.project_id),
      pattern: String(row.pattern),
      scope: String(row.scope) as ApprovedCommand["scope"],
      approvedAt: String(row.approved_at),
    };
    if (row.sha256 != null) cmd.sha256 = String(row.sha256);
    if (row.approved_by != null) cmd.approvedBy = String(row.approved_by);
    return cmd;
  }

  // =========================================================================
  // Active PIDs
  // =========================================================================

  registerActivePid(input: Omit<ActivePidRecord, "startedAt"> & { startedAt?: string }): void {
    const startedAt = input.startedAt ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO active_pids (pid, kind, thread_id, session_id, cwd, started_at)
				 VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.pid,
        input.kind,
        input.threadId ?? null,
        input.sessionId ?? null,
        input.cwd ?? null,
        startedAt,
      );
  }

  unregisterActivePid(pid: number): boolean {
    const res = this.db.prepare("DELETE FROM active_pids WHERE pid = ?").run(pid);
    return Number(res.changes) > 0;
  }

  listActivePids(): ActivePidRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM active_pids ORDER BY started_at ASC")
      .all() as Record<string, unknown>[];
    return rows.map((r) => ({
      pid: Number(r.pid),
      kind: String(r.kind),
      startedAt: String(r.started_at),
      ...(r.thread_id != null ? { threadId: String(r.thread_id) } : {}),
      ...(r.session_id != null ? { sessionId: String(r.session_id) } : {}),
      ...(r.cwd != null ? { cwd: String(r.cwd) } : {}),
    }));
  }

  clearActivePids(): void {
    this.db.exec("DELETE FROM active_pids");
  }

  // =========================================================================
  // Usage Snapshot
  // =========================================================================

  getLocalUsageSnapshot(windowDays = 30): LocalUsageSnapshot {
    const cutoff = new Date(Date.now() - windowDays * 86_400_000).toISOString();
    const rows = this.db
      .prepare(
        `SELECT provider_instance_id, model_id, token_usage_json
				 FROM runs
				 WHERE started_at >= ?`,
      )
      .all(cutoff) as Array<{
      provider_instance_id: string;
      model_id: string | null;
      token_usage_json: string | null;
    }>;

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCacheReadTokens = 0;
    let totalCacheWriteTokens = 0;
    const byProvider: Record<string, UsageBucket> = {};
    const byModel: Record<string, UsageBucket> = {};

    for (const row of rows) {
      const usage = safeJsonParse<TokenUsage>(row.token_usage_json);
      const input = usage?.inputTokens ?? 0;
      const output = usage?.outputTokens ?? 0;
      const cacheRead = usage?.cacheReadTokens ?? 0;
      const cacheWrite = usage?.cacheWriteTokens ?? 0;

      totalInputTokens += input;
      totalOutputTokens += output;
      totalCacheReadTokens += cacheRead;
      totalCacheWriteTokens += cacheWrite;

      const pKey = row.provider_instance_id;
      const pBucket = byProvider[pKey] ?? {
        runs: 0,
        inputTokens: 0,
        outputTokens: 0,
      };
      pBucket.runs += 1;
      pBucket.inputTokens += input;
      pBucket.outputTokens += output;
      byProvider[pKey] = pBucket;

      const mKey = row.model_id ?? "unknown";
      const mBucket = byModel[mKey] ?? {
        runs: 0,
        inputTokens: 0,
        outputTokens: 0,
      };
      mBucket.runs += 1;
      mBucket.inputTokens += input;
      mBucket.outputTokens += output;
      byModel[mKey] = mBucket;
    }

    return {
      capturedAt: new Date().toISOString(),
      windowDays,
      totalRuns: rows.length,
      totalInputTokens,
      totalOutputTokens,
      totalCacheReadTokens,
      totalCacheWriteTokens,
      byProvider,
      byModel,
    };
  }
}
