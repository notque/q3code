#!/usr/bin/env node
import { pathToFileURL } from "node:url";
import { runCli } from "./bin.js";

export {
  type BackendDispatcher,
  type BackendFactory,
  createDefaultBackend,
  type DefaultBackendOptions,
  FallbackBackend,
  registerDefaultBackendFactory,
} from "./backend.js";
export {
  CLI_VERSION,
  type CliArgs,
  formatCliHelp,
  parseCliArgs,
  runCli,
} from "./bin.js";
export {
  type DetectLocalForgeOptions,
  detectLocalForgeTools,
  type LocalForgeDetectionResult,
  type LocalForgeName,
  type LocalForgeToolStatus,
} from "./local-forge.js";
export {
  type AllowedLoopbackHost,
  applySecurityHeaders,
  assertLoopbackHost,
  buildLocalCsp,
  extractBearerToken,
  generateSessionToken,
  isAllowedLoopbackHostHeader,
  isAllowedLoopbackOrigin,
  LoopbackSecurityError,
  type OriginValidationOptions,
  verifyBearerToken,
} from "./security.js";
export { WebSocket as WsClient } from "ws";
export {
  type LocalHealthResponse,
  Q3LocalServer,
  type Q3LocalServerOptions,
  type Q3ServerAddress,
} from "./server.js";

const entryArg = process.argv[1];
if (entryArg && import.meta.url === pathToFileURL(entryArg).href) {
  void runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
