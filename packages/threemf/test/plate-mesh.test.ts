// Issue #358: the 3D view of one .3mf plate. readPlateMesh reads only the
// objects on that plate out of the file, with their placement and the
// colour of the filament each prints with, so the server can turn them into
// the mesh the model page shows. Both layouts Bambu Studio writes are read:
// every mesh in 3D/3dmodel.model (buildSliceable), and meshes in parts of
// their own under 3D/Objects/ that components point at. Every fixture is
// built here; no designer file is used.
import { describe, expect, it } from "vitest";
import {
  BLOCK_BYTES,
  PLATE_MESH_LIMITS,
  type PlateMesh,
  type PlateMeshBudgetReport,
  PlateMeshError,
  type PlateMeshProblem,
  ReadUnavailable,
  readPlateFootprint,
  readPlateMesh,
} from "../src/index.js";
import { transformOf } from "../src/plate-mesh.js";
import { buildZip, writeTmp, type ZipEntry } from "./support/fixture-builder.js";
import {
  boxMesh,
  buildItem,
  componentObject,
  IDENTITY,
  meshObject,
  meshXml,
  modelXml,
  moved,
  projectJson,
  type SettingsObject,
  type SettingsPart,
  type SettingsPlate,
  settingsXml,
} from "./support/plate-models.js";
import { buildSliceable, plateOrigin } from "./support/sliceable.js";

const ROOT = "3D/3dmodel.model";
const SETTINGS = "Metadata/model_settings.config";
const PROJECT = "Metadata/project_settings.config";

const file = (entries: ZipEntry[]): string => writeTmp(buildZip(entries));

interface Placed {
  colour: string | null;
  vertices: number;
  triangles: number;
  /** The instance's whole transform, 12 numbers, rounded to 1e-6. */
  transform: number[];
}

/** Each instance on the plate, in a stable order, with its piece's sizes and colour. */
function placed(mesh: PlateMesh): Placed[] {
  return mesh.instances
    .map((inst) => {
      const piece = mesh.pieces[inst.piece];
      if (piece === undefined) throw new Error(`instance names piece ${inst.piece}`);
      return {
        colour: piece.colour,
        vertices: piece.positions.length / 3,
        triangles: piece.indices.length / 3,
        transform: inst.transform.map((n) => Math.round(n * 1e6) / 1e6),
      };
    })
    .sort((a, b) => {
      for (let i = 9; i < 12; i++) {
        const d = (a.transform[i] ?? 0) - (b.transform[i] ?? 0);
        if (d !== 0) return d;
      }
      return String(a.colour).localeCompare(String(b.colour));
    });
}

async function problemOf(path: string, plate: number): Promise<PlateMeshProblem> {
  try {
    await readPlateMesh(path, plate);
  } catch (err) {
    if (err instanceof PlateMeshError) return err.problem;
    throw err;
  }
  throw new Error("expected a PlateMeshError, got a mesh");
}

/** A split project: the root's component objects, the parts' meshes, settings and colours. */
function split(opts: {
  root: string[];
  build: string[];
  parts: Record<string, string>;
  objects: SettingsObject[];
  plates: SettingsPlate[];
  colours?: string[] | null;
}): string {
  const entries: ZipEntry[] = [
    { name: ROOT, data: modelXml(opts.root, opts.build) },
    { name: SETTINGS, data: settingsXml(opts.objects, opts.plates) },
  ];
  for (const [name, data] of Object.entries(opts.parts)) entries.push({ name, data });
  if (opts.colours !== null) {
    entries.push({ name: PROJECT, data: projectJson(opts.colours ?? ["#C12E1F", "#2850E0"]) });
  }
  return file(entries);
}

describe("readPlateMesh on a multi-plate file with every mesh in 3D/3dmodel.model", () => {
  const path = writeTmp(buildSliceable({ plates: 3, filaments: 2 }));

  it("reads only the objects on the plate asked for, placed where they sit", async () => {
    const mesh = await readPlateMesh(path, 2);
    expect(mesh.plate).toBe(2);
    const origin = plateOrigin(1, 3);
    expect(placed(mesh)).toEqual([
      {
        colour: "#FFFFFF",
        vertices: 8,
        triangles: 12,
        transform: [1, 0, 0, 0, 1, 0, 0, 0, 1, origin.x + 40, origin.y + 40, 0],
      },
      {
        colour: "#1F1F1F",
        vertices: 8,
        triangles: 12,
        transform: [1, 0, 0, 0, 1, 0, 0, 0, 1, origin.x + 85, origin.y + 40, 0],
      },
    ]);
    expect(mesh.triangles).toBe(24);
  });

  it("gives each plate its own objects", async () => {
    for (const plate of [1, 2, 3]) {
      const origin = plateOrigin(plate - 1, 3);
      const xs = placed(await readPlateMesh(path, plate)).map((p) => p.transform[9]);
      expect(xs).toEqual([origin.x + 40, origin.x + 85]);
    }
  });

  it("keeps the mesh in the object's own coordinates, so the transform places it", async () => {
    const mesh = await readPlateMesh(path, 1);
    const piece = mesh.pieces[0];
    expect(piece).toBeDefined();
    const xs = [];
    for (let i = 0; i < (piece?.positions.length ?? 0); i += 3) xs.push(piece?.positions[i]);
    expect(Math.min(...(xs as number[]))).toBe(0);
    expect(Math.max(...(xs as number[]))).toBe(20);
  });

  it("is not a plate the file lists", async () => {
    expect(await problemOf(path, 4)).toBe("no_plate");
  });
});

describe("readPlateMesh on a file whose settings list no plates", () => {
  const withPictures = (pictures: string[]): string =>
    file([
      { name: ROOT, data: modelXml([meshObject(1, boxMesh(10))], [buildItem(1)]) },
      { name: SETTINGS, data: settingsXml([{ id: 1 }], []) },
      ...pictures.map((name) => ({ name, data: "png" })),
    ]);

  it("shows every build item for plate 1 when at most one plate picture is there", async () => {
    for (const pictures of [[], ["Metadata/plate_1.png"]]) {
      const mesh = await readPlateMesh(withPictures(pictures), 1);
      expect(mesh.instances).toHaveLength(1);
    }
  });

  it("is not a plate the file lists, for any plate, when the pictures name several", async () => {
    const path = withPictures(["Metadata/plate_1.png", "Metadata/plate_2.png"]);
    expect(await problemOf(path, 1)).toBe("no_plate");
    expect(await problemOf(path, 2)).toBe("no_plate");
  });
});

describe("readPlateMesh on a split file (meshes in 3D/Objects/*.model)", () => {
  const OBJ1 = "/3D/Objects/object_1.model";
  const OBJ2 = "/3D/Objects/object_2.model";
  const twoParts = modelXml(
    [meshObject(1, boxMesh(10)), meshObject(2, boxMesh(4)), meshObject(3, boxMesh(30))],
    null,
  );
  const path = split({
    root: [
      // A two-part object with a modifier (part 3) that is never printed.
      componentObject(10, [
        { objectId: 1, path: OBJ1, transform: IDENTITY },
        { objectId: 2, path: OBJ1, transform: moved(3, 3, 10) },
        { objectId: 3, path: OBJ1, transform: IDENTITY },
      ]),
      componentObject(20, [{ objectId: 1, path: OBJ2, transform: moved(5, 0, 0) }]),
    ],
    build: [
      buildItem(10, moved(100, 50, 0)),
      buildItem(10, moved(140, 50, 0)),
      // Turned a quarter about z, then moved: the component's own move turns with it.
      buildItem(20, "0 1 0 -1 0 0 0 0 1 400 0 0"),
    ],
    parts: {
      "3D/Objects/object_1.model": twoParts,
      "3D/Objects/object_2.model": modelXml([meshObject(1, boxMesh(8))], null),
    },
    objects: [
      {
        id: 10,
        extruder: 1,
        parts: [{ id: 1 }, { id: 2, extruder: 2 }, { id: 3, subtype: "modifier_part" }],
      },
      { id: 20, extruder: 2 },
    ],
    plates: [
      {
        index: 1,
        instances: [
          [10, 0],
          [10, 1],
        ],
      },
      { index: 2, instances: [[20, 0]] },
    ],
  });

  it("follows each component into its part and places it by the component's and the item's transforms", async () => {
    const mesh = await readPlateMesh(path, 1);
    expect(placed(mesh)).toEqual([
      {
        colour: "#C12E1F",
        vertices: 8,
        triangles: 12,
        transform: [1, 0, 0, 0, 1, 0, 0, 0, 1, 100, 50, 0],
      },
      {
        colour: "#2850E0",
        vertices: 8,
        triangles: 12,
        transform: [1, 0, 0, 0, 1, 0, 0, 0, 1, 103, 53, 10],
      },
      {
        colour: "#C12E1F",
        vertices: 8,
        triangles: 12,
        transform: [1, 0, 0, 0, 1, 0, 0, 0, 1, 140, 50, 0],
      },
      {
        colour: "#2850E0",
        vertices: 8,
        triangles: 12,
        transform: [1, 0, 0, 0, 1, 0, 0, 0, 1, 143, 53, 10],
      },
    ]);
  });

  it("shares one piece between the instances of an object", async () => {
    const mesh = await readPlateMesh(path, 1);
    expect(mesh.instances).toHaveLength(4);
    expect(mesh.pieces).toHaveLength(2);
    expect(mesh.triangles).toBe(48);
  });

  it("leaves out a modifier, which is never printed", async () => {
    const mesh = await readPlateMesh(path, 1);
    // The 30 mm modifier box would be the only piece reaching x = 30.
    for (const piece of mesh.pieces) {
      expect(Math.max(...piece.positions)).toBeLessThanOrEqual(10);
    }
  });

  it("applies the component's transform before the item's", async () => {
    const mesh = await readPlateMesh(path, 2);
    expect(placed(mesh)).toEqual([
      {
        colour: "#2850E0",
        vertices: 8,
        triangles: 12,
        transform: [0, 1, 0, -1, 0, 0, 0, 0, 1, 400, 5, 0],
      },
    ]);
  });

  it("does not read the parts of objects on other plates", async () => {
    const broken = split({
      root: [
        componentObject(10, [{ objectId: 1, path: OBJ1 }]),
        componentObject(20, [{ objectId: 1, path: OBJ2 }]),
      ],
      build: [buildItem(10), buildItem(20, moved(300, 0))],
      parts: {
        "3D/Objects/object_1.model": modelXml([meshObject(1, boxMesh(10))], null),
        "3D/Objects/object_2.model": '<model><resources><object id="1"><mesh><vertices><vertex',
      },
      objects: [{ id: 10 }, { id: 20 }],
      plates: [
        { index: 1, instances: [[10, 0]] },
        { index: 2, instances: [[20, 0]] },
      ],
    });
    expect(placed(await readPlateMesh(broken, 1))).toHaveLength(1);
  });

  it("takes the first build item of an object when the plate gives no instance id", async () => {
    const one = split({
      root: [componentObject(10, [{ objectId: 1, path: OBJ1 }])],
      build: [buildItem(10, moved(7, 8, 0)), buildItem(10, moved(70, 80, 0))],
      parts: { "3D/Objects/object_1.model": modelXml([meshObject(1, boxMesh(10))], null) },
      objects: [{ id: 10 }],
      plates: [{ index: 1, instances: [[10, undefined]] }],
    });
    expect(placed(await readPlateMesh(one, 1)).map((p) => p.transform.slice(9))).toEqual([
      [7, 8, 0],
    ]);
  });
});

describe("part names", () => {
  /** A part whose object 1 is a box of `size` mm. */
  const boxPart = (name: string, size: number): ZipEntry => ({
    name,
    data: modelXml([meshObject(1, boxMesh(size))], null),
  });
  /**
   * A p:path can be on a component or on the build item itself, and a build
   * item is found for the plate either as every item (settings with no plate
   * blocks) or by a plate block's model instance.
   */
  const VIAS = ["component", "item", "plate item"] as const;

  /**
   * A file whose build item names object 1 of the part at `path`, through a
   * component of root object 10 or through the item itself, which with
   * "plate item" a plate block places. With `plain`, a 5 mm box in the root
   * is placed too.
   */
  function naming(
    path: string,
    parts: ZipEntry[],
    via: (typeof VIAS)[number],
    plain = false,
  ): string {
    const resources: string[] = [];
    const build: string[] = [];
    if (via === "component") {
      resources.push(componentObject(10, [{ objectId: 1, path }]));
      build.push(buildItem(10));
    } else {
      build.push(`<item objectid="1" p:path="${path}" printable="1"/>`);
    }
    if (plain) {
      resources.push(meshObject(20, boxMesh(5)));
      build.push(buildItem(20, moved(200, 0)));
    }
    const instances: Array<[number, number]> = plain
      ? [
          [1, 0],
          [20, 0],
        ]
      : [[1, 0]];
    const plates = via === "plate item" ? [{ index: 1, instances }] : [];
    return file([
      { name: ROOT, data: modelXml(resources, build) },
      { name: SETTINGS, data: settingsXml([], plates) },
      { name: PROJECT, data: projectJson(["#C12E1F"]) },
      ...parts,
    ]);
  }

  /** The size of each piece shown: the largest coordinate of its box. */
  const sizesOf = async (path: string): Promise<number[]> =>
    (await readPlateMesh(path, 1)).pieces.map((p) => Math.max(...p.positions));

  it("a raw UTF-8 path finds a raw UTF-8 entry", async () => {
    for (const via of VIAS) {
      const path = naming("/3D/Objects/été.model", [boxPart("3D/Objects/été.model", 10)], via);
      expect(await sizesOf(path), via).toEqual([10]);
    }
  });

  it("a percent-encoded path finds a raw UTF-8 entry", async () => {
    for (const via of VIAS) {
      const path = naming(
        "/3D/Objects/%C3%A9t%C3%A9.model",
        [boxPart("3D/Objects/été.model", 10)],
        via,
      );
      expect(await sizesOf(path), via).toEqual([10]);
    }
  });

  it("lowercase hex works the same", async () => {
    for (const via of VIAS) {
      const path = naming(
        "/3D/Objects/%c3%a9t%c3%a9.model",
        [boxPart("3D/Objects/été.model", 10)],
        via,
      );
      expect(await sizesOf(path), via).toEqual([10]);
    }
  });

  it("a raw path finds a percent-encoded entry", async () => {
    for (const via of VIAS) {
      const path = naming(
        "/3D/Objects/été.model",
        [boxPart("3D/Objects/%C3%A9t%C3%A9.model", 10)],
        via,
      );
      expect(await sizesOf(path), via).toEqual([10]);
    }
  });

  it("a path differing only in ASCII case finds its entry", async () => {
    for (const via of VIAS) {
      const path = naming("/3D/objects/Part.model", [boxPart("3D/Objects/part.model", 10)], via);
      expect(await sizesOf(path), via).toEqual([10]);
    }
  });

  it.each([
    ["an escaped slash inside a segment", "/3D/Objects%2Fpart.model", "3D/Objects/part.model"],
    ["an escaped byte that is not UTF-8", "/3D/Objects/part%FF.model", "3D/Objects/partÿ.model"],
    ["a lone percent sign", "/3D/Objects/Part%.model", "3D/Objects/part%.model"],
  ])("a path with %s is a missing part, never a throw", async (_label, path, entry) => {
    for (const via of VIAS) {
      const file = naming(path, [boxPart(entry, 10)], via, true);
      expect(await sizesOf(file), via).toEqual([5]);
    }
  });

  it("of two equivalent entries, the first in the directory is read", async () => {
    for (const via of VIAS) {
      const path = naming(
        "/3D/Objects/part.model",
        [boxPart("3D/Objects/Part.model", 10), boxPart("3D/Objects/PART.model", 40)],
        via,
      );
      expect(await sizesOf(path), via).toEqual([10]);
    }
  });

  it("an entry name that is not UTF-8 neither throws nor matches", async () => {
    // 0x82 is é in the old DOS code page, and never a whole character in UTF-8.
    const ascii = (text: string): number[] => [...Buffer.from(text, "latin1")];
    const rawName = Buffer.from([...ascii("3D/Objects/"), 0x82, ...ascii(".model")]);
    for (const via of VIAS) {
      const path = naming(
        "/3D/Objects/é.model",
        [{ ...boxPart("not used", 10), rawName }],
        via,
        true,
      );
      expect(await sizesOf(path), via).toEqual([5]);
    }
  });

  it("a path holding a lone surrogate does not match the replacement character", async () => {
    // &#xD800; decodes to half a surrogate pair, which has no UTF-8 form;
    // encoding it would give U+FFFD and find this entry.
    for (const via of VIAS) {
      const path = naming(
        "/3D/Objects/&#xD800;.model",
        [boxPart("3D/Objects/�.model", 10)],
        via,
        true,
      );
      expect(await sizesOf(path), via).toEqual([5]);
    }
  });

  it("the root and the config entries are found in another letter case", async () => {
    const root = modelXml(
      [meshObject(1, boxMesh(10)), meshObject(2, boxMesh(20))],
      [buildItem(1), buildItem(2, moved(100, 0))],
    );
    const settings = settingsXml(
      [
        { id: 1, extruder: 1 },
        { id: 2, extruder: 2 },
      ],
      [
        { index: 1, instances: [[1, 0]] },
        { index: 2, instances: [[2, 0]] },
      ],
    );
    const project = projectJson(["#C12E1F", "#2850E0"]);
    const path = file([
      { name: "3D/3DModel.MODEL", data: root },
      { name: "metadata/Model_Settings.config", data: settings },
      { name: "METADATA/project_settings.CONFIG", data: project },
    ]);
    let report: PlateMeshBudgetReport | undefined;
    const mesh = await readPlateMesh(path, 2, { onBudget: (r) => (report = r) });
    // Plate 2's object only, in filament 2's colour.
    expect(mesh.pieces.map((p) => [Math.max(...p.positions), p.colour])).toEqual([[20, "#2850E0"]]);
    // Each entry inflated once: the root found under its other spelling is
    // the part the walk takes, not read again.
    expect(report?.inflatedBytes).toBe(root.length + settings.length + project.length);
  });

  it("a Bambu-layout file costs what it did", async () => {
    // The split layout with every entry the reader looks for under its exact
    // name: the raw lookups find them all, so no index of the names is built.
    const OBJ1 = "/3D/Objects/object_1.model";
    const OBJ2 = "/3D/Objects/object_2.model";
    const path = split({
      root: [
        componentObject(10, [
          { objectId: 1, path: OBJ1, transform: IDENTITY },
          { objectId: 2, path: OBJ1, transform: moved(3, 3, 10) },
          { objectId: 3, path: OBJ1, transform: IDENTITY },
        ]),
        componentObject(20, [{ objectId: 1, path: OBJ2, transform: moved(5, 0, 0) }]),
      ],
      build: [
        buildItem(10, moved(100, 50, 0)),
        buildItem(10, moved(140, 50, 0)),
        buildItem(20, "0 1 0 -1 0 0 0 0 1 400 0 0"),
      ],
      parts: {
        "3D/Objects/object_1.model": modelXml(
          [meshObject(1, boxMesh(10)), meshObject(2, boxMesh(4)), meshObject(3, boxMesh(30))],
          null,
        ),
        "3D/Objects/object_2.model": modelXml([meshObject(1, boxMesh(8))], null),
      },
      objects: [
        {
          id: 10,
          extruder: 1,
          parts: [{ id: 1 }, { id: 2, extruder: 2 }, { id: 3, subtype: "modifier_part" }],
        },
        { id: 20, extruder: 2 },
      ],
      plates: [
        {
          index: 1,
          instances: [
            [10, 0],
            [10, 1],
          ],
        },
        { index: 2, instances: [[20, 0]] },
      ],
    });
    let report: PlateMeshBudgetReport | undefined;
    await readPlateMesh(path, 1, { onBudget: (r) => (report = r) });
    // Recorded before part names were compared the OPC way.
    expect({ work: report?.work, walkSteps: report?.walkSteps }).toEqual({
      work: 5503,
      walkSteps: 22,
    });
  });
});

describe("readPlateMesh colours each object by its filament", () => {
  function oneBox(objects: SettingsObject[], colours: string[] | null): string {
    return file([
      {
        name: ROOT,
        data: modelXml([meshObject(1, boxMesh(10))], [buildItem(1)]),
      },
      { name: SETTINGS, data: settingsXml(objects, [{ index: 1, instances: [[1, 0]] }]) },
      ...(colours === null ? [] : [{ name: PROJECT, data: projectJson(colours) }]),
    ]);
  }

  const colourOf = async (path: string) => (await readPlateMesh(path, 1)).pieces[0]?.colour;

  it("uses the colour of the object's filament", async () => {
    expect(await colourOf(oneBox([{ id: 1, extruder: 2 }], ["#111111", "#22aa33"]))).toBe(
      "#22aa33",
    );
  });

  it("uses filament 1 for an object that names none", async () => {
    expect(await colourOf(oneBox([{ id: 1 }], ["#111111", "#22aa33"]))).toBe("#111111");
  });

  it("drops a colour's alpha, since the view draws every object solid", async () => {
    expect(await colourOf(oneBox([{ id: 1 }], ["#FFFFFF80"]))).toBe("#FFFFFF");
  });

  it.each([
    ["the file names no colours", 1, null],
    ["the filament is past the colour list", 2, ["#111111"]],
    ["the colour is not #RRGGBB", 1, ["red"]],
  ])("has no colour when %s", async (_why, extruder, colours) => {
    const objects = [{ id: 1, extruder }];
    expect(await colourOf(oneBox(objects, colours as string[] | null))).toBeNull();
  });
});

describe("readPlateMesh on a file with no readable mesh", () => {
  function onePlate(root: string, extra: ZipEntry[] = []): string {
    return file([
      { name: ROOT, data: root },
      { name: SETTINGS, data: settingsXml([{ id: 1 }], [{ index: 1, instances: [[1, 0]] }]) },
      ...extra,
    ]);
  }

  it.each([
    ["the object has no mesh", modelXml(['<object id="1" type="model"/>'], [buildItem(1)])],
    [
      "the mesh has no triangles",
      modelXml([meshObject(1, meshXml([[0, 0, 0]], []))], [buildItem(1)]),
    ],
    [
      "a triangle names a vertex the mesh does not have",
      modelXml(
        [
          meshObject(
            1,
            meshXml(
              [
                [0, 0, 0],
                [1, 0, 0],
                [0, 1, 0],
              ],
              [[0, 1, 3]],
            ),
          ),
        ],
        [buildItem(1)],
      ),
    ],
    [
      // Each triangle uses at most three vertices, so the rest are only
      // bytes for the GLB and the browser to carry (review of PR #368).
      "the mesh has more vertices than its triangles could use",
      modelXml(
        [
          meshObject(
            1,
            meshXml(
              [
                [0, 0, 0],
                [1, 0, 0],
                [0, 1, 0],
                [0, 0, 1],
              ],
              [[0, 1, 2]],
            ),
          ),
        ],
        [buildItem(1)],
      ),
    ],
    [
      "a vertex is not a number",
      modelXml(
        [
          meshObject(
            1,
            meshXml(
              [
                [0, 0, 0],
                [1, 0, 0],
                [Number.NaN, 1, 0],
              ],
              [[0, 1, 2]],
            ),
          ),
        ],
        [buildItem(1)],
      ),
    ],
    [
      // Finite as a double but Infinity once stored as a 32-bit float, which
      // would put infinite positions and null bounds in the GLB (review of
      // PR #368).
      "a vertex is too big for a 32-bit float",
      modelXml(
        [
          meshObject(
            1,
            meshXml(
              [
                [0, 0, 0],
                [1, 0, 0],
                [1e39, 1, 0],
              ],
              [[0, 1, 2]],
            ),
          ),
        ],
        [buildItem(1)],
      ),
    ],
    [
      "the component's part is missing",
      modelXml(
        [componentObject(1, [{ objectId: 1, path: "/3D/Objects/missing.model" }])],
        [buildItem(1)],
      ),
    ],
    ["the plate's object has no build item", modelXml([meshObject(1, boxMesh(10))], [])],
  ])("says no_mesh when %s", async (_why, root) => {
    expect(await problemOf(onePlate(root), 1)).toBe("no_mesh");
  });

  it("says no_mesh when the file has no 3D/3dmodel.model", async () => {
    const path = file([
      { name: SETTINGS, data: settingsXml([{ id: 1 }], [{ index: 1, instances: [[1, 0]] }]) },
    ]);
    expect(await problemOf(path, 1)).toBe("no_mesh");
  });

  it("shows the objects it can read when another on the plate has no mesh", async () => {
    const path = file([
      {
        name: ROOT,
        data: modelXml(
          [meshObject(1, boxMesh(10)), '<object id="2" type="model"/>'],
          [buildItem(1), buildItem(2, moved(50, 0))],
        ),
      },
      {
        name: SETTINGS,
        data: settingsXml(
          [{ id: 1 }, { id: 2 }],
          [
            {
              index: 1,
              instances: [
                [1, 0],
                [2, 0],
              ],
            },
          ],
        ),
      },
    ]);
    expect(placed(await readPlateMesh(path, 1))).toHaveLength(1);
  });

  it("says no_objects for a plate with nothing on it", async () => {
    const path = file([
      { name: ROOT, data: modelXml([meshObject(1, boxMesh(10))], [buildItem(1)]) },
      {
        name: SETTINGS,
        data: settingsXml(
          [{ id: 1 }],
          [
            { index: 1, instances: [[1, 0]] },
            { index: 2, instances: [] },
          ],
        ),
      },
    ]);
    expect(await problemOf(path, 2)).toBe("no_objects");
  });

  it("says damaged for bytes that are not a zip", async () => {
    expect(await problemOf(writeTmp(Buffer.from("not a zip at all")), 1)).toBe("damaged");
  });

  it("says damaged for a model part with a DTD", async () => {
    const root = `<?xml version="1.0"?><!DOCTYPE model [<!ENTITY x "y">]>${modelXml(
      [meshObject(1, boxMesh(10))],
      [buildItem(1)],
    ).replace(/^<\?xml[^>]*>/, "")}`;
    expect(await problemOf(onePlate(root), 1)).toBe("damaged");
  });

  it("throws ReadUnavailable, never a problem, when the file cannot be opened", async () => {
    await expect(readPlateMesh("/nonexistent/platehouse/plate.3mf", 1)).rejects.toBeInstanceOf(
      ReadUnavailable,
    );
  });
});

describe("readPlateMesh limits", () => {
  const path = writeTmp(buildSliceable({ plates: 1, filaments: 3 }));

  it("says too_large when the plate has more triangles than the limit", async () => {
    expect(PLATE_MESH_LIMITS.triangles).toBeGreaterThanOrEqual(1_000_000);
    await expect(readPlateMesh(path, 1, { maxTriangles: 36 })).resolves.toBeDefined();
    try {
      await readPlateMesh(path, 1, { maxTriangles: 35 });
      throw new Error("expected too_large");
    } catch (err) {
      expect(err).toBeInstanceOf(PlateMeshError);
      expect((err as PlateMeshError).problem).toBe("too_large");
    }
  });

  it("a big real-shaped project reads with room to spare", async () => {
    // One part holds five boxes and an assembly of them; the root has 2,000
    // build items placing the assembly, so 10,000 meshes are placed, at the
    // instances limit. The walk's budget is 20,000,000 steps and this takes
    // under 1% of it.
    const OBJ = "/3D/Objects/object_1.model";
    const boxes = [1, 2, 3, 4, 5].map((id) => meshObject(id, boxMesh(id + 4)));
    const assembly = componentObject(
      6,
      [1, 2, 3, 4, 5].map((objectId) => ({ objectId, transform: moved(objectId * 10, 0) })),
    );
    const items = Array.from({ length: 2_000 }, (_, i) => buildItem(7, moved(i * 100, 0)));
    const path = split({
      root: [componentObject(7, [{ objectId: 6, path: OBJ }])],
      build: items,
      parts: { "3D/Objects/object_1.model": modelXml([...boxes, assembly], null) },
      objects: [{ id: 7, extruder: 1 }],
      plates: [{ index: 1, instances: items.map((_, i): [number, number] => [7, i]) }],
    });
    expect(PLATE_MESH_LIMITS.instances).toBe(10_000);
    let report: PlateMeshBudgetReport | undefined;
    const mesh = await readPlateMesh(path, 1, { onBudget: (r) => (report = r) });
    expect(mesh.instances).toHaveLength(10_000);
    expect(report?.walkSteps).toBeLessThan(200_000);
  });

  it("the largest mesh the triangle limit accepts fits the character budget, read twice", async () => {
    // Character work and component-walk steps are budgeted apart, so an
    // ordinary large mesh is never refused for the characters it takes.
    expect(PLATE_MESH_LIMITS.work).toBe(2_000_000_000);
    expect(PLATE_MESH_LIMITS.walkSteps).toBe(20_000_000);
    // A grid of about 200,000 triangles with decimal coordinates, as a
    // slicer writes them; its work per triangle, scaled to the largest
    // mesh and doubled (a part may be read twice), must fit.
    const side = 317;
    const vertices: number[][] = [];
    for (let y = 0; y < side; y++) {
      for (let x = 0; x < side; x++) {
        vertices.push([+(x * 0.613577).toFixed(6), +(y * 0.613577).toFixed(6), 12.345678]);
      }
    }
    const triangles: number[][] = [];
    for (let y = 0; y < side - 1; y++) {
      for (let x = 0; x < side - 1; x++) {
        const v = y * side + x;
        triangles.push([v, v + 1, v + side + 1], [v, v + side + 1, v + side]);
      }
    }
    const big = file([
      { name: ROOT, data: modelXml([meshObject(1, meshXml(vertices, triangles))], [buildItem(1)]) },
      { name: SETTINGS, data: settingsXml([{ id: 1 }], [{ index: 1, instances: [[1, 0]] }]) },
    ]);
    let report: PlateMeshBudgetReport | undefined;
    const mesh = await readPlateMesh(big, 1, { onBudget: (r) => (report = r) });
    expect(mesh.triangles).toBe(triangles.length);
    expect(triangles.length).toBeGreaterThan(195_000);
    if (report === undefined) throw new Error("no report");
    const perTriangle = report.work / triangles.length;
    expect(perTriangle * PLATE_MESH_LIMITS.triangles * 2).toBeLessThanOrEqual(
      PLATE_MESH_LIMITS.work,
    );
  }, 60_000);

  it.each([Number.NaN, 0, -1, Number.POSITIVE_INFINITY, 1e12])(
    "ignores a maxTriangles of %s that would lift or break the limit",
    async (max) => {
      await expect(readPlateMesh(path, 1, { maxTriangles: max })).resolves.toBeDefined();
    },
  );

  it("refuses components nested deeper than the limit as no_mesh, never looping", async () => {
    // Object 1 holds object 1: a loop a careless reader would follow for ever.
    const loop = file([
      {
        name: ROOT,
        data: modelXml([componentObject(1, [{ objectId: 1 }])], [buildItem(1)]),
      },
      { name: SETTINGS, data: settingsXml([{ id: 1 }], [{ index: 1, instances: [[1, 0]] }]) },
    ]);
    expect(await problemOf(loop, 1)).toBe("no_mesh");
  });

  it("says too_large for components that double at every level, before holding them all", async () => {
    // Object 1 holds itself twice: 2^n requests at depth n.
    const fan = file([
      {
        name: ROOT,
        data: modelXml([componentObject(1, [{ objectId: 1 }, { objectId: 1 }])], [buildItem(1)]),
      },
      { name: SETTINGS, data: settingsXml([{ id: 1 }], [{ index: 1, instances: [[1, 0]] }]) },
    ]);
    expect(await problemOf(fan, 1)).toBe("too_large");
  });

  /**
   * Plate 1 holds object 1, a box. Object 2, on no plate, is made of
   * `count` components naming object 1. The root's build items place both,
   * so the part holds count + 2 components and build items.
   */
  const flood = (count: number): string =>
    file([
      {
        name: ROOT,
        data: modelXml(
          [
            meshObject(1, boxMesh(10)),
            componentObject(
              2,
              Array.from({ length: count }, () => ({ objectId: 1 })),
            ),
          ],
          [buildItem(1, IDENTITY), buildItem(2, IDENTITY)],
        ),
      },
      {
        name: SETTINGS,
        data: settingsXml([{ id: 1 }, { id: 2 }], [{ index: 1, instances: [[1, 0]] }]),
      },
    ]);

  it("reads a part holding exactly as many components and build items as the limit", async () => {
    expect(PLATE_MESH_LIMITS.components).toBeGreaterThan(PLATE_MESH_LIMITS.instances);
    const mesh = await readPlateMesh(flood(PLATE_MESH_LIMITS.components - 2), 1);
    expect(mesh.instances).toHaveLength(1);
  });

  it("says too_large for a part with more components and build items than the limit, while scanning it", async () => {
    // A few hundred kilobytes of deflated <component/> tags would otherwise
    // be held whole, even when none of them is on the plate asked for.
    expect(await problemOf(flood(PLATE_MESH_LIMITS.components - 1), 1)).toBe("too_large");
  });

  it("says too_large for one object whose components fan out past the instance limit", async () => {
    const fan = file([
      {
        name: ROOT,
        data: modelXml(
          [
            meshObject(1, boxMesh(10)),
            componentObject(
              2,
              Array.from({ length: PLATE_MESH_LIMITS.instances + 1 }, () => ({ objectId: 1 })),
            ),
          ],
          [buildItem(2, IDENTITY)],
        ),
      },
      { name: SETTINGS, data: settingsXml([{ id: 2 }], [{ index: 1, instances: [[2, 0]] }]) },
    ]);
    expect(await problemOf(fan, 1)).toBe("too_large");
  });

  it("says too_large as soon as one layer's components pass the instance limit, not a layer later", async () => {
    // Objects 1 to 17 form a chain as deep as the limit allows, so object
    // 17's components are expanded on the last layer the reader follows.
    // Object 17 fans out past the instance limit; a check made only at the
    // start of each layer would never see that layer's expansion.
    const last = PLATE_MESH_LIMITS.depth + 1;
    const chain = Array.from({ length: PLATE_MESH_LIMITS.depth }, (_, i) =>
      componentObject(i + 1, [{ objectId: i + 2 }]),
    );
    const deep = file([
      {
        name: ROOT,
        data: modelXml(
          [
            ...chain,
            componentObject(
              last,
              Array.from({ length: PLATE_MESH_LIMITS.instances + 1 }, () => ({
                objectId: last + 1,
              })),
            ),
            meshObject(last + 1, boxMesh(10)),
          ],
          [buildItem(1, IDENTITY)],
        ),
      },
      { name: SETTINGS, data: settingsXml([{ id: 1 }], [{ index: 1, instances: [[1, 0]] }]) },
    ]);
    expect(await problemOf(deep, 1)).toBe("too_large");
  });

  it("says too_large for a plate listing more instances than the limit, without matching each against every build item", async () => {
    // One object placed by COUNT build items, and a plate listing every one
    // of them. Matching each model_instance by filtering all the build
    // items is COUNT * COUNT steps that never yield to the event loop
    // (about a billion here, far past the test's timeout); indexing the
    // items once and refusing the plate at the instance limit is not.
    const COUNT = 30_000;
    const many = file([
      {
        name: ROOT,
        data: modelXml(
          [meshObject(1, boxMesh(10))],
          Array.from({ length: COUNT }, () => buildItem(1, IDENTITY)),
        ),
      },
      {
        name: SETTINGS,
        data: settingsXml(
          [{ id: 1 }],
          [
            {
              index: 1,
              instances: Array.from({ length: COUNT }, (_, i): [number, number] => [1, i]),
            },
          ],
        ),
      },
    ]);
    const started = performance.now();
    expect(await problemOf(many, 1)).toBe("too_large");
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it("matches each model instance to its object's build item in file order, among other objects' items", async () => {
    const mixed = file([
      {
        name: ROOT,
        data: modelXml(
          [meshObject(1, boxMesh(10)), meshObject(2, boxMesh(4))],
          [
            buildItem(1, moved(0, 0, 0)),
            buildItem(2, moved(100, 0, 0)),
            buildItem(1, moved(10, 0, 0)),
            buildItem(2, moved(110, 0, 0)),
            buildItem(1, moved(20, 0, 0)),
          ],
        ),
      },
      {
        name: SETTINGS,
        data: settingsXml(
          [{ id: 1 }, { id: 2 }],
          [
            {
              index: 1,
              instances: [
                [1, 2],
                [2, 1],
                [1, 0],
                [1, 7],
              ],
            },
          ],
        ),
      },
    ]);
    const mesh = await readPlateMesh(mixed, 1);
    expect(placed(mesh).map((p) => [p.transform[9], p.triangles])).toEqual([
      [0, 12],
      [20, 12],
      [110, 12],
    ]);
  });
});

describe("readPlateMesh mesh memory", () => {
  const oneObjectPlate = (objects: string[], ids: number[]): string =>
    file([
      {
        name: ROOT,
        data: modelXml(
          objects,
          ids.map((id) => buildItem(id, IDENTITY)),
        ),
      },
      {
        name: SETTINGS,
        data: settingsXml(
          ids.map((id) => ({ id })),
          [{ index: 1, instances: ids.map((id) => [id, 0] as [number, number]) }],
        ),
      },
    ]);

  const reportOf = async (
    path: string,
    limits: { meshBytes?: number } = {},
  ): Promise<{ mesh: PlateMesh; report: PlateMeshBudgetReport }> => {
    let report: PlateMeshBudgetReport | undefined;
    const mesh = await readPlateMesh(path, 1, { limits, onBudget: (r) => (report = r) });
    if (report === undefined) throw new Error("no report");
    return { mesh, report };
  };

  it("freed arrays keep their charge until the read ends", async () => {
    // Object 1 is broken (its triangle names a missing vertex) and is dropped
    // after its first arrays were made; object 2 is a good box.
    const broken = meshXml(
      [
        [0, 0, 0],
        [1, 0, 0],
        [0, 1, 0],
      ],
      [[0, 1, 7]],
    );
    const path = oneObjectPlate([meshObject(1, broken), meshObject(2, boxMesh(10))], [1, 2]);
    const { report } = await reportOf(path);
    const oneMesh = report.liveBytes;
    expect(oneMesh).toBeGreaterThan(0);
    expect(report.allocatedBytes).toBeGreaterThan(oneMesh);
    // Room for the box and not for the box plus what the broken mesh took.
    const meshBytes = oneMesh + (report.allocatedBytes - oneMesh) / 2;
    expect(await problemOfLimits(path, { meshBytes })).toBe("too_large");
    await expect(
      readPlateMesh(path, 1, { limits: { meshBytes: report.allocatedBytes } }),
    ).resolves.toBeDefined();
  });

  async function problemOfLimits(path: string, limits: { meshBytes: number }) {
    try {
      await readPlateMesh(path, 1, { limits });
    } catch (err) {
      if (err instanceof PlateMeshError) return err.problem;
      throw err;
    }
    throw new Error("expected a PlateMeshError, got a mesh");
  }

  it("a mesh costs at most twice its final size", async () => {
    const triangles = 100_000;
    const vertices = Array.from({ length: 50_000 }, (_, i) => [i, i % 7, i % 11]);
    const tris = Array.from({ length: triangles }, (_, i) => [
      i % 50_000,
      (i + 1) % 50_000,
      (i + 2) % 50_000,
    ]);
    const path = oneObjectPlate([meshObject(1, meshXml(vertices, tris))], [1]);
    const { mesh, report } = await reportOf(path);
    const piece = mesh.pieces[0];
    if (piece === undefined) throw new Error("no piece");
    expect(piece.indices.length).toBe(3 * triangles);
    const finalBytes = piece.positions.byteLength + piece.indices.byteLength;
    expect(report.allocatedBytes).toBeLessThanOrEqual(2 * finalBytes + 2 * BLOCK_BYTES);
  });

  it("keeps many small meshes far below the memory limit", async () => {
    const count = 2000;
    const ids = Array.from({ length: count }, (_, i) => i + 1);
    const path = oneObjectPlate(
      ids.map((id) => meshObject(id, boxMesh(10))),
      ids,
    );
    const { mesh, report } = await reportOf(path);
    expect(mesh.instances).toHaveLength(count);
    expect(report.allocatedBytes).toBeLessThan(report.limits.meshBytes / 10);
  });

  it("the largest mesh the limits accept fits the charge", () => {
    const triangles = 5_000_000;
    const vertices = 2_500_000;
    expect(2 * (triangles * 12 + vertices * 12) + 4 * BLOCK_BYTES).toBeLessThanOrEqual(
      PLATE_MESH_LIMITS.meshBytes,
    );
  });
});

describe("readPlateFootprint", () => {
  const BED = ["0x0", "256x0", "256x256", "0x256"];

  async function footprintProblem(path: string, plate: number): Promise<PlateMeshProblem> {
    try {
      await readPlateFootprint(path, plate);
    } catch (err) {
      if (err instanceof PlateMeshError) return err.problem;
      throw err;
    }
    throw new Error("expected a PlateMeshError, got a footprint");
  }

  it("gives the box of a cube where it sits, its build item, the plate count and the saved bed", async () => {
    const path = writeTmp(buildSliceable({ plates: 1, filaments: 1, at: { x: 220, y: 220 } }));
    expect(await readPlateFootprint(path, 1)).toEqual({
      box: { minX: 210, minY: 210, maxX: 230, maxY: 230 },
      items: [0],
      plates: 1,
      printableArea: BED,
    });
  });

  it("spans every object on the plate and lists each one's build item", async () => {
    const path = writeTmp(buildSliceable({ plates: 1, filaments: 2, footprints: [20, 200] }));
    const footprint = await readPlateFootprint(path, 1);
    // A 20 mm cube at (40, 40) and a 200 mm one at (85, 40).
    expect(footprint.box).toEqual({ minX: 40, minY: 40, maxX: 285, maxY: 240 });
    expect(footprint.items).toEqual([0, 1]);
  });

  it("covers both copies of an object made of components, through the component transforms", async () => {
    const OBJ = "/3D/Objects/object_1.model";
    const path = split({
      root: [
        componentObject(10, [
          { objectId: 1, path: OBJ, transform: IDENTITY },
          { objectId: 2, path: OBJ, transform: moved(30, 5, 10) },
        ]),
      ],
      build: [buildItem(10, moved(100, 50, 0)), buildItem(10, moved(-20, 200, 0))],
      parts: {
        "3D/Objects/object_1.model": modelXml(
          [meshObject(1, boxMesh(10)), meshObject(2, boxMesh(4))],
          null,
        ),
      },
      objects: [{ id: 10 }],
      plates: [
        {
          index: 1,
          instances: [
            [10, 0],
            [10, 1],
          ],
        },
      ],
    });
    const footprint = await readPlateFootprint(path, 1);
    // Copy one spans x 100 to 134, y 50 to 60; copy two x -20 to 14, y 200 to 210.
    expect(footprint.box).toEqual({ minX: -20, minY: 50, maxX: 134, maxY: 210 });
    expect(footprint.items).toEqual([0, 1]);
  });

  it("places a turned object by its whole transform", async () => {
    const path = file([
      {
        name: ROOT,
        data: modelXml([meshObject(1, boxMesh(10))], [buildItem(1, "0 1 0 -1 0 0 0 0 1 50 60 0")]),
      },
      { name: SETTINGS, data: settingsXml([{ id: 1 }], [{ index: 1, instances: [[1, 0]] }]) },
    ]);
    // (x, y) goes to (50 - y, 60 + x).
    expect((await readPlateFootprint(path, 1)).box).toEqual({
      minX: 40,
      minY: 60,
      maxX: 50,
      maxY: 70,
    });
  });

  it("reads plate 2 where it sits in the grid, with only plate 2's build item", async () => {
    const path = writeTmp(buildSliceable({ plates: 2, filaments: 1 }));
    const origin = plateOrigin(1, 2);
    const footprint = await readPlateFootprint(path, 2);
    expect(footprint.box).toEqual({
      minX: origin.x + 40,
      minY: origin.y + 40,
      maxX: origin.x + 60,
      maxY: origin.y + 60,
    });
    expect(footprint.items).toEqual([1]);
    expect(footprint.plates).toBe(2);
  });

  it("frees the mesh arrays before it returns", async () => {
    const path = writeTmp(buildSliceable({ plates: 1, filaments: 2 }));
    let report: PlateMeshBudgetReport | undefined;
    await readPlateFootprint(path, 1, { onBudget: (r) => (report = r) });
    expect(report?.allocatedBytes).toBeGreaterThan(0);
    expect(report?.liveBytes).toBe(0);
  });

  it("says damaged when a build item on the plate has a transform that does not parse", async () => {
    const path = file([
      {
        name: ROOT,
        data: modelXml(
          [meshObject(1, boxMesh(10)), meshObject(2, boxMesh(10))],
          [buildItem(1, moved(10, 10)), buildItem(2, "1 0 0")],
        ),
      },
      {
        name: SETTINGS,
        data: settingsXml(
          [{ id: 1 }, { id: 2 }],
          [
            {
              index: 1,
              instances: [
                [1, 0],
                [2, 0],
              ],
            },
          ],
        ),
      },
    ]);
    // The view shows what it can read; the footprint must not leave one behind.
    expect(placed(await readPlateMesh(path, 1))).toHaveLength(1);
    expect(await footprintProblem(path, 1)).toBe("damaged");
  });

  it("says damaged when a build item's transform does not parse in a file with no plates", async () => {
    const path = file([
      {
        name: ROOT,
        data: modelXml(
          [meshObject(1, boxMesh(10)), meshObject(2, boxMesh(10))],
          [buildItem(1, moved(10, 10)), buildItem(2, "1 0 0")],
        ),
      },
      { name: SETTINGS, data: settingsXml([{ id: 1 }, { id: 2 }], []) },
    ]);
    expect(placed(await readPlateMesh(path, 1))).toHaveLength(1);
    expect(await footprintProblem(path, 1)).toBe("damaged");
  });

  it("says no_mesh when one of the plate's build items places no mesh that can be read", async () => {
    const path = file([
      {
        name: ROOT,
        data: modelXml(
          [meshObject(1, boxMesh(10)), '<object id="2" type="model"/>'],
          [buildItem(1), buildItem(2, moved(50, 0))],
        ),
      },
      {
        name: SETTINGS,
        data: settingsXml(
          [{ id: 1 }, { id: 2 }],
          [
            {
              index: 1,
              instances: [
                [1, 0],
                [2, 0],
              ],
            },
          ],
        ),
      },
    ]);
    expect(placed(await readPlateMesh(path, 1))).toHaveLength(1);
    expect(await footprintProblem(path, 1)).toBe("no_mesh");
  });

  it("ignores build items on other plates, readable or not", async () => {
    const path = file([
      {
        name: ROOT,
        data: modelXml(
          [meshObject(1, boxMesh(10)), '<object id="2" type="model"/>', meshObject(3, boxMesh(5))],
          [buildItem(1), buildItem(2), buildItem(3, "1 0 0")],
        ),
      },
      {
        name: SETTINGS,
        data: settingsXml(
          [{ id: 1 }, { id: 2 }, { id: 3 }],
          [
            { index: 1, instances: [[1, 0]] },
            {
              index: 2,
              instances: [
                [2, 0],
                [3, 0],
              ],
            },
          ],
        ),
      },
    ]);
    expect((await readPlateFootprint(path, 1)).items).toEqual([0]);
  });

  it("counts one plate when the settings list no plate blocks", async () => {
    const path = file([
      { name: ROOT, data: modelXml([meshObject(1, boxMesh(10))], [buildItem(1)]) },
      { name: SETTINGS, data: settingsXml([{ id: 1 }], []) },
    ]);
    const footprint = await readPlateFootprint(path, 1);
    expect(footprint.plates).toBe(1);
    expect(footprint.items).toEqual([0]);
  });

  it("counts the distinct valid plater_ids, leaving out a repeat and one that is not a number", async () => {
    const plate = (id: string, instances: string) =>
      `<plate><metadata key="plater_id" value="${id}"/>${instances}</plate>`;
    const instance =
      '<model_instance><metadata key="object_id" value="1"/><metadata key="instance_id" value="0"/></model_instance>';
    const path = file([
      { name: ROOT, data: modelXml([meshObject(1, boxMesh(10))], [buildItem(1)]) },
      {
        name: SETTINGS,
        data: `<?xml version="1.0" encoding="UTF-8"?><config><object id="1"/>${plate("1", instance)}${plate("2", "")}${plate("2", "")}${plate("x", "")}</config>`,
      },
    ]);
    expect((await readPlateFootprint(path, 1)).plates).toBe(2);
  });

  it.each([
    ["names none", { filament_colour: ["#FFFFFF"] }],
    ["has a number in its place", { printable_area: 256 }],
    ["has a number in the list", { printable_area: ["0x0", 256, "256x256", "0x256"] }],
  ])("has no printable area when the project settings %s", async (_why, project) => {
    const path = file([
      { name: ROOT, data: modelXml([meshObject(1, boxMesh(10))], [buildItem(1)]) },
      { name: SETTINGS, data: settingsXml([{ id: 1 }], [{ index: 1, instances: [[1, 0]] }]) },
      { name: PROJECT, data: JSON.stringify(project) },
    ]);
    expect((await readPlateFootprint(path, 1)).printableArea).toBeNull();
  });

  it("has no printable area when the file has no project settings", async () => {
    const path = file([
      { name: ROOT, data: modelXml([meshObject(1, boxMesh(10))], [buildItem(1)]) },
      { name: SETTINGS, data: settingsXml([{ id: 1 }], [{ index: 1, instances: [[1, 0]] }]) },
    ]);
    expect((await readPlateFootprint(path, 1)).printableArea).toBeNull();
  });

  it("throws the plate problems readPlateMesh throws", async () => {
    const path = writeTmp(buildSliceable({ plates: 1, filaments: 1 }));
    expect(await footprintProblem(path, 2)).toBe("no_plate");
    expect(await footprintProblem(writeTmp(Buffer.from("not a zip at all")), 1)).toBe("damaged");
    await expect(readPlateFootprint("/nonexistent/platehouse/plate.3mf", 1)).rejects.toBeInstanceOf(
      ReadUnavailable,
    );
  });
});

describe("readPlateMesh build item numbers", () => {
  it("gives each instance the number of the build item that placed it, counting every <item>", async () => {
    const path = file([
      {
        name: ROOT,
        data: modelXml(
          [meshObject(1, boxMesh(10)), meshObject(2, boxMesh(4))],
          [
            // No objectid: unreadable, but still counted.
            '<item printable="1"/>',
            buildItem(1, moved(0, 0, 0)),
            buildItem(2, moved(100, 0, 0)),
            `<item objectid="1" transform="${moved(10, 0, 0)}"></item>`,
            buildItem(2, moved(110, 0, 0)),
            buildItem(1, moved(20, 0, 0)),
          ],
        ),
      },
      {
        name: SETTINGS,
        data: settingsXml(
          [{ id: 1 }, { id: 2 }],
          [
            {
              index: 1,
              instances: [
                [1, 2],
                [2, 1],
                [1, 0],
                [1, 1],
              ],
            },
          ],
        ),
      },
    ]);
    const mesh = await readPlateMesh(path, 1);
    expect(
      mesh.instances
        .map((i) => [i.transform[9], i.item])
        .sort((a, b) => Number(a[0]) - Number(b[0])),
    ).toEqual([
      [0, 1],
      [10, 3],
      [20, 5],
      [110, 4],
    ]);
  });

  it("gives every component of a build item that item's number", async () => {
    const OBJ = "/3D/Objects/object_1.model";
    const path = split({
      root: [
        componentObject(10, [
          { objectId: 1, path: OBJ },
          { objectId: 2, path: OBJ, transform: moved(3, 3, 0) },
        ]),
      ],
      build: [buildItem(10, moved(100, 0)), buildItem(10, moved(200, 0))],
      parts: {
        "3D/Objects/object_1.model": modelXml(
          [meshObject(1, boxMesh(10)), meshObject(2, boxMesh(4))],
          null,
        ),
      },
      objects: [{ id: 10 }],
      plates: [{ index: 1, instances: [[10, 1]] }],
    });
    const mesh = await readPlateMesh(path, 1);
    expect(mesh.instances.map((i) => i.item)).toEqual([1, 1]);
  });
});

describe("readPlateFootprint refuses a plate it cannot read whole", () => {
  const OBJ = "/3D/Objects/object_1.model";

  async function footprintProblem(path: string): Promise<PlateMeshProblem> {
    try {
      await readPlateFootprint(path, 1);
    } catch (err) {
      if (err instanceof PlateMeshError) return err.problem;
      throw err;
    }
    throw new Error("expected a PlateMeshError, got a footprint");
  }

  /** Plate 1 holds objects 1 (a box) and 2, placed by the given build items and instances. */
  function twoObjects(opts: {
    build: string[];
    settings?: string;
    instances?: Array<[number, number | undefined]>;
  }): string {
    return file([
      {
        name: ROOT,
        data: modelXml([meshObject(1, boxMesh(10)), meshObject(2, boxMesh(4))], opts.build),
      },
      {
        name: SETTINGS,
        data:
          opts.settings ??
          settingsXml(
            [{ id: 1 }, { id: 2 }],
            [
              {
                index: 1,
                instances: opts.instances ?? [
                  [1, 0],
                  [2, 0],
                ],
              },
            ],
          ),
      },
    ]);
  }

  /** Plate 1 holds object 10, made of the given components of the meshes in OBJ's part. */
  function oneObject(
    components: Array<{ objectId: number; transform?: string }>,
    meshes: string[],
    opts: { item?: string; parts?: SettingsPart[] } = {},
  ): string {
    return split({
      root: [
        componentObject(
          10,
          components.map((c) => ({ ...c, path: OBJ })),
        ),
      ],
      build: [buildItem(10, opts.item ?? moved(100, 100))],
      parts: { "3D/Objects/object_1.model": modelXml(meshes, null) },
      objects: [opts.parts === undefined ? { id: 10 } : { id: 10, parts: opts.parts }],
      plates: [{ index: 1, instances: [[10, 0]] }],
    });
  }

  const BROKEN_MESH = meshXml(
    [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
    ],
    [[0, 1, 7]],
  );

  it("says no_mesh for a model instance no build item places", async () => {
    const path = twoObjects({
      build: [buildItem(1), buildItem(2, moved(50, 0))],
      instances: [
        [1, 0],
        [2, 1],
      ],
    });
    expect(placed(await readPlateMesh(path, 1))).toHaveLength(1);
    expect(await footprintProblem(path)).toBe("no_mesh");
  });

  it("says damaged for a model instance whose instance_id is not a number, which the view reads as 0", async () => {
    const instance = (objectId: number, instanceId: string) =>
      `<model_instance><metadata key="object_id" value="${objectId}"/><metadata key="instance_id" value="${instanceId}"/></model_instance>`;
    const path = twoObjects({
      build: [buildItem(1), buildItem(2, moved(50, 0))],
      settings: `<?xml version="1.0" encoding="UTF-8"?><config><object id="1"/><object id="2"/><plate><metadata key="plater_id" value="1"/>${instance(1, "0")}${instance(2, "x")}</plate></config>`,
    });
    expect(placed(await readPlateMesh(path, 1))).toHaveLength(2);
    expect(await footprintProblem(path)).toBe("damaged");
  });

  it("says damaged for a model instance with no instance_id, which the view reads as 0", async () => {
    const path = twoObjects({
      build: [buildItem(1), buildItem(2, moved(50, 0))],
      instances: [
        [1, 0],
        [2, undefined],
      ],
    });
    expect(placed(await readPlateMesh(path, 1))).toHaveLength(2);
    expect(await footprintProblem(path)).toBe("damaged");
  });

  it("says damaged for a model instance whose object_id is not a number, which the view leaves out", async () => {
    const instance = (objectId: string) =>
      `<model_instance><metadata key="object_id" value="${objectId}"/><metadata key="instance_id" value="0"/></model_instance>`;
    const path = twoObjects({
      build: [buildItem(1), buildItem(2, moved(50, 0))],
      settings: `<?xml version="1.0" encoding="UTF-8"?><config><object id="1"/><object id="2"/><plate><metadata key="plater_id" value="1"/>${instance("1")}${instance("2abc")}</plate></config>`,
    });
    expect(placed(await readPlateMesh(path, 1))).toHaveLength(1);
    expect(await footprintProblem(path)).toBe("damaged");
  });

  it("says damaged for a build item whose objectid is not a number, which could shift which item each instance names", async () => {
    // The view skips the unreadable item, so object 2's instance 0 is the
    // last item; a reader that took "2abc" as 2 would make it the second.
    const path = twoObjects({
      build: [buildItem(1), '<item objectid="2abc" printable="1"/>', buildItem(2, moved(50, 0))],
    });
    expect(placed(await readPlateMesh(path, 1))).toHaveLength(2);
    expect(await footprintProblem(path)).toBe("damaged");
  });

  it("says damaged for a build item whose objectid is not a number in a file with no plates", async () => {
    const path = twoObjects({
      build: [buildItem(1), '<item objectid="+2" printable="1"/>'],
      settings: settingsXml([{ id: 1 }, { id: 2 }], []),
    });
    expect(placed(await readPlateMesh(path, 1))).toHaveLength(1);
    expect(await footprintProblem(path)).toBe("damaged");
  });

  it("says damaged when a printed component's transform does not parse", async () => {
    const path = oneObject(
      [{ objectId: 1 }, { objectId: 2, transform: "1 0 0" }],
      [meshObject(1, boxMesh(10)), meshObject(2, boxMesh(4))],
    );
    expect(placed(await readPlateMesh(path, 1))).toHaveLength(1);
    expect(await footprintProblem(path)).toBe("damaged");
  });

  it("says damaged, not no_mesh, when the item's only component has a transform that does not parse", async () => {
    const path = oneObject([{ objectId: 1, transform: "1 0 0" }], [meshObject(1, boxMesh(10))]);
    expect(await problemOf(path, 1)).toBe("no_mesh");
    expect(await footprintProblem(path)).toBe("damaged");
  });

  it("leaves out a modifier whose transform does not parse, as the view does", async () => {
    const path = oneObject(
      [{ objectId: 1 }, { objectId: 2, transform: "1 0 0" }],
      [meshObject(1, boxMesh(10)), meshObject(2, boxMesh(4))],
      { parts: [{ id: 1 }, { id: 2, subtype: "modifier_part" }] },
    );
    expect(placed(await readPlateMesh(path, 1))).toHaveLength(1);
    expect((await readPlateFootprint(path, 1)).box).toEqual({
      minX: 100,
      minY: 100,
      maxX: 110,
      maxY: 110,
    });
  });

  it("says damaged when a component's transform times the item's is not finite", async () => {
    // Each number is finite as a float32; 1e30 times 1e30 is not.
    const path = oneObject(
      [{ objectId: 1 }, { objectId: 2, transform: "1e30 0 0 0 1 0 0 0 1 0 0 0" }],
      [meshObject(1, boxMesh(10)), meshObject(2, boxMesh(4))],
      { item: "1e30 0 0 0 1 0 0 0 1 0 0 0" },
    );
    expect(placed(await readPlateMesh(path, 1))).toHaveLength(1);
    expect(await footprintProblem(path)).toBe("damaged");
  });

  it("says no_mesh when a component names an object with neither mesh nor components", async () => {
    const path = oneObject(
      [{ objectId: 1 }, { objectId: 2 }],
      [meshObject(1, boxMesh(10)), '<object id="2" type="model"/>'],
    );
    expect(placed(await readPlateMesh(path, 1))).toHaveLength(1);
    expect(await footprintProblem(path)).toBe("no_mesh");
  });

  it("says no_mesh when components nest deeper than the limit", async () => {
    // Object 2 holds itself, so its request is still pending when the walk stops.
    const path = file([
      {
        name: ROOT,
        data: modelXml(
          [
            meshObject(3, boxMesh(10)),
            componentObject(2, [{ objectId: 2 }]),
            componentObject(1, [{ objectId: 3 }, { objectId: 2 }]),
          ],
          [buildItem(1, moved(100, 100))],
        ),
      },
      { name: SETTINGS, data: settingsXml([{ id: 1 }], [{ index: 1, instances: [[1, 0]] }]) },
    ]);
    expect(placed(await readPlateMesh(path, 1))).toHaveLength(1);
    expect(await footprintProblem(path)).toBe("no_mesh");
  });

  it("says no_mesh when a component's mesh cannot be read", async () => {
    const path = oneObject(
      [{ objectId: 1 }, { objectId: 2 }],
      [meshObject(1, boxMesh(10)), meshObject(2, BROKEN_MESH)],
    );
    expect(placed(await readPlateMesh(path, 1))).toHaveLength(1);
    expect(await footprintProblem(path)).toBe("no_mesh");
  });
});

describe("a transform's text, read the way Orca reads it", () => {
  const twelve = (tokens: string[]) => tokens.join(" ");
  const base = ["1", "0", "0", "0", "1", "0", "0", "0", "1", "10", "20", "0"];

  it("parses decimal numbers with signs, a leading or trailing dot and an exponent", () => {
    expect(
      transformOf(
        twelve(["+1", "0.", ".5", "-0", "1e0", "0", "0", "0", "1E+1", "1", "2", "3.5e-1"]),
      ),
    ).toEqual([1, 0, 0.5, -0, 1, 0, 0, 0, 10, 1, 2, 0.35]);
  });

  it("allows ASCII spaces, tabs and line breaks around and between the numbers", () => {
    expect(transformOf(` \t${base.join("\r\n")}\n `)).toEqual(base.map(Number));
  });

  it.each([
    ["0x10", "0x10"],
    ["0b1", "0b1"],
    ["0o7", "0o7"],
    ["Infinity", "Infinity"],
    ["a lone sign", "+"],
    ["a lone dot", "."],
  ])("refuses %s", (_name, token) => {
    expect(transformOf(twelve([token, ...base.slice(1)]))).toBeNull();
  });

  it("refuses numbers separated by a no-break space or a byte order mark", () => {
    expect(transformOf(base.join("\u00a0"))).toBeNull();
    expect(transformOf(base.join("\ufeff"))).toBeNull();
    expect(transformOf(`\u00a0${base.join(" ")}`)).toBeNull();
    expect(transformOf(`${base.join(" ")}\ufeff`)).toBeNull();
  });
});
