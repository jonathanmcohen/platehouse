// The render check: the maintenance job that queues files with no job, settles
// renders whose job was lost and deletes staged sources nothing names.
// See README.md in this folder for the design: the render check.
import { sql } from "kysely";
import { bossDb } from "../jobs/boss.js";
import { QUEUE } from "../jobs/queues.js";
import { DERIVED_MESSAGES } from "./client.js";
import { type DerivedContext, describe } from "./context.js";
import {
  DERIVED_KINDS,
  DERIVED_STATE,
  type DerivedJob,
  hasDerived,
  isPreviewKind,
  JOB_KIND_OF,
  LIVE_STATES,
  RENDER_CHECK_GRACE_MS,
  STATUS_OF,
  slicerSendOptions,
  stateSet,
} from "./kinds.js";
import type { PictureRecorder } from "./picture-recorder.js";
import type { RenderRecorder } from "./render-recorder.js";

/** What one run of the render check did. */
export interface RenderCheckResult {
  /** .scad and STEP files that had no status and no job, now queued (issue #91). */
  queued: string[];
  /** Pending files whose last job ended failed with no outcome, now failed (issue #90). */
  failed: string[];
  /** Staged replacement sources no file and no live job named, now deleted (issue #90). */
  discarded: string[];
}

export function createCheck(
  ctx: DerivedContext,
  pictures: PictureRecorder,
  renders: RenderRecorder,
) {
  const { db, store, deps, repos, convertExpiry, retry, jobsOfFile, lockModel } = ctx;
  const { recomputePreview, pictureFailure } = pictures;
  const { keepingPrevious } = renders;

  /**
   * Issue #91: queues a .scad or STEP file that still has derived_status null
   * and no queued or active job, with its status, in one transaction.
   * Returns whether it queued one.
   */
  async function queueUnqueued(fileId: string, modelId: string): Promise<boolean> {
    // Only a STEP file's job carries an expiry, so only it waits on health.
    const known = await repos.files.get(fileId);
    const expiry = await convertExpiry(
      known !== undefined && hasDerived(known.kind)
        ? JOB_KIND_OF[known.kind]
        : DERIVED_KINDS.renderScad,
    );
    return db.transaction().execute(async (trx) => {
      if (!(await lockModel(trx, modelId, true))) return false;
      const row = await trx
        .selectFrom("files")
        .select(["id", "kind", "blobId"])
        .where("id", "=", fileId)
        .where("derivedStatus", "is", null)
        .forUpdate()
        .executeTakeFirst();
      if (row === undefined || !hasDerived(row.kind)) return false;
      if ((await jobsOfFile(trx, row.id)).some((j) => LIVE_STATES.has(j.state))) return false;
      await trx
        .updateTable("files")
        .set({ derivedStatus: "pending", derivedMessage: null, updatedAt: sql<Date>`now()` })
        .where("id", "=", row.id)
        .execute();
      const job: DerivedJob = {
        kind: JOB_KIND_OF[row.kind],
        fileId: row.id,
        sourceBlobId: row.blobId,
      };
      const id = await deps.queue.send(
        QUEUE.slicer,
        job,
        slicerSendOptions(job.kind, { ...retry, db: bossDb(trx) }, expiry),
      );
      if (id === null) throw new Error("pg-boss created no job");
      return true;
    });
  }

  /**
   * Issue #90: a file whose render or mesh is still 'pending' with no queued
   * or active job of the kinds that write derived_status, and whose newest
   * such job ended failed: its last attempt died before it recorded an
   * outcome. It is marked failed and not queued again, so a file that kills
   * the slicer cannot loop. When the renders it keeps are from an earlier
   * source than its own, the message starts with the sentence saying so
   * (keepingPrevious; issue #104). A picture is settleLostPicture's. Returns
   * whether it marked one.
   */
  async function settleLost(fileId: string, modelId: string): Promise<boolean> {
    return db.transaction().execute(async (trx) => {
      if (!(await lockModel(trx, modelId, false))) return false;
      const row = await trx
        .selectFrom("files")
        .select(["id", "blobId", "kind", "renderStlBlobId", "renderPngBlobId", "meshBlobId"])
        .where("id", "=", fileId)
        .where("derivedStatus", "=", "pending")
        .forUpdate()
        .executeTakeFirst();
      if (row === undefined) return false;
      // Only the jobs that write derived_status (issue #380): a STEP file's
      // picture job says nothing about its mesh.
      const jobs = (await jobsOfFile(trx, row.id)).filter((j) => {
        const kind = j.data?.kind;
        return Object.hasOwn(STATUS_OF, kind) && STATUS_OF[kind] === DERIVED_STATE;
      });
      if (jobs.some((j) => LIVE_STATES.has(j.state))) return false;
      const last = jobs.at(-1);
      if (last === undefined || last.state !== "failed") return false;
      const replacing = last.data?.sourceBlobId !== row.blobId;
      const lost = replacing ? DERIVED_MESSAGES.replaceLost : DERIVED_MESSAGES.renderLost;
      await trx
        .updateTable("files")
        .set({
          ...stateSet(
            DERIVED_STATE,
            "failed",
            await keepingPrevious(trx, row, last.data.kind, lost),
          ),
          updatedAt: sql<Date>`now()`,
        })
        .where("id", "=", row.id)
        .execute();
      await recomputePreview(trx, row.id);
      return true;
    });
  }

  /**
   * Issue #389: a picture still 'pending' when no picture job for the file's
   * current source is queued or running. Its status is worked out again
   * from the facts (recomputePreview), after one more fact is recorded when
   * the newest picture job for the current source ended failed: its last
   * attempt died before it recorded an outcome, which is how a file that
   * crashes or hangs the slicer ends, so it is a failed attempt with
   * DERIVED_MESSAGES.renderLost, which the backfill does not queue again
   * (issue #90). A picture job for a replacement that is not saved says
   * nothing about the current source, so it records nothing. Returns
   * whether the status changed.
   */
  async function settleLostPicture(fileId: string, modelId: string): Promise<boolean> {
    return db.transaction().execute(async (trx) => {
      if (!(await lockModel(trx, modelId, false))) return false;
      const row = await trx
        .selectFrom("files")
        .select(["id", "blobId"])
        .where("id", "=", fileId)
        .where("previewStatus", "=", "pending")
        .forUpdate()
        .executeTakeFirst();
      if (row === undefined) return false;
      const ofSource = (await jobsOfFile(trx, row.id)).filter(
        (j) => isPreviewKind(j.data?.kind) && j.data?.sourceBlobId === row.blobId,
      );
      if (ofSource.some((j) => LIVE_STATES.has(j.state))) return false;
      if (ofSource.at(-1)?.state === "failed") {
        await trx
          .updateTable("files")
          .set({
            ...pictureFailure(row.blobId, "lost", DERIVED_MESSAGES.renderLost),
            updatedAt: sql<Date>`now()`,
          })
          .where("id", "=", row.id)
          .execute();
      }
      await recomputePreview(trx, row.id);
      const after = await trx
        .selectFrom("files")
        .select("previewStatus")
        .where("id", "=", row.id)
        .executeTakeFirstOrThrow();
      return after.previewStatus !== "pending";
    });
  }

  /**
   * Issue #90: deletes a staged replacement source (kind 'source', state
   * 'stored') that no file points at and no queued or active job names: its
   * object first, then its row, with the row locked throughout. A store
   * that fails leaves the row, so the next run tries again; an object
   * already gone is not an error. Returns whether it deleted one.
   */
  async function discardLost(blobId: string, modelId: string): Promise<boolean> {
    return db.transaction().execute(async (trx) => {
      if (!(await lockModel(trx, modelId, false))) return false;
      const blob = await trx
        .selectFrom("blobs")
        .select(["id", "key"])
        .where("id", "=", blobId)
        .where("kind", "=", "source")
        .where("state", "=", "stored")
        .forUpdate()
        .executeTakeFirst();
      if (blob === undefined) return false;
      const { rows } = await sql<{ used: boolean }>`
        select exists (
          select 1 from files f
           where f.blob_id = ${blob.id} or f.render_stl_blob_id = ${blob.id}
              or f.render_png_blob_id = ${blob.id} or f.mesh_blob_id = ${blob.id}
        ) as used
      `.execute(trx);
      if (rows[0]?.used !== false) return false;
      const jobs = await deps.queue.findJobs<DerivedJob>(QUEUE.slicer, {
        data: { sourceBlobId: blob.id },
        db: bossDb(trx),
      });
      if (jobs.some((j) => LIVE_STATES.has(j.state))) return false;
      await store.deleteBlobs([blob.key]);
      await trx.deleteFrom("blobs").where("id", "=", blob.id).execute();
      return true;
    });
  }

  /**
   * The render check (issues #90 and #91), a maintenance-queue job run every
   * CHECK_RENDERS_CRON. It acts only on files and staged sources written
   * more than RENDER_CHECK_GRACE_MS before now, and each step re-checks, in
   * a transaction holding the row's lock, that no queued or active job owns
   * what it changes:
   * - a .scad or STEP file in a live model with derived_status null and no
   *   job is queued (a database failure right after ingest committed);
   * - a pending render or mesh whose newest job ended failed is marked
   *   failed with DERIVED_MESSAGES.renderLost (replaceLost for a
   *   replacement), and is not queued again;
   * - a pending picture with no picture job for the current source queued
   *   or running is worked out again from the facts, with a died job for
   *   the current source recorded as a failed attempt (settleLostPicture);
   * - a staged replacement source no file points at and no live job names
   *   is deleted, object first, then row.
   * One item that fails is logged and left for the next run; the others go
   * on. A second run finds nothing to do.
   */
  async function checkRenders(now: Date): Promise<RenderCheckResult> {
    const cutoff = new Date(now.getTime() - RENDER_CHECK_GRACE_MS);
    const result: RenderCheckResult = { queued: [], failed: [], discarded: [] };
    const attempt = async (
      what: string,
      step: () => Promise<boolean>,
      into: string[],
      id: string,
    ) => {
      try {
        if (await step()) into.push(id);
      } catch (error) {
        console.error(`render check: ${what} ${id} left for the next run: ${describe(error)}`);
      }
    };

    // Not an STL: one with no status is the preview backfill's, which
    // queues it in batches (backfillPreviews), since every STL stored before
    // previews existed has no status either.
    const unqueued = await db
      .selectFrom("files as f")
      .innerJoin("models as m", "m.id", "f.modelId")
      .select(["f.id", "f.modelId"])
      .where("f.kind", "in", ["scad", "step"])
      .where("f.derivedStatus", "is", null)
      .where("f.createdAt", "<", cutoff)
      .where("m.trashedAt", "is", null)
      .where("m.purgeStartedAt", "is", null)
      .orderBy("f.createdAt")
      .execute();
    for (const f of unqueued) {
      await attempt("file", () => queueUnqueued(f.id, f.modelId), result.queued, f.id);
    }

    // A render or a mesh left pending by a job that died (issue #90), and a
    // picture left pending with no live job for its current source (each
    // pair of status columns on its own, issues #380 and #389).
    const pendingOn = (status: "derivedStatus" | "previewStatus") =>
      db
        .selectFrom("files as f")
        .innerJoin("models as m", "m.id", "f.modelId")
        .select(["f.id", "f.modelId"])
        .where(`f.${status}`, "=", "pending")
        .where("f.updatedAt", "<", cutoff)
        .where("m.purgeStartedAt", "is", null)
        .orderBy("f.updatedAt")
        .execute();
    for (const f of await pendingOn("derivedStatus")) {
      await attempt("file", () => settleLost(f.id, f.modelId), result.failed, f.id);
    }
    const pictures: string[] = [];
    for (const f of await pendingOn("previewStatus")) {
      await attempt("picture", () => settleLostPicture(f.id, f.modelId), pictures, f.id);
    }
    if (pictures.length > 0) {
      console.info(
        `render check: settled ${pictures.length} preview picture(s) left pending with no live job`,
      );
    }

    const { rows: staged } = await sql<{ id: string; modelId: string }>`
      select b.id, b.model_id as "modelId"
        from blobs b
        join models m on m.id = b.model_id
       where b.kind = 'source' and b.state = 'stored'
         and b.created_at < ${cutoff}
         and m.purge_started_at is null
         and not exists (
           select 1 from files f
            where f.blob_id = b.id or f.render_stl_blob_id = b.id
               or f.render_png_blob_id = b.id or f.mesh_blob_id = b.id)
       order by b.created_at
    `.execute(db.withoutPlugins());
    for (const b of staged) {
      await attempt("staged source", () => discardLost(b.id, b.modelId), result.discarded, b.id);
    }

    const { queued, failed, discarded } = result;
    if (queued.length + failed.length + discarded.length > 0) {
      console.info(
        `render check: queued ${queued.length} file(s) that had no render job, marked ` +
          `${failed.length} render(s) that did not finish failed, removed ` +
          `${discarded.length} staged source(s)`,
      );
    }
    return result;
  }

  return { checkRenders };
}
