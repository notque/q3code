import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  STRIPPED_HOST_ENV_VARS,
  buildCleanProviderEnv,
  expandLeadingTilde,
  safeKillProcessGroup,
  sanitizeProviderError,
} from "../src/env-hygiene.js";

describe("env-hygiene", () => {
  it("strips all host session, multiplexer, and runtime variables", () => {
    const baseEnv: Record<string, string> = {
      PATH: "/usr/local/bin:/usr/bin",
      HOME: "/home/alice",
      LANG: "en_US.UTF-8",
    };
    for (const key of STRIPPED_HOST_ENV_VARS) {
      baseEnv[key] = `leaked-${key}`;
    }

    const clean = buildCleanProviderEnv(baseEnv, {
      CLAUDECODE: "still-blocked",
      TMUX: "still-blocked",
      CUSTOM_FLAG: "1",
    });

    for (const key of STRIPPED_HOST_ENV_VARS) {
      expect(clean[key]).toBeUndefined();
    }
    expect(clean.PATH).toBe("/usr/local/bin:/usr/bin");
    expect(clean.CUSTOM_FLAG).toBe("1");
  });

  it("strips unrelated ambient credentials unless explicitly overridden", () => {
    const clean = buildCleanProviderEnv(
      {
        HOME: "/home/alice",
        AWS_SECRET_ACCESS_KEY: "dummy-aws-value",
        GITHUB_TOKEN: "dummy-gh-value",
        DATABASE_URL: "postgres://user:pass@localhost/db",
        STRIPE_SECRET: "dummy-stripe-value",
        SAFE_VAR: "ok",
      },
      {
        EXPLICIT_PROVIDER_TOKEN: "explicit-ok",
      },
    );

    expect(clean.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    expect(clean.GITHUB_TOKEN).toBeUndefined();
    expect(clean.DATABASE_URL).toBeUndefined();
    expect(clean.STRIPE_SECRET).toBeUndefined();
    expect(clean.SAFE_VAR).toBe("ok");
    expect(clean.EXPLICIT_PROVIDER_TOKEN).toBe("explicit-ok");
  });

  it("expands leading ~ in CODEX_HOME and CLAUDE_CONFIG_DIR", () => {
    const clean = buildCleanProviderEnv(
      {
        HOME: "/home/alice",
        CODEX_HOME: "~/.codex-work",
      },
      {
        CLAUDE_CONFIG_DIR: "~/profiles/claude-a",
        UNTOUCHED_TILDE: "~/keep-literal",
      },
    );

    expect(clean.CODEX_HOME).toBe(path.join("/home/alice", ".codex-work"));
    expect(clean.CLAUDE_CONFIG_DIR).toBe(path.join("/home/alice", "profiles/claude-a"));
    expect(clean.UNTOUCHED_TILDE).toBe("~/keep-literal");
    expect(expandLeadingTilde("~", "/home/alice")).toBe("/home/alice");
  });

  it("guards against pid <= 1 in safeKillProcessGroup", () => {
    const killMock = vi.fn(() => true as const);

    expect(safeKillProcessGroup(0, "SIGTERM", killMock, "linux")).toBe(false);
    expect(safeKillProcessGroup(1, "SIGTERM", killMock, "linux")).toBe(false);
    expect(safeKillProcessGroup(-42, "SIGTERM", killMock, "linux")).toBe(false);
    expect(safeKillProcessGroup(Number.NaN, "SIGTERM", killMock, "linux")).toBe(false);
    expect(safeKillProcessGroup(undefined, "SIGTERM", killMock, "linux")).toBe(false);
    expect(killMock).not.toHaveBeenCalled();
  });

  it("signals negative process group on POSIX and falls back on EPERM or Windows", () => {
    const posixKill = vi.fn(() => true as const);
    expect(safeKillProcessGroup(4321, "SIGINT", posixKill, "linux")).toBe(true);
    expect(posixKill).toHaveBeenCalledWith(-4321, "SIGINT");

    const epermKill = vi
      .fn()
      .mockImplementationOnce(() => {
        const err = new Error("EPERM") as Error & { code: string };
        err.code = "EPERM";
        throw err;
      })
      .mockImplementationOnce(() => true as const);
    expect(safeKillProcessGroup(9999, "SIGTERM", epermKill, "linux")).toBe(true);
    expect(epermKill).toHaveBeenNthCalledWith(1, -9999, "SIGTERM");
    expect(epermKill).toHaveBeenNthCalledWith(2, 9999, "SIGTERM");

    const winKill = vi.fn(() => true as const);
    expect(safeKillProcessGroup(5555, "SIGTERM", winKill, "win32")).toBe(true);
    expect(winKill).toHaveBeenCalledWith(5555, "SIGTERM");
  });

  it("sanitizes provider errors to fixed safe messages without leaking tokens or env", () => {
    const enoent = Object.assign(new Error("spawn claude ENOENT with TOKEN=dummy-auth-val-999"), {
      code: "ENOENT",
    });
    const sanitized = sanitizeProviderError(enoent);
    expect(sanitized.code).toBe("BINARY_NOT_FOUND");
    expect(sanitized.message).not.toContain("dummy-auth-val-999");
    expect(sanitized.message).not.toContain("TOKEN");

    const protocolErr = sanitizeProviderError(
      new SyntaxError("Unexpected token x in JSON: bearer=secret-abc"),
    );
    expect(protocolErr.code).toBe("PROTOCOL_ERROR");
    expect(protocolErr.message).not.toContain("secret-abc");

    const timeoutErr = sanitizeProviderError({ code: "ETIMEDOUT" });
    expect(timeoutErr.code).toBe("TIMEOUT");
    expect(timeoutErr.recoverable).toBe(true);
  });
});
