import os from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import {
  BoundedScrollback,
  PtyManager,
  SCRUBBED_TERMINAL_ENV_VARS,
  scrubTerminalEnv,
} from "../src/index.js";

const managers: PtyManager[] = [];

afterEach(async () => {
  while (managers.length > 0) {
    const mgr = managers.pop();
    if (mgr) {
      await mgr.shutdownAll({ graceMs: 30 });
    }
  }
});

describe("PtyManager", () => {
  it("scrubs multiplexer, port, and Electron environment variables", () => {
    const dirtyEnv: NodeJS.ProcessEnv = {
      PATH: "/usr/bin:/bin",
      HOME: "/tmp",
      TMUX: "/tmp/tmux-1000/default,123,0",
      TMUX_PANE: "%0",
      STY: "1234.pts-0.host",
      WINDOW: "1",
      ZELLIJ: "0",
      ZELLIJ_SESSION_NAME: "dev",
      ZELLIJ_PANE_ID: "42",
      PORT: "3000",
      ELECTRON_RUN_AS_NODE: "1",
      ELECTRON_RENDERER_PORT: "9999",
      CUSTOM_SAFE: "keep-me",
    };

    const cleaned = scrubTerminalEnv(dirtyEnv);
    for (const key of SCRUBBED_TERMINAL_ENV_VARS) {
      expect(cleaned[key]).toBeUndefined();
    }
    expect(cleaned.CUSTOM_SAFE).toBe("keep-me");
    expect(cleaned.TERM).toBeTruthy();
  });

  it("enforces bounded scrollback line and byte limits", () => {
    const sb = new BoundedScrollback(10, 2048);
    for (let i = 1; i <= 25; i++) {
      sb.append(`line-${i}\n`);
    }
    expect(sb.getLineCount()).toBeLessThanOrEqual(10);
    expect(sb.getText()).not.toContain("line-1\n");
    expect(sb.getText()).toContain("line-25\n");

    const byteSb = new BoundedScrollback(5000, 1024);
    for (let i = 0; i < 40; i++) {
      byteSb.append(`${"x".repeat(60)}\n`);
    }
    expect(byteSb.getByteSize()).toBeLessThanOrEqual(1024);
  });

  it("spawns shell, coalesces output, supports resize, and cleanly tears down processes", async () => {
    const mgr = new PtyManager({ forcePipeFallback: true, coalesceMs: 2 });
    managers.push(mgr);

    const receivedData: string[] = [];
    const resizeEvents: Array<{ cols?: number; rows?: number }> = [];
    mgr.onEvent((ev) => {
      if (ev.type === "data" && ev.data) {
        receivedData.push(ev.data);
      } else if (ev.type === "resize") {
        resizeEvents.push({ cols: ev.cols, rows: ev.rows });
      }
    });

    const session = await mgr.spawnSession({
      cwd: os.tmpdir(),
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    expect(session.pid).toBeGreaterThan(1);
    expect(mgr.getActivePids()).toContain(session.pid);

    mgr.resize(session.sessionId, 120, 40);
    expect(resizeEvents).toEqual([{ cols: 120, rows: 40 }]);

    mgr.write(session.sessionId, "echo Q3CODE_PTY_OK\n");

    // Wait up to 2s for output to arrive
    const deadline = Date.now() + 2000;
    while (!receivedData.join("").includes("Q3CODE_PTY_OK") && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }

    expect(receivedData.join("")).toContain("Q3CODE_PTY_OK");
    expect(mgr.getScrollback(session.sessionId)).toContain("Q3CODE_PTY_OK");

    await mgr.closeSession(session.sessionId, { graceMs: 30 });
    expect(mgr.getSession(session.sessionId)).toBeUndefined();
    expect(mgr.getActivePids()).not.toContain(session.pid);
  });
});
