import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ApprovalDigestMismatchError,
  ApprovalGate,
  ApprovalRequiredError,
  CheckpointStore,
  DiffService,
  GitRunner,
  InvalidGitRefError,
  Q3Database,
  WorktreeContainmentError,
  WorktreeManager,
  assertSafeRefName,
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "q3code-git-test-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function initTempRepo(git: GitRunner): Promise<string> {
  const repoDir = await makeTempDir("q3code-repo-");
  const env = {
    GIT_AUTHOR_NAME: "Test User",
    GIT_AUTHOR_EMAIL: "test@local",
    GIT_COMMITTER_NAME: "Test User",
    GIT_COMMITTER_EMAIL: "test@local",
  };
  await git.exec(["init", "-b", "main"], { cwd: repoDir });
  await fs.writeFile(path.join(repoDir, "README.md"), "# Demo\nline 2\nline 3\n");
  await fs.writeFile(path.join(repoDir, "app.ts"), "export const v = 1;\n");
  await git.exec(["add", "."], { cwd: repoDir });
  await git.exec(["commit", "-m", "initial commit"], {
    cwd: repoDir,
    envOverrides: env,
  });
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

describe("GitRunner, CheckpointStore, WorktreeManager, DiffService, ApprovalGate", () => {
  it("rejects dash-prefixed ref injection and enforces concurrency semaphore", async () => {
    expect(() => assertSafeRefName("--upload-pack=evil")).toThrow(InvalidGitRefError);
    expect(() => assertSafeRefName("-b")).toThrow(InvalidGitRefError);
    expect(() => assertSafeRefName("refs/heads/main")).not.toThrow();

    const git = new GitRunner({ maxConcurrent: 2 });
    const repo = await initTempRepo(git);
    const results = await Promise.all([
      git.exec(["rev-parse", "HEAD"], { cwd: repo }),
      git.exec(["rev-parse", "HEAD"], { cwd: repo }),
      git.exec(["rev-parse", "HEAD"], { cwd: repo }),
      git.exec(["rev-parse", "HEAD"], { cwd: repo }),
    ]);
    expect(results.every((r) => r.stdout.trim().length === 40)).toBe(true);
    expect(git.activeCount).toBe(0);
  });

  it("captures hidden-ref checkpoints (clean fast-path + dirty/untracked) with zero branch/reflog pollution and rolls back cleanly", async () => {
    const git = new GitRunner();
    const repo = await initTempRepo(git);
    const dbDir = await makeTempDir("q3code-db-");
    const db = new Q3Database(path.join(dbDir, "q3.sqlite"));
    try {
      const project = db.createProject({ name: "repo", rootPath: repo });
      const thread = db.createThread({
        projectId: project.id,
        title: "Checkpoint test",
        providerInstanceId: "mock",
      });
      const store = new CheckpointStore(git, db);

      const headBefore = (await git.exec(["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
      const reflogBefore = (await git.exec(["reflog"], { cwd: repo })).stdout;

      // 1. Clean checkout -> fast-path directly from HEAD^{tree}
      const cp1 = await store.captureCheckpoint({
        repoPath: repo,
        threadId: thread.id,
        label: "clean baseline",
      });
      expect(cp1.fastPath).toBe(true);
      expect(cp1.ordinal).toBe(1);
      expect(cp1.refName).toMatch(/^refs\/q3code\/checkpoints\/[a-f0-9]{16}\/1$/);

      // 2. Dirty + untracked files + nested git repo (which must be excluded)
      await fs.writeFile(path.join(repo, "app.ts"), "export const v = 2;\n");
      await fs.writeFile(path.join(repo, "notes.txt"), "untracked note\n");
      const nestedRepo = path.join(repo, "nested");
      await fs.mkdir(nestedRepo, { recursive: true });
      await git.exec(["init"], { cwd: nestedRepo });
      await fs.writeFile(path.join(nestedRepo, "inner.txt"), "inside nested");

      const cp2 = await store.captureCheckpoint({
        repoPath: repo,
        threadId: thread.id,
        label: "turn 1 edits",
      });
      expect(cp2.fastPath).toBe(false);
      expect(cp2.ordinal).toBe(2);

      // Verify zero branch or reflog pollution
      const headAfter = (await git.exec(["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
      const reflogAfter = (await git.exec(["reflog"], { cwd: repo })).stdout;
      const branches = (await git.exec(["branch", "--list"], { cwd: repo })).stdout.trim();
      expect(headAfter).toBe(headBefore);
      expect(reflogAfter).toBe(reflogBefore);
      expect(branches).toBe("* main");

      // 3. Make more edits + create untracked dir, capture cp3
      await fs.writeFile(path.join(repo, "app.ts"), "export const v = 3;\n");
      await fs.mkdir(path.join(repo, "extra", "deep"), { recursive: true });
      await fs.writeFile(path.join(repo, "extra", "deep", "junk.txt"), "junk");
      const cp3 = await store.captureCheckpoint({
        repoPath: repo,
        threadId: thread.id,
        label: "turn 2 edits",
      });
      expect(cp3.ordinal).toBe(3);

      // Remove nested repo before rollback assertion so clean test is clear
      await fs.rm(nestedRepo, { recursive: true, force: true });

      // 4. Rollback to cp2 -> restores v = 2, keeps notes.txt, removes extra/deep/junk.txt, deletes cp3 ref
      expect(cp2.checkpoint).toBeDefined();
      const restored = await store.restoreCheckpoint({
        repoPath: repo,
        threadId: thread.id,
        checkpointId: cp2.checkpoint?.id,
      });
      expect(restored.deletedRefs).toEqual([cp3.refName]);
      expect(await fs.readFile(path.join(repo, "app.ts"), "utf8")).toBe("export const v = 2;\n");
      expect(await fs.readFile(path.join(repo, "notes.txt"), "utf8")).toBe("untracked note\n");
      await expect(fs.access(path.join(repo, "extra", "deep", "junk.txt"))).rejects.toThrow();

      const remainingRefs = await store.listCheckpointRefs(repo, thread.id);
      expect(remainingRefs.map((r) => r.ordinal)).toEqual([1, 2]);
    } finally {
      db.close();
    }
  });

  it("manages worktrees strictly inside managed root and deletes safely", async () => {
    const git = new GitRunner();
    const repo = await initTempRepo(git);
    const dataDir = await makeTempDir("q3code-wt-data-");
    const wtManager = new WorktreeManager(git, dataDir);

    const wt = await wtManager.createWorktree({
      repoPath: repo,
      branchName: "feat/demo-worktree",
    });
    expect(wt.branch).toBe("feat/demo-worktree");
    expect(wt.path.startsWith(await fs.realpath(wtManager.getManagedRoot()))).toBe(true);

    const listed = await wtManager.listWorktrees(repo);
    expect(listed.length).toBe(2);

    // Refuses to remove arbitrary path outside managed root
    await expect(
      wtManager.removeWorktree({
        repoPath: repo,
        worktreePath: repo,
        force: true,
      }),
    ).rejects.toBeInstanceOf(WorktreeContainmentError);

    await wtManager.removeWorktree({ repoPath: repo, worktreePath: wt.path });
    await expect(fs.access(wt.path)).rejects.toThrow();
    const listedAfter = await wtManager.listWorktrees(repo);
    expect(listedAfter.length).toBe(1);
  });

  it("computes 3-scope diffs (working-tree, turn, branch) and supports stage/unstage/discard/commit", async () => {
    const git = new GitRunner();
    const repo = await initTempRepo(git);
    const diff = new DiffService(git);
    const store = new CheckpointStore(git);

    const cp1 = await store.captureCheckpoint({
      repoPath: repo,
      threadId: "t-diff",
      label: "start",
    });

    // Edit tracked file + add untracked file
    await fs.writeFile(path.join(repo, "app.ts"), "export const v = 42;\nexport const w = 99;\n");
    await fs.writeFile(path.join(repo, "new-file.ts"), "export const hello = true;\n");

    const wtSummary = await diff.getDiffSummary({
      repoPath: repo,
      scope: "working-tree",
    });
    expect(wtSummary.map((f) => f.path).sort()).toEqual(["app.ts", "new-file.ts"]);
    expect(wtSummary.find((f) => f.path === "new-file.ts")?.status).toBe("untracked");

    const cp2 = await store.captureCheckpoint({
      repoPath: repo,
      threadId: "t-diff",
      label: "end",
    });

    const turnPatches = await diff.getDiffPatches({
      repoPath: repo,
      scope: "turn",
      fromRef: cp1.refName,
      toRef: cp2.refName,
    });
    expect(turnPatches.map((p) => p.path).sort()).toEqual(["app.ts", "new-file.ts"]);
    expect(turnPatches.find((p) => p.path === "app.ts")?.hunks.length).toBeGreaterThan(0);

    // Stage, unstage, stage again, commit on a feature branch, check branch diff
    await git.exec(["checkout", "-b", "feat/diff-test"], { cwd: repo });
    await diff.stageFile(repo, "app.ts");
    let status = await diff.getStatusSummary(repo);
    expect(status.staged).toBe(1);
    expect(status.untracked).toBe(1);

    await diff.unstageFile(repo, "app.ts");
    status = await diff.getStatusSummary(repo);
    expect(status.staged).toBe(0);
    expect(status.unstaged).toBe(1);

    await diff.discardFile(repo, "new-file.ts");
    await expect(fs.access(path.join(repo, "new-file.ts"))).rejects.toThrow();

    await diff.stageFile(repo, "app.ts");
    const commitRes = await diff.commit(repo, "update app.ts", {
      name: "Test",
      email: "test@local",
    });
    expect(commitRes.sha.length).toBe(40);

    const branchSummary = await diff.getDiffSummary({
      repoPath: repo,
      scope: "branch",
      baseBranch: "main",
    });
    expect(branchSummary.map((f) => f.path)).toEqual(["app.ts"]);
  });

  it("inspects Git push hooks, enforces SHA-256 approval, and blocks TOCTOU tampering", async () => {
    const git = new GitRunner();
    const repo = await initTempRepo(git);
    const dbDir = await makeTempDir("q3code-gate-db-");
    const db = new Q3Database(path.join(dbDir, "gate.sqlite"));
    try {
      const project = db.createProject({ name: "hook-repo", rootPath: repo });
      const gate = new ApprovalGate(db, git);

      const hookPath = path.join(repo, ".git", "hooks", "pre-push");
      await fs.writeFile(hookPath, "#!/bin/sh\necho ok\n", { mode: 0o755 });

      const hooks = await gate.inspectHooks(repo, project.id);
      expect(hooks).toHaveLength(1);
      const hook = hooks[0];
      expect(hook).toBeDefined();
      if (!hook) throw new Error("expected hook");
      expect(hook.name).toBe("pre-push");
      expect(hook.executable).toBe(true);
      expect(hook.approved).toBe(false);

      // Unapproved hook is rejected
      await expect(
        gate.verifyDigestBeforeExec({
          projectId: project.id,
          pattern: "git-hook:pre-push",
          filePath: hookPath,
          expectedSha256: hook.sha256,
        }),
      ).rejects.toBeInstanceOf(ApprovalRequiredError);

      // User explicitly approves exact SHA-256
      gate.approveCommand({
        projectId: project.id,
        pattern: "git-hook:pre-push",
        sha256: hook.sha256,
        approvedBy: "local-user",
      });

      const verified = await gate.verifyDigestBeforeExec({
        projectId: project.id,
        pattern: "git-hook:pre-push",
        filePath: hookPath,
        expectedSha256: hook.sha256,
      });
      expect(verified.verified).toBe(true);

      // Tamper with hook file after approval -> TOCTOU mismatch blocks execution!
      await fs.writeFile(hookPath, "#!/bin/sh\necho PWNED\n", { mode: 0o755 });
      await expect(
        gate.verifyDigestBeforeExec({
          projectId: project.id,
          pattern: "git-hook:pre-push",
          filePath: hookPath,
          expectedSha256: hook.sha256,
        }),
      ).rejects.toBeInstanceOf(ApprovalDigestMismatchError);
    } finally {
      db.close();
    }
  });

  it("strips extra GIT_* env vars, caps oversized untracked diffs, and blocks symlinked-parent discard", async () => {
    const git = new GitRunner();
    const origEnv = {
      GIT_EXEC_PATH: process.env.GIT_EXEC_PATH,
      GIT_TEMPLATE_DIR: process.env.GIT_TEMPLATE_DIR,
      GIT_ASKPASS: process.env.GIT_ASKPASS,
      GIT_EXTERNAL_DIFF: process.env.GIT_EXTERNAL_DIFF,
    };
    process.env.GIT_EXEC_PATH = "/evil/exec";
    process.env.GIT_TEMPLATE_DIR = "/evil/tpl";
    process.env.GIT_ASKPASS = "/evil/askpass";
    process.env.GIT_EXTERNAL_DIFF = "/evil/diff";
    try {
      const sanitized = git.buildSanitizedEnv();
      expect(sanitized.GIT_EXEC_PATH).toBeUndefined();
      expect(sanitized.GIT_TEMPLATE_DIR).toBeUndefined();
      expect(sanitized.GIT_ASKPASS).toBeUndefined();
      expect(sanitized.GIT_EXTERNAL_DIFF).toBeUndefined();
    } finally {
      for (const [k, v] of Object.entries(origEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    const repo = await initTempRepo(git);
    const diff = new DiffService(git);

    // Oversized untracked file (>2 MiB) returns truncation marker instead of reading entire buffer
    const bigPath = path.join(repo, "huge.txt");
    await fs.writeFile(bigPath, Buffer.alloc(2 * 1024 * 1024 + 64, 0x61));
    const patches = await diff.getDiffPatches({ repoPath: repo, scope: "working-tree" });
    const hugePatch = patches.find((p) => p.path === "huge.txt");
    expect(hugePatch).toBeDefined();
    expect(hugePatch?.rawPatch).toContain("truncated: untracked file exceeds");

    // Symlinked parent directory pointing outside repo cannot be discarded
    const outsideDir = await makeTempDir("q3code-outside-");
    const outsideFile = path.join(outsideDir, "victim.txt");
    await fs.writeFile(outsideFile, "do not delete", "utf8");
    await fs.symlink(outsideDir, path.join(repo, "escape-dir"));

    await expect(diff.discardFile(repo, "escape-dir/victim.txt")).rejects.toThrow(
      /outside repository|pathspec/i,
    );
    expect(await fs.readFile(outsideFile, "utf8")).toBe("do not delete");
  });
});
