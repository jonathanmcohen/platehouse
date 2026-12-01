// Job queueing: queueJob and the three renders' entry points, afterUpload and
// replaceFile put a file's render, mesh or preview on the slicer queue.
// See README.md in this folder for the design and its history.
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { sql, type Transaction } from "kysely";
import { isUuid, uuidv7 } from "../db/ids.js";
import type { DB } from "../db/types.js";
import { detectKind } from "../ingest/detect.js";
import {
  CONTENT_TYPES,
  readFirstBytes,
  STORAGE_UNAVAILABLE_MESSAGE,
  type StoredFile,
} from "../ingest/ingest.js";
import { bossDb } from "../jobs/boss.js";
import { QUEUE } from "../jobs/queues.js";
import { createRepos } from "../repos/index.js";
import { blobKey } from "../storage/keys.js";
import { StoreUnavailable } from "../storage/s3.js";
import { type DerivedContext, describe } from "./context.js";
import {
  type DerivableKind,
  DerivedError,
  type DerivedJob,
  hasDerived,
  isPreviewKind,
  JOB_KIND_OF,
  LIVE_STATES,
  NOT_DERIVABLE_MESSAGE,
  NOT_FOUND_MESSAGE,
  STATUS_OF,
  slicerSendOptions,
  stateSet,
  TOO_LARGE,
  WRONG_TYPE_MESSAGE,
} from "./kinds.js";
import type { PictureRecorder } from "./picture-recorder.js";
import type { DerivedRecord } from "./record.js";
import type { RenderRecorder } from "./render-recorder.js";

export function createQueueing(
  ctx: DerivedContext,
  pictures: PictureRecorder,
  renders: RenderRecorder,
  record: DerivedRecord,
) {
  const { db, store, deps, repos, convertExpiry, retry, deleteQuietly, jobsOfFile, lockModel } =
    ctx;
  const { recomputePreview } = pictures;
  const { lockedRenders, previousSentence } = renders;
  const { commitQueueFailed } = record;

  /**
   * Queues a render or mesh of the file's current source and marks it
   * pending. The status and the job are written in one transaction, so a
   * crash cannot leave the file pending with no job.
   */
  async function queueFor(fileId: string, kind: DerivableKind): Promise<string> {
    return (await queueJob(fileId, kind)) as string;
  }

  /**
   * queueFor's work. With requeue (requeueSandboxOff), the file's row is
   * locked first and the file is queued only if it still holds one of the
   * exact messages in requeue and has no live job; otherwise nothing is
   * queued and null is returned.
   */
  async function queueJob(
    fileId: string,
    kind: DerivableKind,
    requeue?: readonly string[],
  ): Promise<string | null> {
    const file = isUuid(fileId) ? await repos.files.get(fileId) : undefined;
    if (file === undefined || (await repos.models.get(file.modelId)) === undefined) {
      throw new DerivedError("not_found", NOT_FOUND_MESSAGE);
    }
    if (file.kind !== kind) throw new DerivedError("not_derivable", NOT_DERIVABLE_MESSAGE);
    const job: DerivedJob = {
      kind: JOB_KIND_OF[kind],
      fileId: file.id,
      sourceBlobId: file.blobId,
      ...(requeue === undefined ? {} : { requeue: true }),
    };
    const expiry = await convertExpiry(job.kind);
    try {
      return await db.transaction().execute(async (trx) => {
        if (requeue !== undefined) {
          // The model lock first, the order lockFor and a purge take locks
          // in: a model trashed or being purged since the check gets nothing.
          if (!(await lockModel(trx, file.modelId, true))) return null;
          const locked = await trx
            .selectFrom("files")
            .select(["derivedStatus", "derivedMessage", "blobId"])
            .where("id", "=", file.id)
            .forUpdate()
            .executeTakeFirst();
          if (
            locked === undefined ||
            locked.derivedStatus !== "failed" ||
            locked.blobId !== file.blobId ||
            locked.derivedMessage === null ||
            !requeue.includes(locked.derivedMessage)
          ) {
            return null;
          }
          if ((await jobsOfFile(trx, file.id)).some((j) => LIVE_STATES.has(j.state))) return null;
        }
        // A file that still shows renders of an earlier source keeps saying
        // so while it is pending (issue #146).
        const row = await lockedRenders(trx, file.id);
        const message = row === undefined ? null : await previousSentence(trx, row, job.kind);
        // A render or a mesh is marked pending here; a picture's status
        // follows from the job just queued (recomputePreview).
        await trx
          .updateTable("files")
          .set({
            ...(isPreviewKind(job.kind) ? {} : stateSet(STATUS_OF[job.kind], "pending", message)),
            updatedAt: sql<Date>`now()`,
          })
          .where("id", "=", file.id)
          .execute();
        const id = await deps.queue.send(
          QUEUE.slicer,
          job,
          slicerSendOptions(job.kind, { ...retry, db: bossDb(trx) }, expiry),
        );
        if (id === null) throw new Error("pg-boss created no job");
        await recomputePreview(trx, file.id);
        return id;
      });
    } catch (error) {
      // The queueing error is the one rethrown. If the database is what
      // failed, this write fails too and the file keeps derived_status null
      // with no job; the render check (checkRenders) queues it later. A
      // requeue never writes the failure: the file keeps the sentence it was
      // chosen for, and the next run tries it again.
      if (requeue === undefined) {
        await commitQueueFailed(file.id, job.kind).catch((statusError) => {
          console.error(
            `derived: file ${file.id} left for the render check: ${describe(statusError)}`,
          );
        });
      }
      throw error;
    }
  }

  /** Queues the OpenSCAD render (STL and PNG) of a .scad file; returns the job id. */
  function renderScad(fileId: string): Promise<string> {
    return queueFor(fileId, "scad");
  }

  /** Queues the GLB mesh of a STEP file; returns the job id. */
  function convertStep(fileId: string): Promise<string> {
    return queueFor(fileId, "step");
  }

  /** Queues the preview picture of an STL file (issue #316); returns the job id. */
  function renderStl(fileId: string): Promise<string> {
    return queueFor(fileId, "stl");
  }

  /**
   * Ingest's afterCommit: queues the render of a .scad, the mesh of a STEP
   * file or the preview of an STL whose row has committed. It never throws:
   * the upload is stored whatever happens here, and a job that cannot be
   * queued leaves the file failed with DERIVED_MESSAGES.queueFailed, or,
   * when the database cannot take even that, with derived_status null for
   * the render check (a .scad or STEP file) or the preview backfill (an
   * STL) to queue.
   */
  async function afterUpload(stored: StoredFile): Promise<void> {
    if (!hasDerived(stored.kind)) return;
    try {
      await queueFor(stored.fileId, stored.kind);
    } catch (error) {
      console.error(`derived: could not queue file ${stored.fileId}: ${describe(error)}`);
    }
  }

  /**
   * Replaces a .scad, STEP or STL file's source with the file at tmpPath,
   * which must be of the same kind and, for a .scad or STEP file, within the
   * renderer's limit, and queues its render. The file keeps its previous
   * source and renders until the new renders are stored (runJob). The file
   * at tmpPath is left for its owner to delete.
   */
  async function replaceFile(
    fileId: string,
    tmpPath: string,
  ): Promise<{ fileId: string; sourceBlobId: string }> {
    const file = isUuid(fileId) ? await repos.files.get(fileId) : undefined;
    if (file === undefined || (await repos.models.get(file.modelId)) === undefined) {
      throw new DerivedError("not_found", NOT_FOUND_MESSAGE);
    }
    const kind = file.kind;
    if (!hasDerived(kind)) throw new DerivedError("not_derivable", NOT_DERIVABLE_MESSAGE);
    const { size } = await stat(tmpPath);
    if (detectKind(file.originalName, await readFirstBytes(tmpPath), size) !== kind) {
      throw new DerivedError("wrong_type", WRONG_TYPE_MESSAGE[kind]);
    }
    // One the renderer would refuse could never render, so it is refused
    // here, before anything is stored. An STL has no such limit (TOO_LARGE).
    const tooLarge = TOO_LARGE[kind];
    if (tooLarge !== undefined && size > tooLarge.limit) {
      throw new DerivedError("too_large", tooLarge.message);
    }

    const blobId = uuidv7();
    const key = blobKey(file.modelId, blobId);
    const contentType = CONTENT_TYPES[kind];
    let stored: { sha256: Buffer; size: number };
    try {
      stored = await store.putBlob(createReadStream(tmpPath), { key, size, contentType });
    } catch (error) {
      if (error instanceof StoreUnavailable) {
        throw new DerivedError("storage_unavailable", STORAGE_UNAVAILABLE_MESSAGE);
      }
      throw error;
    }

    // The staged source's row, the file marked pending, and its job, in one
    // transaction.
    const expiry = await convertExpiry(JOB_KIND_OF[kind]);
    const stage = async (trx: Transaction<DB>): Promise<void> => {
      const live = await trx
        .selectFrom("models")
        .select("id")
        .where("id", "=", file.modelId)
        .where("trashedAt", "is", null)
        .where("purgeStartedAt", "is", null)
        .forShare()
        .executeTakeFirst();
      if (live === undefined) throw new DerivedError("not_found", NOT_FOUND_MESSAGE);
      const r = createRepos(trx);
      await r.blobs.insertPending({
        id: blobId,
        modelId: file.modelId,
        kind: "source",
        contentType,
        size,
      });
      await r.blobs.markStored(blobId, stored);
      const job: DerivedJob = { kind: JOB_KIND_OF[kind], fileId: file.id, sourceBlobId: blobId };
      // The file keeps its source and renders until the replacement renders,
      // so renders of an earlier source keep their sentence (issue #146).
      const row = await lockedRenders(trx, file.id);
      const message = row === undefined ? null : await previousSentence(trx, row, job.kind);
      // A replacement not yet saved changes nothing about the current
      // source's picture (issue #389), so a picture job marks nothing here;
      // a render or a mesh is marked pending as before.
      await trx
        .updateTable("files")
        .set({
          ...(isPreviewKind(job.kind) ? {} : stateSet(STATUS_OF[job.kind], "pending", message)),
          updatedAt: sql<Date>`now()`,
        })
        .where("id", "=", file.id)
        .execute();
      const id = await deps.queue.send(
        QUEUE.slicer,
        job,
        slicerSendOptions(job.kind, { ...retry, db: bossDb(trx) }, expiry),
      );
      if (id === null) throw new Error("pg-boss created no job");
      await recomputePreview(trx, file.id);
    };

    // Set when the transaction's own work threw, so it rolled back and
    // nothing in it committed.
    let rolledBack = false;
    try {
      await db.transaction().execute(async (trx) => {
        try {
          await stage(trx);
        } catch (error) {
          rolledBack = true;
          throw error;
        }
      });
    } catch (error) {
      // Refused or failed inside the transaction, so nothing committed and
      // the object can go. A failed commit may have committed: the object is
      // kept, and if no row points at it the orphan sweep removes it.
      if (rolledBack) await deleteQuietly([key]);
      throw error;
    }
    return { fileId: file.id, sourceBlobId: blobId };
  }

  return { queueJob, renderScad, convertStep, renderStl, afterUpload, replaceFile };
}

export type Queueing = ReturnType<typeof createQueueing>;
