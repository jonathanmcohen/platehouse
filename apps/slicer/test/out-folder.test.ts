// openOutFolder on its own: which problems stop the read of Orca's out/
// folder, and that each closes the folder's descriptor. This file tests the
// real module on every machine. A test that needs a problem from /proc
// passes a `stat` that gives it, so it runs on a Mac too; only the read
// through the real /proc/self/fd needs Linux.
import {
  closeSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { openOutFolder } from "../src/out-folder.js";
import { HAS_PROC_FD } from "./support/platform.js";

// The real calls, recorded, so a test can see which descriptor was opened
// and closed, and can make one fstat fail.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    openSync: vi.fn(actual.openSync),
    fstatSync: vi.fn(actual.fstatSync),
    closeSync: vi.fn(actual.closeSync),
  };
});

const RESULT = '{"return_code":0}';
const NOT_THROUGH_PROC =
  "Orca's output folder could not be read through /proc, so nothing in it was read.";

let dir: string;
let out: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "slicer-out-folder-"));
  out = join(dir, "out");
  mkdirSync(out);
  writeFileSync(join(out, "result.json"), RESULT);
  vi.mocked(openSync).mockClear();
  vi.mocked(closeSync).mockClear();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The descriptor out/ was opened as; nothing else was opened. */
function openedFd(): number {
  expect(vi.mocked(openSync).mock.calls.map(([path]) => path)).toEqual([out]);
  const opened = vi.mocked(openSync).mock.results[0];
  if (opened?.type !== "return") throw new Error("out/ was not opened");
  return opened.value;
}

/** Only out/ was opened, so nothing in it was read, and it was closed once. */
function expectOnlyOutOpenedAndClosed() {
  const fd = openedFd();
  expect(vi.mocked(closeSync).mock.calls).toEqual([[fd]]);
}

const failsWith = (code: string) => () => {
  throw Object.assign(new Error(code), { code });
};

describe("openOutFolder", () => {
  test("with no /proc, a folder with a good result.json is the /proc problem, and nothing in it is read", () => {
    expect(openOutFolder(out, { stat: failsWith("ENOENT") })).toEqual({
      problem: NOT_THROUGH_PROC,
    });
    expectOnlyOutOpenedAndClosed();
  });

  test("a /proc/self/fd entry that leads to another folder is the /proc problem", () => {
    const otherFolder = join(dir, "other");
    mkdirSync(otherFolder);
    const stat = vi.fn(() => statSync(otherFolder, { bigint: true }));
    expect(openOutFolder(out, { stat })).toEqual({ problem: NOT_THROUGH_PROC });
    expect(stat.mock.calls).toEqual([[`/proc/self/fd/${openedFd()}`]]);
    expectOnlyOutOpenedAndClosed();
  });

  test("a /proc/self/fd entry with the same inode number on another device is the /proc problem", () => {
    const real = statSync(out, { bigint: true });
    const stat = () => Object.assign(real, { dev: real.dev + 1n });
    expect(openOutFolder(out, { stat })).toEqual({ problem: NOT_THROUGH_PROC });
    expectOnlyOutOpenedAndClosed();
  });

  test("any other failure to stat /proc/self/fd is the /proc problem", () => {
    expect(openOutFolder(out, { stat: failsWith("EACCES") })).toEqual({
      problem: NOT_THROUGH_PROC,
    });
    expectOnlyOutOpenedAndClosed();
  });

  test("an fstat that throws is the not-a-folder problem, not an error", () => {
    vi.mocked(fstatSync).mockImplementationOnce(failsWith("EIO"));
    expect(openOutFolder(out)).toEqual({
      problem: "Orca's output folder was not a folder, so nothing in it was read.",
    });
    expectOnlyOutOpenedAndClosed();
  });

  test.runIf(process.platform === "linux")(
    "/proc/self/fd is there, so the real fd read is under test",
    () => expect(HAS_PROC_FD).toBe(true),
  );

  test.runIf(HAS_PROC_FD)(
    "on Linux, the real /proc/self/fd entry is the folder, and its files are read",
    () => {
      const folder = openOutFolder(out);
      const fd = openedFd();
      if ("problem" in folder) throw new Error(folder.problem);
      const read = folder.read("result.json", 1024);
      expect(read.ok && read.bytes.toString("utf8")).toBe(RESULT);
      vi.mocked(closeSync).mockClear();
      folder.close();
      expect(vi.mocked(closeSync).mock.calls).toEqual([[fd]]);
    },
  );
});
