// The inbox's move to failed: a file goes to the failed folder with a reason file
// beside it, and a file in a holding folder is checked to be the one that was listed.
// See README.md in this folder for the rules and their reasons.
import type { BigIntStats, PathLike } from "node:fs";
import { lstat, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { InboxPass, WatcherContext } from "./context.js";
import { codeOf, errorText } from "./errors.js";
import { currentSignature, exists, failedName, shownName } from "./names.js";
import { FAILED_DIR, REASON_SUFFIX, reasonFileText } from "./reasons.js";

/**
 * Thrown by moveToFailed when the file that reached failed is not the one
 * listed in its holding folder (another device or inode): the folder was
 * swapped between the last check and the move. backTo says where it was
 * moved back to, undefined when it could not be.
 */
export class MovedAnotherFile extends Error {
  readonly moved: string;
  readonly back: string | undefined;

  constructor(moved: string, back: string | undefined) {
    super(`the file moved to ${moved} is not the one that was listed`);
    this.name = "MovedAnotherFile";
    this.moved = moved;
    this.back = back;
  }
}

export function createFailed(ctx: WatcherContext) {
  const { failedDir, log, seen, handled } = ctx;

  /**
   * Makes the failed folder when it is missing, and refuses one that is not
   * a real folder: a symlink (copied in by rsync -a, or made on purpose)
   * would send inbox files, under names their writer chose, into whatever it
   * points at.
   *
   * Known limit, accepted by the maintainer on 2026-11-10 (issue #85): inbox/failed is
   * checked for a symlink once, here, and moveToFailed's writeFile of the
   * reason file and its rename then resolve the folder by its path again. A
   * writer who swaps the folder for a symlink between this check and those
   * calls can still move files through the link. Closing it needs a rename
   * relative to an open folder, which Node lacks, or a failed folder the
   * inbox writer cannot rename; only the operator's own machines are meant to write to the inbox.
   */
  async function failedFolder(): Promise<void> {
    let st: BigIntStats;
    try {
      st = await lstat(failedDir, { bigint: true });
    } catch (error) {
      if (codeOf(error) !== "ENOENT") throw error;
      try {
        await mkdir(failedDir);
      } catch (mkdirError) {
        if (codeOf(mkdirError) !== "EEXIST") throw mkdirError;
      }
      st = await lstat(failedDir, { bigint: true });
    }
    if (!st.isDirectory()) {
      const what = st.isSymbolicLink() ? "a symlink, not a folder" : "not a folder";
      throw new Error(
        `${failedDir} is ${what}, so nothing is moved into it; replace it with a real folder`,
      );
    }
  }

  /**
   * Moves the file to failed with its reason file; returns the name it took.
   * With listed (a file in a holding folder, lstat'ed before the move), the
   * file that reached failed is checked to be that one, the same device and
   * inode: when it is not, it is moved back to path where it can be, its
   * reason file is removed, and MovedAnotherFile is thrown.
   */
  async function moveToFailed(
    name: string,
    path: PathLike,
    reason: string,
    code?: string,
    listed?: { dev: bigint; ino: bigint },
  ): Promise<string> {
    await failedFolder();
    for (let n = 1; n <= 1000; n += 1) {
      const candidate = failedName(name, n);
      const target = join(failedDir, candidate);
      const reasonPath = `${target}${REASON_SUFFIX}`;
      if (await exists(target)) continue;
      // Creating the reason file exclusively claims the name.
      try {
        await writeFile(reasonPath, reasonFileText(reason, code), { flag: "wx" });
      } catch (error) {
        if (codeOf(error) === "EEXIST") continue;
        throw error;
      }
      try {
        await rename(path, target);
      } catch (error) {
        await unlink(reasonPath).catch(() => undefined);
        throw error;
      }
      if (listed !== undefined) {
        const now = await lstat(target, { bigint: true }).catch(() => undefined);
        if (now !== undefined && (now.dev !== listed.dev || now.ino !== listed.ino)) {
          let back: string | undefined = String(path);
          try {
            await rename(target, path);
          } catch {
            back = undefined;
          }
          if (back !== undefined) await unlink(reasonPath).catch(() => undefined);
          throw new MovedAnotherFile(target, back);
        }
      }
      return candidate;
    }
    throw new Error("no free name in the failed folder after 1000 tries");
  }

  /** Moves the file to failed; key is what seen and handled know it by. */
  async function fail(
    key: string,
    name: string,
    path: PathLike,
    reason: string,
    pass: InboxPass,
    /** The reason's code, when it is not one reasonCode knows from the words (an ingest refusal's). */
    code?: string,
  ): Promise<void> {
    seen.delete(key);
    try {
      const moved = await moveToFailed(name, path, reason, code);
      pass.failed.push({ name, reason });
      log(`inbox: moved ${shownName(name)} to ${FAILED_DIR}/${shownName(moved)}: ${reason}`);
    } catch (error) {
      const sig = await currentSignature(path);
      if (sig !== undefined) handled.set(key, sig);
      log(
        `inbox: could not move ${shownName(name)} to ${FAILED_DIR} (${errorText(error)}); it stays in the ` +
          `inbox and is not tried again until it changes. Why it failed: ${reason}`,
      );
    }
  }

  /**
   * Moves a file that cannot go back under its name from a holding folder to
   * failed with reason, so it is not lost; when it cannot be moved, it stays
   * in the holding folder, logged. A marked folder (opts.kept, see
   * KEPT_HOLD_SUFFIXES) is tried again at the next pass; any other is tried
   * when the watcher next starts.
   */
  async function failHeld(
    name: string,
    held: string,
    reason: string,
    pass: InboxPass,
    opts: { kept?: boolean; quiet?: boolean; listed?: { dev: bigint; ino: bigint } } = {},
  ): Promise<boolean> {
    try {
      const moved = await moveToFailed(name, held, reason, undefined, opts.listed);
      pass.failed.push({ name, reason });
      log(`inbox: moved ${shownName(name)} to ${FAILED_DIR}/${shownName(moved)}: ${reason}`);
      return true;
    } catch (error) {
      // The folder changed under the move: sweepHolds stops and says so.
      if (error instanceof MovedAnotherFile) throw error;
      if (!opts.quiet) {
        const when = opts.kept ? "once that folder can be used" : "when the watcher next starts";
        log(
          `inbox: could not move ${shownName(name)} to ${FAILED_DIR} (${errorText(error)}); it stays at ` +
            `${shownName(held)} and moves to ${FAILED_DIR} ${when}. Why: ${reason}`,
        );
      }
      return false;
    }
  }

  return { moveToFailed, fail, failHeld };
}

export type Failed = ReturnType<typeof createFailed>;
