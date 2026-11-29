// The re-conversion lease (#423) without Docker: the database is a Kysely
// whose driver answers the take and delete queries and lets a test decide
// what a renewal does. The lease against a real Postgres is tested in
// test/integration/library/reconvert.test.ts.
import {
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type QueryResult,
} from "kysely";
import { describe, expect, test } from "vitest";
import type { DB } from "../../src/db/types.js";
import { descriptionsRepo } from "../../src/repos/descriptions.js";

function leaseDb(renewal: () => Promise<QueryResult<unknown>>): Kysely<DB> {
  const connection: DatabaseConnection = {
    async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
      const text = query.sql.trim();
      if (text.startsWith("update")) return (await renewal()) as QueryResult<R>;
      if (text.startsWith("insert")) {
        return { rows: [{ holder: "h" }] as R[], numAffectedRows: 1n };
      }
      return { rows: [], numAffectedRows: 1n };
    },
    streamQuery(): never {
      throw new Error("streamQuery is not scripted");
    },
  };
  const driver: Driver = {
    async init() {},
    async acquireConnection() {
      return connection;
    },
    async beginTransaction() {},
    async commitTransaction() {},
    async rollbackTransaction() {},
    async releaseConnection() {},
    async destroy() {},
  };
  return new Kysely<DB>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (db) => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
}

/** Resolves when the signal aborts, or rejects after a real second. */
function aborted(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("never aborted")), 1_000);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

describe("the lease's renewal", () => {
  test("a renewal that never answers still loses the lease before it runs out", async () => {
    const repo = descriptionsRepo(leaseDb(() => new Promise(() => {})));
    const out = await repo.exclusive(
      "step",
      async (lost) => {
        await aborted(lost);
        return "stopped";
      },
      { renewMs: 10, leaseMs: 100 },
    );
    expect(out).toBe("stopped");
  });

  test("a renewal that answers keeps the lease", async () => {
    const repo = descriptionsRepo(
      leaseDb(async () => ({ rows: [{ holder: "h" }], numAffectedRows: 1n })),
    );
    const out = await repo.exclusive(
      "step",
      async (lost) => {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return lost.aborted;
      },
      { renewMs: 10, leaseMs: 1_000 },
    );
    expect(out).toBe(false);
  });

  test("one renewal that fails, followed by one that works, keeps the lease", async () => {
    let calls = 0;
    const repo = descriptionsRepo(
      leaseDb(async () => {
        calls += 1;
        if (calls === 1) throw new Error("connection reset");
        return { rows: [{ holder: "h" }], numAffectedRows: 1n };
      }),
    );
    // The first renewal fails at 20 ms, well inside the 160 ms margin, and its
    // retry 5 ms later works, so the lease is kept.
    const out = await repo.exclusive(
      "step",
      async (lost) => {
        await new Promise((resolve) => setTimeout(resolve, 280));
        return lost.aborted;
      },
      { renewMs: 20, leaseMs: 200 },
    );
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(out).toBe(false);
  });

  test("failures that are not in a row keep the lease", async () => {
    let calls = 0;
    const repo = descriptionsRepo(
      leaseDb(async () => {
        calls += 1;
        if (calls === 1 || calls === 3) throw new Error("connection reset");
        return { rows: [{ holder: "h" }], numAffectedRows: 1n };
      }),
    );
    const out = await repo.exclusive(
      "step",
      async (lost) => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return lost.aborted;
      },
      { renewMs: 40, leaseMs: 400 },
    );
    expect(out).toBe(false);
    expect(calls).toBeGreaterThanOrEqual(4);
  });

  // The renewal at 100 ms works; the one at 200 ms fails, and its retry hangs.
  // The lease runs out 300 ms after the renewal that worked, but its safe
  // margin is 200 ms after it, and that is when it must be given up.
  test("a renewal that fails and then one that hangs loses the lease at the margin, not when it runs out", async () => {
    let calls = 0;
    let okAt = 0;
    const repo = descriptionsRepo(
      leaseDb(() => {
        calls += 1;
        if (calls === 1) {
          okAt = performance.now();
          return Promise.resolve({ rows: [{ holder: "h" }], numAffectedRows: 1n });
        }
        if (calls === 2) return Promise.reject(new Error("connection reset"));
        return new Promise(() => {});
      }),
    );
    const abortAt = await repo.exclusive(
      "step",
      async (lost) => {
        await aborted(lost);
        return performance.now();
      },
      { renewMs: 100, leaseMs: 300 },
    );
    if (abortAt === null) throw new Error("the lease was not taken");
    expect(abortAt - okAt).toBeLessThan(300);
    expect(abortAt - okAt).toBeGreaterThanOrEqual(195);
  });

  test("a failed renewal is tried again a quarter of renewMs later, not at the next tick", async () => {
    let calls = 0;
    let t1 = 0;
    let t2 = 0;
    const repo = descriptionsRepo(
      leaseDb(async () => {
        calls += 1;
        if (calls === 1) {
          t1 = performance.now();
          throw new Error("connection reset");
        }
        if (calls === 2) t2 = performance.now();
        return { rows: [{ holder: "h" }], numAffectedRows: 1n };
      }),
    );
    const out = await repo.exclusive(
      "step",
      async (lost) => {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return lost.aborted;
      },
      { renewMs: 100, leaseMs: 1_000 },
    );
    expect(t2 - t1).toBeGreaterThanOrEqual(23);
    expect(t2 - t1).toBeLessThan(75);
    expect(out).toBe(false);
  });

  // The first renewal is due at 50 ms, already 20 ms past the lease's safe
  // margin (80 ms lease, 50 ms renewal), so it is not sent: its answer could
  // only speak for a lease that might be someone else's by then.
  test("a renewal due at or past the margin loses the lease at once, without sending it", async () => {
    let calls = 0;
    const repo = descriptionsRepo(
      leaseDb(async () => {
        calls += 1;
        return { rows: [{ holder: "h" }], numAffectedRows: 1n };
      }),
    );
    const out = await repo.exclusive(
      "step",
      async (lost) => {
        await aborted(lost);
        return "stopped";
      },
      { renewMs: 50, leaseMs: 80 },
    );
    expect(out).toBe("stopped");
    expect(calls).toBe(0);
  });

  test("two renewals in a row that fail lose the lease", async () => {
    const repo = descriptionsRepo(
      leaseDb(async () => {
        throw new Error("connection reset");
      }),
    );
    const out = await repo.exclusive(
      "step",
      async (lost) => {
        await aborted(lost);
        return "stopped";
      },
      { renewMs: 10, leaseMs: 1_000 },
    );
    expect(out).toBe("stopped");
  });

  test("a renewal that finds no row loses the lease", async () => {
    const repo = descriptionsRepo(leaseDb(async () => ({ rows: [], numAffectedRows: 0n })));
    const out = await repo.exclusive(
      "step",
      async (lost) => {
        await aborted(lost);
        return "stopped";
      },
      { renewMs: 10, leaseMs: 1_000 },
    );
    expect(out).toBe("stopped");
  });
});
