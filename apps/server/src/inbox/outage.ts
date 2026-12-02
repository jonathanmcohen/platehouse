// The inbox's outage: when storage, the database or the temp folder stops answering
// the watcher holds the imports, backs off between checks and says so once. Also
// the fault the checks cannot see, and a copy the temp folder would not take.
// See README.md in this folder for the rules and their reasons.
import type { WatcherContext } from "./context.js";
import type { CopyWriteError } from "./copy.js";
import { errorText, sameFault } from "./errors.js";
import { type InboxProbes, withTimeout } from "./probes.js";
import { STRIKES } from "./reasons.js";

/** The wait before the first retry after an outage starts; it doubles on each failed check. */
export const BACKOFF_FIRST_MS = 5_000;

/** The longest wait between checks during an outage. */
export const BACKOFF_MAX_MS = 300_000;

/** The part of a pass's state the outage code reads and writes. */
export interface OutagePass {
  struck: ReadonlyArray<{ name: string; error: unknown }>;
  tried: boolean;
  unseen: boolean;
  heldBy?: unknown;
  counting: boolean;
}

export function createOutage(ctx: WatcherContext, probes: InboxProbes, probeTimeoutMs: number) {
  const { log, now } = ctx;
  // The outage in progress: how many checks (or, for a fault the checks
  // cannot see, held tries) have failed in a row, when (on the injected
  // clock) the next is due, whether the checks can see it, and whether it is
  // a copy that could not be written while the checks passed (copy), which
  // only a try of the copy can show is over.
  let outage: { checks: number; retryAt: number; unseen: boolean; copy?: boolean } | undefined;
  // Copies in a row that could not be written in the temp folder, 0 when
  // the last one could: the wait before the next try doubles with each.
  let copyFaults = 0;
  // Held tries in a row under a fault the checks cannot see, 0 when none: it
  // outlives the outage record, which ends at each try.
  let unseenTries = 0;
  // Whether the tries under such a fault have started to count against the
  // files (the hold reached BACKOFF_MAX_MS), so that is logged once.
  let unseenCounting = false;

  /** Forgets a fault the checks could not see. */
  function endUnseen(): void {
    unseenTries = 0;
    unseenCounting = false;
  }

  /** Runs the three checks; returns what failed, or undefined when all pass. */
  async function checkEnvironment(): Promise<string | undefined> {
    const [database, store, tmp] = await Promise.allSettled([
      withTimeout(probes.database, "database", probeTimeoutMs),
      withTimeout(probes.store, "storage", probeTimeoutMs),
      withTimeout(probes.tmpDir, "temp folder", probeTimeoutMs),
    ]);
    const failed: string[] = [];
    if (database.status === "rejected") failed.push(`database: ${errorText(database.reason)}`);
    if (store.status === "rejected") failed.push(`storage: ${errorText(store.reason)}`);
    if (tmp.status === "rejected") failed.push(`temp folder: ${errorText(tmp.reason)}`);
    return failed.length === 0 ? undefined : failed.join("; ");
  }

  /** Starts an outage the checks see, logging it once with what failed. */
  function startOutage(name: string, why: string, error: unknown): "outage" {
    outage = { checks: 1, retryAt: now() + BACKOFF_FIRST_MS, unseen: false };
    log(
      `inbox: storage, the database or the temp folder is not answering (${why}); ${name} and ` +
        `the files after it stay in the inbox, and no file is tried until a check passes, the ` +
        `next in ${BACKOFF_FIRST_MS / 1000} s, then backing off to every ` +
        `${BACKOFF_MAX_MS / 60_000} minutes. The import failed with: ${errorText(error)}`,
    );
    return "outage";
  }

  /**
   * A copy that could not be written in the temp folder. It is never the
   * file's fault, so nothing counts against the file. When a check fails too,
   * it is an outage like any other. When the checks pass (a temp folder with
   * room for the check but not the copy, say), it is still an outage: the
   * file and those after it wait, the next try comes BACKOFF_FIRST_MS later,
   * doubling with each copy that fails in a row up to BACKOFF_MAX_MS, and
   * the first copy that is written ends it. Should a check fail later, the
   * outage the checks watch takes over, as if it had started that way.
   */
  async function copyFault(name: string, error: CopyWriteError): Promise<"outage"> {
    const why = await checkEnvironment();
    if (why !== undefined) {
      // The checks see it, so the outage they watch owns it from here.
      copyFaults = 0;
      return startOutage(name, why, error);
    }
    copyFaults += 1;
    const wait = backoffMs(copyFaults);
    outage = { checks: copyFaults, retryAt: now() + wait, unseen: false, copy: true };
    log(
      `inbox: ${name} could not be copied into the temp folder for ingest (${errorText(error)}), ` +
        "though the checks pass; that is not the file's fault, so nothing counts against it, and " +
        `it and the files after it stay in the inbox. The next try is in ${wait / 1000} s, ` +
        `backing off to every ${BACKOFF_MAX_MS / 60_000} minutes while copies still fail`,
    );
    return "outage";
  }

  function backoffMs(checks: number): number {
    return Math.min(BACKOFF_FIRST_MS * 2 ** (checks - 1), BACKOFF_MAX_MS);
  }

  /**
   * Whether an outage still holds the imports back. When the next check is
   * due it runs: a failure doubles the wait, a pass ends the outage.
   */
  async function outageHolds(): Promise<boolean> {
    if (outage === undefined) return false;
    if (now() < outage.retryAt) return true;
    const why = await checkEnvironment();
    if (why !== undefined) {
      if (outage.unseen || outage.copy) {
        // The fault the checks could not see is one they see now.
        if (outage.unseen) endUnseen();
        if (outage.copy) copyFaults = 0;
        outage.unseen = false;
        outage.copy = false;
        log(
          `inbox: storage, the database or the temp folder is not answering (${why}); no file ` +
            "is tried until a check passes",
        );
      }
      outage.checks += 1;
      outage.retryAt = now() + backoffMs(outage.checks);
      return true;
    }
    if (outage.unseen) {
      // The checks passed before and pass now; only a try of the files tells.
      unseenTries = outage.checks;
      outage = undefined;
      return false;
    }
    if (outage.copy) {
      // Only a try of the copy tells whether the temp folder takes it now.
      outage = undefined;
      return false;
    }
    const checks = `${outage.checks} failed check${outage.checks === 1 ? "" : "s"}`;
    log(
      `inbox: storage, the database and the temp folder answer again after ${checks}; ` +
        "importing again",
    );
    outage = undefined;
    endUnseen();
    return false;
  }

  /** Clears the copy-fault count once a copy is written. */
  function copyWritten(): void {
    if (copyFaults > 0) {
      log(
        `inbox: the temp folder takes the copy again after ${copyFaults} that could not be ` +
          "written; importing again",
      );
      copyFaults = 0;
    }
  }

  /** Holds the pass when the error is the outage's fault again; returns undefined to go on to a strike. */
  function holdSameFault(name: string, error: unknown, state: OutagePass): "outage" | undefined {
    const first = state.struck.find((s) => sameFault(s.error, error));
    if (first !== undefined && unseenTries > 0 && backoffMs(unseenTries) >= BACKOFF_MAX_MS) {
      // Still failing the same way after the hold reached its longest
      // wait: two files bad on their own look just like this, so the tries
      // count from now and the pass goes on.
      state.counting = true;
      if (!unseenCounting) {
        unseenCounting = true;
        log(
          `inbox: ${first.name} and ${name} still fail the same way after ${unseenTries} held ` +
            `tries, the last ${BACKOFF_MAX_MS / 60_000} minutes apart, so the tries from now ` +
            `count against the files that fail: each moves to failed after ${STRIKES} in a ` +
            `row, the files after them are tried, and the tries stay ` +
            `${BACKOFF_MAX_MS / 60_000} minutes apart while two still fail the same way. The ` +
            `errors: ${errorText(first.error)}; ${errorText(error)}`,
        );
      }
    } else if (first !== undefined) {
      // A second file failing the same way in one pass, with the checks
      // passing: the fault is one the checks cannot see, such as a write
      // fault.
      const checks = unseenTries + 1;
      const wait = backoffMs(checks);
      outage = { checks, retryAt: now() + wait, unseen: true };
      state.unseen = true;
      state.heldBy = error;
      if (unseenTries === 0) {
        log(
          `inbox: ${first.name} and ${name} both failed in this pass while storage and the ` +
            "database answered their checks, so the fault is taken to be one the checks cannot " +
            "see (a full database disk, say), not the files': neither counts against its file, " +
            `and they and the files after them stay in the inbox. The next try is in ` +
            `${wait / 1000} s, backing off to every ${BACKOFF_MAX_MS / 60_000} minutes. The ` +
            `errors: ${errorText(first.error)}; ${errorText(error)}`,
        );
      }
      return "outage";
    }
    return undefined;
  }

  /** Ends or extends the outage from what the pass saw. */
  function afterPass(state: OutagePass): void {
    if (state.counting && outage === undefined) {
      // Two files still fail the same way: the hold goes on at its longest
      // wait, its tries counting.
      const checks = unseenTries + 1;
      outage = { checks, retryAt: now() + backoffMs(checks), unseen: true };
    }
    if (unseenTries > 0 && outage === undefined) {
      // After every pass that leaves no hold armed, whether or not it tried a
      // file (the held files may have been taken out, or have reached
      // failed), so a later fault starts a hold of its own, logged.
      const tries = `${unseenTries} held tr${unseenTries === 1 ? "y" : "ies"}`;
      const why = state.tried
        ? "no second file failed the same way in this pass"
        : "no held file was left to try";
      log(
        `inbox: ${why} after ${tries}, so the hold on a fault the checks could not see is ` +
          "over; importing again",
      );
      endUnseen();
    }
  }

  /** loop's wait: the poll interval, or longer while an outage's next check is not yet due. */
  function nextWait(pollMs: number): number {
    return outage === undefined ? pollMs : Math.max(pollMs, outage.retryAt - now());
  }

  return {
    checkEnvironment,
    startOutage,
    copyFault,
    outageHolds,
    copyWritten,
    holdSameFault,
    afterPass,
    nextWait,
  };
}
