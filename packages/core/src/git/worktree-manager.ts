import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { WorktreeInfo } from "@q3code/contracts";
import { type GitRunner, assertSafeRefName } from "./git-runner.js";

export interface CreateWorktreeInput {
  repoPath: string;
  branchName: string;
  baseRef?: string;
  repoName?: string;
}

export interface RemoveWorktreeInput {
  repoPath: string;
  worktreePath: string;
  force?: boolean;
}

export class WorktreeContainmentError extends Error {
  readonly worktreePath: string;
  readonly managedRoot: string;

  constructor(worktreePath: string, managedRoot: string) {
    super(`Worktree path "${worktreePath}" is outside managed root "${managedRoot}"`);
    this.name = "WorktreeContainmentError";
    this.worktreePath = worktreePath;
    this.managedRoot = managedRoot;
  }
}

function sanitizeSegment(raw: string): string {
  return (
    raw
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "worktree"
  );
}

function isStrictlyInside(parentDir: string, candidate: string): boolean {
  const rel = path.relative(parentDir, candidate);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Removes all contents of a worktree directory, deleting the `.git` backlink file LAST
 * so partial/interrupted deletions do not orphan or corrupt the main repo worktree link.
 */
async function removeWorktreeFilesGitLast(worktreeDir: string): Promise<void> {
  const entries = await fs.readdir(worktreeDir, { withFileTypes: true });
  let hasGitEntry = false;

  for (const entry of entries) {
    if (entry.name === ".git") {
      hasGitEntry = true;
      continue;
    }
    await fs.rm(path.join(worktreeDir, entry.name), {
      recursive: true,
      force: true,
    });
  }

  if (hasGitEntry) {
    await fs.rm(path.join(worktreeDir, ".git"), {
      recursive: true,
      force: true,
    });
  }

  await fs.rm(worktreeDir, { recursive: true, force: true });
}

export class WorktreeManager {
  private readonly git: GitRunner;
  private readonly managedRoot: string;

  constructor(git: GitRunner, dataDir: string) {
    this.git = git;
    this.managedRoot = path.join(path.resolve(dataDir), "worktrees");
  }

  getManagedRoot(): string {
    return this.managedRoot;
  }

  async createWorktree(input: CreateWorktreeInput): Promise<WorktreeInfo> {
    assertSafeRefName(input.branchName);
    if (input.baseRef !== undefined) {
      assertSafeRefName(input.baseRef);
    }

    const repoName = sanitizeSegment(input.repoName ?? path.basename(path.resolve(input.repoPath)));
    const branchSlug = sanitizeSegment(input.branchName);
    const shortHash = createHash("sha256")
      .update(`${path.resolve(input.repoPath)}:${input.branchName}:${Date.now()}`)
      .digest("hex")
      .slice(0, 8);

    await fs.mkdir(this.managedRoot, { recursive: true });
    const realManagedRoot = await fs.realpath(this.managedRoot);
    const repoWorktreesDir = path.join(realManagedRoot, repoName);
    await fs.mkdir(repoWorktreesDir, { recursive: true });

    const realRepoWorktreesDir = await fs.realpath(repoWorktreesDir);
    if (!isStrictlyInside(realManagedRoot, realRepoWorktreesDir)) {
      throw new WorktreeContainmentError(realRepoWorktreesDir, realManagedRoot);
    }

    const targetPath = path.join(realRepoWorktreesDir, `${branchSlug}-${shortHash}`);
    if (!isStrictlyInside(realManagedRoot, targetPath)) {
      throw new WorktreeContainmentError(targetPath, realManagedRoot);
    }

    // Check if branch already exists
    const branchCheck = await this.git.exec(
      ["show-ref", "--verify", "--quiet", `refs/heads/${input.branchName}`],
      { cwd: input.repoPath, allowNonZero: true },
    );

    const args =
      branchCheck.exitCode === 0
        ? ["worktree", "add", "--", targetPath, input.branchName]
        : ["worktree", "add", "-b", input.branchName, "--", targetPath, input.baseRef ?? "HEAD"];

    await this.git.exec(args, { cwd: input.repoPath });

    const headSha = (await this.git.exec(["rev-parse", "HEAD"], { cwd: targetPath })).stdout.trim();
    const realTarget = await fs.realpath(targetPath);

    return {
      path: realTarget,
      branch: input.branchName,
      headSha,
      isMain: false,
      isDirty: false,
    };
  }

  async listWorktrees(repoPath: string): Promise<WorktreeInfo[]> {
    const res = await this.git.exec(["worktree", "list", "--porcelain"], {
      cwd: repoPath,
    });
    const blocks = res.stdout.trim().split(/\n\n+/);
    const worktrees: WorktreeInfo[] = [];

    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i];
      if (!block) continue;
      let wtPath = "";
      let headSha = "";
      let branch = "";
      let locked = false;

      for (const line of block.split("\n")) {
        if (line.startsWith("worktree ")) {
          wtPath = line.slice("worktree ".length).trim();
        } else if (line.startsWith("HEAD ")) {
          headSha = line.slice("HEAD ".length).trim();
        } else if (line.startsWith("branch ")) {
          branch = line
            .slice("branch ".length)
            .trim()
            .replace(/^refs\/heads\//, "");
        } else if (line === "locked" || line.startsWith("locked ")) {
          locked = true;
        }
      }

      if (!wtPath) continue;
      let isDirty = false;
      try {
        const st = await this.git.exec(["status", "--porcelain=v1"], {
          cwd: wtPath,
          allowNonZero: true,
        });
        isDirty = st.exitCode === 0 && st.stdout.trim().length > 0;
      } catch {
        isDirty = false;
      }

      worktrees.push({
        path: wtPath,
        branch: branch || "HEAD",
        headSha,
        isMain: i === 0,
        isDirty,
        ...(locked ? { locked: true } : {}),
      });
    }

    return worktrees;
  }

  async removeWorktree(input: RemoveWorktreeInput): Promise<void> {
    await fs.mkdir(this.managedRoot, { recursive: true });
    const realManagedRoot = await fs.realpath(this.managedRoot);
    const realWorktreePath = await fs.realpath(input.worktreePath);

    if (!isStrictlyInside(realManagedRoot, realWorktreePath)) {
      throw new WorktreeContainmentError(realWorktreePath, realManagedRoot);
    }

    if (!input.force) {
      const status = await this.git.exec(["status", "--porcelain=v1"], {
        cwd: realWorktreePath,
        allowNonZero: true,
      });
      if (status.exitCode === 0 && status.stdout.trim().length > 0) {
        throw new Error(`Refusing to remove dirty worktree without force: ${realWorktreePath}`);
      }
    }

    // Delete worktree files with `.git` backlink last, then prune metadata in main repo
    await removeWorktreeFilesGitLast(realWorktreePath);
    await this.git.exec(["worktree", "prune"], { cwd: input.repoPath });
  }

  async pruneOrphanedWorktrees(repoPath: string): Promise<void> {
    await this.git.exec(["worktree", "prune"], { cwd: repoPath });
  }
}
