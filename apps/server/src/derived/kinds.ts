// The derived renders' job kinds, their file and column tables, and the timing
// constants and messages around them. Nothing here touches the queue or a repo.
// See README.md in this folder: the job kinds and the waits (KEPT_ON_FAILURE, the renders a failure keeps, is in render-recorder.ts).
import { LIMITS, type SlicerTimeouts } from "@platehouse/slicer-contract";
import type { FileKind } from "../db/types.js";
import {
  convertExpireSeconds,
  SLICER_MARGIN_SECONDS,
  type SlicerState,
} from "../estimates/slicer-state.js";
import { BlobNotFound, StoreError, StoreUnavailable } from "../storage/s3.js";
import {
  CONVERT_EXPIRE_SECONDS,
  DERIVED_MESSAGES,
  RENDER_TIMEOUT_MS,
  RENDER_UPLOAD_TIMEOUT_MS,
  type RenderOutput,
  SlicerDown,
  type SlicerTarget,
} from "./client.js";

/** files.derived_status values. */
export type DerivedStatus = "pending" | "ok" | "failed";

/**
 * The render and mesh job kinds on the slicer queue, and issue #316's two preview
 * kinds. The queue's one worker hands each job to its kind's handler
 * (slicerJobs in jobs/queues.ts); derivedJobHandlers gives these, beside
 * the estimates module's "slice".
 */
export const DERIVED_KINDS = {
  renderScad: "render-scad",
  convertStep: "convert-step",
  /** An STL's preview picture, from its source. */
  renderStl: "render-stl",
  /** A STEP file's preview picture, from its stored mesh. */
  previewStep: "preview-step",
} as const;

export type DerivedKind = (typeof DERIVED_KINDS)[keyof typeof DERIVED_KINDS];

/**
 * The send options for a job of this kind on the slicer queue: a STEP
 * conversion also gets its expiry (CONVERT_EXPIRE_SECONDS), which covers
 * storing its mesh; every other kind is sent with options unchanged.
 */
export function slicerSendOptions<T extends object>(
  kind: DerivedKind,
  options: T,
  convertExpire: number = CONVERT_EXPIRE_SECONDS,
): T | (T & { expireInSeconds: number }) {
  return kind === DERIVED_KINDS.convertStep
    ? { ...options, expireInSeconds: convertExpire }
    : options;
}

/**
 * The expiry of a conversion job from the slicer's limits, or
 * CONVERT_EXPIRE_SECONDS before any are known. Only a STEP conversion is
 * sent with an expiry, so any other kind answers at once, without asking the
 * slicer's health.
 */
export async function convertExpiryFor(
  kind: DerivedKind,
  slicerState: SlicerState | undefined,
): Promise<number> {
  if (kind !== DERIVED_KINDS.convertStep || slicerState === undefined) {
    return CONVERT_EXPIRE_SECONDS;
  }
  return convertExpireSeconds((await slicerState.current()).timeouts);
}

/**
 * The timers of a request to the slicer for a job of this kind, from the
 * slicer's own limits: the answer wait is its time cap for the route plus
 * the app's margin (a STEP conversion has its own cap, a render and a
 * picture share the OpenSCAD one), and a streamed body gets its upload
 * allowance. A timer the deps set stays as set.
 */
export function renderTarget(
  baseUrl: string,
  kind: DerivedKind,
  timeouts: SlicerTimeouts,
  fixed: { timeoutMs?: number | undefined; uploadTimeoutMs?: number | undefined } = {},
): SlicerTarget {
  const capSeconds =
    kind === DERIVED_KINDS.convertStep ? timeouts.stepSeconds : timeouts.scadSeconds;
  return {
    baseUrl,
    timeoutMs: fixed.timeoutMs ?? (capSeconds + SLICER_MARGIN_SECONDS) * 1000,
    uploadTimeoutMs: fixed.uploadTimeoutMs ?? timeouts.uploadSeconds * 1000,
  };
}

/**
 * The target of a request to the slicer: renderTarget from its limits, or the
 * render fallbacks (a timer the deps set stays as set) before any are known.
 */
export function slicerTarget(
  baseUrl: string,
  kind: DerivedKind,
  timeouts: SlicerTimeouts | null,
  fixed: { timeoutMs?: number | undefined; uploadTimeoutMs?: number | undefined },
): SlicerTarget {
  if (timeouts === null) {
    return {
      baseUrl,
      timeoutMs: fixed.timeoutMs ?? RENDER_TIMEOUT_MS,
      uploadTimeoutMs: fixed.uploadTimeoutMs ?? RENDER_UPLOAD_TIMEOUT_MS,
    };
  }
  return renderTarget(baseUrl, kind, timeouts, fixed);
}

/** pg-boss job states in which a job still owns its file and source: queued or running. */
export const LIVE_STATES: ReadonlySet<string> = new Set(["created", "retry", "active"]);

/** A slicer queue job that makes a file's derived blobs; its kind picks the handler. */
export interface DerivedJob {
  kind: DerivedKind;
  fileId: string;
  /** The source blob to render: the file's own, or a replacement not yet swapped in. */
  sourceBlobId: string;
  /** How many times the job has been sent again to wait for a slicer or store that was down; 0 when left out. */
  waits?: number;
  /**
   * When the job stops waiting for a slicer or a store that is down: an ISO
   * time, SLICER_DOWN_LIMIT_MS after the job's first SlicerDown or
   * StoreUnavailable, carried by each job sent to wait. Left out until then.
   */
  waitDeadline?: string;
  /**
   * True on a preview queued by backfillPreviews (issue #316), so the next
   * run can tell that its batch is still waiting. Kept on a job sent again
   * to wait for the slicer or the store.
   */
  backfill?: boolean;
  /**
   * True on a render or conversion queued again by requeueSandboxOff, so the
   * next run can tell that its batch is still waiting.
   */
  requeue?: boolean;
}

/** What a job ends with, kept by pg-boss as its output. */
export interface DerivedOutcome {
  /**
   * requeued: the slicer (slicer_down) or the store (store_down) was down,
   * and the same job was sent again to wait for it. failed with slicer_down
   * or store_down: it stayed down past SLICER_DOWN_LIMIT_MS, and the job
   * stopped waiting. failed with store_refused: the store answered and
   * refused, or the source object is gone (issue #102). failed with
   * temp_failed: a preview picture's last attempt could not write in its
   * own temp folder (issue #415). failed with sandbox_off: the slicer's
   * sandbox is off, so it refused the job; the file shows why and is
   * queued again once the sandbox is on. requeued with expiry_raised: a
   * conversion was queued with a shorter expiry than the slicer's limits now
   * need, so it was sent again with the right one before it called the slicer.
   */
  status: "ok" | "failed" | "skipped" | "requeued";
  reason?:
    | "render_failed"
    | "slicer_error"
    | "stale"
    | "slicer_down"
    | "store_down"
    | "store_refused"
    | "temp_failed"
    | "sandbox_off"
    | "expiry_raised";
}

export type DerivedErrorCode =
  | "not_found"
  | "not_derivable"
  | "wrong_type"
  | "too_large"
  | "storage_unavailable";

/** A call refused with a plain message for the user. */
export class DerivedError extends Error {
  readonly code: DerivedErrorCode;

  constructor(code: DerivedErrorCode, message: string) {
    super(message);
    this.name = "DerivedError";
    this.code = code;
  }
}

export const NOT_FOUND_MESSAGE = "That file does not exist or its model is in the trash";
export const NOT_DERIVABLE_MESSAGE = "Only .scad, STEP and STL files have renders";

/** The file kinds that have derived blobs. */
export type DerivableKind = "scad" | "step" | "stl";

export const WRONG_TYPE_MESSAGE: Readonly<Record<DerivableKind, string>> = {
  scad: "The replacement is not a .scad file; nothing was saved",
  step: "The replacement is not a STEP file; nothing was saved",
  stl: "The replacement is not an STL file; nothing was saved",
};
/**
 * The renderer's limit for each kind's source (the contract's, which scad.ts
 * and step.ts enforce) and the sentence for a replacement over it. An STL has
 * none here: one over the preview limit is still a whole STL with a 3D view,
 * so a replacement over it is taken and only its preview fails
 * (DERIVED_MESSAGES.stlTooLarge).
 */
export const TOO_LARGE: Partial<Record<DerivableKind, { limit: number; message: string }>> = {
  scad: {
    limit: LIMITS.scadBodyBytes,
    message: "The replacement is larger than the 1 MiB the renderer takes; nothing was saved",
  },
  step: {
    limit: LIMITS.stepBodyBytes,
    message: "The replacement is larger than the 256 MiB the converter takes; nothing was saved",
  },
};

/**
 * The advisory lock a preview backfill run takes, or skips the run when
 * another run holds it, from its check for waiting jobs until its batch is
 * queued, so a second run at the same moment queues nothing (backfillPreviews).
 */
export const BACKFILL_LOCK_KEY = 4_280_316;

/**
 * How many previews one backfill run queues at most (issue #316). A run
 * queues a batch only when none of the last one is still waiting, so at most
 * this many backfill jobs ever sit ahead of an upload or a slice.
 */
export const BACKFILL_BATCH = 10;

/**
 * How long a render job may run before pg-boss expires it: pg-boss's default
 * of 15 minutes, since the slicer queue (jobs/queues.ts) sets none. Only a
 * STEP conversion is sent with its own, CONVERT_EXPIRE_SECONDS (1050 s,
 * slicerSendOptions), which is longer but still under twice this. A job that
 * is still 'active' past its expiry is failed, or retried, by pg-boss itself.
 */
const RENDER_JOB_EXPIRY_MS = 15 * 60 * 1000;

/**
 * How long the render check (checkRenders) leaves a file or a staged source
 * alone after it was written: twice a render job's expiry, longer than a
 * STEP conversion's too, so a job that died while active has been expired
 * by pg-boss, and an upload's own afterUpload has long since had its turn,
 * before the check looks at it.
 */
export const RENDER_CHECK_GRACE_MS = 2 * RENDER_JOB_EXPIRY_MS;

/**
 * The render check's suggested cadence on the maintenance queue: every 15
 * minutes. main.ts registers the schedule; checkRenders(now) is its handler.
 */
export const CHECK_RENDERS_CRON = "*/15 * * * *";

/**
 * The longest a render job waits for a slicer that is down before it asks
 * again: 15 minutes. The waits start at the retry delay and double.
 */
export const SLICER_DOWN_MAX_WAIT_SECONDS = 15 * 60;

/**
 * How long a render job waits for a slicer or a store that is down, from its
 * first SlicerDown or StoreUnavailable, before the render ends failed: 2 hours.
 */
export const SLICER_DOWN_LIMIT_MS = 2 * 60 * 60 * 1000;

/** The kinds that have derived blobs: a .scad's renders, a STEP's mesh, and STL and STEP previews. */
export function hasDerived(kind: FileKind): kind is DerivableKind {
  return kind === "scad" || kind === "step" || kind === "stl";
}

/** The job a file of each kind starts with: its render, its conversion or its preview. */
export const JOB_KIND_OF: Readonly<Record<DerivableKind, DerivedKind>> = {
  scad: DERIVED_KINDS.renderScad,
  step: DERIVED_KINDS.convertStep,
  stl: DERIVED_KINDS.renderStl,
};

/** The file kind each job is for. */
export const FILE_KIND_OF: Readonly<Record<DerivedKind, DerivableKind>> = {
  [DERIVED_KINDS.renderScad]: "scad",
  [DERIVED_KINDS.convertStep]: "step",
  [DERIVED_KINDS.renderStl]: "stl",
  [DERIVED_KINDS.previewStep]: "step",
};

/** The file columns that point at each kind's derived blobs. */
export type DerivedColumn = "renderStlBlobId" | "renderPngBlobId" | "meshBlobId";

export const COLUMN_OF: Readonly<Record<RenderOutput["kind"], DerivedColumn>> = {
  render_stl: "renderStlBlobId",
  render_png: "renderPngBlobId",
  mesh_glb: "meshBlobId",
};

/**
 * The columns a job's renders replace: a successful job points them at its
 * new blobs (null where it made none) and deletes what they pointed at. A
 * STEP conversion makes a new mesh, so the old mesh's preview goes with it;
 * the preview-step job it queues makes the new one.
 */
export const COLUMNS_OF_KIND: Readonly<Record<DerivedKind, readonly DerivedColumn[]>> = {
  [DERIVED_KINDS.renderScad]: ["renderStlBlobId", "renderPngBlobId"],
  [DERIVED_KINDS.convertStep]: ["meshBlobId", "renderPngBlobId"],
  [DERIVED_KINDS.renderStl]: ["renderPngBlobId"],
  [DERIVED_KINDS.previewStep]: ["renderPngBlobId"],
};

/** Which recorder writes each kind's state: the render recorder or the picture recorder. */
export const RECORDER_OF: Readonly<Record<DerivedKind, "render" | "picture">> = {
  [DERIVED_KINDS.renderScad]: "render",
  [DERIVED_KINDS.convertStep]: "render",
  [DERIVED_KINDS.renderStl]: "picture",
  [DERIVED_KINDS.previewStep]: "picture",
};

/** Whether a job kind makes a preview picture (render-stl, preview-step). */
export function isPreviewKind(kind: unknown): boolean {
  return kind === DERIVED_KINDS.renderStl || kind === DERIVED_KINDS.previewStep;
}

/** A set() for a render's state: derived_status and derived_message. */
export function stateSet(
  status: DerivedStatus | null,
  message: string | null,
): { derivedStatus: DerivedStatus | null; derivedMessage: string | null } {
  return { derivedStatus: status, derivedMessage: message };
}

/** The kind sandboxMessage takes for each job kind. */
export const SANDBOX_KIND: Readonly<Record<DerivedKind, "scad" | "step" | "stl" | "preview">> = {
  [DERIVED_KINDS.renderScad]: "scad",
  [DERIVED_KINDS.convertStep]: "step",
  [DERIVED_KINDS.renderStl]: "stl",
  [DERIVED_KINDS.previewStep]: "preview",
};

/** What a job waits out without using a retry: a slicer or a store that is down. */
export type Outage = "slicer" | "store";

/** Each outage's outcome reason, and the messages a render shows once it stops waiting. */
export const OUTAGES: Readonly<
  Record<
    Outage,
    {
      reason: "slicer_down" | "store_down";
      message: string;
      replaceMessage: string;
    }
  >
> = {
  slicer: {
    reason: "slicer_down",
    message: DERIVED_MESSAGES.slicerDown,
    replaceMessage: DERIVED_MESSAGES.replaceSlicerDown,
  },
  store: {
    reason: "store_down",
    message: DERIVED_MESSAGES.storeDown,
    replaceMessage: DERIVED_MESSAGES.replaceStoreDown,
  },
};

/** The outage an error is, or null: a SlicerDown answer or an unreachable store. */
export function outageOf(error: unknown): Outage | null {
  if (error instanceof SlicerDown) return "slicer";
  if (error instanceof StoreUnavailable) return "store";
  return null;
}

/**
 * 4xx answers that a store gives for a request it may take on a retry:
 * 408 Request Timeout and 429 Too Many Requests, which several S3-compatible
 * stores send in place of a 503 when they throttle.
 */
const TRANSIENT_STORE_STATUS: ReadonlySet<number> = new Set([408, 429]);

/**
 * S3 error codes for the same, whatever status carries them: SlowDown
 * (throttling) and RequestTimeout (S3's 400 for an upload that was too slow).
 */
const TRANSIENT_STORE_CODES: ReadonlySet<string> = new Set(["SlowDown", "RequestTimeout"]);

/**
 * Whether an error is a store that answered and refused, or a source object
 * that is gone (issue #102), and if so whether a pg-boss retry may cure it:
 * "retry" for a 5xx, a failure with no HTTP status (a body that broke with
 * no network code, a failed size check), or a throttled or timed-out request
 * (408, 429, SlowDown, RequestTimeout); "final" for any other 4xx refusal
 * (AccessDenied, NoSuchBucket) or a missing object. null for anything else.
 * An unreachable store is StoreUnavailable, an outage, and never lands here.
 */
export function storeRefusalOf(error: unknown): "retry" | "final" | null {
  if (error instanceof BlobNotFound) return "final";
  if (error instanceof StoreError) {
    if (error.status === undefined || error.status >= 500) return "retry";
    if (TRANSIENT_STORE_STATUS.has(error.status) || TRANSIENT_STORE_CODES.has(error.code)) {
      return "retry";
    }
    return "final";
  }
  return null;
}

/** The job's view of the file changed under it: a newer source landed, or the file or model went. */
export class Superseded extends Error {
  constructor() {
    super("The file changed while its render ran");
    this.name = "Superseded";
  }
}

export interface PutOutput {
  id: string;
  key: string;
  kind: RenderOutput["kind"];
  contentType: string;
  size: number;
  sha256: Buffer;
}
