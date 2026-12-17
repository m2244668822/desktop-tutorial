import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { assertAllowedPath } from "./permission.js";

function fail(code) {
  throw Object.assign(new Error(code), { code });
}

function within(root, target) {
  const relative = path.relative(root, target);
  return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep));
}

export function checkedWorkspaceRoot(root) {
  const resolved = path.resolve(root);
  if (!fs.statSync(resolved).isDirectory()) fail("workspace_root_invalid");
  return fs.realpathSync(resolved);
}

// Check every existing component, including Windows junctions. Missing tails
// are allowed for create operations. A concurrent directory swap still needs
// an OS-level isolation boundary.
export function checkedWorkspacePath(root, requested, { allowMissing = false } = {}) {
  const realRoot = checkedWorkspaceRoot(root);
  const lexicalRoot = path.resolve(root);
  const target = path.resolve(lexicalRoot, requested);
  assertAllowedPath(lexicalRoot, target);
  if (!within(lexicalRoot, target)) fail("path_outside_workspace");
  const parts = path.relative(lexicalRoot, target).split(path.sep).filter(Boolean);
  // Windows alternate data streams must not bypass file-level policy.
  if (parts.some(part => part.includes(":"))) fail("path_stream_denied");
  if (parts.some(part => /^(\.git|\.ssh|\.aws|\.azure|\.gnupg)$/i.test(part) || /^\.env(?:\.|$)/i.test(part))) {
    fail("path_denied_by_policy");
  }
  let current = realRoot;
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]);
    let info;
    try {
      info = fs.lstatSync(current);
    } catch (error) {
      if (error.code !== "ENOENT" || !allowMissing) throw error;
      const missing = path.join(current, ...parts.slice(index + 1));
      if (!within(realRoot, missing)) fail("path_outside_workspace");
      return missing;
    }
    if (info.isSymbolicLink()) fail("path_link_denied");
    // A hard-linked file can alias data outside the workspace even when its
    // realpath is inside. Reject multiply linked regular files.
    if (info.isFile() && info.nlink > 1) fail("path_hardlink_denied");
    const real = fs.realpathSync(current);
    if (!within(realRoot, real)) fail("path_outside_workspace");
    current = real;
  }
  return current;
}

// Revalidate the opened handle before reading. This narrows the path-swap
// window for reads. It does not provide an OS sandbox for write operations.
async function openVerifiedFile(root, requested, flags, { allowMissing = false } = {}) {
  const target = checkedWorkspacePath(root, requested, { allowMissing });
  const handle = await fs.promises.open(target, flags | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = await handle.stat();
    const checked = checkedWorkspacePath(root, requested);
    const current = await fs.promises.lstat(checked);
    if (!opened.isFile() || !current.isFile() || opened.nlink > 1 ||
        !opened.ino || !current.ino || opened.dev !== current.dev || opened.ino !== current.ino) {
      fail("workspace_open_identity_mismatch");
    }
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

export async function readWorkspaceFile(root, requested, maxBytes = Infinity) {
  const handle = await openVerifiedFile(root, requested, fs.constants.O_RDONLY);
  try {
    if (Number.isFinite(maxBytes)) {
      const info = await handle.stat();
      if (info.size > maxBytes) fail("workspace_file_limit");
      const buffer = Buffer.alloc(maxBytes + 1);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
        if (!bytesRead) break;
        offset += bytesRead;
      }
      if (offset > maxBytes) fail("workspace_file_limit");
      return buffer.subarray(0, offset).toString("utf8");
    }
    return await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
}

// Bind a reviewed move/trash to a bounded snapshot of the entire source.
// This detects changes between review and execution. A path swap after the
// final check still requires OS-level isolation.
export async function workspaceSourceIdentity(root, requested) {
  const budget = { entries: 0, bytes: 0 };
  async function snapshot(source) {
    if (++budget.entries > 4096) fail("workspace_source_limit");
    const target = checkedWorkspacePath(root, source);
    const info = fs.lstatSync(target);
    if (!info.ino || (!info.isFile() && !info.isDirectory())) fail("workspace_source_identity_unavailable");
    if (info.isDirectory()) {
      const names = (await fs.promises.readdir(target)).sort();
      const children = [];
      for (const name of names) {
        children.push([name, await snapshot(path.join(target, name))]);
      }
      const checked = checkedWorkspacePath(root, source);
      const after = fs.lstatSync(checked);
      if (!after.isDirectory() || info.dev !== after.dev || info.ino !== after.ino ||
          info.mtimeMs !== after.mtimeMs || info.ctimeMs !== after.ctimeMs) fail("workspace_source_changed");
      return [after.dev, after.ino, "directory", children];
    }
    budget.bytes += info.size;
    if (budget.bytes > 64 * 1024 * 1024) fail("workspace_source_limit");
    const handle = await openVerifiedFile(root, source, fs.constants.O_RDONLY);
    try {
      const before = await handle.stat();
      if (before.dev !== info.dev || before.ino !== info.ino || before.size !== info.size ||
          before.mtimeMs !== info.mtimeMs || before.ctimeMs !== info.ctimeMs) fail("workspace_source_changed");
      const digest = crypto.createHash("sha256");
      const buffer = Buffer.alloc(64 * 1024);
      let position = 0;
      while (true) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (!bytesRead) break;
        position += bytesRead;
        if (position > before.size) fail("workspace_source_changed");
        digest.update(buffer.subarray(0, bytesRead));
      }
      const after = await handle.stat();
      const checked = checkedWorkspacePath(root, source);
      const current = fs.lstatSync(checked);
      if (!current.isFile() || before.dev !== info.dev || before.ino !== info.ino ||
          before.dev !== current.dev || before.ino !== current.ino || before.size !== after.size ||
          before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
          after.size !== current.size || after.mtimeMs !== current.mtimeMs ||
          after.ctimeMs !== current.ctimeMs) fail("workspace_source_changed");
      return [after.dev, after.ino, after.size, digest.digest("hex"), "file"];
    } finally {
      await handle.close();
    }
  }
  return crypto.createHash("sha256").update(JSON.stringify(await snapshot(requested))).digest("hex");
}

// Audit writes must use the verified handle too. Checking a pathname and then
// appending by pathname could follow a replacement link.
export function appendWorkspaceRecord(root, requested, line) {
  const target = checkedWorkspacePath(root, requested, { allowMissing: true });
  const flags = fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(target, flags);
  try {
    const opened = fs.fstatSync(fd);
    const checked = checkedWorkspacePath(root, requested);
    const current = fs.lstatSync(checked);
    if (!opened.isFile() || !current.isFile() || opened.nlink > 1 ||
        !opened.ino || !current.ino || opened.dev !== current.dev || opened.ino !== current.ino) {
      fail("workspace_open_identity_mismatch");
    }
    fs.writeFileSync(fd, line, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

export async function createWorkspaceFile(root, requested, content) {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL;
  const handle = await openVerifiedFile(root, requested, flags, { allowMissing: true });
  try {
    await handle.writeFile(content, "utf8");
  } finally {
    await handle.close();
  }
}

// Use the verified handle for the entire patch. A fresh path lookup at write
// time could follow a swapped junction. Concurrent writers still need OS-level
// coordination, and a failed write can leave a partial file.
export async function patchWorkspaceFile(root, requested, beforeHash, content, hash) {
  const handle = await openVerifiedFile(root, requested, fs.constants.O_RDWR);
  try {
    const before = await handle.readFile("utf8");
    if (hash(before) !== beforeHash) fail("workspace_file_changed");
    const bytes = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset);
      if (!bytesWritten) fail("workspace_write_incomplete");
      offset += bytesWritten;
    }
    await handle.truncate(bytes.length);
  } finally {
    await handle.close();
  }
}
