import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { ApprovedCommand, GitHookDigest } from "@q3code/contracts";
import type { Q3Database } from "../db/database.js";
import type { GitRunner } from "./git-runner.js";

export class ApprovalRequiredError extends Error {
  readonly pattern: string;
  readonly sha256: string;

  constructor(pattern: string, sha256: string, message?: string) {
    super(message ?? `User approval required for "${pattern}" (sha256: ${sha256})`);
    this.name = "ApprovalRequiredError";
    this.pattern = pattern;
    this.sha256 = sha256;
  }
}

export class ApprovalDigestMismatchError extends Error {
  readonly pattern: string;
  readonly expectedSha256: string;
  readonly actualSha256: string;

  constructor(pattern: string, expectedSha256: string, actualSha256: string) {
    super(
      `TOCTOU digest mismatch for "${pattern}": expected ${expectedSha256}, actual ${actualSha256}`,
    );
    this.name = "ApprovalDigestMismatchError";
    this.pattern = pattern;
    this.expectedSha256 = expectedSha256;
    this.actualSha256 = actualSha256;
  }
}

export interface ApproveCommandInput {
  projectId: string;
  pattern: string;
  sha256: string;
  scope?: "once" | "session" | "project";
  approvedBy: string;
}

export interface VerifyDigestInput {
  projectId: string;
  pattern: string;
  filePath?: string;
  commandText?: string;
  expectedSha256?: string;
}

export interface VerifyDigestResult {
  verified: true;
  sha256: string;
  approval: ApprovedCommand;
}

const DEFAULT_PUSH_HOOKS = ["pre-push", "reference-transaction"] as const;

export function computeBufferSha256(content: Buffer | Uint8Array | string): string {
  return createHash("sha256").update(content).digest("hex");
}

export function computeCommandSha256(commandText: string): string {
  return computeBufferSha256(Buffer.from(commandText, "utf8"));
}

export async function computeFileSha256(filePath: string): Promise<string> {
  let flags = fsConstants.O_RDONLY;
  if (typeof fsConstants.O_NOFOLLOW === "number") {
    flags |= fsConstants.O_NOFOLLOW;
  }
  const handle = await fs.open(filePath, flags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new Error(`Refusing to hash non-regular file: ${filePath}`);
    }
    const content = await handle.readFile();
    return computeBufferSha256(content);
  } finally {
    await handle.close();
  }
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.lstat(filePath);
    if (!stat.isFile()) {
      return false;
    }
    await fs.access(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export class ApprovalGate {
  private readonly db: Q3Database;
  private readonly git: GitRunner;

  constructor(db: Q3Database, git: GitRunner) {
    this.db = db;
    this.git = git;
  }

  /**
   * Inspects executable Git push hooks (`pre-push`, `reference-transaction`, or custom names)
   * and computes deterministic SHA-256 digests over their exact file contents.
   */
  async inspectHooks(
    repoPath: string,
    projectId: string,
    hookNames: readonly string[] = DEFAULT_PUSH_HOOKS,
  ): Promise<GitHookDigest[]> {
    // Read local repo hooksPath config (unaffected by -c core.hooksPath=/dev/null),
    // falling back to `<git-common-dir>/hooks`.
    const localHooksCfg = await this.git.exec(["config", "--local", "--get", "core.hooksPath"], {
      cwd: repoPath,
      allowNonZero: true,
    });
    let hooksDir: string;
    const configuredHooksPath = localHooksCfg.exitCode === 0 ? localHooksCfg.stdout.trim() : "";
    if (configuredHooksPath.length > 0) {
      hooksDir = path.isAbsolute(configuredHooksPath)
        ? configuredHooksPath
        : path.resolve(repoPath, configuredHooksPath);
    } else {
      const commonDirRes = await this.git.exec(["rev-parse", "--git-common-dir"], {
        cwd: repoPath,
      });
      const commonDirRaw = commonDirRes.stdout.trim();
      const commonDir = path.isAbsolute(commonDirRaw)
        ? commonDirRaw
        : path.resolve(repoPath, commonDirRaw);
      hooksDir = path.join(commonDir, "hooks");
    }

    const digests: GitHookDigest[] = [];
    for (const name of hookNames) {
      const hookPath = path.join(hooksDir, name);
      let stat: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        stat = await fs.lstat(hookPath);
      } catch {
        continue;
      }
      if (!stat.isFile()) {
        continue;
      }
      const executable = await isExecutableFile(hookPath);
      const sha256 = await computeFileSha256(hookPath);
      const pattern = `git-hook:${name}`;
      const approval = this.db.findApprovedCommand(projectId, pattern, sha256);

      digests.push({
        name,
        path: hookPath,
        sha256,
        executable,
        approved: approval !== undefined,
        ...(approval?.approvedAt !== undefined ? { approvedAt: approval.approvedAt } : {}),
      });
    }

    return digests;
  }

  /**
   * Inspects a repo setup script and returns its digest + approval state.
   */
  async inspectSetupScript(
    scriptPath: string,
    projectId: string,
    patternName?: string,
  ): Promise<{
    pattern: string;
    path: string;
    sha256: string;
    executable: boolean;
    approved: boolean;
    approvedAt?: string;
  }> {
    const resolved = path.resolve(scriptPath);
    const sha256 = await computeFileSha256(resolved);
    const executable = await isExecutableFile(resolved);
    const pattern = patternName ?? `setup-script:${path.basename(resolved)}`;
    const approval = this.db.findApprovedCommand(projectId, pattern, sha256);

    return {
      pattern,
      path: resolved,
      sha256,
      executable,
      approved: approval !== undefined,
      ...(approval?.approvedAt !== undefined ? { approvedAt: approval.approvedAt } : {}),
    };
  }

  /**
   * User-only write method recording an explicit approval for a hook, setup script,
   * or command text bound to its exact SHA-256 digest.
   */
  approveCommand(input: ApproveCommandInput): ApprovedCommand {
    if (!input.approvedBy || input.approvedBy.trim().length === 0) {
      throw new Error("approveCommand requires a non-empty approvedBy user identifier");
    }
    if (!/^[a-f0-9]{64}$/i.test(input.sha256)) {
      throw new Error("approveCommand requires a valid 64-char hex sha256 digest");
    }
    return this.db.createApprovedCommand({
      projectId: input.projectId,
      pattern: input.pattern,
      sha256: input.sha256.toLowerCase(),
      scope: input.scope ?? "project",
      approvedBy: input.approvedBy,
    });
  }

  isApproved(projectId: string, pattern: string, sha256: string): boolean {
    return this.db.findApprovedCommand(projectId, pattern, sha256.toLowerCase()) !== undefined;
  }

  /**
   * Re-hashes the target file or command text immediately before execution to block TOCTOU
   * tampering, verifying both `expectedSha256` (if provided) and DB approval status.
   */
  async verifyDigestBeforeExec(input: VerifyDigestInput): Promise<VerifyDigestResult> {
    let actualSha256: string;
    if (input.filePath !== undefined) {
      actualSha256 = await computeFileSha256(input.filePath);
    } else if (input.commandText !== undefined) {
      actualSha256 = computeCommandSha256(input.commandText);
    } else {
      throw new Error("verifyDigestBeforeExec requires either filePath or commandText");
    }

    if (
      input.expectedSha256 !== undefined &&
      input.expectedSha256.toLowerCase() !== actualSha256.toLowerCase()
    ) {
      throw new ApprovalDigestMismatchError(
        input.pattern,
        input.expectedSha256.toLowerCase(),
        actualSha256.toLowerCase(),
      );
    }

    const approval = this.db.findApprovedCommand(
      input.projectId,
      input.pattern,
      actualSha256.toLowerCase(),
    );
    if (!approval) {
      throw new ApprovalRequiredError(input.pattern, actualSha256.toLowerCase());
    }

    return {
      verified: true,
      sha256: actualSha256.toLowerCase(),
      approval,
    };
  }
}
