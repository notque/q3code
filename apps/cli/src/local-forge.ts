import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type LocalForgeName = "gh" | "glab";

export interface LocalForgeToolStatus {
  name: LocalForgeName;
  available: boolean;
  version?: string;
}

export interface LocalForgeDetectionResult {
  gh: LocalForgeToolStatus;
  glab: LocalForgeToolStatus;
}

export interface DetectLocalForgeOptions {
  timeoutMs?: number;
}

async function probeBinary(name: LocalForgeName, timeoutMs: number): Promise<LocalForgeToolStatus> {
  try {
    const { stdout } = await execFileAsync(name, ["--version"], {
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 64 * 1024,
    });
    const firstLine = stdout.split(/\r?\n/, 1)[0]?.trim();
    return {
      name,
      available: true,
      version: firstLine || undefined,
    };
  } catch {
    return {
      name,
      available: false,
    };
  }
}

/**
 * Passively checks whether local `gh` or `glab` CLI binaries are installed on PATH
 * using `--version` only. Never performs OAuth flows or network API calls.
 */
export async function detectLocalForgeTools(
  options: DetectLocalForgeOptions = {},
): Promise<LocalForgeDetectionResult> {
  const timeoutMs = options.timeoutMs ?? 2000;
  const [gh, glab] = await Promise.all([
    probeBinary("gh", timeoutMs),
    probeBinary("glab", timeoutMs),
  ]);
  return { gh, glab };
}
