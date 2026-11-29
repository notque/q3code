import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";

export type WorkspaceFSErrorCode =
  | "INVALID_PATH"
  | "OUTSIDE_ROOT"
  | "SYMLINK_ESCAPE"
  | "GIT_METADATA_WRITE_BLOCKED"
  | "UNC_PATH_BLOCKED"
  | "NOT_REGULAR_FILE"
  | "FILE_TOO_LARGE"
  | "BINARY_FILE"
  | "ATTACHMENT_INSIDE_REPO"
  | "NO_ROOTS_REGISTERED";

export class WorkspaceFSError extends Error {
  readonly code: WorkspaceFSErrorCode;

  constructor(code: WorkspaceFSErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "WorkspaceFSError";
    this.code = code;
  }
}

export interface WorkspaceFSOptions {
  roots?: string[];
  dataDir?: string;
  maxReadBytes?: number;
}

export interface AtomicWriteOptions {
  mode?: number;
  private?: boolean;
  root?: string;
}

export interface SaveAttachmentInput {
  threadId: string;
  filename: string;
  content: Buffer | Uint8Array | string;
  dataDir?: string;
}

export interface SavedAttachment {
  path: string;
  size: number;
  filename: string;
}

const DEFAULT_MAX_READ_BYTES = 1024 * 1024; // 1 MiB
const BINARY_SAMPLE_BYTES = 8192;

function isUncOrNetworkPath(rawPath: string): boolean {
  if (rawPath.startsWith("\\\\") || rawPath.startsWith("//")) {
    return true;
  }
  if (/^[\\/]{2}\?[\\/]unc[\\/]/i.test(rawPath)) {
    return true;
  }
  return false;
}

function assertValidRawPath(rawPath: string): void {
  if (!rawPath || rawPath.trim().length === 0) {
    throw new WorkspaceFSError("INVALID_PATH", "Path must be a non-empty string");
  }
  if (rawPath.includes("\0")) {
    throw new WorkspaceFSError("INVALID_PATH", "Path must not contain NUL bytes");
  }
  if (isUncOrNetworkPath(rawPath)) {
    throw new WorkspaceFSError("UNC_PATH_BLOCKED", `UNC or network path rejected: ${rawPath}`);
  }
}

/**
 * Normalizes a single path segment to detect `.git` metadata spoofing:
 * - case-insensitive `.git`
 * - NTFS alternate data streams (`:`)
 * - trailing dots and spaces (Windows/NTFS canonicalization)
 * - 8.3 shortname `GIT~1`, `GIT~2`, etc.
 */
export function isGitMetadataSegment(segment: string): boolean {
  const withoutStream = segment.split(":")[0] ?? segment;
  const trimmed = withoutStream.replace(/[. ]+$/g, "").toLowerCase();
  if (trimmed === ".git") {
    return true;
  }
  if (/^git~\d+$/.test(trimmed)) {
    return true;
  }
  return false;
}

function isContainedWithin(realRoot: string, candidate: string): boolean {
  const rel = path.relative(realRoot, candidate);
  if (rel === "") {
    return true;
  }
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return false;
  }
  return true;
}

function isLikelyBinary(buf: Buffer): boolean {
  const sampleLen = Math.min(buf.length, BINARY_SAMPLE_BYTES);
  if (sampleLen === 0) {
    return false;
  }
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i++) {
    const byte = buf[i];
    if (byte === undefined) {
      continue;
    }
    if (byte === 0) {
      return true;
    }
    if (byte < 0x07 || (byte > 0x0d && byte < 0x20 && byte !== 0x1b)) {
      suspicious += 1;
    }
  }
  return suspicious / sampleLen > 0.3;
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/^\.+/, "");
  return cleaned.length > 0 ? cleaned.slice(0, 128) : fallback;
}

export class WorkspaceFS {
  private readonly registeredRoots = new Set<string>();
  private readonly dataDir?: string;
  private readonly maxReadBytes: number;

  constructor(options: WorkspaceFSOptions = {}) {
    this.maxReadBytes = options.maxReadBytes ?? DEFAULT_MAX_READ_BYTES;
    if (options.dataDir !== undefined) {
      this.dataDir = path.resolve(options.dataDir);
    }
    for (const root of options.roots ?? []) {
      this.registerRoot(root);
    }
  }

  registerRoot(rootPath: string): void {
    assertValidRawPath(rootPath);
    this.registeredRoots.add(path.resolve(rootPath));
  }

  unregisterRoot(rootPath: string): void {
    this.registeredRoots.delete(path.resolve(rootPath));
  }

  getRoots(): string[] {
    return [...this.registeredRoots];
  }

  private async resolveRealRoots(explicitRoot?: string): Promise<string[]> {
    const roots = explicitRoot ? [path.resolve(explicitRoot)] : [...this.registeredRoots];
    if (roots.length === 0) {
      throw new WorkspaceFSError("NO_ROOTS_REGISTERED", "No workspace roots are registered");
    }
    const realRoots: string[] = [];
    for (const root of roots) {
      try {
        realRoots.push(await fs.realpath(root));
      } catch {
        // Root may not exist yet or was removed; skip unresolvable roots
      }
    }
    if (realRoots.length === 0) {
      throw new WorkspaceFSError(
        "OUTSIDE_ROOT",
        "None of the registered workspace roots could be resolved on disk",
      );
    }
    return realRoots;
  }

  /**
   * Resolves and validates a path for either read or write access against registered roots.
   */
  async resolveConfinedPath(
    targetPath: string,
    mode: "read" | "write",
    explicitRoot?: string,
  ): Promise<{ resolvedPath: string; matchedRoot: string }> {
    assertValidRawPath(targetPath);

    const realRoots = await this.resolveRealRoots(explicitRoot);
    const defaultRoot = realRoots[0];
    if (!defaultRoot) {
      throw new WorkspaceFSError("NO_ROOTS_REGISTERED", "No workspace roots are registered");
    }
    const candidateAbs = path.isAbsolute(targetPath)
      ? path.resolve(targetPath)
      : path.resolve(defaultRoot, targetPath);

    if (mode === "read") {
      let realTarget: string;
      try {
        realTarget = await fs.realpath(candidateAbs);
      } catch (err) {
        // Check if lexical path itself was outside all roots before surfacing ENOENT
        const lexMatch = realRoots.find((r) => isContainedWithin(r, candidateAbs));
        if (!lexMatch) {
          throw new WorkspaceFSError(
            "OUTSIDE_ROOT",
            `Read target escapes registered workspace roots: ${targetPath}`,
            { cause: err },
          );
        }
        throw err;
      }

      const matchedRoot = realRoots.find((r) => isContainedWithin(r, realTarget));
      if (!matchedRoot) {
        // Distinguish symlink escape vs direct outside-root access
        const lexInside = realRoots.some((r) => isContainedWithin(r, candidateAbs));
        throw new WorkspaceFSError(
          lexInside ? "SYMLINK_ESCAPE" : "OUTSIDE_ROOT",
          lexInside
            ? `Read target resolves via symlink outside workspace root: ${targetPath}`
            : `Read target is outside registered workspace roots: ${targetPath}`,
        );
      }

      return { resolvedPath: realTarget, matchedRoot };
    }

    // Write mode: resolve nearest existing ancestor via realpath
    const missingSegments: string[] = [];
    let current = candidateAbs;
    let resolvedAncestor: string | undefined;

    while (true) {
      try {
        resolvedAncestor = await fs.realpath(current);
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") {
          throw err;
        }
        const parent = path.dirname(current);
        if (parent === current) {
          throw new WorkspaceFSError(
            "OUTSIDE_ROOT",
            `Could not resolve any existing ancestor for write target: ${targetPath}`,
          );
        }
        missingSegments.unshift(path.basename(current));
        current = parent;
      }
    }

    // Ensure the existing target itself (if it exists) is not a symlink escaping the root
    const matchedRoot = realRoots.find((r) => isContainedWithin(r, resolvedAncestor));
    if (!matchedRoot) {
      const lexInside = realRoots.some((r) => isContainedWithin(r, candidateAbs));
      throw new WorkspaceFSError(
        lexInside ? "SYMLINK_ESCAPE" : "OUTSIDE_ROOT",
        lexInside
          ? `Write target resolves via symlink outside workspace root: ${targetPath}`
          : `Write target is outside registered workspace roots: ${targetPath}`,
      );
    }

    const finalResolved = path.resolve(resolvedAncestor, ...missingSegments);
    if (!isContainedWithin(matchedRoot, finalResolved)) {
      throw new WorkspaceFSError(
        "OUTSIDE_ROOT",
        `Write target escapes workspace root: ${targetPath}`,
      );
    }

    // Block any write touching `.git` metadata (check both raw target segments and resolved relative segments)
    const relFromRoot = path.relative(matchedRoot, finalResolved);
    const rawSegments = targetPath.split(/[\\/]+/).filter(Boolean);
    const relSegments = relFromRoot.split(path.sep).filter(Boolean);
    for (const seg of [...rawSegments, ...relSegments]) {
      if (isGitMetadataSegment(seg)) {
        throw new WorkspaceFSError(
          "GIT_METADATA_WRITE_BLOCKED",
          `Writes to Git metadata are blocked: ${targetPath}`,
        );
      }
    }

    return { resolvedPath: finalResolved, matchedRoot };
  }

  private getSafeReadOpenFlags(): number {
    let flags = fsConstants.O_RDONLY;
    if (typeof fsConstants.O_NOFOLLOW === "number") {
      flags |= fsConstants.O_NOFOLLOW;
    }
    if (typeof fsConstants.O_NONBLOCK === "number") {
      flags |= fsConstants.O_NONBLOCK;
    }
    return flags;
  }

  async readBuffer(
    filePath: string,
    options: { maxBytes?: number; root?: string } = {},
  ): Promise<Buffer> {
    const { resolvedPath } = await this.resolveConfinedPath(filePath, "read", options.root);
    const maxBytes = options.maxBytes ?? this.maxReadBytes;

    const handle = await fs.open(resolvedPath, this.getSafeReadOpenFlags());
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new WorkspaceFSError(
          "NOT_REGULAR_FILE",
          `Refusing to read non-regular file: ${filePath}`,
        );
      }
      if (stat.size > maxBytes) {
        throw new WorkspaceFSError(
          "FILE_TOO_LARGE",
          `File exceeds maximum allowed size of ${maxBytes} bytes (${stat.size} bytes): ${filePath}`,
        );
      }

      const chunks: Buffer[] = [];
      let total = 0;
      const buf = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1024, stat.size + 1)));
      while (true) {
        const { bytesRead } = await handle.read(buf, 0, buf.length, null);
        if (bytesRead === 0) {
          break;
        }
        total += bytesRead;
        if (total > maxBytes) {
          throw new WorkspaceFSError(
            "FILE_TOO_LARGE",
            `File exceeded maximum allowed size of ${maxBytes} bytes while reading: ${filePath}`,
          );
        }
        chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
      }
      return Buffer.concat(chunks, total);
    } finally {
      await handle.close();
    }
  }

  async readTextFile(
    filePath: string,
    options: { maxBytes?: number; root?: string } = {},
  ): Promise<string> {
    const buffer = await this.readBuffer(filePath, options);
    if (isLikelyBinary(buffer)) {
      throw new WorkspaceFSError(
        "BINARY_FILE",
        `Refusing to read binary file as text: ${filePath}`,
      );
    }
    return buffer.toString("utf8");
  }

  async writeFileAtomic(
    filePath: string,
    data: Buffer | Uint8Array | string,
    options: AtomicWriteOptions = {},
  ): Promise<string> {
    const { resolvedPath, matchedRoot } = await this.resolveConfinedPath(
      filePath,
      "write",
      options.root,
    );

    const parentDir = path.dirname(resolvedPath);
    await fs.mkdir(parentDir, { recursive: true });

    // Re-verify parentDir after mkdir to prevent race with symlinks
    const realParent = await fs.realpath(parentDir);
    if (!isContainedWithin(matchedRoot, realParent)) {
      throw new WorkspaceFSError(
        "SYMLINK_ESCAPE",
        `Parent directory resolved outside workspace root: ${filePath}`,
      );
    }

    // If target already exists as a symlink, refuse to follow or silently overwrite outside root
    try {
      const lstat = await fs.lstat(resolvedPath);
      if (lstat.isSymbolicLink()) {
        throw new WorkspaceFSError(
          "SYMLINK_ESCAPE",
          `Refusing to write through symbolic link: ${filePath}`,
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }

    const mode = options.mode ?? (options.private === false ? 0o644 : 0o600);
    const tmpName = `.q3tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
    const tmpPath = path.join(realParent, tmpName);

    let flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY;
    if (typeof fsConstants.O_NOFOLLOW === "number") {
      flags |= fsConstants.O_NOFOLLOW;
    }

    const handle = await fs.open(tmpPath, flags, mode);
    try {
      const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
      await handle.writeFile(buf);
      await handle.sync();
    } catch (err) {
      await handle.close().catch(() => {});
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
    await handle.close();

    try {
      await fs.chmod(tmpPath, mode);
      await fs.rename(tmpPath, resolvedPath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }

    return resolvedPath;
  }

  async writeTextFile(
    filePath: string,
    content: string,
    options: AtomicWriteOptions = {},
  ): Promise<string> {
    return this.writeFileAtomic(filePath, content, options);
  }

  /**
   * Saves an attachment strictly OUTSIDE all registered repository roots under
   * `<dataDir>/attachments/<threadId>/`.
   */
  async saveAttachment(input: SaveAttachmentInput): Promise<SavedAttachment> {
    const effectiveDataDir = input.dataDir ? path.resolve(input.dataDir) : this.dataDir;
    if (!effectiveDataDir) {
      throw new WorkspaceFSError(
        "INVALID_PATH",
        "dataDir must be configured on WorkspaceFS or provided to saveAttachment",
      );
    }
    assertValidRawPath(effectiveDataDir);

    const safeThreadId = sanitizeSegment(input.threadId, "thread");
    const safeName = sanitizeSegment(path.basename(input.filename), "attachment.bin");
    const attachmentsDir = path.join(effectiveDataDir, "attachments", safeThreadId);

    // Ensure attachments directory is NOT inside any registered project/worktree root
    const registeredRealRoots: string[] = [];
    for (const root of this.registeredRoots) {
      try {
        registeredRealRoots.push(await fs.realpath(root));
      } catch {
        registeredRealRoots.push(path.resolve(root));
      }
    }

    await fs.mkdir(attachmentsDir, { recursive: true, mode: 0o700 });
    const realAttachmentsDir = await fs.realpath(attachmentsDir);

    for (const root of registeredRealRoots) {
      if (isContainedWithin(root, realAttachmentsDir)) {
        throw new WorkspaceFSError(
          "ATTACHMENT_INSIDE_REPO",
          `Attachment directory ${realAttachmentsDir} must live outside workspace root ${root}`,
        );
      }
    }

    const uniqueFilename = `${randomBytes(6).toString("hex")}-${safeName}`;
    const finalPath = path.join(realAttachmentsDir, uniqueFilename);
    const tmpPath = path.join(realAttachmentsDir, `.q3att-${randomBytes(8).toString("hex")}`);
    const buf =
      typeof input.content === "string"
        ? Buffer.from(input.content, "utf8")
        : Buffer.from(input.content);

    let flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY;
    if (typeof fsConstants.O_NOFOLLOW === "number") {
      flags |= fsConstants.O_NOFOLLOW;
    }
    const handle = await fs.open(tmpPath, flags, 0o600);
    try {
      await handle.writeFile(buf);
      await handle.sync();
    } catch (err) {
      await handle.close().catch(() => {});
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }
    await handle.close();

    try {
      await fs.chmod(tmpPath, 0o600);
      await fs.rename(tmpPath, finalPath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => {});
      throw err;
    }

    return {
      path: finalPath,
      size: buf.byteLength,
      filename: uniqueFilename,
    };
  }
}
