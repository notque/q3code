import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CheckpointStore,
  GitRunner,
  Q3Database,
  SharedWorkspaceGuardError,
  ThreadRunner,
  reconcileOnStartup,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "q3code-orch-test-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempRepo(git: GitRunner): Promise<string> {
  const repoDir = await makeTempDir("q3code-orch-repo-");
  const env = {
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@local",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@local",
  };
  await git.exec(["init", "-b", "main"], { cwd: repoDir });
  await fs.writeFile(path.join(repoDir, "file.txt"), "initial\n");
  await git.exec(["add", "."], { cwd: repoDir });
  await git.exec(["commit", "-m", "init"], { cwd: repoDir, envOverrides: env });
  return repoDir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("ThreadRunner & CrashRecovery", () => {
  it("serializes queued turns per thread and decouples turn completion from async checkpoint capture", async () => {
    const git = new GitRunner();
    const repo = await initTempRepo(git);
    const dbDir = await makeTempDir();
    const db = new Q3Database(path.join(dbDir, "runner.sqlite"));
    try {
      const project = db.createProject({ name: "proj", rootPath: repo });
      const thread = db.createThread({
        projectId: project.id,
        title: "Main",
        providerInstanceId: "mock",
        permissionMode: "auto-edit",
      });

      const store = new CheckpointStore(git, db);
      const runner = new ThreadRunner({ db, checkpointStore: store });
      const timeline: string[] = [];

      const events: string[] = [];
      runner.subscribe((ev) => {
        if (ev.type === "run.updated") {
          events.push(`run:${ev.run.status}`);
        } else if (ev.type === "checkpoint.created") {
          events.push(`cp:${ev.checkpoint.ordinal}`);
        }
      });

      const h1 = runner.enqueueTurn({
        threadId: thread.id,
        prompt: "turn 1",
        executor: async (ctx) => {
          timeline.push("start-1");
          ctx.markProviderAccepted("pturn-1", "psess-1");
          await fs.writeFile(path.join(repo, "file.txt"), "after turn 1\n");
          timeline.push("end-1");
          return { status: "completed", assistantText: "done 1" };
        },
      });

      const h2 = runner.enqueueTurn({
        threadId: thread.id,
        prompt: "turn 2",
        executor: async (ctx) => {
          timeline.push("start-2");
          // By the time turn 2 starts on the serialized lane, turn 1's checkpoint MUST already be captured
          expect(db.listCheckpoints(thread.id)).toHaveLength(1);
          ctx.markProviderAccepted("pturn-2", "psess-1");
          await fs.writeFile(path.join(repo, "file.txt"), "after turn 2\n");
          timeline.push("end-2");
          return { status: "completed", assistantText: "done 2" };
        },
      });

      const run1Completed = await h1.turnFinished;
      expect(run1Completed.status).toBe("completed");

      const lane1 = await h1.laneFinished;
      expect(lane1.checkpoint?.ordinal).toBe(1);

      const lane2 = await h2.laneFinished;
      expect(lane2.checkpoint?.ordinal).toBe(2);

      expect(timeline).toEqual(["start-1", "end-1", "start-2", "end-2"]);
      expect(events).toContain("cp:1");
      expect(events).toContain("cp:2");
    } finally {
      db.close();
    }
  });

  it("enforces shared-workspace rollback isolation guard and allows conversation-only rewind", async () => {
    const git = new GitRunner();
    const repo = await initTempRepo(git);
    const dbDir = await makeTempDir();
    const db = new Q3Database(path.join(dbDir, "guard.sqlite"));
    try {
      const project = db.createProject({ name: "proj", rootPath: repo });
      const t1 = db.createThread({
        projectId: project.id,
        title: "Thread 1",
        providerInstanceId: "mock",
      });
      const t2 = db.createThread({
        projectId: project.id,
        title: "Thread 2 (same checkout)",
        providerInstanceId: "mock",
        status: "running",
      });

      const store = new CheckpointStore(git, db);
      const runner = new ThreadRunner({ db, checkpointStore: store });

      const h1 = runner.enqueueTurn({
        threadId: t1.id,
        prompt: "first",
        executor: async () => {
          await fs.writeFile(path.join(repo, "file.txt"), "v1\n");
          return { status: "completed", assistantText: "ok 1" };
        },
      });
      const { checkpoint: cp1 } = await h1.laneFinished;

      await new Promise((r) => setTimeout(r, 10));
      const h2 = runner.enqueueTurn({
        threadId: t1.id,
        prompt: "second",
        executor: async () => {
          await fs.writeFile(path.join(repo, "file.txt"), "v2\n");
          return { status: "completed", assistantText: "ok 2" };
        },
      });
      await h2.laneFinished;

      // Full rollback is refused while t2 is running on the same checkout
      expect(cp1).toBeDefined();
      if (!cp1) throw new Error("expected cp1");
      await expect(
        runner.rollbackToCheckpoint({
          threadId: t1.id,
          checkpointId: cp1.id,
          mode: "full",
        }),
      ).rejects.toBeInstanceOf(SharedWorkspaceGuardError);

      // Conversation-only rewind succeeds without touching files
      const convOnly = await runner.rollbackToCheckpoint({
        threadId: t1.id,
        checkpointId: cp1.id,
        mode: "conversation-only",
      });
      expect(convOnly.restoredFiles).toBe(false);
      expect(convOnly.deletedTurnItems).toBeGreaterThan(0);
      expect(await fs.readFile(path.join(repo, "file.txt"), "utf8")).toBe("v2\n");

      // Once t2 is idle, full file rollback succeeds
      db.updateThread(t2.id, { status: "idle" });
      const full = await runner.rollbackToCheckpoint({
        threadId: t1.id,
        checkpointId: cp1.id,
        mode: "full",
      });
      expect(full.restoredFiles).toBe(true);
      expect(await fs.readFile(path.join(repo, "file.txt"), "utf8")).toBe("v1\n");
    } finally {
      db.close();
    }
  });

  it("reconciles crash state on startup: rewinds unaccepted runs, expires live approvals, downgrades questions, cancels subagents, returns pending checkpoints", async () => {
    const dbDir = await makeTempDir();
    const db = new Q3Database(path.join(dbDir, "crash.sqlite"));
    try {
      const project = db.createProject({
        name: "proj",
        rootPath: "/tmp/crash-repo",
      });
      const thread = db.createThread({
        projectId: project.id,
        title: "Crashed thread",
        providerInstanceId: "mock",
        status: "running",
      });

      // Unaccepted running turn (missing providerTurnId)
      const unacceptedRun = db.createRun({
        threadId: thread.id,
        status: "running",
        providerInstanceId: "mock",
        prompt: "do work",
      });
      db.createRunAttempt({
        runId: unacceptedRun.id,
        attemptNumber: 1,
        status: "running",
      });

      // Completed run with pending async checkpoint
      const pendingCpRun = db.createRun({
        threadId: thread.id,
        status: "completed",
        providerInstanceId: "mock",
        providerTurnId: "pt-done",
        checkpointPending: true,
      });

      // Orphaned live approval
      const approvalReq = db.createRuntimeRequest({
        runId: unacceptedRun.id,
        threadId: thread.id,
        kind: "command_approval",
        title: "Run rm",
        capability: {
          canApprove: true,
          canApproveSession: false,
          canDeny: true,
          canReplyText: false,
          canSelectOption: false,
        },
      });

      // Orphaned live user_question
      const questionReq = db.createRuntimeRequest({
        runId: unacceptedRun.id,
        threadId: thread.id,
        kind: "user_question",
        title: "Pick approach",
        capability: {
          canApprove: false,
          canApproveSession: false,
          canDeny: false,
          canReplyText: true,
          canSelectOption: true,
        },
      });

      // Orphaned background subagent
      const sub = db.createSubagent({
        parentThreadId: thread.id,
        parentRunId: unacceptedRun.id,
        role: "researcher",
        status: "running",
      });

      const report = reconcileOnStartup(db);
      expect(report.rewoundRuns).toEqual([unacceptedRun.id]);
      expect(report.heldThreads).toEqual([thread.id]);
      expect(report.cancelledApprovals).toEqual([approvalReq.id]);
      expect(report.downgradedQuestions).toEqual([questionReq.id]);
      expect(report.cancelledSubagents).toEqual([sub.id]);
      expect(report.pendingCheckpoints.map((r) => r.run.id)).toEqual([pendingCpRun.id]);

      expect(db.getRun(unacceptedRun.id)?.status).toBe("queued");
      expect(db.isThreadQueueHeld(thread.id)).toBe(true);
      expect(db.getRuntimeRequest(approvalReq.id)?.status).toBe("expired");
      expect(db.getRuntimeRequestCapabilityMode(questionReq.id)).toBe("message");
      expect(db.getRuntimeRequest(questionReq.id)?.capability.canSelectOption).toBe(false);
      expect(db.getRuntimeRequest(questionReq.id)?.capability.canReplyText).toBe(true);
      expect(db.getSubagent(sub.id)?.status).toBe("cancelled");
    } finally {
      db.close();
    }
  });
});
