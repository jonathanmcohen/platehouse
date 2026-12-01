// The shared context of the derived renders: the deps, the repos, the slicer's
// limits and targets, and the helpers every render and job body uses.
// See README.md in this folder for the design and its history.
import { tmpdir } from "node:os";
import type { SlicerTimeouts } from "@platehouse/slicer-contract";
import { type Kysely, sql, type Transaction } from "kysely";
import type { PgBoss } from "pg-boss";
import type { Blob, DB, ModelFile, PreviewFailureReason } from "../db/types.js";
import type { SlicerState } from "../estimates/slicer-state.js";
import { bossDb } from "../jobs/boss.js";
import { QUEUE, SLICER_RETRY } from "../jobs/queues.js";
import { type BuildQueue, memoryGate } from "../memory/gate.js";
import { createRepos } from "../repos/index.js";
import type { BlobStore } from "../storage/s3.js";
import type { SlicerTarget } from "./client.js";
import {
  convertExpiryFor,
  type DerivedColumn,
  type DerivedJob,
  type DerivedKind,
  type DerivedStatus,
  type Outage,
  slicerTarget,
} from "./kinds.js";

export type DerivedStore = Pick<BlobStore, "putBlob" | "getBlobStream" | "deleteBlobs">;

export interface DerivedDeps {
  db: Kysely<DB>;
  store: DerivedStore;
  /** SLICER_URL. */
  slicerUrl: string;
  /** Sends the jobs, and finds a file's queued ones; the started pg-boss. */
  queue: Pick<PgBoss, "send" | "findJobs">;
  /** Seconds before the first retry; SLICER_RETRY's when left out. */
  retryDelaySeconds?: number;
  /**
   * The slicer's own limits, from its health answer: the render timers and
   * a conversion's expiry follow them. RENDER_TIMEOUT_MS,
   * RENDER_UPLOAD_TIMEOUT_MS and CONVERT_EXPIRE_SECONDS, the defaults of an
   * unconfigured slicer, stand in when left out.
   */
  slicerState?: SlicerState;
  /** A render request's wait for its answer once sent; the slicer's limit plus 30 s when left out. */
  requestTimeoutMs?: number;
  /** The time a streamed body may take to send; the slicer's upload limit when left out. */
  uploadTimeoutMs?: number;
  /** The clock the slicer-down deadline is set and read by; the system clock when left out. */
  now?: () => Date;
  /** How many previews one backfill run queues at most (issue #316). */
  backfillBatch?: number;
  /**
   * The queue a STEP preview's mesh read runs through; the process's
   * memoryGate (memory/gate.ts), shared with the plate mesh builds,
   * when left out.
   */
  memoryGate?: BuildQueue;
  /**
   * TMP_DIR: each job's own folder is made here for the slicer's answers,
   * streamed to disk and stored from there, and a STEP preview's STL; the
   * OS's when left out.
   */
  tmpDir?: string;
}

/** The file columns a recorder's write sets (derived_* and preview_failure_*). */
export type FileSet = {
  derivedStatus?: ModelFile["derivedStatus"];
  derivedMessage?: string | null;
  previewFailureSourceBlobId?: string | null;
  previewFailureReason?: PreviewFailureReason | null;
  previewFailureMessage?: string | null;
};

/** What one kind of job writes inside record.ts's transactions (issue #419). */
export interface Recorder {
  /** Set when a job is queued or a replacement staged; row is lockedRenders' read. */
  onQueued(
    trx: Transaction<DB>,
    row: Pick<ModelFile, "blobId" | DerivedColumn> | undefined,
    kind: DerivedKind,
  ): Promise<FileSet>;
  /** Set when the job could not be queued. */
  onQueueFailed(
    trx: Transaction<DB>,
    row: Pick<ModelFile, "blobId" | DerivedColumn>,
    kind: DerivedKind,
  ): Promise<FileSet>;
  /** Columns a render failure leaves attached as the previous version's. */
  kept(kind: DerivedKind): readonly DerivedColumn[];
  /** Set when outputs are swapped in. */
  onStored(kind: DerivedKind, outcome: { status: DerivedStatus; message: string | null }): FileSet;
  /** Set when the program rejected the source. */
  onRenderFailed(
    trx: Transaction<DB>,
    row: ModelFile,
    kind: DerivedKind,
    source: Blob,
    replacing: boolean,
    programMessage: string,
  ): Promise<FileSet>;
  /** Whether a final failure leaves the row alone, with no write and no recompute (a render already ok for this source). */
  alreadyOk(row: { blobId: string; derivedStatus: string | null }, source: Blob): boolean;
  /** null: write nothing (a picture of a replacement). */
  onFinalFailure(
    trx: Transaction<DB>,
    row: Pick<ModelFile, "id" | "blobId" | DerivedColumn>,
    kind: DerivedKind,
    source: Blob,
    replacing: boolean,
    message: string,
    reason: PreviewFailureReason,
  ): Promise<FileSet | null>;
  outageMessage(outage: Outage, replacing: boolean): string;
  /** Whether a TempFileError on the last attempt is recorded (picture) or rethrown (render). */
  readonly recordsTempFailure: boolean;
  /** After a job that found nothing to do. */
  onStale(fileId: string, selfJobId?: string): Promise<void>;
}

export function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

export function createDerivedContext(deps: DerivedDeps) {
  const { db, store } = deps;
  const repos = createRepos(db);
  /** The slicer's limits now, or the fallbacks before health has answered. */
  const limits = async (): Promise<SlicerTimeouts | null> =>
    deps.slicerState ? (await deps.slicerState.current()).timeouts : null;
  const targetFor = async (kind: DerivedKind): Promise<SlicerTarget> =>
    slicerTarget(deps.slicerUrl, kind, await limits(), {
      timeoutMs: deps.requestTimeoutMs,
      uploadTimeoutMs: deps.uploadTimeoutMs,
    });
  const convertExpiry = (kind: DerivedKind): Promise<number> =>
    convertExpiryFor(kind, deps.slicerState);
  const retry = {
    ...SLICER_RETRY,
    ...(deps.retryDelaySeconds === undefined ? {} : { retryDelay: deps.retryDelaySeconds }),
  };
  const clock = deps.now ?? (() => new Date());
  const gate = deps.memoryGate ?? memoryGate;
  const tmpDir = deps.tmpDir ?? tmpdir();
  /** A STEP preview always wants its turn at the gate: a signal that never aborts. */
  const staying: AbortSignal = new AbortController().signal;

  /** Deletes objects, best effort: one left behind has no row, and the orphan sweep removes it. */
  async function deleteQuietly(keys: readonly string[]): Promise<void> {
    if (keys.length === 0) return;
    try {
      await store.deleteBlobs(keys);
    } catch (error) {
      console.error(
        `derived: ${keys.length} object(s) left for the orphan sweep: ${describe(error)}`,
      );
    }
  }

  /**
   * Removes a staged replacement source: its row, if no file points at it,
   * and then its object.
   */
  async function discardStaged(blobId: string): Promise<void> {
    const { rows } = await sql<{ key: string }>`
      delete from blobs b
       where b.id = ${blobId}
         and b.kind = 'source'
         and not exists (
           select 1 from files f
            where f.blob_id = b.id or f.render_stl_blob_id = b.id
               or f.render_png_blob_id = b.id or f.mesh_blob_id = b.id)
      returning b.key
    `.execute(db);
    await deleteQuietly(rows.map((r) => r.key));
  }

  /**
   * An object's whole bytes, in the app's memory: a .scad source (at most
   * 1 MiB by the time this runs), or a STEP file's stored GLB mesh for its
   * preview picture (preview-step). The chunks and the joined copy are both
   * held while Buffer.concat runs, so a mesh briefly takes about twice its
   * size. A mesh is read only under the process's memory gate, shared with
   * the plate mesh builds, and only when its recorded size is at most
   * PREVIEW_MESH_MAX_BYTES (preview.ts), so the read's peak is
   * STEP_PREVIEW_PEAK_MB (memory/peaks.ts), which the app's memory budget
   * counts (2g in the example Compose file; test/compose-example.test.ts).
   * The STL made from it is written to a temp file a chunk at a time
   * (mesh.ts), never held.
   */
  async function readAll(key: string): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of await store.getBlobStream(key)) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }

  /** Whether staged was stored after current (compared in Postgres, to the microsecond). */
  async function newerThan(staged: string, current: string): Promise<boolean> {
    const { rows } = await sql<{ newer: boolean | null }>`
      select (select created_at from blobs where id = ${staged})
           > (select created_at from blobs where id = ${current}) as newer
    `.execute(db);
    // With the current source's row gone, any staged source is newer.
    return rows[0]?.newer ?? true;
  }

  /** The file's render and mesh jobs, oldest first, read in trx. */
  async function jobsOfFile(trx: Transaction<DB>, fileId: string) {
    return deps.queue.findJobs<DerivedJob>(QUEUE.slicer, { data: { fileId }, db: bossDb(trx) });
  }

  /**
   * Locks the model row for share when it has no purge begun (and, when
   * live, is not in the trash), the order lockFor and a purge take locks in.
   */
  async function lockModel(trx: Transaction<DB>, modelId: string, live: boolean) {
    let q = trx
      .selectFrom("models")
      .select("id")
      .where("id", "=", modelId)
      .where("purgeStartedAt", "is", null);
    if (live) q = q.where("trashedAt", "is", null);
    return (await q.forShare().executeTakeFirst()) !== undefined;
  }

  return {
    deps,
    db,
    store,
    repos,
    limits,
    targetFor,
    convertExpiry,
    retry,
    clock,
    gate,
    tmpDir,
    staying,
    deleteQuietly,
    discardStaged,
    readAll,
    jobsOfFile,
    lockModel,
    newerThan,
  };
}

export type DerivedContext = ReturnType<typeof createDerivedContext>;
