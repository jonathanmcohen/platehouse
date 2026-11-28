// Moving a plate onto the loaded printer's bed (#489) on the real OrcaSlicer
// in the built image, and the built move worker (dist/src/move.js) run
// directly, without landrun: its argument parsing and its happy path.
//
// OrcaSlicer 2.5.3 places a one-filament plate that fits the bed by itself
// (test/container/slice.test.ts), so the plates here are the one it still
// refuses: two filaments, both cubes fully on the A1 mini's bed, (60, 60) and
// (120, 60), in a project saved for the P1S. Orca answers -50 for it, with 2.5.0
// and 2.5.3 alike, and only the move rescues it.
import { slicerContract } from "@platehouse/slicer-contract";
import { buildSliceable } from "@platehouse/threemf/test/sliceable";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { NOT_MOVED } from "../../src/move.js";
import { TOO_BIG_DETAIL } from "../../src/orca.js";
import { type RunningSlicer, startSlicer } from "./support/slicer.js";

let slicer: RunningSlicer;
beforeAll(async () => {
  slicer = await startSlicer();
});
afterAll(() => slicer?.stop());

const A1_MINI = "Bambu Lab A1 mini 0.4 nozzle";
const P1S = "Bambu Lab P1S 0.4 nozzle";

async function post(file: Uint8Array, printer: string, plate: number, move: boolean) {
  const res = await fetch(
    `${slicer.base}/v1/slice?printer=${encodeURIComponent(printer)}&plate=${plate}${move ? "&move=1" : ""}`,
    { method: "POST", headers: { "content-type": "application/octet-stream" }, body: file },
  );
  expect(res.status).toBe(200);
  const raw = await res.json();
  return { raw, body: slicerContract.sliceResult.parse(raw) };
}

/** Two cubes of two filaments, both on the A1 mini's 180 mm bed (centres in mm). */
const TWO_COLOUR_CUBES = [
  { x: 60, y: 60 },
  { x: 120, y: 60 },
];

describe("moving a plate on the real OrcaSlicer", () => {
  test("a two-colour plate that fits the A1 mini's bed is refused as it is and slices when moved", async () => {
    const file = buildSliceable({ plates: 1, filaments: 2, cubes: TWO_COLOUR_CUBES });
    const refused = await post(file, A1_MINI, 1, false);
    expect(refused.body.status).toBe("failed");
    if (refused.body.status !== "failed") return;
    expect(refused.body.code).toBe(-50);
    expect(refused.body.reason).toBe("bed_too_small");

    const small = await post(file, A1_MINI, 1, true);
    if (small.body.status !== "ok") throw new Error(`A1 mini failed: ${JSON.stringify(small.raw)}`);
    expect(small.body.moved).toBe(true);
    expect(small.body.timeSeconds).toBeGreaterThan(0);

    const control = await post(file, P1S, 1, true);
    if (control.body.status !== "ok") throw new Error(`P1S failed: ${JSON.stringify(control.raw)}`);
    expect("moved" in control.body).toBe(false);
    expect(small.body.weightGrams).toBeGreaterThan(control.body.weightGrams * 0.75);
    expect(small.body.weightGrams).toBeLessThan(control.body.weightGrams * 1.25);
  });

  test("the 300 mm slab is bed_too_small after one Orca run", async () => {
    const slab = buildSliceable({ plates: 1, filaments: 1, footprint: 300, height: 10 });
    const { body } = await post(slab, P1S, 1, true);
    expect(body.status).toBe("failed");
    if (body.status !== "failed") return;
    expect(body.code).toBe(-50);
    expect(body.reason).toBe("bed_too_small");
    expect(body.detail).toContain(`${TOO_BIG_DETAIL} ${NOT_MOVED.too_wide}`);
    const logs = slicer.logs();
    expect(logs).toContain(`move plate 1 on ${P1S}: not moved (too_wide)`);
    expect(logs).not.toContain(`on ${P1S}: moved by`);
  });

  test("the 20 mm and 200 mm plate is still refused", async () => {
    const partly = buildSliceable({
      plates: 1,
      filaments: 2,
      footprints: [20, 200],
      height: 10,
    });
    const { body } = await post(partly, A1_MINI, 1, true);
    expect(body.status).toBe("failed");
    if (body.status !== "failed") return;
    expect(body.reason).toBe("bed_too_small");
    expect([-50, -52]).toContain(body.code);
  });

  test("plate 2 of a two-plate project slices moved", async () => {
    const file = buildSliceable({ plates: 2, filaments: 2, cubes: TWO_COLOUR_CUBES });
    const { raw, body } = await post(file, A1_MINI, 2, true);
    if (body.status !== "ok") throw new Error(`plate 2 failed: ${JSON.stringify(raw)}`);
    expect(body.moved).toBe(true);
    expect(body.plate).toBe(2);
    const control = await post(file, P1S, 2, true);
    if (control.body.status !== "ok") throw new Error(`P1S failed: ${JSON.stringify(control.raw)}`);
    expect(body.weightGrams).toBeGreaterThan(control.body.weightGrams * 0.75);
    expect(body.weightGrams).toBeLessThan(control.body.weightGrams * 1.25);
  });

  test("a cube partly on the A1 mini's bed slices", async () => {
    const file = buildSliceable({
      plates: 1,
      filaments: 1,
      cubeSize: 20,
      at: { x: 180, y: 90 },
    });
    const { raw, body } = await post(file, A1_MINI, 1, true);
    if (body.status !== "ok") throw new Error(`partly on the bed failed: ${JSON.stringify(raw)}`);
    // Recorded, not asserted: whether Orca takes a cube spanning 170-190 mm on
    // a 180 mm bed as it is decides whether the plate is moved.
    console.log(`partly on the bed: moved = ${"moved" in body ? String(body.moved) : "not set"}`);
  });
});

// The built worker, run as the server runs it but without landrun, in a
// folder of its own under /work.
describe("the built move worker in the image", () => {
  const WORKER = "/opt/platehouse/app/apps/slicer/dist/src/move.js";
  const DIR = "/work/move-worker";
  const A1_MINI_BED = JSON.stringify({
    rect: { minX: 0, minY: 0, maxX: 180, maxY: 180 },
    exclude: null,
  });

  const run = (args: string[]) => slicer.exec(["node", WORKER, ...args]);

  beforeAll(() => {
    const file = buildSliceable({
      plates: 1,
      filaments: 1,
      cubeSize: 20,
      at: { x: 220, y: 220 },
    });
    const r = slicer.exec([
      "sh",
      "-c",
      `mkdir -p ${DIR}/out && echo ${Buffer.from(file).toString("base64")} | base64 -d > ${DIR}/in.3mf`,
    ]);
    if (r.code !== 0) throw new Error(`could not set up the worker's folder: ${r.stderr}`);
  });

  test("a plate of 0 is exit 2 with a usage line", () => {
    const r = run([`${DIR}/in.3mf`, `${DIR}/out`, "0", A1_MINI_BED]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("usage: move.js");
  });

  test("a bed that fails the schema is exit 2 with a usage line", () => {
    const r = run([
      `${DIR}/in.3mf`,
      `${DIR}/out`,
      "1",
      JSON.stringify({ rect: null, exclude: null }),
    ]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("usage: move.js");
  });

  test("good arguments write result.json and moved.3mf", () => {
    const r = run([`${DIR}/in.3mf`, `${DIR}/out`, "1", A1_MINI_BED]);
    expect(r.code, r.stderr).toBe(0);
    const result = slicer.exec(["cat", `${DIR}/out/result.json`]);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ moved: true, dx: -130, dy: -130 });
    expect(slicer.exec(["test", "-f", `${DIR}/out/moved.3mf`]).code).toBe(0);
  });
});
