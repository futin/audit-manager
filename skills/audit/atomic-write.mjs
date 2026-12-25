// atomic-write.mjs — the one way the skills write a file whole or not at all: a temp file in the target's own directory, renamed over it. A leaf with
// built-ins only. Two things that look like it are not: evidence-package.mjs publishes a whole staged directory, and loop-state.mjs `createLoop` hard-links
// its temp file because it must never replace one.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Opens `target`, hands its descriptor to `use` and closes it whatever happens. */
function withFd(target, flags, mode, use) {
  const fd = fs.openSync(target, flags, mode);
  try {
    use(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Writes `text` to `file`, replacing what is there, and creates the parent directory when it is missing. On any failure the target is left as it was, the
 * temp file is removed and the original error is thrown. The temp file is hidden, created exclusively, and carries random bytes beside the pid: the board's
 * container and the host share AM_HOME and can have the same pid.
 * @param {string} file
 * @param {string | Uint8Array} text
 * @param {{ mode?: number, dirMode?: number, fsync?: boolean, beforeRename?: () => void }} [options] `mode` and `dirMode` are those of the file and of a
 *   directory it creates (the umask applies); `fsync` also syncs the file and then its directory, so the write survives a kernel crash; `beforeRename` runs
 *   between the write and the rename, and a throw from it stops the write
 * @returns {void}
 */
export function writeAtomic(file, text, { mode = 0o666, dirMode = 0o777, fsync = false, beforeRename } = {}) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: dirMode });
  const temp = path.join(dir, `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`);
  try {
    withFd(temp, "wx", mode, (fd) => {
      fs.writeFileSync(fd, text);
      if (fsync) fs.fsyncSync(fd);
    });
    beforeRename?.();
    fs.renameSync(temp, file);
  } catch (err) {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // the write's own error is the one to report
    }
    throw err;
  }
  if (fsync) withFd(dir, "r", undefined, (fd) => fs.fsyncSync(fd));
}
