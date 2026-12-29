// buildSliceable: a generated multi-plate,
// multi-filament Bambu project of simple cubes that OrcaSlicer can slice. It
// is the fixture for the slicer's container tests and the release workflow's smoke slice;
// no designer file is involved. Orca itself is only in the slicer image, so
// these tests check the file's shape against what Orca 2.5.0's 3MF loader
// reads (src/libslic3r/Format/bbs_3mf.cpp at 40ecc66); the container tests
// prove Orca slices it.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { readProject } from "../src/index.js";
import {
  buildSliceable,
  plateOrigin,
  SLICEABLE_PRINTER,
  sliceableEntries,
} from "./support/sliceable.js";

function save(buf: Buffer): string {
  const dir = mkdtempSync(join(tmpdir(), "sliceable-"));
  const file = join(dir, "sliceable.3mf");
  writeFileSync(file, buf);
  return file;
}

describe("buildSliceable", () => {
  test("two plates and two filaments read back as a Bambu project", async () => {
    const project = await readProject(save(buildSliceable({ plates: 2, filaments: 2 })));
    expect(project).not.toBeNull();
    expect(project?.plates.map((p) => p.index)).toEqual([1, 2]);
    expect(project?.plates.map((p) => p.objectCount)).toEqual([2, 2]);
    expect(project?.plates.every((p) => !p.sliced)).toBe(true);
    expect(project?.projectFilaments.map((f) => [f.slot, f.type])).toEqual([
      [1, "PLA"],
      [2, "PLA"],
    ]);
    expect(project?.projectFilaments.map((f) => f.colour)).toEqual(["#FFFFFF", "#1F1F1F"]);
    expect(project?.processName).toBe("0.20mm Standard @BBL X1C");
  });

  test("plate and filament counts follow the options", async () => {
    const project = await readProject(save(buildSliceable({ plates: 3, filaments: 1 })));
    expect(project?.plates.map((p) => p.objectCount)).toEqual([1, 1, 1]);
    expect(project?.projectFilaments).toHaveLength(1);
  });

  test("the project is saved for the P1S 0.4 nozzle, so slicing it there switches nothing", () => {
    const entries = sliceableEntries({ plates: 2, filaments: 2 });
    const settings = JSON.parse(entries.get("Metadata/project_settings.config") ?? "{}");
    expect(SLICEABLE_PRINTER).toBe("Bambu Lab P1S 0.4 nozzle");
    expect(settings.printer_settings_id).toBe(SLICEABLE_PRINTER);
    expect(settings.printer_model).toBe("Bambu Lab P1S");
    expect(settings.filament_settings_id).toHaveLength(2);
    expect(settings.filament_type).toEqual(["PLA", "PLA"]);
    // Orca's 3MF loader marks a file as a Bambu project only from this tag.
    const model = entries.get("3D/3dmodel.model") ?? "";
    expect(model).toMatch(/<metadata name="Application">BambuStudio-[\d.]+<\/metadata>/);
  });

  test("every cube sits inside its own plate's bed, where Orca's plate grid puts it", () => {
    const entries = sliceableEntries({ plates: 3, filaments: 2 });
    const model = entries.get("3D/3dmodel.model") ?? "";
    const settings = entries.get("Metadata/model_settings.config") ?? "";
    const items = [...model.matchAll(/<item objectid="(\d+)" transform="([^"]+)"/g)].map((m) => ({
      id: Number(m[1]),
      x: Number(m[2]?.split(" ")[9]),
      y: Number(m[2]?.split(" ")[10]),
    }));
    expect(items).toHaveLength(6);
    const plates = [...settings.matchAll(/<plate>([\s\S]*?)<\/plate>/g)].map((m) => m[1] ?? "");
    expect(plates).toHaveLength(3);
    plates.forEach((block, i) => {
      const origin = plateOrigin(i, 3);
      const ids = [...block.matchAll(/key="object_id" value="(\d+)"/g)].map((m) => Number(m[1]));
      expect(ids).toHaveLength(2);
      for (const id of ids) {
        const item = items.find((it) => it.id === id);
        expect(item, `object ${id}`).toBeDefined();
        expect(item?.x).toBeGreaterThanOrEqual(origin.x + 20);
        expect(item?.x).toBeLessThanOrEqual(origin.x + 256 - 40);
        expect(item?.y).toBeGreaterThanOrEqual(origin.y + 20);
        expect(item?.y).toBeLessThanOrEqual(origin.y + 256 - 40);
      }
    });
  });

  test("Orca's plate grid: columns are the rounded-up square root, stride is 1.2 beds", () => {
    // PartPlate.hpp compute_colum_count: cols = round(sqrt(n)), plus one when
    // sqrt(n) is above its rounding. PartPlate.cpp compute_shape_position:
    // x = col * 1.2 * bed, y = -row * 1.2 * bed.
    const stride = 256 * 1.2;
    const cases: Array<[number, number, number, number]> = [
      [0, 1, 0, 0], // 1 plate: 1 column
      [1, 2, 1, 0], // 2 plates: sqrt 1.41 rounds to 1, so 2 columns
      [2, 3, 0, 1], // 3 plates: 2 columns, the third starts row 1
      [3, 4, 1, 1], // 4 plates: sqrt is exactly 2, so 2 columns
      [2, 5, 2, 0], // 5 plates: sqrt 2.24 rounds to 2, so 3 columns
      [4, 5, 1, 1],
      [5, 7, 2, 1], // 7 plates: sqrt 2.65 rounds to 3, so 3 columns
    ];
    for (const [index, count, col, row] of cases) {
      const o = plateOrigin(index, count);
      expect(o.x, `plate ${index} of ${count}`).toBeCloseTo(col * stride, 6);
      expect(o.y, `plate ${index} of ${count}`).toBeCloseTo(-row * stride, 6);
    }
  });

  test("each cube uses the filament it is assigned, one per filament on every plate", () => {
    const entries = sliceableEntries({ plates: 2, filaments: 2 });
    const settings = entries.get("Metadata/model_settings.config") ?? "";
    const extruders = [...settings.matchAll(/key="extruder" value="(\d+)"/g)].map((m) => m[1]);
    expect(extruders).toEqual(["1", "2", "1", "2"]);
  });

  test("footprint and height size each object, and the default stays a 20 mm cube", () => {
    const extent = (model: string, axis: "x" | "z") => {
      const re = new RegExp(`<vertex[^>]* ${axis}="([\\d.]+)"`, "g");
      return Math.max(...[...model.matchAll(re)].map((m) => Number(m[1])));
    };
    const entry = (o: object) =>
      sliceableEntries({ plates: 1, filaments: 1, ...o }).get("3D/3dmodel.model") ?? "";
    const small = entry({});
    expect([extent(small, "x"), extent(small, "z")]).toEqual([20, 20]);
    const slab = entry({ footprint: 300, height: 10 });
    expect([extent(slab, "x"), extent(slab, "z")]).toEqual([300, 10]);
    const bigger = entry({ cubeSize: 30 });
    expect([extent(bigger, "x"), extent(bigger, "z")]).toEqual([30, 30]);
  });

  test("at puts the first object's centre at that bed position, and the default layout is unchanged", () => {
    const corner = (o: object) => {
      const model =
        sliceableEntries({ plates: 1, filaments: 2, ...o }).get("3D/3dmodel.model") ?? "";
      return [...model.matchAll(/<item objectid="\d+" transform="([^"]+)"/g)].map((m) => ({
        x: Number(m[1]?.split(" ")[9]),
        y: Number(m[1]?.split(" ")[10]),
      }));
    };
    // The mesh spans 0..size from the item's origin, so the centre is half a size in.
    const placed = corner({ cubeSize: 20, at: { x: 220, y: 200 } });
    expect(placed[0]).toEqual({ x: 210, y: 190 });
    expect(placed[1]).toEqual({ x: 85, y: 40 });
    expect(corner({})).toEqual([
      { x: 40, y: 40 },
      { x: 85, y: 40 },
    ]);
  });

  test("cubes places every object by hand, several to a filament, on every plate", () => {
    const entries = sliceableEntries({
      plates: 2,
      filaments: 1,
      cubeSize: 20,
      cubes: [
        { x: 200, y: 128, filament: 1 },
        { x: 60, y: 128, filament: 1 },
      ],
    });
    const model = entries.get("3D/3dmodel.model") ?? "";
    const items = [
      ...model.matchAll(/<item objectid="(\d+)" transform="1 0 0 0 1 0 0 0 1 (\S+) (\S+) 0"/g),
    ];
    // Two plates of two cubes. A plate's origin is its own corner, plate 2's x being 1.2 beds along.
    expect(items.map((m) => [Number(m[1]), Number(m[2]), Number(m[3])])).toEqual([
      [1, 190, 118],
      [2, 50, 118],
      [3, 307.2 + 190, 118],
      [4, 307.2 + 50, 118],
    ]);
    const settings = entries.get("Metadata/model_settings.config") ?? "";
    expect([...settings.matchAll(/key="extruder" value="(\d+)"/g)].map((m) => m[1])).toEqual([
      "1",
      "1",
      "1",
      "1",
    ]);
    expect(JSON.parse(entries.get("Metadata/project_settings.config") ?? "").filament_type).toEqual(
      ["PLA"],
    );
  });

  test("a cube's filament defaults to its own position, and may be set", () => {
    const extruders = (cubes: { x: number; y: number; filament?: number }[]) => {
      const settings =
        sliceableEntries({ plates: 1, filaments: 2, cubes }).get(
          "Metadata/model_settings.config",
        ) ?? "";
      return [...settings.matchAll(/key="extruder" value="(\d+)"/g)].map((m) => m[1]);
    };
    expect(
      extruders([
        { x: 60, y: 60 },
        { x: 120, y: 60 },
      ]),
    ).toEqual(["1", "2"]);
    expect(
      extruders([
        { x: 60, y: 60, filament: 2 },
        { x: 120, y: 60, filament: 2 },
      ]),
    ).toEqual(["2", "2"]);
  });

  test("cubes that name a filament the project does not have, or no cube, are refused", () => {
    expect(() =>
      buildSliceable({ plates: 1, filaments: 1, cubes: [{ x: 60, y: 60, filament: 2 }] }),
    ).toThrow(/filament/);
    expect(() => buildSliceable({ plates: 1, filaments: 1, cubes: [] })).toThrow(/cubes/);
  });

  test("footprints sizes each filament's object on its own, and the default is unchanged", () => {
    const sizes = (o: object) => {
      const model =
        sliceableEntries({ plates: 1, filaments: 2, ...o }).get("3D/3dmodel.model") ?? "";
      return [...model.matchAll(/<object id="\d+"[^>]*>([\s\S]*?)<\/object>/g)].map((m) =>
        Math.max(
          ...[...(m[1] ?? "").matchAll(/<vertex[^>]* x="([\d.]+)"/g)].map((v) => Number(v[1])),
        ),
      );
    };
    expect(sizes({})).toEqual([20, 20]);
    expect(sizes({ footprints: [20, 200], height: 10 })).toEqual([20, 200]);
    expect(sizes({ footprints: [30], footprint: 50 })).toEqual([30, 50]);
  });

  test("a size that is not a positive number is refused", () => {
    expect(() => buildSliceable({ plates: 1, filaments: 1, cubeSize: 0 })).toThrow(/cubeSize/);
    expect(() => buildSliceable({ plates: 1, filaments: 1, footprint: Number.NaN })).toThrow(
      /footprint/,
    );
    expect(() => buildSliceable({ plates: 1, filaments: 1, height: -1 })).toThrow(/height/);
    expect(() => buildSliceable({ plates: 1, filaments: 2, footprints: [20, 0] })).toThrow(
      /footprints/,
    );
  });

  test("options outside 1 to 128 plates or 1 to 16 filaments are refused", () => {
    expect(() => buildSliceable({ plates: 0, filaments: 1 })).toThrow(/plates/);
    expect(() => buildSliceable({ plates: 129, filaments: 1 })).toThrow(/plates/);
    expect(() => buildSliceable({ plates: 1, filaments: 0 })).toThrow(/filaments/);
    expect(() => buildSliceable({ plates: 1, filaments: 17 })).toThrow(/filaments/);
  });
});
