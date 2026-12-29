// The slicer server against stub programs: contract 2
// over HTTP, one heavy job (slice, render or STEP conversion) at a time with
// 409 busy for the rest, the kill at SLICE_TIMEOUT_SECONDS, the body limits,
// the request timeouts and the Orca arguments of the slicing gate's recipe.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { type ClientRequest, request } from "node:http";
import { type AddressInfo, createServer } from "node:net";
import { basename, dirname, join } from "node:path";
import { LIMITS, slicerContract } from "@platehouse/slicer-contract";
import { buildSliceable } from "@platehouse/threemf/test/sliceable";
import { afterAll, afterEach, describe, expect, test, vi } from "vitest";
import { MOVED_STILL_REFUSED, NOT_MOVED, WORKER_REASONS } from "../src/move.js";
import { TOO_BIG_DETAIL } from "../src/orca.js";
import { buildProfiles, loadIndex } from "../src/profiles.js";
import {
  landrunArgs,
  PIPE_GRACE_MS,
  readOutputFile,
  sandboxPaths,
  sandboxRules,
} from "../src/sandbox.js";
import { MAX_RENDER_OUTPUT_BYTES } from "../src/scad.js";
import {
  createSlicer,
  defaultSandboxRetryTimer,
  loadConfig,
  reapOffNotice,
  retryDelayMs,
  SANDBOX_RETRY,
  type Slicer,
  type SlicerConfig,
} from "../src/server.js";
import { streamChunked } from "./support/http.js";
import { profileTree, put, TREE_PRINTERS } from "./support/profiles.js";
import {
  fakeChoom,
  fakeLandrun,
  fakeMoveWorker,
  fakeOrca,
  fakePrlimit,
  fakeStepWorker,
  fakeTime,
  type OrcaMode,
  stubDir,
} from "./support/stubs.js";
import { removeTempDirs, tempDir } from "./support/tmp.js";

// The slicer reads Orca's out/ through /proc/self/fd, which only Linux has.
// On a Mac these tests slice with the path-based stand-in instead; the real
// read is under test on Linux (orca.test.ts), where CI runs them.
vi.mock("../src/out-folder.js", async (importOriginal) => {
  const { HAS_PROC_FD } = await import("./support/platform.js");
  if (HAS_PROC_FD) return importOriginal();
  return import("./support/out-folder-standin.js");
});

// node:fs as it is, except that a test can make rmSync fail for the paths it
// names, the way a recursive delete fails with ENOTEMPTY or EBUSY on a folder
// a killed program is still writing to. Every rmSync call is recorded with
// its options. A test can also set the free space statfsSync reports for a
// path, so /work can be made to fill up and empty again.
const rmFails = vi.hoisted(() => ({
  under: null as string | null,
  calls: [] as { path: string; options: unknown }[],
}));
const workSpace = vi.hoisted(() => ({
  free: null as ((path: string) => number) | null,
}));
// A test can make every mkdirSync under a path fail once `allowed` more have
// passed, as making a folder fails on a full /work.
const mkdirFails = vi.hoisted(() => ({
  under: null as string | null,
  allowed: 0,
}));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const rmSync: typeof fs.rmSync = (path, options) => {
    rmFails.calls.push({ path: String(path), options });
    if (rmFails.under !== null && String(path).startsWith(rmFails.under)) {
      throw Object.assign(new Error(`ENOTEMPTY: directory not empty, rmdir '${String(path)}'`), {
        code: "ENOTEMPTY",
      });
    }
    return fs.rmSync(path, options);
  };
  const mkdirSync = ((path: import("node:fs").PathLike, options?: unknown) => {
    if (mkdirFails.under !== null && String(path).startsWith(mkdirFails.under)) {
      if (mkdirFails.allowed > 0) {
        mkdirFails.allowed -= 1;
      } else {
        throw Object.assign(new Error(`ENOSPC: no space left on device, mkdir '${String(path)}'`), {
          code: "ENOSPC",
        });
      }
    }
    return fs.mkdirSync(path, options as never);
  }) as typeof fs.mkdirSync;
  const statfsSync = ((path: import("node:fs").PathLike, options?: unknown) => {
    const real = fs.statfsSync(path, options as never);
    if (workSpace.free === null) return real;
    return { ...real, bavail: workSpace.free(String(path)), bsize: 1 };
  }) as typeof fs.statfsSync;
  return {
    ...fs,
    default: { ...fs, mkdirSync, rmSync, statfsSync },
    mkdirSync,
    rmSync,
    statfsSync,
  };
});

const P1S = "Bambu Lab P1S 0.4 nozzle";
const A1 = "Bambu Lab A1 0.4 nozzle";
const P1S_PLA = "Bambu PLA Basic @BBL P1S 0.4 nozzle";
const running: Slicer[] = [];

afterEach(async () => {
  rmFails.under = null;
  rmFails.calls = [];
  workSpace.free = null;
  mkdirFails.under = null;
  mkdirFails.allowed = 0;
  while (running.length) await running.pop()?.close();
  // Every folder setup(), stubDir() and profileTree() made for the test.
  removeTempDirs();
});

afterAll(removeTempDirs);

function setup(
  over: Partial<SlicerConfig> = {},
  orca: OrcaMode = { kind: "ok", time: 1, weight: 1, grams: [1] },
  tree: string = profileTree(),
) {
  const stubs = stubDir();
  const profilesDir = tempDir("slicer-profiles-");
  buildProfiles(loadIndex(tree), profilesDir);
  const workDir = tempDir("slicer-work-");
  const fake = fakeOrca(stubs, orca);
  const prlimit = fakePrlimit(stubs);
  const choom = fakeChoom(stubs);
  const sandboxProbe = join(stubs, "sandbox-probe.stl");
  writeFileSync(sandboxProbe, "solid probe\nendsolid probe\n");
  const config: SlicerConfig = {
    port: 0,
    workDir,
    profilesDir,
    orcaBin: fake.bin,
    timeBin: fakeTime(stubs),
    openscadBin: "/opt/openscad/AppRun",
    openscadDir: "/opt/openscad",
    orcaDir: "/opt/orca",
    nodeDir: dirname(dirname(process.execPath)),
    appDir: "/opt/platehouse/app",
    landrunBin: fakeLandrun(stubs, { kind: "ok", content: "solid x" }).bin,
    choomBin: choom.bin,
    prlimitBin: prlimit.bin,
    sandboxProbe,
    stepWorker: fakeStepWorker(stubs, { kind: "ok", content: "glTF" }),
    moveWorker: fakeMoveWorker(stubs, { kind: "moved" }),
    slicePlateSeconds: 120,
    sliceTimeoutSeconds: 30,
    scadTimeoutSeconds: 30,
    stepTimeoutSeconds: 30,
    orcaVersion: "2.5.0",
    openscadVersion: "2026.11-RC0",
    // The test machine's disk always has a mebibyte free; the floor's own
    // tests set it high.
    workMinFreeBytes: 1024 * 1024,
    allowUnsandboxed: false,
    limits: LIMITS,
    // The test machine's own kernel says nothing about the sandbox: a kernel
    // below 6.12 makes every old-kernel test read too_old.
    kernelInfo: () => ({ release: "6.11.0", lsm: null }),
    ...over,
  };
  return { config, stubs, fake, workDir, prlimit, choom };
}

/**
 * Starts the slicer and, unless `settle` is false, waits for its start-up
 * sandbox check to finish: a request that came sooner would be 409 busy,
 * because the check holds the heavy-job lock.
 */
async function start(config: SlicerConfig, settle = true): Promise<string> {
  const slicer = createSlicer(config);
  running.push(slicer);
  await new Promise<void>((resolve) => slicer.server.listen(0, "127.0.0.1", resolve));
  const { port } = slicer.server.address() as AddressInfo;
  const base = `http://127.0.0.1:${port}`;
  if (settle) await waitFor(async () => (await sandboxOf(base)) !== "checking");
  return base;
}

/** The sandbox state /v1/health reports, or "unreadable" when it is not a 200. */
async function sandboxOf(base: string): Promise<string> {
  const res = await fetch(`${base}/v1/health`);
  if (res.status !== 200) return "unreadable";
  return slicerContract.health.parse(await res.json()).sandbox.state;
}

const sliceUrl = (base: string, printer: string, plate: string | number) =>
  `${base}/v1/slice?printer=${encodeURIComponent(printer)}&plate=${plate}`;

async function postSlice(
  base: string,
  body: Buffer | string,
  printer = P1S,
  plate: string | number = 1,
  move = false,
) {
  return fetch(`${sliceUrl(base, printer, plate)}${move ? "&move=1" : ""}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body,
  });
}

/** Captures what the slicer writes to stdout, one chunk per entry, until restore(). */
const logged = () => {
  const written: string[] = [];
  const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    written.push(String(chunk));
    return true;
  });
  return { lines: written, restore: () => spy.mockRestore() };
};

const sliceable = () => buildSliceable({ plates: 2, filaments: 2 });

async function waitFor(check: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  const until = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > until) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
}

/** Waits until `file` exists and is not empty. */
async function waitForFile(file: string): Promise<void> {
  await waitFor(() => {
    try {
      return readFileSync(file, "utf8").length > 0;
    } catch {
      return false;
    }
  });
}

/** How many lines `file` has; 0 while it is missing or empty. */
function lineCount(file: string): number {
  let text: string;
  try {
    text = readFileSync(file, "utf8").trim();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw err;
  }
  return text === "" ? 0 : text.split("\n").length;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A raw request that sends headers only, to test refusals before the body. */
function headersOnly(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: "POST", headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        body += c;
      });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.flushHeaders();
  });
}

describe("configuration", () => {
  // The image sets both versions from its build arguments; health reports
  // them and the app re-estimates when Orca's changes.
  const VERSIONS = { ORCA_VERSION: "2.5.0", OPENSCAD_VERSION: "2026.11-RC0" };

  test("SLICE_PLATE_SECONDS defaults to the gate's 120 and the kill to that plus 60", () => {
    const c = loadConfig(VERSIONS, "/opt/node/bin/node");
    expect(c.slicePlateSeconds).toBe(120);
    expect(c.sliceTimeoutSeconds).toBe(180);
    expect(c.port).toBe(8080);
    expect(c.workDir).toBe("/work");
    expect(c.orcaVersion).toBe("2.5.0");
    expect(basename(c.moveWorker)).toBe("move.js");
    expect(dirname(c.moveWorker)).toBe(dirname(c.stepWorker));
    expect(
      loadConfig({ ...VERSIONS, SLICE_PLATE_SECONDS: "200" }, "/opt/node/bin/node")
        .sliceTimeoutSeconds,
    ).toBe(260);
    expect(
      loadConfig(
        { ...VERSIONS, SLICE_PLATE_SECONDS: "200", SLICE_TIMEOUT_SECONDS: "500" },
        "/opt/node/bin/node",
      ).sliceTimeoutSeconds,
    ).toBe(500);
  });

  test("a bad number names the key", () => {
    expect(() =>
      loadConfig({ ...VERSIONS, SLICE_PLATE_SECONDS: "soon" }, "/opt/node/bin/node"),
    ).toThrow(/SLICE_PLATE_SECONDS/);
    expect(() => loadConfig({ ...VERSIONS, PORT: "-1" }, "/opt/node/bin/node")).toThrow(/PORT/);
  });

  test("a missing version fails at start, naming the key", () => {
    expect(() => loadConfig({ OPENSCAD_VERSION: "2026.11-RC0" }, "/opt/node/bin/node")).toThrow(
      /ORCA_VERSION/,
    );
    expect(() => loadConfig({ ORCA_VERSION: "2.5.0" }, "/opt/node/bin/node")).toThrow(
      /OPENSCAD_VERSION/,
    );
  });
});

// The clean-up of processes left behind runs only where the server's parent
// is tini as PID 1 (the image's own entrypoint); anywhere else it is off,
// and the server says so once at start-up.
describe("the clean-up of processes left behind", () => {
  test("its start-up notice says it is off when the server does not run under tini", () => {
    expect(reapOffNotice({ reapLeftBehind: false })).toMatch(/processes left behind.*off.*tini/i);
    expect(reapOffNotice({})).toMatch(/off/);
  });

  test("there is no start-up notice when it is on", () => {
    expect(reapOffNotice({ reapLeftBehind: true })).toBeNull();
  });
});

describe("health and profiles", () => {
  test("health reports the contract, the versions, busy false, the sandbox state and the time caps", async () => {
    const base = await start(setup().config);
    const res = await fetch(`${base}/v1/health`);
    expect(res.status).toBe(200);
    expect(slicerContract.health.parse(await res.json())).toEqual({
      contract: 2,
      orca: "2.5.0",
      openscad: "2026.11-RC0",
      busy: false,
      canMove: true,
      sandbox: { state: "on", reason: null, detail: null, allowUnsandboxed: false },
      timeouts: { sliceSeconds: 30, scadSeconds: 30, stepSeconds: 30, uploadSeconds: 600 },
    });
  });

  test("health says the slicer can move a plate, whatever the sandbox's state", async () => {
    const base = await start(setup().config);
    const health = slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json());
    expect(health.canMove).toBe(true);
  });

  test("profiles lists every BBL nozzle machine and nothing else", async () => {
    const base = await start(setup().config);
    const res = await fetch(`${base}/v1/profiles`);
    expect(res.status).toBe(200);
    const body = slicerContract.profiles.parse(await res.json());
    expect(body.printers.map((p) => p.id)).toEqual(TREE_PRINTERS);
    expect(body.printers).toContainEqual({
      id: P1S,
      model: "Bambu Lab P1S",
      modelId: "C12",
      nozzle: 0.4,
    });
    expect(body.filaments).toContainEqual({
      printer: P1S,
      type: "PLA",
      profile: "Bambu PLA Basic @BBL P1S 0.4 nozzle",
    });
    expect(body.filaments).toContainEqual({
      printer: A1,
      type: "PLA",
      profile: "Generic PLA @BBL A1",
    });
    for (const f of body.filaments) expect(TREE_PRINTERS, JSON.stringify(f)).toContain(f.printer);
  });

  test("an unknown path is 404 not_found", async () => {
    const base = await start(setup().config);
    const res = await fetch(`${base}/v2/nope`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" });
  });
});

describe("slicing", () => {
  test("an ok slice returns Orca's numbers with the file's filaments, then clears its work folder", async () => {
    const s = setup({}, { kind: "ok", time: 1234.5, weight: 12.3456, grams: [6.1, 6.2456] });
    const base = await start(s.config);
    const res = await postSlice(base, sliceable(), P1S, 2);
    expect(res.status).toBe(200);
    const body = slicerContract.sliceResult.parse(await res.json());
    expect(body).toMatchObject({
      contract: 2,
      orca: "2.5.0",
      plate: 2,
      status: "ok",
      printer: P1S,
      process: "0.20mm Standard @BBL X1C",
      filamentProfiles: [P1S_PLA, P1S_PLA],
      timeSeconds: 1234.5,
      weightGrams: 12.3456,
      filaments: [
        { slot: 1, type: "PLA", color: "#FFFFFF", grams: 6.1 },
        { slot: 2, type: "PLA", color: "#1F1F1F", grams: 6.2456 },
      ],
      peakRssBytes: 2048 * 1024,
    });
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("a printer with no Bambu preset for the type loads the generic one and reports it", async () => {
    const s = setup({}, { kind: "ok", time: 10, weight: 2, grams: [1, 1] });
    const base = await start(s.config);
    const body = slicerContract.sliceResult.parse(
      await (await postSlice(base, sliceable(), A1, 1)).json(),
    );
    expect(body).toMatchObject({
      status: "ok",
      printer: A1,
      filamentProfiles: ["Generic PLA @BBL A1", "Generic PLA @BBL A1"],
    });
    const args = readFileSync(s.fake.argsLog, "utf8").trimEnd().split("\n");
    const loaded = (args[args.indexOf("--load-filaments") + 1] ?? "").split(";");
    expect(loaded.map((f) => JSON.parse(readFileSync(f, "utf8")).name)).toEqual([
      "Generic PLA @BBL A1",
      "Generic PLA @BBL A1",
    ]);
  });

  test("with neither a Bambu nor a generic preset the file keeps its own filament and says so", async () => {
    const tree = profileTree();
    // No PLA preset of any kind is compatible with the A1 in this tree.
    put(tree, "BBL/filament/A1/Generic PLA @BBL A1.json", {
      type: "filament",
      name: "Generic PLA @BBL A1",
      inherits: "Generic PLA @base",
      from: "system",
      instantiation: "true",
      compatible_printers: [],
    });
    put(tree, "BBL/filament/Generic PLA Silk.json", {
      type: "filament",
      name: "Generic PLA Silk",
      inherits: "Generic PLA @base",
      from: "system",
      instantiation: "true",
      compatible_printers: [P1S],
    });
    const s = setup({}, { kind: "ok", time: 10, weight: 2, grams: [1, 1] }, tree);
    const base = await start(s.config);
    const body = slicerContract.sliceResult.parse(
      await (await postSlice(base, sliceable(), A1, 1)).json(),
    );
    expect(body).toMatchObject({
      status: "ok",
      filamentProfiles: [null, null],
    });
    const args = readFileSync(s.fake.argsLog, "utf8").trimEnd().split("\n");
    expect(args).not.toContain("--load-filaments");
  });

  test("Orca gets the slicing gate's recipe: one plate, statistics, --mstpp, the machine preset alone and the printer's default filament per slot", async () => {
    const s = setup({ slicePlateSeconds: 95 });
    const base = await start(s.config);
    await postSlice(base, sliceable(), P1S, 2);
    const args = readFileSync(s.fake.argsLog, "utf8").trimEnd().split("\n");
    const after = (flag: string) => args[args.indexOf(flag) + 1] ?? "";
    expect(after("--slice")).toBe("2");
    expect(after("--mstpp")).toBe("95");
    expect(args).toContain("--export-statistics");
    expect(args).toContain("--allow-newer-file");
    const settings = after("--load-settings");
    expect(settings).not.toContain(";");
    expect(JSON.parse(readFileSync(settings, "utf8")).name).toBe(P1S);
    const filaments = after("--load-filaments").split(";");
    expect(filaments).toHaveLength(2);
    for (const f of filaments) expect(JSON.parse(readFileSync(f, "utf8")).name).toBe(P1S_PLA);
    expect(after("--outputdir").startsWith(s.workDir)).toBe(true);
    expect(after("--datadir").startsWith(s.workDir)).toBe(true);
    expect(args.at(-1)?.startsWith(s.workDir)).toBe(true);
    expect(args.at(-1)?.endsWith(".3mf")).toBe(true);
  });

  test("a refusal reports Orca's code, the mapped reason and Orca's message", async () => {
    const msg = "The selected printer is not compatible with the process preset in the 3mf.";
    const base = await start(setup({}, { kind: "result", code: -17, error: msg }).config);
    const body = slicerContract.sliceResult.parse(
      await (await postSlice(base, sliceable())).json(),
    );
    expect(body).toEqual({
      contract: 2,
      orca: "2.5.0",
      plate: 1,
      status: "failed",
      code: -17,
      reason: "process_not_compatible",
      detail: msg,
    });
  });

  test("-101 and -62 are refusals with their own reasons; an empty error string falls back to Orca's message", async () => {
    let base = await start(setup({}, { kind: "result", code: -101, error: "" }).config);
    let body = slicerContract.sliceResult.parse(await (await postSlice(base, sliceable())).json());
    expect(body).toMatchObject({
      status: "failed",
      code: -101,
      reason: "toolpath_conflict",
      detail: "G-code path conflicts",
    });
    base = await start(setup({}, { kind: "result", code: -62, error: "temps" }).config);
    body = slicerContract.sliceResult.parse(await (await postSlice(base, sliceable())).json());
    expect(body).toMatchObject({ status: "failed", code: -62, reason: "filament_temperature" });
  });

  test("Orca's own -58 is a timeout", async () => {
    const base = await start(setup({}, { kind: "result", code: -58, error: "too slow" }).config);
    const body = slicerContract.sliceResult.parse(
      await (await postSlice(base, sliceable())).json(),
    );
    expect(body).toMatchObject({ status: "failed", code: -58, reason: "timeout" });
  });

  test("the detail is cut at 2000 characters", async () => {
    const base = await start(
      setup({}, { kind: "result", code: -100, error: "e".repeat(5000) }).config,
    );
    const body = slicerContract.sliceResult.parse(
      await (await postSlice(base, sliceable())).json(),
    );
    expect(body.status === "failed" && body.detail.length).toBe(2000);
  });

  // A refusal Orca recorded just before it crashed must not read as that
  // refusal: the user would change settings for nothing, and the crash
  // would never be logged as one.
  test.each([
    ["exit 139", { exit: 139 }],
    ["a segfault signal", { segfault: true }],
  ])("a refusal code followed by %s is a crash, slicer_error, not the refusal", async (_, end) => {
    const msg = "The selected printer is not compatible with the process preset in the 3mf.";
    const base = await start(setup({}, { kind: "result", code: -17, error: msg, ...end }).config);
    const body = slicerContract.sliceResult.parse(
      await (await postSlice(base, sliceable())).json(),
    );
    expect(body).toMatchObject({ status: "failed", code: -17, reason: "slicer_error" });
    expect(body.status === "failed" && body.detail).toBe(
      "Orca wrote return code -17 (the selected printer is not compatible with the process preset in the 3mf), then exited with 139",
    );
  });

  test("a crash with no result.json is slicer_error with no code", async () => {
    const base = await start(setup({}, { kind: "crash", exit: 139 }).config);
    const body = slicerContract.sliceResult.parse(
      await (await postSlice(base, sliceable())).json(),
    );
    expect(body).toMatchObject({ status: "failed", code: null, reason: "slicer_error" });
    expect(body.status === "failed" && body.detail).toMatch(/139/);
  });

  test("success without statistics is slicer_error, never an ok without numbers", async () => {
    const base = await start(setup({}, { kind: "noStats" }).config);
    const body = slicerContract.sliceResult.parse(
      await (await postSlice(base, sliceable())).json(),
    );
    expect(body).toMatchObject({ status: "failed", code: 0, reason: "slicer_error" });
  });

  test("second concurrent slice is 409", async () => {
    const s = setup({ sliceTimeoutSeconds: 3 }, { kind: "sleep" });
    const base = await start(s.config);
    const first = postSlice(base, sliceable());
    await waitFor(() => {
      try {
        return readFileSync(s.fake.pids, "utf8").length > 0;
      } catch {
        return false;
      }
    });
    const health = slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json());
    expect(health.busy).toBe(true);
    const second = await postSlice(base, sliceable());
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "busy" });
    expect((await first).status).toBe(200);
    const after = slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json());
    expect(after.busy).toBe(false);
  });

  test("a plate over SLICE_TIMEOUT_SECONDS is killed with its whole process group and answered timeout", async () => {
    const s = setup({ sliceTimeoutSeconds: 1 }, { kind: "sleep" });
    const base = await start(s.config);
    const started = Date.now();
    const res = await postSlice(base, sliceable());
    const body = slicerContract.sliceResult.parse(await res.json());
    expect(body).toMatchObject({ status: "failed", code: null, reason: "timeout" });
    expect(Date.now() - started).toBeLessThan(10_000);
    const [shell, child] = readFileSync(s.fake.pids, "utf8").trim().split(" ").map(Number);
    await waitFor(() => !alive(shell as number) && !alive(child as number));
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("a body that is not a zip is 422 not_3mf and Orca never runs", async () => {
    const s = setup();
    const base = await start(s.config);
    const res = await postSlice(base, "solid cube\nendsolid cube\n");
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "not_3mf" });
    expect(() => readFileSync(s.fake.argsLog)).toThrow();
  });

  test("a zip with no Bambu plate data is 422 not_3mf", async () => {
    const zip = Buffer.from("504b0506000000000000000000000000000000000000", "hex");
    const base = await start(setup().config);
    const res = await postSlice(base, zip);
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "not_3mf" });
  });

  test("a .3mf with an entry carrying 33 extra fields is 422 not_3mf and Orca never runs", async () => {
    const extra = Buffer.concat(Array.from({ length: 33 }, () => Buffer.from([0xfe, 0xca, 0, 0])));
    const s = setup();
    const base = await start(s.config);
    const res = await postSlice(
      base,
      buildSliceable({ plates: 2, filaments: 2, firstEntryExtra: extra }),
    );
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({ error: "not_3mf" });
    expect(() => readFileSync(s.fake.argsLog)).toThrow();
  });

  test("a Content-Length over 512 MiB is 413 before any body is read", async () => {
    const base = await start(setup().config);
    const res = await headersOnly(sliceUrl(base, P1S, 1), {
      "content-type": "application/octet-stream",
      "content-length": String(LIMITS.sliceBodyBytes + 1),
    });
    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ error: "too_large" });
  });

  // fetch sends a Buffer body with its Content-Length, so this one is refused
  // before the body is read. A chunked body with no Content-Length is tested
  // under "a failed request never takes the server down".
  test("a body whose Content-Length is past the limit is 413 and leaves nothing behind", async () => {
    const s = setup({ limits: { ...LIMITS, sliceBodyBytes: 1000 } });
    const base = await start(s.config);
    const res = await postSlice(base, Buffer.alloc(5000, 1));
    expect(res.status).toBe(413);
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test.each([
    ["plate 0", P1S, "0"],
    ["plate 129", P1S, "129"],
    ["no plate", P1S, ""],
    ["an unknown printer", "Bambu Lab Q9 0.4 nozzle", "1"],
    ["a non-menu printer", "Bambu Lab Retired 0.4 nozzle", "1"],
  ])("%s is 400 bad_request", async (_label, printer, plate) => {
    const base = await start(setup().config);
    const res = await postSlice(base, sliceable(), printer, plate);
    expect(res.status).toBe(400);
    expect(slicerContract.error.parse(await res.json()).error).toBe("bad_request");
  });
});

// landrun runs best effort (see sandbox.test.ts), so the server proves the
// sandbox works when it starts: it renders a .scad that imports a file
// outside the job folder, through the same landrun, and passes the check only
// when OpenSCAD reports it cannot open that file. The check holds the
// heavy-job lock, health reports where it stands, and no job ever runs it.
// Anything but a pass (the import works, the probe file is missing, or the
// render fails for another reason such as a timeout) is a check_failed and
// is tried again after a back-off; a kernel too old is final until restart.
describe("a plate whose objects sit off the bed", () => {
  const runsOf = (s: ReturnType<typeof setup>) =>
    readFileSync(s.fake.runsLog, "utf8").trimEnd().split("\n");
  const post = async (base: string, body: Buffer = sliceable()) =>
    slicerContract.sliceResult.parse(await (await postSlice(base, body)).json());

  test("a clean -50 on a plate with objects is bed_too_small, from one run", async () => {
    const s = setup({}, { kind: "result", code: -50, error: "Nothing to slice on the bed." });
    const base = await start(s.config);
    const body = await post(base);
    expect(body).toMatchObject({ status: "failed", code: -50, reason: "bed_too_small" });
    if (body.status !== "failed") throw new Error("expected a failure");
    expect(body.detail).toBe(`${TOO_BIG_DETAIL} Nothing to slice on the bed.`);
    expect(TOO_BIG_DETAIL).toBe("No object on this plate fits the printer's bed.");
    expect(runsOf(s)).toHaveLength(1);
    expect(readFileSync(s.fake.argsLog, "utf8")).not.toContain("--arrange");
  });

  test("a plate with no known objects keeps slicer_error", async () => {
    const s = setup({}, { kind: "result", code: -50, error: "Nothing to slice on the bed." });
    const base = await start(s.config);
    const body = await post(base, buildSliceable({ plates: 2, filaments: 2, noInstances: true }));
    expect(body).toMatchObject({
      status: "failed",
      code: -50,
      reason: "slicer_error",
      detail: "Nothing to slice on the bed.",
    });
    expect(runsOf(s)).toHaveLength(1);
  });

  test("a -50 followed by a crash exit stays a slicer_error naming the crash", async () => {
    const s = setup({}, { kind: "result", code: -50, error: "x", exit: 1 });
    const base = await start(s.config);
    const body = await post(base);
    expect(body).toMatchObject({ status: "failed", code: -50, reason: "slicer_error" });
    if (body.status !== "failed") throw new Error("expected a failure");
    expect(body.detail).toMatch(/^Orca wrote return code -50 .*then exited with 1/);
    expect(runsOf(s)).toHaveLength(1);
  });

  test("a -50 followed by a segfault stays a slicer_error naming the crash", async () => {
    const s = setup({}, { kind: "result", code: -50, error: "x", segfault: true });
    const base = await start(s.config);
    const body = await post(base);
    expect(body).toMatchObject({ status: "failed", code: -50, reason: "slicer_error" });
    if (body.status !== "failed") throw new Error("expected a failure");
    expect(body.detail).toMatch(/^Orca wrote return code -50 .*then exited with 139/);
    expect(runsOf(s)).toHaveLength(1);
  });

  test("a -52 is unchanged", async () => {
    const s = setup({}, { kind: "result", code: -52, error: "no fit" });
    const base = await start(s.config);
    const body = await post(base);
    expect(body).toMatchObject({ status: "failed", code: -52, reason: "bed_too_small" });
    expect(runsOf(s)).toHaveLength(1);
  });
});

describe("moving a plate onto the bed", () => {
  const MIB = 1024 * 1024;
  const REFUSED: OrcaMode = { kind: "offBedUnlessMoved", moved: "ok" };
  const runsOf = (s: ReturnType<typeof setup>) =>
    readFileSync(s.fake.runsLog, "utf8").trimEnd().split("\n");
  const logOf = (stubs: string) => join(stubs, "move.log");
  /** The set-up with a worker that logs its arguments to move.log in the stubs folder. */
  const withWorker = (
    mode: { kind: "moved" } | { kind: "notMoved"; why: string } = { kind: "moved" },
    orca: OrcaMode = REFUSED,
    over: Partial<SlicerConfig> = {},
  ) => {
    const s = setup({}, orca);
    const log = logOf(s.stubs);
    s.config.moveWorker = fakeMoveWorker(s.stubs, { ...mode, log });
    Object.assign(s.config, over);
    return { ...s, workerLog: log };
  };
  const post = async (base: string, printer = P1S, body: Buffer = sliceable(), move = true) =>
    slicerContract.sliceResult.parse(await (await postSlice(base, body, printer, 1, move)).json());
  const failure = (body: Awaited<ReturnType<typeof post>>) => {
    if (body.status !== "failed") throw new Error("expected a failure");
    return body;
  };
  const absent = (file: string) => expect(() => readFileSync(file)).toThrow();

  test("moves the plate and answers ok with moved: true", async () => {
    const s = withWorker({ kind: "moved" });
    const base = await start(s.config);
    const body = await post(base, A1);
    expect(body).toMatchObject({ status: "ok", moved: true });
    const runs = runsOf(s);
    expect(runs).toHaveLength(2);
    const second = (runs[1] ?? "").split(" ");
    const box = dirname(second.at(-1) ?? "");
    expect(basename(box)).toBe("orca");
    expect(dirname(second[second.indexOf("--outputdir") + 1] ?? "")).toBe(box);
    expect(second.at(-1)).toBe(join(box, "input-moved.3mf"));
    expect(second[second.indexOf("--outputdir") + 1]).toBe(join(box, "out-moved"));
    const worker = JSON.parse(readFileSync(s.workerLog, "utf8").trim());
    expect(worker[0]).toBe(join(dirname(box), "move-input.3mf"));
    expect(worker[2]).toBe("1");
    expect(JSON.parse(worker[3])).toEqual({
      rect: { minX: 0, minY: 0, maxX: 180, maxY: 180 },
      exclude: null,
    });
  });

  test.each(WORKER_REASONS)(
    "a worker that does not move (%s) is bed_too_small after one run",
    async (why) => {
      const s = withWorker({ kind: "notMoved", why });
      const base = await start(s.config);
      const body = failure(await post(base));
      expect(body).toMatchObject({ status: "failed", code: -50, reason: "bed_too_small" });
      expect(body.detail).toBe(`${TOO_BIG_DETAIL} ${NOT_MOVED[why]} Nothing to slice on the bed.`);
      expect(runsOf(s)).toHaveLength(1);
    },
  );

  test("without move=1 nothing changes", async () => {
    const s = withWorker({ kind: "moved" });
    const base = await start(s.config);
    const body = failure(await post(base, P1S, sliceable(), false));
    expect(body).toMatchObject({ code: -50, reason: "bed_too_small" });
    expect(body.detail).toBe(`${TOO_BIG_DETAIL} Nothing to slice on the bed.`);
    expect(runsOf(s)).toHaveLength(1);
    absent(s.workerLog);
  });

  test("unsandboxed, nothing moves", async () => {
    const s = withWorker({ kind: "moved" });
    s.config.allowUnsandboxed = true;
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { abi: 5 });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const body = failure(await post(base));
    expect(body.reason).toBe("bed_too_small");
    expect(body.detail).toBe(
      `${TOO_BIG_DETAIL} ${NOT_MOVED.sandbox_off} Nothing to slice on the bed.`,
    );
    expect(runsOf(s)).toHaveLength(1);
    absent(s.workerLog);
  });

  test("a bed that is not a rectangle is not moved, and no worker starts", async () => {
    const tree = profileTree();
    put(tree, "BBL/machine/Bambu Lab A1 0.4 nozzle.json", {
      type: "machine",
      name: "Bambu Lab A1 0.4 nozzle",
      inherits: "fdm_bbl_3dp_001_common",
      from: "system",
      instantiation: "true",
      printer_model: "Bambu Lab A1",
      nozzle_diameter: ["0.4"],
      printable_area: ["0x0", "180x0", "180x90", "90x180", "0x180"],
      default_print_profile: "0.20mm Standard @BBL A1",
    });
    const s = setup({}, REFUSED, tree);
    const log = logOf(s.stubs);
    s.config.moveWorker = fakeMoveWorker(s.stubs, { kind: "moved", log });
    const base = await start(s.config);
    const body = failure(await post(base, A1));
    expect(body.detail).toBe(
      `${TOO_BIG_DETAIL} ${NOT_MOVED.bed_shape} Nothing to slice on the bed.`,
    );
    expect(runsOf(s)).toHaveLength(1);
    absent(log);
  });

  test("too little room in /work is not moved, and no worker starts", async () => {
    const body = sliceable();
    const s = withWorker({ kind: "moved" });
    const base = await start(s.config);
    workSpace.free = () => body.length + 128 * MIB - 1;
    const refused = failure(await post(base, P1S, body));
    expect(refused.detail).toBe(
      `${TOO_BIG_DETAIL} ${NOT_MOVED.no_space} Nothing to slice on the bed.`,
    );
    expect(runsOf(s)).toHaveLength(1);
    absent(s.workerLog);
    workSpace.free = () => body.length + 128 * MIB;
    expect(await post(base, P1S, body)).toMatchObject({ status: "ok", moved: true });
  });

  test.each([
    [
      "a link",
      (s: ReturnType<typeof setup>) => ({ kind: "copyLink", target: s.fake.bin }) as const,
    ],
    ["a FIFO", () => ({ kind: "copyFifo" }) as const],
    ["a folder", () => ({ kind: "copyFolder" }) as const],
    ["missing", () => ({ kind: "noCopy" }) as const],
  ])("the worker's copy as %s is not moved, and no second run starts", async (_name, mode) => {
    const s = setup({}, REFUSED);
    s.config.moveWorker = fakeMoveWorker(s.stubs, mode(s));
    const base = await start(s.config);
    const body = failure(await post(base));
    expect(body.detail).toBe(`${TOO_BIG_DETAIL} ${NOT_MOVED.failed} Nothing to slice on the bed.`);
    expect(runsOf(s)).toHaveLength(1);
  });

  test.each([
    ["a link", { kind: "resultLink", target: "/etc/hostname" }],
    ["over 64 KiB", { kind: "bigResult" }],
    ["malformed", { kind: "badResult" }],
    ["a crash", { kind: "crash" }],
  ] as const)("a result.json that is %s is not moved", async (_name, mode) => {
    const s = setup({}, REFUSED);
    s.config.moveWorker = fakeMoveWorker(s.stubs, mode);
    const lines = logged();
    let body: ReturnType<typeof failure>;
    try {
      const base = await start(s.config);
      body = failure(await post(base));
    } finally {
      lines.restore();
    }
    expect(body.detail).toBe(`${TOO_BIG_DETAIL} ${NOT_MOVED.failed} Nothing to slice on the bed.`);
    expect(runsOf(s)).toHaveLength(1);
    if (mode.kind === "crash") {
      // The worker's own words go to the log only, never to the caller.
      expect(body.detail).not.toContain("boom");
      expect(lines.lines.join("")).toContain("boom");
    }
  });

  test("the deadline is shared", async () => {
    const s = withWorker(
      { kind: "moved" },
      { kind: "offBedUnlessMoved", moved: "ok", delaySeconds: 2 },
    );
    s.config.sliceTimeoutSeconds = 30;
    const base = await start(s.config);
    expect(await post(base)).toMatchObject({ status: "ok", moved: true });
    const cpu = readFileSync(s.prlimit.argsLog, "utf8")
      .split("\n")
      .find((a) => a.startsWith("--cpu="));
    const seconds = Number(cpu?.slice("--cpu=".length));
    // ceil(28) * 4 + 60 is 172 once the first run has taken two seconds.
    expect(seconds).toBeLessThanOrEqual(172);
    expect(seconds).toBeGreaterThanOrEqual(160);
  });

  test("a moved slice that runs past the deadline is a timeout", async () => {
    const s = withWorker(
      { kind: "moved" },
      { kind: "offBedUnlessMoved", moved: "sleep", delaySeconds: 1 },
    );
    s.config.sliceTimeoutSeconds = 3;
    const base = await start(s.config);
    const started = Date.now();
    const body = failure(await post(base));
    expect(body.reason).toBe("timeout");
    expect(body.detail).toBe("Slicing took longer than 3 s and was stopped.");
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("a worker that runs past the deadline is a timeout, and no second run starts", async () => {
    const s = setup({}, REFUSED);
    const pidFile = join(s.stubs, "worker.pid");
    s.config.moveWorker = fakeMoveWorker(s.stubs, { kind: "sleep", pidFile });
    s.config.sliceTimeoutSeconds = 2;
    const base = await start(s.config);
    const body = failure(await post(base));
    expect(body.reason).toBe("timeout");
    expect(body.detail).toBe("Slicing took longer than 2 s and was stopped.");
    expect(runsOf(s)).toHaveLength(1);
    await waitFor(() => !alive(Number(readFileSync(pidFile, "utf8"))));
  });

  test("a clean -50 on the moved copy is bed_too_small, still refused", async () => {
    const s = withWorker({ kind: "moved" }, { kind: "offBedUnlessMoved", moved: "offBed" });
    const base = await start(s.config);
    const body = failure(await post(base));
    expect(body).toMatchObject({ code: -50, reason: "bed_too_small" });
    expect(body.detail).toBe(
      `${TOO_BIG_DETAIL} ${MOVED_STILL_REFUSED} Nothing to slice on the bed.`,
    );
    expect(runsOf(s)).toHaveLength(2);
  });

  test("a -52 on the moved copy is bed_too_small with Orca's detail", async () => {
    const s = withWorker({ kind: "moved" }, { kind: "offBedUnlessMoved", moved: "partlyOff" });
    const base = await start(s.config);
    const body = await post(base);
    expect(body).toMatchObject({ status: "failed", code: -52, reason: "bed_too_small" });
    expect(body).not.toHaveProperty("moved");
    expect(failure(body).detail).toMatch(new RegExp(`^${MOVED_STILL_REFUSED} `));
    expect(failure(body).detail).toContain("partly off");
  });

  test("a client that leaves during the first run starts no worker", async () => {
    const s = withWorker(
      { kind: "moved" },
      { kind: "offBedUnlessMoved", moved: "ok", delaySeconds: 1 },
    );
    const base = await start(s.config);
    const controller = new AbortController();
    const gone = fetch(`${sliceUrl(base, P1S, 1)}&move=1`, {
      method: "POST",
      body: sliceable(),
      signal: controller.signal,
    }).catch(() => null);
    setTimeout(() => controller.abort(), 300);
    await gone;
    await new Promise((r) => setTimeout(r, 2500));
    absent(s.workerLog);
    expect((await postSlice(base, sliceable())).status).toBe(200);
  }, 15_000);

  test("the log says whether the plate moved", async () => {
    const lines = logged();
    try {
      const s = withWorker({ kind: "moved" });
      const base = await start(s.config);
      await post(base, A1);
      const n = withWorker({ kind: "notMoved", why: "too_wide" });
      const base2 = await start(n.config);
      await post(base2, A1);
    } finally {
      lines.restore();
    }
    const text = lines.lines.join("");
    expect(text).toContain(`move plate 1 on ${A1}: moved by -130.0, -130.0 mm`);
    expect(text).toContain(`move plate 1 on ${A1}: not moved (too_wide)`);
  });

  describe("the input the sandboxed Orca may have changed", () => {
    test.each([
      ["a link", "symlink"],
      ["hard-linked", "hardlink"],
      ["a folder", "folder"],
    ] as const)("an input that is %s is not moved, and no worker starts", async (_name, tamper) => {
      const s = withWorker({ kind: "moved" }, { kind: "offBedUnlessMoved", moved: "ok", tamper });
      const base = await start(s.config);
      const body = failure(await post(base));
      expect(body.detail).toBe(
        `${TOO_BIG_DETAIL} ${NOT_MOVED.failed} Nothing to slice on the bed.`,
      );
      expect(runsOf(s)).toHaveLength(1);
      absent(s.workerLog);
    });

    test("an out-moved that Orca left behind is not moved, and answers bed_too_small, not a 500", async () => {
      const s = withWorker(
        { kind: "moved" },
        { kind: "offBedUnlessMoved", moved: "ok", tamper: "outMoved" },
      );
      const base = await start(s.config);
      const res = await postSlice(base, sliceable(), P1S, 1, true);
      expect(res.status).toBe(200);
      const body = failure(slicerContract.sliceResult.parse(await res.json()));
      expect(body.detail).toBe(
        `${TOO_BIG_DETAIL} ${NOT_MOVED.failed} Nothing to slice on the bed.`,
      );
      expect(runsOf(s)).toHaveLength(1);
    });

    test("an input too large for the worker's limit is not moved, and the throw is logged", async () => {
      const s = withWorker(
        { kind: "moved" },
        { kind: "offBedUnlessMoved", moved: "ok", tamper: "huge" },
      );
      const lines = logged();
      let body: ReturnType<typeof failure>;
      try {
        const base = await start(s.config);
        workSpace.free = () => 1e12;
        body = failure(await post(base));
      } finally {
        lines.restore();
      }
      expect(body.detail).toBe(
        `${TOO_BIG_DETAIL} ${NOT_MOVED.failed} Nothing to slice on the bed.`,
      );
      expect(lines.lines.join("")).toContain("the move worker needs a file-size limit");
      expect(runsOf(s)).toHaveLength(1);
      absent(s.workerLog);
    });
  });
});

describe("sandbox self-test", () => {
  const lines = (file: string) => readFileSync(file, "utf8").trim().split("\n").length;
  const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const render = (base: string, kind = "stl") =>
    fetch(`${base}/v1/scad/${kind}`, { method: "POST", body: "cube(10);" });
  const sandboxOfHealth = async (base: string) =>
    slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json()).sandbox;
  const refusal = async (res: Response) => {
    expect(res.status).toBe(503);
    return slicerContract.sandboxOff.parse(await res.json());
  };

  test("renders run once the self-test has seen the sandbox block a read outside the job folder", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    expect(await sandboxOfHealth(base)).toEqual({
      state: "on",
      reason: null,
      detail: null,
      allowUnsandboxed: false,
    });
    for (let i = 0; i < 2; i++) {
      const res = await render(base);
      expect(res.status).toBe(200);
    }
    // the self-test's four cases at start-up, then the two renders
    expect(lines(lr.runsLog)).toBe(6);
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("a passed self-test logs the refusal of each of its four reads, the sibling folder's included", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" });
    const log = logged();
    try {
      await start({ ...s.config, landrunBin: lr.bin });
    } finally {
      log.restore();
    }
    const line = log.lines.find((l) => l.includes("sandbox self-test:")) ?? "";
    const probe = escapeRe(s.config.sandboxProbe);
    const sibling = `${escapeRe(s.workDir)}/[0-9a-f-]{36}/sandbox-probe\\.stl`;
    expect(line).toMatch(
      new RegExp(
        [
          "sandbox self-test: ok: Landlock ABI \\d+( or newer)?; landrun blocked every read outside the job folder: ",
          `import\\(\\) of ${probe}: WARNING: Can't open import file '${probe}', import\\(\\) at line 2; `,
          `import\\(\\) of (?<sibling>${sibling}): WARNING: Can't open import file '\\k<sibling>', import\\(\\) at line 2; `,
          "include of /proc/self/environ: WARNING: Can't open include file '/proc/self/environ'\\.; ",
          "surface\\(\\) of /proc/self/environ: WARNING: The file '/proc/self/environ' couldn't be opened\\.",
        ].join(""),
      ),
    );
    // the sibling folder is gone with the check's own
    expect(readdirSync(s.workDir)).toEqual([]);
    // and the self-test deleted it itself: the sweep, which logs, found nothing
    expect(log.lines.filter((l) => l.includes("removed leftover job folder"))).toEqual([]);
  });

  test.each([
    { mode: "read", path: "the probe", runs: 1 },
    { mode: "read-sibling", path: "the sibling copy", runs: 2 },
    { mode: "read-surface", path: "/proc/self/environ", runs: 4 },
  ] as const)(
    "when the sandbox lets OpenSCAD read $path ($mode), every render is 503 check_failed",
    async ({ mode, runs }) => {
      const s = setup();
      const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { probe: mode });
      const base = await start({ ...s.config, landrunBin: lr.bin });
      const state = await sandboxOfHealth(base);
      expect(state).toMatchObject({ state: "off", reason: "check_failed" });
      const path = {
        read: escapeRe(s.config.sandboxProbe),
        "read-sibling": `${escapeRe(s.workDir)}/[0-9a-f-]{36}/sandbox-probe\\.stl`,
        "read-surface": "/proc/self/environ",
      }[mode];
      expect(state.detail).toMatch(
        new RegExp(`^OpenSCAD read ${path} from outside its job folder under landrun$`),
      );
      for (const kind of ["stl", "png"]) {
        const body = await refusal(await render(base, kind));
        expect(body).toEqual({
          error: "sandbox_off",
          reason: "check_failed",
          detail: state.detail,
        });
      }
      // the self-test stopped at the read that worked, and no render ran
      expect(lines(lr.runsLog)).toBe(runs);
      expect(() => readFileSync(lr.argsLog)).toThrow();
      expect(readdirSync(s.workDir)).toEqual([]);
    },
  );

  // copyFileSync copies the probe's mode. A probe the slicer user can read
  // only as "other" (owner bits 0) would give a sibling copy it cannot read,
  // and the sibling case would pass without Landlock. The copy is made 0644.
  test("the self-test's sibling copy is readable by its owner whatever the probe's mode", async () => {
    const s = setup();
    chmodSync(s.config.sandboxProbe, 0o444);
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" });
    await start({ ...s.config, landrunBin: lr.bin });
    const seen = readFileSync(lr.siblingLog, "utf8").trim().split("\n");
    expect(seen, "the sibling read ran once, with the copy's mode").toEqual(["644"]);
  });

  test("OpenSCAD's colour codes and direction overrides never reach the log line of a passed self-test", async () => {
    const s = setup();
    const lr = fakeLandrun(
      s.stubs,
      { kind: "ok", content: "solid ok" },
      { probe: "blocked-noisy" },
    );
    const log = logged();
    try {
      await start({ ...s.config, landrunBin: lr.bin });
    } finally {
      log.restore();
    }
    const line = log.lines.find((l) => l.includes("sandbox self-test:")) ?? "";
    expect(line).toContain("sandbox self-test: ok: ");
    expect(line).toContain("landrun blocked every read outside the job folder: ");
    expect(line).not.toContain("\x1b");
    expect(line).not.toContain("\u202e");
    expect(line.trimEnd()).not.toContain("\n");
  });

  test.each([
    { mode: "blocked-elsewhere", named: (p: string) => `${p}.orig` },
    { mode: "blocked-within", named: (p: string) => `/elsewhere${p}` },
  ] as const)(
    "a refusal that names another path ($mode) proves nothing: inconclusive, check_failed, on one clean line",
    async ({ mode, named }) => {
      const s = setup();
      const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { probe: mode });
      const base = await start({ ...s.config, landrunBin: lr.bin });
      const state = await sandboxOfHealth(base);
      expect(state).toMatchObject({ state: "off", reason: "check_failed" });
      const probe = s.config.sandboxProbe;
      expect(state.detail).toBe(
        `the check was inconclusive: OpenSCAD did not report that it could not open ${probe} ([33mWARNING: Can't open import file '${named(probe)}', import() at line 2[0m /  noise)`,
      );
      // the first case failed, so the self-test stopped there
      expect(lines(lr.runsLog)).toBe(1);
      expect(readdirSync(s.workDir)).toEqual([]);
    },
  );

  test("a readable /proc/self/environ fails the include as a parse error: inconclusive, check_failed", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { probe: "read-include" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const state = await sandboxOfHealth(base);
    expect(state).toMatchObject({ state: "off", reason: "check_failed" });
    expect(state.detail).toContain(
      "the check was inconclusive: OpenSCAD did not report that it could not open /proc/self/environ (",
    );
    expect(state.detail).toContain(
      'ERROR: Parser error in file "/proc/self/environ", line 1: syntax error',
    );
    expect(lines(lr.runsLog)).toBe(3);
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("a self-test render that fails for another reason is check_failed, and the retry passes once it can", async () => {
    const s = setup({ sandboxRetry: { initialMs: 60, maxMs: 60, busyMs: 20 } });
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { probe: "other" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    expect(await sandboxOfHealth(base)).toMatchObject({ state: "off", reason: "check_failed" });

    lr.setProbe("blocked");
    await waitFor(async () => (await sandboxOfHealth(base)).state === "on");
    expect((await render(base)).status).toBe(200);
  });

  test("a self-test render that times out proves nothing: check_failed, then checked again", async () => {
    const s = setup({
      scadTimeoutSeconds: 1,
      sandboxRetry: { initialMs: 60, maxMs: 60, busyMs: 20 },
    });
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { probe: "hang" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const state = await sandboxOfHealth(base);
    expect(state).toMatchObject({ state: "off", reason: "check_failed" });
    expect(state.detail).toMatch(/took longer than 1 s/);

    lr.setProbe("blocked");
    await waitFor(async () => (await sandboxOfHealth(base)).state === "on");
    expect((await render(base)).status).toBe(200);
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("a missing probe file is check_failed, since the self-test would prove nothing", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" });
    const base = await start({
      ...s.config,
      landrunBin: lr.bin,
      sandboxProbe: join(s.stubs, "no-such-probe.stl"),
    });
    const body = await refusal(await render(base));
    expect(body.reason).toBe("check_failed");
    expect(body.detail).toBe(
      `the sandbox probe ${join(s.stubs, "no-such-probe.stl")} is missing, so the sandbox cannot be checked`,
    );
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  // A probe the slicer user cannot read makes OpenSCAD print "Can't open
  // import file" with or without a sandbox, so the import would pass the
  // check while proving nothing. (Root reads a mode 000 file anyway, so the
  // test cannot make the probe unreadable when it runs as root; CI runs it
  // as the runner user.)
  test.skipIf(process.getuid?.() === 0)(
    "a probe the server cannot read makes the self-test inconclusive: check_failed",
    async () => {
      const s = setup();
      const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" });
      chmodSync(s.config.sandboxProbe, 0o000);
      const base = await start({ ...s.config, landrunBin: lr.bin });
      const body = await refusal(await render(base));
      expect(body.reason).toBe("check_failed");
      expect(body.detail).toMatch(/cannot be read/);
      expect(body.detail).toMatch(/inconclusive/);
      // nothing was rendered, and the probe import never ran
      expect(() => readFileSync(lr.runsLog)).toThrow();
    },
  );

  test("a job folder that cannot be made fails the check as check_failed, not the process", async () => {
    const s = setup();
    writeFileSync(join(s.stubs, "work-is-a-file"), "x");
    const base = await start({ ...s.config, workDir: join(s.stubs, "work-is-a-file") });
    const state = await sandboxOfHealth(base);
    expect(state).toMatchObject({ state: "off", reason: "check_failed" });
    expect(state.detail).toMatch(/could not start/);
  });

  test("a sibling folder that cannot be made fails the check as check_failed, frees the lock and leaves no folder", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" });
    // the check's own folder is made; the sibling folder is not
    mkdirFails.under = s.workDir;
    mkdirFails.allowed = 1;
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const health = slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json());
    expect(health.busy).toBe(false);
    expect(health.sandbox).toMatchObject({ state: "off", reason: "check_failed" });
    expect(health.sandbox.detail).toMatch(/^the self-test could not start: ENOSPC/);
    // nothing ran, and the check's own folder is gone
    expect(() => readFileSync(lr.abiLog)).toThrow();
    expect(() => readFileSync(lr.runsLog)).toThrow();
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("SANDBOX_PROBE defaults to the file the image ships", () => {
    const c = loadConfig(
      { ORCA_VERSION: "2.5.0", OPENSCAD_VERSION: "2026.11-RC0" },
      "/opt/node/bin/node",
    );
    expect(c.sandboxProbe).toBe("/opt/platehouse/sandbox-probe.stl");
  });
});

// The start-up check holds the heavy-job lock, so a job that arrives while it
// runs is 409 busy (the caller retries) and never a sandbox answer.
describe("start-up sandbox check: the lock and the retries", () => {
  const lines = (file: string) => readFileSync(file, "utf8").trim().split("\n").length;
  const healthOf = async (base: string) =>
    slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json());
  // A retry timer that runs nothing by itself: each retry waits in `due` until
  // the test calls its run().
  function heldRetries(): {
    timer: NonNullable<SlicerConfig["sandboxRetryTimer"]>;
    due: Array<{ delayMs: number; run: () => void; cancelled: boolean }>;
  } {
    const due: Array<{ delayMs: number; run: () => void; cancelled: boolean }> = [];
    return {
      due,
      timer: (run, delayMs) => {
        const entry = { delayMs, run, cancelled: false };
        due.push(entry);
        return {
          cancel() {
            entry.cancelled = true;
          },
        };
      },
    };
  }
  const routes = (base: string) => [
    () => postSlice(base, sliceable()),
    () => fetch(`${base}/v1/step/glb`, { method: "POST", body: "ISO-10303-21;" }),
    () => fetch(`${base}/v1/scad/png`, { method: "POST", body: "cube(10);" }),
    () => fetch(`${base}/v1/scad/stl`, { method: "POST", body: "cube(10);" }),
    () =>
      fetch(`${base}/v1/stl/png`, {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: "solid x\nendsolid x\n",
      }),
  ];

  test("while the check runs, health says checking and busy, and every heavy route is 409 busy", async () => {
    const s = setup({ scadTimeoutSeconds: 2 });
    // The probe render hangs until the cap, so the check holds the lock.
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { probe: "hang" });
    const base = await start({ ...s.config, landrunBin: lr.bin }, false);
    await waitForFile(lr.runsLog);
    const during = await healthOf(base);
    expect(during.busy).toBe(true);
    expect(during.sandbox).toEqual({
      state: "checking",
      reason: null,
      detail: null,
      allowUnsandboxed: false,
    });
    for (const send of routes(base)) {
      const res = await send();
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: "busy" });
    }
    // nothing but the check ran
    expect(() => readFileSync(s.fake.argsLog)).toThrow();
    expect(lines(lr.runsLog)).toBe(1);

    await waitFor(async () => (await healthOf(base)).sandbox.state !== "checking");
    const after = await healthOf(base);
    expect(after.busy).toBe(false);
    expect(after.sandbox).toMatchObject({ state: "off", reason: "check_failed" });
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("after a pass health is on and not busy, and a job is not delayed by a second check", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const health = await healthOf(base);
    expect(health.busy).toBe(false);
    expect(health.sandbox.state).toBe("on");
    expect((await postSlice(base, sliceable())).status).toBe(200);
    expect(lines(lr.abiLog)).toBe(1);
    // the self-test's four cases, and nothing more
    expect(lines(lr.runsLog)).toBe(4);
  });

  test("an old kernel is final: every heavy route is 503 old_kernel without running a program, and no second check runs", async () => {
    const s = setup({ sandboxRetry: { initialMs: 30, maxMs: 30, busyMs: 10 } });
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { abi: 5 });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const health = await healthOf(base);
    expect(health.busy).toBe(false);
    expect(health.sandbox).toMatchObject({ state: "off", reason: "old_kernel" });
    expect(health.sandbox.detail).toContain("the kernel's Landlock ABI is 5, below the 6");
    for (const send of routes(base)) {
      const res = await send();
      expect(res.status).toBe(503);
      expect(slicerContract.sandboxOff.parse(await res.json())).toEqual({
        error: "sandbox_off",
        reason: "old_kernel",
        detail: health.sandbox.detail,
      });
    }
    // well past the retry delay: still one strict run, and no program ran
    await new Promise((r) => setTimeout(r, 300));
    expect(lines(lr.abiLog)).toBe(1);
    expect(() => readFileSync(lr.runsLog)).toThrow();
    expect(() => readFileSync(lr.argsLog)).toThrow();
    expect(() => readFileSync(s.fake.argsLog)).toThrow();
    expect(readdirSync(s.workDir)).toEqual([]);
    expect((await healthOf(base)).sandbox.reason).toBe("old_kernel");
  });

  test("a 503 comes before the body is read, so a large body is not waited for", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { abi: 5 });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const res = await headersOnly(sliceUrl(base, P1S, 1), {
      "content-type": "application/octet-stream",
      "content-length": String(LIMITS.sliceBodyBytes),
    });
    expect(res.status).toBe(503);
    expect(JSON.parse(res.body)).toMatchObject({ error: "sandbox_off", reason: "old_kernel" });
  });

  test("a check_failed is tried again after the back-off, until a check passes", async () => {
    const retries = heldRetries();
    const s = setup({
      sandboxRetry: { initialMs: 50, maxMs: 100, busyMs: 10 },
      sandboxRetryTimer: retries.timer,
    });
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { probe: "read" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    expect((await healthOf(base)).sandbox.reason).toBe("check_failed");
    // the first probe case reads, so the check stops after its first run
    expect(lines(lr.runsLog)).toBe(1);
    expect(retries.due.map((d) => d.delayMs)).toEqual([50]);
    retries.due.at(-1)?.run();
    await waitFor(() => retries.due.length === 2);
    expect(lines(lr.runsLog)).toBe(2);
    retries.due.at(-1)?.run();
    await waitFor(() => retries.due.length === 3);
    expect(lines(lr.runsLog)).toBe(3);
    // the wait doubles, then stays at maxMs
    expect(retries.due.map((d) => d.delayMs)).toEqual([50, 100, 100]);
    lr.setProbe("blocked");
    retries.due.at(-1)?.run();
    await waitFor(async () => (await healthOf(base)).sandbox.state === "on");
    // three failed one-run checks, then the passing check's four cases
    expect(lines(lr.runsLog)).toBe(7);
    // a pass is final: it scheduled no retry
    expect(retries.due).toHaveLength(3);
  });

  test("the retry delays are 60 s, doubling up to 900 s, and a busy lock is tried again after 5 s", () => {
    expect(SANDBOX_RETRY).toEqual({ initialMs: 60_000, maxMs: 900_000, busyMs: 5_000 });
    expect([1, 2, 3, 4, 5, 6, 40].map((n) => retryDelayMs(n))).toEqual([
      60_000, 120_000, 240_000, 480_000, 900_000, 900_000, 900_000,
    ]);
  });

  test("a retry that falls due while a job holds the lock waits for it, then runs", async () => {
    const retries = heldRetries();
    const s = setup(
      {
        allowUnsandboxed: true,
        sandboxRetry: { initialMs: 800, maxMs: 800, busyMs: 20 },
        sandboxRetryTimer: retries.timer,
      },
      { kind: "sleep" },
    );
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { probe: "other" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    expect(lines(lr.runsLog)).toBe(1);
    expect(retries.due.map((d) => d.delayMs)).toEqual([800]);
    // an unsandboxed slice takes the lock and holds it until the test ends its Orca
    const slice = postSlice(base, sliceable());
    await waitForFile(s.fake.pids);
    lr.setProbe("blocked");
    // the retry falls due while the slice holds the lock, and does not run
    retries.due[0]?.run();
    expect(retries.due.map((d) => d.delayMs)).toEqual([800, 20]);
    expect(lines(lr.runsLog)).toBe(1);
    expect((await healthOf(base)).sandbox.state).toBe("off");
    const pids = readFileSync(s.fake.pids, "utf8").trim().split(" ").map(Number);
    // a torn read would give 0, and process.kill(0) signals the test runner's own group
    if (pids.length !== 2 || !pids.every((pid) => Number.isInteger(pid) && pid > 1)) {
      throw new Error(`pids.txt did not hold two process ids: ${JSON.stringify(pids)}`);
    }
    for (const pid of pids) process.kill(pid, "SIGKILL");
    expect((await slice).status).toBe(200);
    // the lock is freed after the answer is sent
    await waitFor(async () => !(await healthOf(base)).busy);
    retries.due[1]?.run();
    await waitFor(async () => (await healthOf(base)).sandbox.state === "on");
    // the failed check's one run, then the passing check's four cases
    expect(lines(lr.runsLog)).toBe(5);
    // a pass schedules nothing
    expect(retries.due).toHaveLength(2);
  }, 15_000);

  test("the default retry timer is unref'd, runs once after its delay, and cancel() stops it", async () => {
    let ran = 0;
    const spy = vi.spyOn(globalThis, "setTimeout");
    let handle: NodeJS.Timeout;
    try {
      const before = spy.mock.results.length;
      defaultSandboxRetryTimer(() => {
        ran += 1;
      }, 20);
      handle = spy.mock.results[before]?.value as NodeJS.Timeout;
    } finally {
      spy.mockRestore();
    }
    expect(handle.hasRef()).toBe(false);
    await waitFor(() => ran === 1);
    defaultSandboxRetryTimer(() => {
      ran += 1;
    }, 20).cancel();
    // A later timer that is not cancelled: Node runs timers in the order they come due,
    // so if the cancelled one were going to run, it would have run before this one.
    let ranWhenLaterFired: number | undefined;
    defaultSandboxRetryTimer(() => {
      ran += 1;
      ranWhenLaterFired = ran;
    }, 40);
    await waitFor(() => ranWhenLaterFired !== undefined);
    // the first fired once, the cancelled one never, and the later one once
    expect(ranWhenLaterFired).toBe(2);
  });

  test("close() cancels a pending retry", async () => {
    const retries = heldRetries();
    const s = setup({
      sandboxRetry: { initialMs: 60, maxMs: 60, busyMs: 20 },
      sandboxRetryTimer: retries.timer,
    });
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { probe: "other" });
    await start({ ...s.config, landrunBin: lr.bin });
    expect(lines(lr.runsLog)).toBe(1);
    expect(retries.due.map((d) => d.delayMs)).toEqual([60]);
    await running.pop()?.close();
    expect(retries.due[0]?.cancelled).toBe(true);
    // a timer that fired while close() ran still starts no check
    retries.due[0]?.run();
    // The proof that no check started: a check makes its job folder synchronously,
    // before any await, so an empty work folder means none began. The runs count
    // and the retries length below are extra guards.
    expect(readdirSync(s.workDir)).toEqual([]);
    expect(lines(lr.runsLog)).toBe(1);
    expect(retries.due).toHaveLength(1);
  });

  test("close() while the check runs stops it, leaves no folder and starts no retry", async () => {
    const s = setup({
      scadTimeoutSeconds: 20,
      sandboxRetry: { initialMs: 30, maxMs: 30, busyMs: 10 },
    });
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { probe: "hang" });
    await start({ ...s.config, landrunBin: lr.bin }, false);
    await waitForFile(lr.runsLog);
    await running.pop()?.close();
    await new Promise((r) => setTimeout(r, 200));
    expect(lines(lr.runsLog)).toBe(1);
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("close() between the ABI check and the probe render stops the render at once", async () => {
    const s = setup({ scadTimeoutSeconds: 20 });
    const lr = fakeLandrun(
      s.stubs,
      { kind: "ok", content: "solid ok" },
      { abi: 9, abiLingerMs: 1500, probe: "hang" },
    );
    await start({ ...s.config, landrunBin: lr.bin }, false);
    await waitForFile(lr.abiLog);
    await new Promise((r) => setTimeout(r, 200));
    const asked = Date.now();
    await running.pop()?.close();
    expect(Date.now() - asked).toBeLessThan(5000);
    expect(readdirSync(s.workDir)).toEqual([]);
  }, 30_000);

  test("health reports the time caps and the upload time", async () => {
    const s = setup({ sliceTimeoutSeconds: 31, scadTimeoutSeconds: 32, stepTimeoutSeconds: 33 });
    const base = await start(s.config);
    expect((await healthOf(base)).timeouts).toEqual({
      sliceSeconds: 31,
      scadSeconds: 32,
      stepSeconds: 33,
      uploadSeconds: 600,
    });
  });
});

// With SLICER_ALLOW_UNSANDBOXED a slice and a STEP conversion still run while
// the sandbox is off; renders and STL pictures never do.
describe("SLICER_ALLOW_UNSANDBOXED", () => {
  const VERSIONS = { ORCA_VERSION: "2.5.0", OPENSCAD_VERSION: "2026.11-RC0" };
  const logged = () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    return { lines, restore: () => spy.mockRestore() };
  };

  test("is false unless it is set to true, and refuses any other value, naming the key", () => {
    expect(loadConfig(VERSIONS, "/opt/node/bin/node").allowUnsandboxed).toBe(false);
    expect(
      loadConfig({ ...VERSIONS, SLICER_ALLOW_UNSANDBOXED: "false" }, "/opt/node/bin/node")
        .allowUnsandboxed,
    ).toBe(false);
    expect(
      loadConfig({ ...VERSIONS, SLICER_ALLOW_UNSANDBOXED: "true" }, "/opt/node/bin/node")
        .allowUnsandboxed,
    ).toBe(true);
    for (const bad of ["1", "yes", "TRUE", ""]) {
      expect(() =>
        loadConfig({ ...VERSIONS, SLICER_ALLOW_UNSANDBOXED: bad }, "/opt/node/bin/node"),
      ).toThrow(/SLICER_ALLOW_UNSANDBOXED/);
    }
  });

  test("an old kernel with it set: a slice and a STEP conversion run, renders and STL pictures are 503", async () => {
    const s = setup({ allowUnsandboxed: true });
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { abi: 5 });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const health = slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json());
    expect(health.sandbox).toMatchObject({
      state: "off",
      reason: "old_kernel",
      allowUnsandboxed: true,
    });
    const log = logged();
    try {
      const slice = await postSlice(base, sliceable());
      expect(slice.status).toBe(200);
      expect(slicerContract.sliceResult.parse(await slice.json()).status).toBe("ok");
      const step = await fetch(`${base}/v1/step/glb`, { method: "POST", body: "ISO-10303-21;" });
      expect(step.status).toBe(200);
      expect(await step.text()).toBe("glTF");
    } finally {
      log.restore();
    }
    // each unsandboxed run is logged once
    expect(log.lines.filter((l) => l.includes("runs without the sandbox"))).toHaveLength(2);
    for (const url of ["scad/png", "scad/stl"]) {
      const res = await fetch(`${base}/v1/${url}`, { method: "POST", body: "cube(10);" });
      expect(res.status).toBe(503);
      expect(slicerContract.sandboxOff.parse(await res.json()).reason).toBe("old_kernel");
    }
    const stl = await fetch(`${base}/v1/stl/png`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: "solid x\nendsolid x\n",
    });
    expect(stl.status).toBe(503);
    // no render ran
    expect(() => readFileSync(lr.runsLog)).toThrow();
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("with it set and the sandbox on, nothing is logged as unsandboxed", async () => {
    const s = setup({ allowUnsandboxed: true });
    const base = await start(s.config);
    const log = logged();
    try {
      expect((await postSlice(base, sliceable())).status).toBe(200);
    } finally {
      log.restore();
    }
    expect(log.lines.some((l) => l.includes("without the sandbox"))).toBe(false);
  });

  test("without it set, a slice and a STEP conversion are 503 while the sandbox is off", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { abi: 5 });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    expect((await postSlice(base, sliceable())).status).toBe(503);
    const step = await fetch(`${base}/v1/step/glb`, { method: "POST", body: "ISO-10303-21;" });
    expect(step.status).toBe(503);
  });
});

// The self-test also fails on a kernel whose Landlock ABI is below 6 (the
// maintainer, 2026-11-11; the test host runs kernel 6.17), as old_kernel.
// landrun runs best effort, so it would sandbox OpenSCAD with whatever an old
// kernel offers; ABI 6 is the first with every right this sandbox counts on
// (signal and abstract socket scoping, on top of TCP and the filesystem
// rules). landrun reports the ABI only when it runs without --best-effort, so
// the check runs it that way. Only a number below 6 is old_kernel: an answer
// that names no ABI is check_failed.
describe("sandbox self-test: Landlock ABI", () => {
  const healthOf = async (base: string) =>
    slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json());
  const logged = () => {
    const lines: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    return { lines, restore: () => spy.mockRestore() };
  };

  test.each([0, 5])(
    "a kernel with Landlock ABI %i is old_kernel, saying why in health and the log",
    async (abi) => {
      const s = setup();
      const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { abi });
      const log = logged();
      let base: string;
      try {
        base = await start({ ...s.config, landrunBin: lr.bin });
      } finally {
        log.restore();
      }
      const { sandbox } = await healthOf(base);
      expect(sandbox.state).toBe("off");
      expect(sandbox.reason).toBe("old_kernel");
      expect(sandbox.detail).toContain(`the kernel's Landlock ABI is ${abi}, below the 6`);
      expect(
        log.lines.some(
          (l) =>
            l.includes("sandbox self-test: FAILED") &&
            l.includes(`the kernel's Landlock ABI is ${abi}, below the 6`),
        ),
      ).toBe(true);
      // the ABI check ran once, and neither the probe import nor a render ran
      expect(readFileSync(lr.abiLog, "utf8").trim().split("\n")).toHaveLength(1);
      expect(() => readFileSync(lr.runsLog)).toThrow();
    },
  );

  test.each([6, 8, 9])("a kernel with Landlock ABI %i is on", async (abi) => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { abi });
    const log = logged();
    let base: string;
    try {
      base = await start({ ...s.config, landrunBin: lr.bin });
    } finally {
      log.restore();
    }
    expect((await healthOf(base)).sandbox.state).toBe("on");
    // ABI 9 is what landrun asks for, so it only shows the kernel has at least 9
    const shown = abi >= 9 ? "Landlock ABI 9 or newer" : `Landlock ABI ${abi};`;
    expect(log.lines.some((l) => l.includes("sandbox self-test: ok") && l.includes(shown))).toBe(
      true,
    );
    expect(readFileSync(lr.abiLog, "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("an answer that names no ABI proves nothing: check_failed, never old_kernel, and checked again", async () => {
    const s = setup({ sandboxRetry: { initialMs: 60, maxMs: 60, busyMs: 20 } });
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { abi: "garbled" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const { sandbox } = await healthOf(base);
    expect(sandbox.state).toBe("off");
    expect(sandbox.reason).toBe("check_failed");
    expect(sandbox.detail).toMatch(/inconclusive/);
    expect(sandbox.detail).toMatch(/Landlock ABI/);
    lr.setAbi(7);
    await waitFor(async () => (await healthOf(base)).sandbox.state === "on");
    const res = await fetch(`${base}/v1/scad/stl`, { method: "POST", body: "cube(10);" });
    expect(res.status).toBe(200);
  });

  test("the ABI check runs landrun with the render's own rules, without --best-effort, under prlimit", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { abi: "garbled" });
    await start({ ...s.config, landrunBin: lr.bin });
    // the garbled ABI answer stops the self-test there, so prlimit's latest
    // run is the ABI check
    const args = readFileSync(s.prlimit.argsLog, "utf8").trimEnd().split("\n");
    const at = args.indexOf("--");
    expect(args[at + 1]).toBe(lr.bin);
    const landrun = args.slice(at + 2);
    expect(landrun).not.toContain("--best-effort");
    expect(landrun).toContain("--rox");
    expect(landrun).toContain("--rw");
    const cmd = landrun.slice(landrun.indexOf("--") + 1);
    expect(cmd).toEqual(["/opt/openscad/AppRun", "--version"]);
  });
});

describe("sandbox self-test: the kernel cause", () => {
  const healthBody = async (base: string, query = "") =>
    (await (await fetch(`${base}/v1/health${query}`)).json()) as {
      sandbox: { state: string; reason: string | null; detail: string | null; kernel?: string };
    };
  const abiRuns = (log: string) => readFileSync(log, "utf8").trim().split("\n").length;
  const RETRY = { initialMs: 30, maxMs: 30, busyMs: 10 };

  const CAUSES = [
    {
      name: "ABI 5 on 6.11.0",
      abi: 5,
      release: "6.11.0",
      cause: "too_old",
      suffix: "; the kernel is Linux 6.11.0, older than 6.12",
    },
    {
      name: "ABI 0 on 6.12.3",
      abi: 0,
      release: "6.12.3",
      cause: "landlock_off",
      suffix:
        "; the kernel is Linux 6.12.3, 6.12 or newer, so Landlock is turned off in it or the container runtime blocks it; the kernel's security modules could not be read, so it is either",
    },
    {
      name: "ABI 5 on 6.12.3",
      abi: 5,
      release: "6.12.3",
      cause: "landlock_fix_missing",
      suffix:
        "; the kernel is Linux 6.12.3, 6.12 or newer, without the 2025 Landlock fix (in 6.12.24, 6.13.12, 6.14.3 and 6.15 or newer): update it",
    },
    {
      name: "ABI 3 on 6.12.0",
      abi: 3,
      release: "6.12.0",
      cause: "unknown",
      suffix: "; the kernel is Linux 6.12.0, which does not offer the sandbox this server needs",
    },
    {
      name: "ABI 5 on garbage",
      abi: 5,
      release: "garbage",
      cause: "unknown",
      suffix: "; the kernel is Linux garbage, which does not offer the sandbox this server needs",
    },
  ] as const;

  test.each(CAUSES)(
    "$name is old_kernel with cause $cause, its words in the detail and no retry",
    async ({ abi, release, cause, suffix }) => {
      const s = setup({
        sandboxRetry: RETRY,
        kernelInfo: () => ({ release, lsm: null }),
      });
      const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { abi });
      const base = await start({ ...s.config, landrunBin: lr.bin });
      const { sandbox } = await healthBody(base, "?kernel=1");
      expect(sandbox.state).toBe("off");
      expect(sandbox.reason).toBe("old_kernel");
      expect(sandbox.kernel).toBe(cause);
      expect(sandbox.detail?.endsWith(suffix)).toBe(true);
      expect(sandbox.detail).toContain(`the kernel's Landlock ABI is ${abi}, below the 6`);
      await new Promise((r) => setTimeout(r, 150));
      expect(abiRuns(lr.abiLog)).toBe(1);
      expect((await healthBody(base)).sandbox.reason).toBe("old_kernel");
    },
  );

  test.each([
    ["lockdown,capability,yama", "landlock is not among the kernel's security modules"],
    ["capability,landlock,yama", "landlock is among the kernel's security modules"],
    [null, "the kernel's security modules could not be read, so it is either"],
  ])("ABI 0 on 6.12.3 with security modules %j says its sub-case", async (lsm, words) => {
    const s = setup({ kernelInfo: () => ({ release: "6.12.3", lsm }) });
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { abi: 0 });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const { sandbox } = await healthBody(base);
    expect(sandbox.detail).toContain(words);
  });

  test("a kernel reader that throws is old_kernel, unknown, not retried, and says the release could not be read", async () => {
    const s = setup({
      sandboxRetry: RETRY,
      kernelInfo: () => {
        throw new Error("no uname");
      },
    });
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { abi: 5 });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const { sandbox } = await healthBody(base, "?kernel=1");
    expect(sandbox.state).toBe("off");
    expect(sandbox.reason).toBe("old_kernel");
    expect(sandbox.kernel).toBe("unknown");
    expect(sandbox.detail?.endsWith("; the kernel's release could not be read")).toBe(true);
    await new Promise((r) => setTimeout(r, 150));
    expect(abiRuns(lr.abiLog)).toBe(1);
  });

  test("health has the cause only with ?kernel=1", async () => {
    const s = setup({ kernelInfo: () => ({ release: "6.12.3", lsm: null }) });
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { abi: 0 });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const plain = await healthBody(base);
    expect(Object.hasOwn(plain.sandbox, "kernel")).toBe(false);
    for (const query of ["?kernel=0", "?kernel=", "?kernel=true"]) {
      expect(Object.hasOwn((await healthBody(base, query)).sandbox, "kernel"), query).toBe(false);
    }
    expect((await healthBody(base, "?kernel=1")).sandbox.kernel).toBe("landlock_off");
    // the 503 body is unchanged by the cause
    const res = await fetch(`${base}/v1/scad/stl`, { method: "POST", body: "cube(10);" });
    expect(Object.keys((await res.json()) as object).sort()).toEqual(["detail", "error", "reason"]);
  });

  test("a check_failed has no cause, with or without ?kernel=1", async () => {
    const s = setup({ sandboxRetry: { initialMs: 5000, maxMs: 5000, busyMs: 10 } });
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { probe: "other" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    for (const query of ["", "?kernel=1"]) {
      const { sandbox } = await healthBody(base, query);
      expect(sandbox.reason).toBe("check_failed");
      expect(Object.hasOwn(sandbox, "kernel"), query).toBe(false);
    }
  });

  test("an on sandbox has no cause with ?kernel=1, and every health body parses", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const body = await healthBody(base, "?kernel=1");
    expect(body.sandbox.state).toBe("on");
    expect(Object.hasOwn(body.sandbox, "kernel")).toBe(false);
    expect(slicerContract.health.safeParse(body).success).toBe(true);
  });

  test("an old_kernel health body parses, with and without the cause", async () => {
    const s = setup({ kernelInfo: () => ({ release: "6.12.3", lsm: "capability" }) });
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { abi: 0 });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    for (const query of ["", "?kernel=1"]) {
      const res = await fetch(`${base}/v1/health${query}`);
      expect(slicerContract.health.safeParse(await res.json()).success, query).toBe(true);
    }
  });
});

describe("OpenSCAD and STEP", () => {
  const render = (base: string, kind = "stl") =>
    fetch(`${base}/v1/scad/${kind}`, { method: "POST", body: "cube(10);" });

  // prlimit sets the limits on itself and then runs landrun, which runs
  // OpenSCAD: limits are inherited across exec, so OpenSCAD runs under them.
  // landrun is outside the sandbox's own rules, so prlimit must come first.
  test("OpenSCAD runs under prlimit with CPU-time, address-space, process-count, file-size and core-file limits", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    expect((await render(base)).status).toBe(200);
    const args = readFileSync(s.prlimit.argsLog, "utf8").trimEnd().split("\n");
    const at = args.indexOf("--");
    // CPU time: the 30 s wall cap of this setup on 4 CPUs, plus 60 s
    expect(args.slice(0, at)).toEqual([
      "--cpu=180",
      "--as=4294967296",
      "--nproc=512",
      "--fsize=268435456",
      "--core=0",
    ]);
    expect(args[at + 1]).toBe(lr.bin);
    expect(args.slice(at + 2)).toContain("--best-effort");
  });

  test("CHOOM_BIN defaults to util-linux's choom in the image", () => {
    const c = loadConfig(
      { ORCA_VERSION: "2.5.0", OPENSCAD_VERSION: "2026.11-RC0" },
      "/opt/node/bin/node",
    );
    expect(c.choomBin).toBe("/usr/bin/choom");
  });

  test("PRLIMIT_BIN defaults to util-linux's prlimit in the image", () => {
    const c = loadConfig(
      { ORCA_VERSION: "2.5.0", OPENSCAD_VERSION: "2026.11-RC0" },
      "/opt/node/bin/node",
    );
    expect(c.prlimitBin).toBe("/usr/bin/prlimit");
  });

  test("a render output over 256 MiB is refused with a plain reason, not read", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "big", bytes: 256 * 1024 * 1024 + 1 });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    for (const kind of ["stl", "png"]) {
      const res = await render(base, kind);
      expect(res.status).toBe(422);
      const message = slicerContract.renderError.parse(await res.json()).message;
      expect(message).toContain("over the 256 MiB limit");
      expect(message).toContain(kind.toUpperCase());
    }
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  // prlimit's --fsize: when OpenSCAD writes past the cap the kernel sends it
  // SIGXFSZ, which kills it (the fake landrun sends itself the signal). The
  // answer is a render error with a plain reason, not a 500.
  test("a render the file-size limit stops is 422 render_failed with a plain reason", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "fsize" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    for (const kind of ["stl", "png"]) {
      const res = await render(base, kind);
      expect(res.status).toBe(422);
      const body = slicerContract.renderError.parse(await res.json());
      expect(body.error).toBe("render_failed");
      expect(body.message).toBe(
        `OpenSCAD's ${kind.toUpperCase()} went over the 256 MiB limit for a render, so it was stopped while writing it.`,
      );
    }
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("the output cap lets a file of exactly the limit through and refuses one byte more", () => {
    expect(MAX_RENDER_OUTPUT_BYTES).toBe(256 * 1024 * 1024);
    const file = join(stubDir(), "output.stl");
    writeFileSync(file, "0123456789");
    expect(readOutputFile(file, 10)).toEqual({ ok: true, bytes: Buffer.from("0123456789") });
    expect(readOutputFile(file, 9)).toEqual({ ok: false, size: 10 });
    expect(readOutputFile(join(stubDir(), "gone.stl"), 10)).toEqual({ ok: false, missing: true });
  });

  // Issue #153 item 2: code running inside OpenSCAD could replace its output
  // with a symlink to any file the server can read, and the server, which is
  // not sandboxed, would send that file back as the render. The output is
  // opened without following a link, and anything but a regular file is
  // refused unread; a FIFO is opened without blocking.
  test("a render output that is a symlink, a FIFO or a folder is refused, not read", () => {
    const dir = stubDir();
    const secret = join(dir, "secret.txt");
    writeFileSync(secret, "not for the client");
    const link = join(dir, "output.stl");
    symlinkSync(secret, link);
    expect(readOutputFile(link, MAX_RENDER_OUTPUT_BYTES)).toEqual({
      ok: false,
      notRegular: true,
    });
    const fifo = join(dir, "output.png");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    expect(readOutputFile(fifo, MAX_RENDER_OUTPUT_BYTES)).toEqual({
      ok: false,
      notRegular: true,
    });
    const folder = join(dir, "folder.stl");
    mkdirSync(folder);
    expect(readOutputFile(folder, MAX_RENDER_OUTPUT_BYTES)).toEqual({
      ok: false,
      notRegular: true,
    });
  });

  // A Unix socket cannot be opened (ENXIO on Linux, EOPNOTSUPP on macOS).
  // That refusal must read as a render that left no usable output, a 422,
  // not throw: a throw answers 500, which the app records as a slicer fault
  // (PR #154 review). A name that is gone reads as missing, not as a throw.
  test("a render output that is a Unix socket is refused, not thrown", async () => {
    const dir = stubDir();
    const sock = join(dir, "output.stl");
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(sock, resolve);
    });
    try {
      expect(readOutputFile(sock, MAX_RENDER_OUTPUT_BYTES)).toEqual({
        ok: false,
        notRegular: true,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(readOutputFile(join(dir, "gone.stl"), MAX_RENDER_OUTPUT_BYTES)).toEqual({
      ok: false,
      missing: true,
    });
  });

  test("scad/stl refuses an output OpenSCAD left as a symlink, and sends none of its target", async () => {
    const s = setup();
    const secret = join(s.stubs, "secret.txt");
    writeFileSync(secret, "not for the client");
    const lr = fakeLandrun(s.stubs, { kind: "symlink", target: secret });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const res = await fetch(`${base}/v1/scad/stl`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "cube(10);",
    });
    expect(res.status).toBe(422);
    const text = await res.text();
    expect(text).not.toContain("not for the client");
    const body = slicerContract.renderError.parse(JSON.parse(text));
    expect(body.error).toBe("render_failed");
    expect(body.message).toBe("OpenSCAD's STL output was not a regular file, so it was not read.");
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("scad/stl runs OpenSCAD through landrun and returns the STL", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const res = await fetch(`${base}/v1/scad/stl`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "cube(10);",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("model/stl");
    expect(await res.text()).toBe("solid ok");
    const args = readFileSync(lr.argsLog, "utf8").trimEnd().split("\n");
    const at = args.indexOf("--");
    expect(args.slice(at + 1, at + 3)).toEqual(["/opt/openscad/AppRun", "--backend=manifold"]);
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("scad/png returns image/png", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "PNG" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const res = await fetch(`${base}/v1/scad/png`, { method: "POST", body: "cube(10);" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
  });

  test("a render error is 422 render_failed with OpenSCAD's own message", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, {
      kind: "fail",
      stderr: "ERROR: Parser error in file input.scad, line 1",
    });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const res = await fetch(`${base}/v1/scad/stl`, { method: "POST", body: "cube(" });
    expect(res.status).toBe(422);
    const body = slicerContract.renderError.parse(await res.json());
    expect(body.message).toBe("OpenSCAD said: ERROR: Parser error in file input.scad, line 1");
  });

  // OpenSCAD's output is always led in with "OpenSCAD said: ".
  test("a failed render's message from OpenSCAD's output starts with the OpenSCAD lead-in", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "fail", stderr: "ERROR: something odd in input.scad" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const res = await fetch(`${base}/v1/scad/stl`, { method: "POST", body: "cube(" });
    expect(res.status).toBe(422);
    const body = slicerContract.renderError.parse(await res.json());
    expect(body.message).toBe("OpenSCAD said: ERROR: something odd in input.scad");
  });

  test("the slicer's own render sentences carry no lead-in", async () => {
    const s = setup({ scadTimeoutSeconds: 1 });
    const lr = fakeLandrun(s.stubs, { kind: "fsize" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const res = await fetch(`${base}/v1/scad/stl`, { method: "POST", body: "cube(10);" });
    expect(res.status).toBe(422);
    const message = slicerContract.renderError.parse(await res.json()).message;
    expect(message).toMatch(/^OpenSCAD's STL went over the/);
  });

  test("a .scad over 1 MiB is 413", async () => {
    const base = await start(setup().config);
    const res = await headersOnly(`${base}/v1/scad/stl`, {
      "content-type": "text/plain",
      "content-length": String(LIMITS.scadBodyBytes + 1),
    });
    expect(res.status).toBe(413);
  });

  test("step/glb returns the worker's GLB, and a worker failure is 422 convert_failed", async () => {
    const s = setup();
    let base = await start(s.config);
    let res = await fetch(`${base}/v1/step/glb`, { method: "POST", body: "ISO-10303-21;" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("model/gltf-binary");
    expect(await res.text()).toBe("glTF");
    const failing = fakeStepWorker(stubDir(), { kind: "fail", stderr: "no shapes in the file" });
    base = await start({ ...s.config, stepWorker: failing });
    res = await fetch(`${base}/v1/step/glb`, { method: "POST", body: "ISO-10303-21;" });
    expect(res.status).toBe(422);
    expect(slicerContract.convertError.parse(await res.json()).message).toBe(
      "The converter said: no shapes in the file",
    );
  });

  // Review of PR #409, follow-up: the app never holds a slicer answer whole,
  // and a STEP conversion's GLB had no limit. A mesh over
  // LIMITS.stepOutputBytes is refused as 422 convert_failed, never read or
  // sent, and its job folder is emptied as for any other refusal.
  test("a GLB over LIMITS.stepOutputBytes is 422 convert_failed, and one at the limit is sent", async () => {
    // The fake worker writes "glTF": 4 bytes.
    const over = setup({ limits: { ...LIMITS, stepOutputBytes: 3 } });
    let base = await start(over.config);
    let res = await fetch(`${base}/v1/step/glb`, { method: "POST", body: "ISO-10303-21;" });
    expect(res.status).toBe(422);
    const refusal = slicerContract.convertError.parse(await res.json());
    expect(refusal.message).toMatch(/over the .* limit for a mesh/);
    expect(readdirSync(over.config.workDir)).toEqual([]);
    const at = setup({ limits: { ...LIMITS, stepOutputBytes: 4 } });
    base = await start(at.config);
    res = await fetch(`${base}/v1/step/glb`, { method: "POST", body: "ISO-10303-21;" });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("glTF");
  });

  test("the STEP body reaches the worker byte for byte", async () => {
    const s = setup({ stepWorker: fakeStepWorker(stubDir(), { kind: "echo" }) });
    const base = await start(s.config);
    const body = Buffer.alloc(3 * 1024 * 1024);
    for (let i = 0; i < body.length; i++) body[i] = (i * 31 + 7) % 256;
    const res = await fetch(`${base}/v1/step/glb`, { method: "POST", body });
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(body)).toBe(true);
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("a second STEP conversion while one runs is 409 busy at once, and only one worker runs", async () => {
    const stubs = stubDir();
    const log = join(stubs, "step.log");
    const s = setup({ stepWorker: fakeStepWorker(stubs, { kind: "slow", log, ms: 1500 }) });
    const base = await start(s.config);
    const post = () => fetch(`${base}/v1/step/glb`, { method: "POST", body: "ISO-10303-21;" });
    const first = post();
    await waitForFile(log);
    const second = await post();
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: "busy" });
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["start"]);
    expect((await first).status).toBe(200);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["start", "end"]);
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("a STEP file over 256 MiB is 413", async () => {
    const base = await start(setup().config);
    const res = await headersOnly(`${base}/v1/step/glb`, {
      "content-type": "application/octet-stream",
      "content-length": String(LIMITS.stepBodyBytes + 1),
    });
    expect(res.status).toBe(413);
  });
});

// STL previews (issue #316): POST /v1/stl/png renders a PNG of an STL with
// the same OpenSCAD, sandbox, time cap and limits as a .scad render. The STL
// is saved as input.stl in a fresh job folder, and the server writes the
// .scad itself, a single fixed import("input.stl"), so nothing in the body is
// ever read as OpenSCAD code.
describe("STL previews", () => {
  const binaryStl = () => {
    // An 80-byte header, a count of 1 and one 50-byte facet: a valid binary STL.
    const b = Buffer.alloc(84 + 50);
    b.write("platehouse test", 0, "latin1");
    b.writeUInt32LE(1, 80);
    for (const [i, v] of [0, 0, 0, 10, 0, 0, 0, 10, 0].entries()) b.writeFloatLE(v, 96 + i * 4);
    return b;
  };
  const preview = (base: string, body: Buffer | string) =>
    fetch(`${base}/v1/stl/png`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body,
    });

  test("stl/png renders the STL through a fixed import under landrun and prlimit, and returns image/png", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "inputs" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const stl = binaryStl();
    const res = await preview(base, stl);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/png");
    // The fake writes the .scad it was given, then the STL beside it: the
    // wrapper is the fixed import, and the body reached input.stl byte for byte.
    const out = Buffer.from(await res.arrayBuffer());
    const wrapper = 'import("input.stl");\n';
    expect(out.subarray(0, wrapper.length).toString("utf8")).toBe(wrapper);
    expect(out.subarray(wrapper.length).equals(stl)).toBe(true);
    // OpenSCAD's PNG arguments, on the wrapper, with the same limits as a .scad render.
    const args = readFileSync(lr.argsLog, "utf8").trimEnd().split("\n");
    const at = args.indexOf("--");
    expect(args.slice(at + 1)).toEqual([
      "/opt/openscad/AppRun",
      "--imgsize=800,800",
      "--viewall",
      "--autocenter",
      "-o",
      "output.png",
      "input.scad",
    ]);
    expect(args).toContain("--best-effort");
    const limits = readFileSync(s.prlimit.argsLog, "utf8").trimEnd().split("\n");
    expect(limits.slice(0, limits.indexOf("--"))).toEqual([
      "--cpu=180",
      "--as=4294967296",
      "--nproc=512",
      "--fsize=268435456",
      "--core=0",
    ]);
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("an STL OpenSCAD cannot read is 422 render_failed with OpenSCAD's own message", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, {
      kind: "fail",
      stderr: "ERROR: STL import: unexpected end of file in input.stl",
    });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const res = await preview(base, binaryStl());
    expect(res.status).toBe(422);
    const body = slicerContract.renderError.parse(await res.json());
    expect(body.message).toBe(
      "OpenSCAD said: ERROR: STL import: unexpected end of file in input.stl",
    );
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  // OpenSCAD writes a PNG of an empty scene when an import gives it nothing
  // to draw (seen in the image, CI run 44975403164), so a body with no
  // triangles would come back as a blank picture. It is refused before
  // OpenSCAD runs.
  test.each([
    ["text that is not an STL", "this is not an STL file\n"],
    ["an ASCII STL with no facets", "solid empty\nendsolid empty\n"],
    ["a binary STL header with no facets", Buffer.alloc(84)],
    ["fewer bytes than a binary STL header", Buffer.from("solid")],
  ])("%s is 422 render_failed and OpenSCAD never runs", async (_label, body) => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "inputs" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const res = await preview(base, body);
    expect(res.status).toBe(422);
    const parsed = slicerContract.renderError.parse(await res.json());
    expect(parsed.message).toBe(
      "The file is not an STL with at least one triangle, so there is nothing to render.",
    );
    expect(() => readFileSync(lr.argsLog)).toThrow();
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("an ASCII STL with facets is rendered", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "inputs" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const ascii =
      "solid t\n facet normal 0 0 1\n  outer loop\n   vertex 0 0 0\n   vertex 1 0 0\n" +
      "   vertex 0 1 0\n  endloop\n endfacet\nendsolid t\n";
    expect((await preview(base, ascii)).status).toBe(200);
  });

  test("an STL over 256 MiB is 413 before its body is read", async () => {
    const base = await start(setup().config);
    const res = await headersOnly(`${base}/v1/stl/png`, {
      "content-type": "application/octet-stream",
      "content-length": String(LIMITS.stlBodyBytes + 1),
    });
    expect(res.status).toBe(413);
    expect(JSON.parse(res.body)).toEqual({ error: "too_large" });
  });

  test("stl/png is 503 sandbox_off while the sandbox check has failed, as a .scad render is", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "inputs" }, { probe: "read" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const res = await preview(base, binaryStl());
    expect(res.status).toBe(503);
    const body = slicerContract.sandboxOff.parse(await res.json());
    expect(body.reason).toBe("check_failed");
    // the self-test ran and no render did
    expect(readFileSync(lr.runsLog, "utf8").trim().split("\n")).toHaveLength(1);
    expect(() => readFileSync(lr.argsLog)).toThrow();
  });

  test("stl/png is 409 busy while a slice runs, and renders once it is done", async () => {
    const s = setup({ sliceTimeoutSeconds: 3 }, { kind: "sleep" });
    const lr = fakeLandrun(s.stubs, { kind: "inputs" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const first = postSlice(base, sliceable());
    await waitForFile(s.fake.pids);
    const busy = await preview(base, binaryStl());
    expect(busy.status).toBe(409);
    expect(slicerContract.error.parse(await busy.json())).toEqual({ error: "busy" });
    expect((await first).status).toBe(200);
    expect((await preview(base, binaryStl())).status).toBe(200);
  });
});

// The container runs one heavy job at a time: a slice, an OpenSCAD render
// (with its sandbox self-test) or a STEP conversion. Its 4g memory limit is
// sized from a single slice. A request for any of them while one runs gets
// 409 busy at once, before its body is read, so no socket is held waiting.
describe("one heavy job at a time", () => {
  const step = (base: string) =>
    fetch(`${base}/v1/step/glb`, { method: "POST", body: "ISO-10303-21;" });
  const scad = (base: string, kind: "stl" | "png") =>
    fetch(`${base}/v1/scad/${kind}`, { method: "POST", body: "cube(10);" });

  async function expectBusy(res: Response): Promise<void> {
    expect(res.status).toBe(409);
    expect(slicerContract.error.parse(await res.json())).toEqual({ error: "busy" });
  }

  test("STEP and both OpenSCAD routes are 409 busy while a slice runs", async () => {
    const s = setup({ sliceTimeoutSeconds: 3 }, { kind: "sleep" });
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const first = postSlice(base, sliceable());
    await waitForFile(s.fake.pids);
    await expectBusy(await step(base));
    await expectBusy(await scad(base, "stl"));
    await expectBusy(await scad(base, "png"));
    // no render ran, only the start-up self-test's four cases
    expect(readFileSync(lr.runsLog, "utf8").trim().split("\n")).toHaveLength(4);
    expect((await first).status).toBe(200);
    // and once the slice is done, a render runs again
    expect((await scad(base, "stl")).status).toBe(200);
  });

  test("a slice, a render and a second STEP are 409 busy while a STEP conversion runs", async () => {
    const stubs = stubDir();
    const log = join(stubs, "step.log");
    const s = setup({ stepWorker: fakeStepWorker(stubs, { kind: "slow", log, ms: 1500 }) });
    const base = await start(s.config);
    const first = step(base);
    await waitForFile(log);
    const health = slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json());
    expect(health.busy).toBe(true);
    await expectBusy(await postSlice(base, sliceable()));
    await expectBusy(await scad(base, "stl"));
    await expectBusy(await step(base));
    expect(() => readFileSync(s.fake.argsLog)).toThrow();
    expect((await first).status).toBe(200);
    const after = slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json());
    expect(after.busy).toBe(false);
  });

  test("a slice, a STEP conversion and a second render are 409 busy while a render runs", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { renderDelayMs: 1500 });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const first = scad(base, "stl");
    // the self-test's four cases, then the render, which sleeps
    await waitFor(() => lineCount(lr.runsLog) >= 5);
    const health = slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json());
    expect(health.busy).toBe(true);
    await expectBusy(await postSlice(base, sliceable()));
    await expectBusy(await step(base));
    await expectBusy(await scad(base, "stl"));
    expect((await first).status).toBe(200);
    const after = slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json());
    expect(after.busy).toBe(false);
  });

  test("a busy answer comes at once, while the running job still runs", async () => {
    const stubs = stubDir();
    const log = join(stubs, "step.log");
    const s = setup({ stepWorker: fakeStepWorker(stubs, { kind: "slow", log, ms: 2000 }) });
    const base = await start(s.config);
    const first = step(base);
    await waitForFile(log);
    const asked = Date.now();
    await expectBusy(await step(base));
    expect(Date.now() - asked).toBeLessThan(1000);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(["start"]);
    await first;
  });

  // A refusal closes the connection while the client may still be sending a
  // large body. Closed with unread bytes in its receive queue, a socket is
  // reset, and the reset can throw away the answer before the client reads
  // it, so the server lingers: it half-closes, drains what still arrives and
  // drops the socket only once the client has gone or the drain time is up.
  // Sent chunked, a 64 MiB body is 409 on every route. Sent by fetch with its
  // Content-Length, it is 413 on the OpenSCAD routes (over their 1 MiB) and
  // 409 on the others; either way the answer arrives.
  const BIG = 64 * 1024 * 1024;
  test.each([
    ["slice", (base: string) => sliceUrl(base, P1S, 1), 409],
    ["scad/stl", (base: string) => `${base}/v1/scad/stl`, 413],
    ["scad/png", (base: string) => `${base}/v1/scad/png`, 413],
    ["step/glb", (base: string) => `${base}/v1/step/glb`, 409],
  ] as const)(
    "%s: a large body sent while busy still gets its answer, not a reset",
    async (_route, url, declared) => {
      // The first slice outlasts both answers and is then dropped, so the
      // test never waits for its time cap (#545).
      const s = setup({ sliceTimeoutSeconds: 30 }, { kind: "sleep" });
      const base = await start(s.config);
      const drop = new AbortController();
      const first = fetch(sliceUrl(base, P1S, 1), {
        method: "POST",
        body: sliceable(),
        signal: drop.signal,
      }).then(
        () => "answered",
        () => "dropped",
      );
      await waitForFile(s.fake.pids);
      const [shell] = readFileSync(s.fake.pids, "utf8").trim().split(" ").map(Number);
      try {
        const res = await streamChunked(url(base), BIG, { chunk: 1024 * 1024 });
        expect(res).toEqual({ status: 409, body: JSON.stringify({ error: "busy" }) });
        const fetched = await fetch(url(base), { method: "POST", body: Buffer.alloc(BIG, 1) });
        expect(fetched.status).toBe(declared);
        expect(await fetched.json()).toEqual({ error: declared === 409 ? "busy" : "too_large" });
        // The refusals left the running slice alone.
        expect(alive(shell as number)).toBe(true);
      } finally {
        drop.abort();
      }
      expect(await first).toBe("dropped");
      await waitFor(() => !alive(shell as number), 5000);
    },
    // 128 MiB through loopback is real work, so allow for a loaded machine.
    30_000,
  );

  test("an oversized body is still 413 while busy, not 409", async () => {
    const s = setup({ sliceTimeoutSeconds: 3 }, { kind: "sleep" });
    const base = await start(s.config);
    const first = postSlice(base, sliceable());
    await waitForFile(s.fake.pids);
    const res = await headersOnly(`${base}/v1/step/glb`, {
      "content-type": "application/octet-stream",
      "content-length": String(LIMITS.stepBodyBytes + 1),
    });
    expect(res.status).toBe(413);
    await first;
  });
});

// A client that goes away takes its job with it: the program is killed, the
// folder deleted and the lock freed, rather than the job running to its time
// cap while every later request answers 409 busy.
describe("a client that goes away", () => {
  /** POSTs `body`, resolves with the request once the body is out. */
  function send(url: string, body: Buffer | string): Promise<ClientRequest> {
    return new Promise((resolve) => {
      const req = request(url, { method: "POST" }, () => {});
      req.on("error", () => {});
      req.end(body, () => resolve(req));
    });
  }

  // The time caps here are far past every deadline below, so only the
  // disconnect can end a program in time.
  test("the slice's program is killed and the next slice is not 409", async () => {
    const s = setup({ sliceTimeoutSeconds: 30 }, { kind: "sleep" });
    const base = await start(s.config);
    const req = await send(sliceUrl(base, P1S, 1), sliceable());
    await waitForFile(s.fake.pids);
    const [shell, child] = readFileSync(s.fake.pids, "utf8").trim().split(" ").map(Number);
    req.destroy();
    await waitFor(() => !alive(shell as number) && !alive(child as number), 2000);
    await waitFor(() => readdirSync(s.workDir).length === 0, 2000);
    const health = slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json());
    expect(health.busy).toBe(false);
    // The next slice takes the lock (its program starts), and is then dropped too.
    unlinkSync(s.fake.pids);
    const next = await send(sliceUrl(base, P1S, 1), sliceable());
    await waitForFile(s.fake.pids);
    next.destroy();
  });

  test("a STEP conversion's program is killed and the next conversion is not 409", async () => {
    const stubs = stubDir();
    const pidFile = join(stubs, "worker.pid");
    const s = setup({
      stepTimeoutSeconds: 30,
      stepWorker: fakeStepWorker(stubs, { kind: "sleep", pidFile }),
    });
    const base = await start(s.config);
    const req = await send(`${base}/v1/step/glb`, "ISO-10303-21;");
    await waitForFile(pidFile);
    const pid = Number(readFileSync(pidFile, "utf8"));
    req.destroy();
    await waitFor(() => !alive(pid), 2000);
    await waitFor(() => readdirSync(s.workDir).length === 0, 2000);
    const health = slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json());
    expect(health.busy).toBe(false);
    unlinkSync(pidFile);
    const next = await send(`${base}/v1/step/glb`, "ISO-10303-21;");
    await waitForFile(pidFile);
    next.destroy();
  });

  // When a client goes away its job is released at once; the request's own
  // code then runs on and releases again, later. If a program holding the
  // job's pipes delays it (the pipe grace of runGroup), another job can
  // already hold the lock by then. That late release must do nothing: not
  // run the clean-up of leftover processes, which would reach the new job's
  // program, nor free the lock or delete the folder of the job now running.
  test("a late release of a job whose client went away leaves the next job alone", async () => {
    const stubs = stubDir();
    const helperFile = join(stubs, "helper.pid");
    const workerFile = join(stubs, "worker.pid");
    // An Orca stub that leaves a helper in a process group of its own,
    // holding the job's output pipes open after the kill.
    const orca = join(stubs, "orca-holding");
    writeFileSync(
      orca,
      `#!/bin/sh
'${process.execPath}' -e 'const h = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] }); require("node:fs").writeFileSync(process.argv[1], String(h.pid)); h.unref();' '${helperFile}'
sleep 30 &
wait
`,
    );
    chmodSync(orca, 0o755);
    const reaps: number[] = [];
    const s = setup({
      sliceTimeoutSeconds: 30,
      stepTimeoutSeconds: 30,
      stepWorker: fakeStepWorker(stubs, { kind: "sleep", pidFile: workerFile }),
      reap: () => {
        reaps.push(Date.now());
        return [];
      },
    });
    const base = await start({ ...s.config, orcaBin: orca });
    // the start-up check released its own job too
    const before = reaps.length;
    let helper = 0;
    try {
      // Job 1 starts, and its client goes away: released at once.
      const first = await send(sliceUrl(base, P1S, 1), sliceable());
      await waitForFile(helperFile);
      helper = Number(readFileSync(helperFile, "utf8"));
      first.destroy();
      await waitFor(() => reaps.length === before + 1, 2000);
      // Job 2 takes the lock at once and runs its program.
      const second = await send(`${base}/v1/step/glb`, "ISO-10303-21;");
      await waitForFile(workerFile);
      const worker = Number(readFileSync(workerFile, "utf8"));
      const folders = readdirSync(s.workDir);
      expect(folders).toHaveLength(1);
      // Job 1's code resumes once the pipe grace is up (2 s) and releases
      // again; give it time, and check that job 2 is untouched.
      await new Promise((r) => setTimeout(r, PIPE_GRACE_MS + 800));
      expect(reaps).toHaveLength(before + 1);
      expect(alive(worker)).toBe(true);
      expect(readdirSync(s.workDir)).toEqual(folders);
      const health = slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json());
      expect(health.busy).toBe(true);
      second.destroy();
    } finally {
      if (helper) {
        try {
          process.kill(helper, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
  }, 15_000);
});

// Node's default requestTimeout (300 s) counts from the first byte of a
// request until its whole body has arrived, and answers 408 past it. The
// largest legitimate body is a 512 MiB .3mf, so the server sets its own
// limits: long enough for that body at 1 MiB/s plus the longest time cap,
// and never off (0 would let a stalled client hold a socket forever).
describe("request timeouts", () => {
  const MIB = 1024 * 1024;
  const longestUploadSeconds = LIMITS.sliceBodyBytes / MIB; // 512 MiB at 1 MiB/s

  async function serverOf(over: Partial<SlicerConfig>) {
    const slicer = createSlicer(setup(over).config);
    running.push(slicer);
    await new Promise<void>((resolve) => slicer.server.listen(0, "127.0.0.1", resolve));
    return slicer.server;
  }

  test("a large body upload is not cut off before its cap", async () => {
    const server = await serverOf({
      sliceTimeoutSeconds: 180,
      scadTimeoutSeconds: 120,
      stepTimeoutSeconds: 120,
    });
    expect(server.requestTimeout).toBeGreaterThan(300_000);
    expect(server.requestTimeout).toBeGreaterThanOrEqual((longestUploadSeconds + 180) * 1000);
  });

  test("the request timeout grows with the longest time cap", async () => {
    const server = await serverOf({
      sliceTimeoutSeconds: 30,
      scadTimeoutSeconds: 30,
      stepTimeoutSeconds: 900,
    });
    expect(server.requestTimeout).toBeGreaterThanOrEqual((longestUploadSeconds + 900) * 1000);
  });

  test("the headers timeout is set, below the request timeout, and neither is off", async () => {
    const server = await serverOf({});
    expect(server.headersTimeout).toBe(60_000);
    expect(server.headersTimeout).toBeLessThanOrEqual(server.requestTimeout);
    expect(server.requestTimeout).toBeGreaterThan(0);
  });
});

// A body that goes wrong (too large with no Content-Length, or a client that
// dies mid-upload) and a job folder that cannot be made must cost that one
// request, never the server: it keeps answering, does not stay busy and
// leaves nothing in WORK_DIR.
describe("a failed request never takes the server down", () => {
  const SMALL = { ...LIMITS, sliceBodyBytes: 1000, scadBodyBytes: 1000, stepBodyBytes: 1000 };
  const ROUTES = [
    ["slice", (base: string) => sliceUrl(base, P1S, 1)],
    ["scad/stl", (base: string) => `${base}/v1/scad/stl`],
    ["scad/png", (base: string) => `${base}/v1/scad/png`],
    ["step/glb", (base: string) => `${base}/v1/step/glb`],
  ] as const;

  async function expectServing(base: string, workDir?: string): Promise<void> {
    const res = await fetch(`${base}/v1/health`);
    expect(res.status).toBe(200);
    const health = slicerContract.health.parse(await res.json());
    expect(health.busy).toBe(false);
    if (workDir) expect(readdirSync(workDir)).toEqual([]);
  }

  test.each(ROUTES)(
    "%s: a chunked body (no Content-Length) that runs past the limit is 413, and the server still answers",
    async (_route, url) => {
      const s = setup({ limits: SMALL });
      const base = await start(s.config);
      const res = await streamChunked(url(base), 64 * 1024, { chunk: 512 });
      expect(res).toEqual({ status: 413, body: JSON.stringify({ error: "too_large" }) });
      await expectServing(base, s.workDir);
      // and the next request is served as normal
      const again = await streamChunked(url(base), 64 * 1024, { chunk: 512 });
      expect(again).toEqual({ status: 413, body: JSON.stringify({ error: "too_large" }) });
    },
  );

  test.each(ROUTES)(
    "%s: a client that dies mid-upload costs only its own request",
    async (_route, url) => {
      const s = setup();
      const base = await start(s.config);
      const res = await streamChunked(url(base), 1024 * 1024, { chunk: 4096, abortAfter: 16384 });
      expect(res).toEqual({ error: "aborted by the client" });
      await waitFor(() => readdirSync(s.workDir).length === 0);
      await expectServing(base, s.workDir);
    },
  );

  test.each(ROUTES)(
    "%s: a job folder that cannot be made is 500, and the server is not left busy",
    async (_route, url) => {
      const s = setup();
      // WORK_DIR is a plain file, so no job folder can be made under it.
      const workDir = join(s.stubs, "work-is-a-file");
      writeFileSync(workDir, "");
      const base = await start({ ...s.config, workDir });
      for (let i = 0; i < 2; i++) {
        const res = await fetch(url(base), { method: "POST", body: sliceable() });
        expect(res.status).toBe(500);
      }
      await expectServing(base);
    },
  );

  // The crash guard's 500 goes out before the body is read, as a refusal
  // does, so it closes the same way: lingering, so a client still sending a
  // large file reads the 500 instead of a reset (ECONNRESET or EPIPE).
  // Chunked, a 64 MiB body reaches the job folder on every route; sent by
  // fetch with its Content-Length it is 413 on the OpenSCAD routes, before
  // any folder is made, and 500 on the others.
  const BIG = 64 * 1024 * 1024;
  test.each([
    ["slice", (base: string) => sliceUrl(base, P1S, 1), 500],
    ["scad/stl", (base: string) => `${base}/v1/scad/stl`, 413],
    ["scad/png", (base: string) => `${base}/v1/scad/png`, 413],
    ["step/glb", (base: string) => `${base}/v1/step/glb`, 500],
  ] as const)(
    "%s: a large body to a job folder that cannot be made still gets its 500, not a reset",
    async (_route, url, declared) => {
      const s = setup();
      const workDir = join(s.stubs, "work-is-a-file");
      writeFileSync(workDir, "");
      const base = await start({ ...s.config, workDir });
      const res = await streamChunked(url(base), BIG, { chunk: 1024 * 1024 });
      expect(res).toEqual({ status: 500, body: "internal error\n" });
      const fetched = await fetch(url(base), { method: "POST", body: Buffer.alloc(BIG, 1) });
      expect(fetched.status).toBe(declared);
      await expectServing(base);
    },
  );

  // The lock is freed even when the job folder cannot be deleted: a delete
  // that throws must not leave the server answering 409 busy to every job
  // while /v1/health still says it is up.
  test("a job folder that cannot be deleted still frees the lock, and the next slice runs", async () => {
    const s = setup();
    const base = await start(s.config);
    rmFails.under = s.workDir;
    for (let i = 0; i < 2; i++) {
      const res = await postSlice(base, sliceable());
      expect(res.status).toBe(200);
      expect(slicerContract.sliceResult.parse(await res.json()).status).toBe("ok");
    }
    await expectServing(base);
  });

  // The sandbox self-test runs in its own folder before the first render. A
  // delete of that folder that fails must not turn a passed check into a 500
  // for the render that triggered it.
  test.each(["stl", "png"])(
    "scad/%s: a render whose self-test folder cannot be deleted still gets its answer",
    async (kind) => {
      const s = setup();
      const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" });
      const base = await start({ ...s.config, landrunBin: lr.bin });
      rmFails.under = s.workDir;
      for (let i = 0; i < 2; i++) {
        const res = await fetch(`${base}/v1/scad/${kind}`, { method: "POST", body: "cube(10);" });
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("solid ok");
      }
      // one self-test of four cases, which passed and was remembered, then the two renders
      expect(readFileSync(lr.runsLog, "utf8").trim().split("\n")).toHaveLength(6);
      await expectServing(base);
    },
  );

  test.each(ROUTES)(
    "%s: a client that dies mid-upload frees the lock even when its folder cannot be deleted",
    async (_route, url) => {
      const s = setup();
      const base = await start(s.config);
      rmFails.under = s.workDir;
      const res = await streamChunked(url(base), 1024 * 1024, { chunk: 4096, abortAfter: 16384 });
      expect(res).toEqual({ error: "aborted by the client" });
      let busy = true;
      const until = Date.now() + 3000;
      while (busy && Date.now() < until) {
        const health = slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json());
        busy = health.busy;
        if (busy) await new Promise((r) => setTimeout(r, 25));
      }
      expect(busy).toBe(false);
      // the folder it could not delete is still there
      expect(readdirSync(s.workDir)).toHaveLength(1);
      rmFails.under = null;
      const next = await postSlice(base, sliceable());
      expect(next.status).toBe(200);
      await expectServing(base);
    },
  );
});

// A job folder that fails to delete would otherwise stay under /work, a 1g
// tmpfs, until the container restarts, and one 512 MiB upload's folder can
// fill half of it. So deletes retry, leftover job folders are swept at
// start-up, after every job, and by a health check that finds /work below
// the floor (WORK_MIN_FREE_MIB) while no job runs, and health fails while
// /work, with no job running, still has less free space than the floor
// after that sweep.
describe("leftover job folders and /work space", () => {
  const JOB_A = "0b6f1d4e-3c2a-4f8e-9a71-5d2c8e6b4a10";
  const JOB_B = "7e2d9c1b-8a4f-4b3e-a6d5-1f0c9b8e7d62";

  test("start-up removes job folders left in WORK_DIR and nothing else", async () => {
    const s = setup();
    mkdirSync(join(s.workDir, JOB_A, "out"), { recursive: true });
    writeFileSync(join(s.workDir, JOB_A, "input.3mf"), "left behind");
    mkdirSync(join(s.workDir, JOB_B));
    // HOME is /work in the image, so other things can live there too
    mkdirSync(join(s.workDir, ".cache"));
    writeFileSync(join(s.workDir, "notes.txt"), "not a job folder");
    await start(s.config);
    expect(readdirSync(s.workDir).sort()).toEqual([".cache", "notes.txt"]);
  });

  test("folders failed deletes left behind are removed after the next job", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    rmFails.under = s.workDir;
    expect((await postSlice(base, sliceable())).status).toBe(200);
    // a render leaves its own folder as well
    const render = await fetch(`${base}/v1/scad/stl`, { method: "POST", body: "cube(1);" });
    expect(render.status).toBe(200);
    expect(readdirSync(s.workDir)).toHaveLength(2);
    rmFails.under = null;
    expect((await postSlice(base, sliceable())).status).toBe(200);
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("a job folder delete retries ENOTEMPTY and EBUSY instead of giving up at once", async () => {
    const s = setup();
    const base = await start(s.config);
    expect((await postSlice(base, sliceable())).status).toBe(200);
    const deletes = rmFails.calls.filter((c) => c.path.startsWith(s.workDir));
    expect(deletes.length).toBeGreaterThan(0);
    for (const d of deletes) {
      expect(d.options).toMatchObject({ recursive: true, force: true });
      expect((d.options as { maxRetries?: number }).maxRetries).toBeGreaterThan(0);
    }
  });

  test("health is 500 with a plain-text reason when /work has less free space than the floor", async () => {
    const s = setup({ workMinFreeBytes: Number.MAX_SAFE_INTEGER });
    const base = await start(s.config);
    const res = await fetch(`${base}/v1/health`);
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await res.text()).toMatch(
      / has \d+ MiB free, below the \d+ MiB floor \(WORK_MIN_FREE_MIB\)\n$/,
    );
  });

  test("a running job's own use of /work never fails health; the floor applies once it is done", async () => {
    const s = setup(
      { sliceTimeoutSeconds: 3, workMinFreeBytes: Number.MAX_SAFE_INTEGER },
      { kind: "sleep" },
    );
    const base = await start(s.config);
    const first = postSlice(base, sliceable());
    await waitForFile(s.fake.pids);
    const during = await fetch(`${base}/v1/health`);
    expect(during.status).toBe(200);
    expect(slicerContract.health.parse(await during.json()).busy).toBe(true);
    expect((await first).status).toBe(200);
    expect((await fetch(`${base}/v1/health`)).status).toBe(500);
  });

  test("health sweeps leftover job folders when /work is below the floor, so it recovers without a job or a restart", async () => {
    const s = setup({ workMinFreeBytes: 640 * 1024 * 1024 });
    const base = await start(s.config);
    // /work is full while any job folder is left in it, and roomy once empty
    workSpace.free = () => (readdirSync(s.workDir).length > 0 ? 0 : 1024 * 1024 * 1024);
    rmFails.under = s.workDir;
    expect((await postSlice(base, sliceable())).status).toBe(200);
    expect(readdirSync(s.workDir)).toHaveLength(1);
    // the folder still will not delete, so health stays 500
    expect((await fetch(`${base}/v1/health`)).status).toBe(500);
    expect(readdirSync(s.workDir)).toHaveLength(1);
    // a moment later it deletes, and the next health check clears it with no
    // job in between
    rmFails.under = null;
    const res = await fetch(`${base}/v1/health`);
    expect(res.status).toBe(200);
    expect(slicerContract.health.parse(await res.json()).busy).toBe(false);
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  test("health above the floor sweeps nothing", async () => {
    const s = setup();
    const base = await start(s.config);
    mkdirSync(join(s.workDir, JOB_A));
    rmFails.calls = [];
    expect((await fetch(`${base}/v1/health`)).status).toBe(200);
    expect(rmFails.calls).toEqual([]);
    expect(readdirSync(s.workDir)).toEqual([JOB_A]);
  });

  test("WORK_MIN_FREE_MIB defaults to 640 MiB and can be set", () => {
    const VERSIONS = { ORCA_VERSION: "2.5.0", OPENSCAD_VERSION: "2026.11-RC0" };
    expect(loadConfig(VERSIONS, "/opt/node/bin/node").workMinFreeBytes).toBe(640 * 1024 * 1024);
    expect(
      loadConfig({ ...VERSIONS, WORK_MIN_FREE_MIB: "100" }, "/opt/node/bin/node").workMinFreeBytes,
    ).toBe(100 * 1024 * 1024);
    expect(() =>
      loadConfig({ ...VERSIONS, WORK_MIN_FREE_MIB: "lots" }, "/opt/node/bin/node"),
    ).toThrow(/WORK_MIN_FREE_MIB/);
  });
});

// OrcaSlicer and the STEP worker run the way OpenSCAD does: prlimit with
// their own limits, then (for a slice) GNU time, then landrun with their own
// rules, then the program. With SLICER_ALLOW_UNSANDBOXED while the sandbox is
// off they run under prlimit only, and landrun never runs.
describe("OrcaSlicer and the STEP worker in the sandbox", () => {
  const argsOf = (file: string) => readFileSync(file, "utf8").trimEnd().split("\n");
  const ORCA_LIMITS = ["--cpu=180", "--nproc=512", "--fsize=1073741824", "--core=0"];
  const STEP_LIMITS = ["--cpu=180", "--nproc=512", `--fsize=${LIMITS.stepOutputBytes}`, "--core=0"];

  test("a slice runs prlimit with Orca's limits, then GNU time, then landrun with Orca's rules, then Orca", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const res = await postSlice(base, sliceable());
    expect(res.status).toBe(200);
    expect(slicerContract.sliceResult.parse(await res.json()).status).toBe("ok");
    const args = argsOf(s.prlimit.argsLog);
    const timeFile = args[args.indexOf("-o") + 1] ?? "";
    const dir = dirname(timeFile);
    expect(dirname(dir)).toBe(s.workDir);
    const orca = argsOf(s.fake.argsLog);
    // Orca's own folder is a subfolder of the job folder; GNU time's report
    // sits in the job folder above it, out of Orca's reach.
    const rules = sandboxRules("orca", sandboxPaths(s.config, join(dir, "orca")));
    expect(rules.rw).toEqual([join(dir, "orca")]);
    expect(orca.at(-1)).toBe(join(dir, "orca", "input.3mf"));
    expect(orca[orca.indexOf("--outputdir") + 1]).toBe(join(dir, "orca", "out"));
    expect(orca[orca.indexOf("--datadir") + 1]).toBe(join(dir, "orca", "data"));
    expect(args).toEqual([
      ...ORCA_LIMITS,
      "--",
      s.config.timeBin,
      "-v",
      "-o",
      join(dir, "time.txt"),
      lr.bin,
      ...landrunArgs({ rules, command: [s.config.orcaBin, ...orca] }),
    ]);
    // landrun ran Orca with only its rules' environment
    expect(argsOf(lr.argsLog)).toEqual(
      landrunArgs({ rules, command: [s.config.orcaBin, ...orca] }),
    );
  });

  test("an unsandboxed slice runs prlimit with Orca's limits, then GNU time, then Orca, and no landrun", async () => {
    const s = setup({ allowUnsandboxed: true });
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { abi: 5 });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const res = await postSlice(base, sliceable());
    expect(res.status).toBe(200);
    expect(slicerContract.sliceResult.parse(await res.json()).status).toBe("ok");
    const args = argsOf(s.prlimit.argsLog);
    const dir = dirname(args[args.indexOf("-o") + 1] ?? "");
    expect(args).toEqual([
      ...ORCA_LIMITS,
      "--",
      s.config.timeBin,
      "-v",
      "-o",
      join(dir, "time.txt"),
      s.config.orcaBin,
      ...argsOf(s.fake.argsLog),
    ]);
    expect(() => readFileSync(lr.argsLog)).toThrow();
    expect(() => readFileSync(lr.runsLog)).toThrow();
  });

  test("a STEP conversion runs prlimit with the worker's limits, then landrun with its rules, then the worker", async () => {
    const s = setup();
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const res = await fetch(`${base}/v1/step/glb`, { method: "POST", body: "ISO-10303-21;" });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe("glTF");
    const args = argsOf(s.prlimit.argsLog);
    const dir = dirname(args.at(-1) ?? "");
    expect(dirname(dir)).toBe(s.workDir);
    const command = [
      process.execPath,
      s.config.stepWorker,
      join(dir, "input.stp"),
      join(dir, "output.glb"),
    ];
    expect(args).toEqual([
      ...STEP_LIMITS,
      "--",
      lr.bin,
      ...landrunArgs({ rules: sandboxRules("step", sandboxPaths(s.config, dir)), command }),
    ]);
  });

  test("an unsandboxed STEP conversion runs prlimit with the worker's limits, then the worker, and no landrun", async () => {
    const s = setup({ allowUnsandboxed: true });
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" }, { abi: 5 });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    const res = await fetch(`${base}/v1/step/glb`, { method: "POST", body: "ISO-10303-21;" });
    expect(res.status).toBe(200);
    const args = argsOf(s.prlimit.argsLog);
    const dir = dirname(args.at(-1) ?? "");
    expect(args).toEqual([
      ...STEP_LIMITS,
      "--",
      process.execPath,
      s.config.stepWorker,
      join(dir, "input.stp"),
      join(dir, "output.glb"),
    ]);
    expect(() => readFileSync(lr.argsLog)).toThrow();
    expect(() => readFileSync(lr.runsLog)).toThrow();
  });

  // Orca's result.json sits in a folder the sandbox lets Orca change, so a
  // FIFO there must not hold the server: it is opened without blocking and
  // refused as not a regular file.
  test("a FIFO left as result.json fails the slice at once, and the server stays free", async () => {
    const s = setup({}, { kind: "fifoResult" });
    const base = await start(s.config);
    const res = await postSlice(base, sliceable());
    expect(res.status).toBe(200);
    expect(slicerContract.sliceResult.parse(await res.json())).toMatchObject({
      status: "failed",
      reason: "slicer_error",
      detail: "Orca's result.json was not a regular file, so it was not read.",
    });
    expect(slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json()).busy).toBe(
      false,
    );
    expect(readdirSync(s.workDir)).toEqual([]);
  });

  // OrcaSlicer runs as bin/orca-slicer, with its launcher's environment
  // (launcherEnv in orca-env.ts), not through the AppRun bash launcher, which
  // would need bash and the commands it calls inside the sandbox.
  test("the image's defaults: Orca's own binary and tree, this Node's folder, the app folder", () => {
    const c = loadConfig(
      { ORCA_VERSION: "2.5.0", OPENSCAD_VERSION: "2026.11-RC0" },
      "/opt/node/bin/node",
    );
    expect(c.orcaBin).toBe("/opt/orca/bin/orca-slicer");
    expect(c.orcaDir).toBe("/opt/orca");
    expect(c.nodeDir).toBe("/opt/node");
    expect(c.appDir).toBe("/opt/platehouse/app");
  });
});

// Every folder a sandbox rule names comes from the configuration, and landrun
// takes each list joined with commas. A folder that would let a program run
// any system command, or reach job folders, is refused at start-up.
describe("sandbox folders in the configuration", () => {
  const VERSIONS = { ORCA_VERSION: "2.5.0", OPENSCAD_VERSION: "2026.11-RC0" };
  const NODE = "/opt/node/bin/node";

  test("the image's defaults pass", () => {
    expect(() => loadConfig(VERSIONS, NODE)).not.toThrow();
    expect(loadConfig(VERSIONS, NODE).nodeDir).toBe("/opt/node");
  });

  test.each(["ORCA_DIR", "APP_DIR", "PROFILES_DIR", "OPENSCAD_DIR"])(
    "%s is refused when it is a system folder, under or around WORK_DIR, relative or holds a comma",
    (key) => {
      const bad = [
        "/",
        "/usr",
        "/usr/",
        "/usr/lib",
        "/usr/lib/x86_64-linux-gnu",
        "/work",
        "/work/x",
        "/opt/a,b",
        "relative/folder",
      ];
      for (const value of bad) {
        const env = { ...VERSIONS, [key]: value, ORCA_BIN: "/opt/orca/bin/orca-slicer" };
        // ORCA_BIN must stay inside ORCA_DIR, so it moves with it here.
        if (key === "ORCA_DIR") env.ORCA_BIN = `${value.replace(/\/$/, "")}/bin/orca-slicer`;
        expect(() => loadConfig(env, NODE), `${key}=${value}`).toThrow(
          new RegExp(`invalid slicer configuration: .*${key}`),
        );
      }
    },
  );

  test.each(["/usr/bin", "/bin", "/lib", "/lib64", "/usr/local", "/usr/local/bin"])(
    "ORCA_DIR and OPENSCAD_DIR are refused as %s",
    (folder) => {
      expect(() =>
        loadConfig({ ...VERSIONS, ORCA_DIR: folder, ORCA_BIN: `${folder}/orca-slicer` }, NODE),
      ).toThrow(/ORCA_DIR/);
      expect(() => loadConfig({ ...VERSIONS, OPENSCAD_DIR: folder }, NODE)).toThrow(/OPENSCAD_DIR/);
    },
  );

  // Folders are compared by their real paths: a link that leads to a refused
  // folder (on Ubuntu 24.04 /lib is one, to usr/lib) is refused too.
  test("a folder that is a link to a refused folder is refused", () => {
    const link = join(stubDir(), "looks-harmless");
    symlinkSync("/usr/bin", link);
    expect(() =>
      loadConfig({ ...VERSIONS, ORCA_DIR: link, ORCA_BIN: `${link}/orca-slicer` }, NODE),
    ).toThrow(/ORCA_DIR/);
    expect(() => loadConfig({ ...VERSIONS, APP_DIR: link }, NODE)).toThrow(/APP_DIR/);
  });

  test("a folder that is a link into WORK_DIR is refused", () => {
    const work = tempDir("slicer-work-");
    const job = join(work, "job");
    mkdirSync(job);
    const link = join(stubDir(), "app");
    symlinkSync(job, link);
    expect(() => loadConfig({ ...VERSIONS, WORK_DIR: work, APP_DIR: link }, NODE)).toThrow(
      /APP_DIR/,
    );
  });

  // Each job folder, WORK_DIR/<uuid>, is landrun's --rw rule, and landrun
  // takes each rule list joined with commas.
  test("WORK_DIR is refused when it is relative or holds a comma", () => {
    for (const value of ["work", "./work", "/work,/opt"]) {
      expect(() => loadConfig({ ...VERSIONS, WORK_DIR: value }, NODE), value).toThrow(
        /invalid slicer configuration: .*WORK_DIR/,
      );
    }
  });

  test("a folder that holds WORK_DIR is refused", () => {
    expect(() => loadConfig({ ...VERSIONS, WORK_DIR: "/opt/platehouse/app/work" }, NODE)).toThrow(
      /APP_DIR/,
    );
  });

  test("ORCA_BIN must be inside ORCA_DIR", () => {
    expect(() => loadConfig({ ...VERSIONS, ORCA_BIN: "/usr/bin/bash" }, NODE)).toThrow(/ORCA_BIN/);
    expect(() => loadConfig({ ...VERSIONS, ORCA_BIN: "/opt/orca-other/x" }, NODE)).toThrow(
      /ORCA_BIN/,
    );
  });

  test("ORCA_BIN that is a link inside ORCA_DIR to a file outside it is refused", () => {
    const orca = join(tempDir("slicer-orca-"), "orca");
    mkdirSync(join(orca, "bin"), { recursive: true });
    const outside = join(tempDir("slicer-outside-"), "not-orca");
    writeFileSync(outside, "#!/bin/sh\n");
    symlinkSync(outside, join(orca, "bin", "orca-slicer"));
    expect(() =>
      loadConfig({ ...VERSIONS, ORCA_DIR: orca, ORCA_BIN: join(orca, "bin", "orca-slicer") }, NODE),
    ).toThrow(/ORCA_BIN/);
  });

  test("a Node installed under /usr is refused, since its folder would be /usr", () => {
    expect(() => loadConfig(VERSIONS, "/usr/bin/node")).toThrow(/Node/);
  });

  test("the error names the setting, never its value", () => {
    expect(() => loadConfig({ ...VERSIONS, APP_DIR: "/secret,value" }, NODE)).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining("secret") }),
    );
  });
});

// Every sandboxed program starts as "choom -n 1000 -- prlimit ...", so the
// kernel's OOM killer takes the program first and never the server. The
// self-test uses the same chain as real runs: the ABI check and its four
// renders are five runs. With no choom there is no run at all, and nothing
// falls back to running without it.
describe("choom puts every sandboxed program first in line for the OOM killer", () => {
  const lines = (file: string) =>
    readFileSync(file, "utf8")
      .split("\n")
      .filter((l) => l !== "");
  const SELF_TEST_RUNS = 5;
  const render = (base: string) =>
    fetch(`${base}/v1/scad/stl`, { method: "POST", body: "cube(10);" });
  const sandboxOfHealth = async (base: string) =>
    slicerContract.health.parse(await (await fetch(`${base}/v1/health`)).json()).sandbox;

  test("the self-test, a render, a slice and a STEP conversion each run behind choom -n 1000 --", async () => {
    const s = setup();
    const base = await start(s.config);
    expect(await sandboxOf(base)).toBe("on");
    expect(lines(s.choom.argsLog)).toHaveLength(SELF_TEST_RUNS);
    expect((await render(base)).status).toBe(200);
    expect((await postSlice(base, sliceable())).status).toBe(200);
    const step = await fetch(`${base}/v1/step/glb`, { method: "POST", body: "ISO-10303-21;" });
    expect(step.status).toBe(200);
    const log = lines(s.choom.argsLog);
    expect(log).toHaveLength(SELF_TEST_RUNS + 3);
    for (const line of log) {
      expect(line.startsWith(`-n 1000 -- ${s.prlimit.bin} --cpu=`)).toBe(true);
    }
  });

  test("a choomBin that does not exist makes the self-test check_failed and a slice fail, and nothing runs unsandboxed", async () => {
    const s = setup({ allowUnsandboxed: true, choomBin: "/nonexistent/choom" });
    const lr = fakeLandrun(s.stubs, { kind: "ok", content: "solid ok" });
    const base = await start({ ...s.config, landrunBin: lr.bin });
    expect(await sandboxOfHealth(base)).toMatchObject({ state: "off", reason: "check_failed" });
    // The sandbox is off and unsandboxed runs are allowed, so the slice
    // reaches the spawn: it fails there, and Orca never starts.
    const res = await postSlice(base, sliceable());
    expect(slicerContract.sliceResult.parse(await res.json())).toMatchObject({
      status: "failed",
    });
    expect(() => readFileSync(s.fake.argsLog)).toThrow();
    expect(() => readFileSync(lr.argsLog)).toThrow();
    expect(() => readFileSync(lr.runsLog)).toThrow();
    expect(() => readFileSync(s.prlimit.argsLog)).toThrow();
  });
});
