// The inbox watcher: createInboxWatcher and the exports the server and the
// tests use.
// See README.md in this folder for the rules and their reasons.
import type { BigIntStats } from "node:fs";
import { type FileHandle, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join, sep } from "node:path";
import { type Ingest, IngestError, type IngestResult } from "../ingest/ingest.js";
import { hasControlCharacter } from "../ingest/names.js";
import type { ImportedFile, ImportedQuery } from "../repos/files.js";
import {
  INBOX_PASS_LIMIT,
  type InboxPass,
  type Seen,
  type StoredFile,
  type WatcherContext,
} from "./context.js";
import { COPY_DIR, CopyWriteError, createCopy, hashHandle } from "./copy.js";
import { codeOf, errorText, faultOf, sameFault, sentence } from "./errors.js";
import { createFailed } from "./failed.js";
import { createHolds } from "./holds.js";
import { createIds } from "./ids.js";
import {
  currentSignature,
  exists,
  type InboxName,
  inboxName,
  isIgnoredName,
  shownName,
  signature,
} from "./names.js";
import { createOutage } from "./outage.js";
import { type InboxProbes, PROBE_TIMEOUT_MS } from "./probes.js";
import { createPutBack } from "./put-back.js";
import {
  CHANGED_REASON,
  CONTROL_CHARS_REASON,
  FAILED_DIR,
  FILE_FAULTS,
  HOLD_PREFIX,
  MAX_INBOX_BYTES,
  NON_UTF8_REASON,
  repeatedErrorReason,
  STRIKES,
  TOO_LARGE_REASON,
  UNCONFIRMED_REASON,
} from "./reasons.js";

export { INBOX_PASS_LIMIT, type InboxPass, type StoredFile } from "./context.js";
export { COPY_DIR, OPEN_SETTLED } from "./copy.js";
export { inboxFileId, MAX_INBOX_IDS } from "./ids.js";
export {
  asideName,
  failedName,
  type InboxName,
  inboxName,
  isIgnoredName,
} from "./names.js";
export { BACKOFF_FIRST_MS, BACKOFF_MAX_MS } from "./outage.js";
export { type InboxProbes, inboxProbes, PROBE_TIMEOUT_MS } from "./probes.js";
export {
  CHANGED_REASON,
  CONTROL_CHARS_REASON,
  FAILED_DIR,
  HELD_REASON,
  HOLD_ASIDE_PREFIX,
  HOLD_COPY_PREFIX,
  HOLD_PREFIX,
  MAX_INBOX_BYTES,
  NON_UTF8_REASON,
  PUT_BACK_FAILED_REASON,
  parseReasonFile,
  REASON_SUFFIX,
  reasonCode,
  reasonFileText,
  repeatedErrorReason,
  STILL_WRITING_REASON,
  STRIKES,
  SWAPPED_REASON,
  TOO_LARGE_REASON,
  tooLargeReason,
  UNCHECKED_REASON,
  UNCONFIRMED_REASON,
  UNREMOVED_REASON,
} from "./reasons.js";

/** How often the inbox is polled. */
export const POLL_MS = 5_000;

export type { ImportedFile, ImportedQuery };

export interface InboxWatcherDeps {
  /** The inbox folder (INBOX_DIR); created when missing. */
  dir: string;
  /** INBOX_SETTLE_SECONDS. */
  settleSeconds: number;
  /**
   * TMP_DIR. Ingest reads a copy the watcher makes in TMP_DIR/inbox-copies
   * from the file it opened, never the inbox path, so nothing swapped in
   * under the name after the check is read.
   */
  tmpDir: string;
  ingest: Pick<Ingest, "ingestFile">;
  /** The recorded size and SHA-256 of a stored file (repos files.get). */
  storedFile: (fileId: string) => Promise<StoredFile | undefined>;
  /**
   * The file rows with these ids, in one query, and whether each one's model
   * is live, being neither in the trash nor purged (repos
   * files.findImported). The ids asked about are inboxFileId's for every
   * attempt; ids with no row are left out.
   */
  findImported: (file: ImportedQuery) => Promise<ImportedFile[]>;
  /**
   * Runs after a file is stored, before its inbox copy is checked, as
   * QueueDeps.onIngested does for the ingest queue: the estimates module queues the file's
   * estimates here, (r) => estimates.enqueueFile(r.fileId). Required, so a
   * server that leaves it out fails to compile instead of leaving inbox
   * plates to wait for the Orca poll. A failure is logged, never thrown,
   * since the file is already stored.
   */
  onIngested: (result: IngestResult) => Promise<unknown>;
  /** The environment checks run after an error that is not the file's own (inboxProbes). */
  probes: InboxProbes;
  /** How long each check may take; PROBE_TIMEOUT_MS when left out. */
  probeTimeoutMs?: number;
  /** Milliseconds between polls; POLL_MS when left out. */
  pollMs?: number;
  /** The clock the settle window is measured on, in ms; Date.now when left out. */
  now?: () => number;
  /** Where the watcher's lines go; console.info when left out. */
  log?: (line: string) => void;
}

/** A strike taken in the pass under way, settled when the pass ends. */
interface PassStrike {
  name: string;
  path: string;
  /** The signature the strike was counted against: the file that failed. */
  signature: string;
  error: unknown;
  /** The file's count before this strike, put back if the strike is taken back. */
  prior: { signature: string; count: number } | undefined;
  count: number;
}

/** What the pass under way has learnt, beside what it returns. */
interface PassState {
  pass: InboxPass;
  /** The files that failed in this pass with the checks passing, in order. */
  struck: PassStrike[];
  /** Whether a file was tried. */
  tried: boolean;
  /** Whether a second failure with the same fault held the pass: a fault the checks cannot see. */
  unseen: boolean;
  /** The error that held the pass, when one did. */
  heldBy?: unknown;
  /**
   * Whether two files failed the same way after the hold had backed off to
   * BACKOFF_MAX_MS, so their tries counted and the hold goes on.
   */
  counting: boolean;
}

/** What importOne holds for an import, released whatever happens. */
interface Held {
  /** The settled file, opened once. */
  handle?: FileHandle;
  /** The copy in TMP_DIR/inbox-copies that ingest reads, until it is deleted. */
  copy?: string | undefined;
}

// Nothing here starts on import: the server calls start() once at boot and
// stop() on shutdown (main.ts). It must pass every one
// of these, and the type requires each:
//   dir:           INBOX_DIR, the inbox folder
//   settleSeconds: INBOX_SETTLE_SECONDS
//   tmpDir:        TMP_DIR, where the copies ingest reads go
//   ingest:        the ingest service (createIngest), for its ingestFile
//   storedFile:    (id) => files.get(id), from the files repository
//   findImported:  (q) => files.findImported(q), from the files repository
//   onIngested:    (r) => estimates.enqueueFile(r.fileId), the estimates
//                  service (createEstimates), so an inbox file's plates are
//                  queued at once; enqueueFile takes the file id, not the
//                  IngestResult, so it cannot be passed bare
//   probes:        inboxProbes({ db, store, tmpDir }), with db the Kysely
//                  database, store the real blob store (it needs checkWrite
//                  as well as listPage) and tmpDir the same TMP_DIR as above
// The rest (probeTimeoutMs, pollMs, now, log) have defaults.
// pollOnce() runs one pass and is what the tests drive, with an injected
// clock instead of real waits; during an outage a pass before the next check
// is due tries no file.
export function createInboxWatcher(deps: InboxWatcherDeps) {
  const { dir, ingest, storedFile, findImported, probes } = deps;
  const pollMs = deps.pollMs ?? POLL_MS;
  const probeTimeoutMs = deps.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((line: string) => console.info(line));
  if (!Number.isSafeInteger(deps.settleSeconds) || deps.settleSeconds < 1) {
    throw new RangeError("settleSeconds must be a whole number of 1 or more");
  }
  if (!Number.isSafeInteger(pollMs) || pollMs < 1) {
    throw new RangeError("pollMs must be a whole number of 1 or more");
  }
  if (!Number.isSafeInteger(probeTimeoutMs) || probeTimeoutMs < 1) {
    throw new RangeError("probeTimeoutMs must be a whole number of 1 or more");
  }
  const settleMs = deps.settleSeconds * 1000;
  const failedDir = join(dir, FAILED_DIR);
  const copyDir = join(deps.tmpDir, COPY_DIR);

  // Files being watched for the settle window, by name.
  const seen = new Map<string, Seen>();
  // Files not to try again while their signature holds: they could not be
  // moved to failed, or their inbox copy could not be deleted after import.
  const handled = new Map<string, string>();
  const ctx: WatcherContext = { dir, failedDir, copyDir, log, now, seen, handled };
  const { openSettled, copyOut } = createCopy(ctx);
  const { earlierImport } = createIds(ctx, findImported);
  const failed = createFailed(ctx);
  const { fail } = failed;
  const putBack = createPutBack(ctx, failed);
  const { settleImported, sweep } = createHolds(ctx, failed, putBack);
  const {
    checkEnvironment,
    startOutage,
    copyFault,
    outageHolds,
    copyWritten,
    holdSameFault,
    afterPass,
    nextWait,
  } = createOutage(ctx, probes, probeTimeoutMs);
  // Failures of a file while the checks passed, by key,
  // for the signature they were counted against.
  const strikes = new Map<string, { signature: string; count: number }>();
  // Whether the last pass cut its names at INBOX_PASS_LIMIT, so the cut is
  // logged when it starts and not at every pass while it lasts.
  let passCut = false;
  // The last name (key) a cut pass looked at: the next pass starts after it,
  // coming round to the start again, so every file gets its turn even while
  // the first INBOX_PASS_LIMIT stay. undefined while no pass is cut.
  let passCursor: string | undefined;

  /**
   * Forgets a file that turned out not to be the one that settled, so the
   * next poll looks at whatever has the name now from the start: a symlink
   * is ignored there, as any symlink is, and a changed file settles again.
   */
  function notSettled(name: string, why: string): "done" {
    seen.delete(name);
    log(`inbox: ${name} ${why}; it is not imported, and is looked at again from the start`);
    return "done";
  }

  /**
   * Counts a failure against the file, the checks having passed. The strike
   * holds until the pass ends (settleStrikes), since a second file failing
   * the same way in the same pass takes it back.
   */
  function strike(name: string, path: string, entry: Seen, error: unknown, state: PassState): void {
    const prior = strikes.get(name);
    const count = prior?.signature === entry.signature ? prior.count + 1 : 1;
    log(
      `inbox: ${name} could not be imported (try ${count} of ${STRIKES}; storage, the database ` +
        `and the temp folder answer, so it counts against the file): ${errorText(error)}`,
    );
    strikes.set(name, { signature: entry.signature, count });
    state.struck.push({ name, path, signature: entry.signature, error, prior, count });
  }

  /**
   * At the end of a pass, for each strike it took: takes it back when a fault
   * the checks cannot see held the pass and the strike's error is that
   * fault; otherwise moves a file on its STRIKES-th strike in a row for the
   * same signature to failed, with the error as its reason. The rest of the
   * pass can take minutes, so the name must still hold the file that was
   * struck (its signature, so the same regular file, unchanged): a corrected
   * copy or a symlink put there since is not moved, and the next pass looks
   * at it from the start.
   */
  async function settleStrikes(state: PassState): Promise<void> {
    for (const struck of state.struck) {
      if (state.unseen && sameFault(struck.error, state.heldBy)) {
        if (struck.prior === undefined) strikes.delete(struck.name);
        else strikes.set(struck.name, struck.prior);
        continue;
      }
      if (struck.count < STRIKES) continue;
      strikes.delete(struck.name);
      if ((await currentSignature(struck.path)) !== struck.signature) {
        notSettled(
          struck.name,
          `failed ${STRIKES} times, but its name no longer holds that same file (a new copy, a ` +
            `symlink or nothing is there now, or it changed), so it is not moved to ${FAILED_DIR}`,
        );
        continue;
      }
      await fail(
        struck.name,
        struck.name,
        struck.path,
        repeatedErrorReason(struck.error),
        state.pass,
      );
    }
  }

  /**
   * Imports one settled file; arrived is when it reached the inbox (its
   * ctime when first seen). Returns "outage" when the pass must stop.
   */
  async function importOne(
    name: string,
    path: string,
    entry: Seen,
    arrived: Date,
    state: PassState,
  ): Promise<"outage" | "done"> {
    state.tried = true;
    const held: Held = {};
    try {
      return await importOpen(name, path, entry, arrived, state, held);
    } finally {
      if (held.copy !== undefined) await rm(held.copy, { force: true }).catch(() => undefined);
      await held.handle?.close().catch(() => undefined);
    }
  }

  /**
   * importOne's work. The file is opened once (openSettled) and everything
   * after reads that open file: its hash, the copy ingest reads, and the
   * check after the import. The inbox path itself is used again only to see
   * what is under the name now, and to delete or move the file.
   */
  async function importOpen(
    name: string,
    path: string,
    entry: Seen,
    arrived: Date,
    state: PassState,
    held: Held,
  ): Promise<"outage" | "done"> {
    const { pass } = state;
    let result: { modelId: string; fileId: string };
    let handle: FileHandle | undefined;
    try {
      const settled = await openSettled(path, entry);
      if (settled === undefined) {
        return notSettled(
          name,
          "was replaced (by a symlink, say) or changed after it settled and before it was read",
        );
      }
      handle = settled.handle;
      held.handle = handle;
      // One read makes the copy and its hash; the copy is what ingest reads.
      const copy = await copyOut(handle, settled.size);
      held.copy = copy.path;
      copyWritten();
      // Only the file that settled goes on: not one that grew, shrank or was
      // written to after the check (a stalled copy that resumed, a writer
      // still appending). It settles again from the start, with no strike.
      const current = await handle.stat({ bigint: true });
      if (copy.hash.size !== settled.size || signature(current) !== entry.signature) {
        return notSettled(name, "grew, shrank or was written to after it settled");
      }
      entry.hash ??= copy.hash;
      const hash = entry.hash;
      if (hash.size !== copy.hash.size || !hash.sha256.equals(copy.hash.sha256)) {
        return notSettled(name, "changed while its size, mtime and inode stayed the same");
      }
      const earlier = await earlierImport(name, hash, arrived);
      result =
        "found" in earlier
          ? earlier.found
          : await ingest.ingestFile({
              tmpPath: copy.path,
              originalName: name,
              target: "new",
              fileId: earlier.fileId,
              duplicates: "skip",
            });
    } catch (error) {
      // The temp folder would not take the copy: never the file's fault.
      if (error instanceof CopyWriteError) return await copyFault(name, error);
      if (codeOf(faultOf(error)) === "ENOENT" && !(await exists(path))) {
        // Taken away while it was being read: nothing left to import or move.
        seen.delete(name);
        strikes.delete(name);
        log(`inbox: ${name} was removed from the inbox while it was being imported`);
        return "done";
      }
      if (error instanceof IngestError && FILE_FAULTS.has(error.code)) {
        // Ingest's own refusal: the file's type or content. Only the file
        // ingest read is moved: not a new copy put under the name since.
        strikes.delete(name);
        if ((await currentSignature(path)) !== entry.signature) {
          return notSettled(
            name,
            `was refused (${errorText(error)}), but its name no longer holds that same file (a new ` +
              `copy, a symlink or nothing is there now, or it changed), so it is not moved to ` +
              `${FAILED_DIR}`,
          );
        }
        await fail(name, name, path, sentence(error.message), pass, error.code);
        return "done";
      }
      // Not the file's fault until shown to be: check the environment.
      const why = await checkEnvironment();
      if (why !== undefined) return startOutage(name, why, error);
      if (holdSameFault(name, error, state) === "outage") return "outage";
      strike(name, path, entry, error, state);
      return "done";
    }
    // Ingest is done with the copy; it goes now rather than after the check.
    if (held.copy !== undefined) {
      await rm(held.copy, { force: true }).catch(() => undefined);
      held.copy = undefined;
    }
    strikes.delete(name);
    seen.delete(name);
    pass.imported.push({ name, ...result });

    try {
      await deps.onIngested(result);
    } catch (error) {
      // The file is stored; the Orca poll queues what was missed here.
      log(
        `inbox: imported ${name} as model ${result.modelId}, but the work queued after an ` +
          `import (its estimates) failed: ${errorText(error)}`,
      );
    }

    // Undefined when the stored copy matches the inbox copy, which is then
    // deleted; otherwise the reason it moves to failed with.
    let reason: string | undefined;
    try {
      // What is under the name now. A symlink or anything else that is not a
      // regular file, swapped in during the import, is never deleted or moved.
      const named = await lstat(path, { bigint: true });
      if (!named.isFile()) {
        log(
          `inbox: imported ${name} as model ${result.modelId}; its name in the inbox now holds ` +
            "a symlink or something else that is not a regular file, which is left alone",
        );
        return "done";
      }
      const opened = await handle.stat({ bigint: true });
      if (named.dev !== opened.dev || named.ino !== opened.ino) {
        // A new file was put under the name during the import (while ingest
        // or onIngested ran). It was never imported, so it is left as it is,
        // to be looked at from the start as a file of its own; seen no longer
        // holds this name.
        log(
          `inbox: imported ${name} as model ${result.modelId}, but another file was put under ` +
            "its name during the import; that file was not imported, so it is left in the inbox " +
            "and looked at from the start as a new file",
        );
        return "done";
      }
      const stored = await storedFile(result.fileId);
      if (stored === undefined) {
        reason = UNCONFIRMED_REASON;
        log(`inbox: imported ${name}, but no record of the stored file ${result.fileId} was found`);
      } else {
        const local = await hashHandle(handle);
        if (local.size !== stored.size || !local.sha256.equals(stored.sha256)) {
          reason = CHANGED_REASON;
        }
      }
    } catch (error) {
      if (codeOf(error) === "ENOENT" && !(await exists(path))) {
        log(`inbox: imported ${name} as model ${result.modelId}; its inbox copy was already gone`);
        return "done";
      }
      reason = UNCONFIRMED_REASON;
      log(`inbox: imported ${name}, but could not confirm the stored copy: ${errorText(error)}`);
    }
    // Deleted or moved only when what holds the name then is the open file.
    await settleImported(name, path, handle, result.modelId, reason, entry.signature, pass);
    return "done";
  }

  async function runPass(): Promise<InboxPass> {
    const pass: InboxPass = { imported: [], failed: [], waiting: false };
    const state: PassState = { pass, struck: [], tried: false, unseen: false, counting: false };
    let names: Array<InboxName & { raw: Buffer }>;
    let holds: string[];
    try {
      // Raw bytes: a name that is not UTF-8 would otherwise come back with
      // U+FFFD in it, lstat would not find it, and it would sit unseen.
      // Names only: a listing that asks for each entry's type stats every
      // entry on a filesystem that does not say (NFS, XFS without ftype,
      // some FUSE), before any limit. The loop's lstat, and sweepHolds',
      // tell a file or a folder from anything else.
      const entries = (await readdir(dir, { encoding: "buffer" })).map((raw) => ({
        ...inboxName(raw),
        raw,
      }));
      // Holding folders a stopped process left (settleImported).
      holds = entries.filter((n) => n.utf8 && n.name.startsWith(HOLD_PREFIX)).map((n) => n.name);
      names = entries
        .filter((n) => n.name !== FAILED_DIR && !isIgnoredName(n.name))
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    } catch (error) {
      if (codeOf(error) === "ENOENT") {
        try {
          await mkdir(dir, { recursive: true });
        } catch (mkdirError) {
          log(`inbox: could not create ${dir}: ${errorText(mkdirError)}`);
        }
      } else {
        log(`inbox: could not read ${dir}: ${errorText(error)}`);
      }
      return pass;
    }

    await sweep(holds, pass);

    // Forget files no longer in the inbox. Built from every name listed,
    // before the cut below, so a file past it is not taken for gone.
    const present = new Set(names.map((n) => n.key));
    for (const key of seen.keys()) if (!present.has(key)) seen.delete(key);
    for (const key of handled.keys()) if (!present.has(key)) handled.delete(key);
    for (const key of strikes.keys()) if (!present.has(key)) strikes.delete(key);

    if (names.length > INBOX_PASS_LIMIT) {
      if (!passCut) {
        log(
          `inbox: ${names.length} files are in the inbox, more than one pass looks at; each ` +
            `pass looks at ${INBOX_PASS_LIMIT} by name, starting after the last one the pass ` +
            "before looked at",
        );
      }
      passCut = true;
      const after = passCursor;
      const from = after === undefined ? -1 : names.findIndex((n) => n.key > after);
      const start = from === -1 ? 0 : from;
      names = [...names.slice(start), ...names.slice(0, start)].slice(0, INBOX_PASS_LIMIT);
    } else {
      passCut = false;
      passCursor = undefined;
    }

    // During an outage no file is tried until a check passes.
    if (await outageHolds()) pass.waiting = true;

    for (const { key, name, utf8, raw } of names) {
      if (passCut) passCursor = key;
      // Only a UTF-8 name has a string path; ingest takes nothing else.
      const path = utf8 ? join(dir, name) : Buffer.concat([Buffer.from(dir + sep), raw]);
      let st: BigIntStats;
      try {
        st = await lstat(path, { bigint: true });
      } catch {
        // Gone since the listing.
        seen.delete(key);
        continue;
      }
      if (!st.isFile()) continue;
      // Read per file: an import earlier in this pass may have taken a while.
      const at = now();
      const sig = signature(st);
      if (handled.get(key) === sig) continue;
      handled.delete(key);

      const before = seen.get(key);
      if (before === undefined || before.signature !== sig) {
        seen.set(key, { signature: sig, since: at, arrived: st.ctime });
        continue;
      }
      if (at - before.since < settleMs) continue;

      if (typeof path !== "string") {
        log(
          `inbox: ${shownName(name)} has a name that is not valid UTF-8 (bytes ${raw.toString("hex")})`,
        );
        await fail(key, name, path, NON_UTF8_REASON, pass);
        continue;
      }
      if (hasControlCharacter(name)) {
        log(`inbox: ${shownName(name)} has a control character in its name`);
        await fail(key, name, path, CONTROL_CHARS_REASON, pass);
        continue;
      }
      if (st.size > BigInt(MAX_INBOX_BYTES)) {
        log(`inbox: ${name} is ${st.size} bytes, over the ${MAX_INBOX_BYTES}-byte limit`);
        strikes.delete(key);
        await fail(key, name, path, TOO_LARGE_REASON, pass);
        continue;
      }
      if (pass.waiting) continue;
      if ((await importOne(name, path, before, before.arrived, state)) === "outage") {
        pass.waiting = true;
        break;
      }
    }
    await settleStrikes(state);
    afterPass(state);
    return pass;
  }

  let running: Promise<InboxPass> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let stopped = true;

  /** Runs one pass; a call while a pass runs gets that pass. */
  function pollOnce(): Promise<InboxPass> {
    if (running === undefined) {
      running = runPass().finally(() => {
        running = undefined;
      });
    }
    return running;
  }

  async function loop(): Promise<void> {
    if (stopped) return;
    try {
      await pollOnce();
    } catch (error) {
      log(`inbox: a poll failed: ${errorText(error)}`);
    }
    // During an outage the next pass comes when the next check is due.
    const wait = nextWait(pollMs);
    if (!stopped) timer = setTimeout(loop, wait);
  }

  return {
    pollOnce,
    /** Polls now and then every pollMs, each pass after the last one ends. */
    start(): void {
      if (!stopped) return;
      stopped = false;
      timer = setTimeout(loop, 0);
    },
    /** Stops polling and waits for a pass in flight. */
    async stop(): Promise<void> {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      timer = undefined;
      if (running !== undefined) await running.catch(() => undefined);
    },
  };
}

export type InboxWatcher = ReturnType<typeof createInboxWatcher>;
