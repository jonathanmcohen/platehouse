// Finding an import whose answer was lost: the file id each attempt chooses and the
// question that finds a live row under one of them.
// See README.md in this folder for the rules and their reasons.
import { createHash } from "node:crypto";
import type { ImportedFile, ImportedQuery } from "../repos/files.js";
import type { StoredFile, WatcherContext } from "./context.js";

/**
 * How many file ids one inbox copy can go through (inboxFileId's attempt,
 * 0 up): one more each time the row under the last one belongs to a model
 * in the trash or being purged. All of them are asked about in one query
 * before every ingest.
 */
export const MAX_INBOX_IDS = 100;

/**
 * The file row id an inbox attempt asks ingest to use for this copy of the
 * file: UUIDv7-shaped (version 7, RFC 9562 variant), its time field the
 * copy's arrival (its ctime when first seen) and every other bit from the
 * SHA-256 of the name, size, SHA-256 and arrival time, with attempt (0 up)
 * moving on past a row whose model was trashed. The same copy gives the same
 * id in this process and in the next, so an attempt whose answer was lost is
 * found by its id (files.findImported), and no row another path wrote can
 * stand in for it: an upload through the web UI or the API gets a random id.
 */
export function inboxFileId(file: {
  name: string;
  size: number;
  sha256: Buffer;
  arrived: Date;
  attempt: number;
}): string {
  const ms = file.arrived.getTime();
  const b = createHash("sha256")
    .update(
      `platehouse-inbox-v1\0${file.name}\0${file.size}\0${file.sha256.toString("hex")}\0${ms}\0${file.attempt}`,
      "utf8",
    )
    .digest();
  // The time field when it fits in 48 bits (it always does for a real ctime).
  if (Number.isInteger(ms) && ms >= 0 && ms < 2 ** 48) b.writeUIntBE(ms, 0, 6);
  b[6] = 0x70 | ((b[6] ?? 0) & 0x0f);
  b[8] = 0x80 | ((b[8] ?? 0) & 0x3f);
  const hex = b.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function createIds(
  ctx: WatcherContext,
  findImported: (file: ImportedQuery) => Promise<ImportedFile[]>,
) {
  /**
   * The import this copy of the file already made, if any: an earlier
   * attempt, in this process or one before a restart, whose commit landed but
   * whose answer was lost, found by the id that attempt chose (inboxFileId).
   * All MAX_INBOX_IDS ids are asked about in one query, and a live row under
   * any of them is the import, the lowest attempt first. Otherwise the id the
   * next attempt uses: the lowest attempt with no row, past any whose model
   * is in the trash or being purged. The question fails while the database
   * is down, which keeps the file from being uploaded.
   */
  async function earlierImport(
    name: string,
    hash: StoredFile,
    arrived: Date,
  ): Promise<{ found: { modelId: string; fileId: string } } | { fileId: string }> {
    const ids = Array.from({ length: MAX_INBOX_IDS }, (_, attempt) =>
      inboxFileId({ name, size: hash.size, sha256: hash.sha256, arrived, attempt }),
    );
    // Every id in one question: a purge can delete an earlier attempt's row
    // after a later attempt committed, so a gap does not end the search.
    const rows = new Map((await findImported({ fileIds: ids })).map((row) => [row.fileId, row]));
    const live = ids.map((id) => rows.get(id)).find((row) => row?.live === true);
    if (live !== undefined) {
      ctx.log(
        `inbox: ${name} was already imported as model ${live.modelId} by an earlier attempt ` +
          "whose answer was lost; it is not imported again",
      );
      return { found: { modelId: live.modelId, fileId: live.fileId } };
    }
    const free = ids.find((id) => !rows.has(id));
    if (free !== undefined) return { fileId: free };
    throw new Error(
      `every one of the ${MAX_INBOX_IDS} file ids for this copy belongs to a model in the trash`,
    );
  }

  return { earlierImport };
}
