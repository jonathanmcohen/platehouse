// The preview backfill and the sandbox requeue: the maintenance jobs that queue
// pictures for files stored before previews existed and queue again the renders
// the slicer refused because its sandbox was off.
// See README.md in this folder for the design: the preview backfill.
import { sql } from "kysely";
import type { FileKind } from "../db/types.js";
import { bossDb } from "../jobs/boss.js";
import { MAINTENANCE_TASKS, QUEUE } from "../jobs/queues.js";
import {
  DERIVED_MESSAGES,
  LEGACY_SANDBOX_OFF_KERNEL,
  PREVIOUS_RENDERS_SENTENCE,
} from "./client.js";
import { type DerivedContext, describe } from "./context.js";
import {
  BACKFILL_BATCH,
  BACKFILL_LOCK_KEY,
  DERIVED_KINDS,
  type DerivableKind,
  type DerivedJob,
  LIVE_STATES,
  RENDER_CHECK_GRACE_MS,
} from "./kinds.js";
import { PREVIEW_RETRIED, PREVIEW_SANDBOX_OFF } from "./picture.js";
import type { PictureRecorder } from "./picture-recorder.js";
import type { Queueing } from "./queueing.js";

/** What one run of the preview backfill did (issue #316). */
export interface BackfillResult {
  /** The STL and STEP files it queued a preview for. */
  queued: string[];
}

export function createBackfill(ctx: DerivedContext, pictures: PictureRecorder, queueing: Queueing) {
  const { db, deps, retry, jobsOfFile, lockModel } = ctx;
  const { recomputePreview } = pictures;
  const { queueJob } = queueing;

  /**
   * The files the preview backfill takes, oldest first: an STL with no render
   * status (stored before previews existed, or one whose upload could not
   * queue its preview), and a STEP file whose mesh is stored and of its
   * current source, which has no preview, and whose conversion is settled:
   * ok, or failed once a replacement was dropped (PR #363 review: a mesh
   * that committed while a newer replacement was queued queues no picture,
   * and when that replacement then ends in commitSlicerError the file keeps
   * that mesh, derived_status 'failed' and no picture, and nothing else
   * would queue it). Never while pending: a conversion is queued or
   * running, whose own commit queues the picture, and queueBackfill would
   * refuse the file for its live job anyway. Each in a
   * live model, written before cutoff (so an upload's own afterUpload has had
   * its turn). An STL or such a STEP file whose preview failed with one of
   * a PREVIEW_RETRIED reason code (a slicer or a store that stayed down, or a
   * job that could not be queued) is taken again too, once that failure was
   * written before cutoff, so an outage, or a slicer image older than the
   * app, does not leave it with no picture for good. A picture the slicer
   * refused because its sandbox is off (PREVIEW_SANDBOX_OFF) is taken the
   * same way, but only while sandboxOn says the slicer reports its sandbox
   * on, so nothing is queued to be refused again. The same test is made
   * again, holding the row's lock, before a file is queued, and the two must
   * agree, or a file the second test refuses would be picked every run and
   * hold a batch's place.
   */
  function backfillCandidates(cutoff: Date, sandboxOn: boolean) {
    // The picture's own status (issues #380 and #389): none, which is
    // exactly "no picture of the current source and nothing pending or
    // failed", or a failure that is tried again. A STEP file's mesh must be
    // stored and of its current source, and its conversion settled (ok, or
    // failed after a dropped replacement); the EXISTS test, not the status,
    // is what says the mesh is of the current source.
    const retried = sql`(f.preview_status = 'failed'
           and f.preview_failure_reason = any(${sandboxOn ? [...PREVIEW_RETRIED, ...PREVIEW_SANDBOX_OFF] : PREVIEW_RETRIED}::text[])
           and f.updated_at < ${cutoff})`;
    const noPicture = sql`(f.preview_status is null or ${retried})`;
    return sql`
      select f.id, f.model_id as "modelId", f.kind, f.blob_id as "blobId",
             f.created_at as "createdAt"
        from files f
        join models m on m.id = f.model_id
       where m.trashed_at is null and m.purge_started_at is null
         and f.created_at < ${cutoff}
         and (
           (f.kind = 'stl' and ${noPicture})
           or (f.kind = 'step' and f.derived_status in ('ok', 'failed') and ${noPicture}
               and exists (
                 select 1 from blobs mb, blobs sb
                  where mb.id = f.mesh_blob_id and mb.kind = 'mesh_glb'
                    and mb.state = 'stored' and mb.model_id = f.model_id
                    and sb.id = f.blob_id and mb.created_at >= sb.created_at))
         )
    `;
  }

  /**
   * Queues one file's preview for the backfill, with its status, in one
   * transaction, once its row (locked) still passes backfillCandidates and
   * no job of the file is queued or running. Returns whether it queued one.
   */
  async function queueBackfill(
    fileId: string,
    modelId: string,
    cutoff: Date,
    sandboxOn: boolean,
  ): Promise<boolean> {
    return db.transaction().execute(async (trx) => {
      if (!(await lockModel(trx, modelId, true))) return false;
      const locked = await trx
        .selectFrom("files")
        .select("id")
        .where("id", "=", fileId)
        .forUpdate()
        .executeTakeFirst();
      if (locked === undefined) return false;
      const { rows } = await sql<{ id: string; kind: FileKind; blobId: string }>`
        select c.id, c.kind, c."blobId" from (${backfillCandidates(cutoff, sandboxOn)}) c
         where c.id = ${fileId}
      `.execute(trx.withoutPlugins());
      const row = rows[0];
      if (row === undefined) return false;
      if ((await jobsOfFile(trx, row.id)).some((j) => LIVE_STATES.has(j.state))) return false;
      const job: DerivedJob = {
        kind: row.kind === "stl" ? DERIVED_KINDS.renderStl : DERIVED_KINDS.previewStep,
        fileId: row.id,
        sourceBlobId: row.blobId,
        backfill: true,
      };
      const id = await deps.queue.send(QUEUE.slicer, job, { ...retry, db: bossDb(trx) });
      if (id === null) throw new Error("pg-boss created no job");
      // Pending from now on, because of the job just queued.
      await trx
        .updateTable("files")
        .set({ updatedAt: sql<Date>`now()` })
        .where("id", "=", row.id)
        .execute();
      await recomputePreview(trx, row.id);
      return true;
    });
  }

  /**
   * The preview backfill (issue #316), a maintenance task run at startup and
   * every BACKFILL_PREVIEWS_CRON (jobs/queues.ts): STL and STEP files stored
   * before previews existed get one. A STEP file's preview is made from its
   * stored mesh, never by converting it again. It respects the slicer's one
   * job at a time: it queues at most one batch (backfillBatch, BACKFILL_BATCH
   * by default) of preview jobs on the singleton slicer queue, and nothing
   * while any job of an earlier batch is still waiting, so an upload or a
   * slice waits behind at most one batch. It is safe to run twice, at once
   * or later: each file is queued in a transaction holding its row, only
   * while it has no status (an STL) or no preview (a STEP file), or a
   * preview that failed with a PREVIEW_RETRIED reason code, and no job, and a
   * queued file is 'pending' from then on. Once every file has a preview or
   * a failure that is not retried, a run finds nothing and queues nothing.
   * The schedule is the backstop: a new batch is also sent as soon as one
   * finishes (nextBackfillBatch, issue #417), so the backfill does not wait
   * for the next scheduled run between batches.
   * A file that fails is logged and left for the next run; the others go on.
   */
  async function backfillPreviews(now: Date): Promise<BackfillResult> {
    // The lock is held by this transaction until the batch is queued (each
    // file's own transaction commits before it ends), and is released when
    // it ends. A run at the same moment does not wait: it skips, and the
    // next scheduled run (or nextBackfillBatch) picks the work up.
    return db.transaction().execute(async (lock) => {
      const got = await sql<{
        locked: boolean;
      }>`select pg_try_advisory_xact_lock(${BACKFILL_LOCK_KEY}::bigint) as locked`.execute(lock);
      if (got.rows[0]?.locked !== true) return { queued: [] };
      return backfillBatchLocked(now);
    });
  }

  /**
   * Issue #417: when a backfill picture is done and none is still queued,
   * sends a backfill-previews maintenance job at once, so the next batch
   * does not wait for the 5-minute schedule. The job runs backfillPreviews,
   * which takes BACKFILL_LOCK_KEY, or skips the run when another run holds
   * it, and queues nothing while a backfill job is queued, so one batch at a
   * time still holds and a duplicate is a no-op.
   */
  async function nextBackfillBatch(): Promise<void> {
    if (await backfillQueued()) return;
    await deps.queue.send(QUEUE.maintenance, { task: MAINTENANCE_TASKS.backfillPreviews });
  }

  /** Whether a backfill picture is still queued; one job is enough to tell. */
  async function backfillQueued(): Promise<boolean> {
    const waiting = await deps.queue.findJobs<DerivedJob>(QUEUE.slicer, {
      data: { backfill: true },
      queued: true,
      limit: 1,
    });
    return waiting.length > 0;
  }

  async function backfillBatchLocked(now: Date): Promise<BackfillResult> {
    const result: BackfillResult = { queued: [] };
    if (await backfillQueued()) return result;
    const cutoff = new Date(now.getTime() - RENDER_CHECK_GRACE_MS);
    const limit = deps.backfillBatch ?? BACKFILL_BATCH;
    const sandboxOn = (await deps.slicerState?.current())?.sandbox?.state === "on";
    const { rows } = await sql<{ id: string; modelId: string }>`
      select c.id, c."modelId" from (${backfillCandidates(cutoff, sandboxOn)}) c
       order by c."createdAt", c.id
       limit ${limit}
    `.execute(db.withoutPlugins());
    for (const f of rows) {
      try {
        if (await queueBackfill(f.id, f.modelId, cutoff, sandboxOn)) result.queued.push(f.id);
      } catch (error) {
        console.error(`preview backfill: file ${f.id} left for the next run: ${describe(error)}`);
      }
    }
    if (result.queued.length > 0) {
      console.info(`preview backfill: queued ${result.queued.length} preview(s)`);
    }
    return result;
  }

  /**
   * Queues again the renders and STEP conversions the slicer refused because
   * its sandbox was off, once its health says they can run: .scad files only
   * when the sandbox is on, STEP files also when it is off but the slicer
   * allows conversions without it. A slicer whose sandbox state is unknown
   * (no health answer, an older contract) or still being checked queues
   * nothing. At most one batch (backfillBatch, BACKFILL_BATCH by default) per
   * run, oldest first, each through queueFor, which marks the file pending,
   * so a second run finds nothing until a job is refused again, and a run
   * waits while any job of its last batch is still queued. Pictures
   * are the preview backfill's (backfillPreviews). Returns how many it queued.
   */
  async function requeueSandboxOff(_now: Date): Promise<number> {
    const sandbox = (await deps.slicerState?.current())?.sandbox ?? null;
    if (sandbox === null) return 0;
    const scad = sandbox.state === "on";
    const step = scad || (sandbox.state === "off" && sandbox.allowUnsandboxed);
    if (!scad && !step) return 0;
    // The exact forms commitSlicerError stores: the sentence alone, or after
    // the sentence saying the file still shows renders of an earlier source.
    // A program's own message, which a file can shape, never matches.
    const storedForms = (kind: "scad" | "step"): string[] => {
      const [kernel, check] =
        kind === "scad"
          ? [DERIVED_MESSAGES.sandboxOffKernel, DERIVED_MESSAGES.sandboxOffCheck]
          : [DERIVED_MESSAGES.convertSandboxOffKernel, DERIVED_MESSAGES.convertSandboxOffCheck];
      const lead = PREVIOUS_RENDERS_SENTENCE[kind];
      // 0.1.1's kernel sentence, which a server still running during the upgrade can write.
      const legacy = LEGACY_SANDBOX_OFF_KERNEL[kind];
      return [kernel, check, legacy, `${lead} ${kernel}`, `${lead} ${check}`, `${lead} ${legacy}`];
    };
    const wanted: ("scad" | "step")[] = [
      ...(scad ? (["scad"] as const) : []),
      ...(step ? (["step"] as const) : []),
    ];
    const waiting = await deps.queue.findJobs<DerivedJob>(QUEUE.slicer, {
      data: { requeue: true },
      queued: true,
    });
    if (waiting.length > 0) return 0;
    const kinds = wanted.map(
      (kind) => sql`(f.kind = ${kind} and f.derived_message in (${sql.join(storedForms(kind))}))`,
    );
    const { rows } = await sql<{ id: string; kind: DerivableKind }>`
      select f.id, f.kind
        from files f
        join models m on m.id = f.model_id
       where m.trashed_at is null and m.purge_started_at is null
         and f.derived_status = 'failed'
         and (${sql.join(kinds, sql` or `)})
       order by f.created_at, f.id
       limit ${deps.backfillBatch ?? BACKFILL_BATCH}
    `.execute(db.withoutPlugins());
    let queued = 0;
    for (const f of rows) {
      try {
        if ((await queueJob(f.id, f.kind, storedForms(f.kind as "scad" | "step"))) !== null) {
          queued += 1;
        }
      } catch (error) {
        console.error(`sandbox requeue: file ${f.id} left for the next run: ${describe(error)}`);
      }
    }
    if (queued > 0) console.info(`sandbox requeue: queued ${queued} file(s)`);
    return queued;
  }

  return { backfillPreviews, nextBackfillBatch, requeueSandboxOff };
}

export type Backfill = ReturnType<typeof createBackfill>;
