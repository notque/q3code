import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import type { ProviderEvent, ProviderInstanceConfig } from "@q3code/contracts";
import { describe, expect, it } from "vitest";
import {
  ClaudeCodeAdapter,
  buildClaudeCodeArgs,
  resolveClaudeNativePermissionMode,
} from "../src/adapters/claude-code.js";
import { CodexAdapter } from "../src/adapters/codex.js";
import { LocalAcpAdapter, evaluateClientBoundaryApproval } from "../src/adapters/local-acp.js";
import { MockProviderAdapter } from "../src/adapters/mock.js";
import type { ChildProcessLike, SpawnFn } from "../src/adapters/subprocess.js";
import { ProviderRegistry } from "../src/registry.js";
import { LocalUsageReader } from "../src/usage.js";

class FakeChildProcess extends EventEmitter implements ChildProcessLike {
  readonly pid: number;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly writtenLines: string[] = [];

  constructor(pid = 4242) {
    super();
    this.pid = pid;
    let buffer = "";
    this.stdin.on("data", (chunk: Buffer | string) => {
      buffer += chunk.toString();
      const parts = buffer.split("\n");
      buffer = parts.pop() ?? "";
      for (const line of parts) {
        if (line.trim().length > 0) {
          this.writtenLines.push(line);
          this.emit("stdin_line", line);
        }
      }
    });
  }

  kill(): boolean {
    return true;
  }
}

function makeInstanceConfig(
  overrides: Partial<ProviderInstanceConfig> & {
    id: string;
    driver: ProviderInstanceConfig["driver"];
  },
): ProviderInstanceConfig {
  return {
    name: overrides.id,
    enabled: true,
    createdAt: "2026-11-29T00:00:00.000Z",
    updatedAt: "2026-11-29T00:00:00.000Z",
    ...overrides,
  };
}

describe("ClaudeCodeAdapter", () => {
  it("maps native permission modes and refuses bypassPermissions when running as root", () => {
    expect(resolveClaudeNativePermissionMode("supervised", () => 1000)).toBe("default");
    expect(resolveClaudeNativePermissionMode("accept-edits", () => 1000)).toBe("acceptEdits");
    expect(resolveClaudeNativePermissionMode("plan", () => 1000)).toBe("plan");
    expect(resolveClaudeNativePermissionMode("full-access", () => 1000)).toBe("bypassPermissions");
    expect(() => resolveClaudeNativePermissionMode("full-access", () => 0)).toThrow(
      /bypassPermissions/,
    );

    const args = buildClaudeCodeArgs({
      permissionMode: "accept-edits",
      modelId: "Default",
      resumeSessionId: "sess-abc",
      getUid: () => 1000,
    });
    expect(args).toContain("--output-format");
    expect(args).toContain("stream-json");
    expect(args).toContain("--permission-mode");
    expect(args).toContain("acceptEdits");
    expect(args).toContain("--resume");
    expect(args).toContain("sess-abc");
    expect(args).not.toContain("--model");
    expect(args).not.toContain("Default");
  });

  it("runs passive --version probe and streams stdio stream-json events with isolated CLAUDE_CONFIG_DIR", async () => {
    const spawnedCalls: Array<{
      command: string;
      args: readonly string[];
      env: Record<string, string | undefined>;
    }> = [];

    const spawnFn: SpawnFn = (command, args, options) => {
      spawnedCalls.push({
        command,
        args,
        env: (options.env ?? {}) as Record<string, string | undefined>,
      });
      const child = new FakeChildProcess(5001);
      if (args.includes("--version")) {
        queueMicrotask(() => {
          child.stdout.write("2.1.0 (Claude Code)\n");
          child.stdout.end();
          child.emit("close", 0, null);
        });
      } else {
        child.on("stdin_line", () => {
          child.stdout.write(
            `${JSON.stringify({ type: "system", subtype: "init", session_id: "cc-sess-1", model: "claude-sonnet-4-5" })}\n`,
          );
          child.stdout.write(
            `${JSON.stringify({
              type: "assistant",
              message: {
                id: "msg-1",
                content: [{ type: "text", text: "Hello from Claude" }],
                usage: { input_tokens: 120, output_tokens: 40 },
              },
            })}\n`,
          );
          child.stdout.write(`${JSON.stringify({ type: "result", is_error: false })}\n`);
        });
      }
      return child;
    };

    const adapter = new ClaudeCodeAdapter({
      spawnFn,
      getUid: () => 1000,
      baseEnv: { HOME: "/home/dev", CLAUDECODE: "1" },
    });
    const config = makeInstanceConfig({
      id: "claude-work",
      driver: "claude-code",
      env: { CLAUDE_CONFIG_DIR: "~/.claude-work" },
    });

    const probe = await adapter.probe(config);
    expect(probe.available).toBe(true);
    expect(probe.version).toBe("2.1.0 (Claude Code)");
    expect(spawnedCalls[0]?.args).toEqual(["--version"]);
    expect(spawnedCalls[0]?.env.CLAUDE_CONFIG_DIR).toBe(path.join("/home/dev", ".claude-work"));
    expect(spawnedCalls[0]?.env.CLAUDECODE).toBeUndefined();

    const session = await adapter.createSession(config, "/workspace");
    const events: ProviderEvent[] = [];
    session.onEvent((ev) => events.push(ev));

    await session.startTurn({
      threadId: "t1",
      runId: "r1",
      prompt: "Say hello",
      cwd: "/workspace",
      permissionMode: "ask",
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(events.some((e) => e.type === "session_started")).toBe(true);
    expect(events.some((e) => e.type === "text_delta" && e.delta === "Hello from Claude")).toBe(
      true,
    );
    expect(events.some((e) => e.type === "turn_completed" && e.status === "completed")).toBe(true);
    await session.dispose();
  });
});

describe("CodexAdapter", () => {
  it("declares rich capabilities and drives codex app-server JSON-RPC methods", async () => {
    const rpcMethods: string[] = [];
    let capturedCodexHome: string | undefined;

    const spawnFn: SpawnFn = (_command, args, options) => {
      capturedCodexHome = options.env?.CODEX_HOME;
      const child = new FakeChildProcess(6001);
      if (args.includes("--version")) {
        queueMicrotask(() => {
          child.stdout.write("codex-cli 0.42.0\n");
          child.stdout.end();
          child.emit("close", 0, null);
        });
        return child;
      }

      child.on("stdin_line", (line: string) => {
        const msg = JSON.parse(line) as {
          id?: string;
          method?: string;
          params?: Record<string, unknown>;
        };
        if (msg.method) {
          rpcMethods.push(msg.method);
        }
        if (msg.id && msg.method === "thread/start") {
          child.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { threadId: "codex-th-1" } })}\n`,
          );
        } else if (msg.id && msg.method === "turn/start") {
          child.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } })}\n`,
          );
          child.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", method: "item/delta", params: { itemId: "i1", delta: "Patched file." } })}\n`,
          );
        } else if (msg.id) {
          child.stdout.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } })}\n`,
          );
        }
      });
      return child;
    };

    const adapter = new CodexAdapter({
      spawnFn,
      baseEnv: { HOME: "/home/dev" },
    });
    expect(adapter.capabilities.supportsMultiThreadPerSession).toBe(true);
    expect(adapter.capabilities.supportsActiveSteering).toBe(true);
    expect(adapter.capabilities.canRollbackThread).toBe(true);
    expect(adapter.capabilities.supportsNativeHistoryInjection).toBe(true);

    const config = makeInstanceConfig({
      id: "codex-main",
      driver: "codex",
      env: { CODEX_HOME: "~/.codex-isolated" },
    });

    const probe = await adapter.probe(config);
    expect(probe.available).toBe(true);
    expect(capturedCodexHome).toBe(path.join("/home/dev", ".codex-isolated"));

    const session = await adapter.createSession(config, "/workspace");
    const events: ProviderEvent[] = [];
    session.onEvent((ev) => events.push(ev));

    await session.startTurn({
      threadId: "t1",
      runId: "r1",
      prompt: "Fix bug",
      cwd: "/workspace",
      permissionMode: "auto-edit",
    });
    await session.steerTurn("Also add a unit test");
    await session.rollbackThread(1);
    await session.interrupt();

    expect(rpcMethods).toEqual([
      "thread/start",
      "turn/start",
      "turn/steer",
      "thread/rollback",
      "turn/interrupt",
    ]);
    expect(events.some((e) => e.type === "text_delta" && e.delta === "Patched file.")).toBe(true);
    await session.dispose();
  });
});

describe("LocalAcpAdapter & evaluateClientBoundaryApproval", () => {
  it("declares client-boundary policy and enforces fail-closed path checks", () => {
    const adapter = new LocalAcpAdapter();
    expect(adapter.capabilities.runtimePolicy).toBe("client-boundary");
    expect(adapter.capabilities.canRollbackThread).toBe(false);

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "q3code-acp-ws-"));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "q3code-acp-out-"));
    const insideFile = path.join(tmpRoot, "src", "app.ts");
    fs.mkdirSync(path.dirname(insideFile), { recursive: true });
    fs.writeFileSync(insideFile, "export const x = 1;\n");

    const symlinkEscape = path.join(tmpRoot, "escape-link");
    fs.symlinkSync(outsideDir, symlinkEscape);

    try {
      // Valid path inside workspace
      expect(
        evaluateClientBoundaryApproval(
          {
            operation: "write",
            locations: [{ path: "src/app.ts" }],
            diffs: [{ path: "src/new-file.ts" }],
          },
          tmpRoot,
        ).allowed,
      ).toBe(true);

      // Unknown operation is NEVER auto-approved
      expect(
        evaluateClientBoundaryApproval(
          { operation: "unknown", locations: [{ path: "src/app.ts" }] },
          tmpRoot,
        ).allowed,
      ).toBe(false);

      // Symlink escape rejected
      expect(
        evaluateClientBoundaryApproval(
          {
            operation: "write",
            locations: [{ path: path.join("escape-link", "secret.txt") }],
          },
          tmpRoot,
        ).allowed,
      ).toBe(false);

      // NUL byte rejected
      expect(
        evaluateClientBoundaryApproval(
          { operation: "read", rawInput: { filePath: "src/app.ts\0.png" } },
          tmpRoot,
        ).allowed,
      ).toBe(false);

      // Tilde, URL, and Windows drive prefixes rejected
      expect(
        evaluateClientBoundaryApproval({ operation: "read", locations: ["~/.ssh/id_rsa"] }, tmpRoot)
          .allowed,
      ).toBe(false);
      expect(
        evaluateClientBoundaryApproval(
          { operation: "read", locations: ["file:///etc/passwd"] },
          tmpRoot,
        ).allowed,
      ).toBe(false);
      expect(
        evaluateClientBoundaryApproval(
          { operation: "read", locations: ["C:\\Windows\\System32\\cmd.exe"] },
          tmpRoot,
        ).allowed,
      ).toBe(false);

      // >256 paths rejected
      const tooMany = Array.from({ length: 257 }, (_, i) => ({
        path: `src/file-${i}.ts`,
      }));
      expect(
        evaluateClientBoundaryApproval({ operation: "read", locations: tooMany }, tmpRoot).allowed,
      ).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});

describe("MockProviderAdapter, ProviderRegistry & LocalUsageReader", () => {
  it("streams reasoning, tool calls, file changes, approval, question, and usage deterministically", async () => {
    const adapter = new MockProviderAdapter({
      behavior: {
        requireApproval: true,
        askStructuredQuestion: true,
        changedFiles: ["src/widget.ts"],
      },
    });
    const config = makeInstanceConfig({ id: "mock-1", driver: "mock" });
    const session = await adapter.createSession(config, "/workspace");
    const events: ProviderEvent[] = [];

    session.onEvent((event) => {
      events.push(event);
      if (event.type === "runtime_request") {
        if (event.request.kind === "command_approval") {
          void session.respondToRequest(event.request.id, {
            decision: "approve",
          });
        } else if (event.request.kind === "user_question") {
          void session.respondToRequest(event.request.id, {
            decision: "answer",
            selectedOptionId: "compact",
          });
        }
      }
    });

    await session.startTurn({
      threadId: "t1",
      runId: "r1",
      prompt: "Build widget",
      cwd: "/workspace",
      permissionMode: "ask",
    });

    expect(events.some((e) => e.type === "reasoning_delta")).toBe(true);
    expect(events.some((e) => e.type === "tool_call")).toBe(true);
    expect(events.some((e) => e.type === "item_completed" && e.item.kind === "diff_summary")).toBe(
      true,
    );
    expect(events.some((e) => e.type === "usage_updated")).toBe(true);
    expect(events.some((e) => e.type === "turn_completed" && e.status === "completed")).toBe(true);
  });

  it("keys instances by instanceId and enforces native permission fallback to supervised", async () => {
    const registry = new ProviderRegistry({ getUid: () => 0 });
    registry.registerInstance(makeInstanceConfig({ id: "claude-root", driver: "claude-code" }));
    registry.registerInstance(
      makeInstanceConfig({
        id: "acp-local",
        driver: "local-acp",
        command: "my-acp",
      }),
    );
    registry.registerInstance(makeInstanceConfig({ id: "mock-demo", driver: "mock" }));

    // Unoffered mode on local-acp falls back to supervised
    const acpMode = registry.resolveEffectiveRuntimeMode("acp-local", "plan");
    expect(acpMode.mode).toBe("supervised");
    expect(acpMode.fellBack).toBe(true);

    // full-access on claude-code as root (uid 0) falls back to supervised
    const rootMode = registry.resolveEffectiveRuntimeMode("claude-root", "full-access");
    expect(rootMode.mode).toBe("supervised");
    expect(rootMode.fellBack).toBe(true);

    const probeMock = await registry.probeInstance("mock-demo");
    expect(probeMock.available).toBe(true);
  });

  it("aggregates local JSONL usage with cross-file dedup and never double-counts reasoningTokens", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "q3code-usage-"));
    const fileA = path.join(tmpDir, "a.jsonl");
    const fileB = path.join(tmpDir, "b.jsonl");

    const sharedRecord = JSON.stringify({
      id: "req-shared-1",
      providerId: "codex-main",
      modelId: "gpt-5-codex",
      usage: {
        uncachedInputTokens: 100,
        cachedInputTokens: 50,
        cacheCreationTokens: 25,
        outputTokens: 80,
        reasoningTokens: 30,
      },
    });
    const uniqueRecord = JSON.stringify({
      id: "req-unique-2",
      providerId: "claude-main",
      modelId: "claude-sonnet-4-5",
      message: {
        usage: {
          input_tokens: 200,
          cache_read_input_tokens: 40,
          cache_creation_input_tokens: 10,
          output_tokens: 60,
          output_tokens_details: { reasoning_tokens: 20 },
        },
      },
    });

    fs.writeFileSync(fileA, `${sharedRecord}\n${uniqueRecord}\n`, "utf8");
    fs.writeFileSync(fileB, `${sharedRecord}\n`, "utf8");

    try {
      const reader = new LocalUsageReader();
      reader.ingestJsonlFiles([fileA, fileB]);
      const report = reader.getReport();

      expect(report.totalEntries).toBe(2);
      expect(report.deduplicatedEntries).toBe(1);
      expect(report.uncachedInputTokens).toBe(300);
      expect(report.cachedInputTokens).toBe(90);
      expect(report.cacheCreationTokens).toBe(35);
      expect(report.totalInputTokens).toBe(425);
      // Strictly 80 + 60 = 140 (NOT 140 + 50!)
      expect(report.outputTokens).toBe(140);
      expect(report.reasoningTokens).toBe(50);

      const snapshot = reader.toSnapshot(7);
      expect(snapshot.totalOutputTokens).toBe(140);
      expect(snapshot.totalInputTokens).toBe(425);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
