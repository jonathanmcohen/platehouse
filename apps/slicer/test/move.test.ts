// The plate mover: the decision (plain objects), moveFile on real .3mf files,
// and runMoveWorker running a fake worker under the fake wrappers.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type PlateFootprint, readPlateFootprint } from "@platehouse/threemf";
import { buildSliceable, plateOrigin, sliceableEntries } from "@platehouse/threemf/test/sliceable";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import { buildZip } from "../../../packages/threemf/test/support/fixture-builder.js";
import type { BedRect, LoadedBed } from "../src/bed.js";
import {
  decideMove,
  MOVE_COPY_FILE,
  MOVE_RESULT_FILE,
  MOVE_RESULT_MAX_BYTES,
  MOVED_STILL_REFUSED,
  moveFile,
  moveResult,
  NOT_MOVED,
  plateOriginOf,
  runMoveWorker,
  WORKER_REASONS,
} from "../src/move.js";
import {
  landrunArgs,
  prlimitArgs,
  type SandboxConfig,
  sandboxPaths,
  sandboxRules,
} from "../src/sandbox.js";
import { fakeChoom, fakeLandrun, fakeMoveWorker, fakePrlimit, stubDir } from "./support/stubs.js";
import { removeTempDirs, tempDir } from "./support/tmp.js";

afterEach(removeTempDirs);
afterAll(removeTempDirs);

const square = (size: number): BedRect => ({ minX: 0, minY: 0, maxX: size, maxY: size });
const A1 = square(180);
const P1S = square(256);
const P1S_EXCLUDE: BedRect = { minX: 0, minY: 0, maxX: 18, maxY: 28 };

function footprint(box: BedRect, over: Partial<PlateFootprint> = {}): PlateFootprint {
  return {
    box,
    items: [1],
    plates: 1,
    printableArea: ["0x0", "256x0", "256x256", "0x256"],
    ...over,
  };
}
const boxAt = (x: number, y: number, w: number, d = w): BedRect => ({
  minX: x,
  minY: y,
  maxX: x + w,
  maxY: y + d,
});

describe("plateOriginOf", () => {
  test("plate 2 of 2 on a 256 bed is one column and 1.2 beds to the right", () => {
    expect(plateOriginOf(2, 2, P1S)).toEqual({ x: 307.2, y: 0 });
  });

  test("plate 1 is the origin, with +0 and not -0", () => {
    expect(plateOriginOf(1, 9, P1S)).toEqual({ x: 0, y: 0 });
  });

  test.each([
    [9, 256],
    [9, 180],
    [5, 256],
    [5, 180],
  ])("matches the fixture's plateOrigin for plates 1-%i on a %i bed", (count, size) => {
    for (let n = 1; n <= count; n++) {
      expect(plateOriginOf(n, count, square(size))).toEqual(plateOrigin(n - 1, count, size));
    }
  });

  test("uses the area's width for columns and its depth for rows", () => {
    const saved: BedRect = { minX: 0, minY: 0, maxX: 180, maxY: 200 };
    expect(plateOriginOf(4, 4, saved)).toEqual({ x: 216, y: -240 });
  });
});

describe("decideMove", () => {
  const bed = A1;

  test("a 20 mm cube at 210-230 on the 180 bed moves to the middle", () => {
    expect(decideMove(footprint(boxAt(210, 210, 20)), 1, bed, null)).toEqual({
      move: true,
      dx: -130,
      dy: -130,
    });
  });

  test("a footprint 200 mm wide is too_wide and one 190 mm deep is too_deep", () => {
    expect(decideMove(footprint(boxAt(0, 0, 200, 20)), 1, bed, null)).toEqual({
      move: false,
      why: "too_wide",
    });
    expect(decideMove(footprint(boxAt(0, 0, 20, 190)), 1, bed, null)).toEqual({
      move: false,
      why: "too_deep",
    });
  });

  test("a footprint exactly as wide as the bed fits", () => {
    expect(decideMove(footprint(boxAt(10, 10, 180)), 1, bed, null)).toEqual({
      move: true,
      dx: -10,
      dy: -10,
    });
  });

  test("a cube and a slab together 230 mm wide are too_wide (objects are not packed)", () => {
    expect(decideMove(footprint(boxAt(0, 0, 230, 20)), 1, bed, null)).toEqual({
      move: false,
      why: "too_wide",
    });
  });

  test("plate 2 of 2 on a saved 256 area moves by the origin's offset", () => {
    const fp = footprint(boxAt(307.2 + 210, 210, 20, 20), { plates: 2 });
    const d = decideMove(fp, 2, bed, null);
    expect(d.move).toBe(true);
    if (d.move) {
      expect(d.dx).toBeCloseTo(307.2 + 90 - (307.2 + 220), 9);
      expect(d.dy).toBeCloseTo(-130, 9);
    }
  });

  test("plate 2 with no saved area, or one with no box, has no_origin", () => {
    const at = boxAt(300, 10, 20);
    expect(decideMove(footprint(at, { plates: 2, printableArea: null }), 2, bed, null)).toEqual({
      move: false,
      why: "no_origin",
    });
    expect(
      decideMove(
        footprint(at, { plates: 2, printableArea: ["0x0", "1e3x0", "0x5"] }),
        2,
        bed,
        null,
      ),
    ).toEqual({ move: false, why: "no_origin" });
    expect(decideMove(footprint(at, { plates: 2, printableArea: [] }), 2, bed, null)).toEqual({
      move: false,
      why: "no_origin",
    });
  });

  test("plate 2 with a 300,000-point saved area gets an answer and does not throw", () => {
    const area = Array.from({ length: 300_000 }, (_, i) => `${i % 256}x${i % 256}`);
    const at = boxAt(300, 10, 20);
    // A diagonal of points still has a box: 255 by 255, so plate 2 sits one column right.
    const d = decideMove(footprint(at, { plates: 2, printableArea: area }), 2, bed, null);
    expect(d.move).toBe(true);
    if (d.move) expect(d.dx).toBeCloseTo(255 * 1.2 + 90 - 310, 9);
    const flat = Array.from({ length: 300_000 }, (_, i) => `${i % 256}x5`);
    expect(decideMove(footprint(at, { plates: 2, printableArea: flat }), 2, bed, null)).toEqual({
      move: false,
      why: "no_origin",
    });
  });

  test("plate 1 with no saved area still moves", () => {
    const d = decideMove(footprint(boxAt(210, 210, 20), { printableArea: null }), 1, bed, null);
    expect(d).toEqual({ move: true, dx: -130, dy: -130 });
  });

  test("a box value that is infinite or past the range is out_of_range", () => {
    expect(
      decideMove(footprint({ ...boxAt(0, 0, 20), maxX: Number.POSITIVE_INFINITY }), 1, bed, null),
    ).toEqual({ move: false, why: "out_of_range" });
    expect(decideMove(footprint({ ...boxAt(0, 0, 20), minX: -100_001 }), 1, bed, null)).toEqual({
      move: false,
      why: "out_of_range",
    });
    expect(decideMove(footprint({ ...boxAt(0, 0, 20), minY: Number.NaN }), 1, bed, null)).toEqual({
      move: false,
      why: "out_of_range",
    });
  });

  test("a plate count outside 1-128, or a plate past the count, is out_of_range", () => {
    const fp = (plates: number) => footprint(boxAt(0, 0, 20), { plates });
    expect(decideMove(fp(129), 1, bed, null)).toEqual({ move: false, why: "out_of_range" });
    expect(decideMove(fp(0), 1, bed, null)).toEqual({ move: false, why: "out_of_range" });
    expect(decideMove(fp(2), 3, bed, null)).toEqual({ move: false, why: "out_of_range" });
    expect(decideMove(fp(2), 0, bed, null)).toEqual({ move: false, why: "out_of_range" });
  });

  test("an already centred box is already_centred", () => {
    expect(decideMove(footprint(boxAt(80, 80, 20)), 1, bed, null)).toEqual({
      move: false,
      why: "already_centred",
    });
  });

  test("a box within 0.001 mm of centre in both axes is already_centred", () => {
    expect(decideMove(footprint(boxAt(80.0005, 79.9995, 20)), 1, bed, null)).toEqual({
      move: false,
      why: "already_centred",
    });
  });

  test("a 240 mm square on the P1S's 256 bed would cross the excluded area", () => {
    expect(decideMove(footprint(boxAt(0, 0, 240)), 1, P1S, P1S_EXCLUDE)).toEqual({
      move: false,
      why: "excluded_area",
    });
  });

  test("a 200 mm square on the P1S's bed moves, and one touching the exclude's edge moves", () => {
    expect(decideMove(footprint(boxAt(0, 0, 200)), 1, P1S, P1S_EXCLUDE).move).toBe(true);
    // 220 wide centred on 128 is 18 to 238: it touches the exclude's edge at 18
    // in X, and overlaps it in Y, so only the open interval lets it through.
    expect(decideMove(footprint(boxAt(0, 0, 220)), 1, P1S, P1S_EXCLUDE).move).toBe(true);
  });

  test("the worker reasons are the seven the decision and the file read give", () => {
    expect([...WORKER_REASONS]).toEqual([
      "too_wide",
      "too_deep",
      "excluded_area",
      "no_origin",
      "already_centred",
      "out_of_range",
      "unreadable",
    ]);
  });
});

describe("the messages", () => {
  test("each reason has its pinned sentence", () => {
    expect(NOT_MOVED.too_wide).toBe(
      "The plate was not moved: its objects together are wider than this bed.",
    );
    expect(NOT_MOVED.too_deep).toBe(
      "The plate was not moved: its objects together are deeper than this bed.",
    );
    expect(NOT_MOVED.excluded_area).toBe(
      "The plate was not moved: in the middle of this bed its objects would cross an area the printer cannot print on.",
    );
    expect(NOT_MOVED.no_origin).toBe(
      "The plate was not moved: the file does not say the size of the bed it was laid out for.",
    );
    expect(NOT_MOVED.already_centred).toBe(
      "The plate was not moved: its objects are already in the middle of this bed.",
    );
    expect(NOT_MOVED.out_of_range).toBe(
      "The plate was not moved: a position in the file is out of range.",
    );
    expect(NOT_MOVED.unreadable).toBe(
      "The plate was not moved: it could not be read within the limits for moving a plate.",
    );
    expect(NOT_MOVED.bed_shape).toBe(
      "The plate was not moved: this printer's bed is not a rectangle.",
    );
    expect(NOT_MOVED.no_space).toBe(
      "The plate was not moved: the slicer does not have room for a moved copy.",
    );
    expect(NOT_MOVED.sandbox_off).toBe("The plate was not moved: the slicer's sandbox is off.");
    expect(NOT_MOVED.failed).toBe("The plate was not moved: the move could not be completed.");
    expect(MOVED_STILL_REFUSED).toBe(
      "Moved to the middle of this bed, the plate was still refused.",
    );
  });

  test("moveResult accepts the two shapes and nothing more", () => {
    expect(moveResult.safeParse({ moved: true, dx: 1, dy: 2 }).success).toBe(true);
    expect(moveResult.safeParse({ moved: false, why: "too_wide" }).success).toBe(true);
    expect(moveResult.safeParse({ moved: false, why: "bed_shape" }).success).toBe(false);
    expect(moveResult.safeParse({ moved: true, dx: 1, dy: 2, extra: 1 }).success).toBe(false);
    expect(moveResult.safeParse({ moved: "yes" }).success).toBe(false);
    expect(moveResult.safeParse({ moved: true, dx: Number.NaN, dy: 0 }).success).toBe(false);
    expect(moveResult.safeParse(JSON.parse('{"moved":true,"dx":1e300,"dy":0}')).success).toBe(
      false,
    );
    expect(moveResult.safeParse({ moved: true, dx: 0, dy: -200_001 }).success).toBe(false);
    expect(moveResult.safeParse({ moved: true, dx: 200_000, dy: -200_000 }).success).toBe(true);
  });
});

describe("moveFile", () => {
  const bed: LoadedBed = { rect: A1, exclude: null };

  function setup(bytes: Buffer) {
    const root = tempDir("slicer-move-");
    const input = join(root, "input.3mf");
    writeFileSync(input, bytes);
    const outDir = join(root, "move");
    mkdirSync(outDir);
    return {
      input,
      outDir,
      copy: join(outDir, MOVE_COPY_FILE),
      result: join(outDir, MOVE_RESULT_FILE),
    };
  }

  test("a cube at 220 moves to the middle of the 180 bed, and the copy and result.json say so", async () => {
    const s = setup(
      buildSliceable({ plates: 1, filaments: 1, cubeSize: 20, at: { x: 220, y: 220 } }),
    );
    const result = await moveFile({ input: s.input, outDir: s.outDir, plate: 1, bed });
    expect(result).toEqual({ moved: true, dx: -130, dy: -130 });
    expect(JSON.parse(readFileSync(s.result, "utf8"))).toEqual(result);
    const fp = await readPlateFootprint(s.copy, 1);
    expect(fp.box).toEqual({ minX: 80, minY: 80, maxX: 100, maxY: 100 });
  });

  test("a 300 mm footprint is too_wide and no copy is written", async () => {
    const s = setup(buildSliceable({ plates: 1, filaments: 1, footprint: 300 }));
    const result = await moveFile({ input: s.input, outDir: s.outDir, plate: 1, bed });
    expect(result).toEqual({ moved: false, why: "too_wide" });
    expect(existsSync(s.copy)).toBe(false);
    expect(JSON.parse(readFileSync(s.result, "utf8"))).toEqual(result);
  });

  test("a damaged plate is unreadable, with no copy and no throw", async () => {
    const whole = buildSliceable({ plates: 1, filaments: 1, at: { x: 220, y: 220 } });
    const s = setup(whole.subarray(0, Math.floor(whole.length / 2)));
    const result = await moveFile({ input: s.input, outDir: s.outDir, plate: 1, bed });
    expect(result).toEqual({ moved: false, why: "unreadable" });
    expect(existsSync(s.copy)).toBe(false);
  });

  test("a zip64 input is unreadable, with no copy", async () => {
    const entries = [...sliceableEntries({ plates: 1, filaments: 1, at: { x: 220, y: 220 } })].map(
      ([name, data]) => ({ name, data }),
    );
    const s = setup(buildZip(entries, { zip64Records: true }));
    const result = await moveFile({ input: s.input, outDir: s.outDir, plate: 1, bed });
    expect(result).toEqual({ moved: false, why: "unreadable" });
    expect(existsSync(s.copy)).toBe(false);
    // The same entries without zip64 records move, so the refusal is the zip64.
    const control = setup(buildZip(entries));
    expect(await moveFile({ input: control.input, outDir: control.outDir, plate: 1, bed })).toEqual(
      { moved: true, dx: -130, dy: -130 },
    );
  });

  test("a plate the file does not have is unreadable", async () => {
    const s = setup(buildSliceable({ plates: 1, filaments: 1, at: { x: 220, y: 220 } }));
    const result = await moveFile({ input: s.input, outDir: s.outDir, plate: 2, bed });
    expect(result).toEqual({ moved: false, why: "unreadable" });
  });

  test("a shift that takes a position out of range is out_of_range, with no copy", async () => {
    const s = setup(
      buildSliceable({ plates: 1, filaments: 1, cubeSize: 20, at: { x: 220, y: 220 } }),
    );
    const far: LoadedBed = {
      rect: { minX: 100_000, minY: 0, maxX: 100_040, maxY: 180 },
      exclude: null,
    };
    const result = await moveFile({ input: s.input, outDir: s.outDir, plate: 1, bed: far });
    expect(result).toEqual({ moved: false, why: "out_of_range" });
    expect(existsSync(s.copy)).toBe(false);
  });

  test("a bed with no rectangle throws", async () => {
    const s = setup(buildSliceable({ plates: 1, filaments: 1 }));
    await expect(
      moveFile({ input: s.input, outDir: s.outDir, plate: 1, bed: { rect: null, exclude: null } }),
    ).rejects.toThrow(/rectangle/);
  });

  test("a result.json already in the folder is an error, not a result", async () => {
    const s = setup(buildSliceable({ plates: 1, filaments: 1, at: { x: 220, y: 220 } }));
    writeFileSync(s.result, "{}");
    await expect(moveFile({ input: s.input, outDir: s.outDir, plate: 1, bed })).rejects.toThrow(
      /EEXIST/,
    );
  });

  test("a caller's lower limits reach the reader", async () => {
    const s = setup(buildSliceable({ plates: 1, filaments: 1, at: { x: 220, y: 220 } }));
    const result = await moveFile({
      input: s.input,
      outDir: s.outDir,
      plate: 1,
      bed,
      limits: { triangles: 1 },
    });
    expect(result).toEqual({ moved: false, why: "unreadable" });
  });
});

describe("runMoveWorker", () => {
  const bed: LoadedBed = { rect: A1, exclude: null };
  const timeoutMs = 20_000;
  const fileSizeBytes = 5_000_000;

  function setup(mode: Parameters<typeof fakeMoveWorker>[1], over: { timeoutMs?: number } = {}) {
    const stubs = stubDir();
    const jobs = tempDir("slicer-move-job-");
    const input = join(jobs, "orca", "input.3mf");
    mkdirSync(join(jobs, "orca"));
    writeFileSync(input, "3mf bytes");
    const moveDir = join(jobs, "move");
    mkdirSync(moveDir);
    const landrun = fakeLandrun(stubs, { kind: "ok", content: "x" });
    const prlimit = fakePrlimit(stubs);
    const choom = fakeChoom(stubs);
    const config: SandboxConfig = {
      openscadDir: "/opt/openscad",
      orcaDir: "/opt/orca",
      profilesDir: "/opt/profiles",
      nodeDir: "/opt/node",
      appDir: "/opt/app",
      landrunBin: landrun.bin,
      choomBin: choom.bin,
      prlimitBin: prlimit.bin,
    };
    const worker = fakeMoveWorker(stubs, mode);
    const opts = {
      ...config,
      worker,
      input,
      plate: 1,
      bed,
      timeoutMs: over.timeoutMs ?? timeoutMs,
      fileSizeBytes,
    };
    return { stubs, input, moveDir, landrun, prlimit, choom, config, worker, opts };
  }

  test("a moved plate gives its result, and the wrappers run in order with the move rules", async () => {
    const stubs = stubDir();
    const log = join(stubs, "worker.log");
    const s = setup({ kind: "moved", log });
    const run = await runMoveWorker(s.opts, s.moveDir);
    expect(run).toEqual({ kind: "result", result: { moved: true, dx: -130, dy: -130 } });
    expect(JSON.parse(readFileSync(log, "utf8").trimEnd())).toEqual([
      s.input,
      s.moveDir,
      "1",
      JSON.stringify(bed),
    ]);
    expect(existsSync(join(s.moveDir, MOVE_COPY_FILE))).toBe(true);
    const rules = sandboxRules("move", { ...sandboxPaths(s.config, s.moveDir), input: s.input });
    const command = [process.execPath, s.worker, s.input, s.moveDir, "1", JSON.stringify(bed)];
    const lines = (f: string) => readFileSync(f, "utf8").trimEnd().split("\n");
    expect(lines(s.prlimit.argsLog)).toEqual([
      ...prlimitArgs("move", Math.ceil(s.opts.timeoutMs / 1000), fileSizeBytes),
      "--",
      s.landrun.bin,
      ...landrunArgs({ rules, command }),
    ]);
    expect(lines(s.landrun.argsLog)).toEqual(landrunArgs({ rules, command }));
    expect(lines(s.choom.argsLog)[0]?.startsWith("-n 1000 --")).toBe(true);
  });

  test("a not-moved answer comes back as it was written", async () => {
    const s = setup({ kind: "notMoved", why: "too_wide" });
    expect(await runMoveWorker(s.opts, s.moveDir)).toEqual({
      kind: "result",
      result: { moved: false, why: "too_wide" },
    });
  });

  test("a crash is failed, with what the worker said led in", async () => {
    const s = setup({ kind: "crash" });
    expect(await runMoveWorker(s.opts, s.moveDir)).toEqual({
      kind: "failed",
      detail: "The plate mover said: boom",
    });
  });

  test.each(["resultLink", "badResult"] as const)("a %s result.json is failed", async (kind) => {
    const target = join(stubDir(), "elsewhere.json");
    writeFileSync(target, '{"moved":true,"dx":1,"dy":1}');
    const s = setup(kind === "resultLink" ? { kind, target } : { kind });
    const run = await runMoveWorker(s.opts, s.moveDir);
    expect(run.kind).toBe("failed");
  });

  test("a result.json of 65,537 bytes is failed unread, and one of 65,536 is read", async () => {
    const big = setup({ kind: "bigResult" });
    expect(await runMoveWorker(big.opts, big.moveDir)).toEqual({
      kind: "failed",
      detail: "The plate mover's answer could not be read.",
    });
    const edge = setup({ kind: "edgeResult" });
    expect(await runMoveWorker(edge.opts, edge.moveDir)).toEqual({
      kind: "result",
      result: { moved: true, dx: 1, dy: 1 },
    });
  });

  test("a worker that exits 0 without writing result.json is failed", async () => {
    const s = setup({ kind: "noResult" });
    expect(await runMoveWorker(s.opts, s.moveDir)).toEqual({
      kind: "failed",
      detail: "The plate mover's answer could not be read.",
    });
  });

  test("a worker that outlives its time is timedOut and its process is gone", async () => {
    const pidFile = join(stubDir(), "pid");
    const s = setup({ kind: "sleep", pidFile }, { timeoutMs: 500 });
    expect(await runMoveWorker(s.opts, s.moveDir)).toEqual({ kind: "timedOut" });
    const pid = Number(readFileSync(pidFile, "utf8"));
    expect(() => process.kill(pid, 0)).toThrow();
  });

  test("the result's size cap is 64 KiB", () => {
    expect(MOVE_RESULT_MAX_BYTES).toBe(64 * 1024);
  });
});
