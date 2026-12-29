import { describe, expect, test } from "vitest";
import { boxOf, loadedBed, MAX_COORD_MM, parsePoints, rectOf } from "../src/bed.js";

const square = [
  { x: 0, y: 0 },
  { x: 256, y: 0 },
  { x: 256, y: 256 },
  { x: 0, y: 256 },
];
const SQUARE_RECT = { minX: 0, minY: 0, maxX: 256, maxY: 256 };

describe("parsePoints", () => {
  test("reads Bambu's XxY form", () => {
    expect(parsePoints(["0x0", "256x0"])).toEqual([
      { x: 0, y: 0 },
      { x: 256, y: 0 },
    ]);
  });
  test("accepts negative and fractional values", () => {
    expect(parsePoints(["-5x-5"])).toEqual([{ x: -5, y: -5 }]);
    expect(parsePoints(["1.5x2.25"])).toEqual([{ x: 1.5, y: 2.25 }]);
  });
  test("the limit is 100 m", () => {
    expect(MAX_COORD_MM).toBe(100_000);
    expect(parsePoints(["100000x-100000"])).toEqual([{ x: 100_000, y: -100_000 }]);
  });
  test.each([["1e3x0"], ["0x0x0"], [" 0x0"], [0], ["100000.5x0"], ["0x-100001"]])(
    "refuses %j",
    (v) => {
      expect(parsePoints([v])).toBeNull();
    },
  );
  test("refuses a string and a mixed list", () => {
    expect(parsePoints("0x0")).toBeNull();
    expect(parsePoints(["0x0", 1])).toBeNull();
    expect(parsePoints(undefined)).toBeNull();
  });
});

describe("rectOf", () => {
  const orders = [
    [0, 1, 2, 3],
    [2, 3, 0, 1],
    [3, 2, 1, 0],
    [1, 3, 0, 2],
  ];
  test.each(orders)("the 256 square in corner order %i %i %i %i", (...order) => {
    expect(rectOf(order.map((i) => square[i] as { x: number; y: number }))).toEqual(SQUARE_RECT);
  });
  test("refuses 3 points and 5 points", () => {
    expect(rectOf(square.slice(0, 3))).toBeNull();
    expect(rectOf([...square, { x: 0, y: 0 }])).toBeNull();
  });
  test("refuses a rhombus", () => {
    expect(
      rectOf([
        { x: 5, y: 0 },
        { x: 10, y: 5 },
        { x: 5, y: 10 },
        { x: 0, y: 5 },
      ]),
    ).toBeNull();
  });
  test("refuses a zero-width rectangle", () => {
    expect(
      rectOf([
        { x: 0, y: 0 },
        { x: 0, y: 0 },
        { x: 0, y: 10 },
        { x: 0, y: 10 },
      ]),
    ).toBeNull();
  });
  test("refuses a repeated corner", () => {
    expect(
      rectOf([
        { x: 0, y: 0 },
        { x: 10, y: 0 },
        { x: 10, y: 10 },
        { x: 0, y: 0 },
      ]),
    ).toBeNull();
  });
  test("refuses an empty list", () => {
    expect(rectOf([])).toBeNull();
  });
});

describe("boxOf", () => {
  test("three points give their box", () => {
    expect(
      boxOf([
        { x: 0, y: 0 },
        { x: 18, y: 0 },
        { x: 18, y: 28 },
      ]),
    ).toEqual({ minX: 0, minY: 0, maxX: 18, maxY: 28 });
  });
  test("two points, none, and a flat box give null", () => {
    expect(boxOf(square.slice(0, 2))).toBeNull();
    expect(boxOf([])).toBeNull();
    expect(
      boxOf([
        { x: 0, y: 0 },
        { x: 5, y: 0 },
        { x: 9, y: 0 },
      ]),
    ).toBeNull();
  });
});

describe("loadedBed", () => {
  const p1s = {
    printable_area: ["0x0", "256x0", "256x256", "0x256"],
    bed_exclude_area: ["0x0", "18x0", "18x28", "0x28"],
  };
  test("the P1S's values", () => {
    expect(loadedBed(p1s)).toEqual({
      rect: SQUARE_RECT,
      exclude: { minX: 0, minY: 0, maxX: 18, maxY: 28 },
    });
  });
  test.each([[["0x0"]], [[]]])("bed_exclude_area %j is no excluded area", (ex) => {
    expect(loadedBed({ ...p1s, bed_exclude_area: ex })).toEqual({
      rect: SQUARE_RECT,
      exclude: null,
    });
  });
  test("a missing bed_exclude_area is no excluded area", () => {
    expect(loadedBed({ printable_area: p1s.printable_area })).toEqual({
      rect: SQUARE_RECT,
      exclude: null,
    });
  });
  test("a missing or empty printable_area gives no rectangle", () => {
    expect(loadedBed({}).rect).toBeNull();
    expect(loadedBed({ printable_area: [] }).rect).toBeNull();
  });
  test("an exclude point that does not parse gives no rectangle", () => {
    expect(loadedBed({ ...p1s, bed_exclude_area: ["0x0", "18x0", "bad"] }).rect).toBeNull();
  });
  test("a non-object gives nothing", () => {
    for (const v of [null, undefined, "x", 3, []]) {
      expect(loadedBed(v)).toEqual({ rect: null, exclude: null });
    }
  });
});
