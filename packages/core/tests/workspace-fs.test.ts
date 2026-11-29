import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorkspaceFS, WorkspaceFSError } from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "q3code-fs-test-"): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe("WorkspaceFS", () => {
  it("confines both reads and writes inside registered roots and writes atomically with 0o600", async () => {
    const root = await makeTempDir();
    const outside = await makeTempDir();
    const outsideFile = path.join(outside, "secret.txt");
    await fs.writeFile(outsideFile, "top-secret");

    const wfs = new WorkspaceFS({ roots: [root] });

    const target = path.join(root, "src", "hello.ts");
    await wfs.writeTextFile(target, "export const x = 1;\n", { private: true });

    const stat = await fs.stat(target);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(await wfs.readTextFile(target)).toBe("export const x = 1;\n");

    // Reject direct outside reads and writes
    await expect(wfs.readTextFile(outsideFile)).rejects.toMatchObject({
      name: "WorkspaceFSError",
      code: "OUTSIDE_ROOT",
    });
    await expect(wfs.writeTextFile(path.join(outside, "evil.txt"), "bad")).rejects.toMatchObject({
      name: "WorkspaceFSError",
      code: "OUTSIDE_ROOT",
    });

    // Reject .. traversal
    await expect(
      wfs.readTextFile(path.join(root, "..", path.basename(outside), "secret.txt")),
    ).rejects.toBeInstanceOf(WorkspaceFSError);
    await expect(
      wfs.writeTextFile(path.join(root, "src", "..", "..", "escape.txt"), "bad"),
    ).rejects.toMatchObject({
      code: "OUTSIDE_ROOT",
    });
  });

  it("blocks symlink escapes on both reads and writes", async () => {
    const root = await makeTempDir();
    const outside = await makeTempDir();
    const outsideFile = path.join(outside, "outside.txt");
    await fs.writeFile(outsideFile, "outside-data");

    const linkFile = path.join(root, "escape-link.txt");
    const linkDir = path.join(root, "escape-dir");
    await fs.symlink(outsideFile, linkFile);
    await fs.symlink(outside, linkDir);

    const wfs = new WorkspaceFS({ roots: [root] });

    await expect(wfs.readTextFile(linkFile)).rejects.toMatchObject({
      code: "SYMLINK_ESCAPE",
    });
    await expect(wfs.writeTextFile(path.join(linkDir, "pwn.txt"), "bad")).rejects.toMatchObject({
      code: "SYMLINK_ESCAPE",
    });
  });

  it("blocks .git metadata writes including case variants, NTFS streams, trailing dots/spaces, and GIT~1", async () => {
    const root = await makeTempDir();
    const wfs = new WorkspaceFS({ roots: [root] });

    const forbiddenPaths = [
      path.join(root, ".git", "config"),
      path.join(root, ".GIT", "hooks", "pre-push"),
      path.join(root, ".Git.", "HEAD"),
      path.join(root, ".git ", "index"),
      path.join(root, ".git::$DATA", "config"),
      path.join(root, "GIT~1", "config"),
    ];

    for (const p of forbiddenPaths) {
      await expect(wfs.writeTextFile(p, "evil")).rejects.toMatchObject({
        code: "GIT_METADATA_WRITE_BLOCKED",
      });
    }
  });

  it("blocks UNC/network paths and NUL bytes", async () => {
    const root = await makeTempDir();
    const wfs = new WorkspaceFS({ roots: [root] });

    await expect(wfs.readTextFile("//server/share/file.txt")).rejects.toMatchObject({
      code: "UNC_PATH_BLOCKED",
    });
    await expect(wfs.readTextFile("\\\\server\\share\\file.txt")).rejects.toMatchObject({
      code: "UNC_PATH_BLOCKED",
    });
    await expect(wfs.readTextFile(path.join(root, "bad\0name.txt"))).rejects.toMatchObject({
      code: "INVALID_PATH",
    });
  });

  it("enforces 1 MB size cap, binary file detection, and non-regular file rejection", async () => {
    const root = await makeTempDir();
    const wfs = new WorkspaceFS({ roots: [root] });

    const bigFile = path.join(root, "big.txt");
    await fs.writeFile(bigFile, "a".repeat(1024 * 1024 + 10));
    await expect(wfs.readTextFile(bigFile)).rejects.toMatchObject({
      code: "FILE_TOO_LARGE",
    });

    const binFile = path.join(root, "img.bin");
    await fs.writeFile(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    await expect(wfs.readTextFile(binFile)).rejects.toMatchObject({
      code: "BINARY_FILE",
    });

    const subDir = path.join(root, "subdir");
    await fs.mkdir(subDir);
    await expect(wfs.readTextFile(subDir)).rejects.toMatchObject({
      code: "NOT_REGULAR_FILE",
    });
  });

  it("saves attachments strictly outside registered repo roots", async () => {
    const repoRoot = await makeTempDir("q3code-repo-");
    const dataDir = await makeTempDir("q3code-data-");

    const wfs = new WorkspaceFS({ roots: [repoRoot], dataDir });
    const saved = await wfs.saveAttachment({
      threadId: "thread-1",
      filename: "screenshot.png",
      content: Buffer.from("png-bytes"),
    });
    expect(saved.path.startsWith(await fs.realpath(dataDir))).toBe(true);
    expect(saved.path.startsWith(await fs.realpath(repoRoot))).toBe(false);

    // Attempting to store attachments inside the repo root is rejected
    await expect(
      wfs.saveAttachment({
        threadId: "thread-1",
        filename: "bad.txt",
        content: "nope",
        dataDir: path.join(repoRoot, ".q3data"),
      }),
    ).rejects.toMatchObject({
      code: "ATTACHMENT_INSIDE_REPO",
    });
  });
});
