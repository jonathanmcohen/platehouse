// The plate mesh reader's limits hold by construction (issue #358, review
// findings #383 and #384): for any input, one readPlateMesh call never holds
// more than its memory budget in mesh arrays, never inflates more than its
// total, never does more than its parsing work or its component walk, and
// stops with too_large at the point a limit would be passed.
//
// The checks do not take the reader's word for it. Every hostile file from
// the seeded generator (support/hostile.ts) is read with two meters the
// reader cannot see: every Float32Array and Uint32Array allocated while it
// runs (tracking subclasses put in place of the globals for the call), and
// every inflated byte handed out by the zip layer (pump, wrapped), with the
// name of each entry read. The reader's own report (onBudget) must agree
// with those meters, and stay within the limits it was given.
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";

const meters = vi.hoisted(() => ({ inflated: 0, reads: [] as string[] }));
vi.mock("../src/archive.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("../src/archive.js")>();
  return {
    ...real,
    pump: (...args: Parameters<typeof real.pump>) => {
      const [zip, entry, cap, take] = args;
      meters.reads.push(entry.fileNameRaw.toString("latin1"));
      return real.pump(zip, entry, cap, (chunk) => {
        meters.inflated += chunk.length;
        return take(chunk);
      });
    },
  };
});

import {
  PLATE_MESH_LIMITS,
  type PlateMesh,
  type PlateMeshBudgetReport,
  PlateMeshError,
  type PlateMeshLimits,
  readPlateMesh,
  validatePlateMesh,
} from "../src/index.js";
import {
  MAX_ZIP_DIRECTORY_BYTES,
  MAX_ZIP_ENTRIES,
  ZIP_ENTRY_OVERHEAD_BYTES,
} from "../src/limits.js";
import { buildZip, writeTmp, type ZipEntry } from "./support/fixture-builder.js";
import {
  duplicateSkipped,
  FAMILIES,
  type Family,
  hostile,
  overflowing,
  overlappingZip,
  stripMesh,
  wideIndex,
} from "./support/hostile.js";
import {
  boxMesh,
  buildItem,
  componentObject,
  meshObject,
  modelXml,
  moved,
  settingsXml,
} from "./support/plate-models.js";

const MiB = 1024 * 1024;

/** Lower limits than the defaults, so each case reaches them quickly. */
const LIMITS: Partial<PlateMeshLimits> = {
  meshBytes: 4 * MiB,
  inflateBytes: 8 * MiB,
  work: 50_000_000,
  walkSteps: 20_000_000,
  triangles: 150_000,
  instances: 2_000,
  components: 20_000,
};

/** One inflate chunk: the most a read can inflate past its total before it stops. */
const CHUNK_SLACK = 64 * 1024;

interface Run {
  outcome: PlateMesh | PlateMeshError;
  report: PlateMeshBudgetReport | undefined;
  /** Bytes of typed arrays allocated during the call, by the tracking subclasses. */
  allocated: number;
  inflated: number;
  reads: string[];
}

/** Bytes a typed array constructor call allocates: none for a view of an existing buffer. */
function allocates(args: unknown[], bytes: number): number {
  const first = args[0];
  return first instanceof ArrayBuffer || first instanceof SharedArrayBuffer ? 0 : bytes;
}

async function metered(bytes: Buffer, limits: Partial<PlateMeshLimits> = LIMITS): Promise<Run> {
  const path = writeTmp(bytes);
  const RealF32 = globalThis.Float32Array;
  const RealU32 = globalThis.Uint32Array;
  let allocated = 0;
  class F32 extends RealF32 {
    constructor(...args: unknown[]) {
      super(...(args as unknown as [number]));
      allocated += allocates(args, this.byteLength);
    }
  }
  class U32 extends RealU32 {
    constructor(...args: unknown[]) {
      super(...(args as unknown as [number]));
      allocated += allocates(args, this.byteLength);
    }
  }
  meters.inflated = 0;
  meters.reads = [];
  let report: PlateMeshBudgetReport | undefined;
  globalThis.Float32Array = F32 as typeof Float32Array;
  globalThis.Uint32Array = U32 as typeof Uint32Array;
  let outcome: PlateMesh | PlateMeshError;
  try {
    outcome = await readPlateMesh(path, 1, {
      limits,
      onBudget: (r: PlateMeshBudgetReport) => {
        report = r;
      },
    } as Parameters<typeof readPlateMesh>[2]);
  } catch (err) {
    if (!(err instanceof PlateMeshError)) throw err;
    outcome = err;
  } finally {
    globalThis.Float32Array = RealF32;
    globalThis.Uint32Array = RealU32;
  }
  return { outcome, report, allocated, inflated: meters.inflated, reads: [...meters.reads] };
}

/** The bytes of the distinct buffers a mesh's pieces keep alive. */
function liveBytesOf(mesh: PlateMesh): number {
  const buffers = new Set<ArrayBufferLike>();
  for (const p of mesh.pieces) {
    buffers.add(p.positions.buffer);
    buffers.add(p.indices.buffer);
  }
  let total = 0;
  for (const b of buffers) total += b.byteLength;
  return total;
}

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
const cases = FAMILIES.flatMap((family) => SEEDS.map((seed) => [family, seed] as [Family, number]));

describe("readPlateMesh keeps every limit on hostile files", () => {
  it.each(cases)("%s, seed %i", async (family, seed) => {
    const file = hostile(family, seed);
    const run = await metered(file.bytes);
    const what = `${file.label} (${family} seed ${seed})`;

    // A mesh, or too_large; never damaged, no_mesh or a crash.
    if (run.outcome instanceof PlateMeshError) {
      expect(run.outcome.problem, `${what}: ${run.outcome.message}`).toBe("too_large");
    } else {
      expect(run.outcome.triangles, what).toBeLessThanOrEqual(LIMITS.triangles as number);
    }

    const report = run.report;
    expect(report, `${what}: no budget report`).toBeDefined();
    if (report === undefined) return;
    // Memory: the peak of live mesh arrays, and every allocation charged.
    expect(report.peakLiveBytes, what).toBeLessThanOrEqual(LIMITS.meshBytes as number);
    expect(run.allocated, `${what}: arrays allocated but not charged`).toBe(report.allocatedBytes);
    // Inflate: the total across every part and every read, every inflated
    // byte charged but the one chunk refused when the total is reached.
    expect(report.inflatedBytes, what).toBeLessThanOrEqual(LIMITS.inflateBytes as number);
    expect(run.inflated - report.inflatedBytes, what).toBeGreaterThanOrEqual(0);
    expect(run.inflated - report.inflatedBytes, what).toBeLessThanOrEqual(CHUNK_SLACK);
    // Work: every inflated character was charged as it was scanned (the files
    // are ASCII, one character a byte), and the total stays within the limit.
    expect(report.work, what).toBeGreaterThanOrEqual(report.inflatedBytes);
    expect(report.work, what).toBeLessThanOrEqual(LIMITS.work as number);
    expect(report.walkSteps, what).toBeLessThanOrEqual(LIMITS.walkSteps as number);
    // Nothing left charged but what the result holds.
    expect(report.liveBytes, what).toBe(
      run.outcome instanceof PlateMeshError ? 0 : liveBytesOf(run.outcome),
    );
    // Each part read at most twice: once for its objects, once more for meshes found needed later.
    const perPart = new Map<string, number>();
    for (const name of run.reads) perPart.set(name, (perPart.get(name) ?? 0) + 1);
    for (const [name, n] of perPart) {
      if (name.startsWith("Metadata/")) expect(n, `${what}: ${name}`).toBe(1);
      else expect(n, `${what}: ${name} read ${n} times`).toBeLessThanOrEqual(2);
    }
  });
});

describe("the review findings, by name", () => {
  it("#383: a part read again for a new object never makes a second copy of a mesh it holds", async () => {
    // A chain of 15 in a part of its own over one 12,282-vertex mesh: every
    // level needs one new object from the part. Holding the mesh once costs
    // about 295 KB, at most four times that with the growth of its arrays.
    const run = await metered(hostile("chain", 3).bytes, { ...LIMITS, triangles: 1_000_000 });
    const label = hostile("chain", 3).label;
    expect(label).toMatch(/in a part/);
    const meshOnce = 12_282 * 12 + 12_280 * 12;
    expect(run.allocated, label).toBeLessThanOrEqual(4 * meshOnce + 64 * 1024);
  });

  it("#384: the bytes inflated across every part and read stay within the total", async () => {
    const file = hostile("overlapping", 6);
    const run = await metered(file.bytes);
    expect(run.inflated, file.label).toBeLessThanOrEqual(
      (LIMITS.inflateBytes as number) + CHUNK_SLACK,
    );
    expect(run.outcome, file.label).toBeInstanceOf(PlateMeshError);
    expect((run.outcome as PlateMeshError).problem).toBe("too_large");
  });

  it("a part every level reaches through its own name is read at most twice", async () => {
    const file = hostile("sameNamePath", 5);
    const run = await metered(file.bytes);
    const reads = run.reads.filter((n) => n === "3D/Objects/self.model").length;
    expect(reads, file.label).toBeLessThanOrEqual(2);
  });

  it("tags as long as the scanner allows, with no = in them, are read in one pass each", async () => {
    // A backtracking attribute regex took minutes on each of these tags, on
    // the server's main thread and outside the work budget (review of PR
    // #368). Read under the default limits, so every tag reaches attrs().
    for (const seed of [1, 2, 3]) {
      const file = hostile("longTags", seed);
      const started = performance.now();
      const run = await metered(file.bytes, {});
      const took = performance.now() - started;
      expect(run.outcome, file.label).not.toBeInstanceOf(PlateMeshError);
      // Only the tetrahedron: object 100's long vertex leaves its mesh unreadable.
      expect((run.outcome as PlateMesh).pieces, file.label).toHaveLength(1);
      expect((run.outcome as PlateMesh).triangles, file.label).toBe(4);
      expect(took, file.label).toBeLessThan(5000);
    }
  });

  it("a placed mesh's triangles count when it is placed, so a chain over a big mesh stops before its mesh is read", async () => {
    // 11 instances of a 5,497-vertex mesh draw about 60,000 triangles, over
    // the 20,000 asked for: refused while walking, before M is held.
    const file = hostile("chain", 7);
    expect(file.label).toMatch(/chain of 1[0-6]/);
    const run = await metered(file.bytes, { ...LIMITS, triangles: 20_000 });
    expect(run.outcome).toBeInstanceOf(PlateMeshError);
    expect((run.outcome as PlateMeshError).problem).toBe("too_large");
    expect(run.report?.peakLiveBytes ?? Number.POSITIVE_INFINITY).toBeLessThan(64 * 1024);
  });
});

describe("each mesh is read once and only what the result uses is kept", () => {
  /** A project with root objects and plate 1's instances, every mesh in 3D/3dmodel.model. */
  function rootOnly(
    resources: string[],
    items: string[],
    instances: Array<[number, number]>,
  ): Buffer {
    const ids = [...new Set(instances.map(([id]) => id))];
    return overlappingZip([
      { name: "3D/3dmodel.model", data: modelXml(resources, items) },
      {
        name: "Metadata/model_settings.config",
        data: settingsXml(
          ids.map((id) => ({ id })),
          [{ index: 1, instances }],
        ),
      },
    ]);
  }

  it("a mesh taken on a part's first read is not read again when the part is read for another", async () => {
    // A (big, a plate object: taken on the root's first read) and B, made of
    // the small mesh C, which is found needed only after that read.
    const alone = await metered(
      rootOnly([meshObject(1, stripMesh(20_000))], [buildItem(1)], [[1, 0]]),
    );
    const both = await metered(
      rootOnly(
        [
          meshObject(1, stripMesh(20_000)),
          meshObject(3, stripMesh(10)),
          componentObject(2, [{ objectId: 3 }]),
        ],
        [buildItem(1), buildItem(2, moved(50, 0))],
        [
          [1, 0],
          [2, 0],
        ],
      ),
    );
    expect(both.reads.filter((n) => n === "3D/3dmodel.model")).toHaveLength(2);
    // Only C's small arrays on top of A's: A was not read a second time.
    expect(both.allocated - alone.allocated).toBeLessThanOrEqual(2 * 3 * 256 * 4);
  });

  it("a mesh read but placed nowhere is freed before the result is handed back", async () => {
    // Object 1's mesh is taken on the root's first read, as a plate object,
    // but its instance 5 has no build item, so nothing places it.
    const run = await metered(
      rootOnly(
        [meshObject(1, stripMesh(5_000)), meshObject(2, stripMesh(10))],
        [buildItem(1), buildItem(2, moved(50, 0))],
        [
          [1, 5],
          [2, 0],
        ],
      ),
    );
    expect(run.outcome).not.toBeInstanceOf(PlateMeshError);
    const mesh = run.outcome as PlateMesh;
    expect(mesh.pieces).toHaveLength(1);
    expect(run.report?.liveBytes).toBe(liveBytesOf(mesh));
    expect(run.report?.peakLiveBytes ?? 0).toBeGreaterThan(liveBytesOf(mesh));
  });
});

describe("the limits a caller may set", () => {
  it("can be lowered but never raised past the defaults", async () => {
    const file = hostile("hugeMesh", 1);
    const raised = await metered(file.bytes, {
      meshBytes: PLATE_MESH_LIMITS.meshBytes * 10,
      inflateBytes: PLATE_MESH_LIMITS.inflateBytes * 10,
    });
    expect(raised.report?.limits.meshBytes).toBe(PLATE_MESH_LIMITS.meshBytes);
    expect(raised.report?.limits.inflateBytes).toBe(PLATE_MESH_LIMITS.inflateBytes);
    const lowered = await metered(file.bytes, { meshBytes: 64 * 1024 });
    expect(lowered.report?.limits.meshBytes).toBe(64 * 1024);
    expect((lowered.outcome as PlateMeshError).problem).toBe("too_large");
  });
});

describe("the limits hold by construction", () => {
  const source = readFileSync(new URL("../src/plate-mesh.ts", import.meta.url), "utf8");
  /** The text of a top-level class or function, up to the next one. */
  const body = (start: string): string => {
    const at = source.indexOf(start);
    expect(at, start).toBeGreaterThanOrEqual(0);
    const next = source.slice(at + start.length).search(/\n(class|async function|function) /);
    return source.slice(at, next < 0 ? undefined : at + start.length + next);
  };

  it("makes mesh arrays only inside the budget, which charges before it allocates", () => {
    const allocations = [...source.matchAll(/new (Float32Array|Uint32Array)\(/g)];
    expect(allocations).toHaveLength(2);
    const budget = body("class Budget {");
    for (const a of allocations) expect(budget).toContain(a[0]);
    const charge = budget.indexOf("this.charge(length * 4);");
    expect(charge).toBeGreaterThanOrEqual(0);
    expect(charge).toBeLessThan(budget.indexOf("new Float32Array("));
    // No other way to a typed array: no slice, from, of or copy of one.
    expect(source).not.toMatch(/\.slice\(0, 3 \*|Float32Array\.from|Uint32Array\.from/);
  });

  it("inflates only through inflateEntry, which charges each chunk before handing it on", () => {
    expect([...source.matchAll(/\bpump\(/g)]).toHaveLength(1);
    const inflate = body("async function inflateEntry(");
    expect(inflate).toContain("pump(");
    const charge = inflate.indexOf("budget.inflate(chunk.length);");
    expect(charge).toBeGreaterThanOrEqual(0);
    expect(charge).toBeLessThan(inflate.indexOf("take(chunk);"));
    expect(source).not.toMatch(/readCapped/);
  });
});

describe("the third round of review findings, by name", () => {
  it("#392: 9,999 plate instances of an object of 99,990 skipped components take one walk of it, not 9,999", async () => {
    const started = performance.now();
    // 9,999 copies and the tetrahedron: exactly the 10,000 requests the instance limit allows.
    const run = await metered(duplicateSkipped(99_990, 9_999), {});
    const took = performance.now() - started;
    expect(run.outcome).not.toBeInstanceOf(PlateMeshError);
    // The tetrahedron, once; object 50 places nothing.
    expect((run.outcome as PlateMesh).instances).toHaveLength(1);
    // Walking object 50 once is about 100,000 steps; once per instance would be 1e9.
    expect(run.report?.walkSteps ?? Number.POSITIVE_INFINITY).toBeLessThan(20_000_000);
    expect(run.report?.work ?? Number.POSITIVE_INFINITY).toBeLessThan(20_000_000);
    expect(took).toBeLessThan(5_000);
  }, 120_000);

  it.each([0, 1, 2, 3, 4])(
    "#393: transforms that overflow (case %i) place nothing; every transform handed back is finite as a float32",
    async (variant) => {
      const run = await metered(overflowing(variant), {});
      expect(run.outcome).not.toBeInstanceOf(PlateMeshError);
      const mesh = run.outcome as PlateMesh;
      for (const inst of mesh.instances) {
        for (const n of inst.transform)
          expect(Number.isFinite(Math.fround(n)), String(n)).toBe(true);
      }
      // Only the tetrahedron is placed.
      expect(mesh.instances).toHaveLength(1);
    },
  );

  it.each([0xffffffff, 0x100000000, 0x100000001, 2 ** 40])(
    "#394: a triangle naming vertex %i is refused, never wrapped to a small number",
    async (index) => {
      const run = await metered(wideIndex(index, true), {});
      expect(run.outcome).toBeInstanceOf(PlateMeshError);
      expect((run.outcome as PlateMeshError).problem).toBe("no_mesh");
    },
  );
});

describe("every result is a mesh that passes the validator, or a verdict on the file", () => {
  it.each(cases)("%s, seed %i", async (family, seed) => {
    const file = hostile(family, seed);
    const run = await metered(file.bytes);
    if (run.outcome instanceof PlateMeshError) return;
    // The validator the server runs on the main thread before anything is stored.
    expect(() => validatePlateMesh(run.outcome, LIMITS), file.label).not.toThrow();
  });
});

describe("the component walk budget", () => {
  it("a walk of copies that all overflow ends on the walk budget", async () => {
    // Walk steps have their own limit, apart from the characters scanned, and
    // every step is charged, so a small limit runs the same code path as the
    // default, which is 20,000,000. The default's timing at real scale is a
    // benchmark question, not a pass or fail one: the assertions on it are on
    // its value.
    expect(PLATE_MESH_LIMITS.walkSteps).toBe(20_000_000);
    expect(PLATE_MESH_LIMITS.work).toBe(2_000_000_000);
    const scale = "1e20 0 0 0 1e20 0 0 0 1e20 0 0 0";
    const components = Array.from({ length: 900 }, () => ({ objectId: 1, transform: scale }));
    const items = Array.from({ length: 3_000 }, () => buildItem(2, scale));
    const bytes = buildZip([
      {
        name: "3D/3dmodel.model",
        data: modelXml([meshObject(1, boxMesh(10)), componentObject(2, components)], items),
      },
      {
        name: "Metadata/model_settings.config",
        data: settingsXml(
          [{ id: 1 }, { id: 2 }],
          [{ index: 1, instances: items.map((_, i): [number, number] => [2, i]) }],
        ),
      },
    ]);
    const walkSteps = 2_000_000;
    const run = await metered(bytes, { walkSteps });
    expect(run.outcome).toBeInstanceOf(PlateMeshError);
    expect((run.outcome as PlateMeshError).problem).toBe("too_large");
    expect((run.outcome as PlateMeshError).message).toContain("component walk");
    expect(run.report?.walkSteps).toBe(walkSteps);
    expect(run.report?.limits.walkSteps).toBe(walkSteps);
  });

  it("with the default limit, a walk of copies that all overflow ends on the walk budget", async () => {
    // Needs more than 20,000,000 steps, so the default limit is what stops it.
    // Its time is logged, never asserted: a runner's speed is not a pass or fail.
    const scale = "1e20 0 0 0 1e20 0 0 0 1e20 0 0 0";
    const components = Array.from({ length: 2_500 }, () => ({ objectId: 1, transform: scale }));
    const items = Array.from({ length: 9_000 }, () => buildItem(2, scale));
    const bytes = buildZip([
      {
        name: "3D/3dmodel.model",
        data: modelXml([meshObject(1, boxMesh(10)), componentObject(2, components)], items),
      },
      {
        name: "Metadata/model_settings.config",
        data: settingsXml(
          [{ id: 1 }, { id: 2 }],
          [{ index: 1, instances: items.map((_, i): [number, number] => [2, i]) }],
        ),
      },
    ]);
    const started = performance.now();
    const run = await metered(bytes, {});
    console.info(`default walk limit: ${Math.round(performance.now() - started)} ms`);
    expect(run.outcome).toBeInstanceOf(PlateMeshError);
    expect((run.outcome as PlateMeshError).problem).toBe("too_large");
    expect((run.outcome as PlateMeshError).message).toContain("component walk");
    expect(run.report?.walkSteps).toBe(20_000_000);
  }, 30_000);
});

describe("part-name index", () => {
  const PART = "3D/Objects/part.model";
  const settings = settingsXml([], []);

  /** The ways to write PART for the i-th spelling: each letter as is, case swapped, or %XX. */
  function spelling(i: number): string {
    let n = i;
    let out = "";
    for (const ch of PART) {
      if (!/[A-Za-z]/.test(ch)) {
        out += ch;
        continue;
      }
      const swapped = ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase();
      const hex = (c: string): string => c.charCodeAt(0).toString(16);
      const variant = n % 4;
      n = Math.floor(n / 4);
      out += [ch, swapped, `%${hex(ch).toUpperCase()}`, `%${hex(swapped)}`][variant];
    }
    return out;
  }

  it("many spellings of one part read it at most twice and are charged once each", async () => {
    // From 1, so none is the entry's own name, which the raw lookup would find.
    const spellings = Array.from({ length: 200 }, (_, i) => spelling(i + 1));
    expect(new Set(spellings).size).toBe(200);
    expect(spellings).not.toContain(PART);
    const spelt = spellings.reduce((sum, s) => sum + s.length, 0);
    const object = componentObject(
      10,
      spellings.map((s) => ({ objectId: 1, path: `/${s}` })),
    );
    const partXml = modelXml([meshObject(1, boxMesh(10))], null);
    const ROOT_NAME = "3D/3dmodel.model";
    const SETTINGS_NAME = "Metadata/model_settings.config";
    /** Every entry name, each charged once when the index is built. */
    const keys = ROOT_NAME.length + SETTINGS_NAME.length + PART.length;
    /** Object 10 placed `copies` times, so the walk resolves each spelling that many times. */
    const read = async (copies: number) => {
      const rootXml = modelXml(
        [object],
        Array.from({ length: copies }, (_, i) => buildItem(10, moved(50 * i, 0))),
      );
      const run = await metered(
        buildZip([
          { name: ROOT_NAME, data: rootXml },
          { name: SETTINGS_NAME, data: settings },
          { name: PART, data: partXml },
        ]),
      );
      return { run, rootXml };
    };

    const once = await read(1);
    const twice = await read(2);
    for (const [copies, { run }] of [
      [1, once],
      [2, twice],
    ] as const) {
      expect(run.outcome, `${copies}`).not.toBeInstanceOf(PlateMeshError);
      expect((run.outcome as PlateMesh).instances).toHaveLength(200 * copies);
      expect((run.outcome as PlateMesh).pieces).toHaveLength(1);
      expect(run.reads.filter((n) => n === PART).length).toBeLessThanOrEqual(2);
    }
    // Every part and config character is scanned or parsed, ASCII and so one
    // unit each; the index charges each key; and each spelling is charged on
    // top of the scanner's charge for the root text it sits in.
    const charged = (rootXml: string): number =>
      rootXml.length + partXml.length + settings.length + keys + spelt;
    expect(once.run.report?.work).toBeGreaterThanOrEqual(charged(once.rootXml));
    expect(twice.run.report?.work).toBeGreaterThanOrEqual(charged(twice.rootXml));
    // Resolving every spelling a second time charges nothing more: past the
    // longer root text, the second copy costs well under the spellings once
    // (charging them again would add all of spelt).
    const more =
      (twice.run.report?.work as number) -
      (once.run.report?.work as number) -
      (twice.rootXml.length - once.rootXml.length);
    expect(more).toBeLessThan(spelt / 2);
  });

  /** A root with a plain box and a component naming a part that is not there. */
  const namingMissing = modelXml(
    [
      meshObject(1, boxMesh(10)),
      componentObject(2, [{ objectId: 1, path: "/3D/Objects/missing.model" }]),
    ],
    [buildItem(1), buildItem(2, moved(100, 0))],
  );
  const project = (padding: ZipEntry[]): Buffer =>
    buildZip([
      { name: "3D/3dmodel.model", data: namingMissing },
      { name: "Metadata/model_settings.config", data: settings },
      { name: "Metadata/project_settings.config", data: "{}" },
      ...padding,
    ]);
  /** What listing the directory charges for an entry with a name of `length` bytes. */
  const charged = (length: number): number => 46 + ZIP_ENTRY_OVERHEAD_BYTES + 2 * length;

  it("an index over the most entries the directory takes ends within the work limit", async () => {
    const head = ["3D/3dmodel.model", "Metadata/model_settings.config"];
    head.push("Metadata/project_settings.config");
    const count = MAX_ZIP_ENTRIES - head.length;
    const headBytes = head.reduce((sum, name) => sum + charged(name.length), 0);
    // The longest padding name the directory cap takes, less two bytes of margin.
    const longest = Math.floor(((MAX_ZIP_DIRECTORY_BYTES - headBytes) / count - charged(0)) / 2);
    const length = longest - 2;
    expect(headBytes + count * charged(longest)).toBeLessThanOrEqual(MAX_ZIP_DIRECTORY_BYTES);
    expect(headBytes + count * charged(longest + 1)).toBeGreaterThan(MAX_ZIP_DIRECTORY_BYTES);
    const padding = Array.from(
      { length: count },
      (_, i): ZipEntry => ({
        name: `p/${String(i).padStart(length - 2, "0")}`,
        data: Buffer.alloc(0),
        method: 0,
      }),
    );
    expect(padding.every((e) => e.name.length === length)).toBe(true);
    const run = await metered(project(padding));
    if (run.outcome instanceof PlateMeshError) {
      expect(run.outcome.problem, run.outcome.message).not.toBe("damaged");
    }
    // The plain box, with the missing part left out.
    expect((run.outcome as PlateMesh).instances).toHaveLength(1);
    // The index ran: every entry's key was charged by its length.
    const keys = [...head, ...padding.map((e) => e.name)];
    expect(run.report?.work).toBeGreaterThanOrEqual(keys.reduce((sum, k) => sum + k.length, 0));
  });

  it("an index over long names is charged per character", async () => {
    const length = 3_700;
    const padding = Array.from(
      { length: 1_000 },
      (_, i): ZipEntry => ({
        name: `p/${String(i).padStart(4, "0")}/`.padEnd(length, "a"),
        data: Buffer.alloc(0),
        method: 0,
      }),
    );
    const names = padding.reduce((sum, e) => sum + e.name.length, 0);
    expect(names).toBe(3_700_000);
    const bytes = project(padding);

    const whole = await metered(bytes);
    expect((whole.outcome as PlateMesh).instances).toHaveLength(1);
    expect(whole.report?.work).toBeGreaterThanOrEqual(names);

    const half = await metered(bytes, { ...LIMITS, work: names / 2 });
    expect(half.outcome).toBeInstanceOf(PlateMeshError);
    expect((half.outcome as PlateMeshError).problem).toBe("too_large");
    expect((half.outcome as PlateMeshError).message).toContain("parsing work");
  });
});
