// The shared record transactions: commitQueueFailed, commitOutputs,
// commitRenderError and commitSlicerError write a job's outcome to the file.
// See README.md in this folder for the design and its history.
import { createReadStream } from "node:fs";
import { sql, type Transaction } from "kysely";
import { uuidv7 } from "../db/ids.js";
import type { Blob, DB, ModelFile, PreviewFailureReason } from "../db/types.js";
import { bossDb } from "../jobs/boss.js";
import { QUEUE } from "../jobs/queues.js";
import { createRepos } from "../repos/index.js";
import { blobKey } from "../storage/keys.js";
import { afterSentence, DERIVED_MESSAGES, type RenderOutput } from "./client.js";
import type { DerivedContext } from "./context.js";
import {
  COLUMN_OF,
  COLUMNS_OF_KIND,
  DERIVED_KINDS,
  type DerivedColumn,
  type DerivedJob,
  type DerivedKind,
  type DerivedStatus,
  isPreviewKind,
  PREVIOUS_RENDERS,
  PREVIOUS_RENDERS_SENTENCE_OF,
  type PutOutput,
  STATUS_OF,
  Superseded,
  stateSet,
} from "./kinds.js";
import type { PictureRecorder } from "./picture-recorder.js";
import type { RenderRecorder } from "./render-recorder.js";

export function createRecord(
  ctx: DerivedContext,
  pictures: PictureRecorder,
  renders: RenderRecorder,
) {
  const { db, store, deps, retry, deleteQuietly, discardStaged } = ctx;
  const { recomputePreview, pictureFailure } = pictures;
  const { settledOutcome, rendersPredate, keepingPrevious, previousSentence, earlierPreviews } =
    renders;

  /**
   * Marks the file failed with DERIVED_MESSAGES.queueFailed. When the
   * renders it keeps are from an earlier source than its own (a replacement
   * the program rejected), the message starts with the sentence saying so
   * (keepingPrevious; issue #104). For a picture job, it records the failed
   * attempt for the current source instead, with the sentence that says the
   * backfill tries it again, and the picture's status is worked out from
   * that (issue #389). The row is read and written in one transaction,
   * holding its lock.
   */
  async function commitQueueFailed(fileId: string, jobKind: DerivedKind): Promise<void> {
    await db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom("files")
        .select(["id", "blobId", "renderStlBlobId", "renderPngBlobId", "meshBlobId"])
        .where("id", "=", fileId)
        .forUpdate()
        .executeTakeFirst();
      if (row === undefined) return;
      await trx
        .updateTable("files")
        .set({
          ...(isPreviewKind(jobKind)
            ? pictureFailure(row.blobId, "queue_failed", DERIVED_MESSAGES.previewQueueFailed)
            : stateSet(
                STATUS_OF[jobKind],
                "failed",
                await keepingPrevious(trx, row, jobKind, DERIVED_MESSAGES.queueFailed),
              )),
          updatedAt: sql<Date>`now()`,
        })
        .where("id", "=", row.id)
        .execute();
      await recomputePreview(trx, row.id);
    });
  }

  /**
   * The file row, locked, once the job is known to still apply to it. The
   * model row is locked first, the order a purge takes them in, so the two
   * never deadlock; a model whose purge has begun takes no new rows. A
   * preview made from a STEP file's mesh also needs the file to still have
   * that mesh (meshId).
   */
  async function lockFor(
    trx: Transaction<DB>,
    file: ModelFile,
    source: Blob,
    replacing: boolean,
    meshId?: string,
  ): Promise<ModelFile> {
    const open = await trx
      .selectFrom("models")
      .select("id")
      .where("id", "=", file.modelId)
      .where("purgeStartedAt", "is", null)
      .forShare()
      .executeTakeFirst();
    if (open === undefined) throw new Superseded();
    const row = await trx
      .selectFrom("files")
      .selectAll()
      .where("id", "=", file.id)
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined) throw new Superseded();
    // The source the job started from is still the file's, or, for a
    // replacement, the file still has the source it had then and the staged
    // one is still there.
    if (row.blobId !== (replacing ? file.blobId : source.id)) throw new Superseded();
    if (meshId !== undefined && row.meshBlobId !== meshId) throw new Superseded();
    if (replacing) {
      const staged = await trx
        .selectFrom("blobs")
        .select("id")
        .where("id", "=", source.id)
        .forUpdate()
        .executeTakeFirst();
      if (staged === undefined) throw new Superseded();
    }
    return row;
  }

  /**
   * Points the file at a replacement source (when replacing) and at new
   * derived blobs for the job kind, deletes the rows of the blobs that
   * replaces, and returns their keys for deleting after the commit. Each new
   * derived row's created_at is set to its source's (copied in Postgres, so
   * to the microsecond), not the time it was written, so the row says which
   * source it was rendered from (see rendersPredate).
   */
  async function swapIn(
    trx: Transaction<DB>,
    row: ModelFile,
    jobKind: DerivedKind,
    source: Blob,
    replacing: boolean,
    outputs: readonly PutOutput[],
    outcome: { status: DerivedStatus; message: string | null },
  ): Promise<string[]> {
    const r = createRepos(trx);
    for (const out of outputs) {
      await r.blobs.insertPending({
        id: out.id,
        modelId: row.modelId,
        kind: out.kind,
        contentType: out.contentType,
        size: out.size,
      });
      await r.blobs.markStored(out.id, { size: out.size, sha256: out.sha256 });
    }
    if (outputs.length > 0) {
      await sql`
        update blobs
           set created_at = (select s.created_at from blobs s where s.id = ${source.id})
         where id in (${sql.join(outputs.map((o) => o.id))})
      `.execute(trx);
    }
    const columns = COLUMNS_OF_KIND[jobKind];
    const old = columns.map((c) => row[c]).filter((id): id is string => id !== null);
    if (replacing) old.push(row.blobId);
    const derived: Partial<Record<DerivedColumn, string | null>> = {};
    for (const c of columns) derived[c] = null;
    for (const out of outputs) derived[COLUMN_OF[out.kind]] = out.id;
    // The source a new picture was made from, stored with it, so "a picture
    // of the current source" is a fact (issue #389); a job that clears the
    // picture (a STEP conversion's new mesh) clears it too. A picture job
    // that succeeds also clears its source's failed attempt.
    const pictureFacts = columns.includes("renderPngBlobId")
      ? {
          previewSourceBlobId: derived.renderPngBlobId ? source.id : null,
          ...(isPreviewKind(jobKind)
            ? {
                previewFailureSourceBlobId: null,
                previewFailureMessage: null,
                previewFailureReason: null,
              }
            : {}),
        }
      : {};

    await trx
      .updateTable("files")
      .set({
        ...derived,
        ...pictureFacts,
        ...(replacing
          ? { blobId: source.id, size: source.size ?? 0, sha256: source.sha256 ?? Buffer.alloc(0) }
          : {}),
        // A render or a mesh writes its own status; a picture's follows from
        // the facts (recomputePreview, called by every caller of swapIn).
        ...(isPreviewKind(jobKind)
          ? {}
          : stateSet(STATUS_OF[jobKind], outcome.status, outcome.message)),
        updatedAt: sql<Date>`now()`,
      })
      .where("id", "=", row.id)
      .execute();
    if (old.length === 0) return [];
    const deleted = await trx.deleteFrom("blobs").where("id", "in", old).returning("key").execute();
    return deleted.map((d) => d.key);
  }

  /**
   * Stores new derived blobs and swaps them in; the old ones go after the
   * commit. A STEP file's new mesh is followed by its preview (issue #316):
   * the preview-step job is sent in the same transaction and preview_status
   * is 'pending' until it is done, while derived_status says the mesh is ok
   * (issue #380), unless a newer replacement is queued, whose own conversion
   * will queue the preview of its mesh.
   */
  async function commitOutputs(
    jobKind: DerivedKind,
    file: ModelFile,
    source: Blob,
    replacing: boolean,
    outputs: readonly RenderOutput[],
    meshId?: string,
    selfJobId?: string,
  ): Promise<void> {
    const put: PutOutput[] = [];
    try {
      for (const out of outputs) {
        const id = uuidv7();
        const key = blobKey(file.modelId, id);
        // Streamed from the answer's file in the job's folder (runJob).
        const stored = await store.putBlob(createReadStream(out.path), {
          key,
          size: out.size,
          contentType: out.contentType,
        });
        put.push({ id, key, kind: out.kind, contentType: out.contentType, ...stored });
      }
    } catch (error) {
      // No row points at these yet.
      await deleteQuietly(put.map((p) => p.key));
      throw error;
    }

    let oldKeys: string[] = [];
    try {
      await db.transaction().execute(async (trx) => {
        const row = await lockFor(trx, file, source, replacing, meshId);
        // The new renders are of the source the file has after the swap, so
        // a pending file has nothing earlier to explain.
        const outcome = await settledOutcome(
          trx,
          file.id,
          source.id,
          { status: "ok", message: null },
          null,
        );
        // A STEP file's new mesh replaces its old picture (swapIn clears
        // render_png_blob_id). The mesh's own status is ok, as in 0.1.0
        // (issue #380), and its picture's job is queued here, unless a newer
        // replacement is queued, whose own conversion will queue it.
        const previewNext = jobKind === DERIVED_KINDS.convertStep && outcome.status === "ok";
        oldKeys = await swapIn(trx, row, jobKind, source, replacing, put, outcome);
        if (previewNext) {
          const preview: DerivedJob = {
            kind: DERIVED_KINDS.previewStep,
            fileId: file.id,
            sourceBlobId: source.id,
          };
          const id = await deps.queue.send(QUEUE.slicer, preview, { ...retry, db: bossDb(trx) });
          if (id === null) throw new Error("pg-boss created no job");
        }
        await recomputePreview(trx, file.id, selfJobId);
      });
    } catch (error) {
      // Superseded is decided inside the transaction, before any write, so
      // nothing committed. Any other error may have committed: the objects
      // are kept, and the orphan sweep removes any that no row points at.
      if (error instanceof Superseded) await deleteQuietly(put.map((p) => p.key));
      throw error;
    }
    await deleteQuietly(oldKeys);
  }

  /**
   * Records a render or conversion error with the program's message. A
   * replacement the program rejects still becomes the file's source as
   * uploaded (the maintainer, issue #103): the file is pointed at it and the old
   * source's row deleted in one transaction, and the old source's object
   * after the commit. A .scad's STL and PNG and a STEP file's mesh are left
   * as they are, so the file keeps showing the previous version's renders
   * until a render succeeds. When the renders it shows are from an earlier
   * source, the message starts with a sentence saying so
   * (previousRendersScad or previousRendersStep), then gives the program's
   * own words. A preview picture of an earlier source (an STL's, or the one
   * made from a STEP file's previous mesh) is deleted instead, row in the
   * transaction and object after it (issue #316), so the card shows the
   * file-type icon rather than a picture of another file.
   */
  async function commitRenderError(
    jobKind: DerivedKind,
    file: ModelFile,
    source: Blob,
    replacing: boolean,
    programMessage: string,
    meshId?: string,
    selfJobId?: string,
  ): Promise<void> {
    let oldKeys: string[] = [];
    await db.transaction().execute(async (trx) => {
      const row = await lockFor(trx, file, source, replacing, meshId);
      // After this write the file's source is source (the rejected one), and
      // its kept renders stay as they are.
      const predate = await rendersPredate(trx, row, jobKind, source.id, replacing);
      const lead = PREVIOUS_RENDERS[jobKind];
      const message =
        predate && lead !== null ? afterSentence(lead, programMessage) : programMessage;
      const dropped = await earlierPreviews(trx, row, jobKind, source.id, replacing);
      const outcome = await settledOutcome(
        trx,
        file.id,
        source.id,
        { status: "failed", message },
        predate ? PREVIOUS_RENDERS_SENTENCE_OF[jobKind] : null,
      );
      const cleared: Partial<Record<DerivedColumn, null>> = {};
      for (const c of dropped.columns) cleared[c] = null;
      await trx
        .updateTable("files")
        .set({
          ...(replacing
            ? {
                blobId: source.id,
                size: source.size ?? 0,
                sha256: source.sha256 ?? Buffer.alloc(0),
              }
            : {}),
          ...cleared,
          // An earlier picture that is dropped takes its source with it.
          ...(dropped.columns.includes("renderPngBlobId") ? { previewSourceBlobId: null } : {}),
          // A picture job records its failed attempt for the source (now the
          // file's, when it was a replacement) and its status follows from
          // that (issue #389); a render or a mesh writes its own status.
          ...(isPreviewKind(jobKind)
            ? pictureFailure(source.id, "render_failed", message)
            : stateSet(STATUS_OF[jobKind], outcome.status, outcome.message)),
          updatedAt: sql<Date>`now()`,
        })
        .where("id", "=", row.id)
        .execute();
      await recomputePreview(trx, row.id, selfJobId);
      const gone = [...(replacing ? [row.blobId] : []), ...dropped.ids];
      if (gone.length > 0) {
        const deleted = await trx
          .deleteFrom("blobs")
          .where("id", "in", gone)
          .returning("key")
          .execute();
        oldKeys = deleted.map((d) => d.key);
      }
    });
    await deleteQuietly(oldKeys);
  }

  /**
   * Records a final failure that is the slicer's or the store's, not the
   * file's (slicer_error, store_refused, temp_failed, or slicer_down or
   * store_down past its limit), with
   * message, while the file still has the source the job started from; a
   * replacement is dropped and the previous version kept. A file that
   * already shows 'ok' for the job's own source (renders for it committed,
   * though the job did not see the commit's answer) is left as it is. When
   * the renders the file keeps are from an earlier source than its own (a
   * replacement the program rejected), the message starts with the sentence
   * saying so (keepingPrevious; issue #104). For a picture job it records
   * the failed attempt instead, and only when the source was the file's
   * own; the picture's status then follows from the facts (issue #389).
   */
  async function commitSlicerError(
    jobKind: DerivedKind,
    file: ModelFile,
    source: Blob,
    replacing: boolean,
    message: string,
    reason: PreviewFailureReason,
    selfJobId?: string,
  ): Promise<void> {
    await db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom("files")
        .select([
          "id",
          "blobId",
          "derivedStatus",
          "renderStlBlobId",
          "renderPngBlobId",
          "meshBlobId",
        ])
        .where("id", "=", file.id)
        .where("blobId", "=", file.blobId)
        .forUpdate()
        .executeTakeFirst();
      if (row === undefined) return;
      if (isPreviewKind(jobKind)) {
        // A picture job records its failed attempt only for the file's own
        // source: a replacement that is not saved changes nothing about the
        // current source, so it never changes the picture's status (issue
        // #389). A picture of the current source stays ok either way.
        if (!replacing) {
          await trx
            .updateTable("files")
            .set({ ...pictureFailure(source.id, reason, message), updatedAt: sql<Date>`now()` })
            .where("id", "=", row.id)
            .execute();
        }
        await recomputePreview(trx, row.id, selfJobId);
        return;
      }
      if (row.blobId === source.id && row.derivedStatus === "ok") return;
      // The file keeps its source and renders, so the sentence, when it
      // applies, goes before the failure or stands alone while pending.
      const sentence = await previousSentence(trx, row, jobKind);
      const outcome = await settledOutcome(
        trx,
        file.id,
        source.id,
        { status: "failed", message: sentence === null ? message : `${sentence} ${message}` },
        sentence,
      );
      await trx
        .updateTable("files")
        .set({
          ...stateSet(STATUS_OF[jobKind], outcome.status, outcome.message),
          updatedAt: sql<Date>`now()`,
        })
        .where("id", "=", row.id)
        .execute();
      await recomputePreview(trx, row.id, selfJobId);
    });
    if (replacing) await discardStaged(source.id);
  }

  return { commitQueueFailed, commitOutputs, commitRenderError, commitSlicerError };
}

export type DerivedRecord = ReturnType<typeof createRecord>;
