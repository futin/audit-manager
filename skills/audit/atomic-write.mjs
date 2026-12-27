// atomic-write.mjs — the one way the skills write a file whole or not at all: a temp file in the target's own directory, renamed over it. A leaf with
// built-ins only. writeAtomic replaces whatever has the name, a link too; writeThrough is for a path a user named, and follows a link. Two things that look
// like it are not: evidence-package.mjs publishes a whole staged directory, and loop-state.mjs `createLoop` hard-links its temp file because it must never
// replace one.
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

/** Where descriptors somebody holds open have their names: a rename there, or over the file behind one, would leave the holder with the old file. */
const DESCRIPTORS = /^\/(?:dev\/fd|proc)\//;

/**
 * The path a write to `file` ends at, found as the kernel finds it: links are followed, a dangling one to the path it would create, and `..` is taken from
 * the real folder before it. `path.resolve`, `path.join` and `fs.realpathSync` drop `name/..` from the text instead, which names another file when `name` is
 * a link and hides that it is missing. The walk stops at an open descriptor. Throws when a folder on the way is missing, or when the path or a link on the
 * way can only name a folder (`out.json/`, `out.json/.`), as opening the file would.
 * @param {string} file
 * @returns {string}
 */
export function writeTarget(file) {
  fs.statSync(file, { throwIfNoEntry: false }); // throws on a loop of links, which the walk below would never leave
  for (let name = file; ;) {
    if (/(?:^|\/)\.{0,2}$/.test(name)) throw Object.assign(new Error(`${file} names a folder, not a file`), { code: "EISDIR" }); // basename would drop the end
    const at = path.join(fs.realpathSync.native(path.dirname(name)), path.basename(name));
    if (DESCRIPTORS.test(at) || !fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink()) return at;
    const link = fs.readlinkSync(at);
    name = path.isAbsolute(link) ? link : `${path.dirname(at)}/${link}`;
  }
}

/**
 * Writes `text` to a path a user named, which may be anything a shell can name; its folder must exist. A regular file is replaced whole through writeAtomic
 * where the path really ends (writeTarget), so a link to it stays a link, and it keeps its permission bits; a missing one is created there. Everything else
 * is written in place: a device, a pipe, an open descriptor (`/dev/fd/63`), a file in a folder that takes no temp file, a write-protected file, whose
 * refusal a rename would get around, a file with a second hard link, which a rename would leave with the old text, a file whose owner or group a new one
 * would not have, and a file the rename is refused for, as a mount point is (`docker run -v "$PWD/x.json:/x.json"`).
 * @param {string} file
 * @param {string | Uint8Array} text
 * @returns {void}
 */
export function writeThrough(file, text) {
  const at = writeTarget(file);
  const st = fs.lstatSync(at, { throwIfNoEntry: false });
  if (!st) return writeAtomic(at, text);
  const folder = path.dirname(at);
  const replaceable = st.isFile() && !DESCRIPTORS.test(at) && st.nlink === 1 && keepsOwner(st, folder)
    && allows(at, fs.constants.W_OK) && allows(folder, fs.constants.W_OK | fs.constants.X_OK);
  if (!replaceable) return fs.writeFileSync(file, text);
  const mode = st.mode & 0o7777;
  try {
    writeAtomic(at, text, { mode });
  } catch (err) {
    if (err.syscall !== "rename") throw err; // a full disk, say: writing in place would cut the old text off first
    return fs.writeFileSync(file, text);
  }
  if ((fs.statSync(at).mode & 0o7777) !== mode) fs.chmodSync(at, mode); // the umask can clear bits at the create
}

/** Whether a file this process creates in `folder` gets the owner and the group of `st`. The group is the folder's on macOS and in a setgid folder. */
function keepsOwner(st, folder) {
  if (!process.geteuid) return true; // Windows, where stat reports neither
  const dir = fs.statSync(folder);
  const group = process.platform === "darwin" || dir.mode & 0o2000 ? dir.gid : process.getegid();
  return st.uid === process.geteuid() && st.gid === group;
}

/** Whether this process has the `access` rights to `target`. */
function allows(target, access) {
  try {
    fs.accessSync(target, access);
    return true;
  } catch {
    return false;
  }
}
