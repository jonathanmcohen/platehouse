// Estimates, the printer setting and re-estimation: slices run in the
// background and never block a page or an upload, each records the Orca
// version that made it, a slicer restart mid-slice never leaves a plate
// estimating forever, and a second printer change supersedes the first's
// queued estimates so no plate shows numbers labelled for the wrong printer.
//
// - The printer menu is /v1/profiles' printer list, read once per Orca
//   version (listPrinters). My printers (migration 0007) are the printers
//   the user owns, picked from that menu, in their order; one of them is the
//   default (settings.printer_id, P1S 0.4 on a fresh database). Every
//   estimate is made for each of My printers, not just the default.
// - A Platehouse estimate is queued for a plate and printer only when its
//   file has no numbers of its own for that printer: the file's
//   slicedFor.printerModelId and nozzle matched against the menu printer's
//   modelId and nozzle (enqueuePlate). A new file's plates are queued for
//   every printer, the default first, ahead of library-wide work
//   (SLICE_PRIORITY). Library-wide work also goes behind the render and mesh
//   jobs (derived.ts) that share the slicer queue.
// - Adding a printer (savePrinters) queues every live plate for it, behind
//   any upload. The slicer does one plate at a time, so on a large library
//   this is hours of work. Removing a printer cancels its queued slice jobs
//   and deletes its waiting estimates; its finished estimates stay, so a
//   plate can show them as made for a printer no longer listed until the
//   new default's land (display.ts). Reordering, or a new default, slices
//   nothing, and neither does reading numbers for another printer
//   (plateNumbers with a printerId: the pages' printer switch).
// - Each estimate is one job on the singleton slicer queue (jobs/queues.ts), so one
//   slice runs at a time. A 409 busy or a lost connection uses one of 3
//   retries (SLICER_RETRY), with backoff; once the last retry is used the
//   estimate fails with slicer_error. A busy answer is retried by pg-boss
//   itself. A lost connection is retried as a new job, after the same
//   backoff, so that its job data can count the connections lost: pg-boss
//   keeps a job's data unchanged over its own retries. The retries and lost
//   connections an estimate used are carried in its job data, an outage's
//   requeue included, so a new job never starts a fresh count. Any other
//   answer that is not a result fails it at once with slicer_error. A result
//   is recorded as it came: numbers, or the slicer's own reason (Orca codes
//   the slicer reports as slicer_error stay slicer_error).
// - An outage uses no retry: a slicer that takes no connection at all (down
//   or restarting, so it never saw the plate), or a store that cannot be
//   reached or that drops the read while the file is being sent. The job waits for it, holding the queue's one slot so the plates
//   behind it do not spend their retries on the same outage, then slices
//   again. When it is still down after the wait, the plate goes back on the
//   queue as a new job, at most 3 times (SLICER_DOWN_WAIT.requeues), and each
//   requeue is logged. After that the plate fails with slicer_error, so it
//   never shows "estimating" forever, and the Orca poll queues it again once
//   /v1/health answers (and, for a store outage, once the store answers). A
//   connection that was made and then lost still uses a retry, since a plate
//   that crashes the slicer looks like that, and such a plate must end failed
//   rather than loop: one that had lost a connection before a slicer outage
//   fails with a detail the poll does not queue again. Only lost connections
//   count for that; a busy answer or an expired job does not (issue #75).
// - When a printer leaves My printers its queued slice jobs are cancelled
//   and its waiting estimates deleted; a slice already running finishes and
//   is kept, labelled with its printer. A job that starts after its printer
//   left the list drops itself. setPrinter, the one-printer case, swaps the
//   whole list for one printer, as the single printer setting did: every
//   live plate is queued for it, and until its estimate lands the plate
//   shows its newest older estimate, marked as made for the previous
//   printer (display.ts).
// - The Orca-version poll runs at startup and every 10 minutes (a pg-boss
//   cron job on the maintenance queue). When /v1/health.orca differs from
//   settings.last_orca_version it stores the new version and re-estimates
//   every live plate. Every poll also finds slices that were lost (a job gone
//   while its estimate still says pending or running, as after the app itself
//   stopped mid-slice): a running one fails with slicer_error, a pending one
//   is queued again. It queues again the plates an outage failed (above).
//   Then it queues any live plate that still has no estimate, so a plate
//   whose queueing failed at upload is not left out. A plate whose file
//   carries its own numbers for a printer is never fetched for that printer
//   (libraryPlatesFor), so a library of files sliced for My printers costs
//   the poll one query per printer, not two per plate.
// - Each slice records the Orca version that produced it, so a version change can re-estimate, and, for
//   each filament, the preset the slicer used and where it came from:
//   Bambu's own, Generic, or the file's own filament (PR #55).
import { setTimeout as sleep } from "node:timers/promises";
import type { Printer, Profiles, SliceOk, SlicerTimeouts } from "@platehouse/slicer-contract";
import { type Kysely, sql } from "kysely";
import type { JobWithMetadata, PgBoss } from "pg-boss";
import { isUuid, uuidv7 } from "../db/ids.js";
import { inTransaction } from "../db/kysely.js";
import type { DB } from "../db/types.js";
import { BOSS_JOB, bossDb } from "../jobs/boss.js";
import {
  MAINTENANCE_TASKS,
  QUEUE,
  SLICER_RETRY,
  type SlicerJob,
  type SlicerJobHandlers,
} from "../jobs/queues.js";
import type { Estimate } from "../repos/estimates.js";
import { createRepos, type Repos } from "../repos/index.js";
import { PrintersChanged } from "../repos/settings.js";
import { type BlobStore, StoreUnavailable } from "../storage/s3.js";
import {
  SliceBodyUnreadable,
  SlicerBusy,
  type SlicerClient,
  SlicerRefused,
  SlicerSandboxOff,
  SlicerUnreachable,
} from "./client.js";
import {
  type DisplayContext,
  NOZZLE_TOLERANCE,
  PLATEHOUSE_SLICER,
  type PlateNumbers,
  plateNumbers,
  platesWithoutNumbers,
  printerForFile,
  profileSourceOf,
} from "./display.js";
import { RATE_SAMPLE, sliceRate } from "./rate.js";
import {
  defaultTimeouts,
  estimateExpireSeconds,
  SLICER_MARGIN_SECONDS,
  type SlicerState,
} from "./slicer-state.js";

export const SLICE_JOB_KIND = "slice";

/** A slice job's data: the estimate it fills, and the printer, for cancelling. */
export interface SliceJobData {
  kind: typeof SLICE_JOB_KIND;
  estimateId: string;
  printerId: string;
  /** Retries the estimate's earlier jobs used, carried over a requeue. */
  retriesUsed?: number;
  /** How many times an outage has put the estimate back on the queue. */
  requeues?: number;
  /**
   * Connections the slicer accepted and then lost, in the estimate's earlier
   * jobs: a SlicerUnreachable that is not neverConnected. Only this count,
   * never retriesUsed, makes a slicer outage fail with DOWN_AFTER_LOST_DETAIL.
   */
  lostConnections?: number;
}

/** What a slice job carries over to the next job of the same estimate. */
type Carried = Required<Pick<SliceJobData, "retriesUsed" | "requeues" | "lostConnections">>;

/** Why every live plate is being looked at: logged, nothing else. */
export type ReestimateReason = "printer" | "orca" | "startup" | "poll";

export class UnknownPrinter extends Error {
  constructor() {
    super("That printer is not in the slicer's printer list");
    this.name = "UnknownPrinter";
  }
}

/** Most printers My printers holds: far more than anyone owns, and a bound on the work. */
export const MAX_MY_PRINTERS = 20;

export { PrintersChanged };

/** Why a new My printers list was refused; message is a sentence for the page. */
export class PrinterListRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PrinterListRefused";
  }
}

/**
 * Slice job priorities. pg-boss starts the queued job with the highest
 * priority first, then the oldest. A plate someone is waiting on (a new
 * upload, or a Retry pressed on the page) goes ahead of library-wide work
 * (a printer just added, an Orca update, the poll's catch-up), so an upload
 * still gets its numbers in minutes while hours of re-estimation queue.
 * Library work is below 0, pg-boss's default, because the render and mesh
 * jobs (derived.ts) share the slicer queue and are sent with that default:
 * a new .scad or STEP file's STL, preview or mesh then runs ahead of a
 * backfill too, not after it (PR #240 review).
 */
export const SLICE_PRIORITY = Object.freeze({ waiting: 1, library: -1 });

/**
 * A job waiting in the slicer queue, as slicesThrough takes it. slicesThrough
 * and this shape are kept as the reference that the live SQL queue figures
 * (queuePositions) are tested against; the app does not call them. A slice
 * (slice: true) carries its printer and estimate, a render or mesh job
 * (derived.ts) neither.
 */
export interface QueuedWork {
  id: string;
  slice: boolean;
  printerId?: string;
  estimateId?: string;
  priority: number;
  createdOn: Date;
}

/**
 * The reference algorithm for the queue figures, no longer the live one: the
 * app reads them from the database (queuePositions), and a test checks that
 * query against this function over generated queues.
 *
 * For each printer with slices queued, how many slices run up to and
 * including its last one: the slices already running (ahead of everything),
 * then the queued slices in the order pg-boss starts them, highest priority
 * first, then oldest. There is one slicer queue and it runs one slice at a
 * time for every printer, so this, not a printer's own count, is what its
 * waiting plates take. A render or mesh job on the same queue (slice: false)
 * always takes its place but gives no printer a figure. Jobs waiting out a
 * retry delay are counted where they sit; a page's figure is "about".
 *
 * A slice takes a place only while its estimate is in pending, the set of
 * estimates still waiting to be sliced. So these take no place: the queued
 * copy of an estimate running now (it is already counted among the running),
 * and a slice that ends at once when it runs, without slicing: the job left
 * over for an estimate already finished or deleted, and a slice with no
 * estimate or a malformed one. An estimate with more than one job (an urgent
 * copy of a library job, see enqueue) is sliced once, by the first of them to
 * run, so it counts once, there.
 */
export function slicesThrough(
  jobs: ReadonlyArray<QueuedWork>,
  running: number,
  pending: ReadonlySet<string>,
): Map<string, number> {
  const order = [...jobs].sort(
    (a, b) =>
      b.priority - a.priority ||
      a.createdOn.getTime() - b.createdOn.getTime() ||
      a.id.localeCompare(b.id),
  );
  const through = new Map<string, number>();
  const seen = new Set<string>();
  let position = running;
  for (const job of order) {
    if (job.slice) {
      if (job.estimateId === undefined || !pending.has(job.estimateId)) continue;
      if (seen.has(job.estimateId)) continue;
      seen.add(job.estimateId);
    }
    position += 1;
    if (job.printerId !== undefined) through.set(job.printerId, position);
  }
  return through;
}

/** One of My printers' place in the slicer queue. */
export interface PrinterQueue {
  /** Its plate estimates still queued or slicing, at the current Orca version. */
  waiting: number;
  /**
   * Slicer jobs that run up to and including its last waiting slice, across
   * every printer, renders and meshes included, and a slice only while its
   * estimate is pending (queuePositions); at least waiting.
   */
  through: number;
}

/** What saving a new My printers list did. */
export interface SavedPrinters {
  /**
   * The printers added, each with how many plate estimates were queued for
   * it and how many slicer jobs run up to and including its last one
   * (through), the work already queued for other printers and the renders
   * ahead of it included.
   */
  added: Array<{ printerId: string; queued: number; through: number }>;
  /** The printers removed; their queued and waiting estimates were dropped. */
  removed: string[];
}

/**
 * Per-job overrides of the slicer queue's retry delay. The app leaves these
 * out and uses the queue's own (SLICER_RETRY); the tests shorten the delay.
 */
export interface SliceJobOptions {
  retryDelay?: number;
  retryDelayMax?: number;
}

/** How a slice job waits out an outage: a slicer that took no connection, or the store. */
export interface SlicerDownWait {
  /** Longest wait in one job before the plate goes back on the queue. */
  waitMs: number;
  /** How often /v1/health (or the store) is asked meanwhile. */
  pollMs: number;
  /** How many times the plate goes back on the queue before it fails. */
  requeues: number;
}

export interface EstimatesDeps {
  db: Kysely<DB>;
  boss: PgBoss;
  slicer: SlicerClient;
  store: Pick<BlobStore, "getBlobStream">;
  /**
   * The slicer's own limits, from its health answer: a job may stay active
   * as long as its upload and slice limits allow (estimateExpireSeconds),
   * and its slice request's timers follow them. The defaults for 120 s
   * plates when left out.
   */
  slicerState?: SlicerState;
  jobOptions?: SliceJobOptions;
  /** SLICER_DOWN_WAIT when left out; the tests shorten it. */
  slicerDown?: SlicerDownWait;
  /** Plates per bulk insert of the library queueing; BULK_BATCH when left out. The tests shrink it. */
  bulkBatch?: number;
  log?: (line: string) => void;
}

export interface Estimates {
  /** The printer menu: every printer /v1/profiles lists. */
  listPrinters(): Promise<Printer[]>;
  /**
   * Replaces My printers with a new list and default (add, remove, reorder,
   * or a new default, in one call). Each added printer must be in the menu,
   * and every live plate is queued for it; each removed printer's queued
   * slices are cancelled and its waiting estimates deleted, while a slice of
   * it already running finishes and is kept. A reorder or a new default
   * starts no slicing. PrinterListRefused for a list that is empty, too
   * long, names a printer twice or leaves out the default; UnknownPrinter
   * for an added printer the menu lacks. version is the printersVersion the
   * caller built the save from (the Settings page sends the one it last
   * read): PrintersChanged, and nothing changes, when it is no longer the
   * stored one, because the list or the default changed since, so a page
   * open in another window cannot undo either. Without version the save is
   * still checked against the version read here, so two saves at once
   * cannot both act on the same old read.
   */
  savePrinters(patch: {
    printers: readonly string[];
    defaultId: string;
    version?: number;
  }): Promise<SavedPrinters>;
  /**
   * Makes printerId the only printer in My printers, and the default: the
   * one-printer case of savePrinters, as the printer setting was before My
   * printers.
   */
  setPrinter(printerId: string): Promise<void>;
  /**
   * Makes sure a Platehouse estimate exists and is queued for the plate,
   * printer and Orca version; null when the file's own numbers are for that
   * printer or the plate is not on a live model.
   */
  enqueuePlate(plateId: string, printerId: string, orcaVersion: string): Promise<Estimate | null>;
  /** Queues a newly ingested file's plates for each of My printers; returns how many were queued. */
  enqueueFile(fileId: string): Promise<number>;
  /** Queues every live plate with no estimate for printer and orca, in bulk; returns how many. */
  queueLibraryFor(printer: Printer, orca: string): Promise<number>;
  /**
   * Queues every live plate that has no estimate for one of My printers and
   * the current Orca version; returns how many were queued.
   */
  reestimateAll(reason: ReestimateReason): Promise<number>;
  /** Queues a failed estimate again, from the stored file: no re-upload. */
  retryEstimate(estimateId: string): Promise<boolean>;
  /** The Orca-version poll (startup and every 10 minutes). */
  pollOrca(): Promise<{ orca: string; changed: boolean }>;
  /**
   * Each of My printers' place in the slicer queue: its plate estimates
   * still queued or slicing for the current Orca version, and how many
   * slicer jobs run up to and including its last one, every printer's work
   * and the queued renders and meshes counted (one queue, one job at a
   * time). A printer with nothing waiting is left out.
   */
  queueByPrinter(): Promise<Map<string, PrinterQueue>>;
  /**
   * Plates the slicer finishes a minute, measured from the newest finished
   * Platehouse slices of any printer and Orca version (rate.ts sliceRate);
   * null while too few have finished (issue #317).
   */
  sliceRate(): Promise<number | null>;
  /**
   * A plate's numbers for printerId, or for the default printer when it is
   * left out. Reading numbers never queues a slice.
   */
  plateNumbers(plateId: string, printerId?: string): Promise<PlateNumbers>;
  /** The plates still without numbers or a reason (display.ts), for printerId or the default printer. */
  platesWithoutNumbers(printerId?: string): Promise<string[]>;
  /** The slice job's handler. */
  runSliceJob(job: JobWithMetadata<SliceJobData>): Promise<void>;
  /** The slicer queue handlers to hand to startQueues. */
  slicerJobs: SlicerJobHandlers;
}

/** A failed estimate's detail is cut to the contract's length. */
const DETAIL_CHARS = 2000;

/** Queued slice jobs cancelled in one call. */
const CANCEL_BATCH = 1000;

/** Estimates and jobs inserted in one statement by the bulk library queueing. */
const BULK_BATCH = 500;

/** Most jobs read back when looking through the slicer queue. */
const JOB_PAGE = 100_000;

/**
 * Waiting out an outage: 30 s at most in one job, asking every 5 s, and the
 * plate back on the queue 3 times (the slicer queue's retry limit) before it
 * fails, so about 2 minutes of waits. A job may stay active for its slice
 * timeout plus 60 s, so the wait, a health check that times out (10 s) and a
 * full slice after it all fit.
 */
export const SLICER_DOWN_WAIT: SlicerDownWait = Object.freeze({
  waitMs: 30_000,
  pollMs: 5_000,
  requeues: SLICER_RETRY.retryLimit,
});

/**
 * The detail of a plate failed because the slicer took no connection all
 * the while it waited. The Orca poll queues such a plate again.
 */
export const SLICER_DOWN_DETAIL = "The slicer was not running all the while this plate waited.";

/**
 * The detail of a plate failed because its file could not be read from the
 * store. The Orca poll queues such a plate again once the store answers.
 */
export const STORE_DOWN_DETAIL = "The file could not be read from storage.";

/**
 * The detail of a plate failed by a slicer outage after it had already lost
 * a connection mid-slice (SliceJobData.lostConnections > 0). It is left out
 * of OUTAGE_DETAILS on purpose: a slicer that dies mid-slice may be dying on
 * this very plate, and queueing it again on every 10-minute Orca poll could
 * crash the slicer in a loop. The retry button still queues it.
 */
const DOWN_AFTER_LOST_DETAIL =
  "The slicer stopped during a slice of this plate and was not back in time.";

/**
 * The details of a plate the slicer refused because its sandbox is off. The
 * Orca poll queues such a plate again once health says the sandbox is on, or
 * the slicer may run unsandboxed. Kept out of OUTAGE_DETAILS: it is not an
 * outage, and the poll waits on the sandbox, not on the slicer answering.
 */
export const SANDBOX_OFF_KERNEL_DETAIL =
  "Estimates are off on this server: its kernel does not offer the sandbox they need. Activity says why.";
/** 0.1.1's sentence, which a server still running during the upgrade can write. */
export const LEGACY_SANDBOX_OFF_KERNEL_DETAIL =
  "Estimates are off on this server: its kernel is older than Linux 6.12.";
export const SANDBOX_OFF_CHECK_DETAIL =
  "Estimates are off on this server: its sandbox check failed.";
export const SANDBOX_OFF_DETAILS = [
  SANDBOX_OFF_KERNEL_DETAIL,
  LEGACY_SANDBOX_OFF_KERNEL_DETAIL,
  SANDBOX_OFF_CHECK_DETAIL,
];

/** The most sandbox-off estimates one poll queues again, so the shared slicer queue is not flooded. */
const SANDBOX_REQUEUE_LIMIT = 50;

/** The failure details the Orca poll queues again once the outage is over. */
const OUTAGE_DETAILS = [SLICER_DOWN_DETAIL, STORE_DOWN_DETAIL];

function errorDetail(error: unknown): string {
  if (error instanceof SlicerBusy) return "The slicer stayed busy with other work.";
  if (error instanceof SlicerUnreachable)
    return `The slicer could not be reached: ${error.reason}.`;
  if (error instanceof SlicerRefused) return error.message;
  if (error instanceof StoreUnavailable || error instanceof SliceBodyUnreadable) {
    return STORE_DOWN_DETAIL;
  }
  return "The slice could not be run.";
}

/** Busy, or a connection made and then lost: worth another try, using a retry. */
function isRetryable(error: unknown): boolean {
  return error instanceof SlicerBusy || error instanceof SlicerUnreachable;
}

/** A connection the slicer accepted and then lost (or that timed out). */
function isLostConnection(error: unknown): boolean {
  return error instanceof SlicerUnreachable && !error.neverConnected;
}

/**
 * Whole seconds before a retry sent as a new job starts: the backoff pg-boss
 * itself uses for the job's retry settings (a doubling delay with jitter,
 * capped at retryDelayMax), for the retry numbered retry (1 for the first).
 */
function retryDelaySeconds(
  settings: Pick<JobWithMetadata, "retryDelay" | "retryBackoff" | "retryDelayMax">,
  retry: number,
): number {
  if (!settings.retryBackoff) return Math.max(settings.retryDelay, 1);
  const step = 2 ** Math.min(16, retry) / 2;
  const delay = Math.max(settings.retryDelay, 1) * (step + step * Math.random());
  return Math.ceil(Math.min(settings.retryDelayMax ?? delay, delay));
}

type Outage = "slicer" | "store";

/**
 * A slicer that took no connection, or a store that cannot be reached or
 * dropped the read mid-file: no retry is used, and a store fault is never
 * counted as a lost slicer connection.
 */
function outageOf(error: unknown): Outage | null {
  if (error instanceof SlicerUnreachable && error.neverConnected) return "slicer";
  if (error instanceof StoreUnavailable || error instanceof SliceBodyUnreadable) return "store";
  return null;
}

function isCount(value: unknown): boolean {
  return value === undefined || (Number.isInteger(value) && (value as number) >= 0);
}

function isSliceJob(data: unknown): data is SliceJobData {
  const d = data as Partial<SliceJobData> | null;
  return (
    d !== null &&
    typeof d === "object" &&
    d.kind === SLICE_JOB_KIND &&
    typeof d.estimateId === "string" &&
    isUuid(d.estimateId) &&
    typeof d.printerId === "string" &&
    isCount(d.retriesUsed) &&
    isCount(d.requeues) &&
    isCount(d.lostConnections)
  );
}

/**
 * The live plates the library re-estimate queues for printer and orca, in
 * file and plate order: those with no Platehouse estimate for them yet, and
 * whose file does not carry its own numbers for the printer's BBL model and
 * nozzle (the clause platesWithoutNumbers uses, matching printerForFile).
 * Such a plate never gets a Platehouse estimate for that printer, so
 * fetching it would only have enqueue skip it again on every Orca poll.
 */
export async function libraryPlatesFor(
  db: Kysely<DB>,
  printer: Printer,
  orca: string,
): Promise<string[]> {
  const { rows } = await sql<{ id: string }>`
    select p.id
    ${libraryPlatesWhere(printer, orca)}
    order by f.created_at, f.id, p.index
  `.execute(db);
  return rows.map((r) => r.id);
}

/** How many plates libraryPlatesFor lists: the same filter, counted in SQL. */
export async function countLibraryPlatesFor(
  db: Kysely<DB>,
  printer: Printer,
  orca: string,
): Promise<number> {
  const { rows } = await sql<{ n: string }>`
    select count(*) as n
    ${libraryPlatesWhere(printer, orca)}
  `.execute(db);
  return Number(rows[0]?.n ?? 0);
}

function libraryPlatesWhere(printer: Printer, orca: string) {
  return sql`
    from plates p
    join files f on f.id = p.file_id
    join models m on m.id = f.model_id
    where m.trashed_at is null
      and not exists (
        select 1 from estimates e
        where e.plate_id = p.id and e.source = 'platehouse'
          and e.printer_id = ${printer.id} and e.slicer_version = ${orca}
      )
      and not exists (
        select 1 from estimates e
        where e.plate_id = p.id and e.source = 'file' and e.status = 'ok'
          and e.printer_model_id = ${printer.modelId}
          and abs(e.nozzle - ${printer.nozzle}::double precision) < ${NOZZLE_TOLERANCE}
      )
  `;
}

/**
 * The newest successful slices' start and finish times, for the time-left
 * rate. Successful slices only (a burst of quick failures, the store down say,
 * would read as a fast slicer), and only those with a start time: ones
 * finished before migration 0011 have none. Migration 0016's estimates_rate
 * index is cut to exactly these conditions; a test holds the two together.
 */
export function recentSliceRateQuery(db: Kysely<DB>) {
  return db
    .selectFrom("estimates")
    .select(["startedAt", "finishedAt"])
    .where("source", "=", "platehouse")
    .where("status", "=", "ok")
    .where("startedAt", "is not", null)
    .where("finishedAt", "is not", null)
    .orderBy("finishedAt", "desc")
    .limit(RATE_SAMPLE);
}

/**
 * The queued slicer jobs that take a place, numbered in the order pg-boss
 * starts them (counted), shared by queuePositionsQuery and queuedAheadQuery.
 * A job's printer and estimate are read only when they are JSON strings, so a
 * number or an object in either names no printer or no estimate, as when the
 * jobs are given to slicesThrough.
 */
function countedQueue() {
  return sql`
    with q as (
      select j.id, j.priority, j.created_on,
             coalesce(j.data->>'kind' = ${SLICE_JOB_KIND}, false) as is_slice,
             case when jsonb_typeof(j.data->'printerId') = 'string' then j.data->>'printerId' end as printer_id,
             case when jsonb_typeof(j.data->'estimateId') = 'string' then j.data->>'estimateId' end as estimate_id,
             e.id is not null as estimate_pending
        from ${BOSS_JOB} j
        left join estimates e
          on e.id::text = j.data->>'estimateId' and e.status = 'pending'
       where j.name = ${QUEUE.slicer} and j.state < 'active'
    ), firsts as (
      select *, row_number() over (
               partition by case when is_slice then estimate_id end
               order by priority desc, created_on, id) as nth
        from q
       where not is_slice or estimate_pending
    ), counted as (
      select printer_id, is_slice,
             row_number() over (order by priority desc, created_on, id) as pos
        from firsts
       where not is_slice or nth = 1
    )
  `;
}

/** The SQL behind queuePositions, kept at module level so a test can read its plan. */
export function queuePositionsQuery() {
  return sql<{ printerId: string; through: number }>`
    ${countedQueue()}
    select printer_id as "printerId", max(pos)::int as through
      from counted
     where is_slice and printer_id is not null
     group by printer_id
  `;
}

/** The SQL behind queuedAhead: how many queued slicer jobs take a place. */
export function queuedAheadQuery() {
  return sql<{ ahead: number }>`
    ${countedQueue()}
    select count(*)::int as ahead from counted
  `;
}

/**
 * For each printer with a slice queued, the place of its last one among the
 * queued slicer jobs, counted from 1 (slicesThrough, worked out in SQL so no
 * job is read into memory): highest priority first, then oldest, then by id.
 * A job that is not a slice always counts. A slice counts only while its
 * estimate is pending, and an estimate with several jobs counts once, at its
 * first. A slice for an estimate running now takes no place, because that
 * estimate is already counted among the running. One for an estimate
 * finished or deleted, or with no estimate or a malformed one, ends at once
 * when it runs, so it takes no place either. The estimate is matched as text
 * (estimates.id::text), so a job's value that is not a uuid, a number or a
 * missing key matches no row instead of failing the query. The jobs are
 * joined to the pending estimates (a left join on the primary key, so no job
 * is repeated), which keeps the plan one pass however large the queue gets,
 * not a scan of the estimates for each job.
 */
export async function queuePositions(db: Kysely<DB>): Promise<Map<string, number>> {
  const { rows } = await queuePositionsQuery().execute(db);
  return new Map(rows.map((row) => [row.printerId, row.through]));
}

/**
 * How many queued slicer jobs take a place (queuePositions' count, every
 * printer's slices and the render and mesh jobs together); 0 when nothing is
 * queued.
 */
export async function queuedAhead(db: Kysely<DB>): Promise<number> {
  const { rows } = await queuedAheadQuery().execute(db);
  return rows[0]?.ahead ?? 0;
}

export function createEstimates(deps: EstimatesDeps): Estimates {
  const { db, boss, slicer, store } = deps;
  const slicerDown = deps.slicerDown ?? SLICER_DOWN_WAIT;
  const log = deps.log ?? ((line: string) => console.error(`estimates: ${line}`));
  const repos: Repos = createRepos(db);
  const slicerState: SlicerState = deps.slicerState ?? {
    current: async () => ({ timeouts: defaultTimeouts(120), sandbox: null }),
  };
  // pg-boss takes retryDelayMax on a job only beside retryBackoff: true, so
  // an override of the delay restates the queue's backoff (SLICER_RETRY).
  const retryOverrides =
    deps.jobOptions && Object.keys(deps.jobOptions).length > 0
      ? { ...deps.jobOptions, retryBackoff: SLICER_RETRY.retryBackoff }
      : {};

  // The /v1/profiles answer, kept until the poll sees another Orca version.
  let profilesCache: Profiles | null = null;

  async function profiles(): Promise<Profiles> {
    profilesCache ??= await slicer.profiles();
    return profilesCache;
  }

  async function listPrinters(): Promise<Printer[]> {
    return [...(await profiles()).printers];
  }

  /** settings.last_orca_version, or the slicer's version stored now if none is yet. */
  async function currentOrca(): Promise<string> {
    const stored = (await repos.settings.get()).lastOrcaVersion;
    if (stored !== null) return stored;
    const { orca } = await slicer.health();
    await repos.settings.update({ lastOrcaVersion: orca });
    return orca;
  }

  /** The options every slice job carries, for send and for the bulk insert alike. */
  function slicePlan(timeouts: SlicerTimeouts) {
    return { expireInSeconds: estimateExpireSeconds(timeouts), ...retryOverrides };
  }

  async function sendSlice(
    estimate: Estimate,
    priority: number,
    carried: Carried | null = null,
    startAfterSeconds?: number,
  ): Promise<void> {
    const data: SliceJobData = {
      kind: SLICE_JOB_KIND,
      estimateId: estimate.id,
      printerId: estimate.printerId,
      ...(carried ?? {}),
    };
    const { timeouts } = await slicerState.current();
    await boss.send(QUEUE.slicer, data, {
      ...slicePlan(timeouts),
      priority,
      ...(startAfterSeconds === undefined ? {} : { startAfter: startAfterSeconds }),
    });
  }

  /** The plate's file and blob, when its model is live. */
  async function liveTarget(plateId: string) {
    return db
      .selectFrom("plates")
      .innerJoin("files", "files.id", "plates.fileId")
      .innerJoin("models", "models.id", "files.modelId")
      .innerJoin("blobs", "blobs.id", "files.blobId")
      .select(["plates.index", "files.id as fileId", "files.size", "blobs.key"])
      .where("plates.id", "=", plateId)
      .where("models.trashedAt", "is", null)
      .executeTakeFirst();
  }

  /** Whether the estimate has a job waiting in the queue at priority or higher. */
  async function queuedAtLeast(estimateId: string, priority: number): Promise<boolean> {
    const jobs = await boss.findJobs<SliceJobData>(QUEUE.slicer, {
      queued: true,
      data: { kind: SLICE_JOB_KIND, estimateId },
      limit: JOB_PAGE,
    });
    return jobs.some((job) => job.priority >= priority);
  }

  async function enqueue(
    plateId: string,
    printer: Printer,
    orcaVersion: string,
    priority: number = SLICE_PRIORITY.library,
  ): Promise<{ estimate: Estimate | null; queued: boolean }> {
    if (!isUuid(plateId) || (await liveTarget(plateId)) === undefined) {
      return { estimate: null, queued: false };
    }
    const own = await db
      .selectFrom("estimates")
      .select(["printerModelId", "nozzle"])
      .where("plateId", "=", plateId)
      .where("source", "=", "file")
      .where("status", "=", "ok")
      .execute();
    if (own.some((row) => printerForFile(row, [printer]) !== undefined)) {
      return { estimate: null, queued: false };
    }
    const existing = await repos.estimates.current(plateId, printer.id, orcaVersion);
    if (existing) {
      // Already waiting, but perhaps only as library work: the Orca poll can
      // queue a new file's plates in the moment between ingest storing them
      // and the upload queueing them. A plate someone is waiting on then gets
      // an urgent copy of its job, so it does not wait behind a backfill. The
      // copy that runs second finds the estimate finished and ends at once,
      // and the queue's figures count the estimate once (slicesThrough).
      if (
        existing.status === "pending" &&
        priority > SLICE_PRIORITY.library &&
        !(await queuedAtLeast(existing.id, priority))
      ) {
        await sendSlice(existing, priority);
        return { estimate: existing, queued: true };
      }
      return { estimate: existing, queued: false };
    }
    const estimate = await repos.estimates.upsertPending({
      plateId,
      printerId: printer.id,
      printerModelId: printer.modelId,
      nozzle: printer.nozzle,
      slicer: PLATEHOUSE_SLICER,
      slicerVersion: orcaVersion,
    });
    if (estimate.status !== "pending") return { estimate, queued: false };
    await sendSlice(estimate, priority);
    return { estimate, queued: true };
  }

  /**
   * My printers that the slicer can estimate for, the default first and the
   * rest in list order. A listed printer the menu no longer has (an Orca
   * update renamed its preset) is left out, and logged: nothing can be
   * sliced for it until the user replaces it. UnknownPrinter when that leaves
   * none, as for the one printer before My printers.
   */
  async function slicedPrinters(): Promise<Printer[]> {
    const { printerId, myPrinters } = await repos.settings.get();
    const menu = await listPrinters();
    const order = [printerId, ...myPrinters.filter((id) => id !== printerId)];
    const out: Printer[] = [];
    for (const id of order) {
      const printer = menu.find((p) => p.id === id);
      if (printer === undefined) log(`${id} is in My printers but not in the slicer's menu`);
      else out.push(printer);
    }
    if (out.length === 0) throw new UnknownPrinter();
    return out;
  }

  /** Whether printerId is one of My printers now. */
  async function isListed(printerId: string): Promise<boolean> {
    return (await repos.settings.get()).myPrinters.includes(printerId);
  }

  /**
   * Queues every live plate that has no estimate for printer and orca;
   * returns how many. In bulk: a batch of pending estimates in one insert,
   * then their jobs in one insert, so a library of thousands is a few
   * statements rather than several per plate. A batch's estimates and their
   * jobs commit together, in one transaction, so neither a crash nor an
   * overlapping poll's recoverLost ever sees a batch's estimates without
   * jobs. A pass that tries the same plates meanwhile waits on the unique
   * key, then skips them, so each plate is queued once. There is one
   * transaction per batch, so a large library never holds one long
   * transaction. Rejects when a batch fails, with the batches before it
   * committed.
   */
  async function queueLibraryFor(printer: Printer, orca: string): Promise<number> {
    const plateIds = await libraryPlatesFor(db, printer, orca);
    if (plateIds.length === 0) return 0;
    const { timeouts } = await slicerState.current();
    const plan = slicePlan(timeouts);
    const batchSize = deps.bulkBatch ?? BULK_BATCH;
    let queued = 0;
    for (let i = 0; i < plateIds.length; i += batchSize) {
      const batch = plateIds.slice(i, i + batchSize);
      queued += await db.transaction().execute(async (trx) => {
        const { rows } = await sql<{ id: string }>`
          insert into estimates
            (id, plate_id, source, printer_id, printer_model_id, nozzle, slicer, slicer_version)
          select t.id, t.plate_id, 'platehouse', ${printer.id}, ${printer.modelId},
                 ${printer.nozzle}::double precision, ${PLATEHOUSE_SLICER}, ${orca}
          from unnest(${batch.map(() => uuidv7())}::uuid[], ${batch}::uuid[]) as t(id, plate_id)
          on conflict on constraint estimates_key do nothing
          returning id
        `.execute(trx);
        if (rows.length === 0) return 0;
        await boss.insert(
          QUEUE.slicer,
          rows.map((row) => ({
            data: { kind: SLICE_JOB_KIND, estimateId: row.id, printerId: printer.id },
            priority: SLICE_PRIORITY.library,
            ...plan,
          })),
          { db: bossDb(trx) },
        );
        return rows.length;
      });
    }
    return queued;
  }

  async function enqueuePlate(
    plateId: string,
    printerId: string,
    orcaVersion: string,
  ): Promise<Estimate | null> {
    const printer = (await listPrinters()).find((p) => p.id === printerId);
    if (!printer) throw new UnknownPrinter();
    return (await enqueue(plateId, printer, orcaVersion)).estimate;
  }

  async function enqueueFile(fileId: string): Promise<number> {
    if (!isUuid(fileId)) return 0;
    const printers = await slicedPrinters();
    const orca = await currentOrca();
    const plates = await repos.plates.listForFile(fileId);
    let queued = 0;
    // Printer by printer: every plate of the file for the default printer,
    // then for each other printer in list order, so the default lands first.
    for (const printer of printers) {
      for (const plate of plates) {
        if ((await enqueue(plate.id, printer, orca, SLICE_PRIORITY.waiting)).queued) queued += 1;
      }
    }
    return queued;
  }

  async function reestimateAll(reason: ReestimateReason): Promise<number> {
    const printers = await slicedPrinters();
    const orca = await currentOrca();
    let total = 0;
    for (const printer of printers) {
      const queued = await queueLibraryFor(printer, orca);
      if (queued > 0) log(`queued ${queued} estimate(s) for ${printer.id} (${reason})`);
      total += queued;
    }
    return total;
  }

  /**
   * Cancels the queued slice jobs of printers no longer in My printers and
   * deletes their waiting estimates. A slice of one that is running now
   * finishes and is kept; one that starts later drops itself (runSliceJob).
   */
  async function dropUnlisted(myPrinters: readonly string[]): Promise<void> {
    // Only the ids are read: the jobs themselves never come into memory.
    const { rows } = await sql<{ id: string }>`
      select id from ${BOSS_JOB}
       where name = ${QUEUE.slicer}
         and state < 'active'
         and data->>'kind' = ${SLICE_JOB_KIND}
         and coalesce(data->>'printerId', '') <> all(${[...myPrinters]}::text[])
    `.execute(db);
    for (let i = 0; i < rows.length; i += CANCEL_BATCH) {
      await boss.cancel(
        QUEUE.slicer,
        rows.slice(i, i + CANCEL_BATCH).map((row) => row.id),
      );
    }
    await db
      .deleteFrom("estimates")
      .where("source", "=", "platehouse")
      .where("status", "=", "pending")
      .where("printerId", "not in", [...myPrinters])
      .execute();
  }

  async function savePrinters(patch: {
    printers: readonly string[];
    defaultId: string;
    version?: number;
  }): Promise<SavedPrinters> {
    const printers = [...patch.printers];
    if (printers.length === 0) {
      throw new PrinterListRefused("My printers needs at least one printer.");
    }
    if (printers.length > MAX_MY_PRINTERS) {
      throw new PrinterListRefused(`My printers holds at most ${MAX_MY_PRINTERS} printers.`);
    }
    if (new Set(printers).size !== printers.length) {
      throw new PrinterListRefused("Each printer can be in My printers only once.");
    }
    if (!printers.includes(patch.defaultId)) {
      throw new PrinterListRefused("The default printer must be one of My printers.");
    }
    const read = await repos.settings.get();
    if (patch.version !== undefined && read.printersVersion !== patch.version) {
      throw new PrintersChanged();
    }
    const before = read.myPrinters;
    const addedIds = printers.filter((id) => !before.includes(id));
    const removed = before.filter((id) => !printers.includes(id));
    // Only an added printer must be in the menu: one already listed stays
    // even after the slicer stops offering it, so the page can show it.
    const menu = addedIds.length === 0 ? [] : await listPrinters();
    const added = addedIds.map((id) => {
      const printer = menu.find((p) => p.id === id);
      if (printer === undefined) throw new UnknownPrinter();
      return printer;
    });
    // Saved only while the version is still the one read here, which added
    // and removed were worked out from (the repo checks it under a lock).
    await repos.settings.savePrinters({
      printers,
      defaultId: patch.defaultId,
      version: read.printersVersion,
    });
    if (removed.length > 0) {
      await dropUnlisted(printers);
      log(`removed ${removed.join(", ")} from My printers; its waiting estimates were dropped`);
    }
    const out: SavedPrinters = { added: [], removed };
    if (added.length > 0) {
      const orca = await currentOrca();
      const queuedFor: Array<{ printerId: string; queued: number }> = [];
      for (const printer of added) {
        // Counted here and queued by the poll sent below, so the save answers
        // at once however large the library is (#461).
        const queued = await countLibraryPlatesFor(db, printer, orca);
        log(`added ${printer.id} to My printers; ${queued} estimate(s) to queue`);
        queuedFor.push({ printerId: printer.id, queued });
      }
      // Read before the poll is sent, so the figure is the work queued before
      // this save: plates the poll queues in the same pass, for other printers
      // or for a second added printer, are not in it.
      const [running, ahead] = await Promise.all([runningCount(), queuedAhead(db)]);
      // The added printer's plates are queued by this poll job, and the job
      // needs the slicer to answer its health check, so while the slicer is
      // down they wait for the next scheduled poll. The list is already saved,
      // so a send that fails is logged and the next poll queues them.
      try {
        await boss.send(QUEUE.maintenance, { task: MAINTENANCE_TASKS.pollOrca }, { retryLimit: 0 });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(
          `could not send the poll that queues the plates of ${added.map((p) => p.id).join(", ")}: ${message}; the next scheduled poll, within 10 minutes, queues them`,
        );
      }
      // The wait is about: this save's own plates come after the slices and
      // renders already queued and the slice running now.
      for (const { printerId, queued } of queuedFor) {
        out.added.push({ printerId, queued, through: running + ahead + queued });
      }
    }
    return out;
  }

  async function setPrinter(printerId: string): Promise<void> {
    await savePrinters({ printers: [printerId], defaultId: printerId });
  }

  /**
   * Queues a failed estimate of one of My printers again. A Retry pressed on
   * the page goes ahead of library-wide work; the poll's requeue of outage
   * failures does not.
   */
  async function retryEstimate(
    estimateId: string,
    priority: number = SLICE_PRIORITY.waiting,
  ): Promise<boolean> {
    if (!isUuid(estimateId)) return false;
    const row = await db
      .selectFrom("estimates")
      .selectAll()
      .where("id", "=", estimateId)
      .executeTakeFirst();
    if (row?.source !== "platehouse" || row.status !== "failed" || !row.slicerVersion) {
      return false;
    }
    if (!(await isListed(row.printerId))) return false;
    if ((await liveTarget(row.plateId)) === undefined) return false;
    const estimate = await repos.estimates.upsertPending({
      plateId: row.plateId,
      printerId: row.printerId,
      printerModelId: row.printerModelId,
      nozzle: row.nozzle,
      slicer: row.slicer ?? PLATEHOUSE_SLICER,
      slicerVersion: row.slicerVersion,
    });
    if (estimate.status !== "pending") return false;
    await sendSlice(estimate, priority);
    return true;
  }

  async function recordFailed(
    estimateId: string,
    failure: { code: number | null; reason: string; detail: string },
  ): Promise<void> {
    await db
      .updateTable("estimates")
      .set({
        status: "failed",
        timeSeconds: null,
        weightGrams: null,
        failureCode: failure.code,
        failureReason: failure.reason,
        failureDetail: failure.detail.slice(0, DETAIL_CHARS),
        movedToBed: false,
        finishedAt: sql`now()`,
      })
      .where("id", "=", estimateId)
      .where("status", "in", ["pending", "running"])
      .execute();
  }

  async function recordOk(estimate: Estimate, fileId: string, result: SliceOk): Promise<void> {
    // The slicer may have been upgraded since the estimate was queued: the
    // numbers are recorded under the version that produced them, unless an
    // estimate for that version already exists.
    if (result.orca !== estimate.slicerVersion) {
      const other = await repos.estimates.current(
        estimate.plateId,
        estimate.printerId,
        result.orca,
      );
      if (other) {
        await db.deleteFrom("estimates").where("id", "=", estimate.id).execute();
        return;
      }
    }
    // filamentProfiles names a preset per project slot, in slot order. The
    // file's filament list (file_filaments) is that slot list, read by the
    // same parser; when the two do not line up, no preset is claimed.
    const slots = await db
      .selectFrom("fileFilaments")
      .select("slot")
      .where("fileId", "=", fileId)
      .orderBy("slot")
      .execute();
    const presets = new Map<number, string | null>();
    if (slots.length === result.filamentProfiles.length) {
      slots.forEach(({ slot }, i) => {
        presets.set(slot, result.filamentProfiles[i] ?? null);
      });
    }
    await inTransaction(db, async (trx) => {
      const updated = await trx
        .updateTable("estimates")
        .set({
          status: "ok",
          slicerVersion: result.orca,
          processProfile: result.process,
          filamentProfiles: result.filamentProfiles,
          timeSeconds: Math.round(result.timeSeconds),
          weightGrams: result.weightGrams,
          failureCode: null,
          failureReason: null,
          failureDetail: null,
          movedToBed: result.moved === true,
          finishedAt: sql`now()`,
        })
        .where("id", "=", estimate.id)
        .where("status", "=", "running")
        .executeTakeFirst();
      if (Number(updated.numUpdatedRows) === 0) return;
      await trx.deleteFrom("estimateFilaments").where("estimateId", "=", estimate.id).execute();
      if (result.filaments.length === 0) return;
      await trx
        .insertInto("estimateFilaments")
        .values(
          result.filaments.map((f) => {
            const known = presets.has(f.slot);
            const profile = known ? (presets.get(f.slot) ?? null) : null;
            return {
              estimateId: estimate.id,
              slot: f.slot,
              type: f.type,
              color: f.color,
              grams: f.grams,
              profile,
              profileSource: known ? profileSourceOf(profile) : null,
            };
          }),
        )
        .execute();
    });
  }

  async function runSliceJob(job: JobWithMetadata<SliceJobData>): Promise<void> {
    if (!isSliceJob(job.data)) throw new Error("slice job without a valid estimate id");
    const estimate = await db
      .selectFrom("estimates")
      .selectAll()
      .where("id", "=", job.data.estimateId)
      .executeTakeFirst();
    // Gone (superseded), finished already (a duplicate job), or failed and
    // not retried: nothing to do.
    if (
      estimate?.source !== "platehouse" ||
      (estimate.status !== "pending" && estimate.status !== "running")
    ) {
      return;
    }
    const target = await liveTarget(estimate.plateId);
    if (!(await isListed(estimate.printerId)) || target === undefined) {
      // Its printer left My printers, or its model went to the trash.
      await db
        .deleteFrom("estimates")
        .where("id", "=", estimate.id)
        .where("status", "in", ["pending", "running"])
        .execute();
      return;
    }
    const full: Estimate = { ...estimate, filaments: [] };
    // Retries this estimate has used so far, and the connections it lost,
    // its earlier jobs' included.
    const carried: Carried = {
      retriesUsed: (job.data.retriesUsed ?? 0) + job.retryCount,
      requeues: job.data.requeues ?? 0,
      lostConnections: job.data.lostConnections ?? 0,
    };
    // Queued under shorter limits than the slicer has now, pg-boss could
    // expire this job while it is slicing: send it again with the expiry the
    // limits need, and leave the slicer alone.
    const neededExpiry = estimateExpireSeconds((await slicerState.current()).timeouts);
    if (neededExpiry > job.expireInSeconds) {
      await backToPending(estimate.id);
      await sendSlice(full, job.priority, carried);
      console.warn(`estimates: estimate ${estimate.id} sent again with a ${neededExpiry} s expiry`);
      return;
    }
    // started_at is when this attempt began work (0011): finished_at minus it
    // is the slicer's time on the plate, which the settings page's rate is
    // measured from (rate.ts). A retry or a requeue sets it again here.
    await db
      .updateTable("estimates")
      .set({ status: "running", attempts: sql`attempts + 1`, startedAt: sql`now()` })
      .where("id", "=", estimate.id)
      .execute();
    const waitUntil = Date.now() + slicerDown.waitMs;
    for (;;) {
      try {
        const { timeouts } = await slicerState.current();
        const body = await store.getBlobStream(target.key);
        const result = await slicer.slice({
          printerId: estimate.printerId,
          plate: target.index,
          body,
          size: target.size,
          timeouts: {
            uploadMs: timeouts.uploadSeconds * 1000,
            answerMs: (timeouts.sliceSeconds + SLICER_MARGIN_SECONDS) * 1000,
          },
        });
        if (result.status === "ok") {
          await recordOk(full, target.fileId, result);
        } else {
          await recordFailed(estimate.id, result);
        }
        return;
      } catch (error) {
        if (error instanceof SlicerSandboxOff) {
          await recordFailed(estimate.id, {
            code: null,
            reason: "slicer_error",
            detail:
              error.reason === "old_kernel" ? SANDBOX_OFF_KERNEL_DETAIL : SANDBOX_OFF_CHECK_DETAIL,
          });
          return;
        }
        const outage = outageOf(error);
        if (outage !== null) {
          // The slicer never saw this plate, or its file could not be read
          // (at the start or partway through): no retry is used.
          if (await outageOver(outage, waitUntil)) {
            // The wait was the outage, not the slicer at work: the attempt
            // starts again now.
            await db
              .updateTable("estimates")
              .set({ startedAt: sql`now()` })
              .where("id", "=", estimate.id)
              .where("status", "=", "running")
              .execute();
            continue;
          }
          await requeue(full, job.priority, carried, outage);
          return;
        }
        if (isRetryable(error) && carried.retriesUsed < job.retryLimit) {
          await backToPending(estimate.id);
          if (isLostConnection(error)) {
            // pg-boss would retry this job with its data unchanged, so the
            // retry goes out as a new job that counts the lost connection.
            const retry = carried.retriesUsed + 1;
            await sendSlice(
              full,
              job.priority,
              { ...carried, retriesUsed: retry, lostConnections: carried.lostConnections + 1 },
              retryDelaySeconds(job, retry),
            );
            return;
          }
          throw error;
        }
        await recordFailed(estimate.id, {
          code: null,
          reason: "slicer_error",
          detail: errorDetail(error),
        });
        return;
      }
    }
  }

  async function backToPending(estimateId: string): Promise<void> {
    await db
      .updateTable("estimates")
      .set({ status: "pending" })
      .where("id", "=", estimateId)
      .where("status", "=", "running")
      .execute();
  }

  /**
   * Waits until /v1/health answers or the time is up; true when it answered.
   * The job holds the singleton queue's one slot meanwhile, so no other slice
   * starts and fails against the same outage.
   */
  async function slicerBack(until: number): Promise<boolean> {
    for (;;) {
      const left = until - Date.now();
      if (left <= 0) return false;
      await sleep(Math.min(slicerDown.pollMs, left));
      try {
        await slicer.health();
        return true;
      } catch {
        // Still down.
      }
    }
  }

  /**
   * Waits out an outage until the time is up; true when it is worth trying
   * again. The store has no health check of its own here, so for a store
   * outage the next read is the check.
   */
  async function outageOver(outage: Outage, until: number): Promise<boolean> {
    if (outage === "slicer") return slicerBack(until);
    const left = until - Date.now();
    if (left <= 0) return false;
    await sleep(Math.min(slicerDown.pollMs, left));
    return true;
  }

  /**
   * Still down after the wait: the plate goes back on the queue as a new job
   * carrying the retries and lost connections it used, and this job ends, so
   * a short outage is waited out a job at a time rather than failing the
   * plate. Once it has gone back slicerDown.requeues times, the plate fails
   * with slicer_error. A slicer outage after a lost connection fails with
   * DOWN_AFTER_LOST_DETAIL, which the poll leaves alone (see there); after
   * anything else, a busy answer included, with SLICER_DOWN_DETAIL, which
   * the poll queues again.
   */
  async function requeue(
    estimate: Estimate,
    priority: number,
    carried: Carried,
    outage: Outage,
  ): Promise<void> {
    const { requeues } = carried;
    if (requeues >= slicerDown.requeues) {
      const detail =
        outage === "store"
          ? STORE_DOWN_DETAIL
          : carried.lostConnections > 0
            ? DOWN_AFTER_LOST_DETAIL
            : SLICER_DOWN_DETAIL;
      await recordFailed(estimate.id, { code: null, reason: "slicer_error", detail });
      log(
        `estimate ${estimate.id}: the ${outage} is still down after ${requeues} requeue(s); failed`,
      );
      return;
    }
    await backToPending(estimate.id);
    await sendSlice(estimate, priority, { ...carried, requeues: requeues + 1 });
    log(
      `estimate ${estimate.id}: the ${outage} is down; back on the queue (${requeues + 1} of ${slicerDown.requeues})`,
    );
  }

  /** Whether the store answers a read of key; only a store outage counts as no. */
  async function storeAnswers(key: string): Promise<boolean> {
    try {
      (await store.getBlobStream(key)).destroy();
      return true;
    } catch (error) {
      return !(error instanceof StoreUnavailable);
    }
  }

  /**
   * Queues again the estimates an outage failed (SLICER_DOWN_DETAIL and
   * STORE_DOWN_DETAIL) for My printers and this Orca version. The
   * poll calls it only once /v1/health has answered. Store failures are
   * queued only when the store answers a read, and one read per poll stands
   * for the whole store: the file of the first store-failed plate that is
   * still live is read, and that answer decides every store failure in the
   * same poll (the store is one bucket).
   */
  async function requeueOutageFailures(orca: string): Promise<void> {
    const { myPrinters } = await repos.settings.get();
    const failed = await db
      .selectFrom("estimates")
      .select(["id", "plateId", "failureDetail"])
      .where("source", "=", "platehouse")
      .where("status", "=", "failed")
      .where("failureCode", "is", null)
      .where("failureReason", "=", "slicer_error")
      .where("failureDetail", "in", OUTAGE_DETAILS)
      .where("printerId", "in", myPrinters)
      .where("slicerVersion", "=", orca)
      .orderBy("createdAt")
      .execute();
    let storeUp: boolean | undefined;
    let queued = 0;
    for (const row of failed) {
      if (row.failureDetail === STORE_DOWN_DETAIL) {
        const target = await liveTarget(row.plateId);
        if (target === undefined) continue;
        storeUp ??= await storeAnswers(target.key);
        if (!storeUp) continue;
      }
      if (await retryEstimate(row.id, SLICE_PRIORITY.library)) queued += 1;
    }
    if (queued > 0) log(`queued ${queued} estimate(s) again that an outage had failed`);
  }

  /**
   * Queues again the estimates a sandbox that was off failed
   * (SANDBOX_OFF_DETAILS, matched exactly) for My printers and this Orca
   * version, at most SANDBOX_REQUEUE_LIMIT a poll. The poll calls it only
   * when the sandbox is on, or off with the slicer allowed to run
   * unsandboxed. Each goes through retryEstimate, which makes it pending
   * first, so the next poll finds it no longer failed. Only estimates whose
   * plate retryEstimate can still queue are read (its file's model neither
   * in the trash nor being purged, as liveTarget joins it), so estimates
   * left failed in the trash never fill the batch.
   */
  async function requeueSandboxOffFailures(orca: string): Promise<void> {
    const { myPrinters } = await repos.settings.get();
    const failed = await db
      .selectFrom("estimates")
      .innerJoin("plates", "plates.id", "estimates.plateId")
      .innerJoin("files", "files.id", "plates.fileId")
      .innerJoin("models", "models.id", "files.modelId")
      .innerJoin("blobs", "blobs.id", "files.blobId")
      .select("estimates.id")
      .where("estimates.source", "=", "platehouse")
      .where("estimates.status", "=", "failed")
      .where("estimates.failureCode", "is", null)
      .where("estimates.failureReason", "=", "slicer_error")
      .where("estimates.failureDetail", "in", SANDBOX_OFF_DETAILS)
      .where("estimates.printerId", "in", myPrinters)
      .where("estimates.slicerVersion", "=", orca)
      .where("models.trashedAt", "is", null)
      .where("models.purgeStartedAt", "is", null)
      .orderBy("estimates.createdAt")
      .orderBy("estimates.id")
      .limit(SANDBOX_REQUEUE_LIMIT)
      .execute();
    let queued = 0;
    for (const row of failed) {
      if (await retryEstimate(row.id, SLICE_PRIORITY.library)) queued += 1;
    }
    if (queued > 0)
      log(`queued ${queued} estimate(s) again that a sandbox that was off had failed`);
  }

  /**
   * Queues again, once, the estimates the slicer refused as too big for the
   * bed (-50 bed_too_small). 0.1.1 refused them before plates could be moved
   * onto the bed, and they are stored for the same OrcaSlicer version, so
   * nothing else would slice them again. The poll calls it only when the
   * sandbox is on and the slicer's health says canMove: an older slicer
   * ignores move=1 and would refuse them again, and the flag would then keep
   * them from ever being tried. The settings flag is set after every one is queued, so a
   * throw leaves it unset and the next poll tries again. Like the sandbox
   * requeue it takes only plates retryEstimate can still queue, but with no
   * limit, because it runs once.
   */
  async function requeueBedTooSmallOnce(orca: string): Promise<void> {
    const { myPrinters, bedTooSmallRequeued } = await repos.settings.get();
    if (bedTooSmallRequeued) return;
    const failed = await db
      .selectFrom("estimates")
      .innerJoin("plates", "plates.id", "estimates.plateId")
      .innerJoin("files", "files.id", "plates.fileId")
      .innerJoin("models", "models.id", "files.modelId")
      .select("estimates.id")
      .where("estimates.source", "=", "platehouse")
      .where("estimates.status", "=", "failed")
      .where("estimates.failureReason", "=", "bed_too_small")
      .where("estimates.failureCode", "=", -50)
      .where("estimates.printerId", "in", myPrinters)
      .where("estimates.slicerVersion", "=", orca)
      .where("models.trashedAt", "is", null)
      .where("models.purgeStartedAt", "is", null)
      .orderBy("estimates.createdAt")
      .orderBy("estimates.id")
      .execute();
    let queued = 0;
    for (const row of failed) {
      if (await retryEstimate(row.id, SLICE_PRIORITY.library)) queued += 1;
    }
    await repos.settings.update({ bedTooSmallRequeued: true });
    log(`queued ${queued} estimate(s) again that the slicer had refused as too big for the bed`);
  }

  /** The estimate ids that have a slice job queued, waiting for a retry, or running now. */
  async function estimatesWithLiveJob(): Promise<Set<string>> {
    const { rows } = await sql<{ id: string }>`
      select distinct data->>'estimateId' as id from ${BOSS_JOB}
       where name = ${QUEUE.slicer}
         and state in ('created', 'retry', 'active')
         and data->>'kind' = ${SLICE_JOB_KIND}
         and data->>'estimateId' is not null
    `.execute(db);
    return new Set(rows.map((row) => row.id));
  }

  /**
   * Estimates that say pending or running while no job of theirs is queued
   * or active: a running one fails with slicer_error, a pending one is
   * queued again. One query lists every estimate that has a live job, the
   * one slicing now included.
   */
  async function recoverLost(): Promise<void> {
    // Read the estimates before the jobs. queueLibraryFor commits a batch's
    // estimates and jobs together, so this order never shows estimates without
    // their jobs; reading jobs first would, and a duplicate job would be sent.
    const waiting = await db
      .selectFrom("estimates")
      .selectAll()
      .where("source", "=", "platehouse")
      .where("status", "in", ["pending", "running"])
      .execute();
    if (waiting.length === 0) return;
    const live = await estimatesWithLiveJob();
    for (const row of waiting) {
      if (live.has(row.id)) continue;
      if (row.status === "running") {
        await db
          .updateTable("estimates")
          .set({
            status: "failed",
            failureCode: null,
            failureReason: "slicer_error",
            failureDetail: "The slice was lost before it finished.",
            finishedAt: sql`now()`,
          })
          .where("id", "=", row.id)
          .where("status", "=", "running")
          .execute();
      } else {
        await sendSlice({ ...row, filaments: [] }, SLICE_PRIORITY.library);
      }
    }
  }

  async function pollOrca(): Promise<{ orca: string; changed: boolean }> {
    const health = await slicer.health();
    const { orca } = health;
    const stored = (await repos.settings.get()).lastOrcaVersion;
    const changed = orca !== stored;
    if (profilesCache !== null && profilesCache.orca !== orca) profilesCache = null;
    if (changed) {
      await repos.settings.update({ lastOrcaVersion: orca });
      log(`slicer reports Orca ${orca} (was ${stored ?? "unknown"})`);
    }
    await recoverLost();
    await requeueOutageFailures(orca);
    const { sandbox } = health;
    if (sandbox.state === "on" || (sandbox.state === "off" && sandbox.allowUnsandboxed)) {
      await requeueSandboxOffFailures(orca);
    }
    if (sandbox.state === "on" && health.canMove === true) await requeueBedTooSmallOnce(orca);
    await reestimateAll(changed ? "orca" : "poll");
    return { orca, changed };
  }

  /** How many Platehouse slices are running now, for any printer. */
  async function runningCount(): Promise<number> {
    const row = await db
      .selectFrom("estimates")
      .select(sql<number>`count(*)::int`.as("n"))
      .where("source", "=", "platehouse")
      .where("status", "=", "running")
      .executeTakeFirstOrThrow();
    return row.n;
  }

  async function queueByPrinter(): Promise<Map<string, PrinterQueue>> {
    const { myPrinters, lastOrcaVersion } = await repos.settings.get();
    const [rows, running, positions] = await Promise.all([
      db
        .selectFrom("estimates")
        .select(["printerId", sql<number>`count(*)::int`.as("n")])
        .where("source", "=", "platehouse")
        .where("status", "in", ["pending", "running"])
        .where("printerId", "in", myPrinters)
        .where((eb) =>
          lastOrcaVersion === null
            ? eb("slicerVersion", "is", null)
            : eb("slicerVersion", "=", lastOrcaVersion),
        )
        .groupBy("printerId")
        .execute(),
      // A slice running now, for any printer, runs before anything queued.
      runningCount(),
      // Render and mesh jobs too: they share the queue, and the ones ahead
      // of a printer's slices are part of its wait.
      queuePositions(db),
    ]);
    return new Map(
      rows.map((r) => [
        r.printerId,
        // A printer whose only work is the slice running now is through at
        // the running count; an estimate whose job was lost (the poll queues
        // it again) still counts as its own waiting plate.
        { waiting: r.n, through: Math.max(running + (positions.get(r.printerId) ?? 0), r.n) },
      ]),
    );
  }

  async function recentSliceRate(): Promise<number | null> {
    const rows = await recentSliceRateQuery(db).execute();
    return sliceRate(
      rows.flatMap((r) =>
        r.startedAt === null || r.finishedAt === null
          ? []
          : [{ startedAt: r.startedAt, finishedAt: r.finishedAt }],
      ),
    );
  }

  /** The display context for printerId, or for the default printer when it is left out. */
  async function displayContext(printerId?: string): Promise<DisplayContext> {
    const settings = await repos.settings.get();
    let printers: Printer[] = [];
    try {
      printers = await listPrinters();
    } catch {
      // A page still shows its numbers while the slicer is down; printers
      // are then labelled by their stored names.
    }
    return {
      printerId: printerId ?? settings.printerId,
      myPrinters: settings.myPrinters,
      orcaVersion: settings.lastOrcaVersion,
      printers,
    };
  }

  return {
    listPrinters,
    savePrinters,
    setPrinter,
    enqueuePlate,
    enqueueFile,
    queueLibraryFor,
    reestimateAll,
    retryEstimate: (estimateId) => retryEstimate(estimateId),
    pollOrca,
    queueByPrinter,
    sliceRate: recentSliceRate,
    plateNumbers: async (plateId, printerId) =>
      plateNumbers(db, await displayContext(printerId), plateId),
    platesWithoutNumbers: async (printerId) =>
      platesWithoutNumbers(db, await displayContext(printerId)),
    runSliceJob,
    slicerJobs: Object.freeze({
      [SLICE_JOB_KIND]: (job: JobWithMetadata<SlicerJob>) =>
        runSliceJob(job as JobWithMetadata<unknown> as JobWithMetadata<SliceJobData>),
    }),
  };
}
