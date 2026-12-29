// The render's status helpers: settledOutcome and the previous-version
// sentences (keepingPrevious, previousSentence) say what a write leaves the
// file showing. See README.md in this folder for the previous version's renders.
import { sql, type Transaction } from "kysely";
import { isUuid } from "../db/ids.js";
import type { DB, ModelFile } from "../db/types.js";
import { bossDb } from "../jobs/boss.js";
import { QUEUE } from "../jobs/queues.js";
import { afterSentence, DERIVED_MESSAGES, PREVIOUS_RENDERS_SENTENCE } from "./client.js";
import type { DerivedContext, Recorder } from "./context.js";
import {
  COLUMNS_OF_KIND,
  type DerivedColumn,
  type DerivedJob,
  type DerivedKind,
  type DerivedStatus,
  FILE_KIND_OF,
  OUTAGES,
  stateSet,
} from "./kinds.js";

/**
 * The columns a job leaves as they are when the program rejects the file's
 * source, to be shown as the previous version's (issue #103). The rest of
 * COLUMNS_OF_KIND, a preview picture, is deleted then (issue #316), since a
 * card cannot say a picture is of an earlier version. Only these columns
 * can hold renders older than the file's source (rendersPredate).
 */
const KEPT_ON_FAILURE: Readonly<Record<"scad" | "step", readonly DerivedColumn[]>> = {
  scad: ["renderStlBlobId", "renderPngBlobId"],
  step: ["meshBlobId"],
};

/** What goes before a render error when the renders the file shows are from an earlier source. */
const PREVIOUS_RENDERS_LEAD: Readonly<Record<"scad" | "step", string>> = {
  scad: DERIVED_MESSAGES.previousRendersScad,
  step: DERIVED_MESSAGES.previousRendersStep,
};

/** The file kind of a render job: "scad" for render-scad, "step" for convert-step. */
function renderFileKind(kind: DerivedKind): "scad" | "step" {
  const fileKind = FILE_KIND_OF[kind];
  if (fileKind === "stl") throw new Error(`${kind} is a picture job, not a render`);
  return fileKind;
}

export function createRenderRecorder(ctx: DerivedContext) {
  const { deps } = ctx;

  /**
   * Whether a job queued for the file will render a source newer than
   * sourceId: a replacement staged after it. Read in trx once the file row
   * is locked, so a replaceFile that commits later sets 'pending' itself
   * after this job's write, and one that committed earlier is seen here
   * (replaceFile writes the staged row and its job in one transaction). The
   * slicer queue runs one job at a time, so any other job for the file is
   * queued, not running.
   */
  async function newerQueued(
    trx: Transaction<DB>,
    fileId: string,
    sourceId: string,
  ): Promise<boolean> {
    const queued = await deps.queue.findJobs<DerivedJob>(QUEUE.slicer, {
      data: { fileId },
      queued: true,
      db: bossDb(trx),
    });
    const others = queued
      .map((j) => j.data?.sourceBlobId)
      .filter((id): id is string => typeof id === "string" && id !== sourceId && isUuid(id));
    if (others.length === 0) return false;
    const { rows } = await sql<{ newer: boolean }>`
      select exists (
        select 1 from blobs s, blobs mine
         where mine.id = ${sourceId}
           and s.id in (${sql.join(others)})
           and s.kind = 'source' and s.state = 'stored'
           and s.created_at > mine.created_at
      ) as newer
    `.execute(trx);
    return rows[0]?.newer ?? false;
  }

  /**
   * outcome, or 'pending' while a newer replacement is queued, with
   * pendingMessage: PREVIOUS_RENDERS_SENTENCE when the renders the file
   * shows after this write are from an earlier source than its own, else
   * null (issue #146).
   */
  async function settledOutcome(
    trx: Transaction<DB>,
    fileId: string,
    sourceId: string,
    outcome: { status: DerivedStatus; message: string | null },
    pendingMessage: string | null,
  ): Promise<{ status: DerivedStatus; message: string | null }> {
    return (await newerQueued(trx, fileId, sourceId))
      ? { status: "pending", message: pendingMessage }
      : outcome;
  }

  /**
   * Whether any of the job kind's derived blobs that row points at are
   * renders of a source earlier than sourceId. When replacing, every render
   * still attached is: a render of the staged source can only be attached
   * by the swap that makes it the file's source, so none can exist yet.
   * Otherwise each render row carries its own source's created_at (swapIn
   * stamps it), and one older than sourceId's row is from an earlier source.
   * The time a render row was written says nothing here: a render of an old
   * source can commit after a replacement was staged.
   */
  async function rendersPredate(
    trx: Transaction<DB>,
    row: Pick<ModelFile, DerivedColumn>,
    jobKind: DerivedKind,
    sourceId: string,
    replacing: boolean,
  ): Promise<boolean> {
    // Only the renders a failure keeps can be older than the source: a
    // preview of an earlier source is deleted when its render fails.
    const ids = KEPT_ON_FAILURE[renderFileKind(jobKind)]
      .map((c) => row[c])
      .filter((id): id is string => id !== null);
    if (ids.length === 0) return false;
    if (replacing) return true;
    const { rows } = await sql<{ older: boolean }>`
      select exists (
        select 1 from blobs d, blobs s
         where s.id = ${sourceId}
           and d.id in (${sql.join(ids)})
           and d.created_at < s.created_at
      ) as older
    `.execute(trx);
    return rows[0]?.older ?? false;
  }

  /**
   * message, after PREVIOUS_RENDERS_SENTENCE when any of the job kind's
   * renders the row points at are from a source earlier than the file's own
   * (row.blobId), so a later failure does not drop what the file shows
   * (issue #104). Read in trx with the file row locked.
   */
  async function keepingPrevious(
    trx: Transaction<DB>,
    row: Pick<ModelFile, "blobId" | DerivedColumn>,
    jobKind: DerivedKind,
    message: string,
  ): Promise<string> {
    const sentence = await previousSentence(trx, row, jobKind);
    return sentence === null ? message : `${sentence} ${message}`;
  }

  /**
   * PREVIOUS_RENDERS_SENTENCE when any of the job kind's renders the row
   * points at are from a source earlier than the file's own (row.blobId),
   * else null. It is the message a pending file carries (issue #146): while
   * a job is queued or running the file still shows those renders, so the
   * sentence stays until the job settles, instead of the message being
   * cleared. Read in trx with the file row locked.
   */
  async function previousSentence(
    trx: Transaction<DB>,
    row: Pick<ModelFile, "blobId" | DerivedColumn>,
    jobKind: DerivedKind,
  ): Promise<string | null> {
    return (await rendersPredate(trx, row, jobKind, row.blobId, false))
      ? PREVIOUS_RENDERS_SENTENCE[renderFileKind(jobKind)]
      : null;
  }

  /**
   * The ids of the job kind's preview pictures (the columns a failure does
   * not keep) that row points at and that are of an earlier source than
   * sourceId: every one when replacing, else those whose row is older than
   * the source's (swapIn stamps a render row with its source's created_at).
   */
  async function earlierPreviews(
    trx: Transaction<DB>,
    row: Pick<ModelFile, DerivedColumn>,
    jobKind: DerivedKind,
    kept: readonly DerivedColumn[],
    sourceId: string,
    replacing: boolean,
  ): Promise<{ columns: DerivedColumn[]; ids: string[] }> {
    const columns = COLUMNS_OF_KIND[jobKind].filter((c) => !kept.includes(c) && row[c] !== null);
    if (columns.length === 0) return { columns: [], ids: [] };
    const ids = columns.map((c) => row[c] as string);
    if (replacing) return { columns, ids };
    const { rows } = await sql<{ id: string }>`
      select d.id from blobs d, blobs s
       where s.id = ${sourceId}
         and d.id in (${sql.join(ids)})
         and d.created_at < s.created_at
    `.execute(trx);
    const older = new Set(rows.map((r) => r.id));
    return {
      columns: columns.filter((c) => older.has(row[c] as string)),
      ids: ids.filter((id) => older.has(id)),
    };
  }

  /**
   * Whether the file's own source (row.blobId) has a render of its own: a
   * kept render is attached and none is from an earlier source. Read in trx
   * with the row locked.
   */
  async function currentSourceRendered(
    trx: Transaction<DB>,
    row: Pick<ModelFile, "blobId" | DerivedColumn>,
    jobKind: DerivedKind,
  ): Promise<boolean> {
    if (KEPT_ON_FAILURE[renderFileKind(jobKind)].every((c) => row[c] === null)) return false;
    return !(await rendersPredate(trx, row, jobKind, row.blobId, false));
  }

  /** The file row's source and render columns, locked for the pending write that follows. */
  async function lockedRenders(
    trx: Transaction<DB>,
    fileId: string,
  ): Promise<Pick<ModelFile, "blobId" | DerivedColumn> | undefined> {
    return trx
      .selectFrom("files")
      .select(["blobId", "renderStlBlobId", "renderPngBlobId", "meshBlobId"])
      .where("id", "=", fileId)
      .forUpdate()
      .executeTakeFirst();
  }

  /**
   * A render or a mesh is marked pending when queued, keeping the sentence
   * for renders of an earlier source (issue #146), and failed when it cannot
   * be queued, with DERIVED_MESSAGES.queueFailed after that sentence (issue #104).
   */
  const recorder: Recorder = {
    onQueued: async (trx, row, kind) =>
      stateSet("pending", row === undefined ? null : await previousSentence(trx, row, kind)),
    onQueueFailed: async (trx, row, kind) =>
      stateSet("failed", await keepingPrevious(trx, row, kind, DERIVED_MESSAGES.queueFailed)),
    kept: (kind) => KEPT_ON_FAILURE[renderFileKind(kind)],
    onStored: (_kind, outcome) => stateSet(outcome.status, outcome.message),
    onRenderFailed: async (trx, row, kind, source, replacing, programMessage) => {
      // After this write the file's source is source (the rejected one), and
      // its kept renders stay as they are.
      const predate = await rendersPredate(trx, row, kind, source.id, replacing);
      const message = predate
        ? afterSentence(PREVIOUS_RENDERS_LEAD[renderFileKind(kind)], programMessage)
        : programMessage;
      const outcome = await settledOutcome(
        trx,
        row.id,
        source.id,
        { status: "failed", message },
        predate ? PREVIOUS_RENDERS_SENTENCE[renderFileKind(kind)] : null,
      );
      return stateSet(outcome.status, outcome.message);
    },
    alreadyOk: (row, source) => row.blobId === source.id && row.derivedStatus === "ok",
    onFinalFailure: async (trx, row, kind, source, _replacing, message) => {
      // The file keeps its source and renders, so the sentence, when it
      // applies, goes before the failure or stands alone while pending. It
      // goes without a lead-in to the program's words ("OpenSCAD said:"),
      // which would put the slicer's or the store's message in the
      // program's mouth. Renders older than the file's source only stay
      // attached after the program rejected that source (commitRenderError),
      // so the sentence is still true when it is used.
      const sentence = await previousSentence(trx, row, kind);
      const outcome = await settledOutcome(
        trx,
        row.id,
        source.id,
        { status: "failed", message: sentence === null ? message : `${sentence} ${message}` },
        sentence,
      );
      return stateSet(outcome.status, outcome.message);
    },
    outageMessage: (outage, replacing) =>
      replacing ? OUTAGES[outage].replaceMessage : OUTAGES[outage].message,
    recordsTempFailure: false,
    onStale: async () => {},
  };

  return {
    recorder,
    lockedRenders,
    currentSourceRendered,
    settledOutcome,
    keepingPrevious,
    previousSentence,
    earlierPreviews,
  };
}

export type RenderRecorder = ReturnType<typeof createRenderRecorder>;
