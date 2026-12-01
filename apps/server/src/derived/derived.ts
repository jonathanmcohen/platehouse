// The derived renders' entry: createDerived, the job handlers and the public
// exports of the OpenSCAD, STEP and STL renders.
// See README.md in this folder for the design and its history.
import type { SlicerJobHandlers } from "../jobs/queues.js";
import { createBackfill } from "./backfill.js";
import { createCheck } from "./check.js";
import { createDerivedContext, type DerivedDeps } from "./context.js";
import { DERIVED_KINDS, type DerivedJob } from "./kinds.js";
import { createPictureRecorder } from "./picture-recorder.js";
import { createQueueing } from "./queueing.js";
import { createRecord } from "./record.js";
import { createRenderRecorder } from "./render-recorder.js";
import { createRun } from "./run.js";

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
  const pictures = createPictureRecorder(ctx);
  const renders = createRenderRecorder(ctx);
  const record = createRecord(ctx, pictures, renders);
  const queueing = createQueueing(ctx, pictures, renders, record);
  const check = createCheck(ctx, pictures, renders);
  const backfill = createBackfill(ctx, pictures, queueing);
  const run = createRun(ctx, pictures, record, backfill);

  return {
    renderScad: queueing.renderScad,
    convertStep: queueing.convertStep,
    renderStl: queueing.renderStl,
    replaceFile: queueing.replaceFile,
    afterUpload: queueing.afterUpload,
    runJob: run.runJob,
    checkRenders: check.checkRenders,
    backfillPreviews: backfill.backfillPreviews,
    requeueSandboxOff: backfill.requeueSandboxOff,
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
