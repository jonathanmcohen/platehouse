// A stop that arrives just after pg-boss starts, or just after the queues
// start, must unwind everything start() had begun: pg-boss stopped, its
// workers gone, no connection to the database left and no timer left
// running. The hooks run inside the real start-up, so the abort lands at
// exactly those two points.
import { PgBoss } from "pg-boss";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { start } from "../../../src/main.js";
import { otherConnections, type ServerEnv, startServerEnv, until } from "../support/server.js";

const hooks = vi.hoisted(() => ({
  afterBossStart: undefined as (() => Promise<void> | void) | undefined,
  afterQueuesStart: undefined as (() => Promise<void> | void) | undefined,
}));

vi.mock("../../../src/jobs/queues.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../../src/jobs/queues.js")>();
  return {
    ...real,
    startQueues: async (...args: Parameters<typeof real.startQueues>) => {
      await real.startQueues(...args);
      await hooks.afterQueuesStart?.();
    },
  };
});

let env: ServerEnv;
let instance: PgBoss | undefined;
let stoppedEmitted = false;
const realStart = PgBoss.prototype.start;
let startSpy: { mockRestore(): void } | undefined;

beforeAll(async () => {
  env = await startServerEnv();
});

beforeEach(() => {
  instance = undefined;
  stoppedEmitted = false;
  startSpy = vi.spyOn(PgBoss.prototype, "start").mockImplementation(async function (this: PgBoss) {
    instance = this;
    this.on("stopped", () => {
      stoppedEmitted = true;
    });
    const result = await realStart.call(this);
    await hooks.afterBossStart?.();
    return result;
  });
});

afterEach(() => {
  startSpy?.mockRestore();
  hooks.afterBossStart = undefined;
  hooks.afterQueuesStart = undefined;
});

afterAll(async () => {
  await env?.stop();
});

function timeouts(): number {
  return process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;
}

/**
 * Everything start() began is gone after the abort rejected it. The checks
 * have limits: the Timeout count is a net figure, so an unrelated timer that
 * expires during the 5 s window can mask a leaked one, and the connection
 * check only holds while that window stays under pg's 10 s idle timeout.
 */
async function expectUnwound(abort: AbortController, timeoutsBefore: number): Promise<void> {
  // The reason exists only once the hook has aborted, so it is read after start() settles.
  const rejection = await start(env.config, { signal: abort.signal }).then(
    async (server) => {
      // A missed abort: stop what started, so it cannot leak into later tests.
      await server.stop();
      return undefined;
    },
    (error: unknown) => ({ error }),
  );
  expect(rejection).toBeDefined();
  expect(rejection?.error).toBe(abort.signal.reason);
  expect(stoppedEmitted).toBe(true);
  expect(await instance?.getWipData({ includeInternal: true })).toEqual([]);
  expect(
    await until(
      () => otherConnections(env),
      (n) => n === 0,
      5_000,
    ),
  ).toBe(0);
  expect(
    await until(
      () => timeouts(),
      (n) => n <= timeoutsBefore,
      5_000,
    ),
  ).toBeLessThanOrEqual(timeoutsBefore);
}

describe("a stop during start-up", () => {
  test("a stop just after pg-boss starts unwinds cleanly", async () => {
    const abort = new AbortController();
    hooks.afterBossStart = () => abort.abort();
    const before = timeouts();
    await expectUnwound(abort, before);
  }, 60_000);

  test("a stop just after the queues start unwinds cleanly", async () => {
    const abort = new AbortController();
    let workersRunning: number | undefined;
    hooks.afterQueuesStart = async () => {
      workersRunning = (await instance?.getWipData())?.length;
      abort.abort();
    };
    const before = timeouts();
    await expectUnwound(abort, before);
    // The queues' workers were running, so the stop had something to wait for.
    expect(workersRunning).toBeGreaterThan(0);
  }, 60_000);
});
