import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CheckpointRecord, Q3Database } from "../db/database.js";
import { type GitRunner, assertSafeRefName } from "./git-runner.js";

export interface CaptureCheckpointInput {
  repoPath: string;
  threadId: string;
  runId?: string;
  label: string;
  ordinal?: number;
  summary?: string;
}

export interface CaptureCheckpointResult {
  checkpoint?: CheckpointRecord;
  refName: string;
  scopeHash: string;
  ordinal: number;
  commitSha: string;
  treeSha: string;
  headSha: string;
  fastPath: boolean;
}

export interface RestoreCheckpointInput {
  repoPath: string;
  threadId: string;
  checkpointId?: string;
  ordinal?: number;
  oid?: string;
}

export interface RestoreCheckpointResult {
  restoredOid: string;
  deletedRefs: string[];
  cleanPasses: number;
}

export interface CheckpointRefEntry {
  refName: string;
  ordinal: number;
  oid: string;
}

const MAX_CLEAN_PASSES = 4;

export function computeScopeHash(scopeKey: string): string {
  return createHash("sha256").update(scopeKey).digest("hex").slice(0, 16);
}

export function buildCheckpointRefName(scopeHash: string, ordinal: number): string {
  const refName = `refs/q3code/checkpoints/${scopeHash}/${ordinal}`;
  assertSafeRefName(refName);
  return refName;
}

async function isInsideNestedGitRepo(repoRoot: string, relPath: string): Promise<boolean> {
  const parts = relPath.split("/").filter(Boolean);
  // Check every directory prefix (not the repo root itself) for a `.git` entry
  for (let i = 0; i < parts.length - 1; i++) {
    const dirPath = path.join(repoRoot, ...parts.slice(0, i + 1));
    try {
      await fs.lstat(path.join(dirPath, ".git"));
      return true;
    } catch {
      // Not a nested git repo at this depth
    }
  }
  // Also exclude if the path itself is a directory containing `.git`
  try {
    const fullPath = path.join(repoRoot, ...parts);
    const stat = await fs.lstat(fullPath);
    if (stat.isDirectory()) {
      try {
        await fs.lstat(path.join(fullPath, ".git"));
        return true;
      } catch {
        // Not a nested git repo
      }
    }
  } catch {
    // File may have been deleted
  }
  return false;
}

async function publishQuarantinedObjects(
  quarantineObjectsDir: string,
  sharedObjectsDir: string,
): Promise<void> {
  let fanoutEntries: string[];
  try {
    fanoutEntries = await fs.readdir(quarantineObjectsDir);
  } catch {
    return;
  }

  for (const entry of fanoutEntries) {
    if (!/^[0-9a-f]{2}$/i.test(entry)) {
      continue;
    }
    const srcSubdir = path.join(quarantineObjectsDir, entry);
    const dstSubdir = path.join(sharedObjectsDir, entry);
    const objectFiles = await fs.readdir(srcSubdir);
    if (objectFiles.length === 0) {
      continue;
    }
    await fs.mkdir(dstSubdir, { recursive: true });

    for (const objFile of objectFiles) {
      const srcObj = path.join(srcSubdir, objFile);
      const dstObj = path.join(dstSubdir, objFile);
      try {
        await fs.access(dstObj);
        // Object already exists in shared object database (content-addressed, immutable)
      } catch {
        // Copy atomically into shared objects directory via temp + rename
        const tmpDst = path.join(dstSubdir, `.q3obj-${process.pid}-${objFile}`);
        await fs.copyFile(srcObj, tmpDst);
        try {
          await fs.rename(tmpDst, dstObj);
        } catch {
          await fs.unlink(tmpDst).catch(() => {});
        }
      }
    }
  }
}

export class CheckpointStore {
  private readonly git: GitRunner;
  private readonly db?: Q3Database;

  constructor(git: GitRunner, db?: Q3Database) {
    this.git = git;
    this.db = db;
  }

  async captureCheckpoint(input: CaptureCheckpointInput): Promise<CaptureCheckpointResult> {
    const { repoPath, threadId, label } = input;
    const scopeHash = computeScopeHash(threadId);
    const ordinal =
      input.ordinal ??
      (this.db
        ? this.db.getNextCheckpointOrdinal(threadId)
        : await this.getNextRefOrdinal(repoPath, threadId));
    const refName = buildCheckpointRefName(scopeHash, ordinal);

    const headSha = (await this.git.exec(["rev-parse", "HEAD"], { cwd: repoPath })).stdout.trim();
    const statusOut = (
      await this.git.exec(["status", "--porcelain=v1", "-uall"], {
        cwd: repoPath,
      })
    ).stdout.trim();

    const commitEnv: Record<string, string> = {
      GIT_AUTHOR_NAME: "q3code",
      GIT_AUTHOR_EMAIL: "q3code@local",
      GIT_COMMITTER_NAME: "q3code",
      GIT_COMMITTER_EMAIL: "q3code@local",
    };

    let treeSha: string;
    let commitSha: string;
    let fastPath = false;

    if (statusOut.length === 0) {
      // Fast path: clean working tree — reuse HEAD^{tree} directly without a temp index
      fastPath = true;
      treeSha = (
        await this.git.exec(["rev-parse", "HEAD^{tree}"], { cwd: repoPath })
      ).stdout.trim();
      commitSha = (
        await this.git.exec(["commit-tree", treeSha, "-p", headSha, "-m", label], {
          cwd: repoPath,
          envOverrides: commitEnv,
        })
      ).stdout.trim();
      await this.git.exec(["update-ref", refName, commitSha], {
        cwd: repoPath,
      });
    } else {
      // Dirty / untracked path: isolated temp GIT_INDEX_FILE + quarantined GIT_OBJECT_DIRECTORY
      const sharedObjectsRaw = (
        await this.git.exec(["rev-parse", "--git-path", "objects"], {
          cwd: repoPath,
        })
      ).stdout.trim();
      const sharedObjectsDir = path.isAbsolute(sharedObjectsRaw)
        ? sharedObjectsRaw
        : path.resolve(repoPath, sharedObjectsRaw);

      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "q3code-cp-"));
      const tmpIndex = path.join(tmpRoot, "index");
      const quarantineObjectsDir = path.join(tmpRoot, "objects");
      await fs.mkdir(quarantineObjectsDir, { recursive: true });

      const isolatedEnv: Record<string, string> = {
        ...commitEnv,
        GIT_INDEX_FILE: tmpIndex,
        GIT_OBJECT_DIRECTORY: quarantineObjectsDir,
        GIT_ALTERNATE_OBJECT_DIRECTORIES: sharedObjectsDir,
      };

      try {
        // Seed temp index from HEAD so unmodified tracked files are preserved
        await this.git.exec(["read-tree", headSha], {
          cwd: repoPath,
          envOverrides: isolatedEnv,
        });

        // Collect tracked files + untracked non-ignored files, excluding nested git repos
        const trackedOut = (await this.git.exec(["ls-files", "-z"], { cwd: repoPath })).stdout;
        const untrackedOut = (
          await this.git.exec(["ls-files", "--others", "--exclude-standard", "-z"], {
            cwd: repoPath,
          })
        ).stdout;

        const candidates = new Set<string>();
        for (const item of trackedOut.split("\0")) {
          if (item.length > 0) candidates.add(item);
        }
        for (const item of untrackedOut.split("\0")) {
          if (item.length > 0) candidates.add(item);
        }

        const toStage: string[] = [];
        for (const relPath of candidates) {
          if (await isInsideNestedGitRepo(repoPath, relPath)) {
            continue;
          }
          toStage.push(relPath);
        }

        if (toStage.length > 0) {
          const payload = `${toStage.join("\0")}\0`;
          await this.git.exec(["update-index", "--add", "--remove", "-z", "--stdin"], {
            cwd: repoPath,
            stdin: payload,
            envOverrides: isolatedEnv,
          });
        }

        treeSha = (
          await this.git.exec(["write-tree"], {
            cwd: repoPath,
            envOverrides: isolatedEnv,
          })
        ).stdout.trim();

        commitSha = (
          await this.git.exec(["commit-tree", treeSha, "-p", headSha, "-m", label], {
            cwd: repoPath,
            envOverrides: isolatedEnv,
          })
        ).stdout.trim();

        // Publish quarantined objects into shared git objects dir BEFORE updating the hidden ref
        await publishQuarantinedObjects(quarantineObjectsDir, sharedObjectsDir);

        await this.git.exec(["update-ref", refName, commitSha], {
          cwd: repoPath,
        });
      } finally {
        await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
      }
    }

    let checkpoint: CheckpointRecord | undefined;
    if (this.db) {
      checkpoint = this.db.createCheckpoint({
        threadId,
        ordinal,
        refName,
        headSha,
        scopeHash,
        label,
        commitSha,
        treeSha,
        ...(input.runId !== undefined ? { runId: input.runId } : {}),
        ...(input.summary !== undefined ? { summary: input.summary } : {}),
      });
    }

    return {
      ...(checkpoint !== undefined ? { checkpoint } : {}),
      refName,
      scopeHash,
      ordinal,
      commitSha,
      treeSha,
      headSha,
      fastPath,
    };
  }

  async listCheckpointRefs(repoPath: string, threadId: string): Promise<CheckpointRefEntry[]> {
    const scopeHash = computeScopeHash(threadId);
    const prefix = `refs/q3code/checkpoints/${scopeHash}/`;
    const res = await this.git.exec(["for-each-ref", "--format=%(refname) %(objectname)", prefix], {
      cwd: repoPath,
    });
    const entries: CheckpointRefEntry[] = [];
    for (const line of res.stdout.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const [refName, oid] = trimmed.split(" ");
      if (!refName || !oid) continue;
      const ordStr = refName.slice(prefix.length);
      const ordinal = Number.parseInt(ordStr, 10);
      if (Number.isNaN(ordinal)) continue;
      entries.push({ refName, ordinal, oid });
    }
    entries.sort((a, b) => a.ordinal - b.ordinal);
    return entries;
  }

  private async getNextRefOrdinal(repoPath: string, threadId: string): Promise<number> {
    const refs = await this.listCheckpointRefs(repoPath, threadId);
    const last = refs[refs.length - 1];
    return last ? last.ordinal + 1 : 1;
  }

  async restoreCheckpoint(input: RestoreCheckpointInput): Promise<RestoreCheckpointResult> {
    const { repoPath, threadId } = input;
    let targetOid = input.oid;
    let targetOrdinal = input.ordinal;
    let dbCheckpoint: CheckpointRecord | undefined;

    if (input.checkpointId && this.db) {
      dbCheckpoint = this.db.getCheckpoint(input.checkpointId);
      if (!dbCheckpoint) {
        throw new Error(`Checkpoint not found: ${input.checkpointId}`);
      }
      targetOid = dbCheckpoint.commitSha;
      targetOrdinal = dbCheckpoint.ordinal;
    } else if (targetOrdinal !== undefined && !targetOid) {
      const scopeHash = computeScopeHash(threadId);
      const refName = buildCheckpointRefName(scopeHash, targetOrdinal);
      targetOid = (
        await this.git.exec(["rev-parse", "--verify", refName], {
          cwd: repoPath,
        })
      ).stdout.trim();
    }

    if (!targetOid) {
      throw new Error("restoreCheckpoint requires checkpointId, ordinal, or oid");
    }
    assertSafeRefName(targetOid);

    // 1. Restore working tree and staged index from checkpoint snapshot
    await this.git.exec(["restore", "--source", targetOid, "--worktree", "--staged", "--", "."], {
      cwd: repoPath,
    });

    // 2. Iterative `git clean -fd` (up to 4 passes) to remove untracked files/dirs added after checkpoint
    let cleanPasses = 0;
    for (let pass = 0; pass < MAX_CLEAN_PASSES; pass++) {
      const before = (
        await this.git.exec(["status", "--porcelain=v1", "-uall"], {
          cwd: repoPath,
        })
      ).stdout;
      const hasUntracked = before.split("\n").some((line) => line.startsWith("?? "));
      if (!hasUntracked) {
        break;
      }
      await this.git.exec(["clean", "-fd"], { cwd: repoPath });
      cleanPasses += 1;
    }

    // 3. Reset staging index quietly so working tree reflects exact snapshot relative to HEAD
    await this.git.exec(["reset", "--quiet"], { cwd: repoPath });

    // 4. Delete stale hidden checkpoint refs above target ordinal
    const deletedRefs: string[] = [];
    if (targetOrdinal !== undefined) {
      const allRefs = await this.listCheckpointRefs(repoPath, threadId);
      for (const entry of allRefs) {
        if (entry.ordinal > targetOrdinal) {
          await this.git.exec(["update-ref", "-d", entry.refName], {
            cwd: repoPath,
          });
          deletedRefs.push(entry.refName);
        }
      }

      if (this.db) {
        const allDbCheckpoints = this.db.listCheckpoints(threadId);
        const now = new Date().toISOString();
        for (const cp of allDbCheckpoints) {
          if (cp.ordinal > targetOrdinal) {
            this.db.updateCheckpoint(cp.id, { status: "superseded" });
          } else if (dbCheckpoint && cp.id === dbCheckpoint.id) {
            this.db.updateCheckpoint(cp.id, {
              status: "restored",
              restoredAt: now,
            });
          }
        }
      }
    }

    return {
      restoredOid: targetOid,
      deletedRefs,
      cleanPasses,
    };
  }
}
