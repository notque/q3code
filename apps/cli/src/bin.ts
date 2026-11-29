import { pathToFileURL } from "node:url";
import type { ToolkitTarget } from "@q3code/contracts";
import { VexjoyToolkitManager, validateToolkitTarget } from "@q3code/core";
import { Q3LocalServer } from "./server.js";

export const CLI_VERSION = "0.1.0";

export type ToolkitSubcommand = "status" | "install" | "doctor";

export interface CliArgs {
  command: "serve" | "toolkit";
  toolkitSubcommand?: ToolkitSubcommand;
  toolkitDir?: string;
  toolkitTarget: ToolkitTarget;
  yes: boolean;
  host: string;
  port: number;
  socketPath?: string;
  dataDir?: string;
  uiDir?: string;
  noOpen: boolean;
  help: boolean;
  version: boolean;
}

export function formatCliHelp(): string {
  return [
    `q3code v${CLI_VERSION} - local-only coding agent workbench`,
    "",
    "Usage:",
    "  q3code [--port N] [--socket PATH] [--data-dir DIR] [--ui-dir DIR] [--no-open]",
    "  q3code toolkit status [--dir PATH]",
    "  q3code toolkit install [--dir PATH] [--target all|claude|codex|factory|hermes|reasonix|antigravity] [--yes]",
    "  q3code toolkit doctor [--dir PATH] [--target all|claude|codex|factory|hermes|reasonix|antigravity]",
    "",
    "Options:",
    "  --port <N>         Loopback TCP port on 127.0.0.1 (default: 0 for ephemeral port)",
    "  --socket <PATH>    Listen on a 0600 Unix domain socket instead of TCP",
    "  --data-dir <DIR>   Local SQLite and state directory",
    "  --ui-dir <DIR>     Override bundled UI static directory",
    "  --no-open          Do not print browser auto-open hint",
    "  --dir <PATH>       Toolkit repository path (default: ~/vexjoy-agent)",
    "  --target <TARGET>  Toolkit target runtime (default: all)",
    "  --yes              Confirm and execute the previewed toolkit install plan",
    "  --help, -h         Show this help message",
    "  --version, -v      Show CLI version",
  ].join("\n");
}

export function parseCliArgs(argv: string[]): CliArgs {
  const args: CliArgs = {
    command: "serve",
    toolkitTarget: "all",
    yes: false,
    host: "127.0.0.1",
    port: 0,
    noOpen: false,
    help: false,
    version: false,
  };

  let startIndex = 0;
  if (argv[0] === "toolkit") {
    args.command = "toolkit";
    const sub = argv[1];
    if (!sub || sub === "--help" || sub === "-h") {
      args.help = true;
      return args;
    }
    if (sub !== "status" && sub !== "install" && sub !== "doctor") {
      throw new Error(`Unknown toolkit subcommand: ${sub}. Expected status, install, or doctor`);
    }
    args.toolkitSubcommand = sub;
    startIndex = 2;
  }

  for (let i = startIndex; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token) {
      continue;
    }
    switch (token) {
      case "--help":
      case "-h":
        args.help = true;
        break;
      case "--version":
      case "-v":
        args.version = true;
        break;
      case "--no-open":
        args.noOpen = true;
        break;
      case "--yes":
        args.yes = true;
        break;
      case "--dir": {
        const raw = argv[i + 1];
        if (!raw) {
          throw new Error("Option --dir requires a repository directory path");
        }
        args.toolkitDir = raw;
        i += 1;
        break;
      }
      case "--target": {
        const raw = argv[i + 1];
        if (!raw) {
          throw new Error("Option --target requires a target name");
        }
        args.toolkitTarget = validateToolkitTarget(raw);
        i += 1;
        break;
      }
      case "--port": {
        const raw = argv[i + 1];
        if (!raw || !/^\d+$/.test(raw)) {
          throw new Error("Option --port requires an integer between 0 and 65535");
        }
        const parsed = Number.parseInt(raw, 10);
        if (parsed < 0 || parsed > 65535) {
          throw new Error("Option --port must be between 0 and 65535");
        }
        args.port = parsed;
        i += 1;
        break;
      }
      case "--socket": {
        const raw = argv[i + 1];
        if (!raw) {
          throw new Error("Option --socket requires a filesystem path");
        }
        args.socketPath = raw;
        i += 1;
        break;
      }
      case "--data-dir": {
        const raw = argv[i + 1];
        if (!raw) {
          throw new Error("Option --data-dir requires a directory path");
        }
        args.dataDir = raw;
        i += 1;
        break;
      }
      case "--ui-dir": {
        const raw = argv[i + 1];
        if (!raw) {
          throw new Error("Option --ui-dir requires a directory path");
        }
        args.uiDir = raw;
        i += 1;
        break;
      }
      case "--host": {
        const raw = argv[i + 1];
        if (!raw) {
          throw new Error("Option --host requires a loopback host (127.0.0.1 or localhost)");
        }
        args.host = raw;
        i += 1;
        break;
      }
      default:
        throw new Error(`Unknown CLI option: ${token}`);
    }
  }

  return args;
}

async function runToolkitCommand(parsed: CliArgs): Promise<number> {
  const manager = new VexjoyToolkitManager();

  if (parsed.toolkitSubcommand === "status") {
    const status = await manager.getStatus(parsed.toolkitDir);
    process.stdout.write("VexJoy Agent Toolkit Status (local passive check)\n");
    process.stdout.write(`  Repo path:    ${status.repoDir}\n`);
    process.stdout.write(
      `  Installed:    ${status.installed ? (status.hasInstaller ? "yes (vexinstall ready)" : "yes (missing scripts/vexinstall)") : "no"}\n`,
    );
    process.stdout.write("  Runtimes:\n");
    for (const rt of status.runtimes) {
      process.stdout.write(
        `    - ${rt.label} (${rt.target}): ${rt.detected ? "detected" : "not detected"} [${rt.configDir}]\n`,
      );
    }
    return 0;
  }

  if (parsed.toolkitSubcommand === "install") {
    const plan = await manager.previewInstall({
      repoDir: parsed.toolkitDir,
      target: parsed.toolkitTarget,
    });

    process.stdout.write(`VexJoy Agent Toolkit Install Plan (target: ${plan.target})\n`);
    process.stdout.write(`  Repo path:    ${plan.repoDir}\n`);
    process.stdout.write(`  Plan SHA-256: ${plan.planSha256}\n`);
    process.stdout.write("  Commands:\n");
    for (const cmd of plan.commands) {
      process.stdout.write(`    [${cmd.step}] (cwd: ${cmd.cwd}) ${cmd.display}\n`);
    }

    if (!parsed.yes) {
      process.stdout.write(
        "\nDry-run preview only. No commands were executed.\nRe-run with --yes to confirm and execute this plan.\n",
      );
      return 0;
    }

    const result = await manager.install({
      repoDir: parsed.toolkitDir,
      target: parsed.toolkitTarget,
      confirmed: true,
    });
    for (const step of result.steps) {
      process.stdout.write(`\n[${step.step}] exit=${step.exitCode}: ${step.display}\n`);
      if (step.stdout.trim()) {
        process.stdout.write(`${step.stdout.trimEnd()}\n`);
      }
      if (step.stderr.trim()) {
        process.stderr.write(`${step.stderr.trimEnd()}\n`);
      }
    }
    return result.ok ? 0 : 1;
  }

  if (parsed.toolkitSubcommand === "doctor") {
    const result = await manager.doctor({
      repoDir: parsed.toolkitDir,
      target: parsed.toolkitTarget,
    });
    process.stdout.write(`[doctor] exit=${result.exitCode}: ${result.display}\n`);
    if (result.stdout.trim()) {
      process.stdout.write(`${result.stdout.trimEnd()}\n`);
    }
    if (result.stderr.trim()) {
      process.stderr.write(`${result.stderr.trimEnd()}\n`);
    }
    return result.ok ? 0 : 1;
  }

  return 2;
}

export async function runCli(argv: string[] = process.argv.slice(2)): Promise<number> {
  let parsed: CliArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  if (parsed.help) {
    process.stdout.write(`${formatCliHelp()}\n`);
    return 0;
  }

  if (parsed.version) {
    process.stdout.write(`${CLI_VERSION}\n`);
    return 0;
  }

  if (parsed.command === "toolkit") {
    try {
      return await runToolkitCommand(parsed);
    } catch (err) {
      process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
      return 1;
    }
  }

  const server = new Q3LocalServer({
    host: parsed.host,
    port: parsed.port,
    socketPath: parsed.socketPath,
    dataDir: parsed.dataDir,
    staticDir: parsed.uiDir,
  });

  const addr = await server.start();
  const launchUrl = addr.socketPath ? addr.url : `${addr.url}/#token=${addr.token}`;

  process.stdout.write(`q3code local server listening at ${launchUrl}\n`);
  if (parsed.noOpen) {
    process.stdout.write("Browser auto-open disabled (--no-open).\n");
  }

  await new Promise<void>((resolveShutdown) => {
    let shuttingDown = false;
    const shutdown = () => {
      if (shuttingDown) {
        return;
      }
      shuttingDown = true;
      void server.stop().finally(() => {
        resolveShutdown();
      });
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });

  return 0;
}

const binEntryArg = process.argv[1];
if (binEntryArg && import.meta.url === pathToFileURL(binEntryArg).href) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
