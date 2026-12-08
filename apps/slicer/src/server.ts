// The slicer server: Slicer HTTP contract v2 on port
// 8080, inside the slicer container. It sits on the internal network only,
// has no auth and holds no secrets, because it opens untrusted files: the app
// sends it a file and gets
// numbers, a render or a mesh back. Plain node:http, no web framework: the
// surface is seven routes, and the container opens untrusted files, so it
// carries as little as it can.
//
// - One heavy job at a time: a slice, an OpenSCAD render (a .scad's, or an
//   STL's preview picture) or a STEP conversion. The container's 4g is sized
//   from a single slice, so a
//   request for any of them while one runs is 409 busy, answered before its
//   body is read and with the connection closed, so no socket waits. The
//   close lingers (closeLingering, guard.ts): the server drains a body still
//   arriving for up to LINGER_MS before it drops the socket, so a client
//   sending a large file reads its 409 instead of a reset. The caller retries.
// - The server sets its own request and headers timeouts (requestTimeouts):
//   Node's default would cut a slow 512 MiB upload off with a 408.
// - Every request works in its own folder under WORK_DIR (/work, a tmpfs),
//   deleted afterwards, success or failure. A delete that fails is logged,
//   never changes the answer, and is tried again: job folders left behind
//   are swept at start-up, after every job, and by a health check that finds
//   WORK_DIR below the floor while no job runs. /v1/health answers 500 while
//   no job runs and WORK_DIR still has less free space than
//   WORK_MIN_FREE_MIB after that sweep, so Docker's health check sees a
//   /work that leftovers have filled.
// - The sandbox self-test runs once at start-up, holding the heavy-job lock
//   like a job (so health shows busy and a request is 409 busy meanwhile),
//   and health reports where it stands (health.sandbox). A job never runs it.
//   A check that fails for any reason but an old kernel runs again after a
//   back-off (SANDBOX_RETRY), never while a job holds the lock; an old
//   kernel is final until restart. While the sandbox is off, a heavy route
//   answers 503 sandbox_off before reading its body, except that a slice or a
//   STEP conversion runs without the sandbox when SLICER_ALLOW_UNSANDBOXED
//   is set (sandboxGate).
// - Every external program runs in its own process group, killed whole at
//   its time cap (SLICE_TIMEOUT_SECONDS, default SLICE_PLATE_SECONDS + 60).
//   OpenSCAD, OrcaSlicer and the STEP worker each start as choom, which
//   makes them the kernel's first OOM victim, then run under prlimit and
//   landrun with their own rules (sandbox.ts); a slice or conversion that
//   SLICER_ALLOW_UNSANDBOXED lets run while the sandbox is off runs under
//   choom and prlimit alone.
// - An error in a request costs that request, never the process (guard.ts):
//   it is answered 500, or its connection is closed, and its job is undone
//   (program killed, folder deleted, lock freed). The 500 closes with the
//   same lingering close as a refusal.
import { randomUUID } from "node:crypto";
import {
  createWriteStream,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import {
  CONTRACT_VERSION,
  type ErrorBody,
  type KernelCause,
  LIMITS,
  type Limits,
  type SandboxOffBody,
  type SandboxState,
  type SliceResult,
  slicerContract,
} from "@platehouse/slicer-contract";
import { readProject } from "@platehouse/threemf";
import { z } from "zod";
import { closeLingering, guardRequests, installCrashGuard, whenRequestFails } from "./guard.js";
import { type KernelInfo, readKernelInfo } from "./kernel.js";
import {
  MOVE_COPY_FILE,
  MOVED_STILL_REFUSED,
  NOT_MOVED,
  type NotMovedReason,
  runMoveWorker,
} from "./move.js";
import {
  bedTooSmall,
  cut,
  isCleanOffBed,
  ORCA_FOLDER,
  orcaArgs,
  SCRATCH_DIRS,
  sliceOutcome,
} from "./orca.js";
import { loadProfiles } from "./profiles.js";
import {
  oomFirst,
  prlimitCommand,
  reapLeftovers,
  runGroup,
  runsUnderTini,
  sandboxPaths,
  sandboxRules,
} from "./sandbox.js";
import {
  renderScad,
  type SandboxCheck,
  SCAD_INPUT,
  STL_INPUT,
  sandboxSelfTest,
  stlProblem,
  writeStlImport,
} from "./scad.js";
import { runStepWorker, STEP_INPUT } from "./step.js";

export interface SlicerConfig {
  port: number;
  workDir: string;
  profilesDir: string;
  /**
   * OrcaSlicer's own binary, bin/orca-slicer in its AppImage tree, run with
   * its launcher's environment (launcherEnv in orca-env.ts), not AppRun.
   */
  orcaBin: string;
  /** OrcaSlicer's extracted AppImage tree, which its sandbox may run code from. */
  orcaDir: string;
  /** GNU time, which reports Orca's peak RSS (time -v). */
  timeBin: string;
  openscadBin: string;
  openscadDir: string;
  landrunBin: string;
  /**
   * util-linux choom, which makes each sandboxed program the kernel's first
   * OOM victim (sandbox.ts).
   */
  choomBin: string;
  /** util-linux prlimit, which sets each sandboxed program's resource limits (sandbox.ts). */
  prlimitBin: string;
  /** A file outside every job folder that the sandbox self-test imports. */
  sandboxProbe: string;
  /** The STEP worker module, run with this Node (normally dist/src/step.js). */
  stepWorker: string;
  /** The move worker module, run with this Node (normally dist/src/move.js). */
  moveWorker: string;
  /** This Node's folder (bin/node inside it), which the STEP worker's sandbox may run code from. */
  nodeDir: string;
  /** The built app, which the STEP worker's sandbox may read (step.js, occt-import-js). */
  appDir: string;
  /** Orca's own per-plate cap, --mstpp. */
  slicePlateSeconds: number;
  /** When the server kills a plate's process group. */
  sliceTimeoutSeconds: number;
  scadTimeoutSeconds: number;
  stepTimeoutSeconds: number;
  orcaVersion: string;
  openscadVersion: string;
  /**
   * /v1/health fails while no job runs and WORK_DIR has less free space than
   * this (WORK_MIN_FREE_MIB).
   */
  workMinFreeBytes: number;
  limits: Limits;
  /**
   * SLICER_ALLOW_UNSANDBOXED: while the sandbox is off, a slice or a STEP
   * conversion still runs (without the sandbox); renders never do.
   */
  allowUnsandboxed: boolean;
  /**
   * The kernel's release and security modules, read when the check finds an
   * old kernel. Default readKernelInfo.
   */
  kernelInfo?: () => KernelInfo;
  /** The start-up check's retry delays; tests shorten them. Default SANDBOX_RETRY. */
  sandboxRetry?: SandboxRetry;
  /**
   * Schedules the start-up check's next retry; tests pass one that they fire
   * by hand. Default defaultSandboxRetryTimer.
   */
  sandboxRetryTimer?: (run: () => void, delayMs: number) => { cancel(): void };
  /**
   * Kill the processes left behind once a job is released (reapLeftovers
   * in sandbox.ts, issue #153). loadConfig turns it on only where the
   * server runs under tini as in the image (runsUnderTini), never on a host
   * where PID 1 has children of its own.
   */
  reapLeftBehind?: boolean;
  /**
   * What release() runs to clean up processes left behind; tests pass a
   * spy. Default: reapLeftovers when reapLeftBehind is on,
   * nothing otherwise.
   */
  reap?: () => number[];
}

/** The delays of the start-up sandbox check's retries, in milliseconds. */
export interface SandboxRetry {
  /** The wait after the first check_failed; it doubles after each one. */
  initialMs: number;
  /** The longest wait. */
  maxMs: number;
  /** The wait when a retry is due but a job holds the lock. */
  busyMs: number;
}

export const SANDBOX_RETRY: SandboxRetry = Object.freeze({
  initialMs: 60_000,
  maxMs: 900_000,
  busyMs: 5_000,
});

/** The wait before the retry that follows the `failures`-th check_failed (1 for the first). */
export function retryDelayMs(failures: number, retry: SandboxRetry = SANDBOX_RETRY): number {
  return Math.min(retry.initialMs * 2 ** Math.max(0, failures - 1), retry.maxMs);
}

/**
 * The start-up check's retry timer: runs `run` once after `delayMs`. It is
 * unref'd, so a pending retry never keeps the process alive, and cancel()
 * stops it.
 */
export function defaultSandboxRetryTimer(run: () => void, delayMs: number): { cancel(): void } {
  const timer = setTimeout(run, delayMs);
  timer.unref();
  return { cancel: () => clearTimeout(timer) };
}

/**
 * What a heavy route does while it holds the lock: "run" in the sandbox,
 * "unsandboxed" (a slice or STEP conversion with SLICER_ALLOW_UNSANDBOXED,
 * the program run under prlimit alone, without landrun), or the 503 body to
 * answer.
 */
export type SandboxGate = "run" | "unsandboxed" | SandboxOffBody;

const seconds = (key: string) =>
  z
    .string()
    .regex(/^\d+$/, `${key} must be a whole number of seconds`)
    .transform(Number)
    .pipe(z.number().int().min(1, `${key} must be at least 1`));

/**
 * The default WORK_MIN_FREE_MIB: room for the largest job the contract
 * takes, a 512 MiB .3mf (LIMITS.sliceBodyBytes), plus 128 MiB for Orca's
 * output and scratch beside it. The 128 MiB is an allowance, not a
 * measurement. With no job running, less free space than this means the
 * next large slice would fail with ENOSPC. The image's /work is a 1g tmpfs,
 * so one leftover folder from a large upload is enough to trip it.
 */
const WORK_MIN_FREE_MIB = 640;
const MIB = 1024 * 1024;

/** Free space /work needs, beyond the input's size, before a plate is moved: the worker's copy and Orca's second run. */
const MOVE_COPY_ROOM_BYTES = 128 * MIB;
/** The move worker's file-size limit beyond the input's size: room for the copy's rewritten parts. */
const MOVE_FILE_MARGIN_BYTES = 64 * MIB;

const envSchema = z.object({
  PORT: z
    .string()
    .regex(/^\d+$/, "PORT must be a port number")
    .transform(Number)
    .pipe(z.number().int().min(1).max(65535))
    .default(8080),
  WORK_DIR: z.string().min(1).default("/work"),
  PROFILES_DIR: z.string().min(1).default("/opt/platehouse/profiles"),
  ORCA_BIN: z.string().min(1).default("/opt/orca/bin/orca-slicer"),
  ORCA_DIR: z.string().min(1).default("/opt/orca"),
  APP_DIR: z.string().min(1).default("/opt/platehouse/app"),
  TIME_BIN: z.string().min(1).default("/usr/bin/time"),
  OPENSCAD_BIN: z.string().min(1).default("/opt/openscad/AppRun"),
  OPENSCAD_DIR: z.string().min(1).default("/opt/openscad"),
  LANDRUN_BIN: z.string().min(1).default("/usr/local/bin/landrun"),
  CHOOM_BIN: z.string().min(1).default("/usr/bin/choom"),
  PRLIMIT_BIN: z.string().min(1).default("/usr/bin/prlimit"),
  SANDBOX_PROBE: z.string().min(1).default("/opt/platehouse/sandbox-probe.stl"),
  STEP_WORKER: z
    .string()
    .min(1)
    .default(fileURLToPath(new URL("./step.js", import.meta.url))),
  MOVE_WORKER: z
    .string()
    .min(1)
    .default(fileURLToPath(new URL("./move.js", import.meta.url))),
  SLICE_PLATE_SECONDS: seconds("SLICE_PLATE_SECONDS").default(120),
  SLICE_TIMEOUT_SECONDS: seconds("SLICE_TIMEOUT_SECONDS").optional(),
  SCAD_TIMEOUT_SECONDS: seconds("SCAD_TIMEOUT_SECONDS").default(120),
  STEP_TIMEOUT_SECONDS: seconds("STEP_TIMEOUT_SECONDS").default(120),
  SLICER_ALLOW_UNSANDBOXED: z
    .enum(["true", "false"], { error: "SLICER_ALLOW_UNSANDBOXED must be true or false" })
    .default("false"),
  WORK_MIN_FREE_MIB: z
    .string()
    .regex(/^\d+$/, "WORK_MIN_FREE_MIB must be a whole number of MiB")
    .transform(Number)
    .default(WORK_MIN_FREE_MIB),
  ORCA_VERSION: z.string({ error: "ORCA_VERSION is required" }).min(1, "ORCA_VERSION is required"),
  OPENSCAD_VERSION: z
    .string({ error: "OPENSCAD_VERSION is required" })
    .min(1, "OPENSCAD_VERSION is required"),
});

export class ConfigError extends Error {
  override name = "ConfigError";
}

/**
 * Folders no sandbox rule may name, by real path: each would let a program
 * run every system command (/usr/bin, /bin, /usr/local/bin) or read and run
 * every system library (/usr/lib, /lib, /lib64), far more than the rules
 * mean to give. Their ancestors are listed too. Only these exact folders are
 * refused: the image's own trees are under /opt.
 */
const TOO_WIDE = new Set([
  "/",
  "/usr",
  "/usr/bin",
  "/bin",
  "/usr/lib",
  "/usr/lib/x86_64-linux-gnu",
  "/lib",
  "/lib64",
  "/usr/local",
  "/usr/local/bin",
]);

/**
 * The real path of `folder` when it exists (its links resolved, as landrun
 * resolves them when it adds the rule), else the path itself, normalised.
 */
function realFolder(folder: string): string {
  try {
    return realpathSync(folder);
  } catch {
    return resolve(folder);
  }
}

/**
 * Why a path cannot go into a landrun rule, or null when it can: it must be
 * absolute (landrun would resolve a relative one from the job folder) and
 * hold no comma (landrun takes each rule list joined with commas).
 */
function rulePathProblem(path: string): string | null {
  if (!isAbsolute(path)) return "must be an absolute path";
  if (path.includes(",")) return "must not contain a comma";
  return null;
}

/**
 * Why `folder` cannot be a sandbox folder, or null when it can: a valid rule
 * path (rulePathProblem) that, by its path and by its real path, is none of
 * TOO_WIDE and neither is WORK_DIR, sits under it, nor holds it, so no rule
 * reaches another job's folder.
 */
function sandboxFolderProblem(folder: string, workDir: string): string | null {
  const problem = rulePathProblem(folder);
  if (problem) return problem;
  const forms = [resolve(folder), realFolder(folder)];
  const works = [resolve(workDir), realFolder(workDir)];
  if (forms.some((f) => TOO_WIDE.has(f))) {
    return "must not be a system folder such as /, /usr, /usr/bin, /usr/lib or /usr/local";
  }
  const within = (inner: string, outer: string) =>
    inner === outer || inner.startsWith(outer === "/" ? "/" : `${outer}/`);
  if (forms.some((f) => works.some((w) => within(f, w) || within(w, f)))) {
    return "must not be WORK_DIR, sit under it, or hold it";
  }
  return null;
}

/**
 * Reads the slicer's configuration from the environment; names a bad key,
 * never a value. `execPath` is the Node that runs the server and the STEP
 * worker (process.execPath); its folder is a sandbox folder too.
 */
export function loadConfig(
  env: NodeJS.ProcessEnv,
  execPath: string = process.execPath,
): SlicerConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`);
    throw new ConfigError(`invalid slicer configuration: ${issues.join("; ")}`);
  }
  const e = parsed.data;
  // The Node running this server runs the worker too (/opt/node/bin/node in
  // the image, so /opt/node).
  const nodeDir = dirname(dirname(execPath));
  const issues: string[] = [];
  // Each job folder, WORK_DIR/<uuid>, is a landrun --rw rule.
  const workProblem = rulePathProblem(e.WORK_DIR);
  if (workProblem) issues.push(`WORK_DIR: ${workProblem}`);
  const folders: [string, string][] = [
    ["ORCA_DIR", e.ORCA_DIR],
    ["APP_DIR", e.APP_DIR],
    ["PROFILES_DIR", e.PROFILES_DIR],
    ["OPENSCAD_DIR", e.OPENSCAD_DIR],
  ];
  for (const [key, folder] of folders) {
    const problem = sandboxFolderProblem(folder, e.WORK_DIR);
    if (problem) issues.push(`${key}: ${problem}`);
  }
  const nodeProblem = sandboxFolderProblem(nodeDir, e.WORK_DIR);
  if (nodeProblem) {
    issues.push(
      `the folder of the Node that runs the slicer (two levels above its binary) ${nodeProblem}`,
    );
  }
  // By real path too: a link inside ORCA_DIR must not lead to a file outside it.
  if (
    !resolve(e.ORCA_BIN).startsWith(`${resolve(e.ORCA_DIR)}/`) ||
    !realFolder(e.ORCA_BIN).startsWith(`${realFolder(e.ORCA_DIR)}/`)
  ) {
    issues.push("ORCA_BIN: must be inside ORCA_DIR");
  }
  if (issues.length > 0) {
    throw new ConfigError(`invalid slicer configuration: ${issues.join("; ")}`);
  }
  return {
    port: e.PORT,
    workDir: e.WORK_DIR,
    profilesDir: e.PROFILES_DIR,
    orcaBin: e.ORCA_BIN,
    orcaDir: e.ORCA_DIR,
    timeBin: e.TIME_BIN,
    openscadBin: e.OPENSCAD_BIN,
    openscadDir: e.OPENSCAD_DIR,
    landrunBin: e.LANDRUN_BIN,
    choomBin: e.CHOOM_BIN,
    prlimitBin: e.PRLIMIT_BIN,
    sandboxProbe: e.SANDBOX_PROBE,
    stepWorker: e.STEP_WORKER,
    moveWorker: e.MOVE_WORKER,
    nodeDir,
    appDir: e.APP_DIR,
    slicePlateSeconds: e.SLICE_PLATE_SECONDS,
    sliceTimeoutSeconds: e.SLICE_TIMEOUT_SECONDS ?? e.SLICE_PLATE_SECONDS + 60,
    scadTimeoutSeconds: e.SCAD_TIMEOUT_SECONDS,
    stepTimeoutSeconds: e.STEP_TIMEOUT_SECONDS,
    orcaVersion: e.ORCA_VERSION,
    openscadVersion: e.OPENSCAD_VERSION,
    workMinFreeBytes: e.WORK_MIN_FREE_MIB * MIB,
    allowUnsandboxed: e.SLICER_ALLOW_UNSANDBOXED === "true",
    limits: LIMITS,
    reapLeftBehind: runsUnderTini(),
  };
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

function sendError(res: ServerResponse, status: number, body: ErrorBody): void {
  send(res, status, body);
}

function sendBytes(res: ServerResponse, contentType: string, bytes: Buffer): void {
  res.writeHead(200, { "content-type": contentType, "content-length": bytes.length });
  res.end(bytes);
}

/**
 * Refuses a request before reading its body (or once a body runs past its
 * limit): answers with Connection: close, then closes the connection so the
 * client stops sending, lingering so the answer is not lost (closeLingering).
 *
 * Node's server ends a Connection: close response by calling the socket's
 * destroySoon(), which destroys it as soon as the answer is flushed, unread
 * body or not: the reset closeLingering exists to prevent. So this
 * connection's destroySoon is replaced with closeLingering before the answer
 * is sent. The server tests post a 64 MiB body while busy to hold this.
 *
 * The connection is taken from res, before the answer is sent. req.socket is
 * no use here: once a body error has made stream.pipeline destroy the
 * request, Node has already set req.socket to null, and calling destroy() on
 * it threw in this callback, outside any try, and ended the process.
 */
function refuseEarly(res: ServerResponse, status: number, body: ErrorBody | SandboxOffBody): void {
  const socket = res.socket;
  if (socket) socket.destroySoon = () => closeLingering(socket);
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
    connection: "close",
  });
  res.end(text, () => {
    if (socket) closeLingering(socket);
  });
}

class TooLarge extends Error {}

/** Streams the body to a file, counting bytes; throws TooLarge past the limit. */
async function saveBody(req: IncomingMessage, file: string, limit: number): Promise<number> {
  let bytes = 0;
  await pipeline(
    req,
    async function* (source: AsyncIterable<Buffer>) {
      for await (const chunk of source) {
        bytes += chunk.length;
        if (bytes > limit) throw new TooLarge();
        yield chunk;
      }
    },
    createWriteStream(file),
  );
  return bytes;
}

function declaredLength(req: IncomingMessage): number | null {
  const v = req.headers["content-length"];
  if (v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Node's requestTimeout counts from a request's first byte until its whole
 * body has arrived (work after that does not count), and answers 408 past
 * it. The largest legitimate body is the 512 MiB .3mf: this allows it
 * UPLOAD_SECONDS (a little under 1 MiB/s), plus the longest time cap and a
 * margin. The headers of a legitimate request arrive in well under a second,
 * so the headers timeout stays at Node's 60 s, set here so it is explicit; it
 * must not exceed the request timeout.
 */
const UPLOAD_SECONDS = 600;
const MARGIN_SECONDS = 60;
const HEADERS_TIMEOUT_MS = 60_000;

export function requestTimeouts(config: SlicerConfig): {
  requestTimeout: number;
  headersTimeout: number;
} {
  const longestCap = Math.max(
    config.sliceTimeoutSeconds,
    config.scadTimeoutSeconds,
    config.stepTimeoutSeconds,
  );
  return {
    requestTimeout: (UPLOAD_SECONDS + longestCap + MARGIN_SECONDS) * 1000,
    headersTimeout: HEADERS_TIMEOUT_MS,
  };
}

/** The name jobDir gives a job folder; the sweep removes nothing else. */
const JOB_DIR_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const ZIP_MAGIC = [Buffer.from("PK\x03\x04", "latin1"), Buffer.from("PK\x05\x06", "latin1")];

export interface Slicer {
  server: Server;
  /**
   * Kills any running program, cancels a pending sandbox check and stops the
   * server.
   */
  close(): Promise<void>;
}

/** The tracker a job hands to runGroup, and a way to kill what it tracks. */
type Tracker = ((kill: (() => void) | null) => void) & { killNow(): void };

/** The one heavy job running (a slice, a render or a STEP conversion). */
interface Job {
  /** Its own folder under WORK_DIR. */
  dir: string;
  /** Passed to every program the job runs, so release() can kill it. */
  track: Tracker;
  /**
   * Kills its program, deletes its folder and frees the lock. Safe to call
   * twice: the crash guard calls it again when the request fails, and it
   * never frees a lock that a later job holds.
   */
  release(): void;
}

export function createSlicer(config: SlicerConfig): Slicer {
  const profiles = loadProfiles(config.profilesDir);
  const menu = new Set(profiles.printers.map((p) => p.id));
  const running = new Set<() => void>();
  // The heavy-job lock: the job holding it, or null.
  let holder: Job | null = null;

  const track = (): Tracker => {
    let current: (() => void) | null = null;
    // Once killNow has run, the job is over, and once close() has run the
    // server is: a program registered after either is killed at once, so
    // nothing starts outside the lock, and a self-test render that starts
    // after the kill pass of close() does not run to its time cap. `closed`
    // is declared further down and is read only when a program registers.
    let over = false;
    const set = (kill: (() => void) | null) => {
      if (current) running.delete(current);
      current = null;
      if (!kill) return;
      if (over || closed) {
        kill();
        return;
      }
      current = kill;
      running.add(kill);
    };
    return Object.assign(set, {
      killNow: () => {
        over = true;
        current?.();
        set(null);
      },
    });
  };

  /**
   * Deletes a job folder, best effort: retries the ENOTEMPTY or EBUSY of a
   * killed program still finishing a write (Node's rmSync retries none by
   * default), then logs a delete that still fails and returns false. It
   * never throws, so it never changes a request's answer; the sweep tries
   * again after the next job.
   */
  const removeJobDir = (dir: string): boolean => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      return true;
    } catch (err) {
      log(
        `job folder ${dir} could not be deleted: ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  };

  /**
   * Removes job folders left under WORK_DIR by a delete that failed. Called
   * at start-up, by a job's release() while that job still holds the lock,
   * and by a health check that finds WORK_DIR below the floor while no job
   * holds it: one heavy job runs at a time, so no other job owns a folder
   * then.
   * Only folders named the way jobDir names them are touched, since HOME is
   * /work in the image and other things can live there. `skip` is the
   * releasing job's own folder, which it has just tried to delete.
   */
  const sweepJobDirs = (skip: string | null): void => {
    let names: string[];
    try {
      names = readdirSync(config.workDir, { withFileTypes: true })
        .filter((e) => e.isDirectory() && JOB_DIR_NAME.test(e.name))
        .map((e) => e.name);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      log(
        `job folders in ${config.workDir} could not be listed: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    for (const name of names) {
      const dir = join(config.workDir, name);
      if (dir === skip) continue;
      if (removeJobDir(dir)) log(`removed leftover job folder ${dir}`);
    }
  };

  /** WORK_DIR's free space in bytes, or null if it cannot be read. */
  const workFreeBytes = (): number | null => {
    try {
      const fs = statfsSync(config.workDir);
      return fs.bavail * fs.bsize;
    } catch {
      return null;
    }
  };

  /**
   * Why /v1/health should fail, or null when it should not. Only checked
   * while no job runs: a running job's own files are not a leak, and its
   * release() sweeps any left behind. With no job running, low free space
   * means leftovers the last sweep could not delete are filling WORK_DIR,
   * so it sweeps again and measures again before failing: a folder that was
   * busy a moment ago often deletes now, and without this nothing would try
   * again until the next job, which a caller may not send to a slicer whose
   * health fails.
   */
  const workSpaceProblem = (): string | null => {
    if (holder) return null;
    let free = workFreeBytes();
    if (free !== null && free < config.workMinFreeBytes) {
      sweepJobDirs(null);
      free = workFreeBytes();
    }
    if (free === null) return `the free space of ${config.workDir} could not be read`;
    if (free >= config.workMinFreeBytes) return null;
    return `${config.workDir} has ${Math.floor(free / MIB)} MiB free, below the ${Math.floor(config.workMinFreeBytes / MIB)} MiB floor (WORK_MIN_FREE_MIB)`;
  };

  sweepJobDirs(null);

  const jobDir = (): string => {
    const dir = join(config.workDir, randomUUID());
    mkdirSync(dir, { recursive: true });
    return dir;
  };

  const reap = config.reap ?? (config.reapLeftBehind ? () => reapLeftovers() : null);

  /**
   * Kills the processes left behind (reap), when the clean-up is on, and
   * logs what it killed. Run only by a job's release(), while that job
   * still holds the lock.
   */
  const reapAfterJob = (): void => {
    if (!reap) return;
    const reaped = reap();
    if (reaped.length > 0) {
      log(`killed ${reaped.length} process(es) left behind by the job: ${reaped.join(", ")}`);
    }
  };

  /**
   * Takes the heavy-job lock and makes the job's folder, or returns null when
   * another job holds the lock. If the folder cannot be made (a full tmpfs,
   * say), the lock is freed again and the error goes to the request.
   */
  const takeJob = (): Job | null => {
    if (holder) return null;
    let dir: string | null = null;
    let released = false;
    const job: Job = {
      dir: "",
      track: track(),
      // The lock is freed whatever happens to the kill or the delete: a lock
      // left held would answer 409 busy to every later job while
      // /v1/health still reports the server up. A folder that cannot be
      // deleted (ENOTEMPTY or EBUSY while a killed program finishes a
      // write) is logged and left behind, and the job's answer stands.
      release: () => {
        if (released) return;
        released = true;
        try {
          job.track.killNow();
          // A program that called setsid() left the group killNow kills and
          // was re-parented to tini; nothing of the job may outlive it, or a
          // sleeping process holds /work files open until a restart.
          reapAfterJob();
          if (dir) removeJobDir(dir);
          if (holder === job) sweepJobDirs(dir);
        } finally {
          if (holder === job) holder = null;
        }
      },
    };
    holder = job;
    whenRequestFails(job.release);
    try {
      dir = jobDir();
    } catch (err) {
      job.release();
      throw err;
    }
    job.dir = dir;
    return job;
  };

  /**
   * Stops the job when its client goes away: if the response is destroyed
   * before it finished, the job is released at once, which kills its program
   * and deletes its folder, instead of running on to its time cap while every
   * later request answers 409 busy. After a normal finish this does nothing,
   * and a release that already ran is not repeated (see takeJob).
   */
  const releaseWhenClientGoes = (res: ServerResponse, job: Job): void => {
    res.on("close", () => {
      if (!res.writableFinished) job.release();
    });
  };

  // The sandbox self-test runs at start-up and holds the heavy-job lock while
  // it does, like a job: health shows busy, and a request is 409 busy, never
  // a sandbox answer. The state it records is what every heavy route checks
  // (sandboxGate). A job never runs the check, so a client going away cannot
  // cut it short.
  let sandbox: SandboxState = {
    state: "checking",
    reason: null,
    detail: null,
    allowUnsandboxed: config.allowUnsandboxed,
  };
  const retry = config.sandboxRetry ?? SANDBOX_RETRY;
  const retryAfter = config.sandboxRetryTimer ?? defaultSandboxRetryTimer;
  let closed = false;
  let retryTimer: { cancel(): void } | null = null;
  let checkFailures = 0;
  let sandboxCheck: Promise<void> = Promise.resolve();

  // The kernel cause of an old_kernel; null otherwise. Health shows it only on ?kernel=1.
  let kernelCauseOfOff: KernelCause | null = null;

  const sandboxState = (): SandboxState => ({ ...sandbox });

  /** Adds the kernel cause on ?kernel=1, to the off state of an old_kernel only. */
  const withKernelCause = (state: SandboxState, url: URL): SandboxState =>
    url.searchParams.get("kernel") === "1" &&
    state.state === "off" &&
    state.reason === "old_kernel" &&
    kernelCauseOfOff !== null
      ? { ...state, kernel: kernelCauseOfOff }
      : state;

  const sandboxOff = (): SandboxOffBody => ({
    error: "sandbox_off",
    reason: sandbox.reason ?? "check_failed",
    detail: sandbox.detail ?? "the sandbox check has not finished",
  });

  const sandboxGate = (kind: "render" | "program"): SandboxGate => {
    if (sandbox.state === "on") return "run";
    if (sandbox.state === "off" && kind === "program" && config.allowUnsandboxed) {
      return "unsandboxed";
    }
    return sandboxOff();
  };

  /**
   * Runs for a job that holds the lock, before it reads its body: answers 503
   * and returns null while the sandbox is off, else the gate's answer. An
   * unsandboxed run is logged once, here.
   */
  const passSandboxGate = (
    res: ServerResponse,
    kind: "render" | "program",
    what: string,
  ): "run" | "unsandboxed" | null => {
    const gate = sandboxGate(kind);
    if (typeof gate === "object") {
      refuseEarly(res, 503, gate);
      return null;
    }
    if (gate === "unsandboxed") {
      log(`${what} runs without the sandbox: it is off and SLICER_ALLOW_UNSANDBOXED is set`);
    }
    return gate;
  };

  const failedCheck = (detail: string): SandboxCheck => ({
    ok: false,
    reason: "check_failed",
    kernel: null,
    detail,
  });

  const scheduleSandboxCheck = (delayMs: number): void => {
    if (closed) return;
    retryTimer = retryAfter(() => {
      retryTimer = null;
      startSandboxCheck();
    }, delayMs);
  };

  const recordSandboxCheck = (result: SandboxCheck): void => {
    log(`sandbox self-test: ${result.ok ? "ok" : "FAILED"}: ${result.detail}`);
    if (result.ok) {
      sandbox = { ...sandbox, state: "on", reason: null, detail: null };
      kernelCauseOfOff = null;
      return;
    }
    sandbox = {
      ...sandbox,
      state: "off",
      reason: result.reason ?? "check_failed",
      detail: result.detail,
    };
    kernelCauseOfOff = result.reason === "old_kernel" ? result.kernel : null;
    // An old kernel stays old until a restart; anything else may pass later.
    if (result.reason !== "old_kernel") {
      checkFailures += 1;
      scheduleSandboxCheck(retryDelayMs(checkFailures, retry));
    }
  };

  const runSandboxCheck = async (): Promise<void> => {
    if (closed) return;
    let job: Job | null = null;
    // Another job's folder, beside the check's own, that the check may not
    // read; "" until it is made.
    let siblingDir = "";
    let result: SandboxCheck | null = null;
    try {
      job = takeJob();
      if (job) siblingDir = jobDir();
    } catch (err) {
      result = failedCheck(
        `the self-test could not start: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!result) {
      // A retry that falls due while a job runs waits for it, shortly.
      if (!job) return scheduleSandboxCheck(retry.busyMs);
      try {
        result = await sandboxSelfTest(
          config,
          job.dir,
          {
            probe: config.sandboxProbe,
            siblingDir,
            kernelInfo: config.kernelInfo ?? readKernelInfo,
          },
          job.track,
        );
      } catch (err) {
        result = failedCheck(
          `the self-test could not run: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    try {
      // A check cut short by close() says nothing about the sandbox.
      if (!closed) recordSandboxCheck(result);
    } finally {
      // removeJobDir never throws, so the lock is always freed after it.
      if (siblingDir) removeJobDir(siblingDir);
      job?.release();
    }
  };

  const startSandboxCheck = (): void => {
    sandboxCheck = runSandboxCheck().catch((err) => {
      log(
        `sandbox self-test: could not finish: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  };

  async function slice(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const query = slicerContract.sliceQuery.safeParse({
      printer: url.searchParams.get("printer") ?? undefined,
      plate: url.searchParams.get("plate") ?? undefined,
      move: url.searchParams.get("move") ?? undefined,
    });
    if (!query.success) {
      return refuseEarly(res, 400, {
        error: "bad_request",
        message: query.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      });
    }
    const { printer, plate, move } = query.data;
    const machineFile = menu.has(printer) ? profiles.machineFile(printer) : null;
    if (!machineFile) {
      return refuseEarly(res, 400, { error: "bad_request", message: "unknown printer" });
    }
    const declared = declaredLength(req);
    if (declared !== null && declared > config.limits.sliceBodyBytes) {
      return refuseEarly(res, 413, { error: "too_large" });
    }
    const job = takeJob();
    if (!job) return refuseEarly(res, 409, { error: "busy" });
    const dir = job.dir;
    try {
      const gate = passSandboxGate(res, "program", "a slice");
      if (!gate) return;
      // Orca's sandbox may write only its own folder, ORCA_FOLDER; GNU
      // time's report stays in the job folder above it, out of its reach.
      const box = join(dir, ORCA_FOLDER);
      for (const sub of SCRATCH_DIRS) mkdirSync(join(box, sub), { recursive: true });
      const input = join(box, "input.3mf");
      try {
        await saveBody(req, input, config.limits.sliceBodyBytes);
      } catch (err) {
        if (err instanceof TooLarge) return refuseEarly(res, 413, { error: "too_large" });
        throw err;
      }
      releaseWhenClientGoes(res, job);
      const head = Buffer.alloc(4);
      const fd = await open(input, "r");
      try {
        await fd.read(head, 0, 4, 0);
      } finally {
        await fd.close();
      }
      if (!ZIP_MAGIC.some((m) => head.equals(m))) return sendError(res, 422, { error: "not_3mf" });
      const project = await readProject(input);
      if (!project) return sendError(res, 422, { error: "not_3mf" });
      // The client may have gone while the project was read; its job is
      // already released, so there is nothing to run and nobody to answer.
      if (res.destroyed) return;

      const slots = [...project.projectFilaments].sort((a, b) => a.slot - b.slot);
      const picks = slots.map((f) => profiles.filamentFor(printer, f.type));
      const ctx = {
        orcaVersion: config.orcaVersion,
        plate,
        printer,
        process: project.processName ?? null,
        filamentProfiles: picks.map((p) => p?.profile ?? null),
        projectFilaments: slots.map((f) => ({ slot: f.slot, type: f.type, colour: f.colour })),
        timeoutSeconds: config.sliceTimeoutSeconds,
      };
      // choom, then prlimit, then GNU time, outside the sandbox so it can write its
      // report to the job folder, then landrun with Orca's rules, then Orca
      // (oomFirst, prlimitCommand). Unsandboxed, landrun is left out. Orca's
      // environment (its rules' env: scratchEnv plus its launcher's) is
      // what landrun passes it, and what it inherits without landrun.
      // choom, prlimit and GNU time see its LD_LIBRARY_PATH too: all link
      // glibc, which the AppImage never bundles (Orca's
      // appimage_lib_policy.sh), and prlimit also util-linux's
      // libsmartcols; landrun is static.
      const rules = sandboxRules("orca", sandboxPaths(config, box));
      const runOrca = async (o: {
        input: string;
        outDir: string;
        timeFile: string;
        timeoutMs: number;
      }) => {
        const args = orcaArgs({
          plate,
          mstpp: config.slicePlateSeconds,
          dataDir: join(box, "data"),
          outDir: o.outDir,
          machineFile,
          filamentFiles: picks.map((p) => p?.file ?? ""),
          input: o.input,
        });
        const { bin, args: command } = oomFirst(
          config,
          prlimitCommand({
            program: "orca",
            timeoutSeconds: Math.ceil(o.timeoutMs / 1000),
            outside: [config.timeBin, "-v", "-o", o.timeFile],
            landrun: gate === "run" ? { bin: config.landrunBin, rules } : null,
            command: [config.orcaBin, ...args],
          }),
        );
        const run = await runGroup(bin, command, {
          cwd: box,
          env: rules.env,
          timeoutMs: o.timeoutMs,
          track: job.track,
        });
        const result = sliceOutcome(ctx, run, { outDir: o.outDir, timeFile: o.timeFile });
        return { run, result };
      };
      // One deadline for the whole request: the moved copy's run gets what is left.
      const deadline = Date.now() + config.sliceTimeoutSeconds * 1000;
      const first = await runOrca({
        input,
        outDir: join(box, "out"),
        timeFile: join(dir, "time.txt"),
        timeoutMs: config.sliceTimeoutSeconds * 1000,
      });
      let { run } = first;
      let result: SliceResult = first.result;
      // A clean -50 on a plate that has objects: they are wider or deeper than
      // this printer's bed, or (seen with some multi-colour plates) Orca refused
      // a plate that fits, so say the plate is too big.
      // When the caller asked (move=1), the plate is first moved to the middle
      // of the bed by the sandboxed worker and the moved copy sliced.
      if (
        isCleanOffBed(result, run) &&
        (project.plates.find((p) => p.index === plate)?.objectCount ?? 0) > 0
      ) {
        if (!move) {
          result = bedTooSmall(result);
        } else {
          const refusal = result;
          const mlog = (text: string) => log(`move plate ${plate} on ${printer}: ${text}`);
          const timeout = () =>
            sliceOutcome(
              ctx,
              {
                code: null,
                signal: null,
                timedOut: true,
                wallMs: run.wallMs,
                stdoutTail: "",
                stderrTail: "",
              },
              { outDir: join(box, "out"), timeFile: join(dir, "time.txt") },
            );
          // Every way a plate is not moved answers the first run's refusal with
          // the reason. The detail of a failure is the worker's or the file
          // system's own words, so it goes to the log and not to the caller.
          const notMoved = (why: NotMovedReason, detail?: string) => {
            mlog(`not moved (${why})${detail ? `: ${detail}` : ""}`);
            return bedTooSmall(refusal, NOT_MOVED[why]);
          };
          const outcome = await (async (): Promise<SliceResult | null> => {
            if (gate !== "run") return notMoved("sandbox_off");
            if (res.destroyed) return null;
            const left = deadline - Date.now();
            if (left <= 0) return timeout();
            const bed = profiles.bed(printer);
            if (!bed?.rect) return notMoved("bed_shape");
            // Orca's sandbox may write its own folder, input.3mf included. The
            // input is taken out of it, to a file only the server can write,
            // and must still be one plain file with no other name.
            const moveInput = join(dir, "move-input.3mf");
            let size: number;
            try {
              renameSync(input, moveInput);
              const stat = lstatSync(moveInput);
              if (!stat.isFile() || stat.nlink !== 1) {
                return notMoved("failed", "the input is not one plain file");
              }
              size = stat.size;
            } catch (err) {
              return notMoved("failed", err instanceof Error ? err.message : String(err));
            }
            const free = workFreeBytes();
            if (free === null || free < size + MOVE_COPY_ROOM_BYTES) return notMoved("no_space");
            const moveDir = join(dir, "move");
            let worker: Awaited<ReturnType<typeof runMoveWorker>>;
            try {
              mkdirSync(moveDir);
              const leftNow = deadline - Date.now();
              if (leftNow <= 0) return timeout();
              worker = await runMoveWorker(
                {
                  ...config,
                  worker: config.moveWorker,
                  input: moveInput,
                  plate,
                  bed,
                  timeoutMs: leftNow,
                  fileSizeBytes: size + MOVE_FILE_MARGIN_BYTES,
                },
                moveDir,
                job.track,
              );
            } catch (err) {
              return notMoved("failed", err instanceof Error ? err.message : String(err));
            }
            if (worker.kind === "timedOut") return timeout();
            if (worker.kind === "failed") return notMoved("failed", worker.detail);
            if (!worker.result.moved) return notMoved(worker.result.why);
            mlog(`moved by ${worker.result.dx.toFixed(1)}, ${worker.result.dy.toFixed(1)} mm`);
            // The worker's copy must be one plain file, before and after it is
            // taken into Orca's folder, where Orca's sandbox could swap it.
            const movedInput = join(box, "input-moved.3mf");
            try {
              if (!lstatSync(join(moveDir, MOVE_COPY_FILE)).isFile())
                return notMoved("failed", "the copy is not a file");
              renameSync(join(moveDir, MOVE_COPY_FILE), movedInput);
              if (!lstatSync(movedInput).isFile()) {
                rmSync(movedInput, { force: true });
                return notMoved("failed", "the copy is not a file");
              }
            } catch (err) {
              return notMoved("failed", err instanceof Error ? err.message : String(err));
            }
            if (res.destroyed) return null;
            const left2 = deadline - Date.now();
            if (left2 <= 0) return timeout();
            const outMoved = join(box, "out-moved");
            // Orca's sandbox may have put something there during the first run.
            try {
              mkdirSync(outMoved);
            } catch (err) {
              return notMoved("failed", err instanceof Error ? err.message : String(err));
            }
            const second = await runOrca({
              input: movedInput,
              outDir: outMoved,
              timeFile: join(dir, "time-moved.txt"),
              timeoutMs: left2,
            });
            run = second.run;
            if (second.result.status === "ok") return { ...second.result, moved: true };
            // A -52 says the plate is partly off the bed; say it was moved first.
            if (second.result.status === "failed" && second.result.code === -52) {
              return {
                ...second.result,
                detail: cut(`${MOVED_STILL_REFUSED} ${second.result.detail}`),
              };
            }
            if (isCleanOffBed(second.result, second.run)) {
              return bedTooSmall(second.result, MOVED_STILL_REFUSED);
            }
            return second.result;
          })();
          if (outcome === null) return;
          result = outcome;
        }
      }
      log(
        `slice plate ${plate} on ${printer}: ${result.status === "ok" ? `ok ${result.timeSeconds} s ${result.weightGrams} g` : `${result.reason} (${result.code})`} in ${run.wallMs} ms`,
      );
      return send(res, 200, result);
    } finally {
      job.release();
    }
  }

  /**
   * Takes the heavy-job lock (or answers 409 busy before reading the body),
   * answers 503 sandbox_off, also before reading it, while the sandbox is off
   * (sandboxGate), saves the body as dir/<input> in a fresh job folder and hands the folder
   * to `work`, which runs its program on that file, sandboxed unless the gate
   * said "unsandboxed" (only ever for kind "program"). The body is never read
   * into the server's memory.
   */
  async function withBody(
    req: IncomingMessage,
    res: ServerResponse,
    limit: number,
    input: string,
    kind: "render" | "program",
    what: string,
    work: (job: Job, gate: "run" | "unsandboxed") => Promise<void>,
  ): Promise<void> {
    const declared = declaredLength(req);
    if (declared !== null && declared > limit) return refuseEarly(res, 413, { error: "too_large" });
    const job = takeJob();
    if (!job) return refuseEarly(res, 409, { error: "busy" });
    try {
      const gate = passSandboxGate(res, kind, what);
      if (!gate) return;
      try {
        await saveBody(req, join(job.dir, input), limit);
      } catch (err) {
        if (err instanceof TooLarge) return refuseEarly(res, 413, { error: "too_large" });
        throw err;
      }
      releaseWhenClientGoes(res, job);
      if (res.destroyed) return;
      await work(job, gate);
    } finally {
      job.release();
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://slicer");
    const route = `${req.method} ${url.pathname}`;
    switch (route) {
      case "GET /v1/health": {
        // A full /work fails every upload with ENOSPC, so health fails too.
        // The contract lets any route answer 500 with a plain-text body,
        // and the health schema itself is unchanged.
        const problem = workSpaceProblem();
        if (problem) {
          log(`health: ${problem}`);
          const text = `${problem}\n`;
          res.writeHead(500, {
            "content-type": "text/plain",
            "content-length": Buffer.byteLength(text),
          });
          res.end(text);
          return;
        }
        return send(res, 200, {
          contract: CONTRACT_VERSION,
          orca: config.orcaVersion,
          openscad: config.openscadVersion,
          busy: holder !== null,
          canMove: true,
          sandbox: withKernelCause(sandboxState(), url),
          timeouts: {
            sliceSeconds: config.sliceTimeoutSeconds,
            scadSeconds: config.scadTimeoutSeconds,
            stepSeconds: config.stepTimeoutSeconds,
            uploadSeconds: UPLOAD_SECONDS,
          },
        });
      }
      case "GET /v1/profiles":
        return send(res, 200, {
          contract: CONTRACT_VERSION,
          orca: config.orcaVersion,
          printers: profiles.printers,
          filaments: profiles.filaments,
        });
      case "POST /v1/slice":
        return slice(req, res, url);
      case "POST /v1/scad/stl":
      case "POST /v1/scad/png": {
        const kind = url.pathname.endsWith("png") ? "png" : "stl";
        return withBody(
          req,
          res,
          config.limits.scadBodyBytes,
          SCAD_INPUT,
          "render",
          "a render",
          async (job) => {
            if (res.destroyed) return;
            const r = await renderScad(config, job.dir, kind, job.track);
            if (r.ok) return sendBytes(res, kind === "png" ? "image/png" : "model/stl", r.bytes);
            return send(res, 422, { error: "render_failed", message: r.message });
          },
        );
      }
      // An STL's preview picture (issue #316): the body is saved as
      // input.stl, the server writes a .scad that imports it, and OpenSCAD
      // renders the PNG exactly as for /v1/scad/png: the same sandbox gate,
      // landrun rules, prlimit limits and time cap.
      case "POST /v1/stl/png":
        return withBody(
          req,
          res,
          config.limits.stlBodyBytes,
          STL_INPUT,
          "render",
          "an STL picture",
          async (job) => {
            if (res.destroyed) return;
            // No triangles would render as a blank picture (stlProblem).
            const problem = stlProblem(job.dir);
            if (problem !== null) {
              return send(res, 422, { error: "render_failed", message: problem });
            }
            writeStlImport(job.dir);
            const r = await renderScad(config, job.dir, "png", job.track);
            if (r.ok) return sendBytes(res, "image/png", r.bytes);
            return send(res, 422, { error: "render_failed", message: r.message });
          },
        );
      case "POST /v1/step/glb":
        return withBody(
          req,
          res,
          config.limits.stepBodyBytes,
          STEP_INPUT,
          "program",
          "a STEP conversion",
          async (job, gate) => {
            const r = await runStepWorker(
              {
                ...config,
                worker: config.stepWorker,
                timeoutSeconds: config.stepTimeoutSeconds,
                maxOutputBytes: config.limits.stepOutputBytes,
                sandboxed: gate === "run",
              },
              job.dir,
              job.track,
            );
            if (r.ok) return sendBytes(res, "model/gltf-binary", r.bytes);
            return send(res, 422, { error: "convert_failed", message: r.message });
          },
        );
      default:
        return refuseEarly(res, 404, { error: "not_found" });
    }
  }

  startSandboxCheck();

  // A handler that throws or rejects is answered 500, or its connection is
  // closed if the answer has started, and its job is undone (guard.ts).
  const server = createServer(requestTimeouts(config), guardRequests(handle, log));

  return {
    server,
    close: async () => {
      closed = true;
      retryTimer?.cancel();
      retryTimer = null;
      for (const kill of running) kill();
      running.clear();
      // The check a kill cut short releases its job and folder.
      await sandboxCheck;
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}

/**
 * The start-up line saying the clean-up of processes left behind is off, or
 * null when it is on. It is on only when the server's parent is tini as PID
 * 1, the image's own entrypoint; an init added in front of it (Compose's
 * init: true, docker run --init) turns it off.
 */
export function reapOffNotice(config: Pick<SlicerConfig, "reapLeftBehind">): string | null {
  if (config.reapLeftBehind) return null;
  return "the clean-up of processes left behind by a job is off: the server is not running under tini as PID 1, the image's own entrypoint";
}

function log(line: string): void {
  process.stdout.write(`${new Date().toISOString()} ${line}\n`);
}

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
  // Errors that escape a request's own code (a listener or callback that
  // throws, an unhandled rejection) fail that request, never the process.
  installCrashGuard(process, log);
  try {
    const config = loadConfig(process.env);
    const slicer = createSlicer(config);
    // The server's own errors (the port is taken, say) are fatal: with the
    // crash guard installed they would otherwise leave a process that
    // listens on nothing.
    slicer.server.on("error", (err) => {
      process.stderr.write(`slicer: ${err.message}\n`);
      process.exit(1);
    });
    slicer.server.listen(config.port, "0.0.0.0", () => {
      log(
        `slicer contract ${CONTRACT_VERSION} listening on ${config.port}: orca ${config.orcaVersion}, openscad ${config.openscadVersion}, --mstpp ${config.slicePlateSeconds} s, kill at ${config.sliceTimeoutSeconds} s`,
      );
      const notice = reapOffNotice(config);
      if (notice) log(notice);
    });
    const stop = () => {
      slicer.close().then(() => process.exit(0));
    };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
  } catch (err) {
    process.stderr.write(`slicer: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
