// What failed/ is told: the failed folder's names, the reason texts and their codes,
// the holding-folder names, the size limit and the strike count.
// See README.md in this folder for the rules and their reasons.
import {
  type IngestErrorCode,
  MODEL_NOT_FOUND_MESSAGE,
  UNSUPPORTED_MESSAGE,
} from "../ingest/ingest.js";
import { MAX_UPLOAD_BYTES } from "../uploads/tus.js";
import { errorText, sentence } from "./errors.js";

/** The folder inside the inbox that failed files move to. */
export const FAILED_DIR = "failed";

/** What follows a failed file's name to name its reason file. */
export const REASON_SUFFIX = ".reason.txt";

/**
 * A reason file's text (the maintainer, 2026-11-19): a stable code, a colon, the plain
 * English sentence, a newline, such as "changed: This file changed while
 * ...". The code lets a script, or the Activity page in another language,
 * tell the reasons apart without reading the sentence.
 */
export function reasonFileText(reason: string, code: string = reasonCode(reason)): string {
  return `${code}: ${reason}\n`;
}

/** A reason file read back: its code, or null for an older file with none, and its sentence. */
export function parseReasonFile(text: string): { code: string | null; reason: string } {
  const m = /^([a-z][a-z0-9_]*): ([\s\S]*)$/.exec(text);
  return m === null
    ? { code: null, reason: text }
    : { code: m[1] as string, reason: m[2] as string };
}

/** Reason when the inbox copy no longer matches what was stored. */
export const CHANGED_REASON =
  "This file changed while Platehouse was importing it, so it was kept here; check the new model in the library before adding it again.";

/** Reason when the stored copy's record could not be read back. */
export const UNCONFIRMED_REASON =
  "Platehouse imported this file but could not confirm the stored copy, so it was kept here; check the library before adding it again.";

/**
 * Reason when an import whose stored copy was confirmed could not be
 * removed from the inbox: the delete in its holding folder threw (an EIO,
 * say) after the lstat and fstat showed the held file is the imported one.
 * The stored copy is fine, so UNCONFIRMED_REASON would name the wrong cause.
 * A check that throws gets UNCHECKED_REASON instead.
 */
export const UNREMOVED_REASON =
  "Platehouse imported and stored this file but could not remove it from the inbox, so it was kept here; check whether the model is already in the library before adding it again.";

/**
 * Reason when what holds an imported file's name could not be checked in
 * its holding folder (the lstat or the fstat threw), so it is not known
 * whether it is the imported file or a newer one renamed over the name just
 * before it was held. UNREMOVED_REASON says it was imported, which would
 * lead the user to delete a newer file as a duplicate of the model.
 */
export const UNCHECKED_REASON =
  "Platehouse imported a file with this name but could not check whether this is that file or a newer one put under the same name, so it was kept here; compare it with the model in the library before you delete it or add it again.";

/**
 * What starts the name of the folder, inside the inbox, that an imported
 * file is moved into to be checked and deleted. It starts with a dot, so the
 * watcher never lists it as an inbox file, and it is in the inbox, so the
 * move is a rename on one filesystem.
 */
export const HOLD_PREFIX = ".platehouse-deleting-";

/**
 * Reason when a file put under an imported file's name cannot be put back
 * there because another file took the name first (putBack returned false).
 */
export const SWAPPED_REASON =
  "This file was put in the inbox under the name of a file Platehouse had just imported, and another file took that name before it could be put back, so it was kept here and not imported; add it again.";

/**
 * Reason when putting such a file back failed with an error (a full disk, a
 * held file that cannot be read, a filesystem with no hard links) or cannot
 * be done at all (a FIFO or a socket): nothing is known to have taken the
 * name, so SWAPPED_REASON would be false.
 */
export const PUT_BACK_FAILED_REASON =
  "This file was put in the inbox under the name of a file Platehouse had just imported, and it could not be put back under its name, so it was kept here and not imported; add it again.";

/**
 * Reason when a file put under an imported file's name was still being
 * written while it was copied back there (its size or mtime moved), so the
 * copy would have been cut short: the file itself is kept instead.
 */
export const STILL_WRITING_REASON =
  "This file was put in the inbox under the name of a file Platehouse had just imported, and it was still being written while Platehouse put it back, so it was kept here and not imported; add it again once it is complete.";

/**
 * What starts the name of the copy that copyBack writes inside a holding
 * folder before it links it under the inbox name. It is never an inbox name
 * (those that start with a dot are ignored, so never held), so the restart
 * sweep knows it as a copy and removes it.
 */
export const HOLD_COPY_PREFIX = ".platehouse-copy-";

/**
 * What starts the name under which takeBackCopy sets aside, inside the
 * holding folder that already exists, whatever holds the inbox name after a
 * cut-short copy was linked there: "<prefix><uuid>-<inbox name>". No new
 * folder is needed, so a full disk cannot leave the copy under the name. It
 * may be a writer's file renamed over the name rather than the copy, so the
 * restart sweep keeps it (to failed with HELD_REASON, under the inbox name
 * after the prefix and uuid), never deletes it as it does HOLD_COPY_PREFIX.
 */
export const HOLD_ASIDE_PREFIX = ".platehouse-aside-";

/** Reason for a file a stopped process left in a holding folder. */
export const HELD_REASON =
  "Platehouse stopped while it was deleting this file after an import, so it was kept here; check the library before adding it again.";

/**
 * What settleImported adds to the end of a holding folder's name when the
 * imported file in it, changed, unconfirmed, not removed or not checked,
 * could not be moved to failed, and the reason each one stands for: Platehouse did not
 * stop, so the sweep (at every pass for a marked folder) moves the file to
 * failed with this reason, not HELD_REASON.
 * A rename of the folder in place needs no new folder or file, so a full
 * disk does not stop it.
 */
export const KEPT_HOLD_SUFFIXES: ReadonlyArray<readonly [suffix: string, reason: string]> = [
  ["-changed", CHANGED_REASON],
  ["-unconfirmed", UNCONFIRMED_REASON],
  ["-unremoved", UNREMOVED_REASON],
  ["-unchecked", UNCHECKED_REASON],
];

/** The suffix that marks a holding folder as kept for reason, if any. */
export function keptHoldSuffix(reason: string): string | undefined {
  return KEPT_HOLD_SUFFIXES.find(([, why]) => why === reason)?.[0];
}

/** Whether a holding folder was marked as kept (KEPT_HOLD_SUFFIXES). */
export function isKeptHold(folder: string): boolean {
  return KEPT_HOLD_SUFFIXES.some(([suffix]) => folder.endsWith(suffix));
}

/** The reason the sweep gives what is in a holding folder. */
export function holdReason(folder: string): string {
  return KEPT_HOLD_SUFFIXES.find(([suffix]) => folder.endsWith(suffix))?.[1] ?? HELD_REASON;
}

/** Reason when the file's name is not valid UTF-8. */
export const NON_UTF8_REASON =
  "Platehouse could not import this file because its name is not valid UTF-8; rename it and add it again.";

/**
 * Reason when the file's name holds a control character (a newline, a
 * terminal escape; ingest/names.ts hasControlCharacter), which the upload
 * route refuses too.
 */
export const CONTROL_CHARS_REASON =
  "Platehouse could not import this file because its name has a control character in it, such as a line break; rename it and add it again.";

/**
 * The largest file the inbox takes, in bytes: the upload limit
 * (MAX_UPLOAD_BYTES in uploads/tus.ts), 512 MiB.
 */
export const MAX_INBOX_BYTES = MAX_UPLOAD_BYTES;

/**
 * The IngestError codes that are about the file itself, so the file moves to
 * failed at once: its type or content (unsupported_type), the model it was
 * meant for (model_not_found; the inbox always asks for a new model, so this
 * one is for completeness), or bytes a live model already holds (duplicate;
 * the reason names that model). Every other failure of ingest, ingest_failed
 * and storage_unavailable and IngestOutcomeUnknown among them, says nothing
 * about the file and goes through the checks.
 */
export const FILE_FAULTS: ReadonlySet<IngestErrorCode> = new Set([
  "unsupported_type",
  "model_not_found",
  "duplicate",
]);

/**
 * The reason for a file larger than maxBytes, giving the limit in bytes and
 * in MiB (to one decimal place, with no trailing .0), both worked out from
 * maxBytes so that neither goes stale when the upload limit changes.
 */
export function tooLargeReason(maxBytes: number): string {
  const mib = Number((maxBytes / 1_048_576).toFixed(1));
  return (
    `Platehouse could not import this file because it is larger than ${maxBytes} bytes ` +
    `(${mib} MiB), the most it takes; nothing was uploaded.`
  );
}

/** Reason when the file is larger than MAX_INBOX_BYTES. */
export const TOO_LARGE_REASON = tooLargeReason(MAX_INBOX_BYTES);

/** The stable code for each fixed reason a file goes to failed with. */
export const REASON_CODES: ReadonlyArray<readonly [reason: string, code: string]> = [
  [CHANGED_REASON, "changed"],
  [UNCONFIRMED_REASON, "unconfirmed"],
  [UNREMOVED_REASON, "unremoved"],
  [UNCHECKED_REASON, "unchecked"],
  [SWAPPED_REASON, "swapped"],
  [PUT_BACK_FAILED_REASON, "put_back_failed"],
  [STILL_WRITING_REASON, "still_writing"],
  [HELD_REASON, "held"],
  [NON_UTF8_REASON, "non_utf8"],
  [CONTROL_CHARS_REASON, "control_chars"],
  [sentence(UNSUPPORTED_MESSAGE), "unsupported_type"],
  [sentence(MODEL_NOT_FOUND_MESSAGE), "model_not_found"],
];

/**
 * The code a reason is written under: its own for a fixed reason, too_large
 * for any size refusal, retries_exhausted for a file that failed STRIKES
 * times (repeatedErrorReason), and failed for anything else.
 */
export function reasonCode(reason: string): string {
  const known = REASON_CODES.find(([text]) => text === reason);
  if (known !== undefined) return known[1];
  if (reason.startsWith("Platehouse could not import this file because it is larger than ")) {
    return "too_large";
  }
  if (reason.startsWith(`Platehouse tried to import this file ${STRIKES} times`)) {
    return "retries_exhausted";
  }
  return "failed";
}

/** Failures in a row, with the checks passing, before a file moves to failed. */
export const STRIKES = 3;

/** The reason a file takes when it failed STRIKES times while storage and the database answered. */
export function repeatedErrorReason(error: unknown): string {
  return (
    `Platehouse tried to import this file ${STRIKES} times while storage and the database were ` +
    `answering and it failed each time, last with "${errorText(error)}".`
  );
}
