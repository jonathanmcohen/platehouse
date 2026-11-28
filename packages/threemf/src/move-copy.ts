// The moved copy (issue #489): a copy of a .3mf in which the build items that
// place one plate's objects are moved by dx, dy, so a plate laid out for a
// bigger printer can be sliced in the middle of a smaller bed. The input is
// untrusted, and the copy is written by a sandboxed worker, so:
// - every entry but 3D/3dmodel.model is copied as the bytes the archive
//   stores, with its CRC and sizes unchanged, and is never inflated;
// - 3D/3dmodel.model is streamed: inflated, decoded as strict UTF-8,
//   scanned for tags, and written out deflated. Only the transform values
//   of the build items asked for change (m30 and m31); every other
//   character passes through, so its bytes are the same;
// - the build section is capped in bytes and items, and the inflated part
//   under the reader's own inflate limit;
// - zip64, a duplicated entry name, encryption and any method but stored and
//   deflated are refused, and the writer never writes zip64 itself;
// - the copy is created exclusively, and removed on any refusal or error.
//
// Item indices are counted exactly as readPart in plate-mesh.ts counts them,
// so an index from readPlateFootprint names the same <item> here: every
// item start tag (self-closing included) while inside the build, from 0.
import { type FileHandle, open, rm } from "node:fs/promises";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import zlib from "node:zlib";
import type yauzl from "yauzl";
import {
  HandleReader,
  listEntriesInOrder,
  openArchive,
  ownRead,
  unavailableOr,
} from "./archive.js";
import { Damaged } from "./errors.js";
import { PLATE_MESH_LIMITS, transformOf } from "./plate-mesh.js";
import { attrSpan, attrs, type Tag, TagScanner } from "./xml-scan.js";

const MODEL = "3D/3dmodel.model";
/** The largest offset or size a zip without zip64 can hold (0xFFFFFFFF marks zip64). */
const MAX_ZIP32 = 0xfffffffe;
/** The most entries a zip without zip64 can hold (0xFFFF marks zip64). */
const MAX_ZIP32_ENTRIES = 0xfffe;
/** The furthest a moved position may be from the origin, in mm. */
const MAX_POSITION = 100_000;
const ZIP64_EXTRA_FIELD = 0x0001;
const ZIP64_LOCATOR = 0x07064b50;
const END_RECORD = 0x06054b50;
const END_RECORD_BYTES = 22;
const ZIP64_LOCATOR_BYTES = 20;
/** Bit 3 of the flags: sizes and CRC in a data descriptor after the data. */
const DATA_DESCRIPTOR_FLAG = 0x0008;

/** Why a moved copy was not written. */
export type MoveCopyProblem = "zip64" | "entry" | "build" | "encoding" | "range" | "damaged";

export class MoveCopyError extends Error {
  readonly problem: MoveCopyProblem;

  constructor(problem: MoveCopyProblem, detail: string) {
    super(detail);
    this.name = "MoveCopyError";
    this.problem = problem;
  }
}

export const MOVE_COPY_LIMITS = Object.freeze({
  /** UTF-8 bytes of the build section, from <build to the end of </build>. */
  buildBytes: 1024 * 1024,
  /** Item start tags in the build section. */
  buildItems: PLATE_MESH_LIMITS.components,
});

/**
 * Writes output, a copy of input with the build items numbered in
 * shift.items (as PlateFootprint.items) moved by dx, dy mm. Throws
 * MoveCopyError for every refusal and ReadUnavailable when input cannot be
 * read right now, after removing output. output must not exist: it is
 * created exclusively, and an existing file is left as it is.
 */
export async function writeMovedCopy(
  input: string,
  output: string,
  shift: { items: readonly number[]; dx: number; dy: number },
): Promise<void> {
  let source: FileHandle;
  try {
    source = await open(input, "r");
  } catch (err) {
    throw unavailableOr(err);
  }
  let target: FileHandle;
  try {
    target = await open(output, "wx");
  } catch (err) {
    await source.close().catch(() => undefined);
    throw err;
  }
  let failure: { err: unknown } | null = null;
  try {
    await writeCopy(source, target, shift);
  } catch (err) {
    failure = { err };
  }
  await source.close().catch(() => undefined);
  try {
    await target.close();
  } catch (err) {
    failure ??= { err };
  }
  if (failure !== null) {
    await rm(output, { force: true });
    throw failure.err instanceof Damaged
      ? new MoveCopyError("damaged", failure.err.message)
      : failure.err;
  }
}

async function writeCopy(
  source: FileHandle,
  target: FileHandle,
  shift: { items: readonly number[]; dx: number; dy: number },
): Promise<void> {
  let size: number;
  try {
    ({ size } = await source.stat());
  } catch (err) {
    throw unavailableOr(err);
  }
  const zip = await openArchive(new HandleReader(source), size);
  try {
    if (await hasZip64Locator(source, size)) {
      throw new MoveCopyError("zip64", "the archive has a zip64 end record");
    }
    const entries = await ownRead(() => listEntriesInOrder(zip));
    checkEntries(entries);
    const model = entries.find((e) => e.fileNameRaw.toString("latin1") === MODEL);
    if (model === undefined) throw new MoveCopyError("build", `the file has no ${MODEL}`);
    const writer = new ZipWriter(target);
    for (const entry of entries) {
      if (entry === model) {
        const shifter = new ItemShifter(shift);
        await writer.rewritten(entry, modelText(zip, entry, shifter));
      } else {
        await writer.copied(zip, entry);
      }
    }
    await writer.finish();
  } finally {
    zip.close();
  }
}

/**
 * Whether a zip64 end locator sits right before the end record the zip
 * reader used. The end record is found as the zip reader finds it, over the
 * same bytes: the last end record signature in the file's last 20 + 22 +
 * 65,535 bytes.
 */
async function hasZip64Locator(source: FileHandle, size: number): Promise<boolean> {
  const length = Math.min(ZIP64_LOCATOR_BYTES + END_RECORD_BYTES + 0xffff, size);
  const tail = Buffer.alloc(length);
  let read = 0;
  try {
    while (read < length) {
      const { bytesRead } = await source.read(tail, read, length - read, size - length + read);
      if (bytesRead === 0) break;
      read += bytesRead;
    }
  } catch (err) {
    throw unavailableOr(err);
  }
  if (read < length) throw new Damaged("the archive changed while it was read");
  for (let i = length - END_RECORD_BYTES; i >= 0; i--) {
    if (tail.readUInt32LE(i) !== END_RECORD) continue;
    const at = i - ZIP64_LOCATOR_BYTES;
    return at >= 0 && tail.readUInt32LE(at) === ZIP64_LOCATOR;
  }
  throw new Damaged("no end record");
}

/** Refuses what the copy cannot carry: duplicates, zip64, encryption, other methods. */
function checkEntries(entries: yauzl.Entry[]): void {
  if (entries.length > MAX_ZIP32_ENTRIES) {
    throw new MoveCopyError("zip64", `${entries.length} entries need zip64`);
  }
  const names = new Set<string>();
  for (const entry of entries) {
    const name = entry.fileNameRaw.toString("latin1");
    if (names.has(name)) throw new MoveCopyError("entry", "an entry name is repeated");
    names.add(name);
    if (entry.extraFields.some((f) => f.id === ZIP64_EXTRA_FIELD)) {
      throw new MoveCopyError("zip64", "an entry has a zip64 extra field");
    }
    if (entry.isEncrypted()) throw new MoveCopyError("entry", "an entry is encrypted");
    if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
      throw new MoveCopyError("entry", `an entry uses method ${entry.compressionMethod}`);
    }
  }
}

function openStream(
  zip: yauzl.ZipFile,
  entry: yauzl.Entry,
  options: yauzl.ZipFileOptions,
): Promise<Readable> {
  return new Promise((resolve, reject) => {
    zip.openReadStream(entry, options, (err, stream) => (err ? reject(err) : resolve(stream)));
  });
}

/**
 * Each chunk of a stream the zip reader made, closing it after. Only pulling
 * a chunk is a read of the file, classified as one; the caller's handling of
 * the chunk is not.
 */
async function* chunksOf(
  zip: yauzl.ZipFile,
  entry: yauzl.Entry,
  options: yauzl.ZipFileOptions,
): AsyncGenerator<Buffer> {
  const stream = await ownRead(() => openStream(zip, entry, options));
  const chunks = (stream as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  try {
    for (;;) {
      const next = await ownRead(() => chunks.next());
      if (next.done) return;
      yield next.value;
    }
  } finally {
    stream.on("error", () => undefined);
    stream.destroy();
  }
}

/**
 * The model part's new UTF-8 bytes: inflated (within the reader's inflate
 * limit), decoded strictly, run through the shifter and encoded again.
 */
async function* modelText(
  zip: yauzl.ZipFile,
  entry: yauzl.Entry,
  shifter: ItemShifter,
): AsyncGenerator<Buffer> {
  // ignoreBOM keeps a leading byte order mark as text, so it is written back.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const decode = (chunk?: Buffer): string => {
    try {
      return chunk === undefined ? decoder.decode() : decoder.decode(chunk, { stream: true });
    } catch {
      throw new MoveCopyError("encoding", `${MODEL} is not UTF-8`);
    }
  };
  let inflated = 0;
  for await (const chunk of chunksOf(zip, entry, {})) {
    inflated += chunk.length;
    if (inflated > PLATE_MESH_LIMITS.inflateBytes) {
      throw new Damaged(`entry over ${PLATE_MESH_LIMITS.inflateBytes} bytes`);
    }
    const text = shifter.write(decode(chunk));
    if (text !== "") yield Buffer.from(text, "utf8");
  }
  const text = shifter.write(decode()) + shifter.end();
  if (text !== "") yield Buffer.from(text, "utf8");
}

/**
 * Takes the model part's text as it is decoded and hands back the text to
 * write: the same text, with the transform of each build item asked for
 * moved. Text is handed back only up to the scanner's settled offset, or a
 * tag's start or end, so it is never cut inside a tag or a surrogate pair.
 */
class ItemShifter {
  private readonly scanner: TagScanner;
  private readonly wanted: ReadonlySet<number>;
  private readonly shifted = new Set<number>();
  private readonly dx: number;
  private readonly dy: number;
  /** Text not handed back yet, from offset base of everything written. */
  private text = "";
  private base = 0;
  /** Where in text the next character to hand back is. */
  private cursor = 0;
  private out: string[] = [];
  private build: "before" | "inside" | "after" = "before";
  private buildBytes = 0;
  private items = 0;

  constructor(shift: { items: readonly number[]; dx: number; dy: number }) {
    this.wanted = new Set(shift.items);
    this.dx = shift.dx;
    this.dy = shift.dy;
    this.scanner = new TagScanner((tag) => this.onTag(tag));
  }

  write(text: string): string {
    this.text = this.cursor === 0 ? this.text + text : this.text.slice(this.cursor) + text;
    this.base += this.cursor;
    this.cursor = 0;
    this.scanner.writeText(text);
    this.pass(this.scanner.settled);
    return this.take();
  }

  /** The rest of the text, once all of it is written. */
  end(): string {
    this.scanner.end();
    this.pass(this.scanner.settled);
    for (const index of this.wanted) {
      if (!this.shifted.has(index)) {
        throw new MoveCopyError("build", `the file has no build item ${index}`);
      }
    }
    return this.take();
  }

  private take(): string {
    const text = this.out.join("");
    this.out = [];
    return text;
  }

  /** Hands back the text up to offset upTo unchanged. */
  private pass(upTo: number): void {
    const to = upTo - this.base;
    if (to <= this.cursor) return;
    const piece = this.text.slice(this.cursor, to);
    this.count(piece);
    this.out.push(piece);
    this.cursor = to;
  }

  /** Charges text of the build section against its byte limit. */
  private count(piece: string): void {
    if (this.build !== "inside") return;
    this.buildBytes += Buffer.byteLength(piece, "utf8");
    if (this.buildBytes > MOVE_COPY_LIMITS.buildBytes) {
      throw new MoveCopyError(
        "build",
        `the build section is over ${MOVE_COPY_LIMITS.buildBytes} bytes`,
      );
    }
  }

  private onTag(tag: Tag): void {
    if (tag.name === "build" && !tag.closing) {
      if (this.build !== "before")
        throw new MoveCopyError("build", "the file has a second <build>");
      this.pass(tag.start);
      this.build = "inside";
      if (tag.selfClosing) {
        this.pass(tag.end);
        this.build = "after";
      }
      return;
    }
    if (this.build !== "inside") return;
    if (tag.name === "build") {
      this.pass(tag.end);
      this.build = "after";
      return;
    }
    if (tag.name !== "item" || tag.closing) return;
    const index = this.items++;
    if (this.items > MOVE_COPY_LIMITS.buildItems) {
      throw new MoveCopyError("build", `the build has over ${MOVE_COPY_LIMITS.buildItems} items`);
    }
    if (!this.wanted.has(index)) return;
    this.pass(tag.start);
    const length = tag.end - tag.start;
    const original = this.text.slice(this.cursor, this.cursor + length);
    this.count(original);
    this.out.push(this.moved(tag, original, index));
    this.cursor += length;
    this.shifted.add(index);
  }

  /** The item tag's text with its transform moved. original is the tag's text, < to >. */
  private moved(tag: Tag, original: string, index: number): string {
    const value = attrs(tag.raw).get("transform");
    const t = transformOf(value);
    if (t === null) {
      throw new MoveCopyError("build", `build item ${index}'s transform does not parse`);
    }
    const x = (t[9] as number) + this.dx;
    const y = (t[10] as number) + this.dy;
    if (!inRange(x) || !inRange(y)) {
      throw new MoveCopyError("range", `build item ${index} would be moved out of range`);
    }
    // raw starts one character into the tag, after its <.
    if (value === undefined) {
      const nameEnd = 1 + (/^[^\s/>]+/.exec(tag.raw)?.[0].length ?? 0);
      const transform = ` transform="1 0 0 0 1 0 0 0 1 ${x.toFixed(6)} ${y.toFixed(6)} 0"`;
      return original.slice(0, nameEnd) + transform + original.slice(nameEnd);
    }
    const span = attrSpan(tag.raw, "transform");
    if (span === null) throw new Error("attrs and attrSpan disagree on a transform");
    const tokens = value.trim().split(/\s+/);
    tokens[9] = x.toFixed(6);
    tokens[10] = y.toFixed(6);
    return original.slice(0, 1 + span.start) + tokens.join(" ") + original.slice(1 + span.end);
  }
}

function inRange(v: number): boolean {
  return Number.isFinite(v) && Math.abs(v) <= MAX_POSITION;
}

/** What a local header and a central record share. */
interface Header {
  versionMadeBy: number;
  versionNeeded: number;
  flags: number;
  method: number;
  time: number;
  date: number;
  crc: number;
  compressedSize: number;
  uncompressedSize: number;
  name: Buffer;
  internalAttributes: number;
  externalAttributes: number;
  offset: number;
}

function localHeader(h: Header): Buffer {
  const b = Buffer.alloc(30 + h.name.length);
  b.writeUInt32LE(0x04034b50, 0);
  b.writeUInt16LE(h.versionNeeded, 4);
  b.writeUInt16LE(h.flags, 6);
  b.writeUInt16LE(h.method, 8);
  b.writeUInt16LE(h.time, 10);
  b.writeUInt16LE(h.date, 12);
  b.writeUInt32LE(h.crc, 14);
  b.writeUInt32LE(h.compressedSize, 18);
  b.writeUInt32LE(h.uncompressedSize, 22);
  b.writeUInt16LE(h.name.length, 26);
  b.writeUInt16LE(0, 28);
  h.name.copy(b, 30);
  return b;
}

function centralRecord(h: Header): Buffer {
  const b = Buffer.alloc(46 + h.name.length);
  b.writeUInt32LE(0x02014b50, 0);
  b.writeUInt16LE(h.versionMadeBy, 4);
  b.writeUInt16LE(h.versionNeeded, 6);
  b.writeUInt16LE(h.flags, 8);
  b.writeUInt16LE(h.method, 10);
  b.writeUInt16LE(h.time, 12);
  b.writeUInt16LE(h.date, 14);
  b.writeUInt32LE(h.crc, 16);
  b.writeUInt32LE(h.compressedSize, 20);
  b.writeUInt32LE(h.uncompressedSize, 24);
  b.writeUInt16LE(h.name.length, 28);
  b.writeUInt16LE(0, 30);
  b.writeUInt16LE(0, 32);
  b.writeUInt16LE(0, 34);
  b.writeUInt16LE(h.internalAttributes, 36);
  b.writeUInt32LE(h.externalAttributes, 38);
  b.writeUInt32LE(h.offset, 42);
  h.name.copy(b, 46);
  return b;
}

/** The header an entry is copied under: its central record's values, at offset. */
function headerOf(entry: yauzl.Entry, offset: number): Header {
  return {
    versionMadeBy: entry.versionMadeBy,
    versionNeeded: entry.versionNeededToExtract,
    flags: entry.generalPurposeBitFlag & ~DATA_DESCRIPTOR_FLAG,
    method: entry.compressionMethod,
    time: entry.lastModFileTime,
    date: entry.lastModFileDate,
    crc: entry.crc32,
    compressedSize: entry.compressedSize,
    uncompressedSize: entry.uncompressedSize,
    name: entry.fileNameRaw,
    internalAttributes: entry.internalFileAttributes,
    externalAttributes: entry.externalFileAttributes,
    offset,
  };
}

function zip32(value: number, what: string): void {
  if (value > MAX_ZIP32) throw new MoveCopyError("zip64", `${what} needs zip64`);
}

/** Writes the copy's entries one after another, then its directory and end record. */
class ZipWriter {
  private readonly handle: FileHandle;
  private position = 0;
  private readonly records: Buffer[] = [];

  constructor(handle: FileHandle) {
    this.handle = handle;
  }

  private async put(buf: Buffer): Promise<void> {
    let done = 0;
    while (done < buf.length) {
      const { bytesWritten } = await this.handle.write(
        buf,
        done,
        buf.length - done,
        this.position + done,
      );
      done += bytesWritten;
    }
    this.position += buf.length;
  }

  /** An entry copied as the bytes the archive stores: exactly compressedSize of them. */
  async copied(zip: yauzl.ZipFile, entry: yauzl.Entry): Promise<void> {
    const header = headerOf(entry, this.position);
    zip32(header.offset, "an entry's offset");
    zip32(header.compressedSize, "an entry's size");
    zip32(header.uncompressedSize, "an entry's size");
    await this.put(localHeader(header));
    let copied = 0;
    for await (const chunk of chunksOf(zip, entry, { decodeFileData: false })) {
      copied += chunk.length;
      if (copied > entry.compressedSize) throw new Damaged("an entry is longer than it says");
      await this.put(chunk);
    }
    if (copied !== entry.compressedSize) throw new Damaged("an entry is shorter than it says");
    this.records.push(centralRecord(header));
  }

  /**
   * An entry written deflated from text: its local header first with no CRC
   * or sizes, then the data, then the CRC and sizes written into the header.
   */
  async rewritten(entry: yauzl.Entry, text: AsyncIterable<Buffer>): Promise<void> {
    const header = headerOf(entry, this.position);
    zip32(header.offset, "an entry's offset");
    header.method = 8;
    // Deflate needs version 2.0 to extract.
    header.versionNeeded = Math.max(header.versionNeeded, 20);
    header.crc = 0;
    header.compressedSize = 0;
    header.uncompressedSize = 0;
    await this.put(localHeader(header));
    const start = this.position;
    let crc = 0;
    let size = 0;
    await pipeline(
      async function* (): AsyncGenerator<Buffer> {
        for await (const chunk of text) {
          crc = zlib.crc32(chunk, crc);
          size += chunk.length;
          yield chunk;
        }
      },
      zlib.createDeflateRaw(),
      async (deflated: AsyncIterable<Buffer>) => {
        for await (const chunk of deflated) await this.put(chunk);
      },
    );
    header.crc = crc;
    header.compressedSize = this.position - start;
    header.uncompressedSize = size;
    zip32(header.compressedSize, "the model part's size");
    zip32(header.uncompressedSize, "the model part's size");
    const sizes = Buffer.alloc(12);
    sizes.writeUInt32LE(header.crc, 0);
    sizes.writeUInt32LE(header.compressedSize, 4);
    sizes.writeUInt32LE(header.uncompressedSize, 8);
    const { bytesWritten } = await this.handle.write(sizes, 0, 12, header.offset + 14);
    if (bytesWritten !== 12) throw new Error("the model part's sizes were not written");
    this.records.push(centralRecord(header));
  }

  /** The central directory and the end record, with no comment. */
  async finish(): Promise<void> {
    const offset = this.position;
    zip32(offset, "the directory's offset");
    for (const record of this.records) await this.put(record);
    const size = this.position - offset;
    zip32(size, "the directory's size");
    if (this.records.length > MAX_ZIP32_ENTRIES) {
      throw new MoveCopyError("zip64", `${this.records.length} entries need zip64`);
    }
    const end = Buffer.alloc(END_RECORD_BYTES);
    end.writeUInt32LE(END_RECORD, 0);
    end.writeUInt16LE(this.records.length, 8);
    end.writeUInt16LE(this.records.length, 10);
    end.writeUInt32LE(size, 12);
    end.writeUInt32LE(offset, 16);
    await this.put(end);
  }
}
