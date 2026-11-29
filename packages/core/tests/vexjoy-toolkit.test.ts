import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_VEXJOY_REPO_URL,
  type ExecFileFn,
  VexjoyToolkitManager,
  validateToolkitRepoDir,
  validateToolkitTarget,
} from "../src/toolkit/vexjoy-toolkit.js";

describe("VexjoyToolkitManager", () => {
  const tempDirs: string[] = [];

  async function makeTempHome(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "q3-toolkit-test-"));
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

  it("performs passive local status detection with zero network or subprocess calls", async () => {
    const homeDir = await makeTempHome();
    const execSpy = vi.fn<ExecFileFn>();

    await fs.mkdir(path.join(homeDir, ".claude"), { recursive: true });
    await fs.mkdir(path.join(homeDir, ".gemini"), { recursive: true });

    const manager = new VexjoyToolkitManager({ homeDir, execFileFn: execSpy });
    const status = await manager.getStatus();

    expect(status.repoDir).toBe(path.join(homeDir, "vexjoy-agent"));
    expect(status.repoUrl).toBe(DEFAULT_VEXJOY_REPO_URL);
    expect(status.installed).toBe(false);
    expect(status.hasInstaller).toBe(false);
    expect(execSpy).not.toHaveBeenCalled();

    const byTarget = new Map(status.runtimes.map((r) => [r.target, r.detected]));
    expect(byTarget.get("claude")).toBe(true);
    expect(byTarget.get("antigravity")).toBe(true);
    expect(byTarget.get("codex")).toBe(false);
    expect(byTarget.get("hermes")).toBe(false);
  });

  it("detects an already-installed vexjoy-agent directory with scripts/vexinstall", async () => {
    const homeDir = await makeTempHome();
    const repoDir = path.join(homeDir, "vexjoy-agent");
    await fs.mkdir(path.join(repoDir, "scripts", "vexinstall"), { recursive: true });

    const manager = new VexjoyToolkitManager({ homeDir });
    const status = await manager.getStatus();

    expect(status.installed).toBe(true);
    expect(status.hasInstaller).toBe(true);

    const plan = await manager.previewInstall({ target: "claude" });
    expect(plan.willClone).toBe(false);
    expect(plan.commands.map((c) => c.step)).toEqual(["apply", "doctor"]);
    expect(plan.planSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("refuses install unless confirmed === true", async () => {
    const homeDir = await makeTempHome();
    const execSpy = vi.fn<ExecFileFn>();
    const manager = new VexjoyToolkitManager({ homeDir, execFileFn: execSpy });

    await expect(manager.install({ confirmed: false, target: "all" })).rejects.toThrow(
      /Explicit user confirmation required/,
    );
    expect(execSpy).not.toHaveBeenCalled();
  });

  it("rejects invalid targets and flag-like or NUL-byte paths", async () => {
    const homeDir = await makeTempHome();
    expect(() => validateToolkitTarget("invalid-runtime")).toThrow(/Invalid toolkit target/);
    expect(() => validateToolkitTarget("all; rm -rf /")).toThrow(/Invalid toolkit target/);
    expect(() => validateToolkitRepoDir("--upload-pack=evil", homeDir)).toThrow(
      /must not start with "-"/,
    );
    expect(() => validateToolkitRepoDir("/tmp/foo\0bar", homeDir)).toThrow(/NUL bytes/);
  });

  it("runs mocked clone, apply, and doctor in order when confirmed === true", async () => {
    const homeDir = await makeTempHome();
    const calls: Array<{
      file: string;
      args: readonly string[];
      cwd: string;
      pythonPath?: string;
    }> = [];
    const execSpy: ExecFileFn = async (file, args, opts) => {
      calls.push({
        file,
        args,
        cwd: opts.cwd,
        pythonPath: opts.env.PYTHONPATH,
      });
      return { exitCode: 0, stdout: `${file} ok\n`, stderr: "" };
    };

    const manager = new VexjoyToolkitManager({ homeDir, execFileFn: execSpy });
    const result = await manager.install({ confirmed: true, target: "codex" });

    expect(result.ok).toBe(true);
    expect(result.steps.map((s) => s.step)).toEqual(["clone", "apply", "doctor"]);
    expect(result.doctor?.ok).toBe(true);

    expect(calls).toHaveLength(3);
    expect(calls[0]?.file).toBe("git");
    expect(calls[0]?.args).toEqual([
      "clone",
      "--",
      DEFAULT_VEXJOY_REPO_URL,
      path.join(homeDir, "vexjoy-agent"),
    ]);
    expect(calls[1]?.file).toBe("python3");
    expect(calls[1]?.args).toEqual(["-m", "vexinstall", "apply", "--target", "codex"]);
    expect(calls[1]?.pythonPath).toBe("scripts");
    expect(calls[2]?.file).toBe("python3");
    expect(calls[2]?.args).toEqual(["-m", "vexinstall", "doctor", "--target", "codex"]);
    expect(calls[2]?.pythonPath).toBe("scripts");
  });

  it("runs local doctor when repo is installed and rejects when missing", async () => {
    const homeDir = await makeTempHome();
    const manager = new VexjoyToolkitManager({ homeDir });

    await expect(manager.doctor({ target: "all" })).rejects.toThrow(/not installed/);

    const repoDir = path.join(homeDir, "vexjoy-agent");
    await fs.mkdir(path.join(repoDir, "scripts", "vexinstall"), { recursive: true });

    const execSpy = vi.fn<ExecFileFn>(async () => ({
      exitCode: 0,
      stdout: "doctor passed\n",
      stderr: "",
    }));

    const doc = await manager.doctor({ target: "antigravity", execFileFn: execSpy });
    expect(doc.ok).toBe(true);
    expect(doc.stdout).toContain("doctor passed");
    expect(execSpy).toHaveBeenCalledWith(
      "python3",
      ["-m", "vexinstall", "doctor", "--target", "antigravity"],
      expect.objectContaining({
        cwd: repoDir,
        env: expect.objectContaining({ PYTHONPATH: "scripts" }),
      }),
    );
  });
});
