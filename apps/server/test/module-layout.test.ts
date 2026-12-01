// The layout of the render code (src/derived/) and the inbox watcher
// (src/inbox/): which files each folder holds, that no file imports its
// folder's entry or sits in an import cycle, that no module exports a
// reassignable binding, and that the entry's public surface is exactly what
// the app imports. These are characterisation tests: they pass on the code
// as it stands, and keep passing while the entries are split into modules.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

/** The modules src/derived/ holds. */
const DERIVED_MODULES = [
  "client.ts",
  "derived.ts",
  "mesh.ts",
  "picture.ts",
  "preview.ts",
  "scad.ts",
  "step.ts",
  "working-copies.ts",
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
