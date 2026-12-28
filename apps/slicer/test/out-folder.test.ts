// openOutFolder on its own: which problems stop the read of Orca's out/
// folder, that each closes the folder's descriptor, and the one line each
// logs, which names no path. This file tests the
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
import { afterEach, beforeEach, describe, expect, type MockInstance, test, vi } from "vitest";
import { openOutFolder } from "../src/out-folder.js";
import { HAS_PROC_FD } from "./support/platform.js";

// The real calls, recorded, so a test can see which descriptor was opened
// and closed, and can make one open or fstat fail.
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
const NOT_A_FOLDER = "Orca's output folder was not a folder, so nothing in it was read.";
const NOT_THROUGH_PROC =
  "Orca's output folder could not be read through /proc, so nothing in it was read.";

let dir: string;
let out: string;
/** What was written to stdout, one chunk per entry. */
let written: string[];
let stdout: MockInstance<typeof process.stdout.write>;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "slicer-out-folder-"));
  out = join(dir, "out");
  mkdirSync(out);
  writeFileSync(join(out, "result.json"), RESULT);
  vi.mocked(openSync).mockClear();
  vi.mocked(closeSync).mockClear();
  written = [];
  stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
});
afterEach(() => {
  stdout.mockRestore();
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

/** The whole of stdout is one line: the time, then why the folder was refused. */
function expectLogged(why: string) {
  expect(written).toHaveLength(1);
  const [, time, line] = /^(\S+) (.*)\n$/.exec(written[0] ?? "") ?? [];
  expect(time).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  expect(line).toBe(`Orca's output folder was refused: ${why}`);
}

describe("openOutFolder", () => {
  test("with no /proc, a folder with a good result.json is the /proc problem, and nothing in it is read", () => {
    expect(openOutFolder(out, { stat: failsWith("ENOENT") })).toEqual({
      problem: NOT_THROUGH_PROC,
    });
    expectOnlyOutOpenedAndClosed();
    expectLogged("/proc failed with ENOENT");
  });

  test("a /proc/self/fd entry that leads to another folder is the /proc problem", () => {
    const otherFolder = join(dir, "other");
    mkdirSync(otherFolder);
    const stat = vi.fn(() => statSync(otherFolder, { bigint: true }));
    expect(openOutFolder(out, { stat })).toEqual({ problem: NOT_THROUGH_PROC });
    expect(stat.mock.calls).toEqual([[`/proc/self/fd/${openedFd()}`]]);
    expectOnlyOutOpenedAndClosed();
    expectLogged("/proc was not the folder opened");
  });

  test("a /proc/self/fd entry with the same inode number on another device is the /proc problem", () => {
    const real = statSync(out, { bigint: true });
    const stat = () => Object.assign(real, { dev: real.dev + 1n });
    expect(openOutFolder(out, { stat })).toEqual({ problem: NOT_THROUGH_PROC });
    expectOnlyOutOpenedAndClosed();
    expectLogged("/proc was not the folder opened");
  });

  test("any other failure to stat /proc/self/fd is the /proc problem", () => {
    expect(openOutFolder(out, { stat: failsWith("EACCES") })).toEqual({
      problem: NOT_THROUGH_PROC,
    });
    expectOnlyOutOpenedAndClosed();
    expectLogged("/proc failed with EACCES");
  });

  test("an fstat that throws is the not-a-folder problem, not an error", () => {
    vi.mocked(fstatSync).mockImplementationOnce(failsWith("EIO"));
    expect(openOutFolder(out)).toEqual({ problem: NOT_A_FOLDER });
    expectOnlyOutOpenedAndClosed();
    expectLogged("fstat failed with EIO");
  });

  test("an fstat that shows no folder is the not-a-folder problem", () => {
    const file = statSync(join(out, "result.json"), { bigint: true });
    // Only the bigint form of fstat is called.
    vi.mocked(fstatSync).mockImplementationOnce((() => file) as unknown as typeof fstatSync);
    expect(openOutFolder(out)).toEqual({ problem: NOT_A_FOLDER });
    expectOnlyOutOpenedAndClosed();
    expectLogged("fstat showed no folder");
  });

  test("a file in the folder's place is the not-a-folder problem, and leaves nothing to close", () => {
    rmSync(out, { recursive: true });
    writeFileSync(out, "");
    // The real error, whose message holds the path.
    expect(openOutFolder(out)).toEqual({ problem: NOT_A_FOLDER });
    expect(closeSync).not.toHaveBeenCalled();
    expectLogged("open failed with ENOTDIR");
  });

  test("a folder that cannot be opened is the not-a-folder problem, and leaves nothing to close", () => {
    vi.mocked(openSync).mockImplementationOnce(failsWith("EACCES"));
    expect(openOutFolder(out)).toEqual({ problem: NOT_A_FOLDER });
    expect(closeSync).not.toHaveBeenCalled();
    expectLogged("open failed with EACCES");
  });

  // Only a system error's name is logged: nothing else an error holds can
  // put a path, or a line of its own, in the log.
  test.each<[string, unknown]>([
    ["no code", new Error("cannot open /work/secret/out")],
    ["a code that is a path", Object.assign(new Error("x"), { code: "/work/secret/out" })],
    ["a code of two lines", Object.assign(new Error("x"), { code: "EACCES\nEIO" })],
    ["a code that is a number", Object.assign(new Error("x"), { code: 13 })],
    ["a code every object has as a property", Object.assign(new Error("x"), { code: "toString" })],
    ["no error at all", null],
  ])("a failure with %s is logged as an unknown code, at every step", (_what, thrown) => {
    const fails = () => {
      throw thrown;
    };
    vi.mocked(openSync).mockImplementationOnce(fails);
    expect(openOutFolder(out)).toEqual({ problem: NOT_A_FOLDER });
    expect(closeSync).not.toHaveBeenCalled();
    expectLogged("open failed with an unknown code");

    written = [];
    vi.mocked(openSync).mockClear();
    vi.mocked(fstatSync).mockImplementationOnce(fails);
    expect(openOutFolder(out)).toEqual({ problem: NOT_A_FOLDER });
    expectOnlyOutOpenedAndClosed();
    expectLogged("fstat failed with an unknown code");

    written = [];
    vi.mocked(openSync).mockClear();
    vi.mocked(closeSync).mockClear();
    expect(openOutFolder(out, { stat: fails })).toEqual({ problem: NOT_THROUGH_PROC });
    expectOnlyOutOpenedAndClosed();
    expectLogged("/proc failed with an unknown code");
  });

  test("a log that cannot be written changes nothing: the problem is given and the folder closed once", () => {
    stdout.mockImplementation(failsWith("EPIPE"));
    expect(openOutFolder(out, { stat: failsWith("EACCES") })).toEqual({
      problem: NOT_THROUGH_PROC,
    });
    expectOnlyOutOpenedAndClosed();
    vi.mocked(openSync).mockImplementationOnce(failsWith("EACCES"));
    expect(openOutFolder(out)).toEqual({ problem: NOT_A_FOLDER });
    expect(stdout).toHaveBeenCalledTimes(2);
  });

  test("a missing folder logs nothing", () => {
    rmSync(out, { recursive: true });
    const folder = openOutFolder(out);
    if ("problem" in folder) throw new Error(folder.problem);
    expect(folder.read("result.json", 1024)).toEqual({ ok: false, missing: true });
    expect(written).toEqual([]);
  });

  test("an accepted folder logs nothing", () => {
    const folder = openOutFolder(out, { stat: () => statSync(out, { bigint: true }) });
    if ("problem" in folder) throw new Error(folder.problem);
    folder.close();
    expectOnlyOutOpenedAndClosed();
    expect(written).toEqual([]);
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
      expect(written).toEqual([]);
    },
  );
});
