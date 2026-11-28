// A printer's bed as the slicer reads it from a flattened machine preset:
// Bambu's "XxY" points, the rectangle they make, and the excluded corner.
// Shared by the profile loader and the move worker so both parse points the
// same way. Imports nothing from the slicer.

/** The largest coordinate read from a file or profile, in mm (100 m). */
export const MAX_COORD_MM = 100_000;

export interface BedRect {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

export interface LoadedBed {
  rect: BedRect | null;
  exclude: BedRect | null;
}

type Point = { x: number; y: number };

// Bambu's "256x0" form. No exponent is accepted at all.
const POINT = /^(-?\d+(?:\.\d+)?)x(-?\d+(?:\.\d+)?)$/;

/** Points in Bambu's "XxY" form; null unless every value is a string point within ±MAX_COORD_MM. */
export function parsePoints(values: unknown): Point[] | null {
  if (!Array.isArray(values)) return null;
  const points: Point[] = [];
  for (const value of values) {
    const match = typeof value === "string" ? POINT.exec(value) : null;
    if (!match) return null;
    const x = Number(match[1]);
    const y = Number(match[2]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    if (Math.abs(x) > MAX_COORD_MM || Math.abs(y) > MAX_COORD_MM) return null;
    points.push({ x, y });
  }
  return points;
}

/** The rectangle four points are the corners of, axis-aligned, with positive width and depth; else null. */
export function rectOf(points: ReadonlyArray<Point>): BedRect | null {
  if (points.length !== 4) return null;
  const xs = [...new Set(points.map((p) => p.x))];
  const ys = [...new Set(points.map((p) => p.y))];
  if (xs.length !== 2 || ys.length !== 2) return null;
  const [minX, maxX] = [Math.min(...xs), Math.max(...xs)];
  const [minY, maxY] = [Math.min(...ys), Math.max(...ys)];
  for (const x of [minX, maxX]) {
    for (const y of [minY, maxY]) {
      if (points.filter((p) => p.x === x && p.y === y).length !== 1) return null;
    }
  }
  return { minX, minY, maxX, maxY };
}

/** The bounding box of 3 or more points with positive width and depth; else null. */
export function boxOf(points: ReadonlyArray<Point>): BedRect | null {
  if (points.length < 3) return null;
  // Plain loops: spreading a long list into Math.min overflows the stack, and
  // the points can come from an uploaded file.
  const box = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const p of points) {
    if (p.x < box.minX) box.minX = p.x;
    if (p.x > box.maxX) box.maxX = p.x;
    if (p.y < box.minY) box.minY = p.y;
    if (p.y > box.maxY) box.maxY = p.y;
  }
  return box.maxX > box.minX && box.maxY > box.minY ? box : null;
}

/** A flattened machine preset's bed (Calls); a non-object gives { rect: null, exclude: null }. */
export function loadedBed(machine: unknown): LoadedBed {
  const none: LoadedBed = { rect: null, exclude: null };
  if (typeof machine !== "object" || machine === null || Array.isArray(machine)) return none;
  const preset = machine as Record<string, unknown>;
  const area = parsePoints(preset.printable_area);
  if (area === null) return none;
  const rect = rectOf(area);
  if (rect === null) return none;
  // Bambu writes ["0x0"] for no excluded area; fewer than 3 points is none.
  const excluded = preset.bed_exclude_area;
  if (excluded === undefined) return { rect, exclude: null };
  const points = parsePoints(excluded);
  if (points === null) return none;
  return { rect, exclude: boxOf(points) };
}
