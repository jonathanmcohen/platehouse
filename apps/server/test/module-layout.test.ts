// The layout of the render code (src/derived/) and the inbox watcher
// (src/inbox/): which files each folder holds, that no file imports its
// folder's entry or sits in an import cycle, that no module exports a
// reassignable binding, and that the entry's public surface is exactly what
// the app imports. These are characterisation tests: they pass on the code
// as it stands, and keep passing while the entries are split into modules.
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, expectTypeOf, test } from "vitest";
import type {
  BackfillResult,
  Derived,
  DerivedDeps,
  DerivedErrorCode,
  DerivedJob,
  DerivedKind,
  DerivedOutcome,
  DerivedStatus,
  DerivedStore,
  RenderCheckResult,
} from "../src/derived/derived.js";
import { createDerived } from "../src/derived/derived.js";
import type {
  ImportedFile,
  ImportedQuery,
  InboxName,
  InboxPass,
  InboxProbes,
  InboxWatcher,
  InboxWatcherDeps,
  StoredFile,
} from "../src/inbox/watch.js";
import { createInboxWatcher } from "../src/inbox/watch.js";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

/** The modules src/derived/ holds. */
const DERIVED_MODULES = [
  "backfill.ts",
  "check.ts",
  "client.ts",
  "context.ts",
  "derived.ts",
  "kinds.ts",
  "mesh.ts",
  "picture-recorder.ts",
  "picture.ts",
  "preview.ts",
  "queueing.ts",
  "record.ts",
  "render-recorder.ts",
  "run.ts",
  "scad.ts",
  "step.ts",
  "working-copies.ts",
];

/** The modules src/inbox/ holds. */
const INBOX_MODULES = [
  "context.ts",
  "copy.ts",
  "errors.ts",
  "failed.ts",
  "holds.ts",
  "ids.ts",
  "names.ts",
  "outage.ts",
  "probes.ts",
  "put-back.ts",
  "reasons.ts",
  "watch.ts",
];

/** The .ts file names directly under src/<dir>/, sorted. */
function sources(dir: string): string[] {
  return readdirSync(join(SRC, dir), { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(".ts"))
    .map((e) => e.name)
    .sort();
}

function specifiers(file: string): string[] {
  const text = readFileSync(file, "utf8");
  return [...text.matchAll(/\b(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1] ?? "");
}

/** Every file under src/ that a file reaches through relative imports, itself left out. */
function reachable(start: string): string[] {
  const seen = new Set<string>();
  const queue = [start];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    for (const specifier of specifiers(file)) {
      if (!specifier.startsWith(".")) continue;
      const target = join(dirname(file), specifier.replace(/\.js$/, ".ts"));
      if (target !== start && !seen.has(target)) {
        seen.add(target);
        queue.push(target);
      }
    }
  }
  return [...seen];
}

/** Each file under src/<dir>/ mapped to the files of the folder it imports as ./x.js. */
function localGraph(dir: string): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const name of sources(dir)) {
    const edges = specifiers(join(SRC, dir, name))
      .filter((s) => /^\.\/[^/]+\.js$/.test(s))
      .map((s) => `${s.slice(2, -".js".length)}.ts`);
    graph.set(name, edges);
  }
  return graph;
}

/** An import cycle as a path that ends where it began, or undefined. */
function findCycle(graph: Map<string, string[]>): string[] | undefined {
  const done = new Set<string>();
  const walk = (file: string, path: string[]): string[] | undefined => {
    const at = path.indexOf(file);
    if (at !== -1) return [...path.slice(at), file];
    if (done.has(file)) return undefined;
    for (const next of graph.get(file) ?? []) {
      const cycle = walk(next, [...path, file]);
      if (cycle !== undefined) return cycle;
    }
    done.add(file);
    return undefined;
  };
  for (const file of graph.keys()) {
    const cycle = walk(file, []);
    if (cycle !== undefined) return cycle;
  }
  return undefined;
}

describe("the layout of the render code and the inbox watcher", () => {
  test.each([
    ["derived", "derived.ts"],
    ["inbox", "watch.ts"],
  ] as const)("no file under src/%s/ imports its entry %s", (dir, entry) => {
    expect(sources(dir)).toContain(entry);
    const offenders = [...localGraph(dir)]
      .filter(([name, edges]) => name !== entry && edges.includes(entry))
      .map(([name]) => name);
    expect(offenders).toEqual([]);
  });

  test.each(["derived", "inbox"])("src/%s/ has no import cycle", (dir) => {
    expect(findCycle(localGraph(dir))).toBeUndefined();
  });

  test.each(["derived", "inbox"])("no file under src/%s/ exports a let binding", (dir) => {
    const offenders = sources(dir).filter((name) =>
      /^export let /m.test(readFileSync(join(SRC, dir, name), "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  test("the cycle finder reports a cycle as a path", () => {
    const graph = new Map([
      ["a.ts", ["b.ts"]],
      ["b.ts", ["c.ts"]],
      ["c.ts", ["a.ts"]],
    ]);
    expect(findCycle(graph)).toEqual(["a.ts", "b.ts", "c.ts", "a.ts"]);
  });

  test("src/derived/ holds exactly its modules", () => {
    expect(sources("derived")).toEqual(DERIVED_MODULES);
  });

  test("the derived and job queue modules no longer import each other", () => {
    const queues = specifiers(join(SRC, "jobs/queues.ts"));
    expect(queues).toContain("../derived/kinds.js");
    expect(queues).not.toContain("../derived/derived.js");
    expect(reachable(join(SRC, "derived/kinds.ts"))).not.toContain(join(SRC, "jobs/queues.ts"));
  });
});

describe("the inbox folder's files", () => {
  test("src/inbox/ holds exactly its modules", () => {
    expect(sources("inbox")).toEqual(INBOX_MODULES);
  });

  test("every inbox module takes fs from node:fs/promises", () => {
    const offenders: string[] = [];
    for (const name of sources("inbox")) {
      const file = join(SRC, "inbox", name);
      const text = readFileSync(file, "utf8");
      for (const specifier of specifiers(file)) {
        if (specifier === "fs" || specifier === "fs/promises")
          offenders.push(`${name}: ${specifier}`);
      }
      // The tests mock node:fs/promises, so only types and constants come from node:fs.
      const fromFs = [...text.matchAll(/^import\s[^;]*?\sfrom\s*["']node:fs["'];/gms)].map(
        (m) => m[0],
      );
      for (const statement of fromFs) {
        if (!/^import type \{/.test(statement) && !/^import \{\s*constants\s*\}/.test(statement)) {
          offenders.push(`${name}: ${statement}`);
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  /** Variables the watcher reassigns: only their own module may mention them. */
  const STATE_OWNERS = [
    ["copiesSwept", "copy.ts"],
    ["copyFaults", "outage.ts"],
    ["unseenTries", "outage.ts"],
    ["unseenCounting", "outage.ts"],
    ["startupHolds", "holds.ts"],
    ["holdsCut", "holds.ts"],
    ["passCut", "watch.ts"],
    ["passCursor", "watch.ts"],
  ] as const;

  test.each(STATE_OWNERS)("%s is assigned only in %s", (name, owner) => {
    const mentions = sources("inbox").filter((file) =>
      new RegExp(`\\b${name}\\b`).test(readFileSync(join(SRC, "inbox", file), "utf8")),
    );
    expect(mentions).toEqual([owner]);
  });
});

describe("watch.ts's public surface", () => {
  test("watch.ts's runtime exports are unchanged", async () => {
    expect(Object.keys(await import("../src/inbox/watch.js")).sort()).toEqual([
      "BACKOFF_FIRST_MS",
      "BACKOFF_MAX_MS",
      "CHANGED_REASON",
      "CONTROL_CHARS_REASON",
      "COPY_DIR",
      "FAILED_DIR",
      "HELD_REASON",
      "HOLD_ASIDE_PREFIX",
      "HOLD_COPY_PREFIX",
      "HOLD_PREFIX",
      "INBOX_PASS_LIMIT",
      "MAX_INBOX_BYTES",
      "MAX_INBOX_IDS",
      "NON_UTF8_REASON",
      "OPEN_SETTLED",
      "POLL_MS",
      "PROBE_TIMEOUT_MS",
      "PUT_BACK_FAILED_REASON",
      "REASON_SUFFIX",
      "STILL_WRITING_REASON",
      "STRIKES",
      "SWAPPED_REASON",
      "TOO_LARGE_REASON",
      "UNCHECKED_REASON",
      "UNCONFIRMED_REASON",
      "UNREMOVED_REASON",
      "asideName",
      "createInboxWatcher",
      "failedName",
      "inboxFileId",
      "inboxName",
      "inboxProbes",
      "isIgnoredName",
      "parseReasonFile",
      "reasonCode",
      "reasonFileText",
      "repeatedErrorReason",
      "tooLargeReason",
    ]);
  });

  test("createInboxWatcher still returns pollOnce, start and stop", () => {
    const watcher = createInboxWatcher({
      dir: "/nowhere/inbox",
      settleSeconds: 15,
      tmpDir: "/nowhere/tmp",
      ingest: { ingestFile: async () => ({}) as never },
      storedFile: async () => undefined,
      findImported: async () => [],
      onIngested: async () => undefined,
      probes: {
        database: async () => undefined,
        store: async () => undefined,
        tmpDir: async () => undefined,
      },
    });
    expect(Object.keys(watcher).sort()).toEqual(["pollOnce", "start", "stop"]);
  });

  // Compile-time checks, like the derived ones below.
  test("watch.ts still exports its types", () => {
    expectTypeOf<ImportedFile>().not.toBeNever();
    expectTypeOf<ImportedQuery>().not.toBeNever();
    expectTypeOf<InboxName>().not.toBeNever();
    expectTypeOf<InboxPass>().not.toBeNever();
    expectTypeOf<InboxProbes>().not.toBeNever();
    expectTypeOf<InboxWatcher>().not.toBeNever();
    expectTypeOf<InboxWatcherDeps>().not.toBeNever();
    expectTypeOf<StoredFile>().not.toBeNever();
  });
});

describe("derived.ts's public surface", () => {
  test("derived.ts's runtime exports are unchanged", async () => {
    expect(Object.keys(await import("../src/derived/derived.js")).sort()).toEqual([
      "BACKFILL_BATCH",
      "BACKFILL_LOCK_KEY",
      "CHECK_RENDERS_CRON",
      "DERIVED_KINDS",
      "DERIVED_MESSAGES",
      "DerivedError",
      "RENDER_CHECK_GRACE_MS",
      "SLICER_DOWN_LIMIT_MS",
      "SLICER_DOWN_MAX_WAIT_SECONDS",
      "convertExpiryFor",
      "createDerived",
      "derivedJobHandlers",
      "hasDerived",
      "renderTarget",
      "slicerSendOptions",
      "slicerTarget",
      "storeRefusalOf",
    ]);
  });

  test("createDerived still returns its 9 methods", () => {
    // createRepos only builds objects, so nothing here runs a query.
    const derived = createDerived({
      db: {} as never,
      store: {} as never,
      slicerUrl: "http://127.0.0.1:1",
      queue: { send: async () => null, findJobs: async () => [] } as never,
    });
    expect(Object.keys(derived).sort()).toEqual([
      "afterUpload",
      "backfillPreviews",
      "checkRenders",
      "convertStep",
      "renderScad",
      "renderStl",
      "replaceFile",
      "requeueSandboxOff",
      "runJob",
    ]);
  });

  // These check at compile time: `tsc -b` is the check, and vitest only runs
  // them as no-ops. A type that stopped being exported fails the import above.
  test("derived.ts still exports its types", () => {
    expectTypeOf<BackfillResult>().not.toBeNever();
    expectTypeOf<Derived>().not.toBeNever();
    expectTypeOf<DerivedDeps>().not.toBeNever();
    expectTypeOf<DerivedErrorCode>().not.toBeNever();
    expectTypeOf<DerivedJob>().not.toBeNever();
    expectTypeOf<DerivedKind>().not.toBeNever();
    expectTypeOf<DerivedOutcome>().not.toBeNever();
    expectTypeOf<DerivedStatus>().not.toBeNever();
    expectTypeOf<DerivedStore>().not.toBeNever();
    expectTypeOf<RenderCheckResult>().not.toBeNever();
  });
});
