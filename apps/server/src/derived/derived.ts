// The derived renders' entry: createDerived, the job handlers and the public
// exports of the OpenSCAD, STEP and STL renders.
// See README.md in this folder for the design and its history.
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "kysely";
import { isUuid, uuidv7 } from "../db/ids.js";
import type { Blob, FileKind } from "../db/types.js";
import { convertExpireSeconds } from "../estimates/slicer-state.js";
import { bossDb } from "../jobs/boss.js";
import { MAINTENANCE_TASKS, QUEUE, type SlicerJobHandlers } from "../jobs/queues.js";
import { createCheck } from "./check.js";
import {
  DERIVED_MESSAGES,
  isRetryable,
  LEGACY_SANDBOX_OFF_KERNEL,
  PREVIOUS_RENDERS_SENTENCE,
  RenderFailed,
  type RenderOutput,
  replaceSandboxMessage,
  SandboxOff,
  SlicerFault,
  sandboxMessage,
  TempFileError,
} from "./client.js";
import { createDerivedContext, type DerivedDeps, describe } from "./context.js";
import {
  BACKFILL_BATCH,
  BACKFILL_LOCK_KEY,
  DERIVED_KINDS,
  type DerivableKind,
  type DerivedJob,
  type DerivedOutcome,
  FILE_KIND_OF,
  isPreviewKind,
  LIVE_STATES,
  OUTAGES,
  type Outage,
  outageOf,
  RENDER_CHECK_GRACE_MS,
  SANDBOX_KIND,
  SLICER_DOWN_LIMIT_MS,
  SLICER_DOWN_MAX_WAIT_SECONDS,
  Superseded,
  slicerSendOptions,
  storeRefusalOf,
} from "./kinds.js";
import { PREVIEW_RETRIED, PREVIEW_SANDBOX_OFF } from "./picture.js";
import { createPictureRecorder } from "./picture-recorder.js";
import { meshPreviewOutputs, stlPreviewOutputs } from "./preview.js";
import { createQueueing } from "./queueing.js";
import { createRecord } from "./record.js";
import { createRenderRecorder } from "./render-recorder.js";
import { renderScadOutputs } from "./scad.js";
import { convertStepOutputs } from "./step.js";

export type { RenderCheckResult } from "./check.js";
export { DERIVED_MESSAGES } from "./client.js";
export type { DerivedDeps, DerivedStore } from "./context.js";
export {
  BACKFILL_BATCH,
  BACKFILL_LOCK_KEY,
  CHECK_RENDERS_CRON,
  convertExpiryFor,
  DERIVED_KINDS,
  DerivedError,
  type DerivedErrorCode,
  type DerivedJob,
  type DerivedKind,
  type DerivedOutcome,
  type DerivedStatus,
  hasDerived,
  RENDER_CHECK_GRACE_MS,
  renderTarget,
  SLICER_DOWN_LIMIT_MS,
  SLICER_DOWN_MAX_WAIT_SECONDS,
  slicerSendOptions,
  slicerTarget,
  storeRefusalOf,
} from "./kinds.js";

/** What one run of the preview backfill did (issue #316). */
export interface BackfillResult {
  /** The STL and STEP files it queued a preview for. */
  queued: string[];
}

export function createDerived(deps: DerivedDeps) {
  const ctx = createDerivedContext(deps);
  const {
    db,
    store,
    repos,
    targetFor,
    convertExpiry,
    retry,
    clock,
    gate,
    tmpDir,
    staying,
    discardStaged,
    readAll,
    jobsOfFile,
    lockModel,
    newerThan,
  } = ctx;
  const pictures = createPictureRecorder(ctx);
  const { recomputePreview } = pictures;
  const renders = createRenderRecorder(ctx);
  const record = createRecord(ctx, pictures, renders);
  const { commitOutputs, commitRenderError, commitSlicerError } = record;
  const queueing = createQueueing(ctx, pictures, renders, record);
  const { queueJob, renderScad, convertStep, renderStl, afterUpload, replaceFile } = queueing;
  const { checkRenders } = createCheck(ctx, pictures, renders);

  /** The job's slicer-down deadline in ms, or undefined when it has none (or none readable). */
  function deadlineOf(job: DerivedJob): number | undefined {
    const at = job.waitDeadline === undefined ? Number.NaN : Date.parse(job.waitDeadline);
    return Number.isFinite(at) ? at : undefined;
  }

  /** Whether the job has waited for a slicer that is down past its deadline. */
  function pastDeadline(job: DerivedJob): boolean {
    const deadline = deadlineOf(job);
    return deadline !== undefined && clock().getTime() > deadline;
  }

  /**
   * Sends the job again, to start after a wait, for a slicer (SlicerDown) or
   * a store (StoreUnavailable) that was down, and returns the outcome that
   * completes this one. The new job has the retries this one had left, so a
   * wait never hands a job a fresh set, and the same deadline (set now, on
   * the first wait).
   */
  async function waitOut(
    job: DerivedJob,
    attempt: { retryCount: number; retryLimit: number },
    outage: Outage,
    error: unknown,
  ): Promise<DerivedOutcome> {
    const waits = job.waits ?? 0;
    const startAfter = Math.min(retry.retryDelay * 2 ** waits, SLICER_DOWN_MAX_WAIT_SECONDS);
    const waitDeadline = new Date(
      deadlineOf(job) ?? clock().getTime() + SLICER_DOWN_LIMIT_MS,
    ).toISOString();
    const next: DerivedJob = { ...job, waits: waits + 1, waitDeadline };
    const id = await deps.queue.send(
      QUEUE.slicer,
      next,
      slicerSendOptions(
        next.kind,
        {
          ...retry,
          retryLimit: Math.max(0, attempt.retryLimit - attempt.retryCount),
          startAfter,
        },
        await convertExpiry(next.kind),
      ),
    );
    if (id === null) throw new Error("pg-boss created no job");
    console.warn(
      `derived: file ${job.fileId} waits for the ${outage}, asking again in ${startAfter} s: ${describe(error)}`,
    );
    return { status: "requeued", reason: OUTAGES[outage].reason };
  }

  /**
   * Runs one render or mesh job (the slicer queue's worker calls this).
   * Throws only to have pg-boss retry: before the last attempt, on a 409
   * busy, a lost connection, a store refusal that may pass (a 5xx, or a
   * throttled or timed-out request) or a preview picture's temp folder
   * that could not be written (TempFileError); or on an unexpected error
   * (a render's or a conversion's TempFileError among them), on any
   * attempt, with nothing recorded (the render check settles the file if
   * the last attempt fails that way). A slicer or a store that is down
   * sends the job again instead (waitOut).
   */
  async function runJob(
    job: DerivedJob,
    attempt: {
      retryCount: number;
      retryLimit: number;
      jobId?: string;
      expireInSeconds?: number;
      priority?: number;
    },
  ): Promise<DerivedOutcome> {
    const outcome = await runJobOnce(job, attempt);
    // Returned, not thrown: the picture's transaction has committed.
    if (job.backfill === true && isPreviewKind(job.kind)) {
      try {
        await nextBackfillBatch();
      } catch (error) {
        console.error(`preview backfill: next batch not sent: ${describe(error)}`);
      }
    }
    return outcome;
  }

  async function runJobOnce(
    job: DerivedJob,
    attempt: {
      retryCount: number;
      retryLimit: number;
      jobId?: string;
      expireInSeconds?: number;
      priority?: number;
    },
  ): Promise<DerivedOutcome> {
    const selfJobId = attempt.jobId;
    const kind = Object.hasOwn(FILE_KIND_OF, job.kind) ? FILE_KIND_OF[job.kind] : undefined;
    const file = isUuid(job.fileId) ? await repos.files.get(job.fileId) : undefined;
    const source = isUuid(job.sourceBlobId) ? await repos.blobs.get(job.sourceBlobId) : undefined;
    if (kind === undefined || file === undefined || file.kind !== kind) {
      return { status: "skipped", reason: "stale" };
    }
    // A picture job with nothing to do still finishes: its file's picture
    // status is worked out again without it, so a job for the current
    // source that found its mesh gone never leaves 'pending' behind.
    const staleOut = async (): Promise<DerivedOutcome> => {
      if (isPreviewKind(job.kind)) {
        await db.transaction().execute((trx) => recomputePreview(trx, file.id, selfJobId));
      }
      return { status: "skipped", reason: "stale" };
    };
    if (
      source === undefined ||
      source.kind !== "source" ||
      source.state !== "stored" ||
      source.modelId !== file.modelId
    ) {
      return staleOut();
    }
    // A STEP file's preview is made from the mesh stored for the source it
    // names, which must still be the file's: a replacement converted since
    // queues the preview of its own mesh, and this job has nothing to do.
    let mesh: Blob | undefined;
    if (job.kind === DERIVED_KINDS.previewStep) {
      if (file.blobId !== source.id || file.meshBlobId === null) return staleOut();
      mesh = await repos.blobs.get(file.meshBlobId);
      if (
        mesh === undefined ||
        mesh.kind !== "mesh_glb" ||
        mesh.state !== "stored" ||
        mesh.modelId !== file.modelId ||
        mesh.createdAt.getTime() < source.createdAt.getTime()
      ) {
        return staleOut();
      }
    }
    const meshId = mesh?.id;
    const replacing = file.blobId !== source.id;
    // A replacement older than the file's current source was overtaken by a
    // newer one that has landed already.
    if (replacing && !(await newerThan(source.id, file.blobId))) {
      await discardStaged(source.id);
      return staleOut();
    }

    // A conversion queued under shorter limits than the slicer has now would
    // be expired by pg-boss while it is still at work: send it again, with
    // the expiry the limits need, before anything is called or written.
    if (job.kind === DERIVED_KINDS.convertStep && deps.slicerState !== undefined) {
      const needed = convertExpireSeconds((await deps.slicerState.current()).timeouts);
      if (attempt.expireInSeconds !== undefined && needed > attempt.expireInSeconds) {
        const id = await deps.queue.send(
          QUEUE.slicer,
          job,
          slicerSendOptions(
            job.kind,
            {
              ...retry,
              retryLimit: Math.max(0, attempt.retryLimit - attempt.retryCount),
              ...(attempt.priority === undefined ? {} : { priority: attempt.priority }),
            },
            needed,
          ),
        );
        if (id === null) throw new Error("pg-boss created no job");
        console.warn(
          `derived: file ${job.fileId} sent again with a ${needed} s expiry for the slicer's limits`,
        );
        return { status: "requeued", reason: "expiry_raised" };
      }
    }

    // The job's own temp folder: every slicer answer is streamed to a file
    // here under its cap (client.ts, postRender) and stored from it, so no
    // answer is held in memory. It is removed when the job ends, however it
    // ends. One that cannot be made is a TempFileError (issue #415), which
    // the catch below decides like any other failure of the job.
    let dir: string | undefined;
    try {
      dir = await mkdtemp(join(tmpDir, "render-")).catch((error: unknown) => {
        throw new TempFileError(error);
      });
      const size = source.size ?? 0;
      const target = await targetFor(job.kind);
      let outputs: RenderOutput[];
      switch (job.kind) {
        case DERIVED_KINDS.renderScad:
          outputs = await renderScadOutputs(target, size, () => readAll(source.key), dir);
          break;
        case DERIVED_KINDS.convertStep:
          outputs = await convertStepOutputs(
            target,
            () => store.getBlobStream(source.key),
            size,
            dir,
          );
          break;
        case DERIVED_KINDS.renderStl:
          outputs = await stlPreviewOutputs(
            target,
            () => store.getBlobStream(source.key),
            size,
            dir,
          );
          break;
        case DERIVED_KINDS.previewStep: {
          // The mesh is read only under the memory gate, shared with the
          // plate mesh builds (memory/gate.ts), run first so it waits
          // for the one job running and no more. The gate is asked for
          // before anything is sent to the slicer and let go before the STL
          // is sent (preview.ts), so the preview never holds the slicer
          // while it waits. The file may have changed while it waited, so
          // the mesh is checked again inside the gate: a mesh that is no
          // longer the file's is Superseded and the job has nothing to do.
          const meshKey = mesh?.key ?? "";
          outputs = await meshPreviewOutputs(target, {
            size: mesh?.size ?? null,
            read: () => readAll(meshKey),
            hold: (task) =>
              gate.run(
                `step-preview:${selfJobId ?? uuidv7()}`,
                async () => {
                  const now = await repos.files.get(file.id);
                  if (now === undefined || now.blobId !== source.id || now.meshBlobId !== meshId) {
                    throw new Superseded();
                  }
                  return task();
                },
                staying,
                { first: true },
              ),
            dir,
          });
          break;
        }
      }
      await commitOutputs(job.kind, file, source, replacing, outputs, meshId, selfJobId);
      return { status: "ok" };
    } catch (error) {
      if (error instanceof Superseded) {
        if (replacing) await discardStaged(source.id);
        return staleOut();
      }
      // A slicer or a store that is down: not the file's doing and not a
      // retry. Nothing is recorded, and the previous version of a
      // replacement stays until it renders, unless the outage has lasted
      // past the job's deadline, which ends the render.
      // The slicer's sandbox is off: recorded once with its real reason, no
      // wait and no retry. A refused first render is queued again by
      // requeueSandboxOff and the preview backfill when the slicer says the
      // sandbox is on. A refused replacement stores a replace sentence that
      // is deliberately not among the stored forms they look for, so it is
      // not queued again: the previous version stays.
      if (error instanceof SandboxOff) {
        await commitSlicerError(
          job.kind,
          file,
          source,
          replacing,
          replacing
            ? replaceSandboxMessage(error.reason)
            : sandboxMessage(SANDBOX_KIND[job.kind], error.reason),
          error.reason === "old_kernel" ? "sandbox_off_kernel" : "sandbox_off_check",
          selfJobId,
        );
        console.error(`derived: file ${file.id} ended with sandbox_off: ${describe(error)}`);
        return { status: "failed", reason: "sandbox_off" };
      }
      const outage = outageOf(error);
      if (outage !== null) {
        if (!pastDeadline(job)) return waitOut(job, attempt, outage, error);
        const { reason, previewReason, message, replaceMessage, previewMessage } = OUTAGES[outage];
        await commitSlicerError(
          job.kind,
          file,
          source,
          replacing,
          isPreviewKind(job.kind) ? previewMessage : replacing ? replaceMessage : message,
          previewReason,
          selfJobId,
        );
        console.error(
          `derived: file ${file.id} stopped waiting for the ${outage} after its deadline ${job.waitDeadline}: ${describe(error)}`,
        );
        return { status: "failed", reason };
      }
      if (error instanceof RenderFailed) {
        try {
          await commitRenderError(
            job.kind,
            file,
            source,
            replacing,
            error.message,
            meshId,
            selfJobId,
          );
        } catch (recordError) {
          // Decided before any write, so nothing committed: the staged
          // source goes, as when renders are overtaken (above).
          if (recordError instanceof Superseded) {
            if (replacing) await discardStaged(source.id);
            return staleOut();
          }
          throw recordError;
        }
        return { status: "failed", reason: "render_failed" };
      }
      const last = attempt.retryCount >= attempt.retryLimit;
      // A store that answered and refused, or a source object that is gone:
      // the store's doing, never the slicer's, so it gets its own message.
      const refusal = storeRefusalOf(error);
      if (refusal !== null) {
        if (refusal === "retry" && !last) throw error;
        await commitSlicerError(
          job.kind,
          file,
          source,
          replacing,
          replacing ? DERIVED_MESSAGES.replaceStoreRefused : DERIVED_MESSAGES.storeRefused,
          "render_failed",
          selfJobId,
        );
        console.error(`derived: file ${file.id} ended with store_refused: ${describe(error)}`);
        return { status: "failed", reason: "store_refused" };
      }
      // The job could not write in its own temp folder: a full disk, or a
      // read-only or missing TMP_DIR, which says nothing about the file or
      // the slicer (issue #415). pg-boss retries it; once the last attempt
      // has failed, a preview picture records a sentence the backfill tries
      // again, where it would otherwise end as a render that did not finish,
      // which is never tried again. A .scad render or a STEP conversion has
      // no backfill, so for them it goes on below as before.
      if (error instanceof TempFileError && isPreviewKind(job.kind)) {
        if (!last) throw error;
        await commitSlicerError(
          job.kind,
          file,
          source,
          replacing,
          DERIVED_MESSAGES.previewTempFailed,
          "temp_failed",
          selfJobId,
        );
        console.error(`derived: file ${file.id} ended with temp_failed: ${describe(error)}`);
        return { status: "failed", reason: "temp_failed" };
      }
      // Only the slicer's own failures get the slicer message. Any other
      // error (a database error, a bug) says nothing about the slicer and
      // may even follow a commit that went through, so it is rethrown with
      // nothing recorded: pg-boss retries it, and once the last attempt has
      // failed the render check settles a file still pending as a render
      // that did not finish.
      if (!isRetryable(error) && !(error instanceof SlicerFault)) throw error;
      if (!last && !(error instanceof SlicerFault)) throw error;
      // The last attempt, or an answer a retry will not change: record
      // slicer_error so the file is never left waiting.
      await commitSlicerError(
        job.kind,
        file,
        source,
        replacing,
        replacing ? DERIVED_MESSAGES.replaceFailed : DERIVED_MESSAGES.slicerError,
        "render_failed",
        selfJobId,
      );
      console.error(`derived: file ${file.id} ended with slicer_error: ${describe(error)}`);
      return { status: "failed", reason: "slicer_error" };
    } finally {
      // The slicer's answers and the preview's STL, stored or not.
      if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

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

  return {
    renderScad,
    convertStep,
    renderStl,
    replaceFile,
    afterUpload,
    runJob,
    checkRenders,
    backfillPreviews,
    requeueSandboxOff,
  };
}

export type Derived = ReturnType<typeof createDerived>;

/**
 * The render and mesh entries for the slicer queue's handler map (QueueDeps.slicerJobs):
 * the render and mesh kinds, each running runJob with the job's retry count
 * and limit, so the last attempt records slicer_error. Spread beside the
 * estimates module's "slice" entry: { ...derivedJobHandlers(derived), slice: ... }.
 */
export function derivedJobHandlers(derived: Pick<Derived, "runJob">): SlicerJobHandlers {
  const handle: SlicerJobHandlers[string] = (job) =>
    derived.runJob(job.data as unknown as DerivedJob, {
      retryCount: job.retryCount,
      retryLimit: job.retryLimit,
      jobId: job.id,
      expireInSeconds: job.expireInSeconds,
      priority: job.priority,
    });
  return {
    [DERIVED_KINDS.renderScad]: handle,
    [DERIVED_KINDS.convertStep]: handle,
    [DERIVED_KINDS.renderStl]: handle,
    [DERIVED_KINDS.previewStep]: handle,
  };
}
