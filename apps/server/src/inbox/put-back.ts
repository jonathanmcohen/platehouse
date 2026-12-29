// The inbox's putting back of what took an imported file's name: a held file, symlink
// or folder goes back under its name only while the name is free.
// See README.md in this folder for the rules and their reasons.
import type { BigIntStats } from "node:fs";
import { constants } from "node:fs";
import { link, lstat, open, readlink, rename, symlink, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { uuidv7 } from "../db/ids.js";
import type { InboxPass, WatcherContext } from "./context.js";
import { COPY_CHUNK_BYTES, OPEN_SETTLED } from "./copy.js";
import { codeOf, errorText } from "./errors.js";
import type { Failed } from "./failed.js";
import { asideName, currentSignature, exists, signature } from "./names.js";
import { FAILED_DIR, HOLD_COPY_PREFIX, SWAPPED_REASON } from "./reasons.js";

/**
 * Thrown by copyBack when the held file's size or mtime moved while it was
 * copied back under its name: a writer still has it open, so the copy is cut
 * short and the held file is kept (STILL_WRITING_REASON) instead.
 */
export class StillWriting extends Error {
  constructor(name: string) {
    super(`${name} was still being written while it was copied back under its name`);
    this.name = "StillWriting";
  }
}

/**
 * How copyBack creates its temporary copy inside the holding folder: only
 * when that name is free (O_CREAT with O_EXCL fails with EEXIST otherwise, a
 * symlink there included), so it never writes through something already
 * there. It never makes the inbox name: link() does that, once the copy is
 * whole, and fails with EEXIST when the name is taken.
 */
const OPEN_EXCLUSIVE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;

export function createPutBack(ctx: WatcherContext, failed: Failed) {
  const { log, handled } = ctx;
  const { failHeld } = failed;

  /**
   * Removes what is held once it is back under its name; it stays for the
   * restart sweep if not. Known limit (issue #93, accepted by the maintainer on
   * 2026-11-11; see copyBack): after copyBack, a writer that still has the
   * held file open and writes again after its last check loses that write.
   */
  async function dropHeld(held: string, path: string): Promise<void> {
    try {
      await unlink(held);
    } catch (error) {
      log(
        `inbox: put ${path} back, but could not remove its second name ${held} ` +
          `(${errorText(error)}); it moves to ${FAILED_DIR} when the watcher next starts`,
      );
    }
  }

  /**
   * Puts what was moved out from under its name into a holding folder back
   * there, never over anything that took the name since: each route makes
   * the name only while it is free, in one step, so there is no check that a
   * writer can slip in behind.
   * - A regular file is hard-linked back (link fails with EEXIST when the
   *   name is taken), then unlinked from the holding folder. When link is
   *   refused for any other reason (EPERM under fs.protected_hardlinks for a
   *   file the watcher does not own, or a filesystem with no hard links), it
   *   is copied back instead (copyBack): copied whole to a file the watcher
   *   owns in the holding folder, then hard-linked under the name. On a
   *   filesystem with no hard links at all that link fails too, so it is not
   *   put back (it throws), rather than be written under the name piece by
   *   piece.
   * - A symlink is made again with the same target (symlink fails with
   *   EEXIST when the name is taken), then unlinked from the holding folder.
   * - A folder is renamed back, which can only ever replace an empty folder,
   *   never a file or a folder with anything in it.
   * - Anything else (a FIFO, a socket) is not put back: it throws, since
   *   nothing took the name, so SWAPPED_REASON would be false for it.
   * The lstat that decided a file is a regular file is passed to copyBack,
   * which checks that the file it opens is that one. Returns false only when
   * the name was taken, the held item left where it is. Throws when putting
   * it back failed or cannot be done, with nothing left under the name.
   */
  async function putBack(
    name: string,
    held: string,
    path: string,
    pass: InboxPass,
  ): Promise<boolean> {
    const st = await lstat(held, { bigint: true });
    if (st.isFile()) {
      try {
        await link(held, path);
      } catch (error) {
        if (codeOf(error) === "EEXIST") return false;
        return await copyBack(name, held, path, pass, st);
      }
      await dropHeld(held, path);
      return true;
    }
    if (st.isSymbolicLink()) {
      const target = await readlink(held);
      try {
        await symlink(target, path);
      } catch (error) {
        if (codeOf(error) === "EEXIST") return false;
        throw error;
      }
      await dropHeld(held, path);
      return true;
    }
    if (st.isDirectory()) {
      try {
        await rename(held, path);
      } catch (error) {
        const code = codeOf(error);
        if (code === "EEXIST" || code === "ENOTEMPTY" || code === "ENOTDIR") return false;
        throw error;
      }
      return true;
    }
    throw new Error(
      `${path} is not a regular file, a symlink or a folder (a FIFO or a socket, say), ` +
        "so it cannot be put back",
    );
  }

  /**
   * Puts a held regular file back where a hard link to it is refused (EPERM
   * under fs.protected_hardlinks for a file another user owns). It is copied
   * whole into a new file in its holding folder, which the watcher owns and
   * the inbox listing never sees, and only then is that copy hard-linked
   * under the name, which fails with EEXIST when the name is taken: nothing
   * that took the name is replaced, and nothing part-written ever appears
   * under it (a full disk fails the copy in the holding folder, where it is
   * removed). The held file's size and mtime are read before the copy and
   * again before and after the link; when either moved, a writer still has
   * it open (an SMB client, say), so the copy is cut short: it is not linked,
   * or taken back out from under the name by takeBackCopy, and StillWriting
   * is thrown with the held file still held, the same inode the writer goes
   * on writing. The held file is deleted only once the copy holds the name.
   * Before any copy, the opened file's fstat (device and inode) must match
   * the lstat putBack decided on (looked); when a file was renamed over the
   * held name in between, that is thrown and nothing is put back.
   * The copy is a new inode, which the next pass looks at from the start as
   * it would the file itself. Returns false when the name is taken; throws,
   * with the held file still held, on any other failure, a filesystem with
   * no hard links at all among them.
   *
   * Known limit, accepted by the maintainer on 2026-11-11 (issue #93): the last size
   * and mtime check comes just after the link, and dropHeld then unlinks the
   * held file. A writer under another uid (the SMB case, where link() gets
   * EPERM) that keeps the held file open, pauses for longer than the copy
   * takes and then writes again after that check loses what it writes then:
   * it goes to an inode with no name, and the copy under the name, cut
   * short, is imported once it settles.
   */
  async function copyBack(
    name: string,
    held: string,
    path: string,
    pass: InboxPass,
    looked: BigIntStats,
  ): Promise<boolean> {
    const temp = join(dirname(held), `${HOLD_COPY_PREFIX}${uuidv7()}`);
    const source = await open(held, OPEN_SETTLED);
    try {
      const before = await source.stat({ bigint: true });
      if (before.dev !== looked.dev || before.ino !== looked.ino) {
        throw new Error(
          `${path}'s held file changed between the check and the copy, so it was not put back`,
        );
      }
      const unchanged = async () => {
        const now = await source.stat({ bigint: true });
        return now.size === before.size && now.mtimeNs === before.mtimeNs;
      };
      const out = await open(temp, OPEN_EXCLUSIVE, Number(before.mode) & 0o777);
      let ours: BigIntStats;
      try {
        const buffer = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
        let at = 0;
        for (;;) {
          const { bytesRead } = await source.read(buffer, 0, buffer.length, at);
          if (bytesRead === 0) break;
          let written = 0;
          while (written < bytesRead) {
            written += (await out.write(buffer, written, bytesRead - written, at + written))
              .bytesWritten;
          }
          at += bytesRead;
        }
        // The copy as it is linked: takeBackCopy knows it by this.
        ours = await out.stat({ bigint: true });
        await out.close();
      } catch (error) {
        await out.close().catch(() => undefined);
        await unlink(temp).catch(() => undefined);
        throw error;
      }
      if (!(await unchanged())) {
        await unlink(temp).catch(() => undefined);
        throw new StillWriting(name);
      }
      try {
        await link(temp, path);
      } catch (error) {
        await unlink(temp).catch(() => undefined);
        if (codeOf(error) === "EEXIST") return false;
        throw error;
      }
      // The copy's second name; the name in the inbox now holds it.
      await unlink(temp).catch(() => undefined);
      if (!(await unchanged())) {
        await takeBackCopy(name, path, dirname(held), ours, pass);
        throw new StillWriting(name);
      }
    } finally {
      await source.close().catch(() => undefined);
    }
    await dropHeld(held, path);
    return true;
  }

  /**
   * Takes a cut-short copy (copyBack linked it under the name while the held
   * file was still being written) out from under the name without
   * deleting by name, since a writer may have renamed a file over it: what
   * holds the name is renamed aside into holdDir, the holding folder the
   * held file is already in (asideName, under HOLD_ASIDE_PREFIX), so no new
   * folder is needed and a full disk cannot stop it. It is deleted there
   * only when it is the copy (ours: the same device and inode), and
   * otherwise, being a file nobody imported, moved to failed with
   * SWAPPED_REASON. A process stopped in between leaves it for the restart
   * sweep, which keeps it. When the name cannot be moved at all, the copy
   * stays and is not imported while it stays as it is, so a cut-short file
   * is never imported in this process.
   */
  async function takeBackCopy(
    name: string,
    path: string,
    holdDir: string,
    ours: BigIntStats | undefined,
    pass: InboxPass,
  ): Promise<void> {
    const aside = join(holdDir, asideName(name));
    try {
      await rename(path, aside);
    } catch (error) {
      if (codeOf(error) === "ENOENT" && !(await exists(path))) return;
      const sig = await currentSignature(path);
      if (sig !== undefined && ours !== undefined && sig === signature(ours)) {
        handled.set(name, sig);
      }
      log(
        `inbox: a part-written copy of ${name} may be left under its name (${errorText(error)}); ` +
          "it is not imported while it stays as it is, and should be removed by hand",
      );
      return;
    }
    try {
      const st = await lstat(aside, { bigint: true });
      if (ours !== undefined && st.isFile() && st.dev === ours.dev && st.ino === ours.ino) {
        await unlink(aside);
        return;
      }
      log(
        `inbox: a file was put under the name ${name} while a copy was being put back there; ` +
          "it was not imported, so it is kept",
      );
      await failHeld(name, aside, SWAPPED_REASON, pass);
    } catch (error) {
      log(`inbox: could not clear ${aside}: ${errorText(error)}`);
    }
  }

  return { putBack, takeBackCopy };
}

export type PutBack = ReturnType<typeof createPutBack>;
