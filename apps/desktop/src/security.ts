export interface HardenedWebPreferences {
  contextIsolation: true;
  nodeIntegration: false;
  sandbox: true;
  webviewTag: false;
  webSecurity: true;
  allowRunningInsecureContent: false;
  navigateOnDragDrop: false;
  preload: string;
}

export const DESKTOP_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "connect-src 'self'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "worker-src 'self' blob:",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ");

/**
 * Returns the hardened Content-Security-Policy for the Electron renderer.
 * Zero remote origins are permitted; all backend IPC travels over MessagePort.
 */
export function buildDesktopCsp(): string {
  return DESKTOP_CSP;
}

/**
 * Creates a hardened BrowserWindow webPreferences object with full process isolation.
 */
export function createHardenedWebPreferences(preloadPath: string): HardenedWebPreferences {
  return {
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    webviewTag: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    navigateOnDragDrop: false,
    preload: preloadPath,
  };
}

const ALLOWED_EDITOR_PROTOCOLS = new Set(["vscode:", "cursor:"]);

/**
 * Strict allowlist for opening external URLs from the desktop shell:
 * - Allows `https:` and `http:` URLs without embedded credentials
 * - Allows exact-shape `vscode://file/<absolute-path>` and `cursor://file/<absolute-path>`
 *   without credentials or path traversal
 * - Rejects `file:`, `javascript:`, `data:`, `cmd:`, credentials in URL, and all other schemes
 */
function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function isAllowedExternalUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string") {
    return false;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || hasControlCharacter(trimmed)) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.username !== "" || parsed.password !== "") {
    return false;
  }

  const protocol = parsed.protocol.toLowerCase();

  if (protocol === "https:" || protocol === "http:") {
    return parsed.hostname.length > 0;
  }

  if (ALLOWED_EDITOR_PROTOCOLS.has(protocol)) {
    if (parsed.hostname.toLowerCase() !== "file") {
      return false;
    }
    if (!parsed.pathname || !parsed.pathname.startsWith("/")) {
      return false;
    }
    let decodedRaw: string;
    let decodedPath: string;
    try {
      decodedRaw = decodeURIComponent(trimmed);
      decodedPath = decodeURIComponent(parsed.pathname);
    } catch {
      return false;
    }
    if (decodedRaw.includes("\0") || decodedPath.includes("\0")) {
      return false;
    }
    const rawAfterScheme = decodedRaw.slice(decodedRaw.indexOf("://") + 3);
    if (rawAfterScheme.split(/[\\/]/).some((seg) => seg === "..")) {
      return false;
    }
    const segments = decodedPath.split(/[\\/]/);
    if (segments.some((seg) => seg === "..")) {
      return false;
    }
    return decodedPath.length > 1;
  }

  return false;
}

/**
 * Validates that a navigation stays strictly within the allowed local origin.
 */
export function isAllowedNavigationUrl(rawUrl: string, allowedOrigin: string): boolean {
  if (!rawUrl || !allowedOrigin) {
    return false;
  }
  try {
    const target = new URL(rawUrl);
    const expected = new URL(allowedOrigin);
    if (expected.protocol === "file:" || expected.origin === "null") {
      return target.protocol === "file:" && target.pathname === expected.pathname;
    }
    return (
      target.origin !== "null" &&
      target.origin === expected.origin &&
      target.protocol === expected.protocol
    );
  } catch {
    return false;
  }
}

/**
 * Applies strict CSP and defense-in-depth headers to Electron session responses.
 */
export function buildDesktopResponseHeaders(
  existingHeaders: Record<string, string | string[]> = {},
): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(existingHeaders)) {
    const lower = key.toLowerCase();
    if (
      lower === "content-security-policy" ||
      lower === "x-content-type-options" ||
      lower === "referrer-policy" ||
      lower === "x-frame-options"
    ) {
      continue;
    }
    result[key] = value;
  }

  result["Content-Security-Policy"] = [buildDesktopCsp()];
  result["X-Content-Type-Options"] = ["nosniff"];
  result["Referrer-Policy"] = ["no-referrer"];
  result["X-Frame-Options"] = ["DENY"];
  return result;
}
