import { MessageChannel } from "node:worker_threads";
import type { ServerEvent } from "@q3code/contracts";
import { describe, expect, it } from "vitest";
import {
  UtilityFallbackBackend,
  attachUtilityPort,
  buildDesktopCsp,
  createHardenedWebPreferences,
  createPreloadBridge,
  isAllowedExternalUrl,
  isAllowedNavigationUrl,
} from "../apps/desktop/src/index.js";

describe("Desktop Electron shell security", () => {
  it("enforces strict desktop CSP with connect-src 'self' and zero remote origins", () => {
    const csp = buildDesktopCsp();
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toMatch(/https?:\/\//i);
    expect(csp).not.toMatch(/wss?:\/\//i);
  });

  it("constructs hardened BrowserWindow webPreferences", () => {
    const prefs = createHardenedWebPreferences("/app/preload.js");
    expect(prefs.contextIsolation).toBe(true);
    expect(prefs.nodeIntegration).toBe(false);
    expect(prefs.sandbox).toBe(true);
    expect(prefs.webviewTag).toBe(false);
    expect(prefs.webSecurity).toBe(true);
    expect(prefs.allowRunningInsecureContent).toBe(false);
    expect(prefs.preload).toBe("/app/preload.js");
  });

  it("strictly allowlists safe external URLs and rejects dangerous schemes and credentials", () => {
    // Allowed
    expect(isAllowedExternalUrl("https://example.com/docs")).toBe(true);
    expect(isAllowedExternalUrl("http://127.0.0.1:4173")).toBe(true);
    expect(isAllowedExternalUrl("vscode://file/home/user/repo/src/index.ts")).toBe(true);
    expect(isAllowedExternalUrl("cursor://file/home/user/repo/README.md")).toBe(true);

    // Rejected
    expect(isAllowedExternalUrl("javascript:alert(1)")).toBe(false);
    expect(isAllowedExternalUrl("file:///etc/passwd")).toBe(false);
    expect(isAllowedExternalUrl("data:text/html,<script>alert(1)</script>")).toBe(false);
    expect(isAllowedExternalUrl("cmd:calc")).toBe(false);
    expect(isAllowedExternalUrl("https://user:pass@example.com")).toBe(false);
    expect(isAllowedExternalUrl("https://token@example.com")).toBe(false);
    expect(isAllowedExternalUrl("vscode://user@file/home/user/repo")).toBe(false);
    expect(isAllowedExternalUrl("vscode://file/home/../../../etc/passwd")).toBe(false);
    expect(isAllowedExternalUrl("vscode://extension/foo.bar")).toBe(false);
    expect(isAllowedExternalUrl("")).toBe(false);
  });

  it("blocks cross-origin navigations and file:// path traversal escapes", () => {
    expect(isAllowedNavigationUrl("http://127.0.0.1:3000/thread/1", "http://127.0.0.1:3000")).toBe(
      true,
    );
    expect(isAllowedNavigationUrl("https://evil.example/phish", "http://127.0.0.1:3000")).toBe(
      false,
    );
    expect(isAllowedNavigationUrl("file:///etc/passwd", "file:///app/index.html")).toBe(false);
    expect(isAllowedNavigationUrl("file:///app/other.html", "file:///app/index.html")).toBe(false);
    expect(isAllowedNavigationUrl("file:///app/index.html", "file:///app/index.html")).toBe(true);
    expect(
      isAllowedNavigationUrl("file:///app/index.html#thread-1", "file:///app/index.html"),
    ).toBe(true);
  });

  it("exposes compatible request/subscribe and sendRequest/onEvent methods for DesktopPortClient", async () => {
    const { DesktopPortClient } = await import("../packages/ui/src/api/client.js");
    const { port1, port2 } = new MessageChannel();
    const backend = new UtilityFallbackBackend({ version: "0.1.0-compat" });
    const disposeUtility = attachUtilityPort(port1, backend);

    const bridge = createPreloadBridge(
      {
        on() {
          return undefined;
        },
        async invoke() {
          return null;
        },
      },
      port2,
    );

    const uiClient = new DesktopPortClient(bridge);

    try {
      const res = await uiClient.request<{ status: string; version: string }>({
        id: "compat-1",
        method: "health.get",
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.result.version).toBe("0.1.0-compat");
      }

      const evPromise = new Promise<ServerEvent>((resolve) => {
        const unsub = uiClient.subscribe((ev) => {
          unsub();
          resolve(ev);
        });
        backend.emitEvent({
          type: "turn.delta",
          threadId: "t-compat",
          runId: "r-compat",
          itemId: "i-compat",
          delta: "bridge-ok",
        });
      });

      const ev = await evPromise;
      expect(ev).toEqual({
        type: "turn.delta",
        threadId: "t-compat",
        runId: "r-compat",
        itemId: "i-compat",
        delta: "bridge-ok",
      });
    } finally {
      uiClient.dispose();
      disposeUtility();
      port2.close();
      await backend.close();
    }
  });

  it("dispatches IPC requests and streams ServerEvents over MessagePort with zero TCP ports", async () => {
    const { port1, port2 } = new MessageChannel();
    const backend = new UtilityFallbackBackend({ version: "0.1.0-desktop" });
    const disposeUtility = attachUtilityPort(port1, backend);

    const bridge = createPreloadBridge(
      {
        on() {
          return undefined;
        },
        async invoke() {
          return null;
        },
      },
      port2,
    );

    try {
      expect(bridge.isPortReady()).toBe(true);

      const response = await bridge.sendRequest({
        id: "desktop-rpc-1",
        method: "health.get",
      });
      expect(response.id).toBe("desktop-rpc-1");
      expect(response.ok).toBe(true);
      if (response.ok) {
        const health = response.result as { status: string; version: string };
        expect(health.status).toBe("ok");
        expect(health.version).toBe("0.1.0-desktop");
      }

      const receivedEvent = await new Promise<ServerEvent>((resolve) => {
        const unsubscribe = bridge.onEvent((event) => {
          unsubscribe();
          resolve(event);
        });
        backend.emitEvent({
          type: "turn.delta",
          threadId: "t-desktop",
          runId: "r-desktop",
          itemId: "i-desktop",
          delta: "port-streamed",
        });
      });

      expect(receivedEvent).toEqual({
        type: "turn.delta",
        threadId: "t-desktop",
        runId: "r-desktop",
        itemId: "i-desktop",
        delta: "port-streamed",
      });
    } finally {
      disposeUtility();
      port2.close();
      await backend.close();
    }
  });
});
