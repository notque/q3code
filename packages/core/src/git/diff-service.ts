import fs from "node:fs/promises";
import path from "node:path";
import type {
  DiffHunk,
  DiffLine,
  DiffScope,
  FileDiffPatch,
  FileDiffStatus,
  FileDiffSummary,
  GitStatusSummary,
} from "@q3code/contracts";
import { type GitRunner, assertSafePathspec, assertSafeRefName } from "./git-runner.js";

export interface DiffOptions {
  repoPath: string;
  scope: DiffScope;
  /** For scope === "turn" */
  fromRef?: string;
  toRef?: string;
  startHead?: string;
  endHead?: string;
  /** For scope === "branch" */
  baseBranch?: string;
  includeWorkingTree?: boolean;
}

export function parseUnifiedDiff(rawDiff: string): FileDiffPatch[] {
  const patches: FileDiffPatch[] = [];
  if (!rawDiff || rawDiff.trim().length === 0) {
    return patches;
  }

  const lines = rawDiff.split("\n");
  let current: FileDiffPatch | null = null;
  let currentHunk: DiffHunk | null = null;
  let currentRawLines: string[] = [];
  let oldLine = 0;
  let newLine = 0;

  const flushCurrent = () => {
    if (current) {
      current.rawPatch = currentRawLines.join("\n");
      patches.push(current);
    }
    current = null;
    currentHunk = null;
    currentRawLines = [];
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flushCurrent();
      const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      const oldPath = match?.[1];
      const newPath = match?.[2] ?? "";
      current = {
        path: newPath,
        ...(oldPath && oldPath !== newPath ? { oldPath } : {}),
        status: "modified",
        binary: false,
        additions: 0,
        deletions: 0,
        hunks: [],
      };
      currentRawLines.push(line);
      continue;
    }

    if (!current) {
      continue;
    }
    currentRawLines.push(line);

    if (line.startsWith("new file mode ")) {
      current.status = "added";
      continue;
    }
    if (line.startsWith("deleted file mode ")) {
      current.status = "deleted";
      continue;
    }
    if (line.startsWith("rename from ")) {
      current.status = "renamed";
      current.oldPath = line.slice("rename from ".length);
      continue;
    }
    if (line.startsWith("rename to ")) {
      current.path = line.slice("rename to ".length);
      continue;
    }
    if (line.startsWith("copy from ")) {
      current.status = "copied";
      current.oldPath = line.slice("copy from ".length);
      continue;
    }
    if (line.startsWith("copy to ")) {
      current.path = line.slice("copy to ".length);
      continue;
    }
    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      current.binary = true;
      continue;
    }

    const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunkMatch && hunkMatch[1] !== undefined && hunkMatch[3] !== undefined) {
      const oldStart = Number.parseInt(hunkMatch[1], 10);
      const oldLines = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3], 10);
      const newLines = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      oldLine = oldStart;
      newLine = newStart;
      currentHunk = {
        header: line,
        oldStart,
        oldLines,
        newStart,
        newLines,
        lines: [],
      };
      current.hunks.push(currentHunk);
      continue;
    }

    if (!currentHunk) {
      continue;
    }

    if (line.startsWith("+")) {
      const diffLine: DiffLine = {
        type: "add",
        content: line.slice(1),
        newLineNumber: newLine,
      };
      newLine += 1;
      current.additions += 1;
      currentHunk.lines.push(diffLine);
    } else if (line.startsWith("-")) {
      const diffLine: DiffLine = {
        type: "delete",
        content: line.slice(1),
        oldLineNumber: oldLine,
      };
      oldLine += 1;
      current.deletions += 1;
      currentHunk.lines.push(diffLine);
    } else if (line.startsWith(" ")) {
      const diffLine: DiffLine = {
        type: "context",
        content: line.slice(1),
        oldLineNumber: oldLine,
        newLineNumber: newLine,
      };
      oldLine += 1;
      newLine += 1;
      currentHunk.lines.push(diffLine);
    }
  }

  flushCurrent();
  return patches;
}

const MAX_UNTRACKED_DIFF_BYTES = 2 * 1024 * 1024; // 2 MiB

function buildTruncatedUntrackedPatch(filePath: string, sizeBytes: number): FileDiffPatch {
  const marker = `[truncated: untracked file exceeds ${MAX_UNTRACKED_DIFF_BYTES} byte cap (${sizeBytes} bytes)]`;
  return {
    path: filePath,
    status: "untracked",
    binary: false,
    additions: 1,
    deletions: 0,
    hunks: [
      {
        header: "@@ -0,0 +1,1 @@",
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: 1,
        lines: [{ type: "add", content: marker, newLineNumber: 1 }],
      },
    ],
    rawPatch: [
      `diff --git a/${filePath} b/${filePath}`,
      "new file mode 100644",
      "--- /dev/null",
      `+++ b/${filePath}`,
      "@@ -0,0 +1,1 @@",
      `+${marker}`,
    ].join("\n"),
  };
}

function buildUntrackedPatch(filePath: string, content: Buffer): FileDiffPatch {
  const isBinary = content.subarray(0, 8192).includes(0);
  if (isBinary) {
    return {
      path: filePath,
      status: "untracked",
      binary: true,
      additions: 0,
      deletions: 0,
      hunks: [],
    };
  }

  const text = content.toString("utf8");
  const rawLines = text.length === 0 ? [] : text.replace(/\n$/, "").split("\n");
  const diffLines: DiffLine[] = rawLines.map((line, idx) => ({
    type: "add",
    content: line,
    newLineNumber: idx + 1,
  }));

  const hunks: DiffHunk[] =
    diffLines.length > 0
      ? [
          {
            header: `@@ -0,0 +1,${diffLines.length} @@`,
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: diffLines.length,
            lines: diffLines,
          },
        ]
      : [];

  const rawPatch = [
    `diff --git a/${filePath} b/${filePath}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${filePath}`,
    ...(hunks[0] ? [hunks[0].header, ...diffLines.map((l) => `+${l.content}`)] : []),
  ].join("\n");

  return {
    path: filePath,
    status: "untracked",
    binary: false,
    additions: diffLines.length,
    deletions: 0,
    hunks,
    rawPatch,
  };
}

function toSummary(patch: FileDiffPatch): FileDiffSummary {
  return {
    path: patch.path,
    ...(patch.oldPath !== undefined ? { oldPath: patch.oldPath } : {}),
    status: patch.status,
    additions: patch.additions,
    deletions: patch.deletions,
    binary: patch.binary,
  };
}

export class DiffService {
  private readonly git: GitRunner;

  constructor(git: GitRunner) {
    this.git = git;
  }

  async getDiffPatches(options: DiffOptions): Promise<FileDiffPatch[]> {
    const { repoPath, scope } = options;

    if (scope === "working-tree") {
      const diffRes = await this.git.exec(["diff", "HEAD", "--no-ext-diff", "--find-renames"], {
        cwd: repoPath,
        allowNonZero: true,
      });
      const patches = diffRes.exitCode === 0 ? parseUnifiedDiff(diffRes.stdout) : [];

      // Include untracked non-ignored files
      const untrackedOut = (
        await this.git.exec(["ls-files", "--others", "--exclude-standard", "-z"], {
          cwd: repoPath,
        })
      ).stdout;
      const untrackedFiles = untrackedOut.split("\0").filter(Boolean);
      for (const relPath of untrackedFiles) {
        try {
          const fullPath = path.join(repoPath, relPath);
          const stat = await fs.lstat(fullPath);
          if (!stat.isFile()) continue;
          if (stat.size > MAX_UNTRACKED_DIFF_BYTES) {
            patches.push(buildTruncatedUntrackedPatch(relPath, stat.size));
            continue;
          }
          const buf = await fs.readFile(fullPath);
          patches.push(buildUntrackedPatch(relPath, buf));
        } catch {
          // Ignore transient or unreadable untracked file
        }
      }
      return patches;
    }

    if (scope === "turn") {
      if (!options.fromRef || !options.toRef) {
        throw new Error('Diff scope "turn" requires fromRef and toRef');
      }
      assertSafeRefName(options.fromRef);
      assertSafeRefName(options.toRef);

      const diffRes = await this.git.exec(
        ["diff", "--no-ext-diff", "--find-renames", options.fromRef, options.toRef],
        { cwd: repoPath },
      );
      let patches = parseUnifiedDiff(diffRes.stdout);

      // startHead..endHead authored-path filtering when HEAD moved during the turn
      if (options.startHead && options.endHead && options.startHead !== options.endHead) {
        assertSafeRefName(options.startHead);
        assertSafeRefName(options.endHead);

        const authoredCommitted = (
          await this.git.exec(["diff", "--name-only", `${options.startHead}..${options.endHead}`], {
            cwd: repoPath,
          })
        ).stdout
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean);

        const uncommittedInEnd = (
          await this.git.exec(["diff", "--name-only", options.endHead, options.toRef], {
            cwd: repoPath,
          })
        ).stdout
          .split("\n")
          .map((s) => s.trim())
          .filter(Boolean);

        const authoredSet = new Set<string>([...authoredCommitted, ...uncommittedInEnd]);
        if (authoredSet.size > 0) {
          patches = patches.filter(
            (p) =>
              authoredSet.has(p.path) || (p.oldPath !== undefined && authoredSet.has(p.oldPath)),
          );
        }
      }

      return patches;
    }

    // scope === "branch"
    const baseBranch = options.baseBranch ?? "main";
    assertSafeRefName(baseBranch);
    const mergeBase = (
      await this.git.exec(["merge-base", baseBranch, "HEAD"], { cwd: repoPath })
    ).stdout.trim();

    const diffArgs = options.includeWorkingTree
      ? ["diff", "--no-ext-diff", "--find-renames", mergeBase]
      : ["diff", "--no-ext-diff", "--find-renames", mergeBase, "HEAD"];

    const diffRes = await this.git.exec(diffArgs, { cwd: repoPath });
    return parseUnifiedDiff(diffRes.stdout);
  }

  async getDiffSummary(options: DiffOptions): Promise<FileDiffSummary[]> {
    const patches = await this.getDiffPatches(options);
    return patches.map(toSummary);
  }

  async getDiffPatch(
    options: DiffOptions & { filePath: string },
  ): Promise<FileDiffPatch | undefined> {
    const patches = await this.getDiffPatches(options);
    return patches.find((p) => p.path === options.filePath || p.oldPath === options.filePath);
  }

  async stageFile(repoPath: string, filePath: string): Promise<void> {
    assertSafePathspec(filePath);
    await this.git.exec(["add", "--", filePath], { cwd: repoPath });
  }

  async unstageFile(repoPath: string, filePath: string): Promise<void> {
    assertSafePathspec(filePath);
    const res = await this.git.exec(["reset", "HEAD", "--", filePath], {
      cwd: repoPath,
      allowNonZero: true,
    });
    if (res.exitCode !== 0) {
      // Fallback for unborn HEAD
      await this.git.exec(["rm", "--cached", "--", filePath], {
        cwd: repoPath,
      });
    }
  }

  async stageHunk(repoPath: string, filePath: string, hunkIndex: number): Promise<void> {
    assertSafePathspec(filePath);
    const diffRes = await this.git.exec(["diff", "--no-ext-diff", "--", filePath], {
      cwd: repoPath,
    });
    const patches = parseUnifiedDiff(diffRes.stdout);
    const patch = patches[0];
    if (!patch) {
      throw new Error(`No unstaged diff found for file: ${filePath}`);
    }
    const hunk = patch.hunks[hunkIndex];
    if (!hunk) {
      throw new Error(`Hunk index ${hunkIndex} out of range for ${filePath}`);
    }

    const hunkBody = hunk.lines
      .map((l) =>
        l.type === "add"
          ? `+${l.content}`
          : l.type === "delete"
            ? `-${l.content}`
            : ` ${l.content}`,
      )
      .join("\n");

    const singleHunkPatch = [
      `diff --git a/${filePath} b/${filePath}`,
      `--- a/${filePath}`,
      `+++ b/${filePath}`,
      hunk.header,
      hunkBody,
      "",
    ].join("\n");

    await this.git.exec(["apply", "--cached", "--unidiff-zero", "-"], {
      cwd: repoPath,
      stdin: singleHunkPatch,
    });
  }

  async discardFile(repoPath: string, filePath: string): Promise<void> {
    assertSafePathspec(filePath);
    // Check if file is untracked
    const untrackedCheck = await this.git.exec(
      ["ls-files", "--others", "--exclude-standard", "--", filePath],
      { cwd: repoPath },
    );
    if (untrackedCheck.stdout.trim().length > 0) {
      const realRepo = await fs.realpath(repoPath);
      const fullPath = path.resolve(realRepo, filePath);
      const rel = path.relative(realRepo, fullPath);
      if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
        throw new Error(`Refusing to discard path outside repository: ${filePath}`);
      }
      const realParent = await fs.realpath(path.dirname(fullPath));
      const parentRel = path.relative(realRepo, realParent);
      if (parentRel.startsWith("..") || path.isAbsolute(parentRel)) {
        throw new Error(
          `Refusing to discard path with symlinked parent outside repository: ${filePath}`,
        );
      }
      await fs.rm(fullPath, { force: true });
      return;
    }
    await this.git.exec(["restore", "--worktree", "--staged", "--", filePath], {
      cwd: repoPath,
    });
  }

  async getStatusSummary(repoPath: string): Promise<GitStatusSummary> {
    const res = await this.git.exec(["status", "--porcelain=v2", "--branch"], {
      cwd: repoPath,
    });
    let branch = "HEAD";
    let headSha = "";
    let upstream: string | undefined;
    let ahead = 0;
    let behind = 0;
    let staged = 0;
    let unstaged = 0;
    let untracked = 0;
    let conflicted = 0;

    for (const line of res.stdout.split("\n")) {
      if (!line) continue;
      if (line.startsWith("# branch.oid ")) {
        const oid = line.slice("# branch.oid ".length).trim();
        headSha = oid === "(initial)" ? "" : oid;
      } else if (line.startsWith("# branch.head ")) {
        branch = line.slice("# branch.head ".length).trim();
      } else if (line.startsWith("# branch.upstream ")) {
        upstream = line.slice("# branch.upstream ".length).trim();
      } else if (line.startsWith("# branch.ab ")) {
        const match = /\+(\d+)\s+-(\d+)/.exec(line);
        if (match && match[1] !== undefined && match[2] !== undefined) {
          ahead = Number.parseInt(match[1], 10);
          behind = Number.parseInt(match[2], 10);
        }
      } else if (line.startsWith("1 ") || line.startsWith("2 ")) {
        const xy = line.slice(2, 4);
        if (xy[0] && xy[0] !== ".") staged += 1;
        if (xy[1] && xy[1] !== ".") unstaged += 1;
      } else if (line.startsWith("u ")) {
        conflicted += 1;
      } else if (line.startsWith("? ")) {
        untracked += 1;
      }
    }

    return {
      branch,
      headSha,
      ...(upstream !== undefined ? { upstream } : {}),
      ahead,
      behind,
      staged,
      unstaged,
      untracked,
      conflicted,
      clean: staged === 0 && unstaged === 0 && untracked === 0 && conflicted === 0,
    };
  }

  async commit(
    repoPath: string,
    message: string,
    author?: { name: string; email: string },
  ): Promise<{ sha: string }> {
    const envOverrides: Record<string, string> | undefined = author
      ? {
          GIT_AUTHOR_NAME: author.name,
          GIT_AUTHOR_EMAIL: author.email,
          GIT_COMMITTER_NAME: author.name,
          GIT_COMMITTER_EMAIL: author.email,
        }
      : undefined;

    await this.git.exec(["commit", "-m", message], {
      cwd: repoPath,
      ...(envOverrides ? { envOverrides } : {}),
    });
    const sha = (await this.git.exec(["rev-parse", "HEAD"], { cwd: repoPath })).stdout.trim();
    return { sha };
  }
}

export type { FileDiffStatus };
