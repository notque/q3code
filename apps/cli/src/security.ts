import { randomBytes, timingSafeEqual } from "node:crypto";
import type { ServerResponse } from "node:http";

export type AllowedLoopbackHost = "127.0.0.1" | "localhost";

export class LoopbackSecurityError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "LoopbackSecurityError";
    this.code = code;
  }
}

const ALLOWED_LOOPBACK_HOSTS = new Set<string>(["127.0.0.1", "localhost"]);

/**
 * Enforces strict loopback-only binding. Only `127.0.0.1` and `localhost` are accepted.
 * Wildcard and non-loopback addresses (`0.0.0.0`, `::`, `::0`, LAN/WAN IPs, hostnames) are rejected.
 */
export function assertLoopbackHost(host: string): AllowedLoopbackHost {
  const normalized = host.trim().toLowerCase();
  if (!ALLOWED_LOOPBACK_HOSTS.has(normalized)) {
    throw new LoopbackSecurityError(
      "NON_LOOPBACK_HOST",
      `Refusing to bind to non-loopback host "${host}". Only "127.0.0.1" or "localhost" are allowed.`,
    );
  }
  return normalized as AllowedLoopbackHost;
}

/**
 * Generates a per-launch 256-bit CSPRNG bearer token encoded as lowercase hex.
 */
export function generateSessionToken(): string {
  return randomBytes(32).toString("hex");
}

/**
 * Performs a constant-time comparison between the expected session token and a candidate token.
 */
export function verifyBearerToken(
  expectedToken: string,
  candidateToken: string | null | undefined,
): boolean {
  if (!expectedToken || !candidateToken) {
    return false;
  }
  const expectedBuf = Buffer.from(expectedToken, "utf8");
  const candidateBuf = Buffer.from(candidateToken, "utf8");
  if (expectedBuf.length !== candidateBuf.length) {
    return false;
  }
  return timingSafeEqual(expectedBuf, candidateBuf);
}

/**
 * Extracts a bearer token from an HTTP Authorization header.
 */
export function extractBearerToken(
  authorizationHeader: string | string[] | undefined,
): string | null {
  const raw = Array.isArray(authorizationHeader) ? authorizationHeader[0] : authorizationHeader;
  if (!raw) {
    return null;
  }
  const match = /^Bearer\s+([^\s]+)$/i.exec(raw.trim());
  return match?.[1] ?? null;
}

/**
 * Validates the HTTP `Host` header against DNS-rebinding attacks.
 * Only `127.0.0.1` and `localhost` (matching the bound port when listening on TCP) are allowed.
 */
export function isAllowedLoopbackHostHeader(
  hostHeader: string | undefined,
  expectedPort?: number,
): boolean {
  if (!hostHeader) {
    return false;
  }
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("@")) {
    return false;
  }

  const colonIdx = trimmed.lastIndexOf(":");
  let hostname = trimmed;
  let port: number | undefined;

  if (colonIdx !== -1) {
    hostname = trimmed.slice(0, colonIdx);
    const portStr = trimmed.slice(colonIdx + 1);
    if (!/^\d+$/.test(portStr)) {
      return false;
    }
    port = Number.parseInt(portStr, 10);
    if (port < 1 || port > 65535) {
      return false;
    }
  }

  if (!ALLOWED_LOOPBACK_HOSTS.has(hostname)) {
    return false;
  }

  if (expectedPort !== undefined && expectedPort > 0) {
    if ((port ?? 80) !== expectedPort) {
      return false;
    }
  }

  return true;
}

export interface OriginValidationOptions {
  requireOrigin?: boolean;
}

/**
 * Validates the HTTP `Origin` header for browser requests and WebSocket upgrades.
 * Rejects any cross-origin, non-HTTP, credentialed, or mismatched-port origin.
 */
export function isAllowedLoopbackOrigin(
  originHeader: string | undefined,
  expectedPort?: number,
  options: OriginValidationOptions = {},
): boolean {
  if (originHeader === undefined) {
    return !options.requireOrigin;
  }

  const trimmed = originHeader.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== "http:") {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return false;
  }
  if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    return false;
  }
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    return false;
  }

  if (expectedPort !== undefined && expectedPort > 0) {
    const originPort = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
    if (originPort !== expectedPort) {
      return false;
    }
  }

  return true;
}

/**
 * Builds the hardened Content-Security-Policy header for the local loopback server.
 */
export function buildLocalCsp(port?: number): string {
  const connectSrc =
    port !== undefined && port > 0
      ? `'self' http://127.0.0.1:${port} ws://127.0.0.1:${port} http://localhost:${port} ws://localhost:${port}`
      : "'self'";

  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    `connect-src ${connectSrc}`,
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "worker-src 'self' blob:",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join("; ");
}

/**
 * Applies standard local-only security headers to an HTTP response.
 */
export function applySecurityHeaders(res: ServerResponse, csp: string): void {
  res.setHeader("Content-Security-Policy", csp);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
}
