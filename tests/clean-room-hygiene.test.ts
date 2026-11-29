import { readFile, readdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const BANNED_DEPENDENCIES = [
  "posthog",
  "sentry",
  "@clerk",
  "opentelemetry",
  "tailscale",
  "cloudflare",
  "electron-updater",
];

// Dynamically constructed patterns so no reference branding string appears verbatim.
const UNINTENDED_BRANDING_PATTERNS: RegExp[] = [
  new RegExp(`\\b${String.fromCharCode(116)}3code\\b`, "i"),
  new RegExp(`@${String.fromCharCode(116)}3tools\\b`, "i"),
  new RegExp(`\\b${String.fromCharCode(112)}ingdotgg\\b`, "i"),
];

const HARDCODED_WILDCARD_BIND_PATTERNS: RegExp[] = [
  /\.listen\([^)]*["'`]0\.0\.0\.0["'`]/,
  /\b(?:host|hostname)\s*:\s*["'`]0\.0\.0\.0["'`]/,
  /\.listen\([^)]*["'`]::["'`]/,
];

const IGNORED_DIRS = new Set(["node_modules", "dist", ".git", "coverage", ".turbo"]);

async function collectFiles(dir: string, extensions: Set<string>): Promise<string[]> {
  const results: string[] = [];
  let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) {
      continue;
    }
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      const nested = await collectFiles(fullPath, extensions);
      results.push(...nested);
    } else if (entry.isFile()) {
      const dotIdx = entry.name.lastIndexOf(".");
      const ext = dotIdx >= 0 ? entry.name.slice(dotIdx) : "";
      if (extensions.has(ext) || entry.name === "package.json") {
        results.push(fullPath);
      }
    }
  }
  return results;
}

describe("clean-room hygiene and zero-telemetry invariants", () => {
  it("contains zero banned telemetry, remote-access, or cloud-auth dependencies in any package.json", async () => {
    const pkgFiles = [
      join(REPO_ROOT, "package.json"),
      ...(await collectFiles(join(REPO_ROOT, "packages"), new Set())).filter((f) =>
        f.endsWith("package.json"),
      ),
      ...(await collectFiles(join(REPO_ROOT, "apps"), new Set())).filter((f) =>
        f.endsWith("package.json"),
      ),
    ];

    expect(pkgFiles.length).toBeGreaterThanOrEqual(3);

    const violations: string[] = [];
    for (const file of pkgFiles) {
      const raw = await readFile(file, "utf8");
      const parsed = JSON.parse(raw) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        peerDependencies?: Record<string, string>;
        optionalDependencies?: Record<string, string>;
      };
      const allDeps = [
        ...Object.keys(parsed.dependencies ?? {}),
        ...Object.keys(parsed.devDependencies ?? {}),
        ...Object.keys(parsed.peerDependencies ?? {}),
        ...Object.keys(parsed.optionalDependencies ?? {}),
      ];

      for (const dep of allDeps) {
        const lower = dep.toLowerCase();
        for (const banned of BANNED_DEPENDENCIES) {
          if (lower.includes(banned)) {
            violations.push(
              `${relative(REPO_ROOT, file)} contains banned dependency "${dep}" (matched "${banned}")`,
            );
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("contains zero hardcoded 0.0.0.0 or :: wildcard bind calls in server source code", async () => {
    const sourceExtensions = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);
    const sourceFiles = [
      ...(await collectFiles(join(REPO_ROOT, "apps"), sourceExtensions)),
      ...(await collectFiles(join(REPO_ROOT, "packages"), sourceExtensions)),
    ].filter((file) => !relative(REPO_ROOT, file).includes("/tests/"));

    const violations: string[] = [];
    for (const file of sourceFiles) {
      const content = await readFile(file, "utf8");
      for (const pattern of HARDCODED_WILDCARD_BIND_PATTERNS) {
        if (pattern.test(content)) {
          violations.push(`${relative(REPO_ROOT, file)} matched wildcard bind pattern ${pattern}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("contains zero unintended external branding strings across packages, apps, docs, and package.json", async () => {
    const textExtensions = new Set([".ts", ".tsx", ".js", ".mjs", ".json", ".md", ".html", ".css"]);
    const scanFiles = [
      join(REPO_ROOT, "README.md"),
      join(REPO_ROOT, "SECURITY.md"),
      join(REPO_ROOT, "package.json"),
      ...(await collectFiles(join(REPO_ROOT, "packages"), textExtensions)),
      ...(await collectFiles(join(REPO_ROOT, "apps"), textExtensions)),
    ];

    const violations: string[] = [];
    for (const file of scanFiles) {
      const content = await readFile(file, "utf8");
      for (const pattern of UNINTENDED_BRANDING_PATTERNS) {
        if (pattern.test(content)) {
          violations.push(
            `${relative(REPO_ROOT, file)} matched unintended branding pattern ${pattern}`,
          );
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
