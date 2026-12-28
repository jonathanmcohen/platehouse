// The trash. Delete moves a model to the
// trash, where it is invisible to the library, search and the API; restore
// brings it back with its files, tags and collections, which a trashing never
// touches. A trashed model is purged 30 days after it was trashed
// (purgeExpired), or by Empty trash: the app API (organise.ts) marks every
// model trashed at or before its cutoff (requestPurge) and queues a job on
// the maintenance queue that purges them (purgeMarked). purgeExpired also
// finishes every purge that began and failed, however recently the model was
// trashed, so a failed Empty trash job does not wait 30 days for its retry.
//
// The marker, purge_started_at (migration 0002), means this model's purge
// has been committed to. The daily purge sets it at the first delete (step 2
// below); Empty trash sets it when it is confirmed, for every model at or
// before the cutoff, in one statement (requestPurge), and purgeMarked
// finishes them in the job. A marked model is never restored.
//
// A purge removes one model at a time:
//   1. in a transaction, lock the model's row FOR UPDATE, only if it is still
//      in the trash (and, for purgeExpired, still past the cutoff or already
//      marked by an earlier purge that failed; for purgeMarked, still
//      marked), so a restore that holds the row makes the purge wait and then
//      find no trashed model; read its blob rows and list models/<modelId>/;
//   2. still in that transaction, set purge_started_at, unless Empty trash
//      set it already, and commit, just before the first object delete. A
//      failure before this point (the store unreachable at the listing, the
//      lock or a read failing) rolls it back and leaves no marker of the
//      daily purge's, so a model Empty trash did not mark can still be
//      restored: nothing of it was deleted;
//   3. delete the bucket objects: every blob row's key, plus every listed key
//      that is in the models/<modelId>/<blobId> layout, such as an upload that
//      landed without its row being marked stored. The app never deletes a
//      key outside that layout (the store refuses to), so an object like a
//      folder marker made in an S3 console stays where it is;
//   4. in a second transaction, lock the row again, list models/<modelId>/
//      and expect zero objects (the Purge contract). Anything left fails the
//      purge with ObjectsRemain, which names the first keys left, so an object
//      outside the layout can be found and removed by hand;
//   5. only then delete the model's row; its files, plates, estimates, blobs
//      and tag and collection links go with it (on delete cascade), and so
//      does each of its tags that no other model has (issue #312). Its
//      collections stay, empty or not.
// A failure at or after step 3 leaves the model in the trash, its marker
// set: some of its objects may be gone. Deleting an object that is already
// gone is not an error, so the next run finishes the job: a purge is
// idempotent on retry. The row is not held while objects are deleted, but
// nothing can change the model then: the organising calls refuse a trashed
// model, and restore refuses one whose marker is set.
//
// A run given a signal (Empty trash's job, which the server's stop or
// pg-boss aborts) checks it before each model, so it stops between models:
// the models not begun stay marked, and the next run purges them.
//
// restoreModel refuses a model whose marker is set, with PurgeStarted: its
// purge may have deleted some of its objects already, or Empty trash was
// confirmed for it, and the next purge finishes it. Any other trashed model
// is restored without looking at the bucket. An object lost some other way
// (reconciling the bucket counts stored rows against objects) shows as
// unavailable when it is read (getBlobStream's BlobNotFound); it never makes
// a model unrestorable.
//
// The daily 03:30 schedule for purgeExpired belongs to the job runner
// (jobs/queues.ts), which registers it on the maintenance queue.
import { type Kysely, sql } from "kysely";
import { isUuid } from "../db/ids.js";
import type { DB } from "../db/types.js";
import { modelsRepo } from "../repos/models.js";
import { tagsRepo } from "../repos/tags.js";
import { isBlobKey } from "../storage/keys.js";
import type { BlobStore } from "../storage/s3.js";

/** Days a model stays in the trash before purgeExpired removes it. */
export const TRASH_RETENTION_DAYS = 30;

const DAY_MS = 86_400_000;

/** The two store calls a purge needs; the real one is createBlobStore's. */
export type PurgeStore = Pick<BlobStore, "deleteBlobs" | "listPrefix">;

export interface PurgeResult {
  /** The ids of the models purged, in the order they were purged. */
  purged: string[];
}

/** How many leftover keys ObjectsRemain names. */
const REMAIN_KEYS_SHOWN = 10;

/**
 * Objects were still under a model's prefix after the purge deleted its
 * blobs. Usually a key outside the models/<modelId>/<blobId> layout, which
 * the app never deletes: remove it by hand and the next purge finishes.
 */
export class ObjectsRemain extends Error {
  readonly modelId: string;
  /** How many objects were left. */
  readonly count: number;
  /** The first keys left, at most REMAIN_KEYS_SHOWN of them. */
  readonly keys: string[];

  constructor(modelId: string, keys: readonly string[]) {
    const shown = keys.slice(0, REMAIN_KEYS_SHOWN);
    const more = keys.length > shown.length ? ` and ${keys.length - shown.length} more` : "";
    super(
      `${keys.length} objects are still under models/${modelId}/ after the purge deleted its blobs: ` +
        `${shown.join(", ")}${more}. The app deletes only keys in the models/<modelId>/<blobId> ` +
        "layout; remove any other by hand and the next purge finishes",
    );
    this.name = "ObjectsRemain";
    this.modelId = modelId;
    this.count = keys.length;
    this.keys = shown;
  }
}

/**
 * restoreModel refused: the trashed model's purge has been committed to (its
 * marker is set). Either a purge of it has begun, and may already have
 * deleted some of its objects, or Empty trash was confirmed for it. The model
 * stays in the trash, and the next purge removes it.
 */
export class PurgeStarted extends Error {
  readonly modelId: string;
  readonly purgeStartedAt: Date;

  constructor(modelId: string, purgeStartedAt: Date) {
    super(
      `The trashed model's purge was committed to at ${purgeStartedAt.toISOString()}: Empty trash was confirmed for it, or a purge began and may have deleted some of its files. It cannot be restored; the next purge finishes it.`,
    );
    this.name = "PurgeStarted";
    this.modelId = modelId;
    this.purgeStartedAt = purgeStartedAt;
  }
}

/**
 * Some models could not be purged. The others were; the failed ones are still
 * in the trash with their rows, and the next run tries them again.
 */
export class PurgeIncomplete extends Error {
  readonly purged: string[];
  readonly failed: Array<{ modelId: string; error: unknown }>;

  constructor(purged: string[], failed: Array<{ modelId: string; error: unknown }>) {
    super(
      `Purged ${purged.length} trashed models; ${failed.length} could not be purged and stay in the trash`,
    );
    this.name = "PurgeIncomplete";
    this.purged = purged;
    this.failed = failed;
  }
}

export function createTrash(deps: { db: Kysely<DB>; store: PurgeStore }) {
  const { db, store } = deps;
  const models = modelsRepo(db);

  /**
   * Purges one model; false when it is no longer in the trash, or, given a
   * cutoff, when it is neither past the cutoff nor marked by an earlier purge,
   * or, for "marked" (Empty trash's job), when it is not marked.
   */
  async function purgeModel(modelId: string, which: Date | "marked"): Promise<boolean> {
    const prefix = `models/${modelId}/`;

    // Steps 1 and 2: read what to delete, then mark the model and commit. A
    // marker an earlier failed purge set is kept as it was.
    const keys = await db.transaction().execute(async (trx) => {
      let trashed = trx
        .selectFrom("models")
        .select("id")
        .where("id", "=", modelId)
        .where("trashedAt", "is not", null);
      // A marked model is never restored, so its purge is finished whatever
      // its trash date. Empty trash's job purges only what is still marked
      // under the lock, not what was marked when it listed the models.
      if (which === "marked") {
        trashed = trashed.where("purgeStartedAt", "is not", null);
      } else {
        trashed = trashed.where((eb) =>
          eb.or([eb("trashedAt", "<", which), eb("purgeStartedAt", "is not", null)]),
        );
      }
      // Gone, restored, or trashed again since: not this purge's to remove.
      if ((await trashed.forUpdate().executeTakeFirst()) === undefined) return undefined;

      const rows = await trx
        .selectFrom("blobs")
        .select("key")
        .where("modelId", "=", modelId)
        .execute();
      const listed = await store.listPrefix(prefix);

      await trx
        .updateTable("models")
        .set((eb) => ({ purgeStartedAt: eb.fn.coalesce("purgeStartedAt", sql<Date>`now()`) }))
        .where("id", "=", modelId)
        .execute();
      // Only keys in the blob layout: the store refuses to delete any other,
      // and step 4 reports what is left.
      return [...new Set([...rows.map((r) => r.key), ...listed.map((o) => o.key)])].filter(
        isBlobKey,
      );
    });
    if (keys === undefined) return false;

    // Step 3: the marker is committed, so from here a failure keeps it.
    if (keys.length > 0) await store.deleteBlobs(keys);

    // Steps 4 and 5.
    return db.transaction().execute(async (trx) => {
      const lock = await trx
        .selectFrom("models")
        .select("id")
        .where("id", "=", modelId)
        .where("trashedAt", "is not", null)
        .where("purgeStartedAt", "is not", null)
        .forUpdate()
        .executeTakeFirst();
      // Gone: another purge finished it meanwhile.
      if (lock === undefined) return false;

      const left = await store.listPrefix(prefix);
      if (left.length > 0) {
        throw new ObjectsRemain(
          modelId,
          left.map((o) => o.key),
        );
      }

      // Its tags are locked before the row goes (model, tag, link: the
      // order every tag change takes), and those no other model, live or
      // trashed, has are removed with it (issue #312). Collections stay.
      const tags = tagsRepo(trx);
      const tagIds = await tags.lockForModel(modelId);
      await trx.deleteFrom("models").where("id", "=", modelId).execute();
      await tags.dropUnused(tagIds);
      return true;
    });
  }

  async function purgeAll(
    ids: string[],
    which: Date | "marked",
    signal?: AbortSignal,
  ): Promise<PurgeResult> {
    const purged: string[] = [];
    const failed: Array<{ modelId: string; error: unknown }> = [];
    for (const id of ids) {
      // Outside the try: a stop ends the run here and is not a failed model.
      signal?.throwIfAborted();
      try {
        if (await purgeModel(id, which)) purged.push(id);
      } catch (error) {
        failed.push({ modelId: id, error });
      }
    }
    if (failed.length > 0) throw new PurgeIncomplete(purged, failed);
    return { purged };
  }

  return {
    /** Moves a live model to the trash; false when it is unknown, malformed or already there. */
    trashModel(id: string): Promise<boolean> {
      return models.trash(id);
    },

    /**
     * Brings a trashed model back with its files, tags and collections; false
     * when it is unknown, malformed, live, or purged meanwhile. Throws
     * PurgeStarted, and leaves the model in the trash, when a purge of it has
     * begun or Empty trash marked it. It does not read the bucket: an object
     * lost some other way shows as unavailable when it is read, and does not
     * stop the restore.
     */
    async restoreModel(id: string): Promise<boolean> {
      if (!isUuid(id)) return false;
      return db.transaction().execute(async (trx) => {
        const trashed = await trx
          .selectFrom("models")
          .select(["id", "purgeStartedAt"])
          .where("id", "=", id)
          .where("trashedAt", "is not", null)
          .forUpdate()
          .executeTakeFirst();
        if (trashed === undefined) return false;
        if (trashed.purgeStartedAt !== null) {
          throw new PurgeStarted(trashed.id, trashed.purgeStartedAt);
        }
        // isUuid and the uuid column accept any case; go on with the id as
        // Postgres returns it (canonical lowercase), not the caller's text.
        return modelsRepo(trx).restore(trashed.id);
      });
    },

    /**
     * Empty trash's confirmation: marks every model trashed at or before the cutoff's millisecond,
     * in one statement in the caller's transaction, and answers how many. trashed_at keeps
     * microseconds, so "at or before 12:00:00.123" is "before 12:00:00.124". A marker already set
     * is kept. The rows are locked in id order, as the bulk actions lock theirs, so two at once
     * cannot deadlock. A restore that holds a model's row makes this wait, and under READ COMMITTED
     * the lock then reads the row again, finds the model live and leaves it.
     */
    async requestPurge(cutoff: Date, trx: Kysely<DB>): Promise<number> {
      const before = new Date(cutoff.getTime() + 1);
      const { rows } = await sql<{ id: string }>`
        update models set purge_started_at = coalesce(purge_started_at, now())
         where id in (
           select id from models
            where trashed_at is not null and trashed_at < ${before}
            order by id
            for no key update
         )
        returning id`.execute(trx);
      return rows.length;
    },

    /**
     * Empty trash's job: purges every trashed model whose marker is set,
     * oldest first. Throws PurgeIncomplete, after trying them all, when any
     * could not be purged; they stay marked for the next run. Rejects with
     * the signal's reason (an AbortError) once it aborts, before the next
     * model.
     */
    async purgeMarked(signal?: AbortSignal): Promise<PurgeResult> {
      const marked = await db
        .selectFrom("models")
        .select("id")
        .where("trashedAt", "is not", null)
        .where("purgeStartedAt", "is not", null)
        .orderBy("trashedAt")
        .orderBy("id")
        .execute();
      return purgeAll(
        marked.map((m) => m.id),
        "marked",
        signal,
      );
    },

    /**
     * Purges every model trashed more than TRASH_RETENTION_DAYS before now,
     * and every trashed model whose purge began and failed, however recently
     * it was trashed (such as one a failed Empty trash left half deleted).
     * Throws PurgeIncomplete, after trying them all, when any could not be
     * purged; a later run retries those.
     */
    async purgeExpired(now: Date): Promise<PurgeResult> {
      if (Number.isNaN(now.getTime())) throw new RangeError("purgeExpired needs a valid date");
      const cutoff = new Date(now.getTime() - TRASH_RETENTION_DAYS * DAY_MS);
      const expired = await models.purgeable(cutoff);
      // Marked models not yet past the cutoff, all trashed after every model
      // in expired, so the list stays oldest first.
      const started = await db
        .selectFrom("models")
        .select("id")
        .where("trashedAt", ">=", cutoff)
        .where("purgeStartedAt", "is not", null)
        .orderBy("trashedAt")
        .orderBy("id")
        .execute();
      return purgeAll(
        [...expired, ...started].map((m) => m.id),
        cutoff,
      );
    },
  };
}
