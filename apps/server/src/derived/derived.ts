// The derived renders' entry: createDerived, the job handlers and the public
// exports of the OpenSCAD, STEP and STL renders.
// See README.md in this folder for the design and its history.
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { isUuid, uuidv7 } from "../db/ids.js";
import type { Blob } from "../db/types.js";
import { convertExpireSeconds } from "../estimates/slicer-state.js";
import { QUEUE, type SlicerJobHandlers } from "../jobs/queues.js";
import { createBackfill } from "./backfill.js";
import { createCheck } from "./check.js";
import {
  DERIVED_MESSAGES,
  isRetryable,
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
  DERIVED_KINDS,
  type DerivedJob,
  type DerivedOutcome,
  FILE_KIND_OF,
  isPreviewKind,
  OUTAGES,
  type Outage,
  outageOf,
  SANDBOX_KIND,
  SLICER_DOWN_LIMIT_MS,
  SLICER_DOWN_MAX_WAIT_SECONDS,
  Superseded,
  slicerSendOptions,
  storeRefusalOf,
} from "./kinds.js";
import { createPictureRecorder } from "./picture-recorder.js";
import { meshPreviewOutputs, stlPreviewOutputs } from "./preview.js";
import { createQueueing } from "./queueing.js";
import { createRecord } from "./record.js";
import { createRenderRecorder } from "./render-recorder.js";
import { renderScadOutputs } from "./scad.js";
import { convertStepOutputs } from "./step.js";

export type { BackfillResult } from "./backfill.js";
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
    newerThan,
  } = ctx;
  const pictures = createPictureRecorder(ctx);
  const { recomputePreview } = pictures;
  const renders = createRenderRecorder(ctx);
  const record = createRecord(ctx, pictures, renders);
  const { commitOutputs, commitRenderError, commitSlicerError } = record;
  const queueing = createQueueing(ctx, pictures, renders, record);
  const { renderScad, convertStep, renderStl, afterUpload, replaceFile } = queueing;
  const { checkRenders } = createCheck(ctx, pictures, renders);
  const { backfillPreviews, nextBackfillBatch, requeueSandboxOff } = createBackfill(
    ctx,
    pictures,
    queueing,
  );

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
