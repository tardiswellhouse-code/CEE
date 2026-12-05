// Power-cut-safe file replacement (CLAUDE.md, setup-notes §13): write a temp file in the
// same directory, fsync it, rename over the target, then fsync the directory so the rename
// itself is durable. After a cut the target holds either the old or the new content, never
// a truncated or 0-byte file.

import { open, rename, unlink } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

/**
 * @param {string} filePath target file
 * @param {string|Uint8Array} data
 * @param {{mode?: number}} [opts]
 */
export async function writeFileAtomic(filePath, data, { mode = 0o644 } = {}) {
  const dir = path.dirname(filePath);
  const tmp = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`,
  );

  let fh;
  try {
    fh = await open(tmp, 'wx', mode);
    await fh.writeFile(data);
    await fh.sync();
    await fh.close();
    fh = undefined;
    await rename(tmp, filePath);
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw err;
  }
  await fsyncDir(dir);
}

async function fsyncDir(dir) {
  // Windows cannot open a directory for fsync; NTFS journals the rename itself.
  if (process.platform === 'win32') return;
  const dh = await open(dir, 'r');
  try {
    await dh.sync();
  } finally {
    await dh.close();
  }
}
