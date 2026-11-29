import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { ServerEvent } from "@q3code/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { FallbackBackend, Q3LocalServer, WsClient as WebSocket } from "../apps/cli/src/index.js";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", ""]);

function isLoopbackTarget(host: string | undefined | null): boolean {
  if (host === undefined || host === null) {
    return true;
  }
  const normalized = String(host).trim().toLowerCase();
  return LOOPBACK_HOSTS.has(normalized);
}

describe("zero-outbound-network guard", () => {
  const restores: Array<() => void> = [];

  afterEach(() => {
    while (restores.length > 0) {
      const restore = restores.pop();
      restore?.();
    }
  });

  it("performs zero outbound non-loopback network calls during server lifecycle, health, RPC, and WS events", async () => {
    const violations: string[] = [];

    const assertLoopback = (source: string, host: string | undefined | null) => {
      if (!isLoopbackTarget(host)) {
        const msg = `Blocked non-loopback ${source} attempt to "${host}"`;
        violations.push(msg);
        throw new Error(msg);
      }
    };

    // 1. Monkey-patch net.Socket.prototype.connect
    const origConnect = net.Socket.prototype.connect;
    net.Socket.prototype.connect = function patchedConnect(this: net.Socket, ...args: unknown[]) {
      const first = args[0];
      if (first && typeof first === "object" && !Array.isArray(first)) {
        const opts = first as { host?: string; path?: string };
        if (!opts.path) {
          assertLoopback("net.Socket.connect", opts.host);
        }
      } else if (typeof first === "number" && typeof args[1] === "string") {
        assertLoopback("net.Socket.connect", args[1]);
      }
      return Reflect.apply(origConnect, this, args) as net.Socket;
    } as typeof net.Socket.prototype.connect;
    restores.push(() => {
      net.Socket.prototype.connect = origConnect;
    });

    // 2. Monkey-patch http.request
    const origHttpRequest = http.request;
    http.request = function patchedHttpRequest(...args: unknown[]) {
      const first = args[0];
      if (typeof first === "string" || first instanceof URL) {
        const parsed = new URL(String(first));
        assertLoopback("http.request", parsed.hostname);
      } else if (first && typeof first === "object") {
        const opts = first as { host?: string; hostname?: string };
        assertLoopback("http.request", opts.hostname ?? opts.host);
      }
      return Reflect.apply(origHttpRequest, http, args) as http.ClientRequest;
    } as typeof http.request;
    restores.push(() => {
      http.request = origHttpRequest;
    });

    // 3. Monkey-patch https.request
    const origHttpsRequest = https.request;
    https.request = function patchedHttpsRequest(...args: unknown[]) {
      const first = args[0];
      const host =
        typeof first === "string" || first instanceof URL
          ? new URL(String(first)).hostname
          : ((first as { host?: string; hostname?: string } | undefined)?.hostname ??
            (first as { host?: string } | undefined)?.host);
      assertLoopback("https.request", host ?? "unknown-https-host");
      return Reflect.apply(origHttpsRequest, https, args) as http.ClientRequest;
    } as typeof https.request;
    restores.push(() => {
      https.request = origHttpsRequest;
    });

    // 4. Monkey-patch dns.lookup
    const origDnsLookup = dns.lookup;
    dns.lookup = function patchedDnsLookup(hostname: string, ...rest: unknown[]) {
      assertLoopback("dns.lookup", hostname);
      return Reflect.apply(origDnsLookup, dns, [hostname, ...rest]);
    } as typeof dns.lookup;
    restores.push(() => {
      dns.lookup = origDnsLookup;
    });

    // 5. Monkey-patch globalThis.fetch
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr =
        typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(urlStr);
      assertLoopback("fetch", parsed.hostname);
      return origFetch(input, init);
    }) as typeof globalThis.fetch;
    restores.push(() => {
      globalThis.fetch = origFetch;
    });

    const backend = new FallbackBackend({ version: "0.1.0-test" });
    const server = new Q3LocalServer({
      host: "127.0.0.1",
      port: 0,
      backend,
    });

    const addr = await server.start();
    try {
      // Verify guard actually catches outbound attempts if triggered.
      expect(() => http.request("http://example.com/telemetry")).toThrowError(
        /Blocked non-loopback/,
      );
      violations.length = 0;

      // Health check over loopback
      const healthRes = await fetch(`${addr.url}/api/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as {
        localOnly: boolean;
        remoteAccess: boolean;
        telemetry: boolean;
      };
      expect(healthJson.localOnly).toBe(true);
      expect(healthJson.remoteAccess).toBe(false);
      expect(healthJson.telemetry).toBe(false);

      // Authenticated RPC call over loopback
      const rpcRes = await fetch(`${addr.url}/api/rpc`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${addr.token}`,
        },
        body: JSON.stringify({ id: "req-1", method: "health.get" }),
      });
      expect(rpcRes.status).toBe(200);
      const rpcBody = (await rpcRes.json()) as { id: string; ok: boolean };
      expect(rpcBody.id).toBe("req-1");
      expect(rpcBody.ok).toBe(true);

      // WebSocket subscription over loopback
      const received = await new Promise<ServerEvent>((resolveEvent, reject) => {
        const ws = new WebSocket(`${addr.wsUrl}?token=${addr.token}`);
        const timer = setTimeout(() => {
          ws.terminate();
          reject(new Error("Timed out waiting for ServerEvent"));
        }, 3000);

        ws.on("open", () => {
          backend.emitEvent({
            type: "health.updated",
            health: backend.getHealth(),
          });
        });

        ws.on("message", (data) => {
          clearTimeout(timer);
          const parsed = JSON.parse(data.toString("utf8")) as ServerEvent;
          ws.close();
          resolveEvent(parsed);
        });

        ws.on("error", (err) => {
          clearTimeout(timer);
          reject(err);
        });
      });

      expect(received.type).toBe("health.updated");
    } finally {
      await server.stop();
      await backend.close();
    }

    expect(violations).toEqual([]);
  });
});
