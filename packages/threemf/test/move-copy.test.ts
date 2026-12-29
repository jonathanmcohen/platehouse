// The moved copy: a copy of a .3mf in which only the build items that place
// one plate's objects are moved, by changing the m30 and m31 of their
// transforms. Every other entry is copied as the bytes the archive stores,
// never inflated; the one model part that is rewritten keeps every byte
// outside the rewritten transform values. Each refusal is a MoveCopyError
// and leaves no copy behind. Every fixture is built here; no designer file
// is used.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import zlib from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import type yauzl from "yauzl";
import { HandleReader, listEntries, listEntriesInOrder, openArchive } from "../src/archive.js";
import { Damaged } from "../src/errors.js";
import {
  MOVE_COPY_LIMITS,
  MoveCopyError,
  type MoveCopyProblem,
  PLATE_MESH_LIMITS,
  PlateMeshError,
  type PlateMeshLimits,
  ReadUnavailable,
  readPlateFootprint,
  readPlateMesh,
  readProject,
  writeMovedCopy,
} from "../src/index.js";
import { MAX_EXTRA_FIELDS, MAX_ZIP_ENTRIES } from "../src/limits.js";
import { ItemShifter, writeMovedCopyWith } from "../src/move-copy.js";
import { buildZip, writeTmp, type ZipEntry } from "./support/fixture-builder.js";
import { FAMILIES, type Family, hostile, overlappingZip } from "./support/hostile.js";
import { boxMesh, moved } from "./support/plate-models.js";
import { buildSliceable, sliceableEntries } from "./support/sliceable.js";

// Two file-system faults the writer must survive, switched on by a test: a
// cleanup that cannot remove the copy, and a write that writes nothing.
const io = vi.hoisted(() => ({ failRm: false, writeNothing: false }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const handle = await real.open(...args);
      if (io.writeNothing && args[1] === "wx") {
        handle.write = (async (buffer: Buffer) => ({
          bytesWritten: 0,
          buffer,
        })) as unknown as typeof handle.write;
      }
      return handle;
    },
    rm: async (...args: Parameters<typeof real.rm>) => {
      if (io.failRm) throw Object.assign(new Error("rm failed"), { code: "EBUSY" });
      return real.rm(...args);
    },
  };
});

const MODEL = "3D/3dmodel.model";
const MiB = 1024 * 1024;

/** A path for the copy in a fresh folder of its own. */
function outPath(): string {
  return join(mkdtempSync(join(tmpdir(), "platehouse-move-")), "moved.3mf");
}

interface StoredEntry {
  name: string;
  method: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  flags: number;
  /** The bytes the archive stores, or the inflated bytes when asked. */
  data: Buffer;
}

function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    stream.on("data", (c: Buffer) => chunks.push(c));
    stream.on("end", () => resolve(Buffer.concat(chunks)));
    stream.on("error", reject);
  });
}

/** Opens the archive and hands the zip to use, closing both after. */
async function withZip<T>(path: string, use: (zip: yauzl.ZipFile) => Promise<T>): Promise<T> {
  const handle = await open(path, "r");
  try {
    const { size } = await handle.stat();
    const zip = await openArchive(new HandleReader(handle), size);
    try {
      return await use(zip);
    } finally {
      zip.close();
    }
  } finally {
    await handle.close();
  }
}

/** Every entry in directory order, with its stored bytes (or inflated, with inflate). */
function entriesOf(path: string, inflate = false): Promise<StoredEntry[]> {
  return withZip(path, async (zip) => {
    const out: StoredEntry[] = [];
    for (const entry of (await listEntries(zip)).values()) {
      const stream = await zip.openReadStreamPromise(
        entry,
        inflate ? {} : { decodeFileData: false },
      );
      out.push({
        name: entry.fileNameRaw.toString("latin1"),
        method: entry.compressionMethod,
        crc: entry.crc32,
        compressedSize: entry.compressedSize,
        uncompressedSize: entry.uncompressedSize,
        flags: entry.generalPurposeBitFlag,
        data: await readAll(stream),
      });
    }
    return out;
  });
}

async function modelBytes(path: string): Promise<Buffer> {
  const model = (await entriesOf(path, true)).find((e) => e.name === MODEL);
  if (model === undefined) throw new Error("no model part");
  return model.data;
}

/** A root model part around the given build section, with one box object. */
function handModel(build: string, before = ""): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">',
    `${before}<resources><object id="1" type="model">${boxMesh(10)}</object></resources>`,
    build,
    "</model>",
    "",
  ].join("\n");
}

function handZip(model: string | Buffer, extra: ZipEntry[] = []): string {
  return writeTmp(buildZip([{ name: MODEL, data: model }, ...extra]));
}

type Shift = Parameters<typeof writeMovedCopy>[2];

/** The problem writeMovedCopy refuses with; it must leave no copy behind. */
async function refusal(input: string, shift: Shift): Promise<MoveCopyProblem> {
  const out = outPath();
  let caught: unknown;
  try {
    await writeMovedCopy(input, out, shift);
  } catch (err) {
    caught = err;
  }
  expect(existsSync(out), "a refused copy was left behind").toBe(false);
  expect(caught).toBeInstanceOf(MoveCopyError);
  return (caught as MoveCopyError).problem;
}

/** The entries of a buildZip archive: each local header's and central record's offsets. */
function recordsOf(buf: Buffer): Array<{ name: string; local: number; central: number }> {
  const end = buf.length - 22;
  expect(buf.readUInt32LE(end)).toBe(0x06054b50);
  const count = buf.readUInt16LE(end + 10);
  let at = buf.readUInt32LE(end + 16);
  const out: Array<{ name: string; local: number; central: number }> = [];
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(at)).toBe(0x02014b50);
    const nameLength = buf.readUInt16LE(at + 28);
    const name = buf.subarray(at + 46, at + 46 + nameLength).toString("latin1");
    out.push({ name, local: buf.readUInt32LE(at + 42), central: at });
    at += 46 + nameLength + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return out;
}

/** Sets a 16-bit field of one entry in both its local header and its central record. */
function patch(
  buf: Buffer,
  name: string,
  field: "flags" | "method",
  value: (old: number) => number,
): Buffer {
  const out = Buffer.from(buf);
  const record = recordsOf(out).find((r) => r.name === name);
  if (record === undefined) throw new Error(`no entry ${name}`);
  const local = record.local + (field === "flags" ? 6 : 8);
  const central = record.central + (field === "flags" ? 8 : 10);
  out.writeUInt16LE(value(out.readUInt16LE(local)), local);
  out.writeUInt16LE(value(out.readUInt16LE(central)), central);
  return out;
}

/** The item start tags of a model text, in order. */
const itemTags = (text: string): string[] => [...text.matchAll(/<item\b[^>]*>/g)].map((m) => m[0]);

describe("writeMovedCopy", () => {
  it("shifts plate N's items by exactly dx, dy", async () => {
    const input = writeTmp(
      buildSliceable({ plates: 2, filaments: 1, cubeSize: 20, at: { x: 220, y: 220 } }),
    );
    const { items } = await readPlateFootprint(input, 2);
    expect(items.length).toBeGreaterThan(0);
    const out = outPath();
    await writeMovedCopy(input, out, { items, dx: -130, dy: -130 });

    const before = await readPlateMesh(input, 2);
    const after = await readPlateMesh(out, 2);
    expect(after.pieces).toEqual(before.pieces);
    expect(after.instances).toHaveLength(before.instances.length);
    before.instances.forEach((inst, i) => {
      const copy = after.instances[i];
      if (copy === undefined) throw new Error(`no instance ${i}`);
      expect(copy.transform[9]).toBeCloseTo((inst.transform[9] as number) - 130, 6);
      expect(copy.transform[10]).toBeCloseTo((inst.transform[10] as number) - 130, 6);
      const rest = (t: readonly number[]) => t.filter((_, k) => k !== 9 && k !== 10);
      expect(rest(copy.transform)).toEqual(rest(inst.transform));
      expect({ ...copy, transform: null }).toEqual({ ...inst, transform: null });
    });
    expect(await readProject(out)).toEqual(await readProject(input));
  });

  it("leaves everything else byte-identical", async () => {
    const input = writeTmp(
      buildSliceable({ plates: 2, filaments: 2, cubeSize: 20, at: { x: 220, y: 220 } }),
    );
    const { items } = await readPlateFootprint(input, 2);
    const out = outPath();
    await writeMovedCopy(input, out, { items, dx: -130, dy: -100 });

    const stored = await entriesOf(input);
    const copied = await entriesOf(out);
    expect(copied.map((e) => e.name)).toEqual(stored.map((e) => e.name));
    for (const [i, entry] of stored.entries()) {
      if (entry.name === MODEL) continue;
      const copy = copied[i] as StoredEntry;
      expect(copy.data.equals(entry.data), entry.name).toBe(true);
      expect({ ...copy, data: null }, entry.name).toEqual({ ...entry, data: null });
    }
    expect((await readPlateMesh(out, 1)).instances).toEqual(
      (await readPlateMesh(input, 1)).instances,
    );

    const was = (await modelBytes(input)).toString("utf8");
    const now = (await modelBytes(out)).toString("utf8");
    expect(now.replace(/<item\b[^>]*>/g, "<item>")).toBe(was.replace(/<item\b[^>]*>/g, "<item>"));
    const wasItems = itemTags(was);
    const nowItems = itemTags(now);
    expect(nowItems).toHaveLength(wasItems.length);
    const blank = (tag: string) => tag.replace(/transform="[^"]*"/, 'transform=""');
    wasItems.forEach((tag, i) => {
      const copy = nowItems[i] as string;
      if (!items.includes(i)) {
        expect(copy).toBe(tag);
        return;
      }
      expect(blank(copy)).toBe(blank(tag));
      const t = (/transform="([^"]*)"/.exec(tag)?.[1] ?? "").split(" ");
      t[9] = (Number(t[9]) - 130).toFixed(6);
      t[10] = (Number(t[10]) - 100).toFixed(6);
      expect(copy).toContain(`transform="${t.join(" ")}"`);
    });
  });

  it("an item with no transform gets the identity plus the shift", async () => {
    const input = handZip(handModel('<build><item objectid="1" printable="1"/></build>'));
    const out = outPath();
    await writeMovedCopy(input, out, { items: [0], dx: 12.5, dy: -7.25 });
    expect(itemTags((await modelBytes(out)).toString("utf8"))).toEqual([
      '<item transform="1 0 0 0 1 0 0 0 1 12.500000 -7.250000 0" objectid="1" printable="1"/>',
    ]);
  });

  it("keeps the other ten numbers as written and joins them with single spaces", async () => {
    const input = handZip(
      handModel(
        '<build><item objectid="1" transform="  2  0 0 0 1e0 0 0 0 1 10 20 3.50 "/></build>',
      ),
    );
    const out = outPath();
    await writeMovedCopy(input, out, { items: [0], dx: 1, dy: 2 });
    expect(itemTags((await modelBytes(out)).toString("utf8"))).toEqual([
      '<item objectid="1" transform="2 0 0 0 1e0 0 0 0 1 11.000000 22.000000 3.50"/>',
    ]);
  });

  it("counts items as the reader does: every item start tag inside the build, from 0", async () => {
    const t = (n: number) => moved(n, n);
    const model = handModel(
      [
        "<build>",
        `<item objectid="1" transform="${t(1)}"/>`,
        '<x:item foo="1"></x:item>',
        `<item transform="${t(2)}"></item>`,
        `<item objectid="1" transform="${t(3)}"/>`,
        "</build>",
        `<item objectid="1" transform="${t(4)}"/>`,
      ].join(""),
      `<item objectid="1" transform="${t(5)}"/>`,
    );
    const input = handZip(model);
    const out = outPath();
    await writeMovedCopy(input, out, { items: [2], dx: 100, dy: 100 });
    const expected = model.replace(
      `<item transform="${t(2)}">`,
      '<item transform="1 0 0 0 1 0 0 0 1 102.000000 102.000000 0">',
    );
    expect((await modelBytes(out)).equals(Buffer.from(expected, "utf8"))).toBe(true);
  });

  it("keeps non-ASCII text", async () => {
    const model = handModel(
      `<build><item objectid="1" name="Würfel 🙂" transform="${moved(5, 5)}"/></build>`,
      '<metadata name="Title">Würfel 🙂</metadata>',
    ).replace('<object id="1"', '<object id="1" name="Würfel 🙂"');
    const input = handZip(model);
    const out = outPath();
    await writeMovedCopy(input, out, { items: [0], dx: 1, dy: 1 });
    const expected = model.replace(moved(5, 5), "1 0 0 0 1 0 0 0 1 6.000000 6.000000 0");
    const copy = await modelBytes(out);
    expect(copy.equals(Buffer.from(expected, "utf8"))).toBe(true);
    expect(copy.includes(Buffer.from('name="Würfel 🙂"', "utf8"))).toBe(true);
  });

  it("keeps a byte order mark at the start of the model part", async () => {
    const model = handModel(`<build><item objectid="1" transform="${moved(5, 5)}"/></build>`);
    const bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const input = handZip(Buffer.concat([bom, Buffer.from(model, "utf8")]));
    const out = outPath();
    await writeMovedCopy(input, out, { items: [0], dx: 1, dy: 1 });
    const expected = model.replace(moved(5, 5), "1 0 0 0 1 0 0 0 1 6.000000 6.000000 0");
    const copy = await modelBytes(out);
    expect(copy.subarray(0, 3).equals(bom)).toBe(true);
    expect(copy.equals(Buffer.concat([bom, Buffer.from(expected, "utf8")]))).toBe(true);
  });

  it("keeps multi-byte text byte for byte however the inflated stream is cut", async () => {
    // Far more than one inflate chunk of two-, three- and four-byte
    // characters, so chunk ends fall inside them, before and in the build.
    const filler = "aé€🙂".repeat(60_000);
    const items = Array.from(
      { length: 2_000 },
      (_, i) => `<item objectid="1" name="${"é🙂".repeat(i % 7)}" transform="${moved(i, i)}"/>`,
    );
    const model = handModel(
      `<build>${items.join("\n")}</build>`,
      `<metadata name="Note">${filler}</metadata>`,
    );
    const input = handZip(model);
    const out = outPath();
    const shifted = [0, 1, 999, 1_999];
    await writeMovedCopy(input, out, { items: shifted, dx: 0.5, dy: -0.25 });
    let expected = model;
    for (const i of shifted) {
      expected = expected.replace(
        `transform="${moved(i, i)}"`,
        `transform="1 0 0 0 1 0 0 0 1 ${(i + 0.5).toFixed(6)} ${(i - 0.25).toFixed(6)} 0"`,
      );
    }
    expect((await modelBytes(out)).equals(Buffer.from(expected, "utf8"))).toBe(true);
  });

  it("writes local headers that agree with the directory, with no extra fields, comments or data descriptors", async () => {
    const input = buildSliceable({
      plates: 1,
      filaments: 1,
      firstEntryExtra: Buffer.from([0xfe, 0xca, 0x02, 0x00, 0xaa, 0xbb]),
    });
    const withDescriptorBit = patch(input, "Metadata/model_settings.config", "flags", (f) => f | 8);
    const path = writeTmp(withDescriptorBit);
    const out = outPath();
    await writeMovedCopy(path, out, { items: [0], dx: 1, dy: 1 });
    const copy = readFileSync(out);
    expect(copy.readUInt16LE(copy.length - 2), "end record comment").toBe(0);
    const records = recordsOf(copy);
    expect(records.map((r) => r.name)).toEqual(recordsOf(input).map((r) => r.name));
    for (const r of records) {
      const c = r.central;
      const l = r.local;
      expect(copy.readUInt32LE(l), r.name).toBe(0x04034b50);
      expect(copy.readUInt16LE(c + 30), `${r.name} central extra`).toBe(0);
      expect(copy.readUInt16LE(c + 32), `${r.name} comment`).toBe(0);
      expect(copy.readUInt16LE(l + 28), `${r.name} local extra`).toBe(0);
      expect(copy.readUInt16LE(c + 8) & 8, `${r.name} descriptor bit`).toBe(0);
      // version needed, flags, method, time, date, CRC, both sizes, name length
      for (const [lo, co] of [
        [4, 6],
        [6, 8],
        [8, 10],
        [10, 12],
        [12, 14],
        [26, 28],
      ] as const) {
        expect(copy.readUInt16LE(l + lo), `${r.name} @${lo}`).toBe(copy.readUInt16LE(c + co));
      }
      for (const [lo, co] of [
        [14, 16],
        [18, 20],
        [22, 24],
      ] as const) {
        expect(copy.readUInt32LE(l + lo), `${r.name} @${lo}`).toBe(copy.readUInt32LE(c + co));
      }
    }
    const model = records.find((r) => r.name === MODEL);
    expect(copy.readUInt16LE((model?.central ?? 0) + 10)).toBe(8);
    expect(await readPlateFootprint(out, 1)).toMatchObject({ items: [0] });
  });

  it("writes the model part deflated even when it was stored", async () => {
    const model = handModel(`<build><item objectid="1" transform="${moved(5, 5)}"/></build>`);
    const input = writeTmp(buildZip([{ name: MODEL, data: model, method: 0 }]));
    const out = outPath();
    await writeMovedCopy(input, out, { items: [0], dx: 1, dy: 1 });
    const [entry] = await entriesOf(out);
    expect(entry?.method).toBe(8);
    expect(entry?.crc).toBe(zlib.crc32(await modelBytes(out)));
    expect((await modelBytes(out)).toString("utf8")).toBe(
      model.replace(moved(5, 5), "1 0 0 0 1 0 0 0 1 6.000000 6.000000 0"),
    );
  });

  it("never inflates an entry it copies", async () => {
    const input = writeTmp(buildSliceable({ plates: 2, filaments: 3 }));
    const spy = vi.spyOn(zlib, "createInflateRaw");
    try {
      await writeMovedCopy(input, outPath(), { items: [3], dx: 1, dy: 1 });
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses to overwrite", async () => {
    const input = writeTmp(buildSliceable({ plates: 1, filaments: 1 }));
    const out = outPath();
    writeFileSync(out, "already here");
    await expect(writeMovedCopy(input, out, { items: [0], dx: 1, dy: 1 })).rejects.toMatchObject({
      code: "EEXIST",
    });
    expect(readFileSync(out, "utf8")).toBe("already here");
  });

  it("passes ReadUnavailable through when the input cannot be read, and writes nothing", async () => {
    const out = outPath();
    const missing = join(mkdtempSync(join(tmpdir(), "platehouse-move-")), "none.3mf");
    await expect(writeMovedCopy(missing, out, { items: [0], dx: 1, dy: 1 })).rejects.toBeInstanceOf(
      ReadUnavailable,
    );
    expect(existsSync(out)).toBe(false);
  });
});

describe("writeMovedCopy refuses", () => {
  /** A build section of exactly total UTF-8 bytes, of items padded with an attribute. */
  function paddedBuild(total: number): string {
    const itemOf = (pad: number) => `<item objectid="1" pad="${"x".repeat(pad)}"/>`;
    const bare = itemOf(0).length;
    let left = total - "<build>".length - "</build>".length;
    const items: string[] = [];
    while (left > 0) {
      const size = Math.min(left, 256 * 1024);
      items.push(itemOf(size - bare));
      left -= size;
    }
    const build = `<build>${items.join("")}</build>`;
    expect(Buffer.byteLength(build, "utf8")).toBe(total);
    return build;
  }

  it("a build section of 1 MiB + 1 byte, as build; 1 MiB is copied", async () => {
    expect(MOVE_COPY_LIMITS.buildBytes).toBe(1_048_576);
    const over = handZip(handModel(paddedBuild(MiB + 1)));
    expect(await refusal(over, { items: [0], dx: 1, dy: 1 })).toBe("build");
    const at = handZip(handModel(paddedBuild(MiB)));
    const out = outPath();
    await writeMovedCopy(at, out, { items: [0], dx: 1, dy: 1 });
    expect(existsSync(out)).toBe(true);
  });

  it("100,001 items, as build; 100,000 are copied", async () => {
    expect(MOVE_COPY_LIMITS.buildItems).toBe(PLATE_MESH_LIMITS.components);
    expect(MOVE_COPY_LIMITS.buildItems).toBe(100_000);
    const items = (n: number) => `<build>${"<item/>".repeat(n)}</build>`;
    expect(Buffer.byteLength(items(100_001))).toBeLessThan(MiB);
    const over = handZip(handModel(items(100_001)));
    expect(await refusal(over, { items: [0], dx: 1, dy: 1 })).toBe("build");
    const at = handZip(handModel(items(100_000)));
    const out = outPath();
    await writeMovedCopy(at, out, { items: [0], dx: 1, dy: 1 });
    expect(existsSync(out)).toBe(true);
  });

  it("a second <build>, as build", async () => {
    const input = handZip(handModel('<build><item objectid="1"/></build><build></build>'));
    expect(await refusal(input, { items: [0], dx: 1, dy: 1 })).toBe("build");
  });

  it("an index past the last item, as build", async () => {
    const input = handZip(
      handModel(`<build><item objectid="1" transform="${moved(1, 1)}"/></build>`),
    );
    expect(await refusal(input, { items: [0, 1], dx: 1, dy: 1 })).toBe("build");
  });

  it("a moved item whose transform does not parse, as build", async () => {
    const input = handZip(handModel('<build><item objectid="1" transform="1 0 0 0 1"/></build>'));
    expect(await refusal(input, { items: [0], dx: 1, dy: 1 })).toBe("build");
  });

  it.each([
    ["a hexadecimal number", "1 0 0 0 1 0 0 0 1 0x10 0 0"],
    ["a binary number", "1 0 0 0 1 0 0 0 1 0b1 0 0"],
    ["a no-break space between numbers", "1 0 0 0 1 0 0 0 1\u00a010 0 0"],
    ["a byte order mark between numbers", "1 0 0 0 1 0 0 0 1\ufeff10 0 0"],
  ])("a moved item whose transform has %s, as build", async (_name, transform) => {
    const input = handZip(
      handModel(`<build><item objectid="1" transform="${transform}"/></build>`),
    );
    expect(await refusal(input, { items: [0], dx: 1, dy: 1 })).toBe("build");
  });

  it("a file with no model part, as build", async () => {
    const input = writeTmp(
      buildZip([{ name: "Metadata/model_settings.config", data: "<config/>" }]),
    );
    expect(await refusal(input, { items: [0], dx: 1, dy: 1 })).toBe("build");
  });

  it("a lone 0xA0 byte in a tag, as encoding", async () => {
    const [head, tail] = handModel('<build><item@ objectid="1"/></build>').split("@") as [
      string,
      string,
    ];
    const input = handZip(
      Buffer.concat([Buffer.from(head, "utf8"), Buffer.from([0xa0]), Buffer.from(tail, "utf8")]),
    );
    expect(await refusal(input, { items: [0], dx: 1, dy: 1 })).toBe("encoding");
  });

  it("a shift that makes m30 100,000.5 or m31 -100,000.5, as range; 100,000 is copied", async () => {
    const at = (x: number, y: number) =>
      handZip(handModel(`<build><item objectid="1" transform="${moved(x, y)}"/></build>`));
    expect(await refusal(at(100_000, 0), { items: [0], dx: 0.5, dy: 0 })).toBe("range");
    expect(await refusal(at(0, -100_000), { items: [0], dx: 0, dy: -0.5 })).toBe("range");
    expect(await refusal(at(0, 0), { items: [0], dx: Number.NaN, dy: 0 })).toBe("range");
    const out = outPath();
    await writeMovedCopy(at(99_999.5, -99_999.5), out, { items: [0], dx: 0.5, dy: -0.5 });
    expect(itemTags((await modelBytes(out)).toString("utf8"))[0]).toContain(
      "100000.000000 -100000.000000 0",
    );
  });

  it("an entry with a zip64 extra field, as zip64", async () => {
    const zip64Field = Buffer.from([0x01, 0x00, 0x08, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]);
    const input = writeTmp(
      buildSliceable({ plates: 1, filaments: 1, firstEntryExtra: zip64Field }),
    );
    expect(await refusal(input, { items: [0], dx: 1, dy: 1 })).toBe("zip64");
  });

  it("zip64 end records, as zip64", async () => {
    const entries = [...sliceableEntries({ plates: 1, filaments: 1 })].map(([name, data]) => ({
      name,
      data,
    }));
    const input = writeTmp(buildZip(entries, { zip64Records: true }));
    expect(await refusal(input, { items: [0], dx: 1, dy: 1 })).toBe("zip64");
  });

  it("a duplicated entry name, as entry", async () => {
    const model = handModel(`<build><item objectid="1" transform="${moved(1, 1)}"/></build>`);
    const input = writeTmp(
      buildZip([
        { name: MODEL, data: model },
        { name: "Metadata/a.config", data: "a" },
        { name: "Metadata/a.config", data: "b" },
      ]),
    );
    expect(await refusal(input, { items: [0], dx: 1, dy: 1 })).toBe("entry");
  });

  it("an encrypted entry (flag bit 0), as entry", async () => {
    const bytes = buildSliceable({ plates: 1, filaments: 1 });
    const input = writeTmp(patch(bytes, "Metadata/model_settings.config", "flags", (f) => f | 1));
    expect(await refusal(input, { items: [0], dx: 1, dy: 1 })).toBe("entry");
  });

  it("an entry of method 12, as entry", async () => {
    const bytes = buildSliceable({ plates: 1, filaments: 1 });
    const input = writeTmp(patch(bytes, "Metadata/model_settings.config", "method", () => 12));
    expect(await refusal(input, { items: [0], dx: 1, dy: 1 })).toBe("entry");
  });

  it("a truncated file, as damaged", async () => {
    const bytes = buildSliceable({ plates: 1, filaments: 1 });
    const input = writeTmp(bytes.subarray(0, Math.floor(bytes.length / 2)));
    expect(await refusal(input, { items: [0], dx: 1, dy: 1 })).toBe("damaged");
  });

  it("a model part that ends inside a tag, as damaged", async () => {
    const input = handZip(`${handModel("<build></build>")}<item objectid="1"`);
    expect(await refusal(input, { items: [0], dx: 1, dy: 1 })).toBe("damaged");
  });
});

describe("writeMovedCopy refuses (review round 1)", () => {
  const plainModel = () =>
    handModel(`<build><item objectid="1" transform="${moved(1, 1)}"/></build>`);

  it("entries whose stored bytes overlap, as entry, before writing anything", async () => {
    const input = writeTmp(
      overlappingZip([
        { name: MODEL, data: plainModel() },
        { name: "Metadata/blob.bin", data: Buffer.alloc(4096, 7) },
        { name: "Metadata/again.bin", data: "", sameBytesAs: "Metadata/blob.bin" },
      ]),
    );
    expect(await refusal(input, { items: [0], dx: 1, dy: 1 })).toBe("entry");
  });

  it("two entry names that differ only in case, as entry", async () => {
    const input = writeTmp(
      buildZip([
        { name: MODEL, data: plainModel() },
        { name: "Metadata/A.config", data: "a" },
        { name: "metadata/a.CONFIG", data: "b" },
      ]),
    );
    expect(await refusal(input, { items: [0], dx: 1, dy: 1 })).toBe("entry");
  });

  it("two entry names that differ only in a backslash for a slash, as entry", async () => {
    const input = writeTmp(
      buildZip([
        { name: MODEL, data: plainModel() },
        { name: "3D\\3dmodel.model", data: plainModel() },
      ]),
    );
    expect(await refusal(input, { items: [0], dx: 1, dy: 1 })).toBe("entry");
  });

  it("a moved item tag with a namespace prefix, as build; an unmoved one is copied", async () => {
    const model = handModel(
      `<build><item objectid="1" transform="${moved(1, 1)}"/><x:item objectid="1" transform="${moved(2, 2)}"/></build>`,
    );
    expect(await refusal(handZip(model), { items: [1], dx: 1, dy: 1 })).toBe("build");
    const out = outPath();
    await writeMovedCopy(handZip(model), out, { items: [0], dx: 1, dy: 1 });
    expect(existsSync(out)).toBe(true);
  });

  it("a moved item whose transform attribute has a namespace prefix, as build", async () => {
    const input = handZip(
      handModel(`<build><item objectid="1" x:transform="${moved(1, 1)}"/></build>`),
    );
    expect(await refusal(input, { items: [0], dx: 1, dy: 1 })).toBe("build");
  });

  it("moves the plain transform when it comes before a prefixed one", async () => {
    const model = handModel(
      `<build><item objectid="1" transform="${moved(1, 1)}" x:transform="${moved(9, 9)}"/></build>`,
    );
    const out = outPath();
    await writeMovedCopy(handZip(model), out, { items: [0], dx: 1, dy: 1 });
    expect(itemTags((await modelBytes(out)).toString("utf8"))).toEqual([
      `<item objectid="1" transform="1 0 0 0 1 0 0 0 1 2.000000 2.000000 0" x:transform="${moved(9, 9)}"/>`,
    ]);
  });

  it("a shift that is not finite or is over 200,000 mm, as range, before opening anything", async () => {
    const missing = join(mkdtempSync(join(tmpdir(), "platehouse-move-")), "none.3mf");
    for (const [dx, dy] of [
      [Number.POSITIVE_INFINITY, 0],
      [0, Number.NaN],
      [200_000.5, 0],
      [0, -200_000.5],
    ] as const) {
      expect(await refusal(missing, { items: [0], dx, dy }), `${dx}, ${dy}`).toBe("range");
    }
    const at = handZip(
      handModel(`<build><item objectid="1" transform="${moved(-100_000, 100_000)}"/></build>`),
    );
    const out = outPath();
    await writeMovedCopy(at, out, { items: [0], dx: 200_000, dy: -200_000 });
    expect(itemTags((await modelBytes(out)).toString("utf8"))[0]).toContain(
      "100000.000000 -100000.000000 0",
    );
  });

  it("no items to move, as build, before opening anything", async () => {
    const missing = join(mkdtempSync(join(tmpdir(), "platehouse-move-")), "none.3mf");
    expect(await refusal(missing, { items: [], dx: 1, dy: 1 })).toBe("build");
  });
});

describe("the copy's size", () => {
  it("is capped at the input's size plus 64 MiB by default", () => {
    expect(MOVE_COPY_LIMITS.growthBytes).toBe(67_108_864);
  });

  it("a copy over its ceiling is refused mid-write as build, and a copy at it is written", async () => {
    const input = writeTmp(buildSliceable({ plates: 2, filaments: 2 }));
    const shift = { items: [0], dx: 1, dy: 1 };
    const first = outPath();
    await writeMovedCopy(input, first, shift);
    const size = readFileSync(first).length;

    const at = outPath();
    await writeMovedCopyWith(input, at, shift, { outputBytes: size });
    expect(readFileSync(at).length).toBe(size);

    for (const ceiling of [size - 1, Math.floor(size / 2), 100]) {
      const out = outPath();
      let caught: unknown;
      try {
        await writeMovedCopyWith(input, out, shift, { outputBytes: ceiling });
      } catch (err) {
        caught = err;
      }
      expect(caught, String(ceiling)).toBeInstanceOf(MoveCopyError);
      expect((caught as MoveCopyError).problem).toBe("build");
      expect(existsSync(out), String(ceiling)).toBe(false);
    }
  });
});

describe("the copy never needs zip64", () => {
  async function zip64Message(
    input: string,
    ceilings: Parameters<typeof writeMovedCopyWith>[3],
  ): Promise<string> {
    const out = outPath();
    let caught: unknown;
    try {
      await writeMovedCopyWith(input, out, { items: [0], dx: 1, dy: 1 }, ceilings);
    } catch (err) {
      caught = err;
    }
    expect(existsSync(out)).toBe(false);
    expect(caught).toBeInstanceOf(MoveCopyError);
    expect((caught as MoveCopyError).problem).toBe("zip64");
    return (caught as MoveCopyError).message;
  }

  const model = () => handModel(`<build><item objectid="1" transform="${moved(1, 1)}"/></build>`);

  it("more entries than the ceiling", async () => {
    const input = writeTmp(
      buildZip([
        { name: MODEL, data: model() },
        { name: "a", data: "x" },
        { name: "b", data: "x" },
      ]),
    );
    expect(await zip64Message(input, { zip32Entries: 2 })).toMatch(/entries need zip64/);
  });

  it("an entry's offset over the ceiling", async () => {
    const input = writeTmp(
      buildZip([
        { name: "a", data: "x", method: 0 },
        { name: "b", data: "x", method: 0 },
        { name: MODEL, data: model() },
      ]),
    );
    expect(await zip64Message(input, { zip32Bytes: 50 })).toMatch(/offset needs zip64/);
  });

  it("a copied entry's size over the ceiling", async () => {
    const input = writeTmp(
      buildZip([
        { name: "a", data: Buffer.alloc(200, 1), method: 0 },
        { name: MODEL, data: model() },
      ]),
    );
    expect(await zip64Message(input, { zip32Bytes: 100 })).toMatch(/an entry's size needs zip64/);
  });

  it("the model part's size over the ceiling", async () => {
    const text = model();
    const input = writeTmp(buildZip([{ name: MODEL, data: text }]));
    expect(await zip64Message(input, { zip32Bytes: text.length - 10 })).toMatch(
      /model part's size needs zip64/,
    );
  });

  /** The written copy's directory offset and size, from its end record. */
  async function directoryOf(input: string): Promise<{ offset: number; size: number }> {
    const out = outPath();
    await writeMovedCopy(input, out, { items: [0], dx: 1, dy: 1 });
    const copy = readFileSync(out);
    return {
      size: copy.readUInt32LE(copy.length - 10),
      offset: copy.readUInt32LE(copy.length - 6),
    };
  }

  it("the directory's offset over the ceiling", async () => {
    const input = writeTmp(
      buildZip([
        { name: MODEL, data: model() },
        { name: "blob", data: Buffer.alloc(5000, 3), method: 0 },
      ]),
    );
    const { offset } = await directoryOf(input);
    expect(await zip64Message(input, { zip32Bytes: offset - 1 })).toMatch(
      /directory's offset needs zip64/,
    );
  });

  it("the directory's size over the ceiling", async () => {
    const input = writeTmp(
      buildZip([
        { name: MODEL, data: model() },
        ...Array.from({ length: 50 }, (_, i) => ({
          name: `${String(i).padStart(3, "0")}${"n".repeat(200)}`,
          data: "",
          method: 0 as const,
        })),
      ]),
    );
    const { offset, size } = await directoryOf(input);
    expect(size).toBeGreaterThan(offset);
    expect(await zip64Message(input, { zip32Bytes: size - 1 })).toMatch(
      /directory's size needs zip64/,
    );
  });
});

describe("the shifter", () => {
  /** Runs text through a shifter in pieces cut at the given offsets. */
  function shiftInPieces(text: string, cuts: number[], items: number[]): string {
    const shifter = new ItemShifter({ items, dx: 1, dy: 2 });
    let out = "";
    let from = 0;
    for (const cut of [...cuts, text.length]) {
      out += shifter.write(text.slice(from, cut));
      from = cut;
    }
    return out + shifter.end();
  }

  it("gives the same text however a moved item tag is cut", () => {
    const tag = `<item objectid="1" transform="${moved(3, 4)}"/>`;
    const text = handModel(`<build><item objectid="1"/>${tag}</build>`);
    const expected = text.replace(
      tag,
      `<item objectid="1" transform="1 0 0 0 1 0 0 0 1 4.000000 6.000000 0"/>`,
    );
    const at = text.indexOf(tag);
    for (let k = at - 2; k <= at + tag.length + 2; k++) {
      expect(shiftInPieces(text, [k], [1]), `cut at ${k}`).toBe(expected);
    }
    const everyChar = Array.from({ length: text.length - 1 }, (_, i) => i + 1);
    expect(shiftInPieces(text, everyChar, [1])).toBe(expected);
  });
});

describe("cleanup", () => {
  it("keeps the refusal when the copy cannot be removed, with the removal error as its cause", async () => {
    const input = handZip(handModel('<build><item objectid="1"/></build><build></build>'));
    const out = outPath();
    io.failRm = true;
    let caught: unknown;
    try {
      await writeMovedCopy(input, out, { items: [0], dx: 1, dy: 1 });
    } catch (err) {
      caught = err;
    } finally {
      io.failRm = false;
    }
    expect(caught).toBeInstanceOf(MoveCopyError);
    expect((caught as MoveCopyError).problem).toBe("build");
    expect((caught as Error).cause).toMatchObject({ message: "rm failed", code: "EBUSY" });
  });

  it("a write that writes nothing is an error, and the copy is removed", {
    timeout: 5_000,
  }, async () => {
    const input = writeTmp(buildSliceable({ plates: 1, filaments: 1 }));
    const out = outPath();
    io.writeNothing = true;
    let caught: unknown;
    try {
      await writeMovedCopy(input, out, { items: [0], dx: 1, dy: 1 });
    } catch (err) {
      caught = err;
    } finally {
      io.writeNothing = false;
    }
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toMatch(/wrote nothing/);
    expect(existsSync(out)).toBe(false);
  });
});

describe("listEntriesInOrder", () => {
  it("lists every entry in directory order, a repeated name each time", async () => {
    const bytes = buildZip(["c", "a", "b", "a"].map((name, i) => ({ name, data: String(i) })));
    const names = await withZip(writeTmp(bytes), async (zip) =>
      (await listEntriesInOrder(zip)).map((e) => e.fileNameRaw.toString("latin1")),
    );
    expect(names).toEqual(["c", "a", "b", "a"]);
  });

  it("refuses an end record claiming more entries than the ceiling", async () => {
    const bytes = buildZip([{ name: "a", data: "x" }], { entryCount: MAX_ZIP_ENTRIES + 1 });
    await expect(withZip(writeTmp(bytes), (zip) => listEntriesInOrder(zip))).rejects.toThrow(
      new Damaged("too many entries"),
    );
  });

  it("refuses an entry with one extra field past the ceiling", async () => {
    const fields = Buffer.concat(
      Array.from({ length: MAX_EXTRA_FIELDS + 1 }, () => Buffer.from([0xfe, 0xca, 0x00, 0x00])),
    );
    const bytes = buildZip([{ name: "a", data: "x", centralExtra: fields }]);
    await expect(withZip(writeTmp(bytes), (zip) => listEntriesInOrder(zip))).rejects.toThrow(
      new Damaged("too many extra fields"),
    );
  });
});

describe("hostile files never get past the reader and writer", () => {
  /** The limits plate-mesh-hostile.test.ts reads the hostile files under. */
  const LIMITS: Partial<PlateMeshLimits> = {
    meshBytes: 4 * MiB,
    inflateBytes: 8 * MiB,
    work: 50_000_000,
    walkSteps: 20_000_000,
    triangles: 150_000,
    instances: 2_000,
    components: 20_000,
  };
  const cases = FAMILIES.flatMap((family) =>
    [1, 2, 3, 4].map((seed) => [family, seed] as [Family, number]),
  );

  it.each(cases)("%s, seed %i", { timeout: 120_000 }, async (family, seed) => {
    const file = hostile(family, seed);
    const what = `${file.label} (${family} seed ${seed})`;
    const path = writeTmp(file.bytes);

    let footprint: Awaited<ReturnType<typeof readPlateFootprint>> | undefined;
    try {
      footprint = await readPlateFootprint(path, 1, { limits: LIMITS });
    } catch (err) {
      expect(err, what).toBeInstanceOf(PlateMeshError);
    }
    let meshRefused = false;
    try {
      await readPlateMesh(path, 1, { limits: LIMITS });
    } catch (err) {
      expect(err, what).toBeInstanceOf(PlateMeshError);
      meshRefused = true;
    }
    if (meshRefused)
      expect(footprint, `${what}: the mesh was refused, the footprint was not`).toBe(undefined);
    if (footprint === undefined) return;

    const out = outPath();
    try {
      await writeMovedCopy(path, out, { items: footprint.items, dx: -10, dy: -10 });
    } catch (err) {
      expect(err, what).toBeInstanceOf(MoveCopyError);
      expect(existsSync(out), what).toBe(false);
      return;
    }
    await expect(readPlateMesh(out, 1, { limits: LIMITS }), what).resolves.toBeDefined();
  });

  // Most hostile files are refused by the footprint above, so the writer is
  // also run on every one by itself: it copies or refuses, and nothing else.
  it.each(cases)("the writer alone: %s, seed %i", { timeout: 120_000 }, async (family, seed) => {
    const file = hostile(family, seed);
    const what = `${file.label} (${family} seed ${seed})`;
    const out = outPath();
    try {
      await writeMovedCopy(writeTmp(file.bytes), out, { items: [0], dx: -10, dy: -10 });
    } catch (err) {
      expect(err, what).toBeInstanceOf(MoveCopyError);
      expect(existsSync(out), what).toBe(false);
      return;
    }
    expect(existsSync(out), what).toBe(true);
  });
});
