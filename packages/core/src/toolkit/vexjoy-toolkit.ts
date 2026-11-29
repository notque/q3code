import { execFile as nodeExecFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  ToolkitCommandResult,
  ToolkitInstallPlan,
  ToolkitInstallResult,
  ToolkitPlannedCommand,
  ToolkitRuntimeStatus,
  ToolkitStatus,
  ToolkitTarget,
} from "@q3code/contracts";

export const DEFAULT_VEXJOY_REPO_URL = "https://github.com/notque/vexjoy-agent.git";

export const VALID_TOOLKIT_TARGETS: readonly ToolkitTarget[] = [
  "all",
  "claude",
  "codex",
  "factory",
  "hermes",
  "reasonix",
  "antigravity",
] as const;

const VALID_TARGET_SET = new Set<string>(VALID_TOOLKIT_TARGETS);

interface RuntimeSpec {
  target: Exclude<ToolkitTarget, "all">;
  label: string;
  dirName: string;
}

const RUNTIME_SPECS: readonly RuntimeSpec[] = [
  { target: "claude", label: "Claude Code", dirName: ".claude" },
  { target: "codex", label: "Codex", dirName: ".codex" },
  { target: "antigravity", label: "Antigravity", dirName: ".gemini" },
  { target: "factory", label: "Factory", dirName: ".factory" },
  { target: "hermes", label: "Hermes", dirName: ".hermes" },
  { target: "reasonix", label: "Reasonix", dirName: ".reasonix" },
];

export interface ExecFileOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    timeoutMs?: number;
  },
) => Promise<ExecFileOutput>;

export interface VexjoyToolkitManagerOptions {
  homeDir?: string;
  repoUrl?: string;
  defaultRepoDir?: string;
  execFileFn?: ExecFileFn;
}

function defaultExecFile(
  file: string,
  args: readonly string[],
  options: { cwd: string; env: Record<string, string>; timeoutMs?: number },
): Promise<ExecFileOutput> {
  return new Promise<ExecFileOutput>((resolveExec) => {
    nodeExecFile(
      file,
      [...args],
      {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        timeout: options.timeoutMs ?? 120_000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolveExec({
            exitCode: 0,
            stdout: String(stdout ?? ""),
            stderr: String(stderr ?? ""),
          });
          return;
        }
        const errWithCode = error as Error & { code?: number | string };
        const exitCode = typeof errWithCode.code === "number" ? errWithCode.code : 1;
        resolveExec({
          exitCode,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? error.message),
        });
      },
    );
  });
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await fs.stat(targetPath);
    return true;
  } catch {
    return false;
  }
}

export function validateToolkitTarget(target?: string): ToolkitTarget {
  const effective = target ?? "all";
  if (!VALID_TARGET_SET.has(effective)) {
    throw new Error(
      `Invalid toolkit target "${effective}". Allowed targets: ${VALID_TOOLKIT_TARGETS.join(", ")}`,
    );
  }
  return effective as ToolkitTarget;
}

export function validateToolkitRepoDir(rawRepoDir: string | undefined, homeDir: string): string {
  if (rawRepoDir === undefined || rawRepoDir.trim() === "") {
    return path.resolve(homeDir, "vexjoy-agent");
  }
  const trimmed = rawRepoDir.trim();
  if (trimmed.includes("\0")) {
    throw new Error("Toolkit repository path must not contain NUL bytes");
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`Toolkit repository path must not start with "-": ${trimmed}`);
  }
  const expanded =
    trimmed === "~"
      ? homeDir
      : trimmed.startsWith("~/")
        ? path.join(homeDir, trimmed.slice(2))
        : trimmed;
  return path.resolve(expanded);
}

function formatCommandDisplay(
  command: string,
  args: readonly string[],
  env?: Record<string, string>,
): string {
  const envPrefix = env
    ? `${Object.entries(env)
        .map(([k, v]) => `${k}=${v}`)
        .join(" ")} `
    : "";
  return `${envPrefix}${command} ${args.join(" ")}`.trim();
}

function computePlanSha256(
  repoDir: string,
  target: ToolkitTarget,
  commands: readonly ToolkitPlannedCommand[],
): string {
  const payload = JSON.stringify({
    repoDir,
    target,
    commands: commands.map((c) => ({
      step: c.step,
      command: c.command,
      args: c.args,
      cwd: c.cwd,
      env: c.env ?? {},
    })),
  });
  return createHash("sha256").update(payload).digest("hex");
}

/**
 * Opt-in VexJoy Agent Toolkit manager.
 * - `getStatus` and `previewInstall` are 100% local and perform zero network calls.
 * - `install` refuses unless `confirmed === true` and runs explicit literal argv commands (`shell: false`).
 * - `doctor` runs local verification only (`PYTHONPATH=scripts python3 -m vexinstall doctor`).
 */
export class VexjoyToolkitManager {
  private readonly homeDir: string;
  private readonly repoUrl: string;
  private readonly defaultRepoDir?: string;
  private readonly defaultExecFileFn: ExecFileFn;

  constructor(options: VexjoyToolkitManagerOptions = {}) {
    this.homeDir = path.resolve(options.homeDir ?? os.homedir());
    this.repoUrl = options.repoUrl ?? DEFAULT_VEXJOY_REPO_URL;
    this.defaultRepoDir = options.defaultRepoDir;
    this.defaultExecFileFn = options.execFileFn ?? defaultExecFile;
  }

  resolveRepoDir(repoDir?: string): string {
    return validateToolkitRepoDir(repoDir ?? this.defaultRepoDir, this.homeDir);
  }

  /**
   * Passive local status check. Performs zero outbound network calls.
   */
  async getStatus(repoDir?: string): Promise<ToolkitStatus> {
    const resolvedRepoDir = this.resolveRepoDir(repoDir);
    const installed = await pathExists(resolvedRepoDir);
    const hasInstaller =
      installed && (await pathExists(path.join(resolvedRepoDir, "scripts", "vexinstall")));

    const runtimes: ToolkitRuntimeStatus[] = await Promise.all(
      RUNTIME_SPECS.map(async (spec) => {
        const configDir = path.join(this.homeDir, spec.dirName);
        const detected = await pathExists(configDir);
        return {
          target: spec.target,
          label: spec.label,
          configDir,
          detected,
        };
      }),
    );

    return {
      repoDir: resolvedRepoDir,
      repoUrl: this.repoUrl,
      installed,
      hasInstaller,
      runtimes,
      checkedAt: new Date().toISOString(),
    };
  }

  /**
   * Builds the exact deterministic command plan and SHA-256 digest without running anything.
   */
  async previewInstall(
    options: {
      repoDir?: string;
      target?: ToolkitTarget;
    } = {},
  ): Promise<ToolkitInstallPlan> {
    const resolvedRepoDir = this.resolveRepoDir(options.repoDir);
    const target = validateToolkitTarget(options.target);
    const status = await this.getStatus(resolvedRepoDir);
    const willClone = !status.installed;

    const commands: ToolkitPlannedCommand[] = [];
    if (willClone) {
      const cloneArgs = ["clone", "--", this.repoUrl, resolvedRepoDir];
      commands.push({
        step: "clone",
        command: "git",
        args: cloneArgs,
        cwd: path.dirname(resolvedRepoDir),
        display: formatCommandDisplay("git", cloneArgs),
      });
    }

    const applyArgs = ["-m", "vexinstall", "apply", "--target", target];
    const pyEnv = { PYTHONPATH: "scripts" };
    commands.push({
      step: "apply",
      command: "python3",
      args: applyArgs,
      cwd: resolvedRepoDir,
      env: pyEnv,
      display: formatCommandDisplay("python3", applyArgs, pyEnv),
    });

    const doctorArgs = ["-m", "vexinstall", "doctor", "--target", target];
    commands.push({
      step: "doctor",
      command: "python3",
      args: doctorArgs,
      cwd: resolvedRepoDir,
      env: pyEnv,
      display: formatCommandDisplay("python3", doctorArgs, pyEnv),
    });

    return {
      repoDir: resolvedRepoDir,
      repoUrl: this.repoUrl,
      target,
      willClone,
      commands,
      planSha256: computePlanSha256(resolvedRepoDir, target, commands),
      createdAt: new Date().toISOString(),
    };
  }

  /**
   * Executes the install/sync plan ONLY when `confirmed === true`.
   */
  async install(options: {
    repoDir?: string;
    target?: ToolkitTarget;
    confirmed: boolean;
    execFileFn?: ExecFileFn;
  }): Promise<ToolkitInstallResult> {
    if (options.confirmed !== true) {
      throw new Error(
        "Explicit user confirmation required: pass confirmed=true (or --yes) after reviewing the install plan.",
      );
    }

    const plan = await this.previewInstall({
      repoDir: options.repoDir,
      target: options.target,
    });
    const execFn = options.execFileFn ?? this.defaultExecFileFn;
    const steps: ToolkitCommandResult[] = [];
    let doctorResult: ToolkitCommandResult | undefined;

    for (const cmd of plan.commands) {
      if (cmd.step === "clone") {
        await fs.mkdir(cmd.cwd, { recursive: true });
      }
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined) {
          env[k] = v;
        }
      }
      if (cmd.env) {
        Object.assign(env, cmd.env);
      }

      const output = await execFn(cmd.command, cmd.args, {
        cwd: cmd.cwd,
        env,
      });
      const stepResult: ToolkitCommandResult = {
        step: cmd.step,
        display: cmd.display,
        exitCode: output.exitCode,
        stdout: output.stdout,
        stderr: output.stderr,
        ok: output.exitCode === 0,
      };
      steps.push(stepResult);
      if (cmd.step === "doctor") {
        doctorResult = stepResult;
      }
      if (!stepResult.ok) {
        return {
          ok: false,
          repoDir: plan.repoDir,
          target: plan.target,
          planSha256: plan.planSha256,
          steps,
          ...(doctorResult ? { doctor: doctorResult } : {}),
        };
      }
    }

    return {
      ok: true,
      repoDir: plan.repoDir,
      target: plan.target,
      planSha256: plan.planSha256,
      steps,
      ...(doctorResult ? { doctor: doctorResult } : {}),
    };
  }

  /**
   * Runs local `vexinstall doctor` with zero network calls.
   */
  async doctor(
    options: {
      repoDir?: string;
      target?: ToolkitTarget;
      execFileFn?: ExecFileFn;
    } = {},
  ): Promise<ToolkitCommandResult> {
    const resolvedRepoDir = this.resolveRepoDir(options.repoDir);
    const target = validateToolkitTarget(options.target);
    const status = await this.getStatus(resolvedRepoDir);
    if (!status.installed || !status.hasInstaller) {
      throw new Error(
        `VexJoy Agent toolkit is not installed at "${resolvedRepoDir}". Run install first.`,
      );
    }

    const args = ["-m", "vexinstall", "doctor", "--target", target];
    const pyEnv = { PYTHONPATH: "scripts" };
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined) {
        env[k] = v;
      }
    }
    Object.assign(env, pyEnv);

    const execFn = options.execFileFn ?? this.defaultExecFileFn;
    const output = await execFn("python3", args, {
      cwd: resolvedRepoDir,
      env,
    });

    return {
      step: "doctor",
      display: formatCommandDisplay("python3", args, pyEnv),
      exitCode: output.exitCode,
      stdout: output.stdout,
      stderr: output.stderr,
      ok: output.exitCode === 0,
    };
  }
}
