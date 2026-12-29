// Characterisation tests of what a render job and a picture job write to a
// file's row, whole record by whole record. Each case runs one sequence (an
// outage, a refusal, a replacement, a lost job) and compares every column the
// two kinds of job write, so a render job that touched the picture columns,
// or a picture job that touched the render status, shows as a failure.
//
// stl.test.ts's "a picture whose store stays down past its limit is recorded
// as store_down" and "a picture whose job cannot be sent is recorded as
// queue_failed" pin three fields of cases 2 and 1 below; these pin the whole
// record.
import { randomBytes } from "node:crypto";
import type { PgBoss } from "pg-boss";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { ModelFile } from "../../../src/db/types.js";
import { afterSentence, TempFileError } from "../../../src/derived/client.js";
import {
  createDerived,
  DERIVED_KINDS,
  DERIVED_MESSAGES,
  type DerivedDeps,
  type DerivedJob,
  type DerivedStore,
  RENDER_CHECK_GRACE_MS,
} from "../../../src/derived/derived.js";
import { QUEUE, SLICER_RETRY } from "../../../src/jobs/queues.js";
import { StoreError, StoreUnavailable } from "../../../src/storage/s3.js";
import {
  blobsOf,
  type DerivedEnv,
  keysOf,
  settledFile,
  settledJobs,
  startDerivedEnv,
} from "../support/derived.js";
import { SCAD_TEXT, STEP_TEXT, writeUpload } from "../support/ingest.js";

let env: DerivedEnv;

beforeAll(async () => {
  env = await startDerivedEnv();
});

afterAll(async () => {
  await env?.stop();
});

beforeEach(() => {
  env.stub.renders.reset();
});

const M = DERIVED_MESSAGES;

/** A render column of the row after a job, against the row before it. */
type Render = "unchanged" | "new" | null;

/** Every column a render job or a picture job writes. */
interface FileRecord {
  derivedStatus: string | null;
  derivedMessage: string | null;
  previewStatus: string | null;
  previewMessage: string | null;
  previewSourceBlobId: string | null;
  previewFailureSourceBlobId: string | null;
  previewFailureReason: string | null;
  previewFailureMessage: string | null;
  blobId: string;
  renderStlBlobId: Render;
  renderPngBlobId: Render;
  meshBlobId: Render;
}

function renderOf(before: string | null, after: string | null): Render {
  if (after === null) return null;
  return after === before ? "unchanged" : "new";
}

/** The row's record after a job, with its three render columns compared with the row before. */
function recordOf(before: ModelFile, after: ModelFile): FileRecord {
  return {
    derivedStatus: after.derivedStatus,
    derivedMessage: after.derivedMessage,
    previewStatus: after.previewStatus,
    previewMessage: after.previewMessage,
    previewSourceBlobId: after.previewSourceBlobId,
    previewFailureSourceBlobId: after.previewFailureSourceBlobId,
    previewFailureReason: after.previewFailureReason,
    previewFailureMessage: after.previewFailureMessage,
    blobId: after.blobId,
    renderStlBlobId: renderOf(before.renderStlBlobId, after.renderStlBlobId),
    renderPngBlobId: renderOf(before.renderPngBlobId, after.renderPngBlobId),
    meshBlobId: renderOf(before.meshBlobId, after.meshBlobId),
  };
}

/** A record with nothing written; each case spreads it and names what it expects. */
const NOTHING = {
  derivedStatus: null,
  derivedMessage: null,
  previewStatus: null,
  previewMessage: null,
  previewSourceBlobId: null,
  previewFailureSourceBlobId: null,
  previewFailureReason: null,
  previewFailureMessage: null,
  renderStlBlobId: null,
  renderPngBlobId: null,
  meshBlobId: null,
} as const;

async function fileOf(fileId: string): Promise<ModelFile> {
  const file = await env.repos.files.get(fileId);
  if (!file) throw new Error("file not stored");
  return file;
}

function uniqueStl(label: string): string {
  const name = `${label.replace(/[^a-z0-9]+/gi, "_")}_${randomBytes(6).toString("hex")}`;
  return (
    `solid ${name}\n facet normal 0 0 1\n  outer loop\n   vertex 0 0 0\n   vertex 1 0 0\n` +
    `   vertex 0 1 0\n  endloop\n endfacet\nendsolid ${name}\n`
  );
}

function uniqueStep(label: string): string {
  return STEP_TEXT.replace(
    "HEADER;\n",
    `HEADER;\n/* ${label} ${randomBytes(6).toString("hex")} */\n`,
  );
}

const uniqueScad = (label: string) => `// ${label} ${randomBytes(6).toString("hex")}\n${SCAD_TEXT}`;

/** A file stored through ingest with no afterCommit: nothing is queued. */
async function stored(text: string, originalName: string) {
  return env.ingest.ingestFile({
    tmpPath: await writeUpload(env, text),
    originalName,
    target: "new",
  });
}

/** A file stored with afterCommit, as the app does, and left until its work has finished. */
async function settled(text: string, originalName: string) {
  const file = await env.ingestDerived.ingestFile({
    tmpPath: await writeUpload(env, text),
    originalName,
    target: "new",
  });
  const row = await settledFile(env, file.fileId);
  await settledJobs(env, file.fileId);
  return { ...file, row };
}

/** A store whose reads fail as error says, for the keys fails names. */
function failingStore(error: (key: string) => Error | undefined): DerivedStore {
  return {
    putBlob: env.store.putBlob.bind(env.store),
    getBlobStream: async (key) => {
      const failure = error(key);
      if (failure) throw failure;
      return env.store.getBlobStream(key);
    },
    deleteBlobs: env.store.deleteBlobs.bind(env.store),
  };
}

const storeDown = () => failingStore(() => new StoreUnavailable("GetObject", "ECONNREFUSED"));
const storeRefusing = () => failingStore(() => new StoreError("GetObject", "AccessDenied", 403));

async function createdJobs(fileId: string) {
  return (await env.boss.findJobs<DerivedJob>(QUEUE.slicer, { data: { fileId } })).filter(
    (j) => j.state === "created",
  );
}

/** Cancels the file's held jobs that no test run took. */
async function cancelHeld(fileId: string) {
  for (const job of await createdJobs(fileId)) await env.boss.cancel(QUEUE.slicer, job.id);
}

/**
 * A createDerived whose jobs are held: each is sent to start in an hour and
 * with no retries, so only run() works them, on a clock the test moves with
 * later(). run() takes the file's one created job off the queue and runs it.
 */
function held(deps: Partial<DerivedDeps> = {}) {
  let clock = Date.now();
  const send: PgBoss["send"] = async (...args: unknown[]) => {
    const [name, data, options] = args as [string, object, Record<string, unknown>];
    return (env.boss.send as (...a: unknown[]) => Promise<string | null>)(name, data, {
      ...options,
      startAfter: 3600,
      retryLimit: 0,
    });
  };
  const derived = createDerived({
    db: env.db,
    store: env.store,
    slicerUrl: env.stub.url,
    queue: { send, findJobs: env.boss.findJobs.bind(env.boss) },
    retryDelaySeconds: 1,
    now: () => new Date(clock),
    ...deps,
  });
  return {
    derived,
    async run(fileId: string, attempt = { retryCount: 0, retryLimit: 0 }) {
      const jobs = await createdJobs(fileId);
      const job = jobs[0];
      if (jobs.length !== 1 || !job) throw new Error(`${jobs.length} held jobs, not one`);
      await env.boss.cancel(QUEUE.slicer, job.id);
      return derived.runJob(job.data, { ...attempt, jobId: job.id });
    },
    later(ms: number) {
      clock += ms;
    },
  };
}

const THREE_HOURS = 3 * 60 * 60 * 1000;

describe("what a picture job writes to a file's row", () => {
  test("an STL whose picture job cannot be queued records queue_failed and no derived status", async () => {
    const { fileId } = await stored(uniqueStl("queue refused"), "Bracket.stl");
    const before = await fileOf(fileId);
    const refused = new Error("synthetic: the queue refused the job");
    const refusing = createDerived({
      db: env.db,
      store: env.store,
      slicerUrl: env.stub.url,
      queue: {
        send: (async () => {
          throw refused;
        }) as PgBoss["send"],
        findJobs: env.boss.findJobs.bind(env.boss),
      },
    });

    await expect(refusing.renderStl(fileId)).rejects.toBe(refused);

    expect(await env.boss.findJobs(QUEUE.slicer, { data: { fileId } })).toEqual([]);
    expect(recordOf(before, await fileOf(fileId))).toEqual({
      ...NOTHING,
      previewStatus: "failed",
      previewMessage: M.previewQueueFailed,
      previewFailureSourceBlobId: before.blobId,
      previewFailureReason: "queue_failed",
      previewFailureMessage: M.previewQueueFailed,
      blobId: before.blobId,
    });
  });

  test("an STL picture whose store stays down past the limit records store_down", async () => {
    const { fileId } = await stored(uniqueStl("store down"), "Bracket.stl");
    const before = await fileOf(fileId);
    const outage = held({ store: storeDown() });
    await outage.derived.renderStl(fileId);

    expect(await outage.run(fileId)).toEqual({ status: "requeued", reason: "store_down" });
    outage.later(THREE_HOURS);
    expect(await outage.run(fileId)).toEqual({ status: "failed", reason: "store_down" });

    expect(recordOf(before, await fileOf(fileId))).toEqual({
      ...NOTHING,
      previewStatus: "failed",
      previewMessage: M.previewStoreDown,
      previewFailureSourceBlobId: before.blobId,
      previewFailureReason: "store_down",
      previewFailureMessage: M.previewStoreDown,
      blobId: before.blobId,
    });
  });

  test("a replacement's picture whose store stays down records nothing, and the current picture stays", async () => {
    const { fileId, row: before } = await settled(uniqueStl("replaced, store down"), "Bracket.stl");
    expect(before.previewStatus).toBe("ok");
    const outage = held({ store: storeDown() });
    const staged = await outage.derived.replaceFile(
      fileId,
      await writeUpload(env, uniqueStl("replacement, store down")),
    );

    expect(await outage.run(fileId)).toEqual({ status: "requeued", reason: "store_down" });
    outage.later(THREE_HOURS);
    expect(await outage.run(fileId)).toEqual({ status: "failed", reason: "store_down" });

    expect(recordOf(before, await fileOf(fileId))).toEqual({
      ...NOTHING,
      previewStatus: "ok",
      previewSourceBlobId: before.blobId,
      blobId: before.blobId,
      renderPngBlobId: "unchanged",
    });
    expect(await env.repos.blobs.get(staged.sourceBlobId)).toBeUndefined();
  });

  test("an STL picture whose source the store refuses records render_failed with storeRefused", async () => {
    const { fileId } = await stored(uniqueStl("store refuses"), "Bracket.stl");
    const before = await fileOf(fileId);
    const refusing = held({ store: storeRefusing() });
    await refusing.derived.renderStl(fileId);

    expect(await refusing.run(fileId)).toEqual({ status: "failed", reason: "store_refused" });

    expect(recordOf(before, await fileOf(fileId))).toEqual({
      ...NOTHING,
      previewStatus: "failed",
      previewMessage: M.storeRefused,
      previewFailureSourceBlobId: before.blobId,
      previewFailureReason: "render_failed",
      previewFailureMessage: M.storeRefused,
      blobId: before.blobId,
    });
  });

  test("a replacement's picture whose source the store refuses records nothing, and its staged source is discarded", async () => {
    const { fileId, row: before } = await settled(uniqueStl("replaced, refused"), "Bracket.stl");
    expect(before.previewStatus).toBe("ok");
    const refusing = held({ store: storeRefusing() });
    const staged = await refusing.derived.replaceFile(
      fileId,
      await writeUpload(env, uniqueStl("replacement, refused")),
    );

    expect(await refusing.run(fileId)).toEqual({ status: "failed", reason: "store_refused" });

    expect(recordOf(before, await fileOf(fileId))).toEqual({
      ...NOTHING,
      previewStatus: "ok",
      previewSourceBlobId: before.blobId,
      blobId: before.blobId,
      renderPngBlobId: "unchanged",
    });
    expect(await env.repos.blobs.get(staged.sourceBlobId)).toBeUndefined();
  });

  test("a picture that succeeds after a recorded failure clears all three failure columns", async () => {
    const { fileId } = await stored(uniqueStl("failed, then ok"), "Bracket.stl");
    const refusing = held({ store: storeRefusing() });
    await refusing.derived.renderStl(fileId);
    expect(await refusing.run(fileId)).toEqual({ status: "failed", reason: "store_refused" });
    const failed = await fileOf(fileId);
    expect(failed.previewStatus).toBe("failed");

    const working = held();
    await working.derived.renderStl(fileId);
    expect(await working.run(fileId)).toEqual({ status: "ok" });

    expect(recordOf(failed, await fileOf(fileId))).toEqual({
      ...NOTHING,
      previewStatus: "ok",
      previewSourceBlobId: failed.blobId,
      blobId: failed.blobId,
      renderPngBlobId: "new",
    });
  });
});

describe("what a STEP conversion and its picture write to a file's row", () => {
  test("a STEP conversion that succeeds clears previewSourceBlobId and leaves the failure columns as they were", async () => {
    const { fileId, row: first } = await settled(uniqueStep("convert after failure"), "Part.step");
    expect(first).toMatchObject({ derivedStatus: "ok", previewStatus: "ok" });
    const b = first.blobId;
    // Refuses only the keys the test names, once their blobs exist.
    const refused = new Set<string>();
    const store = failingStore((key) =>
      refused.has(key) ? new StoreError("GetObject", "AccessDenied", 403) : undefined,
    );
    const converting = held({ store });
    try {
      await converting.derived.convertStep(fileId);
      expect(await converting.run(fileId)).toEqual({ status: "ok" });
      const meshId = (await fileOf(fileId)).meshBlobId;
      const mesh = meshId === null ? undefined : await env.repos.blobs.get(meshId);
      if (!mesh) throw new Error("no mesh stored");
      refused.add(mesh.key);

      // The picture job reads that mesh, and the store refuses it.
      expect(await converting.run(fileId)).toEqual({ status: "failed", reason: "store_refused" });
      const failed = await fileOf(fileId);
      expect(failed).toMatchObject({
        previewStatus: "failed",
        previewFailureSourceBlobId: b,
        previewFailureReason: "render_failed",
        previewFailureMessage: M.storeRefused,
      });

      await converting.derived.convertStep(fileId);
      expect(await converting.run(fileId)).toEqual({ status: "ok" });

      expect(recordOf(failed, await fileOf(fileId))).toEqual({
        ...NOTHING,
        derivedStatus: "ok",
        previewStatus: "pending",
        previewFailureSourceBlobId: b,
        previewFailureReason: "render_failed",
        previewFailureMessage: M.storeRefused,
        blobId: b,
        meshBlobId: "new",
      });
    } finally {
      await cancelHeld(fileId);
    }
  });

  test("a STEP replacement the converter rejects drops the previous picture and keeps the previous mesh", async () => {
    const { modelId, fileId, row: before } = await settled(uniqueStep("rejected"), "Part.step");
    expect(before).toMatchObject({ derivedStatus: "ok", previewStatus: "ok" });
    const oldPng = await env.repos.blobs.get(before.renderPngBlobId ?? "");
    if (!oldPng) throw new Error("no picture row");
    env.stub.renders.reset();
    const message = "synthetic: not a solid";
    env.stub.renders.queue("/v1/step/glb", { kind: "failed", message });
    const replacing = held();
    const staged = await replacing.derived.replaceFile(
      fileId,
      await writeUpload(env, uniqueStep("rejected, replacement")),
    );

    expect(await replacing.run(fileId)).toEqual({ status: "failed", reason: "render_failed" });

    expect(recordOf(before, await fileOf(fileId))).toEqual({
      ...NOTHING,
      derivedStatus: "failed",
      derivedMessage: afterSentence(M.previousRendersStep, message),
      blobId: staged.sourceBlobId,
      meshBlobId: "unchanged",
    });
    expect(await env.repos.blobs.get(oldPng.id)).toBeUndefined();
    expect(await keysOf(env, modelId)).not.toContain(oldPng.key);
    expect((await blobsOf(env, modelId)).map((b) => b.id)).not.toContain(oldPng.id);
  });

  test("a late conversion job that fails on its last attempt leaves a STEP already ok for that source alone", async () => {
    const { fileId, row: before } = await settled(uniqueStep("late conversion"), "Part.step");
    expect(before).toMatchObject({ derivedStatus: "ok", previewStatus: "ok" });
    env.stub.renders.reset();
    env.stub.renders.always("/v1/step/glb", { kind: "drop" });
    const job: DerivedJob = {
      kind: DERIVED_KINDS.convertStep,
      fileId,
      sourceBlobId: before.blobId,
    };

    expect(
      await env.derived.runJob(job, {
        retryCount: SLICER_RETRY.retryLimit,
        retryLimit: SLICER_RETRY.retryLimit,
      }),
    ).toEqual({ status: "failed", reason: "slicer_error" });

    expect(recordOf(before, await fileOf(fileId))).toEqual({
      ...NOTHING,
      derivedStatus: "ok",
      previewStatus: "ok",
      previewSourceBlobId: before.blobId,
      blobId: before.blobId,
      renderPngBlobId: "unchanged",
      meshBlobId: "unchanged",
    });
  });
});

describe("what a .scad render and the render check write to a file's row", () => {
  test("a .scad render whose temp folder cannot be made on its last attempt rethrows and records nothing", async () => {
    const { fileId } = await stored(uniqueScad("no temp folder"), "Bracket.scad");
    // A regular file where the job's folder would be made.
    const notAFolder = await writeUpload(env, "not a folder");
    const rendering = held({ tmpDir: notAFolder });
    await rendering.derived.renderScad(fileId);
    const pending = await fileOf(fileId);
    expect(pending.derivedStatus).toBe("pending");

    await expect(
      rendering.run(fileId, {
        retryCount: SLICER_RETRY.retryLimit,
        retryLimit: SLICER_RETRY.retryLimit,
      }),
    ).rejects.toBeInstanceOf(TempFileError);

    expect(recordOf(pending, await fileOf(fileId))).toEqual({
      ...NOTHING,
      derivedStatus: "pending",
      blobId: pending.blobId,
    });
  });

  test("the render check fails a STEP whose conversion died while a picture job for it is still queued", async () => {
    const { fileId } = await stored(uniqueStep("died while queued"), "Part.step");
    const converting = held();
    try {
      await converting.derived.convertStep(fileId);
      const before = await fileOf(fileId);
      expect(before.derivedStatus).toBe("pending");
      const [convert] = await createdJobs(fileId);
      if (!convert) throw new Error("no conversion job");
      const picture: DerivedJob = {
        kind: DERIVED_KINDS.previewStep,
        fileId,
        sourceBlobId: before.blobId,
      };
      await env.boss.send(QUEUE.slicer, picture, { startAfter: 3600 });
      await env.boss.fail(QUEUE.slicer, convert.id, { message: "the process died mid-conversion" });

      const result = await env.derived.checkRenders(
        new Date(Date.now() + RENDER_CHECK_GRACE_MS + 60_000),
      );

      expect(result.failed).toContain(fileId);
      expect(recordOf(before, await fileOf(fileId))).toEqual({
        ...NOTHING,
        derivedStatus: "failed",
        derivedMessage: M.renderLost,
        previewStatus: "pending",
        blobId: before.blobId,
      });
    } finally {
      await cancelHeld(fileId);
    }
  });
});
