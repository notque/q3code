import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DatabaseCorruptError, Q3Database, quarantineCorruptDatabase } from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "q3code-db-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("Q3Database", () => {
  it("applies hardened WAL and integrity pragmas on open", async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, "q3.sqlite");
    const db = new Q3Database(dbPath);
    try {
      expect(String(db.getPragma("journal_mode")).toLowerCase()).toBe("wal");
      expect(Number(db.getPragma("foreign_keys"))).toBe(1);
      expect(Number(db.getPragma("busy_timeout"))).toBe(5000);
      expect(Number(db.getPragma("synchronous"))).toBe(1); // NORMAL = 1
      expect(Number(db.getPragma("checkpoint_fullfsync"))).toBe(1);
      expect(Number(db.getPragma("auto_vacuum"))).toBe(2); // INCREMENTAL = 2
      expect(Number(db.getPragma("journal_size_limit"))).toBe(134_217_728);
      expect(Number(db.getPragma("temp_store"))).toBe(2); // MEMORY = 2
    } finally {
      db.close();
    }
  });

  it("supports atomic BEGIN IMMEDIATE transactions with rollback on error", async () => {
    const dir = await makeTempDir();
    const db = new Q3Database(path.join(dir, "tx.sqlite"));
    try {
      expect(() => {
        db.transaction(() => {
          db.createProject({ name: "proj-a", rootPath: "/tmp/proj-a" });
          throw new Error("boom");
        });
      }).toThrow("boom");

      expect(db.listProjects()).toHaveLength(0);

      const created = db.transaction(() => {
        const p = db.createProject({ name: "proj-b", rootPath: "/tmp/proj-b" });
        db.transaction(() => {
          db.createThread({
            projectId: p.id,
            title: "nested",
            providerInstanceId: "mock-1",
          });
        });
        return p;
      });

      expect(db.getProject(created.id)?.name).toBe("proj-b");
      expect(db.listThreads(created.id)).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it("performs full CRUD across all core entities", async () => {
    const dir = await makeTempDir();
    const db = new Q3Database(path.join(dir, "crud.sqlite"));
    try {
      const project = db.createProject({
        name: "Demo",
        rootPath: "/tmp/demo",
        defaultBranch: "main",
        metadata: { env: "local" },
      });
      expect(db.getProjectByRootPath("/tmp/demo")?.id).toBe(project.id);

      const thread = db.createThread({
        projectId: project.id,
        title: "Fix bug",
        providerInstanceId: "prov-1",
        modelId: "model-x",
        permissionMode: "auto-edit",
      });
      expect(db.getThread(thread.id)?.permissionMode).toBe("auto-edit");

      const run = db.createRun({
        threadId: thread.id,
        providerInstanceId: "prov-1",
        modelId: "model-x",
        prompt: "hello",
        startedModes: {
          permissionMode: "auto-edit",
          modelId: "model-x",
          providerInstanceId: "prov-1",
        },
      });
      db.updateRun(run.id, {
        status: "completed",
        tokenUsage: { inputTokens: 100, outputTokens: 50 },
      });
      expect(db.getRun(run.id)?.tokenUsage?.inputTokens).toBe(100);

      const attempt = db.createRunAttempt({
        runId: run.id,
        attemptNumber: 1,
        providerSessionId: "sess-1",
        startedModes: {
          permissionMode: "auto-edit",
          modelId: "model-x",
          providerInstanceId: "prov-1",
        },
      });
      expect(db.getRunAttemptStartedModes(attempt.id)?.permissionMode).toBe("auto-edit");

      const item = db.createTurnItem({
        runId: run.id,
        threadId: thread.id,
        kind: "assistant_message",
        role: "assistant",
        text: "Done!",
      });
      expect(db.listTurnItems(thread.id, run.id)).toHaveLength(1);
      expect(db.updateTurnItem(item.id, { text: "Updated!" })?.text).toBe("Updated!");

      const req = db.createRuntimeRequest({
        runId: run.id,
        threadId: thread.id,
        kind: "command_approval",
        title: "Run tests",
        command: "pnpm test",
        capability: {
          canApprove: true,
          canApproveSession: true,
          canDeny: true,
          canReplyText: false,
          canSelectOption: false,
        },
      });
      const resolved = db.resolveRuntimeRequest(req.id, {
        decision: "approve",
      });
      expect(resolved?.status).toBe("approved");

      const cp = db.createCheckpoint({
        threadId: thread.id,
        runId: run.id,
        label: "cp-1",
        commitSha: "a".repeat(40),
        treeSha: "b".repeat(40),
      });
      expect(cp.ordinal).toBe(1);
      expect(db.listCheckpoints(thread.id)).toHaveLength(1);

      const sub = db.createSubagent({
        parentThreadId: thread.id,
        parentRunId: run.id,
        role: "reviewer",
        status: "running",
        workspacePath: "/tmp/demo",
      });
      expect(db.getSubagent(sub.id)?.role).toBe("reviewer");

      const approved = db.createApprovedCommand({
        projectId: project.id,
        pattern: "git-hook:pre-push",
        sha256: "f".repeat(64),
        scope: "project",
        approvedBy: "local-user",
      });
      expect(db.findApprovedCommand(project.id, "git-hook:pre-push", "f".repeat(64))?.id).toBe(
        approved.id,
      );

      db.registerActivePid({
        pid: 424242,
        kind: "terminal",
        threadId: thread.id,
      });
      expect(db.listActivePids().map((p) => p.pid)).toContain(424242);
      db.unregisterActivePid(424242);
      expect(db.listActivePids()).toHaveLength(0);

      const snapshot = db.getLocalUsageSnapshot(30);
      expect(snapshot.totalRuns).toBe(1);
      expect(snapshot.totalInputTokens).toBe(100);
    } finally {
      db.close();
    }
  });

  it("detects SQLITE_NOTADB / SQLITE_CORRUPT on open and quarantines DB + WAL + SHM", async () => {
    const dir = await makeTempDir();
    const dbPath = path.join(dir, "corrupt.sqlite");
    await fs.writeFile(dbPath, "this is definitely not a sqlite database file!!!");

    expect(() => new Q3Database(dbPath)).toThrow(DatabaseCorruptError);

    // Simulate companion WAL + SHM files present on disk before quarantine
    await fs.writeFile(`${dbPath}-wal`, "stale wal bytes");
    await fs.writeFile(`${dbPath}-shm`, "stale shm bytes");

    const result = await quarantineCorruptDatabase(dbPath);
    expect(result.quarantinedFiles).toHaveLength(3);

    // Original files are moved out of the way
    await expect(fs.access(dbPath)).rejects.toThrow();
    await expect(fs.access(`${dbPath}-wal`)).rejects.toThrow();
    await expect(fs.access(`${dbPath}-shm`)).rejects.toThrow();

    // Fresh database can now be created cleanly at the same path
    const fresh = new Q3Database(dbPath);
    try {
      expect(fresh.listProjects()).toHaveLength(0);
    } finally {
      fresh.close();
    }
  });
});
