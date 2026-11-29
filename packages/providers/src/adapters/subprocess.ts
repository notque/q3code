import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import type { ProviderAvailability } from "@q3code/contracts";
import { safeKillProcessGroup, sanitizeProviderError } from "../env-hygiene.js";

export interface ChildProcessLike {
  readonly pid?: number;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  on(event: "error", listener: (err: Error) => void): this;
  on(
    event: "exit" | "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  once(event: "error", listener: (err: Error) => void): this;
  once(
    event: "exit" | "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type SpawnFn = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcessLike;

export const defaultSpawnFn: SpawnFn = (command, args, options) =>
  spawn(command, [...args], options) as ChildProcess;

/**
 * Passively probes a local CLI binary by running `<command> --version` only.
 * Never starts MCP servers, hooks, login flows, or interactive shells.
 */
export async function probeCliVersion(
  command: string,
  env: Record<string, string>,
  spawnFn: SpawnFn = defaultSpawnFn,
  timeoutMs = 5_000,
): Promise<ProviderAvailability> {
  return new Promise<ProviderAvailability>((resolve) => {
    let settled = false;
    let stdout = "";
    let child: ChildProcessLike;

    const finish = (result: ProviderAvailability): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    try {
      child = spawnFn(command, ["--version"], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      });
    } catch (err) {
      const sanitized = sanitizeProviderError(err);
      resolve({ available: false, reason: sanitized.message });
      return;
    }

    const timer = setTimeout(() => {
      safeKillProcessGroup(child.pid, "SIGKILL");
      finish({
        available: false,
        reason: sanitizeProviderError({ code: "TIMEOUT" }).message,
      });
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
    });

    child.once("error", (err) => {
      const sanitized = sanitizeProviderError(err);
      finish({ available: false, reason: sanitized.message });
    });

    child.once("close", (code) => {
      if (code === 0) {
        const versionLine = stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.length > 0);
        finish({
          available: true,
          version: versionLine ?? "unknown",
        });
      } else {
        finish({
          available: false,
          reason: `Provider version check exited with code ${code ?? -1}.`,
        });
      }
    });
  });
}
