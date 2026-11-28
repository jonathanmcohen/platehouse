// Stub programs for the slicer's unit tests: a fake OrcaSlicer CLI, a fake
// GNU time, a fake landrun and a fake STEP worker. The server runs them
// exactly as it runs the real ones, so these tests cover the request
// handling, the arguments, the mutex and the kill; the container tests cover
// the real programs.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./tmp.js";

/** A folder for stub programs, removed by removeTempDirs (support/tmp.ts). */
export function stubDir(): string {
  return tempDir("slicer-stub-");
}

function writeScript(file: string, body: string): string {
  writeFileSync(file, body);
  chmodSync(file, 0o755);
  return file;
}

export type OrcaMode =
  | { kind: "ok"; time: number; weight: number; grams: number[] }
  /**
   * Orca writes result.json with this code, then exits as a real refusal
   * does, with (256 + code) & 0xff (239 for -17: Orca returns the code from
   * main). exit replaces that status; segfault kills the stub with SIGSEGV
   * after it writes the file, which the fake time, like GNU time, reports
   * as exit 139.
   */
  | { kind: "result"; code: number; error: string; exit?: number; segfault?: boolean }
  | { kind: "crash"; exit: number }
  | { kind: "noStats" }
  /** Leaves a FIFO named result.json, as code inside Orca could. */
  | { kind: "fifoResult" }
  | { kind: "sleep" }
  /**
   * Refuses the plate with a clean -50 (after sleeping delaySeconds) unless
   * its last argument is the moved copy (input-moved.3mf); then it acts as
   * `moved`: "ok" slices, "offBed" refuses again, "partlyOff" writes -52,
   * "sleep" waits for a kill. On the refusal, tamper changes the input as
   * code inside Orca could, which may write its own folder: a link in its
   * place, a second hard link to it, a folder, a sparse file near the
   * move worker's size limit, or a file where the moved copy's out-moved folder goes.
   */
  | {
      kind: "offBedUnlessMoved";
      moved: "ok" | "offBed" | "partlyOff" | "sleep";
      delaySeconds?: number;
      tamper?: "symlink" | "hardlink" | "folder" | "huge" | "outMoved";
    };

/**
 * A fake orca-slicer. It writes every argument, one per line, to args.log in
 * its own folder, then acts out the mode: "sleep" writes its pid and its
 * child's pid to pids.txt and waits for a kill.
 */
export function fakeOrca(
  dir: string,
  mode: OrcaMode,
): { bin: string; argsLog: string; pids: string; runsLog: string } {
  const argsLog = join(dir, "args.log");
  const runsLog = join(dir, "runs.log");
  const pids = join(dir, "pids.txt");
  const head = `#!/bin/sh
: > '${argsLog}'
for a in "$@"; do printf '%s\\n' "$a" >> '${argsLog}'; done
printf '%s\\n' "$*" >> '${runsLog}'
last=""
for a in "$@"; do last="$a"; done
out=""; plate=""
while [ $# -gt 0 ]; do
  case "$1" in
    --outputdir) out="$2"; shift ;;
    --slice) plate="$2"; shift ;;
  esac
  shift
done
`;
  let body: string;
  switch (mode.kind) {
    case "ok": {
      const filaments = mode.grams
        .map((g, i) => `{"id":${i + 1},"weight":${g},"volume":1}`)
        .join(",");
      body = `printf '{"return_code":0,"error_string":"Success."}' > "$out/result.json"
printf '{"version":1,"summary":{"time":${mode.time},"weight":${mode.weight},"filaments":[${filaments}]}}' > "$out/plate_$plate.statistics.json"
exit 0
`;
      break;
    }
    case "result":
      body = `printf '%s' '${JSON.stringify({ return_code: mode.code, error_string: mode.error })}' > "$out/result.json"
${mode.segfault === true ? "kill -SEGV $$" : `exit ${mode.exit ?? (mode.code + 256) % 256}`}
`;
      break;
    case "crash":
      body = `echo 'Segmentation fault' >&2
exit ${mode.exit}
`;
      break;
    case "noStats":
      body = `printf '{"return_code":0,"error_string":"Success."}' > "$out/result.json"
exit 0
`;
      break;
    case "fifoResult":
      body = `mkfifo "$out/result.json"
exit 0
`;
      break;
    case "sleep":
      body = `sleep 30 &
child=$!
printf '%s %s\\n' "$$" "$child" > '${pids}'
wait
`;
      break;
    case "offBedUnlessMoved": {
      const tampers = {
        symlink: `rm -f "$last"; ln -s /etc/hostname "$last"`,
        hardlink: `ln "$last" "$last.link"`,
        folder: `rm -f "$last"; mkdir "$last"`,
        outMoved: `: > "$(dirname "$last")/out-moved"`,
        huge: `dd if=/dev/zero of="$last" bs=1 count=1 seek=1048575999 2>/dev/null`,
      };
      const tamper = mode.tamper ? tampers[mode.tamper] : "";
      const refuse = (code: number, error: string) =>
        `printf '%s' '${JSON.stringify({ return_code: code, error_string: error })}' > "$out/result.json"
exit ${(code + 256) % 256}
`;
      const moved = {
        ok: `printf '{"return_code":0,"error_string":"Success."}' > "$out/result.json"
printf '{"version":1,"summary":{"time":1,"weight":1,"filaments":[{"id":1,"weight":1,"volume":1}]}}' > "$out/plate_$plate.statistics.json"
exit 0
`,
        offBed: refuse(-50, "Nothing to slice on the bed."),
        partlyOff: refuse(-52, "partly off"),
        sleep: `sleep 30 &
child=$!
printf '%s %s\\n' "$$" "$child" > '${pids}'
wait
`,
      }[mode.moved];
      body = `case "$last" in
  *input-moved.3mf)
${moved}    ;;
esac
sleep ${mode.delaySeconds ?? 0}
${tamper}
${refuse(-50, "Nothing to slice on the bed.")}`;
      break;
    }
  }
  return { bin: writeScript(join(dir, "orca"), head + body), argsLog, pids, runsLog };
}

/** A fake GNU time: "-v -o FILE cmd ..." runs cmd and writes time -v lines to FILE. */
export function fakeTime(dir: string): string {
  return writeScript(
    join(dir, "time"),
    `#!/bin/sh
shift
shift
out="$1"
shift
"$@"
st=$?
printf '\\tMaximum resident set size (kbytes): 2048\\n\\tExit status: %s\\n' "$st" > "$out"
exit $st
`,
  );
}

/**
 * How the fake landrun answers the server's sandbox self-test: a .scad whose
 * first line is the self-test marker and whose second line is one case, an
 * import() of the image's probe, an import() of the probe's copy in a sibling
 * folder, an include of /proc/self/environ or a surface() of it.
 * - "blocked": a working sandbox. Every case gets OpenSCAD's own warning
 *   naming its path.
 * - "read": the probe's import works and the render succeeds; the other
 *   cases are blocked.
 * - "read-sibling": the sibling copy's import works and the render succeeds.
 * - "read-include": the include opens /proc/self/environ, which is not
 *   OpenSCAD, so the parser fails, as it would on a readable environ.
 * - "read-surface": the surface() works and the render succeeds.
 * - "blocked-noisy": blocked, but each warning is wrapped in terminal colour
 *   codes and followed by a line with a direction override (U+202E).
 * - "blocked-elsewhere" and "blocked-within": noisy as above, and the warning
 *   names another path that contains the case's own: the path with ".orig"
 *   after it, or with "/elsewhere" before it. Such a file is refused with or
 *   without a sandbox, so it proves nothing.
 * - "other": the render fails for a reason that proves nothing about the
 *   sandbox (here landrun failing to start).
 * - "hang": the render runs past the time cap and is killed.
 */
export type ProbeMode =
  | "blocked"
  | "read"
  | "read-sibling"
  | "read-include"
  | "read-surface"
  | "blocked-noisy"
  | "blocked-elsewhere"
  | "blocked-within"
  | "other"
  | "hang";

/** The words of the self-test's marker line the fake landrun looks for. */
const SELF_TEST_MARKER_TEXT = "platehouse sandbox self-test";

/**
 * The kernel's Landlock ABI as the fake landrun reports it when it runs
 * without --best-effort (the self-test's ABI check). landrun v0.1.17 then asks
 * for ABI 9: on an older kernel it refuses with go-landlock's "Got Landlock
 * ABI vN" message and exits 1, and from ABI 9 on it runs the command.
 * "garbled" fails with a message that names no ABI.
 */
export type AbiMode = number | "garbled";

/**
 * A fake landrun. It writes its arguments to landrun.log. A command after
 * "--" that exists (Orca's or the STEP worker's, in these tests) it runs in
 * its own place with only the --env variables, as landrun does; for any other
 * (OpenSCAD, which these tests never have) it writes the file named by -o, or
 * fails like OpenSCAD.
 * setProbe changes how it answers the self-test from the next run on, and
 * setAbi the Landlock ABI it reports (default 8, GitHub's runner).
 * landrun-runs.log counts the OpenSCAD runs it acts out, the self-test's
 * included, not the programs it runs in its place. A run without
 * --best-effort is the ABI check: it is counted in landrun-abi.log, not in
 * landrun.log or landrun-runs.log. setRenderDelay (or opts.renderDelayMs)
 * makes every OpenSCAD run that is not the self-test sleep that long first.
 * opts.abiLingerMs makes a passing ABI check leave a background sleep that
 * long, holding its pipes, after it exits 0. The sleep is in its own process
 * group (set -m), as a setsid() helper is, so the group kill at exit misses it.
 * "big" writes a sparse output file of `bytes` bytes, so a test can pass the
 * render output cap without filling the disk. "fsize" acts out prlimit's
 * file-size limit: it writes part of the output, then dies of SIGXFSZ, as the
 * kernel kills a program that writes past RLIMIT_FSIZE.
 */
export function fakeLandrun(
  dir: string,
  mode:
    | { kind: "ok"; content: string }
    | { kind: "fail"; stderr: string }
    | { kind: "big"; bytes: number }
    | { kind: "fsize" }
    /** Leaves the output as a symlink to target, as code inside OpenSCAD could. */
    | { kind: "symlink"; target: string }
    /**
     * Writes the .scad it was given, then the input.stl beside it, as the
     * output, so a test sees the wrapper the STL route writes and the STL
     * body that reached the job folder.
     */
    | { kind: "inputs" },
  opts: { probe?: ProbeMode; abi?: AbiMode; renderDelayMs?: number; abiLingerMs?: number } = {},
): {
  bin: string;
  argsLog: string;
  runsLog: string;
  abiLog: string;
  /** One line per sibling-folder read: "644" if the copy had mode 0644, else "other". */
  siblingLog: string;
  setProbe: (probe: ProbeMode) => void;
  setAbi: (abi: AbiMode) => void;
  setRenderDelay: (ms: number) => void;
} {
  const argsLog = join(dir, "landrun.log");
  const runsLog = join(dir, "landrun-runs.log");
  const abiLog = join(dir, "landrun-abi.log");
  const siblingLog = join(dir, "landrun-sibling-mode.log");
  const probeFile = join(dir, "landrun-probe-mode");
  const abiFile = join(dir, "landrun-abi-mode");
  const delayFile = join(dir, "landrun-render-delay");
  const setProbe = (probe: ProbeMode) => writeFileSync(probeFile, probe);
  const setAbi = (abi: AbiMode) => writeFileSync(abiFile, String(abi));
  const setRenderDelay = (ms: number) => writeFileSync(delayFile, String(ms / 1000));
  setProbe(opts.probe ?? "blocked");
  setAbi(opts.abi ?? 8);
  setRenderDelay(opts.renderDelayMs ?? 0);
  let tail: string;
  switch (mode.kind) {
    case "ok":
      tail = `printf '%s' '${mode.content}' > "$out"
exit 0
`;
      break;
    case "fail":
      tail = `printf '%s\\n' '${mode.stderr}' >&2
exit 1
`;
      break;
    case "big":
      tail = `dd if=/dev/zero of="$out" bs=1 count=1 seek=${mode.bytes - 1} 2>/dev/null
exit 0
`;
      break;
    case "fsize":
      tail = `printf 'solid partial' > "$out"
kill -XFSZ $$
exit 1
`;
      break;
    case "symlink":
      tail = `ln -s '${mode.target}' "$out"
exit 0
`;
      break;
    case "inputs":
      tail = `{ cat "$input"; cat "$(dirname "$input")/input.stl"; } > "$out"
exit 0
`;
      break;
  }
  // landrun v0.1.17 without --best-effort, as it fails on an older kernel
  // (internal/log, go-landlock restrict.go).
  // abiLingerMs: a strict run that passes still leaves a background sleep
  // holding its pipes, so the caller sees the run end only after that long.
  const abiLinger = opts.abiLingerMs ? `    ( set -m; sleep ${opts.abiLingerMs / 1000} & )\n` : "";
  const abiCheck = `strict=yes
for a in "$@"; do [ "$a" = "--best-effort" ] && strict=no; done
if [ "$strict" = yes ]; then
  printf 'run\\n' >> '${abiLog}'
  abi=$(cat '${abiFile}')
  case "$abi" in
    garbled)
      printf '%s\\n' '[landrun:error] 2026/11/11 00:00:00 something else went wrong' >&2
      exit 1 ;;
  esac
  if [ "$abi" -ge 9 ]; then
${abiLinger}    exit 0
  fi
  printf '[landrun:error] 2026/11/11 00:00:00 Failed to apply sandbox: failed to apply Landlock restrictions: missing kernel Landlock support. Got Landlock ABI v%s, wanted {Landlock V9; FS: all; Net: all; Scoped: all}\\n' "$abi" >&2
  exit 1
fi
`;
  // A .scad that starts with the self-test marker is the server's
  // self-test; its second line is the case. An import() is the sibling's
  // when its path's grandparent is the job folder's parent (the folder after
  // --rw), and the probe's otherwise. A blocked case gets OpenSCAD's own
  // warning for a file it cannot open.
  const probe = `if grep -q '${SELF_TEST_MARKER_TEXT}' "$input"; then
  line=$(sed -n 2p "$input")
  which=""; path=""
  case "$line" in
    'import("'*)
      path=$(printf '%s\\n' "$line" | sed -n 's/^import("\\(.*\\)");$/\\1/p')
      if [ "$(dirname "$(dirname "$path")")" = "$(dirname "$rw")" ]; then which=read-sibling; else which=read; fi
      if [ "$which" = read-sibling ]; then
        if [ -n "$(find "$path" -perm 644 -print 2>/dev/null)" ]; then printf '644\\n' >> '${siblingLog}'; else printf 'other\\n' >> '${siblingLog}'; fi
      fi ;;
    'include <'*)
      path=$(printf '%s\\n' "$line" | sed -n 's/^include <\\(.*\\)>$/\\1/p')
      which=read-include ;;
    'surface(file = "'*)
      path=$(printf '%s\\n' "$line" | sed -n 's/^surface(file = "\\(.*\\)");$/\\1/p')
      which=read-surface ;;
  esac
  mode=$(cat '${probeFile}')
  case "$mode" in
    other)
      printf '%s\\n' 'landrun: failed to start: operation not permitted' >&2
      exit 1 ;;
    hang)
      sleep 30
      exit 1 ;;
  esac
  if [ "$mode" = "$which" ]; then
    if [ "$which" = read-include ]; then
      printf 'ERROR: Parser error in file "%s", line 1: syntax error\\n' "$path" >&2
      exit 1
    fi
  else
    shown="$path"; on=""; off=""
    case "$mode" in
      blocked-elsewhere) shown="$path.orig" ;;
      blocked-within) shown="/elsewhere$path" ;;
    esac
    case "$mode" in
      blocked-noisy|blocked-elsewhere|blocked-within)
        on=$(printf '\\033[33m'); off=$(printf '\\033[0m') ;;
    esac
    case "$which" in
      read|read-sibling) printf "%sWARNING: Can't open import file '%s', import() at line 2%s\\n" "$on" "$shown" "$off" >&2 ;;
      read-include) printf "%sWARNING: Can't open include file '%s'.%s\\n" "$on" "$shown" "$off" >&2 ;;
      read-surface) printf "%sWARNING: The file '%s' couldn't be opened.%s\\n" "$on" "$shown" "$off" >&2 ;;
    esac
    [ -z "$on" ] || printf '\\342\\200\\256 noise\\n' >&2
    exit 1
  fi
else
  delay=$(cat '${delayFile}')
  [ "$delay" = 0 ] || sleep "$delay"
fi
`;
  const bin = writeScript(
    join(dir, "landrun"),
    `#!/bin/sh
${abiCheck}input=""
for a in "$@"; do input="$a"; done
if ! grep -q '${SELF_TEST_MARKER_TEXT}' "$input" 2>/dev/null; then
  : > '${argsLog}'
  for a in "$@"; do printf '%s\\n' "$a" >> '${argsLog}'; done
fi
cmd=""; past=no
for a in "$@"; do
  if [ "$past" = yes ]; then cmd="$a"; break; fi
  [ "$a" = "--" ] && past=yes
done
if [ -n "$cmd" ] && [ -x "$cmd" ]; then
  first=yes; past=no; take=no
  for a in "$@"; do
    if [ "$first" = yes ]; then set -- env -i; first=no; fi
    if [ "$past" = yes ]; then set -- "$@" "$a"; continue; fi
    if [ "$take" = yes ]; then set -- "$@" "$a"; take=no; continue; fi
    case "$a" in --env) take=yes ;; --) past=yes ;; esac
  done
  exec "$@"
fi
printf 'run\\n' >> '${runsLog}'
out=""; rw=""
while [ $# -gt 0 ]; do
  if [ "$1" = "-o" ]; then out="$2"; fi
  if [ "$1" = "--rw" ]; then rw="$2"; fi
  shift
done
${probe}${tail}`,
  );
  return { bin, argsLog, runsLog, abiLog, siblingLog, setProbe, setAbi, setRenderDelay };
}

/**
 * A fake choom: "choom -n 1000 -- cmd ..." appends one line of its arguments
 * to choom.log for every run, then runs cmd in its place, as choom does
 * once it has set the OOM score. Any other first three arguments exit 97.
 */
export function fakeChoom(dir: string): { bin: string; argsLog: string } {
  const argsLog = join(dir, "choom.log");
  const bin = writeScript(
    join(dir, "choom"),
    `#!/bin/sh
if [ "$1" != "-n" ] || [ "$2" != "1000" ] || [ "$3" != "--" ]; then
  echo "fake choom: wrong arguments" >&2
  exit 97
fi
printf '%s\\n' "$*" >> '${argsLog}'
shift 3
exec "$@"
`,
  );
  return { bin, argsLog };
}

/**
 * A fake prlimit: "prlimit LIMITS... -- cmd ..." writes every argument of
 * its latest run, one per line, to prlimit.log, then runs cmd in its place,
 * as prlimit does once it has set the limits.
 */
export function fakePrlimit(dir: string): { bin: string; argsLog: string } {
  const argsLog = join(dir, "prlimit.log");
  const bin = writeScript(
    join(dir, "prlimit"),
    `#!/bin/sh
: > '${argsLog}'
for a in "$@"; do printf '%s\\n' "$a" >> '${argsLog}'; done
while [ $# -gt 0 ]; do
  if [ "$1" = "--" ]; then shift; break; fi
  shift
done
exec "$@"
`,
  );
  return { bin, argsLog };
}

/**
 * A fake STEP worker module: node worker.mjs <in> <out>. "echo" copies the
 * input to the output; "slow" appends "start" and "end" lines to `log`
 * around a wait of `ms`, so a test can see whether two conversions overlap;
 * "sleep" writes its pid to `pidFile` and waits for a kill; "big" writes
 * `bytes` bytes of output. "symlink" leaves the output as a link to
 * `target` and "folder" as a folder, as code inside the worker could;
 * "cutOff" writes `bytes` bytes, then fails as Node's write fails at
 * prlimit's file-size limit (EFBIG: Node ignores SIGXFSZ).
 */
export function fakeStepWorker(
  dir: string,
  mode:
    | { kind: "ok"; content: string }
    | { kind: "fail"; stderr: string }
    | { kind: "echo" }
    | { kind: "slow"; log: string; ms: number }
    | { kind: "sleep"; pidFile: string }
    | { kind: "big"; bytes: number }
    | { kind: "symlink"; target: string }
    | { kind: "folder" }
    | { kind: "cutOff"; bytes: number },
): string {
  const file = join(dir, "step-worker.mjs");
  let body: string;
  switch (mode.kind) {
    case "ok":
      body = `import { writeFileSync } from "node:fs";
writeFileSync(process.argv[3], ${JSON.stringify(mode.content)});
`;
      break;
    case "fail":
      body = `process.stderr.write(${JSON.stringify(`${mode.stderr}\n`)});
process.exit(1);
`;
      break;
    case "echo":
      body = `import { copyFileSync } from "node:fs";
copyFileSync(process.argv[2], process.argv[3]);
`;
      break;
    case "sleep":
      body = `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(mode.pidFile)}, String(process.pid));
await new Promise((r) => setTimeout(r, 60000));
`;
      break;
    case "big":
      body = `import { writeFileSync } from "node:fs";
writeFileSync(process.argv[3], Buffer.alloc(${mode.bytes}, 120));
`;
      break;
    case "symlink":
      body = `import { symlinkSync } from "node:fs";
symlinkSync(${JSON.stringify(mode.target)}, process.argv[3]);
`;
      break;
    case "folder":
      body = `import { mkdirSync } from "node:fs";
mkdirSync(process.argv[3]);
`;
      break;
    case "cutOff":
      body = `import { writeFileSync } from "node:fs";
writeFileSync(process.argv[3], Buffer.alloc(${mode.bytes}, 120));
process.stderr.write("EFBIG: file too large, write\\n");
process.exit(1);
`;
      break;
    case "slow":
      body = `import { appendFileSync, writeFileSync } from "node:fs";
appendFileSync(${JSON.stringify(mode.log)}, "start\\n");
await new Promise((r) => setTimeout(r, ${mode.ms}));
appendFileSync(${JSON.stringify(mode.log)}, "end\\n");
writeFileSync(process.argv[3], "glTF");
`;
      break;
  }
  writeFileSync(file, body);
  return file;
}

/**
 * A fake move worker module: node worker.mjs <input> <outDir> <plate>
 * <bedJson> (argv 2 to 5). When `log` is given it appends the arguments as one JSON line.
 * "moved" copies the input to moved.3mf and writes a moved result; "notMoved"
 * writes a not-moved result for `why`. "copyLink", "copyFifo" and
 * "copyFolder" leave moved.3mf as a link to `target`, a FIFO or a folder, and
 * "noCopy" leaves none, as code inside the worker could. "resultLink" leaves
 * result.json as a link to `target`; "bigResult" writes a valid answer padded to 65,537 bytes (one over the cap), "edgeResult" one padded to 65,536 (at it), "noResult" none, and
 * "badResult" a result that is not one. "crash" writes "boom" to stderr and
 * exits 1; "sleep" writes its pid to `pidFile` and waits for a kill.
 */
export function fakeMoveWorker(
  dir: string,
  mode:
    | { kind: "moved"; log?: string }
    | { kind: "notMoved"; why: string; log?: string }
    | { kind: "copyLink"; target: string }
    | { kind: "copyFifo" }
    | { kind: "copyFolder" }
    | { kind: "noCopy" }
    | { kind: "resultLink"; target: string }
    | { kind: "bigResult" }
    | { kind: "edgeResult" }
    | { kind: "noResult" }
    | { kind: "badResult" }
    | { kind: "crash" }
    | { kind: "sleep"; pidFile: string },
): string {
  const file = join(dir, "move-worker.mjs");
  const log = "log" in mode && mode.log ? mode.log : null;
  const head = `import { appendFileSync, copyFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
const [input, outDir] = process.argv.slice(2, 6);
const copy = join(outDir, "moved.3mf");
const result = join(outDir, "result.json");
const MOVED = '{"moved":true,"dx":-130,"dy":-130}';
${log ? `appendFileSync(${JSON.stringify(log)}, \`\${JSON.stringify(process.argv.slice(2))}\\n\`);\n` : ""}`;
  let body: string;
  switch (mode.kind) {
    case "moved":
      body = `copyFileSync(input, copy);
writeFileSync(result, MOVED);
`;
      break;
    case "notMoved":
      body = `writeFileSync(result, ${JSON.stringify(JSON.stringify({ moved: false, why: mode.why }))});
`;
      break;
    case "copyLink":
      body = `symlinkSync(${JSON.stringify(mode.target)}, copy);
writeFileSync(result, MOVED);
`;
      break;
    case "copyFifo":
      body = `execFileSync("mkfifo", [copy]);
writeFileSync(result, MOVED);
`;
      break;
    case "copyFolder":
      body = `mkdirSync(copy);
writeFileSync(result, MOVED);
`;
      break;
    case "noCopy":
      body = `writeFileSync(result, MOVED);
`;
      break;
    case "resultLink":
      body = `symlinkSync(${JSON.stringify(mode.target)}, result);
`;
      break;
    case "bigResult":
      body = `const s = '{"moved":true,"dx":1,"dy":1}';
writeFileSync(result, s + " ".repeat(65537 - s.length));
`;
      break;
    case "edgeResult":
      body = `const s = '{"moved":true,"dx":1,"dy":1}';
writeFileSync(result, s + " ".repeat(65536 - s.length));
`;
      break;
    case "noResult":
      body = "";
      break;
    case "badResult":
      body = `writeFileSync(result, '{"moved":"yes"}');
`;
      break;
    case "crash":
      body = `process.stderr.write("boom\\n");
process.exit(1);
`;
      break;
    case "sleep":
      body = `writeFileSync(${JSON.stringify(mode.pidFile)}, String(process.pid));
await new Promise((r) => setTimeout(r, 60000));
`;
      break;
  }
  writeFileSync(file, head + body);
  return file;
}
