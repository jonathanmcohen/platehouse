// The inbox's holding folders: settling an imported file in one, and sweeping the ones
// a stopped process left.
// See README.md in this folder for the rules and their reasons.
import type { BigIntStats } from "node:fs";
import { type FileHandle, lstat, mkdir, readdir, rename, rmdir, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { uuidv7 } from "../db/ids.js";
import { INBOX_PASS_LIMIT, type InboxPass, type WatcherContext } from "./context.js";
import { codeOf, errorText } from "./errors.js";
import { type Failed, MovedAnotherFile } from "./failed.js";
import { asideOrigin, currentSignature, exists, shownName, signature } from "./names.js";
import type { PutBack } from "./put-back.js";
import { StillWriting } from "./put-back.js";
import {
  CHANGED_REASON,
  FAILED_DIR,
  HOLD_ASIDE_PREFIX,
  HOLD_COPY_PREFIX,
  HOLD_PREFIX,
  holdReason,
  isKeptHold,
  keptHoldSuffix,
  PUT_BACK_FAILED_REASON,
  STILL_WRITING_REASON,
  SWAPPED_REASON,
  UNCHECKED_REASON,
  UNREMOVED_REASON,
} from "./reasons.js";

export function createHolds(ctx: WatcherContext, failed: Failed, putBacks: PutBack) {
  const { dir, log, handled } = ctx;
  const { moveToFailed, failHeld } = failed;
  const { putBack } = putBacks;
  // The holding folders a process before this one left in the inbox (a
  // crash while an imported file was being deleted) that are still to be
  // swept: every one listed at this watcher's first pass, undefined before
  // it. Each is swept once, at the first pass or, past INBOX_PASS_LIMIT, at
  // a later one. Folders marked as kept (KEPT_HOLD_SUFFIXES) are swept again
  // at every later pass too.
  let startupHolds: Set<string> | undefined;
  // Whether the last sweep stopped at INBOX_PASS_LIMIT, so that is logged
  // when it starts and not at every pass while it lasts.
  let holdsCut = false;
  // Marked holding folders whose file has already been logged as not moved
  // to failed, so a later pass that still cannot move it says nothing more.
  const keptLogged = new Set<string>();
  // The marked holding folders (KEPT_HOLD_SUFFIXES) swept at every pass:
  // those listed at this watcher's first pass and those this process marked
  // (failImported). A folder named like one that appears later, which only
  // an inbox writer can have made, is never swept; neither is one that
  // changed while it was swept.
  const keptHolds = new Set<string>();

  /**
   * Moves an imported file, or what may be one, from its holding folder to
   * failed with reason. When that fails (the failed folder is a symlink, not
   * a folder, or unwritable) it is not put back under its name: a link or a
   * copy back moves its ctime, so a restart would take it for a new arrival,
   * give it ids no attempt used and import it a second time. It stays held,
   * out of the listing, and the sweep (sweepHolds), which tries a marked
   * folder at every pass, moves it to failed once the failed folder can be
   * used, or leaves it held, logged once, while it is still unusable. The
   * folder is renamed to say why it was kept
   * (KEPT_HOLD_SUFFIXES), so the sweep gives this reason and not
   * HELD_REASON, which says Platehouse stopped.
   */
  async function failImported(
    name: string,
    holdDir: string,
    modelId: string,
    reason: string,
    pass: InboxPass,
  ): Promise<void> {
    const held = join(holdDir, name);
    try {
      const moved = await moveToFailed(name, held, reason);
      pass.failed.push({ name, reason });
      log(`inbox: moved ${shownName(name)} to ${FAILED_DIR}/${shownName(moved)}: ${reason}`);
      return;
    } catch (error) {
      let at = held;
      let when = "when the watcher next starts";
      const suffix = keptHoldSuffix(reason);
      if (suffix !== undefined) {
        try {
          await rename(holdDir, `${holdDir}${suffix}`);
          at = join(`${holdDir}${suffix}`, name);
          when = "once that folder can be used";
          // Logged below: a later pass that still cannot move it is quiet.
          keptLogged.add(`${basename(holdDir)}${suffix}`);
          keptHolds.add(`${basename(holdDir)}${suffix}`);
        } catch (renameError) {
          log(
            `inbox: could not mark ${holdDir} with why ${name} was kept ` +
              `(${errorText(renameError)}); the restart moves it to ${FAILED_DIR} with a ` +
              "reason that says Platehouse stopped",
          );
        }
      }
      log(
        `inbox: could not move ${shownName(name)} to ${FAILED_DIR} (${errorText(error)}); it was ` +
          `imported as model ${modelId}, so it is not put back under its name to be ` +
          `imported again: it stays at ${at} and moves to ${FAILED_DIR} ${when}. ` +
          `Why it failed: ${reason}`,
      );
    }
  }

  /**
   * Deletes the inbox copy of an import that checked out (reason undefined),
   * or moves it to failed with reason when it changed or its stored copy
   * could not be confirmed, and never touches a file put under its name
   * since the check: unlink or rename by name would act on whatever the name
   * holds at that moment, and rsync renames a new file over the name. So
   * what holds the name is renamed into a new folder of its own in the inbox
   * (HOLD_PREFIX; one rename moves what the name holds at one instant, and
   * stays on the inbox's filesystem), and is deleted there, or moved from
   * there to failed, only when it is the open file, the same device and
   * inode. It is deleted only when its size and mtime are still those that
   * settled (settled, the signature the copy and the check after the import
   * were read under): a writer that wrote the same inode in place since the
   * check (O_TRUNC, as Windows Explorer or cp onto an existing name do) put
   * bytes there that were never imported, so it moves to failed with
   * CHANGED_REASON instead. When what is held cannot be checked or deleted
   * (the lstat, fstat or unlink throws), it may be the imported file, so it
   * moves to failed too: when only the unlink threw after it was shown to
   * be the imported file, with UNREMOVED_REASON (the unlink runs only when
   * the import found nothing wrong, so its stored copy was confirmed); when
   * the lstat or
   * fstat threw, with UNCHECKED_REASON whatever the import's verdict, since
   * it may be a newer file renamed over the name just before it was held. When the imported file cannot be moved to failed (the failed
   * folder is a symlink, not a folder, or unwritable), it is not put back
   * under the name: a link or a copy back moves its ctime, which a restart
   * would take as a new arrival and import it again under new ids. It stays
   * in the holding folder, logged, out of the listing, the folder renamed to
   * say why (KEPT_HOLD_SUFFIXES), and the sweep (sweepHolds), at every pass
   * for a marked folder, moves it to failed with that reason once the failed
   * folder can be used, or leaves it there, logged once, while it is still
   * unusable (failImported).
   * Anything else goes back under the name for the next pass to look at from
   * the start (putBack), or, when another file took the name in the
   * meantime, to failed with SWAPPED_REASON (PUT_BACK_FAILED_REASON when
   * putting it back failed with an error, STILL_WRITING_REASON when its
   * writer was still writing it). The holding folder is removed after,
   * unless something stays in it.
   */
  async function settleImported(
    name: string,
    path: string,
    handle: FileHandle,
    modelId: string,
    verdict: string | undefined,
    settled: string,
    pass: InboxPass,
  ): Promise<void> {
    let reason = verdict;
    const couldNotSettle = async (error: unknown) => {
      const sig = await currentSignature(path);
      if (sig !== undefined) handled.set(name, sig);
      log(
        reason === undefined
          ? `inbox: imported ${name} as model ${modelId} but could not delete the inbox copy ` +
              `(${errorText(error)}); it is not imported again until it changes`
          : `inbox: could not move ${shownName(name)} to ${FAILED_DIR} (${errorText(error)}); it stays in ` +
              `the inbox and is not tried again until it changes. Why it failed: ${reason}`,
      );
    };
    const holdDir = join(dir, `${HOLD_PREFIX}${uuidv7()}`);
    const held = join(holdDir, name);
    try {
      await mkdir(holdDir);
    } catch (error) {
      await couldNotSettle(error);
      return;
    }
    try {
      try {
        await rename(path, held);
      } catch (error) {
        if (codeOf(error) === "ENOENT" && !(await exists(path))) {
          log(`inbox: imported ${name} as model ${modelId}; its inbox copy was already gone`);
        } else {
          await couldNotSettle(error);
        }
        return;
      }
      // True only once the lstat and the fstat have both answered and shown
      // the open file, so in the catch it means only the unlink threw.
      let same = false;
      try {
        const named = await lstat(held, { bigint: true });
        const opened = await handle.stat({ bigint: true });
        same = named.isFile() && named.dev === opened.dev && named.ino === opened.ino;
        if (same && reason === undefined && signature(named) !== settled) {
          // The same inode, written in place after it was checked: its bytes
          // now are not the ones imported.
          reason = CHANGED_REASON;
          log(
            `inbox: imported ${name} as model ${modelId}, but its inbox copy was written to in ` +
              "place after it was checked, so it is kept, not deleted",
          );
        }
        if (same && reason === undefined) {
          await unlink(held);
          log(`inbox: imported ${name} as model ${modelId} and deleted the inbox copy`);
          return;
        }
      } catch (error) {
        // What is held could not be checked or deleted (an EIO, say), so it
        // may be the imported file: never put back (failImported says why).
        // When it was shown to be the imported file (only the unlink threw),
        // it moves to failed as stored but not removed: the unlink runs only
        // when the import found nothing wrong, so its stored copy was
        // confirmed and no other reason can be set here. When the check
        // itself threw, it may be a newer file renamed over the name between
        // importOpen's checks (made on the open handle) and the hold, so it
        // moves to failed with a reason that does not say it was imported,
        // whatever the import's verdict (CHANGED_REASON and
        // UNCONFIRMED_REASON both say it was); that verdict goes to the log
        // (#135).
        const why = same ? UNREMOVED_REASON : UNCHECKED_REASON;
        const verdictNote =
          !same && reason !== undefined ? `. What the import found: ${reason}` : "";
        log(
          `inbox: imported ${name} as model ${modelId}, but what holds its name could not be ` +
            `checked or deleted in ${holdDir} (${errorText(error)}), so it is kept, not put back` +
            verdictNote,
        );
        await failImported(name, holdDir, modelId, why, pass);
        return;
      }
      if (same && reason !== undefined) {
        // The file that was imported, and it changed or is unconfirmed.
        await failImported(name, holdDir, modelId, reason, pass);
        return;
      }
      // Another file was put under the name after the check: never deleted
      // or moved to failed under the imported file's reason. SWAPPED_REASON
      // only when putBack says the name was taken; an error (one that cannot
      // be put back, a FIFO or a socket, included) says nothing of the kind,
      // so its own reason (the error itself goes to the log).
      let back = false;
      let why = "another file took the name first";
      let failReason = SWAPPED_REASON;
      const done = reason === undefined ? "deleted" : `moved to ${FAILED_DIR}`;
      try {
        back = await putBack(name, held, path, pass);
      } catch (error) {
        why = errorText(error);
        failReason = error instanceof StillWriting ? STILL_WRITING_REASON : PUT_BACK_FAILED_REASON;
      }
      if (back) {
        log(
          `inbox: imported ${name} as model ${modelId}, but another file was put under its name ` +
            `before the inbox copy was ${done}; that file was not imported, so it is left under ` +
            "the name and looked at from the start as a new file",
        );
        return;
      }
      log(
        `inbox: imported ${name} as model ${modelId}, but another file was put under its name ` +
          `before the inbox copy was ${done}, and it could not be put back (${why})`,
      );
      await failHeld(name, held, failReason, pass);
    } finally {
      // Empty unless something could not be moved out; then it stays.
      await rmdir(holdDir).catch(() => undefined);
    }
  }

  /**
   * Moves what a process that stopped part way through settleImported or
   * takeBackCopy left in a holding folder, or an imported file settleImported
   * could not move to failed, to failed with HELD_REASON, and removes the
   * folder; a folder settleImported marked (KEPT_HOLD_SUFFIXES) gives the
   * reason its imported file was kept instead. It may be an imported file or one put under its name, so it is
   * kept, not deleted or imported. A copy copyBack was writing
   * (HOLD_COPY_PREFIX) is deleted instead. What takeBackCopy set aside
   * (HOLD_ASIDE_PREFIX) is kept, under the inbox name in its aside name. When
   * failed is still unusable, failHeld logs it and it stays. Every folder is
   * swept once per process, at its first pass, before its first import (past
   * INBOX_PASS_LIMIT, the rest at the passes after, alongside imports); a
   * marked folder listed at the first pass or marked by this process
   * (keptHolds) is swept again at every later pass, so a kept file moves
   * to failed at the first pass after failed can be used, not at the next
   * restart. A folder named like a marked one that appears later is never
   * swept. A marked folder is only made once settleImported is done with
   * it, so no pass is still using it. While failed stays unusable, a marked
   * folder already logged (keptLogged) is retried without a word.
   *
   * Whoever writes the inbox can make any number of folders with such a
   * name and put any number of files in one, so one sweep looks at no more
   * than INBOX_PASS_LIMIT folders and files together; the rest wait for the
   * next pass, a folder left part way included. The inbox is listed by name
   * only, so each folder is lstat'ed here: a symlink or anything but a
   * folder with such a name is left alone. Its device and inode are checked
   * again after the listing and before each file is moved or deleted, and
   * a folder found swapped is left as it is from then on, logged once. Each
   * check is a moment before the step it guards, and the step resolves the
   * folder by its path again, so a swap between a check and a move can
   * still move that one file from where the swap points. The file that
   * reached failed is therefore checked against the one listed (its device
   * and inode); another file is moved back where it came from when it can
   * be, and the folder is left. This narrows the gap but cannot close it:
   * Node has no rename relative to an open folder. The docs advise giving
   * the inbox its own mount, so a swap can point nowhere else. A file that
   * cannot move to failed gives up on its folder for this round, its other
   * files untried.
   */
  async function sweepHolds(folders: string[], pass: InboxPass): Promise<void> {
    let budget = INBOX_PASS_LIMIT;
    let cut = false;
    for (const folder of folders) {
      if (budget <= 0) {
        cut = true;
        break;
      }
      budget -= 1;
      const holdDir = join(dir, folder);
      const reason = holdReason(folder);
      const kept = isKeptHold(folder);
      const quiet = kept && keptLogged.has(folder);
      try {
        const checked = await lstat(holdDir, { bigint: true });
        if (!checked.isDirectory()) {
          startupHolds?.delete(folder);
          keptHolds.delete(folder);
          continue;
        }
        // The name is resolved again by each call below, and whoever writes
        // the inbox can swap the folder for a symlink or another folder in
        // between: before each step it must still be the folder checked.
        const same = async (): Promise<boolean> => {
          const now = await lstat(holdDir, { bigint: true });
          return now.isDirectory() && now.dev === checked.dev && now.ino === checked.ino;
        };
        let outcome: "whole" | "cut" | "stuck" | "changed" = "whole";
        // Set when a file that was not the one listed reached failed.
        let movedAnother: MovedAnotherFile | undefined;
        for (const entry of await readdir(holdDir)) {
          if (budget <= 0) {
            outcome = "cut";
            break;
          }
          budget -= 1;
          if (!(await same())) {
            outcome = "changed";
            break;
          }
          if (entry.startsWith(HOLD_COPY_PREFIX)) {
            // copyBack's copy, never an inbox file: the held file it was made
            // from is still beside it, or the copy already holds its name.
            await unlink(join(holdDir, entry));
            continue;
          }
          // What takeBackCopy set aside may be a writer's file, never only
          // the copy, so it is kept, under the inbox name it had.
          const shown = entry.startsWith(HOLD_ASIDE_PREFIX) ? asideOrigin(entry) : entry;
          // What is listed now, for moveToFailed to check what it moved.
          let listed: BigIntStats;
          try {
            listed = await lstat(join(holdDir, entry), { bigint: true });
          } catch (error) {
            if (codeOf(error) === "ENOENT") continue;
            throw error;
          }
          if (!(await same())) {
            outcome = "changed";
            break;
          }
          let moved: boolean;
          try {
            moved = await failHeld(shown, join(holdDir, entry), reason, pass, {
              kept,
              quiet,
              listed,
            });
          } catch (error) {
            if (!(error instanceof MovedAnotherFile)) throw error;
            movedAnother = error;
            outcome = "changed";
            break;
          }
          if (!moved) {
            // failed cannot be used: the folder is given up on for this
            // round, as one whose files could not all move always was, so
            // its other files are not tried, and logged, at every pass.
            outcome = "stuck";
            break;
          }
        }
        if (outcome === "whole" && !(await same())) outcome = "changed";
        if (outcome === "cut") {
          // Still to be swept: it stays among the startup holds.
          cut = true;
          break;
        }
        startupHolds?.delete(folder);
        if (outcome === "changed") {
          keptHolds.delete(folder);
          let what = "";
          if (movedAnother !== undefined) {
            what =
              movedAnother.back === undefined
                ? `; a file that was not the one listed reached ${shownName(movedAnother.moved)} ` +
                  "and could not be moved back"
                : "; a file that was not the one listed reached failed and was moved back to " +
                  shownName(movedAnother.back);
          }
          log(
            `inbox: the holding folder ${shownName(holdDir)} changed while it was swept (it is ` +
              `no longer the folder that was checked), so nothing more is moved from it${what}`,
          );
          continue;
        }
        if (outcome === "stuck") {
          if (!quiet) {
            log(
              `inbox: could not clear the holding folder ${shownName(holdDir)}: a file in it ` +
                `could not be moved to ${FAILED_DIR}, so its files stay there`,
            );
          }
          if (kept) keptLogged.add(folder);
          continue;
        }
        await rmdir(holdDir);
        keptLogged.delete(folder);
        keptHolds.delete(folder);
      } catch (error) {
        startupHolds?.delete(folder);
        if (codeOf(error) === "ENOENT") {
          keptLogged.delete(folder);
          keptHolds.delete(folder);
          continue;
        }
        if (!quiet) {
          log(
            `inbox: could not clear the holding folder ${shownName(holdDir)}: ${errorText(error)}`,
          );
        }
        if (kept) keptLogged.add(folder);
      }
    }
    if (cut && !holdsCut) {
      log(
        `inbox: there are more holding folders, and files in them, than one pass sweeps ` +
          `(${INBOX_PASS_LIMIT}); the rest are swept at the passes after`,
      );
    }
    holdsCut = cut;
  }

  /** Records this pass's holding folders and sweeps the ones a stopped process left. */
  async function sweep(holds: string[], pass: InboxPass): Promise<void> {
    if (startupHolds === undefined) {
      startupHolds = new Set(holds);
      for (const folder of holds) if (isKeptHold(folder)) keptHolds.add(folder);
    }
    const listedHolds = new Set(holds);
    for (const folder of startupHolds) if (!listedHolds.has(folder)) startupHolds.delete(folder);
    for (const folder of keptHolds) if (!listedHolds.has(folder)) keptHolds.delete(folder);
    // A kept file waits only for failed to be usable, so its marked folder
    // is tried at every pass, not only after a restart; only one listed at
    // the first pass or marked by this process (keptHolds).
    const startup = startupHolds;
    await sweepHolds(holds.filter((f) => startup.has(f) || keptHolds.has(f)).sort(), pass);
  }

  return { settleImported, sweep };
}
