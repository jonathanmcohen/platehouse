// The plate mover: when a plate's objects are laid out for a different bed,
// the slicer moves them to the middle of this printer's bed before slicing.
// The server never reads the untrusted .3mf for this itself. It runs this
// file as `node move.js <input> <outDir> <plate> <bedJson>`, a worker under
// prlimit and landrun with the move rules (sandbox.ts): it may read the app
// and the one input file and write only its own folder (the job's move
// folder). The worker decides from the plate's footprint (decideMove), then
// writes a moved copy (moved.3mf) and its answer (result.json) there. It
// exits 0 with the answer written, 2 for bad arguments, or 1 with the reason
// on stderr. The server reads result.json with readOutputFile, as it reads
// Orca's, and checks it again (moveResult): the worker's folder is one the
// worker's code can change.
//
// The decision is geometry only and works from numbers read from the file,
// so every number is checked as finite and within the range before it is
// used. Several objects are not packed: the plate's
// objects move together, by one shift, and are refused when together they
// do not fit.
import { realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MoveCopyError,
  PLATE_MESH_LIMITS,
  type PlateFootprint,
  PlateMeshError,
  type PlateMeshLimits,
  readPlateFootprint,
  writeMovedCopy,
} from "@platehouse/threemf";
import { z } from "zod";
import { type BedRect, boxOf, type LoadedBed, MAX_COORD_MM, parsePoints } from "./bed.js";
import {
  ledInMessage,
  oomFirst,
  prlimitCommand,
  readOutputFile,
  runGroup,
  type SandboxConfig,
  sandboxPaths,
  sandboxRules,
} from "./sandbox.js";

/** What the worker itself can answer when it does not move a plate. */
export const WORKER_REASONS = [
  "too_wide",
  "too_deep",
  "excluded_area",
  "no_origin",
  "already_centred",
  "out_of_range",
  "unreadable",
] as const;

/** Why a plate was not moved: the worker's reasons, and the ones the server answers itself. */
export type NotMovedReason =
  | (typeof WORKER_REASONS)[number]
  | "bed_shape"
  | "no_space"
  | "sandbox_off"
  | "failed";

/** The sentence for each reason, put after the too-big detail. */
export const NOT_MOVED: Readonly<Record<NotMovedReason, string>> = Object.freeze({
  too_wide: "The plate was not moved: its objects together are wider than this bed.",
  too_deep: "The plate was not moved: its objects together are deeper than this bed.",
  excluded_area:
    "The plate was not moved: in the middle of this bed its objects would cross an area the printer cannot print on.",
  no_origin:
    "The plate was not moved: the file does not say the size of the bed it was laid out for.",
  already_centred: "The plate was not moved: its objects are already in the middle of this bed.",
  out_of_range: "The plate was not moved: a position in the file is out of range.",
  unreadable: "The plate was not moved: it could not be read within the limits for moving a plate.",
  bed_shape: "The plate was not moved: this printer's bed is not a rectangle.",
  no_space: "The plate was not moved: the slicer does not have room for a moved copy.",
  sandbox_off: "The plate was not moved: the slicer's sandbox is off.",
  failed: "The plate was not moved: the move could not be completed.",
});

/** For a run that was moved and was still refused. */
export const MOVED_STILL_REFUSED = "Moved to the middle of this bed, the plate was still refused.";

export type MoveResult =
  | { moved: true; dx: number; dy: number }
  | { moved: false; why: (typeof WORKER_REASONS)[number] };

/** A shift is at most from one edge of the range to the other. */
const shift = z
  .number()
  .min(-2 * MAX_COORD_MM)
  .max(2 * MAX_COORD_MM);

/** The worker's answer, read back by the server: strict, so nothing else gets through. */
export const moveResult: z.ZodType<MoveResult> = z.discriminatedUnion("moved", [
  z.strictObject({ moved: z.literal(true), dx: shift, dy: shift }),
  z.strictObject({ moved: z.literal(false), why: z.enum(WORKER_REASONS) }),
]);

export type MoveDecision =
  | { move: true; dx: number; dy: number }
  | { move: false; why: (typeof WORKER_REASONS)[number] };

/** The most plates a project can have (the 3MF reader's own limit). */
const MAX_PLATES = 128;
/** A shift under this in both axes is no move, in mm. */
const CENTRED_MM = 0.001;
/** Bambu Studio lays plates out with this gap, as a fraction of the bed. */
const PLATE_GAP = 1.2;

const inRange = (n: number): boolean => Number.isFinite(n) && Math.abs(n) <= MAX_COORD_MM;

/**
 * Where plate `plate` (1-based) of `plates` sits in the file's world, from
 * the saved printable_area's width and depth: plate 1 at the origin, the
 * rest in a grid with as many columns as the plater makes. Row 0 gives +0,
 * not -0.
 */
export function plateOriginOf(
  plate: number,
  plates: number,
  saved: BedRect,
): { x: number; y: number } {
  const root = Math.sqrt(plates);
  const rounded = Math.round(root);
  const cols = root > rounded ? rounded + 1 : rounded;
  const row = Math.floor((plate - 1) / cols);
  const col = (plate - 1) % cols;
  return {
    x: col * (saved.maxX - saved.minX) * PLATE_GAP,
    y: row === 0 ? 0 : -row * (saved.maxY - saved.minY) * PLATE_GAP,
  };
}

/** Whether two rectangles overlap on an open interval in both axes (touching edges do not). */
function overlaps(a: BedRect, b: BedRect): boolean {
  return a.minX < b.maxX && a.maxX > b.minX && a.minY < b.maxY && a.maxY > b.minY;
}

/** Whether, and by how much, to move a plate's objects to the middle of `bed`. */
export function decideMove(
  fp: PlateFootprint,
  plate: number,
  bed: BedRect,
  exclude: BedRect | null,
): MoveDecision {
  const { minX, minY, maxX, maxY } = fp.box;
  if (
    ![minX, minY, maxX, maxY].every(inRange) ||
    !Number.isInteger(fp.plates) ||
    fp.plates < 1 ||
    fp.plates > MAX_PLATES ||
    !Number.isInteger(plate) ||
    plate < 1 ||
    plate > fp.plates
  ) {
    return { move: false, why: "out_of_range" };
  }
  const w = maxX - minX;
  const d = maxY - minY;
  if (w > bed.maxX - bed.minX) return { move: false, why: "too_wide" };
  if (d > bed.maxY - bed.minY) return { move: false, why: "too_deep" };
  let origin = { x: 0, y: 0 };
  if (plate > 1) {
    const saved = boxOf(parsePoints(fp.printableArea) ?? []);
    if (saved === null) return { move: false, why: "no_origin" };
    origin = plateOriginOf(plate, fp.plates, saved);
  }
  const cx = (bed.minX + bed.maxX) / 2;
  const cy = (bed.minY + bed.maxY) / 2;
  const dx = origin.x + cx - (minX + maxX) / 2;
  const dy = origin.y + cy - (minY + maxY) / 2;
  if (Math.abs(dx) < CENTRED_MM && Math.abs(dy) < CENTRED_MM) {
    return { move: false, why: "already_centred" };
  }
  const centred: BedRect = {
    minX: cx - w / 2,
    maxX: cx + w / 2,
    minY: cy - d / 2,
    maxY: cy + d / 2,
  };
  if (exclude !== null && overlaps(centred, exclude)) {
    return { move: false, why: "excluded_area" };
  }
  return { move: true, dx, dy };
}

/** The moved copy, and the worker's answer, in the folder the worker may write. */
export const MOVE_COPY_FILE = "moved.3mf";
export const MOVE_RESULT_FILE = "result.json";
/** The most of result.json the server reads: its answer is a few dozen bytes. */
export const MOVE_RESULT_MAX_BYTES = 64 * 1024;

/**
 * The worker's whole job: read plate `plate`'s footprint, decide, write the
 * moved copy if it moves, then write result.json (never over one that is
 * there: that throws). A file that cannot be read within the limits, or
 * moved safely, is an answer, not an error.
 */
export async function moveFile(opts: {
  input: string;
  outDir: string;
  plate: number;
  bed: LoadedBed;
  limits?: Partial<PlateMeshLimits>;
}): Promise<MoveResult> {
  const { rect, exclude } = opts.bed;
  if (rect === null) throw new Error("the move worker needs a bed that is a rectangle");
  const result = await decideAndCopy(opts, rect, exclude);
  writeFileSync(join(opts.outDir, MOVE_RESULT_FILE), JSON.stringify(result), { flag: "wx" });
  return result;
}

async function decideAndCopy(
  opts: { input: string; outDir: string; plate: number; limits?: Partial<PlateMeshLimits> },
  rect: BedRect,
  exclude: BedRect | null,
): Promise<MoveResult> {
  let fp: PlateFootprint;
  try {
    fp = await readPlateFootprint(opts.input, opts.plate, {
      ...(opts.limits ? { limits: opts.limits } : {}),
    });
  } catch (err) {
    if (err instanceof PlateMeshError) return { moved: false, why: "unreadable" };
    throw err;
  }
  const decision = decideMove(fp, opts.plate, rect, exclude);
  if (!decision.move) return { moved: false, why: decision.why };
  try {
    await writeMovedCopy(opts.input, join(opts.outDir, MOVE_COPY_FILE), {
      items: fp.items,
      dx: decision.dx,
      dy: decision.dy,
    });
  } catch (err) {
    if (err instanceof MoveCopyError) {
      return { moved: false, why: err.problem === "range" ? "out_of_range" : "unreadable" };
    }
    throw err;
  }
  return { moved: true, dx: decision.dx, dy: decision.dy };
}

export interface MoveWorkerOptions extends SandboxConfig {
  /** The worker module, run with this Node (normally dist/src/move.js). */
  worker: string;
  /** The one file the worker reads: the job's move-input.3mf, kept outside Orca's folder. */
  input: string;
  plate: number;
  bed: LoadedBed;
  timeoutMs: number;
  /** The worker's file-size limit: the input's size plus its margin (prlimitArgs). */
  fileSizeBytes: number;
}

export type MoveRun =
  | { kind: "result"; result: MoveResult }
  | { kind: "timedOut" }
  | { kind: "failed"; detail: string };

/**
 * Runs the worker in the job's move folder `moveDir`, the way runStepWorker
 * runs the STEP worker: choom, then prlimit with the move limits, then
 * landrun with the move rules, then this Node. landrun always runs; there is
 * no unsandboxed move. The server reads the answer from result.json with
 * readOutputFile, never through a link and never past MOVE_RESULT_MAX_BYTES,
 * and checks its shape; the moved copy is the caller's to open the same way.
 */
export async function runMoveWorker(
  opts: MoveWorkerOptions,
  moveDir: string,
  track?: (kill: (() => void) | null) => void,
): Promise<MoveRun> {
  const rules = sandboxRules("move", { ...sandboxPaths(opts, moveDir), input: opts.input });
  const command = [
    process.execPath,
    opts.worker,
    opts.input,
    moveDir,
    String(opts.plate),
    JSON.stringify(opts.bed),
  ];
  const { bin, args } = oomFirst(
    opts,
    prlimitCommand({
      program: "move",
      timeoutSeconds: Math.ceil(opts.timeoutMs / 1000),
      fileSizeBytes: opts.fileSizeBytes,
      landrun: { bin: opts.landrunBin, rules },
      command,
    }),
  );
  const run = await runGroup(bin, args, {
    cwd: moveDir,
    env: rules.env,
    timeoutMs: opts.timeoutMs,
    ...(track ? { track } : {}),
  });
  if (run.timedOut) return { kind: "timedOut" };
  if (run.code === 0) {
    const read = readOutputFile(join(moveDir, MOVE_RESULT_FILE), MOVE_RESULT_MAX_BYTES);
    if (!read.ok) {
      return { kind: "failed", detail: "The plate mover's answer could not be read." };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.bytes.toString("utf8"));
    } catch {
      return { kind: "failed", detail: "The plate mover's answer was not valid." };
    }
    const result = moveResult.safeParse(parsed);
    if (!result.success) {
      return { kind: "failed", detail: "The plate mover's answer was not valid." };
    }
    return { kind: "result", result: result.data };
  }
  return {
    kind: "failed",
    detail:
      ledInMessage("The plate mover said: ", run.stderrTail) ||
      `The plate mover exited with ${run.signal ?? run.code}.`,
  };
}

const point = z.number().min(-MAX_COORD_MM).max(MAX_COORD_MM);
const rectSchema = z.strictObject({ minX: point, minY: point, maxX: point, maxY: point });
/** The bed the server passes the worker: a rectangle, and the excluded corner if any. */
const workerBed = z.strictObject({ rect: rectSchema, exclude: rectSchema.nullable() });

function isMain(): boolean {
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(argv1);
  } catch {
    return false;
  }
}

if (isMain()) {
  const [input, outDir, plateText, bedText] = process.argv.slice(2);
  let bed: z.infer<typeof workerBed> | null = null;
  try {
    const parsed = workerBed.safeParse(JSON.parse(bedText ?? ""));
    if (parsed.success) bed = parsed.data;
  } catch {
    // not JSON: bed stays null
  }
  if (!input || !outDir || !plateText || !/^[1-9]\d{0,2}$/.test(plateText) || bed === null) {
    process.stderr.write("usage: move.js <input.3mf> <outDir> <plate 1-999> <bedJson>\n");
    process.exit(2);
  }
  moveFile({
    input,
    outDir,
    plate: Number(plateText),
    bed,
    limits: PLATE_MESH_LIMITS,
  }).then(
    () => process.exit(0),
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
