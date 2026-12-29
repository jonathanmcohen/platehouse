// The picture's status recorder: recomputePreview stores the status and message
// worked out from the stored facts, and pictureFailure sets a failed attempt.
// See README.md in this folder for the design and its history.
import type { Transaction } from "kysely";
import type { DB, PreviewFailureReason } from "../db/types.js";
import { DERIVED_MESSAGES } from "./client.js";
import type { DerivedContext, Recorder } from "./context.js";
import { isPreviewKind, LIVE_STATES } from "./kinds.js";
import { previewState } from "./picture.js";

/**
 * A picture's outage is tried again by the preview backfill, so it says so
 * (issue #379), and a replacement's picture records nothing at all.
 */
const OUTAGE_SENTENCE = {
  slicer: DERIVED_MESSAGES.previewSlicerDown,
  store: DERIVED_MESSAGES.previewStoreDown,
} as const;

export function createPictureRecorder(ctx: DerivedContext) {
  const { jobsOfFile } = ctx;

  /**
   * Stores the picture's status and message as previewState works them out
   * from the stored facts (issue #389): the file's source, the source its
   * stored picture was made from (counted only while render_png_blob_id
   * names a stored render_png blob of the same model), whether a picture
   * job for the current source is queued or running, and the newest failed
   * attempt. Every transaction that changes one of those facts calls this
   * before it commits, so the stored status is never a guess. selfJobId is
   * the job whose own transaction this is: pg-boss still holds it active
   * until the handler returns, but it is finishing, so it does not count as
   * live. Read and written with the file row locked.
   */
  async function recomputePreview(
    trx: Transaction<DB>,
    fileId: string,
    selfJobId?: string,
  ): Promise<void> {
    const row = await trx
      .selectFrom("files")
      .select([
        "id",
        "modelId",
        "kind",
        "blobId",
        "renderPngBlobId",
        "previewSourceBlobId",
        "previewFailureSourceBlobId",
        "previewFailureMessage",
      ])
      .where("id", "=", fileId)
      .forUpdate()
      .executeTakeFirst();
    if (row === undefined) return;
    let pictureSourceBlobId: string | null = null;
    if (row.renderPngBlobId !== null && row.previewSourceBlobId !== null) {
      const png = await trx
        .selectFrom("blobs")
        .select("id")
        .where("id", "=", row.renderPngBlobId)
        .where("modelId", "=", row.modelId)
        .where("kind", "=", "render_png")
        .where("state", "=", "stored")
        .executeTakeFirst();
      if (png !== undefined) pictureSourceBlobId = row.previewSourceBlobId;
    }
    const previewJobLive = (await jobsOfFile(trx, row.id)).some(
      (j) =>
        j.id !== selfJobId &&
        LIVE_STATES.has(j.state) &&
        isPreviewKind(j.data?.kind) &&
        j.data?.sourceBlobId === row.blobId,
    );
    const state = previewState({
      kind: row.kind,
      sourceBlobId: row.blobId,
      pictureSourceBlobId,
      previewJobLive,
      failureSourceBlobId: row.previewFailureSourceBlobId,
      failureMessage: row.previewFailureMessage,
    });
    await trx
      .updateTable("files")
      .set({ previewStatus: state.status, previewMessage: state.message })
      .where("id", "=", row.id)
      .execute();
  }

  /** The set() that records a failed picture attempt for a source (a fact; issue #389). */
  function pictureFailure(sourceBlobId: string, reason: PreviewFailureReason, message: string) {
    return {
      previewFailureSourceBlobId: sourceBlobId,
      previewFailureReason: reason,
      previewFailureMessage: message,
    };
  }

  /**
   * A picture job marks nothing when queued (its status follows from the job,
   * recomputePreview), and records a failed attempt when it cannot be queued.
   */
  const recorder: Recorder = {
    onQueued: async () => ({}),
    onQueueFailed: async (_trx, row) =>
      pictureFailure(row.blobId, "queue_failed", DERIVED_MESSAGES.previewQueueFailed),
    kept: () => [],
    onStored: () => ({
      previewFailureSourceBlobId: null,
      previewFailureMessage: null,
      previewFailureReason: null,
    }),
    onRenderFailed: async (_trx, _row, _kind, source, _replacing, programMessage) =>
      pictureFailure(source.id, "render_failed", programMessage),
    alreadyOk: () => false,
    // A picture job records its failed attempt only for the file's own
    // source: a replacement that is not saved changes nothing about the
    // current source, so it never changes the picture's status (issue
    // #389). A picture of the current source stays ok either way.
    onFinalFailure: async (_trx, _row, _kind, source, replacing, message, reason) =>
      replacing ? null : pictureFailure(source.id, reason, message),
    outageMessage: (outage) => OUTAGE_SENTENCE[outage],
    recordsTempFailure: true,
    onStale: (fileId, selfJobId) =>
      ctx.db.transaction().execute((trx) => recomputePreview(trx, fileId, selfJobId)),
  };

  return { recomputePreview, pictureFailure, recorder };
}

export type PictureRecorder = ReturnType<typeof createPictureRecorder>;
