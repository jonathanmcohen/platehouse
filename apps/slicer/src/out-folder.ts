// Orca's out/ folder, read through one file descriptor (issue #480).
//
// Orca's sandbox lets it change everything in its own folder, out/ included,
// and a process it left behind can still be running when the server reads
// the slice's results. Read by path, out/ could be renamed away and another
// folder, or a link, put in its place between the check and the read. So
// out/ is opened once, as a folder and never through a link (O_DIRECTORY |
// O_NOFOLLOW, then fstat), and each file is opened through that descriptor
// as /proc/self/fd/<fd>/<name>: the kernel walks from the folder that was
// opened, whatever now has its name. Each file is read with readOutputFile,
// so it is opened with O_NOFOLLOW | O_NONBLOCK and must be a small regular
// file.
//
// Before any file is read, /proc/self/fd/<fd> itself is checked to be the
// folder that was opened: the same device and inode as fstat gives. Without
// /proc, or with a /proc whose entry is not that folder, the slice fails
// with that problem. There is no path read to fall back on.
//
// A refused folder logs one line on stdout: the step that failed and the
// error's code. The line never holds a path or an error's message.
import { type BigIntStats, closeSync, constants, fstatSync, openSync, statSync } from "node:fs";
import { constants as osConstants } from "node:os";
import { type OutputRead, readOutputFile } from "./sandbox.js";

export interface OutFolder {
  /**
   * Reads the file `name` in the folder, as readOutputFile does. `name` is
   * one file name: a name with a slash, ".", ".." or "" throws.
   */
  read(name: string, limit: number): OutputRead;
  /** Closes the folder's descriptor; a second call does nothing. */
  close(): void;
}

export interface OutFolderOptions {
  /**
   * Stats a path, following links; tests pass one to stand in for /proc.
   * Defaults to statSync(path, { bigint: true }). It only decides whether
   * the folder is accepted: files are read through /proc/self/fd whatever
   * it is.
   */
  stat?: (path: string) => BigIntStats;
}

const NOT_A_FOLDER = "Orca's output folder was not a folder, so nothing in it was read.";
const NOT_THROUGH_PROC =
  "Orca's output folder could not be read through /proc, so nothing in it was read.";

const defaultStat = (path: string): BigIntStats => statSync(path, { bigint: true });

/** out/ when nothing has its name: every file in it is missing. */
const NO_FOLDER: OutFolder = {
  read: () => ({ ok: false, missing: true }),
  close: () => {},
};

/**
 * Opens `dir` for reading the files in it. Nothing with that name is a
 * folder with nothing in it; a link, a file or anything else that is not a
 * folder, or a folder that cannot be opened or read through /proc, is the
 * problem that stops the slice, is logged, and leaves nothing open. The
 * caller closes the folder it gets.
 */
export function openOutFolder(
  dir: string,
  opts: OutFolderOptions = {},
): OutFolder | { problem: string } {
  let fd: number;
  try {
    fd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  } catch (err) {
    const code = errorCode(err);
    if (code === "ENOENT") return NO_FOLDER;
    logRefused(`open failed with ${code}`);
    return { problem: NOT_A_FOLDER };
  }
  const refused = refusal(fd, opts.stat ?? defaultStat);
  if (refused !== null) {
    closeSync(fd);
    logRefused(refused.why);
    return { problem: refused.problem };
  }
  let open = true;
  return {
    read(name, limit) {
      if (name === "" || name === "." || name === ".." || name.includes("/")) {
        throw new Error(`Not one file name: ${JSON.stringify(name)}`);
      }
      // A closed descriptor's number can be reused for another file.
      if (!open) throw new Error("Orca's output folder is closed");
      return readOutputFile(`/proc/self/fd/${fd}/${name}`, limit);
    },
    close() {
      if (!open) return;
      open = false;
      closeSync(fd);
    },
  };
}

/**
 * Why the files in the folder open as `fd` cannot be read, as the slice's
 * problem and as the log says it, or null when they can.
 */
function refusal(
  fd: number,
  stat: (path: string) => BigIntStats,
): { problem: string; why: string } | null {
  let opened: BigIntStats;
  try {
    opened = fstatSync(fd, { bigint: true });
  } catch (err) {
    return { problem: NOT_A_FOLDER, why: `fstat failed with ${errorCode(err)}` };
  }
  if (!opened.isDirectory()) return { problem: NOT_A_FOLDER, why: "fstat showed no folder" };
  try {
    const entry = stat(`/proc/self/fd/${fd}`);
    if (entry.dev === opened.dev && entry.ino === opened.ino) return null;
    return { problem: NOT_THROUGH_PROC, why: "/proc was not the folder opened" };
  } catch (err) {
    return { problem: NOT_THROUGH_PROC, why: `/proc failed with ${errorCode(err)}` };
  }
}

/**
 * The name of a system error, such as EACCES, or "an unknown code" for
 * anything else, so no text an error holds reaches the log.
 */
function errorCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code;
  return typeof code === "string" && Object.hasOwn(osConstants.errno, code)
    ? code
    : "an unknown code";
}

/** Logs why out/ was refused. A log that cannot be written does not change the answer. */
function logRefused(why: string): void {
  try {
    process.stdout.write(`${new Date().toISOString()} Orca's output folder was refused: ${why}\n`);
  } catch {
    // the slice still fails with its problem
  }
}
