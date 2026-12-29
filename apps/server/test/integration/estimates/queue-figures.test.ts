// The Settings queue figures (queueByPrinter) and the queue SQL behind them
// (queuePositions, and queuedAhead, the places taken in all) are counted by
// one query over the slicer queue's queued jobs (issue #459), against
// Postgres 17. slicesThrough stays the reference. Over generated queues (a
// pending slice for every printer, several slices for one estimate at
// different priorities, renders with and without a printer, slices with no
// estimate, a malformed one or a number for the printer or the estimate,
// slices whose estimate is pending, running, finished or failed, a slice
// waiting out a retry), the query gives every printer the figure
// slicesThrough gives it and counts the places it counts, and queueByPrinter
// matches the figures built on slicesThrough. One hand-built queue pins the
// figures themselves; another test shows no job row is read into memory, and
// a last one that a long queue is planned as one join. Jobs are inserted
// delayed by an hour so that nothing runs them.
import { createHash, randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { sql } from "kysely";
import type { PgBoss } from "pg-boss";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { uuidv7 } from "../../../src/db/ids.js";
import { migrate } from "../../../src/db/migrate.js";
import type { DB } from "../../../src/db/types.js";
import { createSlicerClient } from "../../../src/estimates/client.js";
import {
  createEstimates,
  type Estimates,
  type PrinterQueue,
  type QueuedWork,
  queuedAhead,
  queuePositions,
  queuePositionsQuery,
  SLICE_JOB_KIND,
  slicesThrough,
} from "../../../src/estimates/service.js";
import { createBoss } from "../../../src/jobs/boss.js";
import { QUEUE, queueSettings } from "../../../src/jobs/queues.js";
import { createRepos } from "../../../src/repos/index.js";
import { startTestPostgres, type TestPostgres } from "../support/db.js";

const PRINTERS = ["Printer A", "Printer B", "Printer C"];
const CASES = 25;
const PLATES = 16;

let pgc: TestPostgres;
let db: Kysely<DB>;
let boss: PgBoss;
let estimates: Estimates;
const plateIds: string[] = [];

/** A small seeded generator (mulberry32), so a failing case can be replayed. */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function addPlate(index: number): Promise<string> {
  const modelId = uuidv7();
  await db
    .insertInto("models")
    .values({ id: modelId, name: `Model ${index}` })
    .execute();
  const blobId = uuidv7();
  await db
    .insertInto("blobs")
    .values({
      id: blobId,
      modelId,
      key: `models/${modelId}/${blobId}`,
      kind: "source",
      contentType: "application/octet-stream",
      size: 10,
      sha256: createHash("sha256").update(blobId).digest(),
      state: "stored",
    })
    .execute();
  const fileId = uuidv7();
  await db
    .insertInto("files")
    .values({
      id: fileId,
      modelId,
      blobId,
      name: "Part.3mf",
      originalName: "Part.3mf",
      kind: "3mf",
      size: 10,
      sha256: createHash("sha256").update(fileId).digest(),
    })
    .execute();
  const plateId = uuidv7();
  await db.insertInto("plates").values({ id: plateId, fileId, index: 1, objectCount: 1 }).execute();
  return plateId;
}

type SeededStatus = "pending" | "running" | "ok" | "failed";

/**
 * Replaces every platehouse estimate with the given ones, each on its own
 * plate, which keeps the unique key (plate, source, printer, slicer version)
 * satisfied.
 */
async function seedEstimates(
  rows: Array<{ id?: string; printerId: string; status: SeededStatus }>,
): Promise<void> {
  await db.deleteFrom("estimates").execute();
  for (const [i, row] of rows.entries()) {
    await db
      .insertInto("estimates")
      .values({
        id: row.id ?? uuidv7(),
        plateId: plateIds[i] as string,
        source: "platehouse",
        printerId: row.printerId,
        slicerVersion: null,
        status: row.status,
        // The table's checks: a finished estimate has its figures, a failed one its reason.
        ...(row.status === "ok" ? { timeSeconds: 60, weightGrams: 1 } : {}),
        ...(row.status === "failed" ? { failureReason: "slicer_error" } : {}),
      })
      .execute();
  }
}

/** Every job in the slicer queue is gone; the queue itself stays. */
async function clearQueue(): Promise<void> {
  await sql`delete from pgboss.job where name = ${QUEUE.slicer}`.execute(db);
}

/**
 * The queued jobs as pg-boss lists them, in slicesThrough's shape (a job
 * carries its printer and estimate only when it is a slice and the value is a
 * string), and the ids of the pending estimates.
 */
async function queuedWork(): Promise<{ work: QueuedWork[]; pending: Set<string> }> {
  const jobs = await boss.findJobs<{ kind?: string; printerId?: unknown; estimateId?: unknown }>(
    QUEUE.slicer,
    { queued: true, limit: 100_000 },
  );
  const work: QueuedWork[] = jobs.map((job) => {
    const slice = job.data?.kind === SLICE_JOB_KIND;
    return {
      id: job.id,
      slice,
      ...(slice && typeof job.data.printerId === "string" ? { printerId: job.data.printerId } : {}),
      ...(slice && typeof job.data.estimateId === "string"
        ? { estimateId: job.data.estimateId }
        : {}),
      priority: job.priority,
      createdOn: new Date(job.createdOn),
    };
  });
  const pendingRows = await db
    .selectFrom("estimates")
    .select("id")
    .where("status", "=", "pending")
    .execute();
  return { work, pending: new Set(pendingRows.map((row) => row.id)) };
}

/**
 * How many of the queued jobs take a place: every job that is not a slice,
 * and each pending estimate once, however many slices name it.
 */
function placesTaken(work: ReadonlyArray<QueuedWork>, pending: ReadonlySet<string>): number {
  const estimates = new Set(
    work.flatMap((job) =>
      job.slice && job.estimateId !== undefined && pending.has(job.estimateId)
        ? [job.estimateId]
        : [],
    ),
  );
  return work.filter((job) => !job.slice).length + estimates.size;
}

/** The reference: slicesThrough over the queued jobs as pg-boss lists them. */
async function expectedQueue(): Promise<Map<string, PrinterQueue>> {
  const { work, pending } = await queuedWork();
  const running = (
    await db
      .selectFrom("estimates")
      .select(sql<number>`count(*)::int`.as("n"))
      .where("status", "=", "running")
      .executeTakeFirstOrThrow()
  ).n;
  const through = slicesThrough(work, running, pending);
  const waiting = await db
    .selectFrom("estimates")
    .select(["printerId", sql<number>`count(*)::int`.as("n")])
    .where("status", "in", ["pending", "running"])
    .groupBy("printerId")
    .execute();
  return new Map(
    waiting.map((r) => [
      r.printerId,
      { waiting: r.n, through: Math.max(through.get(r.printerId) ?? running, r.n) },
    ]),
  );
}

interface SeededJob {
  id: string;
  priority: number;
  data: Record<string, unknown>;
}

/**
 * One generated queue, replacing the last: random jobs of every kind, then
 * one queued slice for each printer's own pending estimate, so every printer
 * has a figure in every case. Every id the jobs name has an estimate row,
 * pending, running, finished or failed. The slices whose printer is a number
 * name a pending estimate of their own, so that they never take the place of
 * a printer's slice. Returns the jobs inserted.
 */
async function seedCase(random: () => number): Promise<SeededJob[]> {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  await clearQueue();
  const estimateIds = Array.from({ length: 5 }, () => randomUUID());
  const printerPending = PRINTERS.map((printerId) => ({ id: randomUUID(), printerId }));
  const numericPrinterPending = randomUUID();
  const generated = Array.from({ length: Math.floor(random() * 15) }, (): SeededJob => {
    const roll = random();
    const id = randomUUID();
    const priority = pick([-1, 0, 1]);
    if (roll < 0.25) {
      const render = { kind: "synthetic-render", fileId: randomUUID() };
      return {
        id,
        priority,
        data:
          random() < 0.5
            ? render
            : { ...render, printerId: pick(PRINTERS), estimateId: pick(printerPending).id },
      };
    }
    if (roll < 0.3)
      return { id, priority, data: { kind: SLICE_JOB_KIND, printerId: pick(PRINTERS) } };
    if (roll < 0.35)
      return {
        id,
        priority,
        data: { kind: SLICE_JOB_KIND, printerId: pick(PRINTERS), estimateId: "not-a-uuid" },
      };
    if (roll < 0.4)
      return {
        id,
        priority,
        data: { kind: SLICE_JOB_KIND, printerId: 7, estimateId: numericPrinterPending },
      };
    if (roll < 0.45)
      return {
        id,
        priority,
        data: { kind: SLICE_JOB_KIND, printerId: pick(PRINTERS), estimateId: 42 },
      };
    return {
      id,
      priority,
      data: { kind: SLICE_JOB_KIND, printerId: pick(PRINTERS), estimateId: pick(estimateIds) },
    };
  });
  const printerSlices = printerPending.map(
    ({ id: estimateId, printerId }): SeededJob => ({
      id: randomUUID(),
      priority: pick([-1, 0, 1]),
      data: { kind: SLICE_JOB_KIND, printerId, estimateId },
    }),
  );
  const jobs = [...generated, ...printerSlices];
  await boss.insert(
    QUEUE.slicer,
    jobs.map((job) => ({ ...job, startAfter: 3600 })),
  );
  // A few distinct creation times, so ties fall to the id as well as to the time.
  for (const job of jobs) {
    await sql`
      update pgboss.job
         set created_on = timestamptz '2026-01-01 00:00:00+00' + ${Math.floor(random() * 4)} * interval '1 second'
       where name = ${QUEUE.slicer} and id = ${job.id}
    `.execute(db);
  }
  // One slice is waiting out a retry.
  const retrying = pick(jobs.filter((job) => job.data.kind === SLICE_JOB_KIND));
  await sql`
    update pgboss.job set state = 'retry'
     where name = ${QUEUE.slicer} and id = ${retrying.id}
  `.execute(db);
  const statuses: SeededStatus[] = ["pending", "running", "ok", "failed"];
  const jobEstimates = estimateIds.map((id) => ({
    id,
    printerId: pick(PRINTERS),
    status: pick(statuses),
  }));
  const ownPending = [
    ...printerPending.map(({ id, printerId }) => ({ id, printerId, status: "pending" as const })),
    { id: numericPrinterPending, printerId: pick(PRINTERS), status: "pending" as const },
  ];
  const waiting = Array.from({ length: Math.floor(random() * 5) }, () => ({
    printerId: pick(PRINTERS),
    status: "pending" as const,
  }));
  const running = Array.from({ length: Math.floor(random() * 3) }, () => ({
    printerId: PRINTERS[0] as string,
    status: "running" as const,
  }));
  // At most 5 + 4 + 4 + 2 rows, within the PLATES plates.
  await seedEstimates([...jobEstimates, ...ownPending, ...waiting, ...running]);
  return jobs;
}

beforeAll(async () => {
  pgc = await startTestPostgres();
  const t = await pgc.freshDatabase();
  await migrate(t.db);
  db = t.db;
  boss = createBoss({ databaseUrl: t.url });
  await boss.start();
  await boss.createQueue(QUEUE.slicer, queueSettings().slicer.queue);
  // queueByPrinter never calls the slicer or the store.
  estimates = createEstimates({
    db,
    boss,
    slicer: createSlicerClient({ url: "http://127.0.0.1:9", plateSeconds: 5 }),
    store: {
      getBlobStream: async () => {
        throw new Error("the queue figures never read a file");
      },
    },
    log: () => undefined,
  });
  await createRepos(db).settings.savePrinters({
    printers: PRINTERS,
    defaultId: PRINTERS[0] as string,
  });
  for (let i = 0; i < PLATES; i += 1) plateIds.push(await addPlate(i));
});

afterAll(async () => {
  // Graceful, so work in flight ends before pg-boss closes (issue #490).
  await boss?.stop({ graceful: true, timeout: 20_000 });
  await pgc?.stop();
});

describe("queueByPrinter", () => {
  test("queue figures from SQL match slicesThrough", async () => {
    const random = seeded(459);
    let compared = 0;
    for (let n = 0; n < CASES; n += 1) {
      await seedCase(random);
      const expected = await expectedQueue();
      const actual = await estimates.queueByPrinter();
      expect(Object.fromEntries(actual), `case ${n}`).toEqual(Object.fromEntries(expected));
      compared += expected.size;
    }
    await clearQueue();
    // The generated queues gave the comparison something to compare.
    expect(compared).toBeGreaterThan(10);
  });

  test("reads no job rows into memory", async () => {
    await clearQueue();
    const A = PRINTERS[0] as string;
    const E = uuidv7();
    await seedEstimates([{ id: E, printerId: A, status: "pending" }]);
    // A render ahead of A's one slice, which names the pending estimate.
    await boss.insert(QUEUE.slicer, [
      { data: { kind: "synthetic-render" }, priority: 1, startAfter: 3600 },
      {
        data: { kind: SLICE_JOB_KIND, printerId: A, estimateId: E },
        priority: 0,
        startAfter: 3600,
      },
    ]);
    const findJobs = vi.spyOn(boss, "findJobs").mockRejectedValue(new Error("findJobs was called"));
    try {
      const queue = await estimates.queueByPrinter();
      expect(queue.get(A)).toEqual({ waiting: 1, through: 2 });
      expect(Object.fromEntries(await queuePositions(db))).toEqual({ [A]: 2 });
      expect(findJobs).not.toHaveBeenCalled();
    } finally {
      findJobs.mockRestore();
      await clearQueue();
    }
  });

  test("a finished estimate's leftover job, a running estimate's queued copy and a malformed job take no place", async () => {
    await clearQueue();
    const [A, B] = PRINTERS as [string, string];
    const R = uuidv7();
    const F = uuidv7();
    const P1 = uuidv7();
    const P2 = uuidv7();
    const P3 = uuidv7();
    await seedEstimates([
      { id: R, printerId: A, status: "running" },
      { id: F, printerId: A, status: "ok" },
      { id: P1, printerId: A, status: "pending" },
      { id: P2, printerId: B, status: "pending" },
      { id: P3, printerId: A, status: "pending" },
    ]);
    // P3's three jobs share a priority and a creation time, so they run in id
    // order: the one whose printer is the number 5 first.
    const [p3First, p3Second, p3Third] = [randomUUID(), randomUUID(), randomUUID()].sort() as [
      string,
      string,
      string,
    ];
    const slice = (estimateId?: unknown) => ({
      kind: SLICE_JOB_KIND,
      printerId: A,
      ...(estimateId === undefined ? {} : { estimateId }),
    });
    await boss.insert(QUEUE.slicer, [
      // Ahead of everything: one render and P3, which take a place, and six
      // slices that do not. P3 counts once, at its first job, and none of its
      // jobs names a printer, since none of their printers is a string.
      { data: { kind: "synthetic-render" }, priority: 1, startAfter: 3600 },
      { data: slice(F), priority: 1, startAfter: 3600 },
      { data: slice(R), priority: 1, startAfter: 3600 },
      { data: slice("not-a-uuid"), priority: 1, startAfter: 3600 },
      { data: slice(42), priority: 1, startAfter: 3600 },
      { data: slice(), priority: 1, startAfter: 3600 },
      { data: slice(randomUUID()), priority: 1, startAfter: 3600 },
      {
        id: p3First,
        data: { kind: SLICE_JOB_KIND, printerId: 5, estimateId: P3 },
        priority: 1,
        startAfter: 3600,
      },
      {
        id: p3Second,
        data: { kind: SLICE_JOB_KIND, printerId: { a: 1 }, estimateId: P3 },
        priority: 1,
        startAfter: 3600,
      },
      {
        id: p3Third,
        data: { kind: SLICE_JOB_KIND, printerId: null, estimateId: P3 },
        priority: 1,
        startAfter: 3600,
      },
      {
        data: { kind: SLICE_JOB_KIND, printerId: A, estimateId: P1 },
        priority: 0,
        startAfter: 3600,
      },
      {
        data: { kind: SLICE_JOB_KIND, printerId: B, estimateId: P2 },
        priority: -1,
        startAfter: 3600,
      },
    ]);
    try {
      const actual = Object.fromEntries(await estimates.queueByPrinter());
      expect(actual).toEqual({
        [A]: { waiting: 3, through: 4 },
        [B]: { waiting: 1, through: 5 },
      });
      expect(actual).toEqual(Object.fromEntries(await expectedQueue()));
      const positions = Object.fromEntries(await queuePositions(db));
      expect(positions).toEqual({ [A]: 3, [B]: 4 });
      const { work, pending } = await queuedWork();
      expect(positions).toEqual(Object.fromEntries(slicesThrough(work, 0, pending)));
    } finally {
      await clearQueue();
    }
  });

  test("a long pending queue is counted in one pass, not with a lookup per job", async () => {
    // work_mem is cut to its minimum, so the pending ids do not fit in it. A
    // lookup per job (a SubPlan) would then scan the estimates once for every
    // queued slice; the join stays one pass.
    const LARGE = 3_000;
    const A = PRINTERS[0] as string;
    await clearQueue();
    await db.deleteFrom("estimates").execute();
    await sql`
      insert into estimates (id, plate_id, source, printer_id, slicer_version, status)
      select gen_random_uuid(), ${plateIds[0] as string}, 'platehouse', ${A}, 'large-' || g, 'pending'
        from generate_series(1, ${LARGE}) g
    `.execute(db);
    const pending = await db.selectFrom("estimates").select("id").execute();
    await boss.insert(
      QUEUE.slicer,
      pending.map(({ id }) => ({
        data: { kind: SLICE_JOB_KIND, printerId: A, estimateId: id },
        startAfter: 3600,
      })),
    );
    // Fresh statistics, so the planner sizes both tables as they are.
    await sql`analyze estimates`.execute(db);
    await sql`analyze pgboss.job`.execute(db);
    try {
      await db.transaction().execute(async (trx) => {
        await sql`set local work_mem = '64kB'`.execute(trx);
        const plan = await sql<{ "QUERY PLAN": string }>`explain ${queuePositionsQuery()}`.execute(
          trx,
        );
        const text = plan.rows.map((row) => row["QUERY PLAN"]).join("\n");
        expect(text).toMatch(/\b(Hash|Merge)\b[A-Za-z ]* Join\b/);
        expect(text).not.toMatch(/SubPlan|Nested Loop/);
        const { rows } = await queuePositionsQuery().execute(trx);
        expect(rows).toEqual([{ printerId: A, through: LARGE }]);
      });
    } finally {
      await clearQueue();
      await db.deleteFrom("estimates").execute();
    }
  });
});

describe("queuePositions", () => {
  test("queue positions from SQL match slicesThrough for every printer", async () => {
    const random = seeded(459);
    let compared = 0;
    const kinds = { renderWithPrinter: 0, numericPrinterId: 0, numericEstimateId: 0 };
    for (let n = 0; n < CASES; n += 1) {
      const jobs = await seedCase(random);
      for (const { data } of jobs) {
        const slice = data.kind === SLICE_JOB_KIND;
        if (!slice && data.printerId !== undefined) kinds.renderWithPrinter += 1;
        if (slice && typeof data.printerId === "number") kinds.numericPrinterId += 1;
        if (slice && typeof data.estimateId === "number") kinds.numericEstimateId += 1;
      }
      const { work, pending } = await queuedWork();
      const positions = await queuePositions(db);
      expect(Object.fromEntries(positions), `case ${n}`).toEqual(
        Object.fromEntries(slicesThrough(work, 0, pending)),
      );
      expect(await queuedAhead(db), `case ${n}`).toBe(placesTaken(work, pending));
      compared += positions.size;
    }
    await clearQueue();
    // Every printer had a figure in every case, and every kind of job was generated.
    expect(compared).toBe(CASES * PRINTERS.length);
    expect(kinds.renderWithPrinter).toBeGreaterThan(0);
    expect(kinds.numericPrinterId).toBeGreaterThan(0);
    expect(kinds.numericEstimateId).toBeGreaterThan(0);
  });
});
