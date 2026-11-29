import type {
  Checkpoint,
  FileDiffPatch,
  FileDiffSummary,
  GitStatusSummary,
  HealthSnapshot,
  InlineReviewComment,
  IpcRequest,
  IpcResponse,
  ModelDescriptor,
  Project,
  ProviderInstanceConfig,
  RuntimeRequest,
  ServerEvent,
  Thread,
  TurnItem,
  WorktreeInfo,
} from "@q3code/contracts";
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "../src/App.js";
import { type Q3Client, extractAndClearLoopbackToken } from "../src/api/client.js";

interface MockWorkbenchClient extends Q3Client {
  emit: (event: ServerEvent) => void;
  calls: IpcRequest[];
}

function createMockWorkbenchClient(): MockWorkbenchClient {
  const listeners = new Set<(ev: ServerEvent) => void>();
  const calls: IpcRequest[] = [];

  const projects: Project[] = [
    {
      id: "proj-1",
      name: "q3-demo",
      rootPath: "/workspace/q3-demo",
      defaultBranch: "main",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    },
  ];

  const threads: Thread[] = [
    {
      id: "thread-1",
      projectId: "proj-1",
      title: "Refactor transport layer",
      status: "idle",
      providerInstanceId: "prov-local",
      modelId: "local-fast",
      permissionMode: "ask",
      branchName: "main",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    },
    {
      id: "thread-2",
      projectId: "proj-1",
      title: "Fix diff hunk staging",
      status: "waiting_approval",
      providerInstanceId: "prov-local",
      modelId: "local-fast",
      permissionMode: "ask",
      branchName: "feat/diff-staging",
      createdAt: "2026-01-01T01:00:00Z",
      updatedAt: "2026-01-01T01:00:00Z",
    },
  ];

  const worktrees: WorktreeInfo[] = [
    {
      path: "/workspace/q3-demo",
      branch: "main",
      headSha: "abc1234deadbeef",
      isMain: true,
      isDirty: false,
    },
    {
      path: "/workspace/q3-demo-wt",
      branch: "feat/diff-staging",
      headSha: "def5678cafebabe",
      isMain: false,
      isDirty: true,
    },
  ];

  const providers: ProviderInstanceConfig[] = [
    {
      id: "prov-local",
      name: "Local Runner",
      driver: "local-acp",
      defaultPermissionMode: "ask",
      enabled: true,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    },
  ];

  const models: ModelDescriptor[] = [
    {
      id: "local-fast",
      label: "Local Fast",
      provider: "local-acp",
      isDefault: true,
    },
  ];

  const turnsByThread: Record<string, TurnItem[]> = {
    "thread-1": [
      {
        id: "item-1",
        runId: "run-1",
        threadId: "thread-1",
        sequence: 1,
        kind: "user_message",
        role: "user",
        text: "Inspect the IPC client.",
        createdAt: "2026-01-01T00:01:00Z",
      },
      {
        id: "item-2",
        runId: "run-1",
        threadId: "thread-1",
        sequence: 2,
        kind: "tool_call",
        toolName: "command_execution",
        toolInput: { command: "pnpm test" },
        toolOutput: "All 12 tests passed",
        createdAt: "2026-01-01T00:01:05Z",
      },
    ],
    "thread-2": [
      {
        id: "item-20",
        runId: "run-2",
        threadId: "thread-2",
        sequence: 1,
        kind: "assistant_message",
        role: "assistant",
        text: "Ready to apply hunk staging patch.",
        createdAt: "2026-01-01T01:01:00Z",
      },
    ],
  };

  const checkpointsByThread: Record<string, Checkpoint[]> = {
    "thread-1": [
      {
        id: "cp-1",
        threadId: "thread-1",
        runId: "run-1",
        label: "Before transport refactor",
        commitSha: "a1b2c3d4e5f6",
        status: "active",
        createdAt: "2026-01-01T00:02:00Z",
      },
    ],
    "thread-2": [],
  };

  const diffFilesByScope: Record<string, FileDiffSummary[]> = {
    turn: [
      {
        path: "src/client.ts",
        status: "modified",
        additions: 2,
        deletions: 1,
        binary: false,
      },
    ],
    "working-tree": [
      {
        path: "src/staging.ts",
        status: "modified",
        additions: 4,
        deletions: 0,
        binary: false,
      },
    ],
    branch: [
      {
        path: "src/branch-feature.ts",
        status: "added",
        additions: 10,
        deletions: 0,
        binary: false,
      },
    ],
  };

  const patchesByFile: Record<string, FileDiffPatch> = {
    "src/client.ts": {
      path: "src/client.ts",
      status: "modified",
      binary: false,
      additions: 2,
      deletions: 1,
      hunks: [
        {
          header: "@@ -10,3 +10,4 @@",
          oldStart: 10,
          oldLines: 3,
          newStart: 10,
          newLines: 4,
          lines: [
            {
              type: "context",
              content: "const timeout = 30000;",
              oldLineNumber: 10,
              newLineNumber: 10,
            },
            {
              type: "delete",
              content: "return fetch(url);",
              oldLineNumber: 11,
            },
            {
              type: "add",
              content: "return fetch(url, { headers });",
              newLineNumber: 11,
            },
            {
              type: "add",
              content: "// token stripped from hash",
              newLineNumber: 12,
            },
          ],
        },
      ],
    },
    "src/staging.ts": {
      path: "src/staging.ts",
      status: "modified",
      binary: false,
      additions: 4,
      deletions: 0,
      hunks: [
        {
          header: "@@ -1,1 +1,2 @@",
          oldStart: 1,
          oldLines: 1,
          newStart: 1,
          newLines: 2,
          lines: [
            {
              type: "context",
              content: "export const staged = true;",
              oldLineNumber: 1,
              newLineNumber: 1,
            },
            {
              type: "add",
              content: "export const hunkReady = true;",
              newLineNumber: 2,
            },
          ],
        },
      ],
    },
    "src/branch-feature.ts": {
      path: "src/branch-feature.ts",
      status: "added",
      binary: false,
      additions: 10,
      deletions: 0,
      hunks: [
        {
          header: "@@ -0,0 +1,1 @@",
          oldStart: 0,
          oldLines: 0,
          newStart: 1,
          newLines: 1,
          lines: [
            {
              type: "add",
              content: "export const feature = 1;",
              newLineNumber: 1,
            },
          ],
        },
      ],
    },
  };

  const gitStatus: GitStatusSummary = {
    branch: "main",
    headSha: "abc1234deadbeef",
    ahead: 1,
    behind: 0,
    staged: 1,
    unstaged: 2,
    untracked: 0,
    conflicted: 0,
    clean: false,
  };

  const health: HealthSnapshot = {
    status: "ok",
    version: "0.1.0",
    uptimeSeconds: 120,
    dbReady: true,
    providers: [
      {
        id: "prov-local",
        driver: "local-acp",
        available: true,
        version: "1.0.0",
      },
    ],
    activeRuns: 0,
    activeTerminals: 0,
    timestamp: "2026-01-01T00:00:00Z",
  };

  const client: MockWorkbenchClient = {
    transportMode: "mock",
    calls,
    emit(event: ServerEvent) {
      for (const listener of listeners) {
        listener(event);
      }
    },
    subscribe(listener: (ev: ServerEvent) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose: vi.fn(),
    async request<T = unknown>(req: IpcRequest): Promise<IpcResponse<T>> {
      calls.push(req);
      switch (req.method) {
        case "health.get":
          return { id: req.id, ok: true, result: health as T };
        case "projects.list":
          return { id: req.id, ok: true, result: projects as T };
        case "providers.list":
          return { id: req.id, ok: true, result: providers as T };
        case "providers.models":
          return { id: req.id, ok: true, result: models as T };
        case "threads.list":
          return { id: req.id, ok: true, result: threads as T };
        case "git.worktrees":
          return { id: req.id, ok: true, result: worktrees as T };
        case "git.status":
          return { id: req.id, ok: true, result: gitStatus as T };
        case "turns.list":
          return {
            id: req.id,
            ok: true,
            result: (turnsByThread[req.params.threadId] ?? []) as T,
          };
        case "checkpoints.list":
          return {
            id: req.id,
            ok: true,
            result: (checkpointsByThread[req.params.threadId] ?? []) as T,
          };
        case "reviewComments.list":
          return { id: req.id, ok: true, result: [] as T };
        case "reviewComments.create": {
          const created: InlineReviewComment = {
            id: `rc-${calls.length}`,
            threadId: req.params.threadId,
            filePath: req.params.filePath,
            line: req.params.line,
            side: req.params.side,
            body: req.params.body,
            resolved: false,
            createdAt: "2026-01-01T00:05:00Z",
            updatedAt: "2026-01-01T00:05:00Z",
          };
          return { id: req.id, ok: true, result: created as T };
        }
        case "git.diffSummary":
          return {
            id: req.id,
            ok: true,
            result: (diffFilesByScope[req.params.scope] ?? []) as T,
          };
        case "git.diffPatch":
          return {
            id: req.id,
            ok: true,
            result: (patchesByFile[req.params.filePath] ?? null) as T,
          };
        case "requests.resolve":
        case "checkpoints.restore":
        case "runs.start":
        case "runs.cancel":
          return { id: req.id, ok: true, result: { ok: true } as T };
        case "terminal.open":
          return { id: req.id, ok: true, result: { sessionId: "term-1" } as T };
        case "toolkit.status":
          return {
            id: req.id,
            ok: true,
            result: {
              repoDir: "/home/test/vexjoy-agent",
              repoUrl: "https://github.com/notque/vexjoy-agent.git",
              installed: true,
              hasInstaller: true,
              runtimes: [
                {
                  target: "claude",
                  label: "Claude Code",
                  configDir: "/home/test/.claude",
                  detected: true,
                },
                {
                  target: "codex",
                  label: "Codex",
                  configDir: "/home/test/.codex",
                  detected: false,
                },
              ],
              checkedAt: "2026-01-01T00:00:00Z",
            } as T,
          };
        case "toolkit.previewInstall":
          return {
            id: req.id,
            ok: true,
            result: {
              repoDir: "/home/test/vexjoy-agent",
              repoUrl: "https://github.com/notque/vexjoy-agent.git",
              target: req.params?.target ?? "all",
              willClone: false,
              commands: [
                {
                  step: "apply",
                  command: "python3",
                  args: ["-m", "vexinstall", "apply", "--target", req.params?.target ?? "all"],
                  cwd: "/home/test/vexjoy-agent",
                  env: { PYTHONPATH: "scripts" },
                  display: `PYTHONPATH=scripts python3 -m vexinstall apply --target ${req.params?.target ?? "all"}`,
                },
              ],
              planSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              createdAt: "2026-01-01T00:00:00Z",
            } as T,
          };
        case "toolkit.install":
          return {
            id: req.id,
            ok: true,
            result: {
              ok: true,
              repoDir: "/home/test/vexjoy-agent",
              target: req.params.target ?? "all",
              planSha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
              steps: [
                {
                  step: "apply",
                  display: "PYTHONPATH=scripts python3 -m vexinstall apply --target all",
                  exitCode: 0,
                  stdout: "vexinstall apply ok",
                  stderr: "",
                  ok: true,
                },
              ],
            } as T,
          };
        case "toolkit.doctor":
          return {
            id: req.id,
            ok: true,
            result: {
              step: "doctor",
              display: "PYTHONPATH=scripts python3 -m vexinstall doctor --target all",
              exitCode: 0,
              stdout: "all checks green",
              stderr: "",
              ok: true,
            } as T,
          };
        default:
          return { id: req.id, ok: true, result: {} as T };
      }
    },
  };

  return client;
}

afterEach(() => {
  cleanup();
});

describe("@q3code/ui workbench", () => {
  it("renders sidebar local-only badge and switches threads", async () => {
    const client = createMockWorkbenchClient();
    render(<App client={client} />);

    expect(await screen.findByText("Local-only · 0 remote · 0 telemetry")).toBeInTheDocument();
    expect(await screen.findByText("Inspect the IPC client.")).toBeInTheDocument();

    const secondThreadBtn = screen.getByRole("button", {
      name: /Fix diff hunk staging/i,
    });
    fireEvent.click(secondThreadBtn);

    expect(await screen.findByText("Ready to apply hunk staging patch.")).toBeInTheDocument();
  });

  it("streams timeline deltas, toggles collapsible tool cards, and confirms checkpoint revert", async () => {
    const client = createMockWorkbenchClient();
    render(<App client={client} />);

    expect(await screen.findByText("Inspect the IPC client.")).toBeInTheDocument();

    // Expand collapsible command_execution card
    const toolToggle = screen.getByRole("button", {
      name: /Command · command_execution/i,
    });
    expect(toolToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toolToggle);
    expect(toolToggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("All 12 tests passed")).toBeInTheDocument();

    // Stream assistant delta events
    act(() => {
      client.emit({
        type: "turn.delta",
        threadId: "thread-1",
        runId: "run-1",
        itemId: "stream-item-1",
        delta: "Transport verified ",
      });
      client.emit({
        type: "turn.delta",
        threadId: "thread-1",
        runId: "run-1",
        itemId: "stream-item-1",
        delta: "with zero open ports.",
      });
    });

    expect(await screen.findByText("Transport verified with zero open ports.")).toBeInTheDocument();

    // Checkpoint revert confirmation flow
    fireEvent.click(screen.getByRole("button", { name: /Revert to checkpoint/i }));
    fireEvent.click(screen.getByRole("button", { name: /Confirm Revert/i }));

    await waitFor(() => {
      expect(
        client.calls.some(
          (c) => c.method === "checkpoints.restore" && c.params.checkpointId === "cp-1",
        ),
      ).toBe(true);
    });
  });

  it("handles inline approval approve and deny flow with hook SHA-256 display", async () => {
    const client = createMockWorkbenchClient();
    render(<App client={client} />);

    await screen.findByText("Inspect the IPC client.");

    const hookRequest: RuntimeRequest = {
      id: "req-hook-1",
      runId: "run-1",
      threadId: "thread-1",
      kind: "hook_approval",
      title: "Approve pre-push git hook",
      description: "Verify the hook SHA-256 before executing.",
      command: ".git/hooks/pre-push",
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      capability: {
        canApprove: true,
        canApproveSession: true,
        canDeny: true,
        canReplyText: true,
        canSelectOption: false,
      },
      status: "pending",
      createdAt: "2026-01-01T00:03:00Z",
    };

    act(() => {
      client.emit({ type: "runtime.request", request: hookRequest });
    });

    expect(await screen.findByText("Approve pre-push git hook")).toBeInTheDocument();
    expect(screen.getByTestId("approval-sha256")).toHaveTextContent(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );

    fireEvent.change(screen.getByLabelText("Approval feedback"), {
      target: { value: "Verified locally" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Approve$/i }));

    await waitFor(() => {
      expect(
        client.calls.some(
          (c) =>
            c.method === "requests.resolve" &&
            c.params.requestId === "req-hook-1" &&
            c.params.resolution.decision === "approve" &&
            c.params.resolution.text === "Verified locally",
        ),
      ).toBe(true);
    });

    // Emit a second approval and deny it
    act(() => {
      client.emit({
        type: "runtime.request",
        request: {
          ...hookRequest,
          id: "req-cmd-2",
          kind: "command_approval",
          title: "Run destructive cleanup",
          sha256: undefined,
        },
      });
    });

    expect(await screen.findByText("Run destructive cleanup")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Deny$/i }));

    await waitFor(() => {
      expect(
        client.calls.some(
          (c) =>
            c.method === "requests.resolve" &&
            c.params.requestId === "req-cmd-2" &&
            c.params.resolution.decision === "deny",
        ),
      ).toBe(true);
    });
  });

  it("switches across all 3 diff scopes and feeds inline review comments into Composer", async () => {
    const client = createMockWorkbenchClient();
    render(<App client={client} />);

    // Default scope: turn
    expect(await screen.findByText("src/client.ts")).toBeInTheDocument();

    // Switch to Working Tree scope and verify stage/unstage/discard controls
    fireEvent.click(screen.getByRole("tab", { name: "Working Tree" }));
    expect(await screen.findByText("src/staging.ts")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stage src/staging.ts" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Unstage src/staging.ts" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Discard src/staging.ts" })).toBeInTheDocument();

    // Switch to Branch scope
    fireEvent.click(screen.getByRole("tab", { name: "Branch" }));
    expect(await screen.findByText("src/branch-feature.ts")).toBeInTheDocument();

    // Add an inline review comment with Ctrl+Enter and verify it stages inside Composer
    const commentBtn = await screen.findByRole("button", {
      name: "Comment on src/branch-feature.ts line 1",
    });
    fireEvent.click(commentBtn);

    const commentBox = screen.getByLabelText("Inline review comment");
    fireEvent.change(commentBox, {
      target: { value: "Export a typed constant instead of magic number" },
    });
    fireEvent.keyDown(commentBox, { key: "Enter", ctrlKey: true });

    const stagedContainer = await screen.findByTestId("composer-review-comments");
    expect(stagedContainer).toHaveTextContent("src/branch-feature.ts:1");
    expect(stagedContainer).toHaveTextContent("Export a typed constant instead of magic number");
  });

  it("opens Command Palette on Cmd/Ctrl+K and inspects local health/security status", async () => {
    const client = createMockWorkbenchClient();
    render(<App client={client} />);

    await screen.findByText("Inspect the IPC client.");

    fireEvent.keyDown(window, { key: "k", ctrlKey: true });

    const dialog = await screen.findByRole("dialog", {
      name: "Command palette",
    });
    expect(dialog).toBeInTheDocument();

    const searchInput = screen.getByLabelText("Command palette search");
    fireEvent.change(searchInput, { target: { value: "health" } });
    fireEvent.keyDown(searchInput, { key: "Enter" });

    expect(await screen.findByText("Local Health & Security Status")).toBeInTheDocument();
    expect(screen.getByText("0 remote · 0 telemetry")).toBeInTheDocument();

    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Command palette" })).not.toBeInTheDocument();
    });
  });

  it("opens VexJoy Toolkit modal from sidebar, previews commands, and runs confirmed install and doctor", async () => {
    const client = createMockWorkbenchClient();
    render(<App client={client} />);

    await screen.findByText("Inspect the IPC client.");

    fireEvent.click(screen.getByRole("button", { name: /VexJoy Toolkit/i }));

    expect(await screen.findByRole("dialog", { name: "VexJoy Agent Toolkit" })).toBeInTheDocument();
    expect(await screen.findByTestId("toolkit-install-badge")).toHaveTextContent("Installed");
    expect(await screen.findByText(/python3 -m vexinstall apply --target all/)).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", {
        name: /Confirm & Install \/ Sync VexJoy Agent/i,
      }),
    );

    await waitFor(() => {
      expect(
        client.calls.some((c) => c.method === "toolkit.install" && c.params.confirmed === true),
      ).toBe(true);
    });
    expect(await screen.findByTestId("toolkit-output")).toHaveTextContent("vexinstall apply ok");

    fireEvent.click(screen.getByRole("button", { name: /Run Doctor/i }));
    await waitFor(() => {
      expect(client.calls.some((c) => c.method === "toolkit.doctor")).toBe(true);
    });
    expect(await screen.findByTestId("toolkit-output")).toHaveTextContent("all checks green");
  });

  it("extracts loopback token from URL fragment and clears it from history", () => {
    window.history.replaceState(null, "", "/#token=ephemeral-local-secret&view=main");
    const token = extractAndClearLoopbackToken();
    expect(token).toBe("ephemeral-local-secret");
    expect(window.location.hash).toBe("#view=main");
    window.history.replaceState(null, "", "/");
  });
});
