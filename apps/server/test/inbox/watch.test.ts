// The inbox watcher's own rules, with a fake ingest so no
// database or bucket is needed (the real pipeline is under
// test/integration/inbox/). These pin what the integration tests cannot reach
// cheaply: the exact settle boundary, every ignored name, the failed-folder
// names, and the paths that must never loop (a file that cannot be moved, an
// inbox copy that cannot be deleted) or lose a file without a word.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  type BigIntStats,
  closeSync,
  lstatSync,
  openSync,
  renameSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import {
  access,
  appendFile,
  chmod,
  type FileHandle,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { Estimates } from "../../src/estimates/service.js";
import {
  asideName,
  BACKOFF_FIRST_MS,
  BACKOFF_MAX_MS,
  CHANGED_REASON,
  CONTROL_CHARS_REASON,
  createInboxWatcher,
  FAILED_DIR,
  HELD_REASON,
  HOLD_ASIDE_PREFIX,
  HOLD_COPY_PREFIX,
  HOLD_PREFIX,
  type ImportedFile,
  type ImportedQuery,
  INBOX_PASS_LIMIT,
  type InboxProbes,
  type InboxWatcherDeps,
  inboxFileId,
  inboxName,
  inboxProbes,
  isIgnoredName,
  MAX_INBOX_BYTES,
  MAX_INBOX_IDS,
  NON_UTF8_REASON,
  PUT_BACK_FAILED_REASON,
  REASON_SUFFIX,
  reasonFileText,
  repeatedErrorReason,
  STILL_WRITING_REASON,
  STRIKES,
  SWAPPED_REASON,
  TOO_LARGE_REASON,
  tooLargeReason,
  UNCHECKED_REASON,
  UNCONFIRMED_REASON,
  UNREMOVED_REASON,
} from "../../src/inbox/watch.js";
import {
  DuplicateFile,
  duplicateMessage,
  INGEST_FAILED_MESSAGE,
  IngestError,
  type IngestInput,
  IngestOutcomeUnknown,
} from "../../src/ingest/ingest.js";
import { StoreError, StoreUnavailable } from "../../src/storage/s3.js";

/**
 * Hooks into node:fs/promises, for faults and races a real folder cannot give
 * on demand (a full disk part way through a copy, an inbox file that will not
 * read, a file put under a name at one exact moment, a filesystem with no
 * hard links). Every other call, and every call while no test sets a hook,
 * reaches the real one; afterEach clears them.
 */
const fsHooks = vi.hoisted(() => ({
  /** What an open of path returns in place of the real handle. */
  wrap: undefined as ((path: string, handle: FileHandle) => FileHandle) | undefined,
  /**
   * Runs before a hard link from existingPath to newPath is made, as another
   * writer would in that moment; when it throws, the link fails with that
   * error, as under fs.protected_hardlinks or on a filesystem that refuses
   * hard links.
   */
  beforeLink: undefined as ((newPath: string, existingPath: string) => Promise<void>) | undefined,
  /** Runs before a folder is made at path; when it throws, mkdir fails with that error. */
  beforeMkdir: undefined as ((path: string) => Promise<void>) | undefined,
  /**
   * Runs just before anything is made under newPath by a rename onto it, a
   * hard link or symlink at it, a copy to it or an open that may create it:
   * the last moment another writer can take the name first. For a hard
   * link it runs after beforeLink, so not for a link that hook refuses.
   */
  beforeCreate: undefined as ((newPath: string) => Promise<void>) | undefined,
  /** Runs before an lstat of path; when it throws, lstat fails with that error. */
  beforeLstat: undefined as ((path: string) => Promise<void>) | undefined,
  /** Runs before an unlink of path; when it throws, unlink fails with that error. */
  beforeUnlink: undefined as ((path: string) => Promise<void>) | undefined,
  /** Listings that asked for entry types (readdir with withFileTypes), by path. */
  typedListings: [] as string[],
  /** Runs before a folder at path is listed; when it throws, readdir fails with that error. */
  beforeReaddir: undefined as ((path: string) => Promise<void>) | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const { constants } = await import("node:fs");
  const creates = (flags: unknown) =>
    typeof flags === "number" ? (flags & constants.O_CREAT) !== 0 : /[wax]/.test(String(flags));
  const open = async (...args: Parameters<typeof actual.open>): Promise<FileHandle> => {
    if (args[1] !== undefined && creates(args[1])) await fsHooks.beforeCreate?.(String(args[0]));
    const handle = await actual.open(...args);
    return fsHooks.wrap?.(String(args[0]), handle) ?? handle;
  };
  const link = async (...args: Parameters<typeof actual.link>): Promise<void> => {
    await fsHooks.beforeLink?.(String(args[1]), String(args[0]));
    await fsHooks.beforeCreate?.(String(args[1]));
    return actual.link(...args);
  };
  const mkdir = async (...args: Parameters<typeof actual.mkdir>) => {
    await fsHooks.beforeMkdir?.(String(args[0]));
    return actual.mkdir(...args);
  };
  const rename = async (...args: Parameters<typeof actual.rename>): Promise<void> => {
    await fsHooks.beforeCreate?.(String(args[1]));
    return actual.rename(...args);
  };
  const symlink = async (...args: Parameters<typeof actual.symlink>): Promise<void> => {
    await fsHooks.beforeCreate?.(String(args[1]));
    return actual.symlink(...args);
  };
  const copyFile = async (...args: Parameters<typeof actual.copyFile>): Promise<void> => {
    await fsHooks.beforeCreate?.(String(args[1]));
    return actual.copyFile(...args);
  };
  const lstat = (async (...args: Parameters<typeof actual.lstat>) => {
    await fsHooks.beforeLstat?.(String(args[0]));
    return actual.lstat(...args);
  }) as typeof actual.lstat;
  const unlink = async (...args: Parameters<typeof actual.unlink>): Promise<void> => {
    await fsHooks.beforeUnlink?.(String(args[0]));
    return actual.unlink(...args);
  };
  const readdir = (async (...args: Parameters<typeof actual.readdir>) => {
    const options = args[1];
    if (typeof options === "object" && options?.withFileTypes === true) {
      fsHooks.typedListings.push(String(args[0]));
    }
    await fsHooks.beforeReaddir?.(String(args[0]));
    return actual.readdir(...args);
  }) as typeof actual.readdir;
  const hooked = { open, link, rename, symlink, copyFile, mkdir, lstat, unlink, readdir };
  return { ...actual, default: { ...actual, ...hooked }, ...hooked };
});

/** The handle with some methods replaced; every other call reaches the real handle. */
function patched(handle: FileHandle, methods: Record<string, unknown>): FileHandle {
  return new Proxy(handle, {
    get(target, prop) {
      if (typeof prop === "string" && Object.hasOwn(methods, prop)) return methods[prop];
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Makes the first open of the inbox file at path run change just after the
 * watcher's fstat on it, as a writer appending or truncating in that moment
 * would: the file has settled and been checked, and only then changes.
 */
function changeAfterCheck(path: string, change: () => Promise<void>): void {
  let pending = true;
  fsHooks.wrap = (opened, handle) => {
    if (opened !== path) return handle;
    return patched(handle, {
      stat: async (...args: unknown[]) => {
        const st: unknown = await Reflect.apply(handle.stat, handle, args);
        if (pending) {
          pending = false;
          await change();
        }
        return st;
      },
    });
  };
}

let root: string;
let inbox: string;
let clock: number;
let lines: string[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "platehouse-inbox-"));
  inbox = join(root, "inbox");
  await mkdir(inbox);
  clock = 5_000_000;
  lines = [];
});

afterEach(async () => {
  fsHooks.wrap = undefined;
  fsHooks.beforeLink = undefined;
  fsHooks.beforeMkdir = undefined;
  fsHooks.beforeCreate = undefined;
  fsHooks.beforeLstat = undefined;
  fsHooks.beforeUnlink = undefined;
  fsHooks.typedListings.length = 0;
  fsHooks.beforeReaddir = undefined;
  await chmod(inbox, 0o755).catch(() => undefined);
  await chmod(join(root, "tmp", "inbox-copies"), 0o755).catch(() => undefined);
  await rm(root, { recursive: true, force: true });
});

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest();

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  );

type Behaviour = (input: IngestInput) => Promise<void> | void;

/**
 * An ingest that records each call and, unless told otherwise, "stores" the
 * file: it reads the bytes and remembers their size and SHA-256 under the
 * file id the caller chose (a new one when none was), as ingestFile does.
 * models holds each stored file's model, as the files table would.
 */
function fakeIngest(behaviour: Behaviour = () => undefined) {
  const calls: string[] = [];
  const ids: Array<string | undefined> = [];
  const stored = new Map<string, { size: number; sha256: Buffer }>();
  const models = new Map<string, string>();
  let n = 0;
  return {
    calls,
    ids,
    stored,
    models,
    ingest: {
      async ingestFile(input: IngestInput) {
        calls.push(input.originalName);
        ids.push(input.fileId);
        expect(input.target).toBe("new");
        await behaviour(input);
        const bytes = await readFile(input.tmpPath);
        n += 1;
        const fileId = input.fileId ?? `file-${n}`;
        const modelId = `model-${n}`;
        stored.set(fileId, { size: bytes.length, sha256: sha256(bytes) });
        models.set(fileId, modelId);
        return { modelId, fileId };
      },
    },
  };
}

/** The fake's file rows with the ids asked about, as files.findImported finds them. */
function storedRow(fake: ReturnType<typeof fakeIngest>, q: ImportedQuery): ImportedFile[] {
  return q.fileIds.flatMap((fileId) => {
    const modelId = fake.models.get(fileId);
    return modelId === undefined ? [] : [{ modelId, fileId, live: true }];
  });
}

/** The id of attempt 0 in a query: it names the copy the watcher asked about. */
const copyAsked = (q: ImportedQuery) => q.fileIds[0] ?? "";

/**
 * A findImported that answers from a fixed set of rows, keyed by file id,
 * recording each query it is asked.
 */
function rowsIn(rows: Map<string, ImportedFile>, queries: ImportedQuery[] = []) {
  return async (q: ImportedQuery): Promise<ImportedFile[]> => {
    queries.push(q);
    return q.fileIds.flatMap((id) => rows.get(id) ?? []);
  };
}

/**
 * The id the watcher chooses for an inbox file as it is now on disk, its
 * ctime read as the watcher reads it (a bigint lstat, truncated to the
 * millisecond).
 */
async function inboxIdOf(name: string, attempt = 0): Promise<string> {
  const path = join(inbox, name);
  const bytes = await readFile(path);
  const { ctime } = await lstat(path, { bigint: true });
  return inboxFileId({ name, size: bytes.length, sha256: sha256(bytes), arrived: ctime, attempt });
}

function watcher(
  fake: ReturnType<typeof fakeIngest>,
  extra: Partial<Parameters<typeof createInboxWatcher>[0]> = {},
) {
  return createInboxWatcher({
    dir: inbox,
    settleSeconds: 15,
    tmpDir: join(root, "tmp"),
    ingest: fake.ingest,
    storedFile: async (id) => fake.stored.get(id),
    findImported: async () => [],
    // Required; the tests under "after ingest" pass their own to watch it.
    onIngested: async () => undefined,
    // Storage, the database and the temp folder answer unless a test says otherwise.
    probes: {
      database: async () => undefined,
      store: async () => undefined,
      tmpDir: async () => undefined,
    },
    now: () => clock,
    log: (line) => lines.push(line),
    ...extra,
  });
}

async function tick(w: ReturnType<typeof createInboxWatcher>, ms: number) {
  clock += ms;
  return w.pollOnce();
}

/** An error with a code, as pg and Node give them. */
const coded = (message: string, code: string) => Object.assign(new Error(message), { code });

/**
 * Environment checks that fail while down() is true, recording when (on the
 * injected clock) the database check ran.
 */
function checks(down: () => boolean) {
  const at: number[] = [];
  const probes: InboxProbes = {
    database: async () => {
      at.push(clock);
      if (down()) throw coded("connect ECONNREFUSED 10.0.0.5:5432", "ECONNREFUSED");
    },
    store: async () => undefined,
    tmpDir: async () => undefined,
  };
  return { probes, at };
}

describe("settle window", () => {
  test("a file is imported once it has been unchanged for the whole window, not a millisecond before", async () => {
    const fake = fakeIngest();
    const w = watcher(fake);
    await writeFile(join(inbox, "cube.stl"), "solid cube\nendsolid cube\n");
    const id = await inboxIdOf("cube.stl");

    await w.pollOnce();
    await tick(w, 5_000);
    await tick(w, 9_999);
    expect(fake.calls).toEqual([]);
    const pass = await tick(w, 1);
    expect(fake.calls).toEqual(["cube.stl"]);
    expect(pass.imported).toEqual([{ name: "cube.stl", modelId: "model-1", fileId: id }]);
    expect(await exists(join(inbox, "cube.stl"))).toBe(false);
  });

  test("the window is INBOX_SETTLE_SECONDS, whatever it is set to", async () => {
    const fake = fakeIngest();
    const w = watcher(fake, { settleSeconds: 40 });
    await writeFile(join(inbox, "cube.stl"), "solid cube\nendsolid cube\n");
    await w.pollOnce();
    await tick(w, 39_999);
    expect(fake.calls).toEqual([]);
    await tick(w, 1);
    expect(fake.calls).toEqual(["cube.stl"]);
  });

  test("growth restarts the window", async () => {
    const fake = fakeIngest();
    const w = watcher(fake);
    const path = join(inbox, "slow.stl");
    await writeFile(path, "solid a\n");
    await w.pollOnce();
    await tick(w, 14_000);
    await appendFile(path, "endsolid a\n");
    await tick(w, 1_000);
    await tick(w, 14_999);
    expect(fake.calls).toEqual([]);
    await tick(w, 1);
    expect(fake.calls).toEqual(["slow.stl"]);
  });

  test("a new mtime with the same size restarts the window", async () => {
    const fake = fakeIngest();
    const w = watcher(fake);
    const path = join(inbox, "touched.stl");
    await writeFile(path, "solid a\nendsolid a\n");
    await utimes(path, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    await w.pollOnce();
    await tick(w, 10_000);
    await utimes(path, new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"));
    await tick(w, 5_000);
    await tick(w, 14_999);
    expect(fake.calls).toEqual([]);
    await tick(w, 1);
    expect(fake.calls).toEqual(["touched.stl"]);
  });

  test("a slow import earlier in a pass does not shorten the window of a file first seen after it", async () => {
    // a.stl takes 40 s to import. b.stl is first seen in the same pass, after
    // that import, so its window starts then, not when the pass began.
    const fake = fakeIngest((input) => {
      if (input.originalName === "a.stl") clock += 40_000;
    });
    const w = watcher(fake);
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await w.pollOnce();
    await writeFile(join(inbox, "b.stl"), "solid b\nendsolid b\n");
    await tick(w, 15_000);
    expect(fake.calls).toEqual(["a.stl"]);

    await tick(w, 5_000);
    await tick(w, 9_999);
    expect(fake.calls).toEqual(["a.stl"]);
    await tick(w, 1);
    expect(fake.calls).toEqual(["a.stl", "b.stl"]);
  });

  test("an old mtime does not count as settled: the window starts when the watcher first sees the file", async () => {
    const fake = fakeIngest();
    const w = watcher(fake);
    const path = join(inbox, "rsync-copy.stl");
    await writeFile(path, "solid a\nendsolid a\n");
    // A copy that keeps the source's mtime (rsync -t, cp -p) looks old at once.
    await utimes(path, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"));
    await w.pollOnce();
    expect(fake.calls).toEqual([]);
    await tick(w, 15_000);
    expect(fake.calls).toEqual(["rsync-copy.stl"]);
  });
});

describe("ignored names", () => {
  test.each([
    [".hidden.3mf", true],
    [".DS_Store", true],
    ["model.3mf.part", true],
    ["model.3mf.PART", true],
    ["model.3mf.crdownload", true],
    ["model.3mf.CRDOWNLOAD", true],
    ["model.stl.tmp", true],
    ["model.stl.Tmp", true],
    ["model.3mf", false],
    ["part.stl", false],
    ["tmp.scad", false],
    ["model.partial.3mf", false],
  ])("%s ignored: %s", (name, ignored) => {
    expect(isIgnoredName(name)).toBe(ignored);
  });

  test("ignored files, folders and symlinks are never imported or moved", async () => {
    const fake = fakeIngest();
    const w = watcher(fake);
    const names = [".hidden.stl", "a.stl.part", "b.stl.crdownload", "c.stl.tmp"];
    for (const name of names) await writeFile(join(inbox, name), "solid a\nendsolid a\n");
    await mkdir(join(inbox, "a folder.stl"));
    await writeFile(join(root, "outside.stl"), "solid outside\nendsolid outside\n");
    await symlink(join(root, "outside.stl"), join(inbox, "link.stl"));

    await w.pollOnce();
    await tick(w, 15_000);
    await tick(w, 15_000);

    expect(fake.calls).toEqual([]);
    expect((await readdir(inbox)).sort()).toEqual([...names, "a folder.stl", "link.stl"].sort());
    expect(await exists(join(root, "outside.stl"))).toBe(true);
  });

  test("the failed folder itself is never scanned", async () => {
    const fake = fakeIngest();
    const w = watcher(fake);
    await mkdir(join(inbox, FAILED_DIR));
    await writeFile(join(inbox, FAILED_DIR, "old.stl"), "solid a\nendsolid a\n");
    await w.pollOnce();
    await tick(w, 15_000);
    expect(fake.calls).toEqual([]);
    expect(await readdir(join(inbox, FAILED_DIR))).toEqual(["old.stl"]);
  });
});

describe("after ingest", () => {
  test("the inbox copy is deleted only when the stored size and SHA-256 match it", async () => {
    const fake = fakeIngest();
    const w = watcher(fake);
    await writeFile(join(inbox, "good.stl"), "solid good\nendsolid good\n");
    await w.pollOnce();
    await tick(w, 15_000);
    expect(await exists(join(inbox, "good.stl"))).toBe(false);
    expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
  });

  test("a file that changed while it was imported is kept in failed, with a reason, and not imported again", async () => {
    const fake = fakeIngest();
    // Ingest stores the bytes it read, then something appends to the inbox
    // copy before the watcher checks it.
    const ingest = {
      async ingestFile(input: IngestInput) {
        const result = await fake.ingest.ingestFile(input);
        await appendFile(join(inbox, "changing.stl"), "more bytes\n");
        return result;
      },
    };
    const w = watcher(fake, { ingest });
    await writeFile(join(inbox, "changing.stl"), "solid a\nendsolid a\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);

    expect(pass.failed).toEqual([{ name: "changing.stl", reason: CHANGED_REASON }]);
    expect(await exists(join(inbox, "changing.stl"))).toBe(false);
    expect(await readFile(join(inbox, FAILED_DIR, `changing.stl${REASON_SUFFIX}`), "utf8")).toBe(
      reasonFileText(CHANGED_REASON),
    );
    await tick(w, 15_000);
    expect(fake.calls).toEqual(["changing.stl"]);
  });

  test.each([
    ["no record", async () => undefined],
    [
      "a lookup that fails",
      async () => {
        throw new Error("connection terminated");
      },
    ],
  ])(
    "an import that cannot be confirmed (%s) is kept in failed, not deleted",
    async (_l, lookup) => {
      const fake = fakeIngest();
      const w = watcher(fake, { storedFile: lookup });
      await writeFile(join(inbox, "unconfirmed.stl"), "solid a\nendsolid a\n");
      await w.pollOnce();
      const pass = await tick(w, 15_000);
      expect(pass.failed).toEqual([{ name: "unconfirmed.stl", reason: UNCONFIRMED_REASON }]);
      expect(await exists(join(inbox, FAILED_DIR, "unconfirmed.stl"))).toBe(true);
      await tick(w, 15_000);
      expect(fake.calls).toEqual(["unconfirmed.stl"]);
    },
  );

  test("an inbox copy that cannot be deleted is not imported again", async (ctx) => {
    if (process.getuid?.() === 0) {
      // Written reason for the skip: root ignores the folder's mode, so the
      // unlink cannot be made to fail. Skipped, not passed, so the report
      // says this checked nothing.
      return ctx.skip();
    }
    const fake = fakeIngest(async () => {
      await chmod(inbox, 0o555);
    });
    const w = watcher(fake);
    await writeFile(join(inbox, "stuck.stl"), "solid a\nendsolid a\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(pass.imported).toHaveLength(1);
    expect(await exists(join(inbox, "stuck.stl"))).toBe(true);
    expect(lines.some((l) => l.includes("stuck.stl") && l.includes("could not delete"))).toBe(true);
    await tick(w, 15_000);
    await tick(w, 15_000);
    expect(fake.calls).toEqual(["stuck.stl"]);
  });

  test("onIngested runs with the stored file once ingest returns, before the stored copy is checked", async () => {
    const fake = fakeIngest();
    const order: string[] = [];
    const handed: Array<{ modelId: string; fileId: string }> = [];
    const w = watcher(fake, {
      onIngested: async (result) => {
        order.push("onIngested");
        handed.push(result);
      },
      storedFile: async (id) => {
        order.push("storedFile");
        return fake.stored.get(id);
      },
    });
    await writeFile(join(inbox, "plates.stl"), "solid p\nendsolid p\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(pass.imported).toHaveLength(1);
    const [imported] = pass.imported;
    expect(handed).toEqual([{ modelId: imported?.modelId, fileId: imported?.fileId }]);
    expect(order).toEqual(["onIngested", "storedFile"]);
    expect(await exists(join(inbox, "plates.stl"))).toBe(false);
  });

  test("an onIngested that fails is logged, and the import and the delete still go ahead", async () => {
    const fake = fakeIngest();
    const w = watcher(fake, {
      onIngested: async () => {
        throw new Error("slicer queue is not there");
      },
    });
    await writeFile(join(inbox, "queued.stl"), "solid q\nendsolid q\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(pass.imported).toHaveLength(1);
    expect(pass.failed).toEqual([]);
    expect(await exists(join(inbox, "queued.stl"))).toBe(false);
    expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
    expect(
      lines.some((l) => l.includes("queued.stl") && l.includes("slicer queue is not there")),
    ).toBe(true);
    await tick(w, 15_000);
    expect(fake.calls).toEqual(["queued.stl"]);
  });

  test("onIngested does not run for a file ingest refuses", async () => {
    const fake = fakeIngest(() => {
      throw new IngestError("unsupported_type", "Refused");
    });
    const handed: unknown[] = [];
    const w = watcher(fake, {
      onIngested: async (result) => {
        handed.push(result);
      },
    });
    await writeFile(join(inbox, "notes.stl"), "not a model\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(pass.failed).toHaveLength(1);
    expect(handed).toEqual([]);
  });

  test("onIngested runs for an earlier import whose answer was lost, since that attempt never ran it", async () => {
    const fake = fakeIngest();
    let lost = true;
    const ingest = {
      async ingestFile(input: IngestInput) {
        await fake.ingest.ingestFile(input);
        if (lost) {
          lost = false;
          throw new Error("Connection terminated unexpectedly");
        }
        throw new Error("a retry must not reach ingest");
      },
    };
    const handed: Array<{ modelId: string; fileId: string }> = [];
    const w = watcher(fake, {
      ingest,
      findImported: async (file) => storedRow(fake, file),
      onIngested: async (result) => {
        handed.push(result);
      },
    });
    await writeFile(join(inbox, "lost.stl"), "solid lost\nendsolid lost\n");
    await w.pollOnce();
    const id = await inboxIdOf("lost.stl");
    await tick(w, 15_000);
    expect(handed).toEqual([]);
    const retry = await tick(w, 5_000);
    expect(retry.imported).toEqual([{ name: "lost.stl", modelId: "model-1", fileId: id }]);
    expect(handed).toEqual([{ modelId: "model-1", fileId: id }]);
  });

  test("onIngested is required, and the server's estimates wiring queues the stored file", async () => {
    const fake = fakeIngest();
    const without: Omit<InboxWatcherDeps, "onIngested"> = {
      dir: inbox,
      settleSeconds: 15,
      tmpDir: join(root, "tmp"),
      ingest: fake.ingest,
      storedFile: async (id) => fake.stored.get(id),
      findImported: async () => [],
      probes: {
        database: async () => undefined,
        store: async () => undefined,
        tmpDir: async () => undefined,
      },
      now: () => clock,
      log: (line) => lines.push(line),
    };
    // @ts-expect-error A watcher built without onIngested must not compile, or
    // inbox plates would wait for the 10-minute Orca poll; pnpm tsc -b checks
    // this line, since vitest does not type-check.
    const missing: InboxWatcherDeps = without;
    expect(missing.dir).toBe(inbox);

    const queued: string[] = [];
    const estimates: Pick<Estimates, "enqueueFile"> = {
      enqueueFile: async (fileId) => {
        queued.push(fileId);
        return 1;
      },
    };
    // The wiring watch.ts gives the server above createInboxWatcher, as written there.
    const w = createInboxWatcher({
      ...without,
      onIngested: (r) => estimates.enqueueFile(r.fileId),
    });
    await writeFile(join(inbox, "wired.stl"), "solid w\nendsolid w\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(pass.imported).toHaveLength(1);
    expect(queued).toEqual([pass.imported[0]?.fileId]);
  });
});

describe("a symlink swapped in for a settled file", () => {
  // The only check on what a name is happens at the listing's lstat. These
  // pin that the watcher reads the file it checked and never follows a link
  // put in its place afterwards (the header: symlinks are never imported).
  const OUTSIDE_TEXT = "not a model, and not the inbox's to read\n";

  /** Renames a symlink to target over the inbox name, as a hostile writer would. */
  function swapInLink(target: string, name: string): void {
    symlinkSync(target, join(inbox, "link.swap.part"));
    renameSync(join(inbox, "link.swap.part"), join(inbox, name));
  }

  test("a link swapped in after the check and before the file is opened is not followed or imported", async () => {
    const fake = fakeIngest();
    let swap = false;
    const outside = join(root, "outside.scad");
    const w = watcher(fake, {
      // now() is read just after the file's lstat, before it is opened.
      now: () => {
        if (swap) {
          swap = false;
          swapInLink(outside, "model.scad");
        }
        return clock;
      },
    });
    await writeFile(outside, OUTSIDE_TEXT);
    await writeFile(join(inbox, "model.scad"), "cube(1);\n");
    await w.pollOnce();
    swap = true;
    const pass = await tick(w, 15_000);

    expect(fake.calls).toEqual([]);
    expect(pass.imported).toEqual([]);
    expect(pass.failed).toEqual([]);
    expect((await lstat(join(inbox, "model.scad"))).isSymbolicLink()).toBe(true);
    expect(await readFile(outside, "utf8")).toBe(OUTSIDE_TEXT);
    expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
    // The link is ignored from then on, as any symlink is.
    await tick(w, 15_000);
    await tick(w, 15_000);
    expect(fake.calls).toEqual([]);
  });

  test("a link swapped in once the file is open imports the settled bytes, and the link is left alone", async () => {
    const fake = fakeIngest();
    const outside = join(root, "outside.scad");
    const original = "cube(2);\n";
    const tmpPaths: string[] = [];
    const ingest = {
      async ingestFile(input: IngestInput) {
        tmpPaths.push(input.tmpPath);
        return fake.ingest.ingestFile(input);
      },
    };
    const w = watcher(fake, {
      ingest,
      // Asked before the upload, after the file is opened: the swap lands in
      // the window the database round trip leaves.
      findImported: async () => {
        swapInLink(outside, "model.scad");
        return [];
      },
    });
    await writeFile(outside, OUTSIDE_TEXT);
    await writeFile(join(inbox, "model.scad"), original);
    await w.pollOnce();
    const pass = await tick(w, 15_000);

    expect(pass.imported).toHaveLength(1);
    const fileId = pass.imported[0]?.fileId ?? "";
    expect(fake.stored.get(fileId)?.sha256).toEqual(sha256(Buffer.from(original)));
    // Ingest read the watcher's own copy, never a path in the inbox, and the
    // copy is gone once ingest is done with it.
    expect(tmpPaths).toHaveLength(1);
    expect(tmpPaths[0]?.startsWith(join(root, "tmp"))).toBe(true);
    expect(await exists(tmpPaths[0] ?? "")).toBe(false);
    // The link is neither deleted nor moved, and what it points at is untouched.
    expect((await lstat(join(inbox, "model.scad"))).isSymbolicLink()).toBe(true);
    expect(await readFile(outside, "utf8")).toBe(OUTSIDE_TEXT);
    expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
  });
});

/** Writes a new file and renames it over the inbox name, as rsync does: a new inode under the name. */
function renameOverSync(name: string, text: string): void {
  const temp = join(inbox, `.${name}.swap`);
  writeFileSync(temp, text);
  renameSync(temp, join(inbox, name));
}

describe("a file put under an imported file's name while it is checked", () => {
  // After an import the watcher checks the inbox copy and deletes it. A writer
  // that renames a new file over the name in that time (rsync does this) must
  // never lose that file: it was never imported, and the inbox copy can be
  // its only copy.
  const FIRST = "solid first\nendsolid first\n";
  const SECOND = "solid second, a different file\nendsolid second\n";

  test.each([
    ["while the stored record is read", "record"],
    ["while the open inbox file is hashed again", "hash"],
  ])(
    "a same-named file renamed in %s is not deleted, and is imported as a file of its own",
    async (_l, when) => {
      const fake = fakeIngest();
      const path = join(inbox, "part.stl");
      let pending = true;
      const swap = () => {
        if (!pending) return;
        pending = false;
        renameOverSync("part.stl", SECOND);
      };
      if (when === "hash") {
        // The check after the import reads the open file with createReadStream;
        // the copy before it reads with read, so this runs only for the check.
        fsHooks.wrap = (opened, handle) => {
          if (opened !== path) return handle;
          return patched(handle, {
            createReadStream: (...args: unknown[]) => {
              swap();
              return Reflect.apply(handle.createReadStream, handle, args);
            },
          });
        };
      }
      const w = watcher(fake, {
        storedFile: async (id) => {
          if (when === "record") swap();
          return fake.stored.get(id);
        },
      });
      await writeFile(path, FIRST);
      await w.pollOnce();
      const pass = await tick(w, 15_000);

      expect(pending).toBe(false);
      expect(pass.imported.map((i) => i.name)).toEqual(["part.stl"]);
      expect(pass.failed).toEqual([]);
      // The new file is still under the name, untouched, and nothing else is left.
      expect(await readFile(path, "utf8")).toBe(SECOND);
      expect(await readdir(inbox)).toEqual(["part.stl"]);
      expect(
        lines.some(
          (l) => l.includes("part.stl") && l.includes("another file was put under its name"),
        ),
      ).toBe(true);

      // It is a new file: it settles and is imported as a model of its own.
      await tick(w, 5_000);
      const again = await tick(w, 15_000);
      expect(fake.calls).toEqual(["part.stl", "part.stl"]);
      expect(again.imported).toHaveLength(1);
      const fileId = again.imported[0]?.fileId ?? "";
      expect(fake.stored.get(fileId)?.sha256).toEqual(sha256(Buffer.from(SECOND)));
      expect(await readdir(inbox)).toEqual([]);
    },
  );

  test("a same-named file that cannot be put back because a third took the name moves to failed, not lost", async () => {
    const fake = fakeIngest();
    const path = join(inbox, "part.stl");
    const THIRD = "solid third\nendsolid third\n";
    let pending = true;
    fsHooks.beforeLink = async (newPath) => {
      if (newPath === path) await writeFile(path, THIRD);
    };
    const w = watcher(fake, {
      storedFile: async (id) => {
        if (pending) {
          pending = false;
          renameOverSync("part.stl", SECOND);
        }
        return fake.stored.get(id);
      },
    });
    await writeFile(path, FIRST);
    await w.pollOnce();
    const pass = await tick(w, 15_000);

    expect(pass.imported.map((i) => i.name)).toEqual(["part.stl"]);
    expect(pass.failed).toEqual([{ name: "part.stl", reason: SWAPPED_REASON }]);
    expect(await readFile(join(inbox, FAILED_DIR, "part.stl"), "utf8")).toBe(SECOND);
    expect(await readFile(join(inbox, FAILED_DIR, `part.stl${REASON_SUFFIX}`), "utf8")).toBe(
      reasonFileText(SWAPPED_REASON),
    );
    expect(await readFile(path, "utf8")).toBe(THIRD);
    expect((await readdir(inbox)).sort()).toEqual([FAILED_DIR, "part.stl"].sort());
  });

  test("a FIFO put under the name, which cannot be put back, moves to failed with the put-back reason, not the swapped one", async () => {
    const fake = fakeIngest();
    const path = join(inbox, "part.stl");
    let swapped = false;
    const w = watcher(fake, {
      storedFile: async (id) => {
        if (!swapped) {
          swapped = true;
          const temp = join(inbox, ".part.stl.fifo");
          execFileSync("mkfifo", [temp]);
          renameSync(temp, path);
        }
        return fake.stored.get(id);
      },
    });
    await writeFile(path, FIRST);
    await w.pollOnce();
    const pass = await tick(w, 15_000);

    expect(swapped).toBe(true);
    expect(pass.imported.map((i) => i.name)).toEqual(["part.stl"]);
    // Nothing took the name, so the reason never says another file did.
    expect(pass.failed.map((f) => f.reason)).not.toContain(SWAPPED_REASON);
    expect(pass.failed).toEqual([{ name: "part.stl", reason: PUT_BACK_FAILED_REASON }]);
    expect((await lstat(join(inbox, FAILED_DIR, "part.stl"))).isFIFO()).toBe(true);
    expect(await readFile(join(inbox, FAILED_DIR, `part.stl${REASON_SUFFIX}`), "utf8")).toBe(
      reasonFileText(PUT_BACK_FAILED_REASON),
    );
    expect(await readdir(inbox)).toEqual([FAILED_DIR]);
  });

  test("a file left in a holding folder by a process that stopped part way moves to failed with a reason", async () => {
    const fake = fakeIngest();
    const holding = join(inbox, `${HOLD_PREFIX}0190a6f0-0000-7000-8000-000000000000`);
    await mkdir(holding);
    await writeFile(join(holding, "left.stl"), FIRST);
    const w = watcher(fake);
    const pass = await w.pollOnce();

    expect(pass.failed).toEqual([{ name: "left.stl", reason: HELD_REASON }]);
    expect(await readFile(join(inbox, FAILED_DIR, "left.stl"), "utf8")).toBe(FIRST);
    expect(await readFile(join(inbox, FAILED_DIR, `left.stl${REASON_SUFFIX}`), "utf8")).toBe(
      reasonFileText(HELD_REASON),
    );
    expect(await readdir(inbox)).toEqual([FAILED_DIR]);
    expect(fake.calls).toEqual([]);
  });

  test("a file overwritten in place after its check and before it is deleted is kept in failed, never deleted", async () => {
    // Windows Explorer, or cp onto an existing name, writes the same inode
    // (O_TRUNC): the device and inode under the name still match the open
    // file, but the bytes are new and were never imported.
    const fake = fakeIngest();
    const path = join(inbox, "part.stl");
    let overwritten = false;
    fsHooks.beforeCreate = async (newPath) => {
      // The last moment before the delete: the move into the holding folder.
      if (overwritten || !newPath.startsWith(join(inbox, HOLD_PREFIX))) return;
      overwritten = true;
      writeFileSync(path, SECOND);
    };
    const w = watcher(fake);
    await writeFile(path, FIRST);
    const before = await lstat(path, { bigint: true });
    await w.pollOnce();
    const pass = await tick(w, 15_000);

    expect(overwritten).toBe(true);
    expect(pass.imported.map((i) => i.name)).toEqual(["part.stl"]);
    expect(pass.failed).toEqual([{ name: "part.stl", reason: CHANGED_REASON }]);
    const kept = join(inbox, FAILED_DIR, "part.stl");
    expect(await readFile(kept, "utf8")).toBe(SECOND);
    expect((await lstat(kept, { bigint: true })).ino).toBe(before.ino);
    expect(await readFile(`${kept}${REASON_SUFFIX}`, "utf8")).toBe(reasonFileText(CHANGED_REASON));
    expect(await readdir(inbox)).toEqual([FAILED_DIR]);
    expect(lines.some((l) => l.includes("deleted the inbox copy"))).toBe(false);
  });
});

describe("a file put under an imported file's name during the import", () => {
  // A writer can rename a new file over the name while ingest uploads the old
  // one (the longest step) or while onIngested runs. That new file was never
  // imported: it stays in the inbox, untouched, and is imported later as a
  // file of its own, never moved to failed with a reason that says a model
  // was made from it. The import that finished stands.
  const FIRST = "solid first\nendsolid first\n";
  const SECOND = "solid second, a different file\nendsolid second\n";

  test.each([
    ["during ingest", "ingest", "found"],
    ["while onIngested runs", "onIngested", "found"],
    ["during ingest, with no record of the stored file", "ingest", "missing"],
  ])(
    "a new file renamed over the name %s stays in the inbox and is imported later as its own model",
    async (_l, when, record) => {
      const path = join(inbox, "part.stl");
      // The new file as it was put there, to see that it is left untouched.
      let swappedIn: BigIntStats | undefined;
      const swap = () => {
        renameOverSync("part.stl", SECOND);
        swappedIn = lstatSync(path, { bigint: true });
      };
      let ingested = 0;
      const fake = fakeIngest(() => {
        ingested += 1;
        // Ingest has the watcher's copy; the swap lands while it uploads.
        if (when === "ingest" && ingested === 1) swap();
      });
      let pending = true;
      const w = watcher(fake, {
        onIngested: async () => {
          if (when === "onIngested" && pending) {
            pending = false;
            swap();
          }
        },
        // The first import's record is missing in the "missing" case; the
        // later import of the new file is confirmed as usual.
        storedFile: async (id) =>
          record === "missing" && fake.calls.length === 1 ? undefined : fake.stored.get(id),
      });
      await writeFile(path, FIRST);
      const firstId = await inboxIdOf("part.stl");
      await w.pollOnce();
      const pass = await tick(w, 15_000);

      // The first import stands.
      expect(pass.imported).toEqual([{ name: "part.stl", modelId: "model-1", fileId: firstId }]);
      expect(fake.stored.get(firstId)?.sha256).toEqual(sha256(Buffer.from(FIRST)));
      // The new file is left under the name, untouched, and nothing went to failed.
      expect(pass.failed).toEqual([]);
      expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
      expect(await readFile(path, "utf8")).toBe(SECOND);
      expect(await readdir(inbox)).toEqual(["part.stl"]);
      expect(lines.some((l) => l.includes(`moved part.stl to ${FAILED_DIR}`))).toBe(false);
      // Untouched: never moved aside and linked or copied back, which would
      // change its inode or its ctime.
      const now = await lstat(path, { bigint: true });
      expect(swappedIn).toBeDefined();
      expect([now.ino, now.ctimeNs]).toEqual([swappedIn?.ino, swappedIn?.ctimeNs]);

      // It is a new file: it settles and is imported as a model of its own.
      await tick(w, 5_000);
      const again = await tick(w, 15_000);
      expect(fake.calls).toEqual(["part.stl", "part.stl"]);
      expect(again.imported).toHaveLength(1);
      const secondId = again.imported[0]?.fileId ?? "";
      expect(secondId).not.toBe(firstId);
      expect(fake.stored.get(secondId)?.sha256).toEqual(sha256(Buffer.from(SECOND)));
      expect(again.failed).toEqual([]);
      expect(await readdir(inbox)).toEqual([]);
    },
  );

  test.each([
    ["no record of the stored file is found", "missing"],
    ["the stored record does not match", "mismatch"],
  ])(
    "when %s, a new file renamed over the name before it is moved is not moved to failed, and is imported later",
    async (_l, record) => {
      const fake = fakeIngest();
      const path = join(inbox, "part.stl");
      let first = true;
      const swapOnce = () => {
        if (!first) return;
        first = false;
        renameOverSync("part.stl", SECOND);
      };
      const w = watcher(fake, {
        storedFile: async (id) => {
          const real = fake.stored.get(id);
          if (fake.calls.length > 1) return real;
          if (record === "missing") {
            // The record read is the last step before the move.
            swapOnce();
            return undefined;
          }
          return { size: 1, sha256: Buffer.alloc(32) };
        },
      });
      if (record === "mismatch") {
        // The check hashes the open file with createReadStream (the copy
        // before it reads with read), and then moves what holds the name.
        fsHooks.wrap = (opened, handle) => {
          if (opened !== path) return handle;
          return patched(handle, {
            createReadStream: (...args: unknown[]) => {
              swapOnce();
              return Reflect.apply(handle.createReadStream, handle, args);
            },
          });
        };
      }
      await writeFile(path, FIRST);
      await w.pollOnce();
      const pass = await tick(w, 15_000);

      expect(first).toBe(false);
      expect(pass.imported.map((i) => i.name)).toEqual(["part.stl"]);
      expect(pass.failed).toEqual([]);
      expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
      expect(await readFile(path, "utf8")).toBe(SECOND);
      expect(await readdir(inbox)).toEqual(["part.stl"]);

      await tick(w, 5_000);
      const again = await tick(w, 15_000);
      expect(again.imported).toHaveLength(1);
      const fileId = again.imported[0]?.fileId ?? "";
      expect(fake.stored.get(fileId)?.sha256).toEqual(sha256(Buffer.from(SECOND)));
      expect(await readdir(inbox)).toEqual([]);
    },
  );

  test.each([
    ["changed during its import", "changed"],
    ["has a stored copy that cannot be confirmed", "unconfirmed"],
  ])(
    "an imported file that %s, with no usable failed folder, stays in its holding folder: never put back, never imported twice after a restart, and moved to failed once the folder is usable",
    async (_l, why) => {
      // Putting the imported file back (a link, or a copy under EPERM) moves
      // its ctime, so a restart would take it for a new arrival, give it new
      // ids and import it a second time. It stays held instead, out of the
      // listing, and the sweep moves it to failed at the first pass after the
      // failed folder can be used, in this process or after a restart.
      const fake = fakeIngest();
      const name = "changing.stl";
      const path = join(inbox, name);
      const ingest = {
        async ingestFile(input: IngestInput) {
          const result = await fake.ingest.ingestFile(input);
          if (why === "changed") await appendFile(path, "more bytes\n");
          return result;
        },
      };
      const deps = {
        ingest,
        storedFile: async (id: string) => (why === "changed" ? fake.stored.get(id) : undefined),
        findImported: async (q: ImportedQuery) => storedRow(fake, q),
      };
      const w = watcher(fake, deps);
      // A plain file where the failed folder should be: nothing can move into it.
      await writeFile(join(inbox, FAILED_DIR), "in the way\n");
      await writeFile(path, "solid a\nendsolid a\n");
      const reason = why === "changed" ? CHANGED_REASON : UNCONFIRMED_REASON;
      const expected =
        why === "changed" ? "solid a\nendsolid a\nmore bytes\n" : "solid a\nendsolid a\n";
      await w.pollOnce();
      const pass = await tick(w, 15_000);

      expect(pass.imported.map((i) => i.name)).toEqual([name]);
      expect(pass.failed).toEqual([]);
      // Not under its name: still in the holding folder, whole, logged.
      const holds = (await readdir(inbox)).filter((e) => e.startsWith(HOLD_PREFIX));
      expect(holds).toHaveLength(1);
      expect((await readdir(inbox)).sort()).toEqual([FAILED_DIR, ...holds].sort());
      const held = join(inbox, holds[0] ?? "", name);
      expect(await readFile(held, "utf8")).toBe(expected);
      expect(
        lines.some((l) => l.includes(name) && l.includes("could not move") && l.includes(held)),
      ).toBe(true);
      expect(lines.some((l) => l.includes(name) && l.includes(reason))).toBe(true);
      await tick(w, 15_000);
      await tick(w, 15_000);
      expect(fake.calls).toEqual([name]);

      // A restart with the failed folder still unusable: nothing is imported,
      // and the file stays held, logged.
      lines = [];
      const restarted = watcher(fake, deps);
      const swept = await restarted.pollOnce();
      await tick(restarted, 15_000);
      await tick(restarted, 15_000);
      expect(swept.failed).toEqual([]);
      expect(fake.calls).toEqual([name]);
      expect(await readFile(held, "utf8")).toBe(expected);
      expect(lines.some((l) => l.includes(name) && l.includes("could not move"))).toBe(true);
      // Platehouse did not stop: the sweep gives the reason it was kept.
      expect(lines.some((l) => l.includes(name) && l.includes(reason))).toBe(true);
      expect(lines.some((l) => l.includes(HELD_REASON))).toBe(false);

      // Once the folder is usable, the next restart moves it to failed, kept,
      // with the reason it was kept, never HELD_REASON.
      await rm(join(inbox, FAILED_DIR));
      const fixed = watcher(fake, deps);
      const moved = await fixed.pollOnce();
      expect(moved.failed).toEqual([{ name, reason }]);
      expect(await readFile(join(inbox, FAILED_DIR, `${name}${REASON_SUFFIX}`), "utf8")).toBe(
        reasonFileText(reason),
      );
      expect(await readFile(join(inbox, FAILED_DIR, name), "utf8")).toBe(expected);
      expect(await readdir(inbox)).toEqual([FAILED_DIR]);
      await tick(fixed, 15_000);
      await tick(fixed, 15_000);
      expect(fake.calls).toEqual([name]);
    },
  );

  test.each([
    ["changed during its import", "changed"],
    ["has a stored copy that cannot be confirmed", "unconfirmed"],
  ])(
    "an imported file that %s, kept in its holding folder, moves to failed on a later pass of the same watcher once the folder is usable, and is logged as not moved once, not on every pass",
    async (_l, why) => {
      // A kept file waits only for failed to be usable: fixing failed while
      // the server runs releases it at the next pass, not the next restart.
      const fake = fakeIngest();
      const name = "changing.stl";
      const path = join(inbox, name);
      const ingest = {
        async ingestFile(input: IngestInput) {
          const result = await fake.ingest.ingestFile(input);
          if (why === "changed") await appendFile(path, "more bytes\n");
          return result;
        },
      };
      const deps = {
        ingest,
        storedFile: async (id: string) => (why === "changed" ? fake.stored.get(id) : undefined),
        findImported: async (q: ImportedQuery) => storedRow(fake, q),
      };
      const w = watcher(fake, deps);
      await writeFile(join(inbox, FAILED_DIR), "in the way\n");
      await writeFile(path, "solid a\nendsolid a\n");
      const reason = why === "changed" ? CHANGED_REASON : UNCONFIRMED_REASON;
      const expected =
        why === "changed" ? "solid a\nendsolid a\nmore bytes\n" : "solid a\nendsolid a\n";
      await w.pollOnce();
      await tick(w, 15_000);
      const holds = (await readdir(inbox)).filter((e) => e.startsWith(HOLD_PREFIX));
      expect(holds).toHaveLength(1);
      const held = join(inbox, holds[0] ?? "", name);
      expect(await readFile(held, "utf8")).toBe(expected);

      // Later passes with failed still unusable: it stays held, and the line
      // saying it could not be moved is not written again on each pass.
      const notMoved = () => lines.filter((l) => l.includes("could not move")).length;
      const before = notMoved();
      expect(before).toBe(1);
      for (let i = 0; i < 4; i += 1) {
        const later = await tick(w, 15_000);
        expect(later.failed).toEqual([]);
      }
      expect(notMoved()).toBe(before);
      expect(lines.filter((l) => l.includes("could not clear"))).toEqual([]);
      expect(await readFile(held, "utf8")).toBe(expected);

      // failed fixed while the same watcher runs: the next pass moves it.
      await rm(join(inbox, FAILED_DIR));
      const moved = await tick(w, 5_000);
      expect(moved.failed).toEqual([{ name, reason }]);
      expect(await readFile(join(inbox, FAILED_DIR, `${name}${REASON_SUFFIX}`), "utf8")).toBe(
        reasonFileText(reason),
      );
      expect(await readFile(join(inbox, FAILED_DIR, name), "utf8")).toBe(expected);
      expect(await readdir(inbox)).toEqual([FAILED_DIR]);
      expect(lines.some((l) => l.includes(HELD_REASON))).toBe(false);
      await tick(w, 15_000);
      await tick(w, 15_000);
      expect(fake.calls).toEqual([name]);
    },
  );
});

describe("an imported file whose check or delete in its holding folder fails", () => {
  // The imported file is moved into a holding folder to be checked and
  // deleted. When that lstat or unlink throws (an EIO, say), what is held may
  // be the imported file, and putting it back under its name (a link, or a
  // copy under EPERM) moves its ctime, so a restart would take it for a new
  // arrival, give it new ids and import it a second time (#124, the second
  // path of #95). So it is never put back. When the unlink throws, what is
  // held was first shown to be the imported file and its stored copy was
  // confirmed, so its reason says it was stored but not removed
  // (UNREMOVED_REASON), never that the stored copy could not be confirmed.
  // When the lstat or the fstat throws, that was never shown: a newer file
  // may have been renamed over the name just before it was held, so its
  // reason never says it was imported (UNCHECKED_REASON, #135).
  const name = "held.stl";
  const TEXT = "solid held\nendsolid held\n";
  const NEWER = "solid newer, put under the name\nendsolid newer\n";

  const inHold = (at: string) =>
    at.startsWith(join(inbox, HOLD_PREFIX)) && at.endsWith(`${sep}${name}`);

  /**
   * Makes the first lstat or unlink of the held file fail with EIO, or, for
   * fstat, the first stat of the open inbox file after that lstat: the
   * check that would show whether what is held is the imported file.
   */
  function failInHold(fault: "lstat" | "fstat" | "unlink"): () => boolean {
    let fired = false;
    const fail = (at: string) => {
      fired = true;
      return coded(`EIO: i/o error, ${fault} '${at}'`, "EIO");
    };
    if (fault === "fstat") {
      let armed = false;
      fsHooks.beforeLstat = async (at) => {
        if (!fired && inHold(at)) armed = true;
      };
      fsHooks.wrap = (opened, handle) => {
        if (opened !== join(inbox, name)) return handle;
        return patched(handle, {
          stat: async (...args: unknown[]) => {
            if (armed && !fired) throw fail(opened);
            return Reflect.apply(handle.stat, handle, args);
          },
        });
      };
      return () => fired;
    }
    const hook = async (at: string) => {
      if (fired || !inHold(at)) return;
      throw fail(at);
    };
    if (fault === "lstat") fsHooks.beforeLstat = hook;
    else fsHooks.beforeUnlink = hook;
    return () => fired;
  }

  /** Renames NEWER over the name at the moment the watcher moves it into its holding folder. */
  function newerAtHold(): () => boolean {
    let swapped = false;
    fsHooks.beforeCreate = async (newPath) => {
      if (swapped || !inHold(newPath)) return;
      swapped = true;
      renameOverSync(name, NEWER);
    };
    return () => swapped;
  }

  test.each([
    ["lstat", "a reason that never says it was imported", UNCHECKED_REASON],
    ["fstat", "a reason that never says it was imported", UNCHECKED_REASON],
    ["unlink", "a reason that says it was stored but not removed from the inbox", UNREMOVED_REASON],
  ] as const)(
    "when its %s throws, it moves to failed with %s, is never put back under its name, and is not imported again after a restart",
    async (fault, _l, reason) => {
      const fake = fakeIngest();
      const deps = { findImported: async (q: ImportedQuery) => storedRow(fake, q) };
      const w = watcher(fake, deps);
      const fired = failInHold(fault);
      const path = join(inbox, name);
      await writeFile(path, TEXT);
      await w.pollOnce();
      const pass = await tick(w, 15_000);

      expect(fired()).toBe(true);
      expect(pass.imported.map((i) => i.name)).toEqual([name]);
      expect(pass.failed).toEqual([{ name, reason: reason }]);
      expect(await readFile(join(inbox, FAILED_DIR, name), "utf8")).toBe(TEXT);
      expect(await readFile(join(inbox, FAILED_DIR, `${name}${REASON_SUFFIX}`), "utf8")).toBe(
        reasonFileText(reason),
      );
      // Nothing under the name, no holding folder left, the error logged.
      expect(await readdir(inbox)).toEqual([FAILED_DIR]);
      expect(lines.some((l) => l.includes(name) && l.includes("EIO"))).toBe(true);

      // A restart finds nothing to import.
      const restarted = watcher(fake, deps);
      await restarted.pollOnce();
      await tick(restarted, 15_000);
      await tick(restarted, 15_000);
      expect(fake.calls).toEqual([name]);
    },
  );

  test.each([
    ["lstat", UNCHECKED_REASON],
    ["fstat", UNCHECKED_REASON],
    ["unlink", UNREMOVED_REASON],
  ] as const)(
    "when its %s throws and the failed folder is unusable, it stays in its holding folder, is not imported again after a restart, and moves to failed with that reason once the folder is usable",
    async (fault, reason) => {
      const fake = fakeIngest();
      const deps = { findImported: async (q: ImportedQuery) => storedRow(fake, q) };
      const w = watcher(fake, deps);
      // A plain file where the failed folder should be: nothing can move into it.
      await writeFile(join(inbox, FAILED_DIR), "in the way\n");
      const fired = failInHold(fault);
      const path = join(inbox, name);
      await writeFile(path, TEXT);
      await w.pollOnce();
      const pass = await tick(w, 15_000);

      expect(fired()).toBe(true);
      expect(pass.imported.map((i) => i.name)).toEqual([name]);
      expect(pass.failed).toEqual([]);
      // Not under its name: still in the holding folder, whole, logged.
      const holds = (await readdir(inbox)).filter((e) => e.startsWith(HOLD_PREFIX));
      expect(holds).toHaveLength(1);
      expect((await readdir(inbox)).sort()).toEqual([FAILED_DIR, ...holds].sort());
      const held = join(inbox, holds[0] ?? "", name);
      expect(await readFile(held, "utf8")).toBe(TEXT);
      expect(lines.some((l) => l.includes(name) && l.includes("EIO"))).toBe(true);
      expect(lines.some((l) => l.includes(held) && l.includes(reason))).toBe(true);
      await tick(w, 15_000);
      await tick(w, 15_000);
      expect(fake.calls).toEqual([name]);

      // A restart with the failed folder still unusable: nothing is imported,
      // and the file stays held, logged, with the reason it was kept.
      lines = [];
      const restarted = watcher(fake, deps);
      const swept = await restarted.pollOnce();
      await tick(restarted, 15_000);
      await tick(restarted, 15_000);
      expect(swept.failed).toEqual([]);
      expect(fake.calls).toEqual([name]);
      expect(await readFile(held, "utf8")).toBe(TEXT);
      expect(lines.some((l) => l.includes(name) && l.includes(reason))).toBe(true);
      expect(lines.some((l) => l.includes(HELD_REASON))).toBe(false);

      // Once the folder is usable, the next restart moves it to failed, kept,
      // with the reason it was kept, never HELD_REASON.
      await rm(join(inbox, FAILED_DIR));
      const fixed = watcher(fake, deps);
      const moved = await fixed.pollOnce();
      expect(moved.failed).toEqual([{ name, reason: reason }]);
      expect(await readFile(join(inbox, FAILED_DIR, name), "utf8")).toBe(TEXT);
      expect(await readdir(inbox)).toEqual([FAILED_DIR]);
      await tick(fixed, 15_000);
      await tick(fixed, 15_000);
      expect(fake.calls).toEqual([name]);
    },
  );

  test.each([
    ["lstat", UNCHECKED_REASON],
    ["fstat", UNCHECKED_REASON],
    ["unlink", UNREMOVED_REASON],
  ] as const)(
    "when its %s throws and the failed folder is unusable, it moves to failed with that reason on a later pass of the same watcher once the folder is usable",
    async (fault, reason) => {
      const fake = fakeIngest();
      const deps = { findImported: async (q: ImportedQuery) => storedRow(fake, q) };
      const w = watcher(fake, deps);
      await writeFile(join(inbox, FAILED_DIR), "in the way\n");
      const fired = failInHold(fault);
      const path = join(inbox, name);
      await writeFile(path, TEXT);
      await w.pollOnce();
      await tick(w, 15_000);
      expect(fired()).toBe(true);
      const holds = (await readdir(inbox)).filter((e) => e.startsWith(HOLD_PREFIX));
      expect(holds).toHaveLength(1);
      const before = lines.filter((l) => l.includes("could not move")).length;
      expect(before).toBe(1);
      await tick(w, 15_000);
      await tick(w, 15_000);
      expect(lines.filter((l) => l.includes("could not move")).length).toBe(before);

      await rm(join(inbox, FAILED_DIR));
      const moved = await tick(w, 5_000);
      expect(moved.failed).toEqual([{ name, reason }]);
      expect(await readFile(join(inbox, FAILED_DIR, name), "utf8")).toBe(TEXT);
      expect(await readdir(inbox)).toEqual([FAILED_DIR]);
      await tick(w, 15_000);
      await tick(w, 15_000);
      expect(fake.calls).toEqual([name]);
    },
  );

  test.each([["lstat"], ["fstat"]] as const)(
    "a newer file renamed over the name just before it is held, whose %s there throws, moves to failed with a reason that never says it was imported",
    async (fault) => {
      // The check after the import passed, then a writer renamed a newer
      // file over the name, so the newer file is what is held. Its check
      // throws, so nothing showed it is the imported file: a reason saying
      // it was imported and stored would lead the user to delete it as a
      // duplicate of the model already in the library (#135).
      const fake = fakeIngest();
      const deps = { findImported: async (q: ImportedQuery) => storedRow(fake, q) };
      const w = watcher(fake, deps);
      const swapped = newerAtHold();
      const fired = failInHold(fault);
      await writeFile(join(inbox, name), TEXT);
      await w.pollOnce();
      const pass = await tick(w, 15_000);

      expect(swapped()).toBe(true);
      expect(fired()).toBe(true);
      expect(pass.imported.map((i) => i.name)).toEqual([name]);
      expect(pass.failed).toEqual([{ name, reason: UNCHECKED_REASON }]);
      expect(await readFile(join(inbox, FAILED_DIR, name), "utf8")).toBe(NEWER);
      const why = await readFile(join(inbox, FAILED_DIR, `${name}${REASON_SUFFIX}`), "utf8");
      expect(why).toBe(reasonFileText(UNCHECKED_REASON));
      expect(why).not.toBe(reasonFileText(UNREMOVED_REASON));
      expect(await readdir(inbox)).toEqual([FAILED_DIR]);
    },
  );

  test("an imported file whose delete throws after it was shown to be the imported file keeps UNREMOVED_REASON", async () => {
    // The lstat and fstat both answered and showed the same file, its size
    // and mtime unchanged, so only the unlink failed: it was imported and
    // stored, and the reason may say so.
    const fake = fakeIngest();
    const deps = { findImported: async (q: ImportedQuery) => storedRow(fake, q) };
    const w = watcher(fake, deps);
    const fired = failInHold("unlink");
    await writeFile(join(inbox, name), TEXT);
    await w.pollOnce();
    const pass = await tick(w, 15_000);

    expect(fired()).toBe(true);
    expect(pass.failed).toEqual([{ name, reason: UNREMOVED_REASON }]);
    expect(await readFile(join(inbox, FAILED_DIR, name), "utf8")).toBe(TEXT);
    expect(await readFile(join(inbox, FAILED_DIR, `${name}${REASON_SUFFIX}`), "utf8")).toBe(
      reasonFileText(UNREMOVED_REASON),
    );
  });

  /**
   * Deps whose import ends with the given verdict: "unconfirmed" (no record
   * of the stored file) or "changed" (the inbox copy is appended to during
   * the import, so its bytes no longer match the stored copy).
   */
  function verdictDeps(fake: ReturnType<typeof fakeIngest>, verdict: "unconfirmed" | "changed") {
    return {
      ingest: {
        async ingestFile(input: IngestInput) {
          const result = await fake.ingest.ingestFile(input);
          if (verdict === "changed") await appendFile(join(inbox, name), "more bytes\n");
          return result;
        },
      },
      storedFile: async (id: string) => (verdict === "changed" ? fake.stored.get(id) : undefined),
      findImported: async (q: ImportedQuery) => storedRow(fake, q),
    };
  }

  test.each([
    ["lstat", "unconfirmed", TEXT],
    ["fstat", "unconfirmed", TEXT],
    ["lstat", "changed", `${TEXT}more bytes\n`],
    ["fstat", "changed", `${TEXT}more bytes\n`],
  ] as const)(
    "when its %s throws after an import whose verdict was %s, it moves to failed with UNCHECKED_REASON, since nothing showed it is the imported file",
    async (fault, verdict, expected) => {
      // The check that would show what is held is the imported file threw,
      // so a reason saying Platehouse imported it (CHANGED_REASON or
      // UNCONFIRMED_REASON) could be false: it may be a newer file.
      const fake = fakeIngest();
      const w = watcher(fake, verdictDeps(fake, verdict));
      const fired = failInHold(fault);
      await writeFile(join(inbox, name), TEXT);
      await w.pollOnce();
      const pass = await tick(w, 15_000);

      expect(fired()).toBe(true);
      expect(pass.imported.map((i) => i.name)).toEqual([name]);
      expect(pass.failed).toEqual([{ name, reason: UNCHECKED_REASON }]);
      expect(await readFile(join(inbox, FAILED_DIR, name), "utf8")).toBe(expected);
      expect(await readFile(join(inbox, FAILED_DIR, `${name}${REASON_SUFFIX}`), "utf8")).toBe(
        reasonFileText(UNCHECKED_REASON),
      );
      expect(await readdir(inbox)).toEqual([FAILED_DIR]);
      // The verdict the import reached is still logged.
      const had = verdict === "changed" ? CHANGED_REASON : UNCONFIRMED_REASON;
      expect(lines.some((l) => l.includes(name) && l.includes(had))).toBe(true);
    },
  );

  test.each([
    ["lstat", "unconfirmed"],
    ["fstat", "unconfirmed"],
    ["lstat", "changed"],
    ["fstat", "changed"],
  ] as const)(
    "a newer file renamed over the name just before it is held, whose %s there throws after an import whose verdict was %s, moves to failed with a reason that never says it was imported",
    async (fault, verdict) => {
      // importOpen's checks ran on the open handle before the hold, so a
      // newer file renamed over the name in between is what is held. Its
      // check throws: CHANGED_REASON or UNCONFIRMED_REASON would say
      // Platehouse imported it, which it never did.
      const fake = fakeIngest();
      const w = watcher(fake, verdictDeps(fake, verdict));
      const swapped = newerAtHold();
      const fired = failInHold(fault);
      await writeFile(join(inbox, name), TEXT);
      await w.pollOnce();
      const pass = await tick(w, 15_000);

      expect(swapped()).toBe(true);
      expect(fired()).toBe(true);
      expect(pass.imported.map((i) => i.name)).toEqual([name]);
      expect(pass.failed).toEqual([{ name, reason: UNCHECKED_REASON }]);
      expect(await readFile(join(inbox, FAILED_DIR, name), "utf8")).toBe(NEWER);
      const why = await readFile(join(inbox, FAILED_DIR, `${name}${REASON_SUFFIX}`), "utf8");
      expect(why).toBe(reasonFileText(UNCHECKED_REASON));
      expect(why).not.toBe(reasonFileText(CHANGED_REASON));
      expect(why).not.toBe(reasonFileText(UNCONFIRMED_REASON));
      expect(await readdir(inbox)).toEqual([FAILED_DIR]);
    },
  );
});

describe("putting a file back under its name without hard links", () => {
  // A file found under an imported file's name is put back there, never over
  // a file that took the name since. Hard links make that one step; without
  // them (EPERM under fs.protected_hardlinks for a file the watcher does not
  // own, or a filesystem with none), or for a symlink, the put-back must
  // still refuse to replace what took the name.
  const FIRST = "solid first\nendsolid first\n";
  const SECOND = "solid second, a different file\nendsolid second\n";
  const THIRD = "solid third\nendsolid third\n";

  /**
   * Makes a hard link to path fail with EPERM as fs.protected_hardlinks does:
   * from the held file, which another user owns (the SMB writer), but not
   * from a file the watcher made itself. With every, any link to path fails,
   * as on a filesystem with no hard links at all.
   */
  function noHardLinks(path: string, onRefuse: () => void = () => undefined, every = false): void {
    fsHooks.beforeLink = async (newPath, existingPath) => {
      if (newPath !== path) return;
      if (!every && basename(existingPath) !== basename(path)) return;
      onRefuse();
      throw coded(`EPERM: operation not permitted, link '${newPath}'`, "EPERM");
    };
  }

  /** Whether opened is the held file: the name, inside a holding folder. */
  const isHeld = (opened: string, path: string) =>
    opened.startsWith(join(inbox, HOLD_PREFIX)) && basename(opened) === basename(path);

  /** Whether opened is a file the put-back may write: the name, or one in a holding folder. */
  const isPutBackWrite = (opened: string, path: string) =>
    opened === path || (opened.startsWith(join(inbox, HOLD_PREFIX)) && !isHeld(opened, path));

  test.each([
    ["a regular file, with link() refused", "file"],
    ["a symlink", "link"],
  ])(
    "putting back %s never overwrites a file that takes the name just before it",
    async (_l, what) => {
      const fake = fakeIngest();
      const path = join(inbox, "part.stl");
      const outside = join(root, "outside.stl");
      await writeFile(outside, "not the inbox's\n");
      // Armed once the put-back starts: the next thing made under the name.
      let armed = what === "link";
      noHardLinks(path, () => {
        armed = true;
      });
      let swapped = false;
      fsHooks.beforeCreate = async (newPath) => {
        if (!armed || !swapped || newPath !== path) return;
        armed = false;
        // A third file takes the name between any check and the put-back.
        renameOverSync("part.stl", THIRD);
      };
      const w = watcher(fake, {
        storedFile: async (id) => {
          if (!swapped) {
            swapped = true;
            if (what === "file") renameOverSync("part.stl", SECOND);
            else {
              symlinkSync(outside, join(inbox, "part.link.part"));
              renameSync(join(inbox, "part.link.part"), path);
            }
          }
          return fake.stored.get(id);
        },
      });
      await writeFile(path, FIRST);
      await w.pollOnce();
      const pass = await tick(w, 15_000);

      expect(armed).toBe(false);
      expect(pass.imported.map((i) => i.name)).toEqual(["part.stl"]);
      // The third file is never overwritten.
      expect((await lstat(path)).isFile()).toBe(true);
      expect(await readFile(path, "utf8")).toBe(THIRD);
      // What was held goes to failed, kept, with the reason that says so.
      expect(pass.failed).toEqual([{ name: "part.stl", reason: SWAPPED_REASON }]);
      const kept = join(inbox, FAILED_DIR, "part.stl");
      if (what === "file") expect(await readFile(kept, "utf8")).toBe(SECOND);
      else expect((await lstat(kept)).isSymbolicLink()).toBe(true);
      expect(await readFile(outside, "utf8")).toBe("not the inbox's\n");
      expect((await readdir(inbox)).sort()).toEqual([FAILED_DIR, "part.stl"].sort());
    },
  );

  test("with link() refused and the name free, the file is put back whole and imported later as its own model", async () => {
    const fake = fakeIngest();
    const path = join(inbox, "part.stl");
    noHardLinks(path);
    let swapped = false;
    const w = watcher(fake, {
      storedFile: async (id) => {
        if (!swapped) {
          swapped = true;
          renameOverSync("part.stl", SECOND);
        }
        return fake.stored.get(id);
      },
    });
    await writeFile(path, FIRST);
    await w.pollOnce();
    const pass = await tick(w, 15_000);

    expect(pass.failed).toEqual([]);
    expect(await readFile(path, "utf8")).toBe(SECOND);
    expect(await readdir(inbox)).toEqual(["part.stl"]);

    await tick(w, 5_000);
    const again = await tick(w, 15_000);
    expect(again.imported).toHaveLength(1);
    const fileId = again.imported[0]?.fileId ?? "";
    expect(fake.stored.get(fileId)?.sha256).toEqual(sha256(Buffer.from(SECOND)));
    expect(await readdir(inbox)).toEqual([]);
  });

  test("a file renamed over the held name before the copy is not copied", async () => {
    const fake = fakeIngest();
    const path = join(inbox, "part.stl");
    const created: string[] = [];
    fsHooks.beforeCreate = async (newPath) => {
      if (newPath === path) created.push(newPath);
    };
    // Link is refused, and in that moment another file is renamed over the
    // held file's name in its holding folder.
    let swappedHeld = false;
    fsHooks.beforeLink = async (newPath, existingPath) => {
      if (newPath !== path || !isHeld(existingPath, path)) return;
      swappedHeld = true;
      const beside = `${existingPath}.swap`;
      writeFileSync(beside, THIRD);
      renameSync(beside, existingPath);
      throw coded(`EPERM: operation not permitted, link '${newPath}'`, "EPERM");
    };
    let swapped = false;
    const w = watcher(fake, {
      storedFile: async (id) => {
        if (!swapped) {
          swapped = true;
          renameOverSync("part.stl", SECOND);
        }
        return fake.stored.get(id);
      },
    });
    await writeFile(path, FIRST);
    await w.pollOnce();
    const pass = await tick(w, 15_000);

    expect(swappedHeld).toBe(true);
    // Nothing is put back under the name, and nothing was created there.
    await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(created).toEqual([]);
    expect(pass.failed).toEqual([{ name: "part.stl", reason: PUT_BACK_FAILED_REASON }]);
    // The swapped file is kept whole in failed, and no copy is left behind.
    expect(await readFile(join(inbox, FAILED_DIR, "part.stl"), "utf8")).toBe(THIRD);
    const left = await readdir(inbox, { recursive: true });
    expect(left.filter((entry) => basename(entry).startsWith(HOLD_COPY_PREFIX))).toEqual([]);
  });

  test.each([
    ["nothing else takes the name", false],
    ["another file is renamed over the name during the copy", true],
  ])(
    "with link() refused, a put-back on a full disk leaves nothing part-written under the name and loses no file (%s)",
    async (_l, newcomer) => {
      const fake = fakeIngest();
      const path = join(inbox, "part.stl");
      const FOURTH = "solid fourth\nendsolid fourth\n";
      let refused = false;
      noHardLinks(path, () => {
        refused = true;
      });
      // Once link() is refused the disk is full: a new holding folder cannot
      // be made, and a copy's writes fail after the first byte.
      fsHooks.beforeMkdir = async (made) => {
        if (refused && made.startsWith(join(inbox, HOLD_PREFIX))) {
          throw coded(`ENOSPC: no space left on device, mkdir '${made}'`, "ENOSPC");
        }
      };
      fsHooks.wrap = (opened, handle) => {
        if (!refused || !isPutBackWrite(opened, path)) return handle;
        let writes = 0;
        return patched(handle, {
          write: async (...args: unknown[]) => {
            writes += 1;
            if (writes > 1) {
              if (newcomer) renameOverSync("part.stl", FOURTH);
              throw coded("ENOSPC: no space left on device, write", "ENOSPC");
            }
            const [buffer, offset] = args as [Buffer, number];
            return Reflect.apply(handle.write, handle, [buffer, offset, 1, 0]);
          },
        });
      };
      let swapped = false;
      const w = watcher(fake, {
        storedFile: async (id) => {
          if (!swapped) {
            swapped = true;
            renameOverSync("part.stl", SECOND);
          }
          return fake.stored.get(id);
        },
      });
      await writeFile(path, FIRST);
      await w.pollOnce();
      const pass = await tick(w, 15_000);

      expect(refused).toBe(true);
      // The held file is kept whole in failed, with a reason that says it
      // could not be put back, never that another file took the name: the
      // put-back failed on the full disk, whether or not a newcomer came.
      expect(pass.failed.map((f) => f.reason)).not.toContain(SWAPPED_REASON);
      expect(pass.failed).toEqual([{ name: "part.stl", reason: PUT_BACK_FAILED_REASON }]);
      expect(await readFile(join(inbox, FAILED_DIR, "part.stl"), "utf8")).toBe(SECOND);
      expect(await readFile(join(inbox, FAILED_DIR, `part.stl${REASON_SUFFIX}`), "utf8")).toBe(
        reasonFileText(PUT_BACK_FAILED_REASON),
      );
      if (newcomer) {
        // A newcomer is left under the name, whole, never moved or deleted.
        expect(await readFile(path, "utf8")).toBe(FOURTH);
        expect((await readdir(inbox)).sort()).toEqual([FAILED_DIR, "part.stl"].sort());
        return;
      }
      // Nothing part-written is left under the name, or anywhere in the inbox.
      expect(await readdir(inbox)).toEqual([FAILED_DIR]);

      // A watcher started after a restart finds nothing to import.
      fsHooks.wrap = undefined;
      fsHooks.beforeMkdir = undefined;
      const restarted = watcher(fake);
      await restarted.pollOnce();
      await tick(restarted, 15_000);
      await tick(restarted, 15_000);
      expect(fake.calls).toEqual(["part.stl"]);
    },
  );

  test.each([
    ["while it is copied back", "copy"],
    ["just after the copy is linked under the name", "link"],
  ])(
    "with link() refused, a file still being written %s is kept whole in failed, and no cut-short copy is imported",
    async (_l, when) => {
      const fake = fakeIngest();
      const path = join(inbox, "part.stl");
      const MORE = "more bytes the writer sent\n";
      const LATER = "and more after the put-back\n";
      noHardLinks(path);
      // The writer, under another uid over SMB, keeps the file open.
      let writer: number | undefined;
      let appended = false;
      const append = () => {
        if (appended || writer === undefined) return;
        appended = true;
        writeSync(writer, MORE);
      };
      if (when === "copy") {
        // The writer sends more just as the copy is finished.
        fsHooks.wrap = (opened, handle) => {
          if (writer === undefined || !isPutBackWrite(opened, path)) return handle;
          return patched(handle, {
            close: async () => {
              append();
              return handle.close();
            },
          });
        };
      } else {
        const refuse = fsHooks.beforeLink;
        fsHooks.beforeLink = async (newPath, existingPath) => {
          await refuse?.(newPath, existingPath);
          // The copy's own link to the name: the writer sends more first.
          if (newPath === path) append();
        };
      }
      let swapped = false;
      const w = watcher(fake, {
        storedFile: async (id) => {
          if (!swapped) {
            swapped = true;
            renameOverSync("part.stl", SECOND);
            writer = openSync(path, "a");
          }
          return fake.stored.get(id);
        },
      });
      try {
        await writeFile(path, FIRST);
        await w.pollOnce();
        const pass = await tick(w, 15_000);
        expect(appended).toBe(true);
        if (writer !== undefined) writeSync(writer, LATER);

        // The writer's file is kept, the same inode, with everything it wrote.
        expect(pass.failed).toEqual([{ name: "part.stl", reason: STILL_WRITING_REASON }]);
        const kept = join(inbox, FAILED_DIR, "part.stl");
        expect(await readFile(kept, "utf8")).toBe(`${SECOND}${MORE}${LATER}`);
        expect(await readFile(`${kept}${REASON_SUFFIX}`, "utf8")).toBe(
          reasonFileText(STILL_WRITING_REASON),
        );
        // No copy is left under the name to be imported cut short.
        expect(await readdir(inbox)).toEqual([FAILED_DIR]);
        await tick(w, 15_000);
        await tick(w, 15_000);
        expect(fake.calls).toEqual(["part.stl"]);
      } finally {
        if (writer !== undefined) closeSync(writer);
      }
    },
  );

  test("a copy a stopped process left beside a held file is removed, and the held file moves to failed", async () => {
    const fake = fakeIngest();
    const holding = join(inbox, `${HOLD_PREFIX}0190a6f0-0000-7000-8000-000000000000`);
    await mkdir(holding);
    await writeFile(join(holding, "part.stl"), SECOND);
    // Part of a copy back under the name, cut off by the stop.
    await writeFile(
      join(holding, `${HOLD_COPY_PREFIX}0190a6f0-0000-7000-8000-000000000001`),
      "sol",
    );
    const w = watcher(fake);
    const pass = await w.pollOnce();

    expect(pass.failed).toEqual([{ name: "part.stl", reason: HELD_REASON }]);
    expect((await readdir(join(inbox, FAILED_DIR))).sort()).toEqual(
      ["part.stl", `part.stl${REASON_SUFFIX}`].sort(),
    );
    expect(await readFile(join(inbox, FAILED_DIR, "part.stl"), "utf8")).toBe(SECOND);
    expect(await readdir(inbox)).toEqual([FAILED_DIR]);
  });

  test("on a filesystem with no hard links at all, the file is kept whole in failed and nothing part-written is put under the name", async () => {
    const fake = fakeIngest();
    const path = join(inbox, "part.stl");
    noHardLinks(path, () => undefined, true);
    let swapped = false;
    const w = watcher(fake, {
      storedFile: async (id) => {
        if (!swapped) {
          swapped = true;
          renameOverSync("part.stl", SECOND);
        }
        return fake.stored.get(id);
      },
    });
    await writeFile(path, FIRST);
    await w.pollOnce();
    const pass = await tick(w, 15_000);

    // Nothing took the name, so the reason never says another file did.
    expect(pass.failed.map((f) => f.reason)).not.toContain(SWAPPED_REASON);
    expect(pass.failed).toEqual([{ name: "part.stl", reason: PUT_BACK_FAILED_REASON }]);
    expect(await readFile(join(inbox, FAILED_DIR, "part.stl"), "utf8")).toBe(SECOND);
    expect(await readFile(join(inbox, FAILED_DIR, `part.stl${REASON_SUFFIX}`), "utf8")).toBe(
      reasonFileText(PUT_BACK_FAILED_REASON),
    );
    expect(await readdir(inbox)).toEqual([FAILED_DIR]);
  });

  test("with link() refused and the held file unreadable (EACCES), it is kept in failed with the put-back reason, not the swapped one", async () => {
    const fake = fakeIngest();
    const path = join(inbox, "part.stl");
    noHardLinks(path);
    // The held file cannot be opened for the copy back, as for a file
    // another user owns with no read permission for the watcher.
    let denied = false;
    fsHooks.wrap = (opened, handle) => {
      if (!isHeld(opened, path)) return handle;
      denied = true;
      void handle.close();
      throw coded(`EACCES: permission denied, open '${opened}'`, "EACCES");
    };
    let swapped = false;
    const w = watcher(fake, {
      storedFile: async (id) => {
        if (!swapped) {
          swapped = true;
          renameOverSync("part.stl", SECOND);
        }
        return fake.stored.get(id);
      },
    });
    await writeFile(path, FIRST);
    await w.pollOnce();
    const pass = await tick(w, 15_000);

    expect(denied).toBe(true);
    expect(pass.failed.map((f) => f.reason)).not.toContain(SWAPPED_REASON);
    expect(pass.failed).toEqual([{ name: "part.stl", reason: PUT_BACK_FAILED_REASON }]);
    expect(await readFile(join(inbox, FAILED_DIR, "part.stl"), "utf8")).toBe(SECOND);
    expect(await readFile(join(inbox, FAILED_DIR, `part.stl${REASON_SUFFIX}`), "utf8")).toBe(
      reasonFileText(PUT_BACK_FAILED_REASON),
    );
    // The real error is in the log, and nothing is left under the name.
    expect(lines.some((l) => l.includes("part.stl") && l.includes("EACCES"))).toBe(true);
    expect(await readdir(inbox)).toEqual([FAILED_DIR]);
  });

  test("with link() refused, a copy that must be taken back out from under the name with no new folder to be had is still taken out, not left to be imported after a restart", async () => {
    // The writer sends more just before the copy is linked under the name, so
    // the copy is cut short and must come back out; by then no new holding
    // folder can be made (the writer has just filled the disk).
    const fake = fakeIngest();
    const path = join(inbox, "part.stl");
    const MORE = "more bytes the writer sent\n";
    noHardLinks(path);
    let writer: number | undefined;
    let appended = false;
    const refuse = fsHooks.beforeLink;
    fsHooks.beforeLink = async (newPath, existingPath) => {
      await refuse?.(newPath, existingPath);
      if (newPath === path && !appended && writer !== undefined) {
        appended = true;
        writeSync(writer, MORE);
      }
    };
    fsHooks.beforeMkdir = async (made) => {
      if (appended && made.startsWith(join(inbox, HOLD_PREFIX))) {
        throw coded(`ENOSPC: no space left on device, mkdir '${made}'`, "ENOSPC");
      }
    };
    let swapped = false;
    const w = watcher(fake, {
      storedFile: async (id) => {
        if (!swapped) {
          swapped = true;
          renameOverSync("part.stl", SECOND);
          writer = openSync(path, "a");
        }
        return fake.stored.get(id);
      },
    });
    try {
      await writeFile(path, FIRST);
      await w.pollOnce();
      const pass = await tick(w, 15_000);
      expect(appended).toBe(true);

      // The writer's file is kept whole in failed, the cut-short copy is gone.
      expect(pass.failed).toEqual([{ name: "part.stl", reason: STILL_WRITING_REASON }]);
      expect(await readFile(join(inbox, FAILED_DIR, "part.stl"), "utf8")).toBe(`${SECOND}${MORE}`);
      expect(await readdir(inbox)).toEqual([FAILED_DIR]);

      // A watcher started after a restart finds nothing to import.
      fsHooks.beforeLink = undefined;
      fsHooks.beforeMkdir = undefined;
      const restarted = watcher(fake);
      await restarted.pollOnce();
      await tick(restarted, 15_000);
      await tick(restarted, 15_000);
      expect(fake.calls).toEqual(["part.stl"]);
    } finally {
      if (writer !== undefined) closeSync(writer);
    }
  });

  test("a copy a stopped process had set aside from under the name moves to failed under the inbox name, kept, not deleted", async () => {
    // takeBackCopy sets aside what holds the name inside the holding folder.
    // It may be a writer's file renamed over the name, not the watcher's own
    // copy, so the restart sweep keeps it, under the name it had.
    const fake = fakeIngest();
    const holding = join(inbox, `${HOLD_PREFIX}0190a6f0-0000-7000-8000-000000000000`);
    await mkdir(holding);
    await writeFile(join(holding, "part.stl"), SECOND);
    await writeFile(
      join(holding, `${HOLD_ASIDE_PREFIX}0190a6f0-0000-7000-8000-000000000002-part.stl`),
      THIRD,
    );
    const w = watcher(fake);
    const pass = await w.pollOnce();

    expect(pass.failed).toEqual([
      { name: "part.stl", reason: HELD_REASON },
      { name: "part.stl", reason: HELD_REASON },
    ]);
    const failed = join(inbox, FAILED_DIR);
    expect((await readdir(failed)).sort()).toEqual(
      [
        "part (2).stl",
        `part (2).stl${REASON_SUFFIX}`,
        "part.stl",
        `part.stl${REASON_SUFFIX}`,
      ].sort(),
    );
    const kept = [
      await readFile(join(failed, "part.stl"), "utf8"),
      await readFile(join(failed, "part (2).stl"), "utf8"),
    ].sort();
    expect(kept).toEqual([SECOND, THIRD].sort());
    expect(await readdir(inbox)).toEqual([FAILED_DIR]);
    expect(fake.calls).toEqual([]);
  });

  test("an aside name for a long inbox name fits in a file name and keeps the extension", () => {
    const name = `${"a".repeat(240)}.stl`;
    const aside = asideName(name);
    expect(aside.startsWith(HOLD_ASIDE_PREFIX)).toBe(true);
    expect(Buffer.byteLength(aside)).toBeLessThanOrEqual(255);
    expect(aside.endsWith(".stl")).toBe(true);
    // A short name is kept whole.
    expect(asideName("part.stl").endsWith("-part.stl")).toBe(true);
  });

  test("a set-aside file with a long inbox name moves to failed with its extension", async () => {
    const fake = fakeIngest();
    const holding = join(inbox, `${HOLD_PREFIX}0190a6f0-0000-7000-8000-000000000000`);
    await mkdir(holding);
    await writeFile(join(holding, asideName(`${"b".repeat(240)}.3mf`)), THIRD);
    const w = watcher(fake);
    const pass = await w.pollOnce();

    expect(pass.failed).toHaveLength(1);
    const shown = pass.failed[0]?.name ?? "";
    expect(shown.endsWith(".3mf")).toBe(true);
    expect(shown.startsWith("b")).toBe(true);
    const failed = join(inbox, FAILED_DIR);
    const files = (await readdir(failed)).filter((f) => !f.endsWith(REASON_SUFFIX));
    expect(files).toHaveLength(1);
    expect(files[0]?.endsWith(".3mf")).toBe(true);
    expect(await readFile(join(failed, files[0] ?? ""), "utf8")).toBe(THIRD);
    expect(fake.calls).toEqual([]);
  });
});

describe("a file put under a failing file's name before it is moved to failed", () => {
  // A file is moved to failed by its name. What holds the name then must be
  // the file that failed: a corrected copy dropped in under the same name, or
  // a symlink, is never moved to failed under the old file's reason.
  const BAD = "solid bad\nendsolid bad\n";
  const FIXED = "solid fixed, a corrected copy\nendsolid fixed\n";

  test.each([
    ["a corrected copy", "copy"],
    ["a symlink", "link"],
  ])(
    "%s put under the name of a file on its last strike, later in the pass, is not moved to failed",
    async (_l, what) => {
      const boom = new TypeError("boom in the parser");
      const outside = join(root, "outside.stl");
      await writeFile(outside, BAD);
      let replaced = false;
      const fake = fakeIngest((input) => {
        if (input.originalName === "a.stl" && !replaced) throw boom;
        if (input.originalName === "b.stl" && !replaced) {
          // b.stl is tried after a.stl's last strike and before the pass ends.
          replaced = true;
          if (what === "copy") renameOverSync("a.stl", FIXED);
          else {
            symlinkSync(outside, join(inbox, "a.link.part"));
            renameSync(join(inbox, "a.link.part"), join(inbox, "a.stl"));
          }
        }
      });
      const w = watcher(fake);
      await writeFile(join(inbox, "a.stl"), BAD);
      await w.pollOnce();
      await tick(w, 15_000);
      // b.stl is first seen here, so it settles in time for a.stl's third try.
      await writeFile(join(inbox, "b.stl"), "solid b\nendsolid b\n");
      await tick(w, 1);
      const third = await tick(w, 15_000);

      expect(fake.calls).toEqual(["a.stl", "a.stl", "a.stl", "b.stl"]);
      expect(third.failed).toEqual([]);
      expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
      expect(
        lines.some((l) => l.includes("a.stl") && l.includes(`not moved to ${FAILED_DIR}`)),
      ).toBe(true);
      if (what === "link") {
        expect((await lstat(join(inbox, "a.stl"))).isSymbolicLink()).toBe(true);
        expect(await readFile(outside, "utf8")).toBe(BAD);
        return;
      }
      // The corrected copy is a new file: it settles and is imported.
      expect(await readFile(join(inbox, "a.stl"), "utf8")).toBe(FIXED);
      await tick(w, 5_000);
      const later = await tick(w, 15_000);
      expect(later.imported.map((i) => i.name)).toEqual(["a.stl"]);
      const fileId = later.imported[0]?.fileId ?? "";
      expect(fake.stored.get(fileId)?.sha256).toEqual(sha256(Buffer.from(FIXED)));
    },
  );

  test("a corrected copy put under the name while ingest refuses the old file is not moved to failed, and is imported", async () => {
    let refused = false;
    const fake = fakeIngest(() => {
      if (refused) return;
      refused = true;
      renameOverSync("a.stl", FIXED);
      throw new IngestError("unsupported_type", "Refused");
    });
    const w = watcher(fake);
    await writeFile(join(inbox, "a.stl"), BAD);
    await w.pollOnce();
    const pass = await tick(w, 15_000);

    expect(pass.failed).toEqual([]);
    expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
    expect(await readFile(join(inbox, "a.stl"), "utf8")).toBe(FIXED);
    expect(lines.some((l) => l.includes("a.stl") && l.includes("looked at again"))).toBe(true);

    await tick(w, 5_000);
    const later = await tick(w, 15_000);
    expect(later.imported.map((i) => i.name)).toEqual(["a.stl"]);
    const fileId = later.imported[0]?.fileId ?? "";
    expect(fake.stored.get(fileId)?.sha256).toEqual(sha256(Buffer.from(FIXED)));
  });
});

describe("a file that changes after it settles", () => {
  // The settle window and the fstat after the open say the file is done. A
  // writer can still append or truncate after that check (a stalled copy that
  // resumes, a writer that keeps appending). What is imported must be the
  // file that settled, never more or less of it.

  test("a file appended after it settles is not imported on that pass, and is imported whole once it settles again", async () => {
    const fake = fakeIngest();
    const w = watcher(fake);
    const path = join(inbox, "grow.stl");
    await writeFile(path, "solid a\n");
    changeAfterCheck(path, () => appendFile(path, "endsolid a\n"));
    // Every byte written to a copy in the temp folder, to see that the copy
    // holds no more than the size that settled.
    let copied = 0;
    const atCheck = fsHooks.wrap;
    fsHooks.wrap = (opened, handle) => {
      if (!opened.startsWith(join(root, "tmp", "inbox-copies"))) {
        return atCheck?.(opened, handle) ?? handle;
      }
      return patched(handle, {
        write: async (...args: unknown[]) => {
          const done = (await Reflect.apply(handle.write, handle, args)) as {
            bytesWritten: number;
          };
          copied += done.bytesWritten;
          return done;
        },
      });
    };
    await w.pollOnce();
    const pass = await tick(w, 15_000);

    expect(copied).toBe("solid a\n".length);
    expect(fake.calls).toEqual([]);
    expect(pass.imported).toEqual([]);
    expect(pass.failed).toEqual([]);
    expect(await readFile(path, "utf8")).toBe("solid a\nendsolid a\n");
    expect(lines.some((l) => l.includes("counts against the file"))).toBe(false);

    // Its settle window starts again at the next poll.
    await tick(w, 5_000);
    await tick(w, 14_999);
    expect(fake.calls).toEqual([]);
    const again = await tick(w, 1);
    expect(fake.calls).toEqual(["grow.stl"]);
    expect(again.imported).toHaveLength(1);
    const fileId = again.imported[0]?.fileId ?? "";
    expect(fake.stored.get(fileId)?.sha256).toEqual(sha256(Buffer.from("solid a\nendsolid a\n")));
    expect(await exists(path)).toBe(false);
  });

  test("a file truncated after it settles is not imported on that pass, and is imported as it is once it settles again", async () => {
    const fake = fakeIngest();
    const w = watcher(fake);
    const path = join(inbox, "shrink.stl");
    await writeFile(path, "solid a\nendsolid a\n");
    changeAfterCheck(path, async () => {
      const handle = await open(path, "r+");
      try {
        await handle.truncate(8);
      } finally {
        await handle.close();
      }
    });
    await w.pollOnce();
    const pass = await tick(w, 15_000);

    expect(fake.calls).toEqual([]);
    expect(pass.imported).toEqual([]);
    expect(pass.failed).toEqual([]);

    await tick(w, 5_000);
    const again = await tick(w, 15_000);
    expect(fake.calls).toEqual(["shrink.stl"]);
    const fileId = again.imported[0]?.fileId ?? "";
    expect(fake.stored.get(fileId)?.sha256).toEqual(sha256(Buffer.from("solid a\n")));
  });

  test("a copy that comes up short of the settled size is never imported, even when fstat still matches", async () => {
    // A read that ends early while the file's size and mtime still say it
    // is whole (a network filesystem, say): only the copy's own size shows it.
    const path = join(inbox, "short.stl");
    let short = true;
    fsHooks.wrap = (opened, handle) =>
      opened !== path
        ? handle
        : patched(handle, {
            read: async (...args: unknown[]) => {
              if (short) {
                short = false;
                return { bytesRead: 0, buffer: args[0] };
              }
              return Reflect.apply(handle.read, handle, args);
            },
          });
    const fake = fakeIngest();
    const w = watcher(fake);
    await writeFile(path, "solid a\nendsolid a\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(fake.calls).toEqual([]);
    expect(pass.failed).toEqual([]);
    expect(lines.some((l) => l.includes("counts against the file"))).toBe(false);

    await tick(w, 5_000);
    const again = await tick(w, 15_000);
    expect(fake.calls).toEqual(["short.stl"]);
    const fileId = again.imported[0]?.fileId ?? "";
    expect(fake.stored.get(fileId)?.sha256).toEqual(sha256(Buffer.from("solid a\nendsolid a\n")));
  });

  test("a file that grows past the size limit after it settles is never imported as an oversized model", async () => {
    // What each ingest call was handed, by size; nothing is read.
    const sizes: number[] = [];
    const w = watcher(fakeIngest(), {
      ingest: {
        async ingestFile(input: IngestInput) {
          sizes.push((await lstat(input.tmpPath)).size);
          return { modelId: "model-x", fileId: "file-x" };
        },
      },
      storedFile: async () => undefined,
    });
    const path = join(inbox, "swelling.3mf");
    await writeFile(path, "small at first\n");
    changeAfterCheck(path, async () => {
      // Sparse, so no disk space is used.
      const handle = await open(path, "r+");
      try {
        await handle.truncate(MAX_INBOX_BYTES + 1);
      } finally {
        await handle.close();
      }
    });
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(sizes).toEqual([]);
    expect(pass.imported).toEqual([]);
    expect(pass.failed).toEqual([]);

    // Once it settles at its new size, the size limit refuses it.
    await tick(w, 5_000);
    const later = await tick(w, 15_000);
    expect(later.failed).toEqual([{ name: "swelling.3mf", reason: TOO_LARGE_REASON }]);
    expect(sizes).toEqual([]);
  });
});

describe("failures", () => {
  test("a refused file moves to failed with the refusal as its reason", async () => {
    const fake = fakeIngest(() => {
      throw new IngestError(
        "unsupported_type",
        "This file is not a supported .3mf, .stl, .step, .stp or .scad file; nothing was saved",
      );
    });
    const w = watcher(fake);
    await writeFile(join(inbox, "notes.txt"), "not a model\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    const reason =
      "This file is not a supported .3mf, .stl, .step, .stp or .scad file; nothing was saved.";
    expect(pass.failed).toEqual([{ name: "notes.txt", reason }]);
    expect(await readFile(join(inbox, FAILED_DIR, "notes.txt"), "utf8")).toBe("not a model\n");
    expect(await readFile(join(inbox, FAILED_DIR, `notes.txt${REASON_SUFFIX}`), "utf8")).toBe(
      reasonFileText(reason),
    );
  });

  test("a duplicate moves to failed with a reason naming the model that holds it, at once", async () => {
    const holder = {
      modelId: "0198f0c4-0000-7000-8000-00000000000a",
      modelName: "Benchy",
      fileId: "0198f0c4-0000-7000-8000-0000000000fa",
      fileName: "Benchy.3mf",
    };
    const policies: Array<string | undefined> = [];
    const fake = fakeIngest((input) => {
      policies.push(input.duplicates);
      throw new DuplicateFile([holder]);
    });
    const { probes, at } = checks(() => false);
    const w = watcher(fake, { probes });
    await writeFile(join(inbox, "Benchy (2).stl"), "solid copy\nendsolid copy\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    // The inbox always asks ingest to skip a duplicate.
    expect(policies).toEqual(["skip"]);
    const reason = `${duplicateMessage([holder])}.`;
    expect(reason).toContain('"Benchy"');
    expect(reason).toContain(holder.modelId);
    expect(pass.imported).toEqual([]);
    expect(pass.failed).toEqual([{ name: "Benchy (2).stl", reason }]);
    expect(await readFile(join(inbox, FAILED_DIR, "Benchy (2).stl"), "utf8")).toBe(
      "solid copy\nendsolid copy\n",
    );
    expect(await readFile(join(inbox, FAILED_DIR, `Benchy (2).stl${REASON_SUFFIX}`), "utf8")).toBe(
      reasonFileText(reason, "duplicate"),
    );
    expect(await exists(join(inbox, "Benchy (2).stl"))).toBe(false);
    // A duplicate is the file's own fault: no environment check, no strikes.
    expect(at).toEqual([]);
    expect(fake.calls).toEqual(["Benchy (2).stl"]);
  });

  test("a duplicate is moved only while its name still holds the file ingest read", async () => {
    const holder = {
      modelId: "0198f0c4-0000-7000-8000-00000000000a",
      modelName: "Benchy",
      fileId: "0198f0c4-0000-7000-8000-0000000000fa",
      fileName: "Benchy.3mf",
    };
    const path = join(inbox, "copy.stl");
    const fake = fakeIngest(async () => {
      // A new copy is put under the name while ingest runs.
      await writeFile(path, "solid newer\nendsolid newer\n");
      throw new DuplicateFile([holder]);
    });
    const w = watcher(fake);
    await writeFile(path, "solid copy\nendsolid copy\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(pass.failed).toEqual([]);
    expect(await readFile(path, "utf8")).toBe("solid newer\nendsolid newer\n");
    expect(await exists(join(inbox, FAILED_DIR, "copy.stl"))).toBe(false);
  });

  test("a refused file goes to failed at once, without checking the environment", async () => {
    const fake = fakeIngest(() => {
      throw new IngestError("unsupported_type", "Refused");
    });
    const { probes, at } = checks(() => false);
    const w = watcher(fake, { probes });
    await writeFile(join(inbox, "notes.txt"), "not a model\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(pass.failed).toEqual([{ name: "notes.txt", reason: "Refused." }]);
    expect(at).toEqual([]);
  });

  test("names in failed never collide: (2), (3) and so on, reason files beside each", async () => {
    let attempt = 0;
    const fake = fakeIngest(() => {
      attempt += 1;
      throw new IngestError("unsupported_type", `Refused ${attempt}`);
    });
    const w = watcher(fake);
    for (let i = 1; i <= 3; i += 1) {
      await writeFile(join(inbox, "bad.3mf"), `copy ${i}\n`);
      await tick(w, 1);
      await tick(w, 15_000);
    }
    const failed = join(inbox, FAILED_DIR);
    expect((await readdir(failed)).sort()).toEqual(
      [
        "bad (2).3mf",
        `bad (2).3mf${REASON_SUFFIX}`,
        "bad (3).3mf",
        `bad (3).3mf${REASON_SUFFIX}`,
        "bad.3mf",
        `bad.3mf${REASON_SUFFIX}`,
      ].sort(),
    );
    expect(await readFile(join(failed, "bad (3).3mf"), "utf8")).toBe("copy 3\n");
    expect(await readFile(join(failed, `bad (3).3mf${REASON_SUFFIX}`), "utf8")).toBe(
      "unsupported_type: Refused 3.\n",
    );
  });

  test("a long name still fits in failed with its reason file", async () => {
    const fake = fakeIngest(() => {
      throw new IngestError("unsupported_type", "Refused");
    });
    const w = watcher(fake);
    // 246 bytes of name: a reason file beside it would be 257 bytes, over the
    // 255-byte limit of ext4 and APFS.
    // e-acute, two bytes in UTF-8, written by code point to keep this file ASCII.
    const name = `${String.fromCharCode(0xe9).repeat(120)}ab.3mf`;
    expect(Buffer.byteLength(name)).toBe(246);
    await writeFile(join(inbox, name), "x\n");
    await w.pollOnce();
    await tick(w, 15_000);
    const failed = await readdir(join(inbox, FAILED_DIR));
    expect(failed).toHaveLength(2);
    for (const entry of failed) expect(Buffer.byteLength(entry)).toBeLessThanOrEqual(255);
    const moved = failed.find((f) => !f.endsWith(REASON_SUFFIX)) ?? "";
    expect(moved.endsWith(".3mf")).toBe(true);
    expect(failed).toContain(`${moved}${REASON_SUFFIX}`);
    expect(await readFile(join(inbox, FAILED_DIR, moved), "utf8")).toBe("x\n");
  });

  test("a failed folder that is a symlink is not used: nothing moves through it, and it is logged", async () => {
    const fake = fakeIngest(() => {
      throw new IngestError("unsupported_type", "Refused");
    });
    const w = watcher(fake);
    const elsewhere = join(root, "elsewhere");
    await mkdir(elsewhere);
    await symlink(elsewhere, join(inbox, FAILED_DIR));
    const path = join(inbox, "notes.txt");
    await writeFile(path, "not a model\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);

    expect(pass.failed).toEqual([]);
    expect(await readdir(elsewhere)).toEqual([]);
    expect(await readFile(path, "utf8")).toBe("not a model\n");
    expect(
      lines.some(
        (l) =>
          l.includes("notes.txt") && l.includes("could not move") && l.includes("not a folder"),
      ),
    ).toBe(true);
  });

  test("a file that cannot be moved to failed stays put, is logged, and is not retried until it changes", async () => {
    const fake = fakeIngest(() => {
      throw new IngestError("unsupported_type", "Refused");
    });
    const w = watcher(fake);
    // A plain file where the failed folder should be: nothing can move into it.
    await writeFile(join(inbox, FAILED_DIR), "in the way\n");
    const path = join(inbox, "bad.stl");
    await writeFile(path, "one\n");
    await w.pollOnce();
    await tick(w, 15_000);
    expect(await exists(path)).toBe(true);
    expect(lines.some((l) => l.includes("bad.stl") && l.includes("could not move"))).toBe(true);
    await tick(w, 15_000);
    await tick(w, 15_000);
    expect(fake.calls).toEqual(["bad.stl"]);

    // A new copy under the same name is a new file and gets its own try.
    await writeFile(path, "two, longer\n");
    await tick(w, 5_000);
    await tick(w, 15_000);
    expect(fake.calls).toEqual(["bad.stl", "bad.stl"]);
  });
});

describe("outages", () => {
  test("storage unavailable leaves the file in place, stops the pass, and logs once until it recovers", async () => {
    let down = true;
    const fake = fakeIngest(() => {
      if (down) {
        throw new IngestError(
          "storage_unavailable",
          "Storage is unavailable right now; nothing was saved",
        );
      }
    });
    const { probes } = checks(() => down);
    const w = watcher(fake, { probes });
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await writeFile(join(inbox, "b.stl"), "solid b\nendsolid b\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);

    expect(pass.waiting).toBe(true);
    expect(pass.failed).toEqual([]);
    // The pass stopped at the first file: the outage is not per file.
    expect(fake.calls).toHaveLength(1);
    expect(await exists(join(inbox, "a.stl"))).toBe(true);
    expect(await exists(join(inbox, "b.stl"))).toBe(true);
    expect(await exists(join(inbox, FAILED_DIR))).toBe(false);

    await tick(w, 5_000);
    await tick(w, 5_000);
    const outageLines = lines.filter((l) => l.includes("Storage is unavailable"));
    expect(outageLines).toHaveLength(1);

    // The check at +5 s failed, so the next waits 10 s, until +15 s.
    down = false;
    const back = await tick(w, 5_000);
    expect(back.waiting).toBe(false);
    expect(back.imported.map((i) => i.name).sort()).toEqual(["a.stl", "b.stl"]);
    expect(lines.some((l) => l.includes("importing again"))).toBe(true);
    expect(await readdir(inbox)).toEqual([]);
  });

  test.each([
    [
      "a refused connection",
      Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
    ],
    [
      "a connection exception (SQLSTATE 08006)",
      Object.assign(new Error("lost"), { code: "08006" }),
    ],
    [
      "a database shutting down (57P01)",
      Object.assign(new Error("terminating"), { code: "57P01" }),
    ],
    ["a database starting up (57P03)", Object.assign(new Error("starting up"), { code: "57P03" })],
    ["too many connections (53300)", Object.assign(new Error("too many"), { code: "53300" })],
    ["a pool timeout", new Error("timeout exceeded when trying to connect")],
    ["a closed connection", new Error("Connection terminated unexpectedly")],
  ])("a database outage (%s) leaves the file in place", async (_label, error) => {
    let down = true;
    const fake = fakeIngest(() => {
      if (down) throw error;
    });
    const { probes } = checks(() => down);
    const w = watcher(fake, { probes });
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(pass.waiting).toBe(true);
    expect(pass.failed).toEqual([]);
    expect(await exists(join(inbox, "a.stl"))).toBe(true);
    expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
    down = false;
    await tick(w, 5_000);
    expect(await exists(join(inbox, "a.stl"))).toBe(false);
  });

  test("while the database is down, a file is not uploaded again on every poll", async () => {
    const refused = () => coded("connect ECONNREFUSED", "ECONNREFUSED");
    let down = true;
    const fake = fakeIngest(() => {
      if (down) throw refused();
    });
    const lookups: string[] = [];
    const { probes } = checks(() => down);
    const w = watcher(fake, {
      probes,
      findImported: async (file) => {
        lookups.push(copyAsked(file));
        if (down) throw refused();
        return [];
      },
    });
    await writeFile(join(inbox, "b.stl"), "solid b\nendsolid b\n");
    const b = await inboxIdOf("b.stl");
    await w.pollOnce();
    const first = await tick(w, 15_000);
    expect(first.waiting).toBe(true);
    // The database was asked first and did not answer: nothing was uploaded.
    expect(lookups).toEqual([b]);
    expect(fake.calls).toEqual([]);

    // a.stl settles during the outage; it sorts first, so it is tried first.
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    for (let i = 0; i < 5; i += 1) {
      const pass = await tick(w, 5_000);
      expect(pass.waiting).toBe(true);
    }
    // No file is tried until a check passes: no question, no upload.
    expect(fake.calls).toEqual([]);
    expect(lookups).toEqual([b]);
    expect(lines.filter((l) => l.includes("not answering"))).toHaveLength(1);

    // Checks failed at +5 s and +15 s; the next is due at +35 s.
    down = false;
    const back = await tick(w, 10_000);
    expect(back.imported.map((i) => i.name)).toEqual(["a.stl", "b.stl"]);
    expect(fake.calls).toEqual(["a.stl", "b.stl"]);
    expect(await readdir(inbox)).toEqual([]);
  });

  test("a commit that landed while its answer was lost is found on the retry, not imported twice", async () => {
    const fake = fakeIngest();
    let lost = true;
    const ingest = {
      async ingestFile(input: IngestInput) {
        // The rows commit, then the connection drops before the answer comes.
        await fake.ingest.ingestFile(input);
        if (lost) {
          lost = false;
          throw new Error("Connection terminated unexpectedly");
        }
        throw new Error("a retry must not reach ingest");
      },
    };
    const asked: ImportedQuery[] = [];
    const w = watcher(fake, {
      ingest,
      findImported: async (file) => {
        asked.push(file);
        return storedRow(fake, file);
      },
    });
    const bytes = Buffer.from("solid lost\nendsolid lost\n");
    const path = join(inbox, "lost.stl");
    await writeFile(path, bytes);
    // Read as the watcher reads it. A plain lstat rounds ctime to the
    // millisecond, a bigint one truncates, so the two differ by 1 ms whenever
    // the sub-millisecond part is 0.5 ms or more.
    const arrived = (await lstat(path, { bigint: true })).ctime;
    const id = inboxFileId({
      name: "lost.stl",
      size: bytes.length,
      sha256: sha256(bytes),
      arrived,
      attempt: 0,
    });
    await w.pollOnce();
    const first = await tick(w, 15_000);
    // The database answers the check, so this is one failed try for the file.
    expect(first.failed).toEqual([]);
    expect(await exists(path)).toBe(true);
    // Ingest was asked to write its row under the id the watcher chose.
    expect(fake.ids).toEqual([id]);

    const retry = await tick(w, 5_000);
    expect(fake.calls).toEqual(["lost.stl"]);
    expect(retry.imported).toEqual([{ name: "lost.stl", modelId: "model-1", fileId: id }]);
    expect(retry.failed).toEqual([]);
    expect(await exists(path)).toBe(false);
    // Asked before the first attempt (nothing yet) and again before the
    // retry, both times for this copy's ids, attempt 0's first.
    expect(asked.map(copyAsked)).toEqual([id, id]);
  });

  test("the file id is the same for the same copy and differs for any change to it", () => {
    const base = {
      name: "part.3mf",
      size: 10,
      sha256: sha256(Buffer.from("ten bytes!")),
      arrived: new Date(1_767_225_600_123),
      attempt: 0,
    };
    const id = inboxFileId(base);
    expect(inboxFileId({ ...base })).toBe(id);
    // UUIDv7-shaped, lowercase, its time field the arrival.
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(Number.parseInt(id.replaceAll("-", "").slice(0, 12), 16)).toBe(1_767_225_600_123);
    const others = [
      inboxFileId({ ...base, name: "Part.3mf" }),
      inboxFileId({ ...base, size: 11 }),
      inboxFileId({ ...base, sha256: sha256(Buffer.from("other one!")) }),
      inboxFileId({ ...base, arrived: new Date(1_767_225_600_124) }),
      inboxFileId({ ...base, attempt: 1 }),
    ];
    expect(new Set([id, ...others]).size).toBe(6);
  });

  test("an upload of the same name and bytes while the inbox copy waits is not taken for its import", async () => {
    // The web UI or the API (tus) stores the same file, under an id of its
    // own, after the inbox copy arrived and before the watcher tries it.
    const fake = fakeIngest();
    const bytes = Buffer.from("solid twin\nendsolid twin\n");
    const w = watcher(fake, { findImported: async (file) => storedRow(fake, file) });
    await writeFile(join(inbox, "twin.stl"), bytes);
    await w.pollOnce();
    await fake.ingest.ingestFile({
      tmpPath: join(inbox, "twin.stl"),
      originalName: "twin.stl",
      target: "new",
    });
    expect([...fake.stored.keys()]).toEqual(["file-1"]);

    const pass = await tick(w, 15_000);
    // The inbox copy made a model of its own, and no line claims otherwise.
    expect(fake.calls).toEqual(["twin.stl", "twin.stl"]);
    expect(pass.imported).toEqual([
      { name: "twin.stl", modelId: "model-2", fileId: expect.not.stringMatching(/^file-1$/) },
    ]);
    expect(lines.filter((l) => l.includes("already imported"))).toEqual([]);
  });

  test("a metadata change between a lost answer and the retry does not make a second model", async () => {
    // chmod, chown or an xattr write (Samba storing a Finder xattr when the
    // share is opened) moves the file's ctime; the retry must still ask for
    // the id the first attempt used.
    const fake = fakeIngest();
    let lost = true;
    const ingest = {
      async ingestFile(input: IngestInput) {
        const result = await fake.ingest.ingestFile(input);
        if (lost) {
          lost = false;
          throw new Error("Connection terminated unexpectedly");
        }
        return result;
      },
    };
    const w = watcher(fake, { ingest, findImported: async (file) => storedRow(fake, file) });
    const path = join(inbox, "touched.stl");
    await writeFile(path, "solid touched\nendsolid touched\n");
    const id = await inboxIdOf("touched.stl");
    await w.pollOnce();
    const first = await tick(w, 15_000);
    expect(first.failed).toEqual([]);
    expect(fake.ids).toEqual([id]);

    await new Promise((resolve) => setTimeout(resolve, 20));
    await chmod(path, 0o600);
    // Read afresh, the ctime would now give another id.
    expect(await inboxIdOf("touched.stl")).not.toBe(id);

    const retry = await tick(w, 5_000);
    expect(fake.calls).toEqual(["touched.stl"]);
    expect(retry.imported).toEqual([{ name: "touched.stl", modelId: "model-1", fileId: id }]);
    expect(await exists(path)).toBe(false);
  });

  test("a commit whose answer was lost before a restart is found by the next process, not imported twice", async () => {
    // Everything the watcher keeps in memory goes with the process; what the
    // lost commit wrote stays in the database, as the fake's rows do.
    const fake = fakeIngest();
    const lostAnswer = {
      async ingestFile(input: IngestInput) {
        await fake.ingest.ingestFile(input);
        throw new Error("Connection terminated unexpectedly");
      },
    };
    const findImported = async (file: ImportedQuery) => storedRow(fake, file);
    const bytes = Buffer.from("solid restart\nendsolid restart\n");
    const path = join(inbox, "restart.stl");
    await writeFile(path, bytes);
    const id = await inboxIdOf("restart.stl");

    const before = watcher(fake, { ingest: lostAnswer, findImported });
    await before.pollOnce();
    const first = await tick(before, 15_000);
    expect(first.failed).toEqual([]);
    expect(await exists(path)).toBe(true);
    await before.stop();

    // A new process: a new watcher sees the file for the first time.
    const after = watcher(fake, {
      ingest: {
        async ingestFile() {
          throw new Error("the file must not be imported a second time");
        },
      },
      findImported,
    });
    await after.pollOnce();
    const pass = await tick(after, 15_000);
    expect(pass.imported).toEqual([{ name: "restart.stl", modelId: "model-1", fileId: id }]);
    expect(pass.failed).toEqual([]);
    expect(fake.calls).toEqual(["restart.stl"]);
    expect(await exists(path)).toBe(false);
  });

  test("the same file imported before it reached the inbox is imported again", async () => {
    const fake = fakeIngest();
    const bytes = Buffer.from("solid again\nendsolid again\n");
    // A model made from the same name and bytes a minute before this copy,
    // under an id of its own.
    fake.stored.set("file-0", { size: bytes.length, sha256: sha256(bytes) });
    fake.models.set("file-0", "model-0");
    const w = watcher(fake, { findImported: async (file) => storedRow(fake, file) });
    await writeFile(join(inbox, "again.stl"), bytes);
    const id = await inboxIdOf("again.stl");
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(fake.calls).toEqual(["again.stl"]);
    expect(pass.imported).toEqual([{ name: "again.stl", modelId: "model-1", fileId: id }]);
  });

  test("a row under the copy's id whose model is in the trash is passed over for the next id", async () => {
    // The lost answer's model was trashed before the retry: a purge deletes
    // its bytes, so the copy gets a model of its own, under the next id.
    const fake = fakeIngest();
    const asked: ImportedQuery[] = [];
    await writeFile(join(inbox, "trashed.stl"), "solid trashed\nendsolid trashed\n");
    const first = await inboxIdOf("trashed.stl", 0);
    const second = await inboxIdOf("trashed.stl", 1);
    const w = watcher(fake, {
      findImported: async (file) => {
        asked.push(file);
        const trashed = file.fileIds.includes(first)
          ? [{ modelId: "model-trashed", fileId: first, live: false }]
          : [];
        return [...trashed, ...storedRow(fake, file)];
      },
    });
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(asked).toHaveLength(1);
    expect(asked[0]?.fileIds.slice(0, 2)).toEqual([first, second]);
    expect(fake.ids).toEqual([second]);
    expect(pass.imported).toEqual([{ name: "trashed.stl", modelId: "model-1", fileId: second }]);
    expect(lines.filter((l) => l.includes("already imported"))).toEqual([]);
  });

  test("a live row under a later id is found when an earlier id has no row, so the copy is not imported twice", async () => {
    // Attempt 0's model was in the trash, so the copy went to ingest under
    // attempt 1, whose commit landed with its answer lost. Before the retry,
    // Empty trash (or the purge) deleted attempt 0's model and so its file
    // row: no row under attempt 0, a live one under attempt 1.
    const fake = fakeIngest();
    const bytes = Buffer.from("solid gap\nendsolid gap\n");
    const path = join(inbox, "gap.stl");
    await writeFile(path, bytes);
    const second = await inboxIdOf("gap.stl", 1);
    fake.stored.set(second, { size: bytes.length, sha256: sha256(bytes) });
    const rows = new Map<string, ImportedFile>([
      [second, { modelId: "model-live", fileId: second, live: true }],
    ]);
    const w = watcher(fake, { findImported: rowsIn(rows) });
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(fake.calls).toEqual([]);
    expect(pass.imported).toEqual([{ name: "gap.stl", modelId: "model-live", fileId: second }]);
    expect(pass.failed).toEqual([]);
    expect(await exists(path)).toBe(false);
  });

  test("past a trashed id and a missing one, the copy takes the lowest id with no row", async () => {
    // Attempt 0 trashed, attempt 1 gone (its model purged), attempt 2
    // trashed: no live row, so the copy is imported under attempt 1.
    const fake = fakeIngest();
    await writeFile(join(inbox, "holes.stl"), "solid holes\nendsolid holes\n");
    const ids = await Promise.all([0, 1, 2].map((attempt) => inboxIdOf("holes.stl", attempt)));
    const trashed = (fileId: string): ImportedFile => ({ modelId: "model-t", fileId, live: false });
    const rows = new Map<string, ImportedFile>([
      [ids[0] as string, trashed(ids[0] as string)],
      [ids[2] as string, trashed(ids[2] as string)],
    ]);
    const w = watcher(fake, { findImported: rowsIn(rows) });
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(fake.ids).toEqual([ids[1]]);
    expect(pass.imported).toEqual([{ name: "holes.stl", modelId: "model-1", fileId: ids[1] }]);
  });

  test("the database is asked about every id of the copy in one query per try", async () => {
    const fake = fakeIngest();
    await writeFile(join(inbox, "once.stl"), "solid once\nendsolid once\n");
    const all = await Promise.all(
      Array.from({ length: MAX_INBOX_IDS }, (_, attempt) => inboxIdOf("once.stl", attempt)),
    );
    const first = all[0] as string;
    const queries: ImportedQuery[] = [];
    const rows = new Map<string, ImportedFile>([
      [first, { modelId: "model-trashed", fileId: first, live: false }],
    ]);
    const w = watcher(fake, { findImported: rowsIn(rows, queries) });
    await w.pollOnce();
    await tick(w, 15_000);
    expect(fake.calls).toEqual(["once.stl"]);
    expect(queries).toHaveLength(1);
    // Every id this copy can have, attempt 0 first.
    expect(queries[0]?.fileIds).toEqual(all);
  });

  test(`after ${MAX_INBOX_IDS} ids all taken by trashed models, nothing is uploaded and the try counts against the file`, async () => {
    const fake = fakeIngest();
    const asked: ImportedQuery[] = [];
    const w = watcher(fake, {
      findImported: async (file) => {
        asked.push(file);
        return file.fileIds.map((fileId) => ({ modelId: "model-trashed", fileId, live: false }));
      },
    });
    await writeFile(join(inbox, "full.stl"), "solid full\nendsolid full\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(asked).toHaveLength(1);
    expect(new Set(asked[0]?.fileIds).size).toBe(MAX_INBOX_IDS);
    expect(fake.calls).toEqual([]);
    expect(pass.failed).toEqual([]);
    expect(lines.some((l) => l.includes(`try 1 of ${STRIKES}`))).toBe(true);
  });

  test("after a storage outage the retry asks the database again before uploading", async () => {
    let down = true;
    const fake = fakeIngest(() => {
      if (down) throw new IngestError("storage_unavailable", "Storage is unavailable right now");
    });
    const lookups: string[] = [];
    const { probes } = checks(() => down);
    const w = watcher(fake, {
      probes,
      findImported: async (file) => {
        lookups.push(copyAsked(file));
        return [];
      },
    });
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    const a = await inboxIdOf("a.stl");
    await w.pollOnce();
    await tick(w, 15_000);
    down = false;
    await tick(w, 5_000);
    expect(fake.calls).toEqual(["a.stl", "a.stl"]);
    expect(lookups).toEqual([a, a]);
    expect(await readdir(inbox)).toEqual([]);
  });
});

describe("telling a bad file from an outage", () => {
  // Errors from every source, none of them on any list: with the checks
  // failing, none may send a file to failed, or a broken store or database
  // would empty the inbox one file at a time.
  const errors: Array<[string, unknown]> = [
    [
      "IngestError storage_unavailable",
      new IngestError("storage_unavailable", "Storage is unavailable right now"),
    ],
    ["StoreUnavailable", new StoreUnavailable("PutObject", "ECONNREFUSED")],
    [
      "StoreError AccessDenied 403 on HeadObject",
      new StoreError("HeadObject", "AccessDenied", 403),
    ],
    [
      "StoreError from the upload library, no status",
      new StoreError("CompleteMultipartUpload", "Error"),
    ],
    ["Postgres disk I/O error 58030", coded("could not write to file", "58030")],
    [
      "Postgres read-only 25006",
      coded("cannot execute INSERT in a read-only transaction", "25006"),
    ],
    ["Postgres permission denied 42501", coded("permission denied for table files", "42501")],
    [
      "Postgres statement timeout 57014",
      coded("canceling statement due to statement timeout", "57014"),
    ],
    ["an error nobody has listed", new Error("something new went wrong")],
    ["a TypeError", new TypeError("Cannot read properties of undefined")],
    ["a thrown string", "not even an Error"],
  ];

  test.each(errors)(
    "with the checks failing, an ingest error (%s) leaves every file in place and stops the pass",
    async (_label, error) => {
      let down = true;
      const fake = fakeIngest(() => {
        if (down) throw error;
      });
      const { probes } = checks(() => down);
      const w = watcher(fake, { probes });
      await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
      await writeFile(join(inbox, "b.stl"), "solid b\nendsolid b\n");
      await w.pollOnce();
      const pass = await tick(w, 15_000);
      expect(pass.waiting).toBe(true);
      expect(pass.failed).toEqual([]);
      expect(fake.calls).toEqual(["a.stl"]);
      for (let i = 0; i < 60; i += 1) {
        const later = await tick(w, 5_000);
        expect(later.failed).toEqual([]);
      }
      expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
      expect(lines.filter((l) => l.includes("not answering"))).toHaveLength(1);

      down = false;
      const back = await tick(w, BACKOFF_MAX_MS);
      expect(back.imported.map((i) => i.name)).toEqual(["a.stl", "b.stl"]);
      expect(await readdir(inbox)).toEqual([]);
      expect(lines.filter((l) => l.includes("importing again"))).toHaveLength(1);
    },
  );

  test.each(errors)(
    "with the checks failing, a findImported error (%s) leaves every file in place and uploads nothing",
    async (_label, error) => {
      const fake = fakeIngest();
      const { probes } = checks(() => true);
      const w = watcher(fake, {
        probes,
        findImported: async () => {
          throw error;
        },
      });
      await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
      await writeFile(join(inbox, "b.stl"), "solid b\nendsolid b\n");
      await w.pollOnce();
      const pass = await tick(w, 15_000);
      expect(pass.waiting).toBe(true);
      expect(pass.failed).toEqual([]);
      for (let i = 0; i < 60; i += 1) await tick(w, 5_000);
      expect(fake.calls).toEqual([]);
      expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
    },
  );

  test("during an outage the checks back off: 5 s, doubling each failed check, at most 5 minutes", async () => {
    const down = true;
    const fake = fakeIngest(() => {
      if (down) throw new Error("the import failed");
    });
    const { probes, at } = checks(() => down);
    const w = watcher(fake, { probes });
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await w.pollOnce();
    await tick(w, 15_000);
    const start = clock;
    // A poll every 5 s for half an hour.
    for (let i = 0; i < 360; i += 1) await tick(w, 5_000);
    const gaps = at.map((t, i) => (i === 0 ? t - start : t - (at[i - 1] ?? 0)));
    expect(BACKOFF_FIRST_MS).toBe(5_000);
    expect(BACKOFF_MAX_MS).toBe(300_000);
    expect(gaps.slice(0, 9)).toEqual([
      0, 5_000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000,
    ]);
    expect(gaps.every((g) => g <= BACKOFF_MAX_MS)).toBe(true);
    // The file was tried once, when the outage began, and never again.
    expect(fake.calls).toEqual(["a.stl"]);
    expect(lines.filter((l) => l.includes("not answering"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("importing again"))).toHaveLength(0);
  });

  test("the outage start is logged with the error, the end once, and the backoff resets after a good pass", async () => {
    let down = true;
    const fake = fakeIngest(() => {
      if (down) throw coded("could not write to file", "58030");
    });
    const { probes, at } = checks(() => down);
    const w = watcher(fake, { probes });
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await w.pollOnce();
    await tick(w, 15_000);
    for (let i = 0; i < 20; i += 1) await tick(w, 5_000);
    const started = lines.filter((l) => l.includes("not answering"));
    expect(started).toHaveLength(1);
    expect(started[0]).toContain("could not write to file");
    expect(started[0]).toContain("ECONNREFUSED");

    down = false;
    await tick(w, BACKOFF_MAX_MS);
    expect(await exists(join(inbox, "a.stl"))).toBe(false);
    expect(lines.filter((l) => l.includes("importing again"))).toHaveLength(1);

    // A second outage starts again at 5 s.
    down = true;
    await writeFile(join(inbox, "b.stl"), "solid b\nendsolid b\n");
    await tick(w, 5_000);
    await tick(w, 15_000);
    const second = clock;
    const before = at.length;
    await tick(w, 5_000);
    expect(at.length).toBe(before + 1);
    expect((at[at.length - 1] ?? 0) - second).toBe(5_000);
    expect(lines.filter((l) => l.includes("not answering"))).toHaveLength(2);
  });

  test("a store that refuses after the upload, with the store check refused too, gets the file uploaded once, not every 5 s", async () => {
    // A write-only bucket: the upload is stored, HeadObject is denied, and so
    // is the listing the store check makes.
    const fake = fakeIngest(() => {
      throw new StoreError("HeadObject", "AccessDenied", 403);
    });
    const probes: InboxProbes = {
      database: async () => undefined,
      store: async () => {
        throw new StoreError("ListObjectsV2", "AccessDenied", 403);
      },
      tmpDir: async () => undefined,
    };
    const w = watcher(fake, { probes });
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await w.pollOnce();
    await tick(w, 15_000);
    for (let i = 0; i < 120; i += 1) await tick(w, 5_000);
    expect(fake.calls).toEqual(["a.stl"]);
    expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
  });

  test("a check that does not answer in time counts as failed", async () => {
    const fake = fakeIngest(() => {
      throw new Error("the import failed");
    });
    const probes: InboxProbes = {
      database: () => new Promise(() => undefined),
      store: async () => undefined,
      tmpDir: async () => undefined,
    };
    const w = watcher(fake, { probes, probeTimeoutMs: 20 });
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(pass.waiting).toBe(true);
    expect(pass.failed).toEqual([]);
    expect(lines.filter((l) => l.includes("not answering"))).toHaveLength(1);
  });

  test(`with the checks passing, a file that fails ${STRIKES} times in a row moves to failed with the error, and other files import in between`, async () => {
    const boom = new TypeError("boom in the parser");
    const fake = fakeIngest((input) => {
      if (input.originalName === "a.stl") throw boom;
    });
    const w = watcher(fake);
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await writeFile(join(inbox, "b.stl"), "solid b\nendsolid b\n");
    await w.pollOnce();
    const first = await tick(w, 15_000);
    expect(first.waiting).toBe(false);
    expect(first.failed).toEqual([]);
    expect(first.imported.map((i) => i.name)).toEqual(["b.stl"]);
    expect(await exists(join(inbox, "a.stl"))).toBe(true);

    await writeFile(join(inbox, "c.stl"), "solid c\nendsolid c\n");
    const second = await tick(w, 5_000);
    expect(second.failed).toEqual([]);
    expect(await exists(join(inbox, "a.stl"))).toBe(true);

    const third = await tick(w, 5_000);
    const reason = repeatedErrorReason(boom);
    expect(third.failed).toEqual([{ name: "a.stl", reason }]);
    expect(reason).toContain("TypeError: boom in the parser");
    expect(reason.endsWith(".")).toBe(true);
    expect(await readFile(join(inbox, FAILED_DIR, `a.stl${REASON_SUFFIX}`), "utf8")).toBe(
      reasonFileText(reason),
    );
    expect(fake.calls.filter((n) => n === "a.stl")).toHaveLength(STRIKES);
    // c.stl settled and imported while a.stl was failing.
    await tick(w, 15_000);
    expect(fake.calls.filter((n) => n === "c.stl")).toHaveLength(1);
    expect((await readdir(inbox)).sort()).toEqual([FAILED_DIR]);
  });

  test("a change to the file resets its count", async () => {
    const fake = fakeIngest(() => {
      throw new Error("the import failed");
    });
    const w = watcher(fake);
    const path = join(inbox, "a.stl");
    await writeFile(path, "solid a\nendsolid a\n");
    await w.pollOnce();
    await tick(w, 15_000);
    await tick(w, 5_000);
    expect(fake.calls).toHaveLength(2);

    await appendFile(path, "more\n");
    await tick(w, 5_000);
    await tick(w, 15_000);
    await tick(w, 5_000);
    expect(fake.calls).toHaveLength(4);
    expect(await exists(path)).toBe(true);
    const pass = await tick(w, 5_000);
    expect(fake.calls).toHaveLength(5);
    expect(pass.failed.map((f) => f.name)).toEqual(["a.stl"]);
  });

  test("a file that fails once and then imports is not in failed", async () => {
    let fails = 1;
    const fake = fakeIngest(() => {
      if (fails > 0) {
        fails -= 1;
        throw new Error("a passing hiccup");
      }
    });
    const w = watcher(fake);
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await w.pollOnce();
    await tick(w, 15_000);
    const pass = await tick(w, 5_000);
    expect(pass.imported.map((i) => i.name)).toEqual(["a.stl"]);
    expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
  });
});

describe("ingest's error codes", () => {
  // Since resumable uploads were added, ingestFile wraps any failure that is not its own (the
  // database, the filesystem, the store refusing) in IngestError
  // ingest_failed, with the original error as its cause. That says nothing
  // about the file, so only unsupported_type and model_not_found send a file
  // to failed at once.
  const wrapped = (cause?: unknown) =>
    new IngestError(
      "ingest_failed",
      INGEST_FAILED_MESSAGE,
      cause === undefined ? undefined : { cause },
    );
  const diskFull = coded("could not extend file: No space left on device", "53100");

  test.each([
    ["unsupported_type", "This file is not a supported file; nothing was saved"],
    ["model_not_found", "That model does not exist or is in the trash; nothing was saved"],
  ] as const)(
    "IngestError %s moves the file to failed at once, without checking the environment",
    async (code, message) => {
      const fake = fakeIngest(() => {
        throw new IngestError(code, message);
      });
      const { probes, at } = checks(() => false);
      const w = watcher(fake, { probes });
      await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
      await w.pollOnce();
      const pass = await tick(w, 15_000);
      expect(pass.failed).toEqual([{ name: "a.stl", reason: `${message}.` }]);
      expect(at).toEqual([]);
    },
  );

  const notTheFiles: Array<[string, unknown]> = [
    ["ingest_failed from a full disk (53100)", wrapped(diskFull)],
    ["ingest_failed from a TypeError", wrapped(new TypeError("Cannot read properties"))],
    ["ingest_failed from a refused connection", wrapped(coded("connect", "ECONNREFUSED"))],
    ["ingest_failed with no cause", wrapped()],
    ["IngestOutcomeUnknown", new IngestOutcomeUnknown(coded("connection lost", "08006"))],
  ];

  test.each(notTheFiles)(
    "with the checks failing, %s leaves every file in place and stops the pass",
    async (_label, error) => {
      let down = true;
      const fake = fakeIngest(() => {
        if (down) throw error;
      });
      const { probes } = checks(() => down);
      const w = watcher(fake, { probes });
      await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
      await writeFile(join(inbox, "b.stl"), "solid b\nendsolid b\n");
      await w.pollOnce();
      const pass = await tick(w, 15_000);
      expect(pass.waiting).toBe(true);
      expect(pass.failed).toEqual([]);
      expect(fake.calls).toEqual(["a.stl"]);
      for (let i = 0; i < 60; i += 1) expect((await tick(w, 5_000)).failed).toEqual([]);
      expect(await exists(join(inbox, FAILED_DIR))).toBe(false);

      down = false;
      const back = await tick(w, BACKOFF_MAX_MS);
      expect(back.imported.map((i) => i.name)).toEqual(["a.stl", "b.stl"]);
    },
  );

  test(`with the checks passing, ingest_failed counts against the file: it moves to failed after ${STRIKES} tries, its cause in the reason`, async () => {
    const error = wrapped(new TypeError("boom in the parser"));
    const fake = fakeIngest((input) => {
      if (input.originalName === "a.stl") throw error;
    });
    const w = watcher(fake);
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await writeFile(join(inbox, "b.stl"), "solid b\nendsolid b\n");
    await w.pollOnce();
    const first = await tick(w, 15_000);
    expect(first.failed).toEqual([]);
    expect(first.imported.map((i) => i.name)).toEqual(["b.stl"]);
    expect((await tick(w, 5_000)).failed).toEqual([]);
    const third = await tick(w, 5_000);
    expect(third.failed).toEqual([{ name: "a.stl", reason: repeatedErrorReason(error) }]);
    // The reason names what went wrong, not only ingest's general message.
    expect(repeatedErrorReason(error)).toContain("TypeError: boom in the parser");
    expect(fake.calls.filter((n) => n === "a.stl")).toHaveLength(STRIKES);
  });

  test("two files whose ingest_failed errors have different causes each take their strikes; the inbox is not held", async () => {
    const boom = wrapped(new TypeError("boom in the parser"));
    const denied = wrapped(coded("EACCES: permission denied, open 'b.stl'", "EACCES"));
    const fake = fakeIngest((input) => {
      if (input.originalName === "a.stl") throw boom;
      if (input.originalName === "b.stl") throw denied;
    });
    const w = watcher(fake);
    for (const name of ["a.stl", "b.stl", "c.stl"]) {
      await writeFile(join(inbox, name), `solid ${name}\nendsolid ${name}\n`);
    }
    await w.pollOnce();
    const first = await tick(w, 15_000);
    expect(first.waiting).toBe(false);
    expect(first.imported.map((i) => i.name)).toEqual(["c.stl"]);
    await tick(w, 5_000);
    const last = await tick(w, 5_000);
    expect(last.failed.map((f) => f.name)).toEqual(["a.stl", "b.stl"]);
    expect(lines.filter((l) => l.includes("the checks cannot see"))).toEqual([]);
  });

  test("two files whose ingest_failed errors have the same cause hold the inbox", async () => {
    const fake = fakeIngest(() => {
      throw wrapped(coded("could not extend file: No space left on device", "53100"));
    });
    const w = watcher(fake);
    for (const name of ["a.stl", "b.stl", "c.stl"]) {
      await writeFile(join(inbox, name), `solid ${name}\nendsolid ${name}\n`);
    }
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(pass.waiting).toBe(true);
    expect(fake.calls).toEqual(["a.stl", "b.stl"]);
    const started = lines.filter((l) => l.includes("the checks cannot see"));
    expect(started).toHaveLength(1);
    expect(started[0]).toContain("No space left on device");
  });

  test("a file removed while ingest reads it (ENOENT inside ingest_failed) is forgotten, not counted or moved", async () => {
    const fake = fakeIngest(async (input) => {
      // Ingest reads the watcher's own copy, so the inbox copy is what goes.
      const path = join(inbox, input.originalName);
      await rm(path);
      throw wrapped(coded(`ENOENT: no such file or directory, open '${path}'`, "ENOENT"));
    });
    const { probes, at } = checks(() => false);
    const w = watcher(fake, { probes });
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(pass.failed).toEqual([]);
    expect(pass.waiting).toBe(false);
    expect(at).toEqual([]);
    expect(
      lines.some((l) => l.includes("was removed from the inbox while it was being imported")),
    ).toBe(true);
  });
});

describe("a temp folder that will not take the copy", () => {
  // Ingest reads a copy the watcher writes in TMP_DIR/inbox-copies. A copy
  // that cannot be written (TMP_DIR full, read-only, unwritable or gone) is
  // the environment's fault, never the file's: it is an outage, not a strike.
  const copies = () => join(root, "tmp", "inbox-copies");

  /** Each way of breaking the temp folder, with how to mend it; undefined when it cannot run here. */
  const breakers: Array<[string, () => Promise<(() => Promise<void>) | undefined>]> = [
    [
      "full part way through the copy (ENOSPC)",
      async () => {
        fsHooks.wrap = (path, handle) => {
          if (!path.startsWith(copies())) return handle;
          const full = async () => {
            throw coded("ENOSPC: no space left on device, write", "ENOSPC");
          };
          return patched(handle, { write: full, writeFile: full });
        };
        return async () => {
          fsHooks.wrap = undefined;
        };
      },
    ],
    [
      "unwritable (EACCES)",
      async () => {
        // Root ignores the folder's mode, so this case cannot run as root.
        if (process.getuid?.() === 0) return undefined;
        await mkdir(copies(), { recursive: true });
        await chmod(copies(), 0o500);
        return async () => {
          await chmod(copies(), 0o700);
        };
      },
    ],
  ];

  test.for(breakers)(
    "a temp folder %s leaves the file in place with no strike, backs off, and imports once it takes writes",
    async ([, breakIt], ctx) => {
      const fake = fakeIngest();
      const w = watcher(fake);
      const path = join(inbox, "a.stl");
      await writeFile(path, "solid a\nendsolid a\n");
      const mend = await breakIt();
      if (mend === undefined) {
        // Written reason for the skip: root ignores the folder's mode. Skipped,
        // not passed, so the report says this checked nothing.
        return ctx.skip();
      }
      await w.pollOnce();
      const first = await tick(w, 15_000);
      expect(first.waiting).toBe(true);
      expect(first.failed).toEqual([]);
      // The second try comes 5 s later, the third 10 s after that.
      expect((await tick(w, 5_000)).waiting).toBe(true);
      expect((await tick(w, 5_000)).waiting).toBe(true);
      expect((await tick(w, 5_000)).waiting).toBe(true);

      // Three failed copies: nothing counted against the file, nothing moved.
      expect(fake.calls).toEqual([]);
      expect(await readFile(path, "utf8")).toBe("solid a\nendsolid a\n");
      expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
      expect(lines.some((l) => l.includes("counts against the file"))).toBe(false);
      expect(lines.some((l) => l.includes("a.stl") && l.includes("temp folder"))).toBe(true);

      // Mended. The next try is due 20 s after the third, not at the next poll.
      await mend();
      const early = await tick(w, 15_000);
      expect(early.imported).toEqual([]);
      expect(early.waiting).toBe(true);
      const back = await tick(w, 5_000);
      expect(back.imported.map((i) => i.name)).toEqual(["a.stl"]);
      expect(await exists(path)).toBe(false);
      expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
    },
  );

  test("once the temp folder takes a copy again it says so once, and a later copy fault starts its wait again at BACKOFF_FIRST_MS", async () => {
    const [, breakEnospc] = breakers[0] ?? [];
    if (breakEnospc === undefined) throw new Error("the ENOSPC breaker is missing");
    const fake = fakeIngest();
    const w = watcher(fake);
    const first = join(inbox, "a.stl");
    await writeFile(first, "solid a\nendsolid a\n");
    const mend = await breakEnospc();
    if (mend === undefined) throw new Error("the ENOSPC breaker cannot run here");
    await w.pollOnce();
    await tick(w, 15_000);
    // The waits are 5, 10 and 20 s, so without the reset the next one would be 40 s.
    await tick(w, 5_000);
    await tick(w, 5_000);
    await tick(w, 5_000);
    await mend();
    const early = await tick(w, 15_000);
    expect(early.imported).toEqual([]);
    const back = await tick(w, 5_000);
    expect(back.imported.map((i) => i.name)).toEqual(["a.stl"]);
    expect(lines.filter((l) => l.includes("takes the copy again"))).toHaveLength(1);

    // A later fault is a new one: its first wait is BACKOFF_FIRST_MS, not 40 s.
    const second = join(inbox, "b.stl");
    await writeFile(second, "solid b\nendsolid b\n");
    await breakEnospc();
    lines.length = 0;
    await w.pollOnce();
    await tick(w, 15_000);
    const waits = lines.filter((l) => l.includes("The next try is in"));
    expect(waits).toHaveLength(1);
    expect(waits[0]).toContain("The next try is in 5 s");
    expect(waits[0]).not.toContain("40 s");
    expect(fake.calls).toEqual(["a.stl"]);
    expect(await exists(second)).toBe(true);
  });

  test("a TMP_DIR that is not a folder is an outage the temp folder check confirms, and the inbox imports once it is a folder", async () => {
    const tmp = join(root, "tmp");
    await writeFile(tmp, "a file where the temp folder should be\n");
    const real = inboxProbes({ db: {} as never, store: {} as never, tmpDir: tmp });
    const fake = fakeIngest();
    const w = watcher(fake, {
      probes: {
        database: async () => undefined,
        store: async () => undefined,
        tmpDir: () => real.tmpDir(),
      },
    });
    const path = join(inbox, "a.stl");
    await writeFile(path, "solid a\nendsolid a\n");
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(pass.waiting).toBe(true);
    expect(pass.failed).toEqual([]);
    for (let i = 0; i < 10; i += 1) expect((await tick(w, 5_000)).failed).toEqual([]);
    expect(fake.calls).toEqual([]);
    expect(await exists(path)).toBe(true);
    expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
    const outage = lines.filter((l) => l.includes("not answering"));
    expect(outage).toHaveLength(1);
    expect(outage[0]).toContain("temp folder");

    await rm(tmp);
    await mkdir(tmp);
    const back = await tick(w, BACKOFF_MAX_MS);
    expect(back.imported.map((i) => i.name)).toEqual(["a.stl"]);
    expect(lines.filter((l) => l.includes("importing again"))).toHaveLength(1);
  });

  test("a failure reading the inbox file itself still counts against the file", async () => {
    const path = join(inbox, "unreadable.stl");
    const eio = coded("EIO: i/o error, read", "EIO");
    fsHooks.wrap = (opened, handle) =>
      opened !== path
        ? handle
        : patched(handle, {
            read: async () => {
              throw eio;
            },
            createReadStream: () =>
              new Readable({
                read() {
                  this.destroy(eio);
                },
              }),
          });
    const fake = fakeIngest();
    const w = watcher(fake);
    await writeFile(path, "solid a\nendsolid a\n");
    await w.pollOnce();
    await tick(w, 15_000);
    await tick(w, 5_000);
    const third = await tick(w, 5_000);
    expect(third.failed).toEqual([{ name: "unreadable.stl", reason: repeatedErrorReason(eio) }]);
    expect(fake.calls).toEqual([]);
  });
});

describe("the checks", () => {
  // The store and temp folder checks themselves; the database check needs a
  // real Postgres and is in test/integration/inbox/.
  const listed = { objects: [], next: undefined };

  test("the temp folder check passes on a folder that takes a write, and leaves nothing behind", async () => {
    const tmp = join(root, "tmp");
    const probes = inboxProbes({ db: {} as never, store: {} as never, tmpDir: tmp });
    await expect(probes.tmpDir()).resolves.toBeUndefined();
    await expect(probes.tmpDir()).resolves.toBeUndefined();
    expect(await readdir(join(tmp, "inbox-copies"))).toEqual([]);
  });

  test("the temp folder check fails when TMP_DIR is not a folder", async () => {
    const tmp = join(root, "tmp");
    await writeFile(tmp, "not a folder\n");
    const probes = inboxProbes({ db: {} as never, store: {} as never, tmpDir: tmp });
    await expect(probes.tmpDir()).rejects.toThrow();
  });

  test("the temp folder check fails when the disk is full, and leaves nothing behind", async () => {
    const tmp = join(root, "tmp");
    fsHooks.wrap = (path, handle) => {
      if (!path.startsWith(join(tmp, "inbox-copies"))) return handle;
      const full = async () => {
        throw coded("ENOSPC: no space left on device, write", "ENOSPC");
      };
      return patched(handle, { write: full, writeFile: full });
    };
    const probes = inboxProbes({ db: {} as never, store: {} as never, tmpDir: tmp });
    await expect(probes.tmpDir()).rejects.toThrow(/ENOSPC/);
    fsHooks.wrap = undefined;
    expect(await readdir(join(tmp, "inbox-copies"))).toEqual([]);
  });

  test("the temp folder check fails when the copy folder cannot be written", async (ctx) => {
    if (process.getuid?.() === 0) {
      // Written reason for the skip: root ignores the folder's mode.
      return ctx.skip();
    }
    const tmp = join(root, "tmp");
    await mkdir(join(tmp, "inbox-copies"), { recursive: true });
    await chmod(join(tmp, "inbox-copies"), 0o500);
    const probes = inboxProbes({ db: {} as never, store: {} as never, tmpDir: tmp });
    await expect(probes.tmpDir()).rejects.toThrow(/EACCES/);
  });

  test("the store check fails when the store will not take a write, though it still lists", async () => {
    const store = {
      listPage: async () => listed,
      checkWrite: async () => {
        throw new StoreError("PutObject", "QuotaExceeded", 403);
      },
    };
    const probes = inboxProbes({ db: {} as never, store, tmpDir: join(root, "tmp") });
    await expect(probes.store()).rejects.toThrow(/QuotaExceeded/);
  });

  test("the store check fails when the listing fails, though writes work", async () => {
    const store = {
      listPage: async () => {
        throw new StoreError("ListObjectsV2", "AccessDenied", 403);
      },
      checkWrite: async () => undefined,
    };
    const probes = inboxProbes({ db: {} as never, store, tmpDir: join(root, "tmp") });
    await expect(probes.store()).rejects.toThrow(/AccessDenied/);
  });

  test("the store check passes when the store lists and takes a write", async () => {
    let writes = 0;
    const store = {
      listPage: async () => listed,
      checkWrite: async () => {
        writes += 1;
      },
    };
    const probes = inboxProbes({ db: {} as never, store, tmpDir: join(root, "tmp") });
    await expect(probes.store()).resolves.toBeUndefined();
    expect(writes).toBe(1);
  });
});

describe("a fault the checks cannot see", () => {
  // The checks write (the database check inserts a model, a pending blob and
  // a file row and rolls them back), but those writes are small and never
  // flushed, so a write fault can still miss them: the data disk full
  // (53100) when the table file need not grow, or a write-side I/O error
  // (58030). These tests stand in for such a fault: every file fails, with
  // the checks passing.
  const diskFull = coded("could not extend file: No space left on device", "53100");

  test("a second file failing in the same pass, with the checks passing, holds the inbox: no file takes a strike or moves to failed", async () => {
    let broken = true;
    const fake = fakeIngest(() => {
      if (broken) throw diskFull;
    });
    const w = watcher(fake);
    for (const name of ["a.stl", "b.stl", "c.stl"]) {
      await writeFile(join(inbox, name), `solid ${name}\nendsolid ${name}\n`);
    }
    await w.pollOnce();
    const pass = await tick(w, 15_000);
    expect(pass.waiting).toBe(true);
    expect(pass.failed).toEqual([]);
    // The pass stopped at the second failure; c.stl was not tried.
    expect(fake.calls).toEqual(["a.stl", "b.stl"]);

    // Ten minutes, short of the first try after the wait reaches 5 minutes
    // (5 + 10 + ... + 160 + 300 s = 615 s), when tries count again.
    for (let i = 0; i < 120; i += 1) {
      const later = await tick(w, 5_000);
      expect(later.failed).toEqual([]);
    }
    expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
    expect(fake.calls).not.toContain("c.stl");
    const started = lines.filter((l) => l.includes("the checks cannot see"));
    expect(started).toHaveLength(1);
    expect(started[0]).toContain("a.stl");
    expect(started[0]).toContain("b.stl");
    expect(started[0]).toContain("could not extend file");

    broken = false;
    const back = await tick(w, BACKOFF_MAX_MS);
    expect(back.imported.map((i) => i.name)).toEqual(["a.stl", "b.stl", "c.stl"]);
    expect(await readdir(inbox)).toEqual([]);
    expect(lines.filter((l) => l.includes("importing again"))).toHaveLength(1);
  });

  test("while such a fault lasts the tries back off: 5 s, doubling, at most 5 minutes", async () => {
    const tries: number[] = [];
    const fake = fakeIngest((input) => {
      if (input.originalName === "a.stl") tries.push(clock);
      throw diskFull;
    });
    const w = watcher(fake);
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await writeFile(join(inbox, "b.stl"), "solid b\nendsolid b\n");
    await w.pollOnce();
    await tick(w, 15_000);
    // A poll every 5 s for half an hour.
    for (let i = 0; i < 360; i += 1) await tick(w, 5_000);
    const gaps = tries.slice(1).map((t, i) => t - (tries[i] ?? 0));
    // Once the wait is 5 minutes each try counts against the files, so they
    // move to failed after STRIKES such tries and are not tried again.
    expect(gaps).toEqual([
      5_000,
      10_000,
      20_000,
      40_000,
      80_000,
      160_000,
      ...Array(STRIKES).fill(BACKOFF_MAX_MS),
    ]);
    expect(gaps.every((g) => g <= BACKOFF_MAX_MS)).toBe(true);
  });

  test("the first file's failure in a held pass does not count against it", async () => {
    // a.stl fails the same way as the fault, and keeps failing once it is
    // over, so it is bad on its own; b.stl fails only while the disk is full.
    let broken = true;
    const boom = diskFull;
    const fake = fakeIngest((input) => {
      if (input.originalName === "a.stl") throw boom;
      if (broken) throw diskFull;
    });
    const w = watcher(fake);
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await writeFile(join(inbox, "b.stl"), "solid b\nendsolid b\n");
    await w.pollOnce();
    const held = await tick(w, 15_000);
    expect(held.waiting).toBe(true);

    broken = false;
    const next = await tick(w, BACKOFF_FIRST_MS);
    expect(next.waiting).toBe(false);
    expect(next.imported.map((i) => i.name)).toEqual(["b.stl"]);
    expect(next.failed).toEqual([]);
    await tick(w, 5_000);
    const last = await tick(w, 5_000);
    expect(last.failed).toEqual([{ name: "a.stl", reason: repeatedErrorReason(boom) }]);
    // Tried once in the held pass, then STRIKES times that counted.
    expect(fake.calls.filter((n) => n === "a.stl")).toHaveLength(STRIKES + 1);
  });

  test("a file's last strike does not move it to failed when a second file fails the same way in the same pass", async () => {
    // The fault meets a.stl alone first, while b.stl has not settled.
    let broken = false;
    const fake = fakeIngest((input) => {
      if (input.originalName === "a.stl") throw diskFull;
      if (broken) throw diskFull;
    });
    const w = watcher(fake);
    const b = join(inbox, "b.stl");
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await writeFile(b, "solid b\n");
    await w.pollOnce();
    // b.stl grows, so it settles 15 s after a.stl does.
    await appendFile(b, "endsolid b\n");
    await tick(w, 15_000);
    await tick(w, 14_999);
    expect(fake.calls).toEqual(Array(STRIKES - 1).fill("a.stl"));

    // a.stl's last try and b.stl's first come in the same pass, the disk full.
    broken = true;
    const pass = await tick(w, 1);
    expect(fake.calls).toEqual([...Array(STRIKES).fill("a.stl"), "b.stl"]);
    expect(pass.waiting).toBe(true);
    expect(pass.failed).toEqual([]);
    expect(await exists(join(inbox, "a.stl"))).toBe(true);
    expect(await exists(join(inbox, FAILED_DIR))).toBe(false);
  });

  test("two files that each fail on their own, with different errors, each take their strikes and move to failed, and the file after them imports", async () => {
    // a.stl breaks the parser; b.stl was dropped in by another uid with mode
    // 0600, so reading it fails with EACCES. The checks pass for both.
    const boom = new TypeError("boom in the parser");
    const denied = coded("EACCES: permission denied, open 'b.stl'", "EACCES");
    const fake = fakeIngest((input) => {
      if (input.originalName === "a.stl") throw boom;
      if (input.originalName === "b.stl") throw denied;
    });
    const w = watcher(fake);
    for (const name of ["a.stl", "b.stl", "c.stl"]) {
      await writeFile(join(inbox, name), `solid ${name}\nendsolid ${name}\n`);
    }
    await w.pollOnce();
    const first = await tick(w, 15_000);
    expect(first.waiting).toBe(false);
    expect(first.imported.map((i) => i.name)).toEqual(["c.stl"]);
    await tick(w, 5_000);
    const last = await tick(w, 5_000);
    expect(last.failed).toEqual([
      { name: "a.stl", reason: repeatedErrorReason(boom) },
      { name: "b.stl", reason: repeatedErrorReason(denied) },
    ]);
    expect(fake.calls.filter((n) => n === "a.stl")).toHaveLength(STRIKES);
    expect(fake.calls.filter((n) => n === "b.stl")).toHaveLength(STRIKES);
    expect(lines.filter((l) => l.includes("the checks cannot see"))).toEqual([]);
    expect((await readdir(inbox)).sort()).toEqual([FAILED_DIR]);
  });

  test("two files that each fail on their own the same way are held at first, then once the wait is 5 minutes their tries count, so they reach failed and the file after them imports", async () => {
    // Each throws its own TypeError with the same message: nothing tells it
    // from a fault the checks cannot see, so the inbox is held at first.
    const reasons = new Map<string, TypeError>();
    const imported: number[] = [];
    const fake = fakeIngest((input) => {
      if (input.originalName === "c.stl") {
        imported.push(clock);
        return;
      }
      const error = new TypeError("boom in the parser");
      reasons.set(input.originalName, error);
      throw error;
    });
    const w = watcher(fake);
    for (const name of ["a.stl", "b.stl", "c.stl"]) {
      await writeFile(join(inbox, name), `solid ${name}\nendsolid ${name}\n`);
    }
    await w.pollOnce();
    const held = await tick(w, 15_000);
    const start = clock;
    expect(held.waiting).toBe(true);
    expect(fake.calls).toEqual(["a.stl", "b.stl"]);

    const failed: Array<{ name: string; reason: string }> = [];
    // A poll every 5 s for 25 minutes.
    for (let i = 0; i < 300; i += 1) failed.push(...(await tick(w, 5_000)).failed);

    // c.stl imports at the first try after a 5-minute wait: 615 s in.
    expect(imported).toEqual([start + 615_000]);
    expect(failed).toEqual([
      { name: "a.stl", reason: repeatedErrorReason(reasons.get("a.stl")) },
      { name: "b.stl", reason: repeatedErrorReason(reasons.get("b.stl")) },
    ]);
    // Seven held tries, then STRIKES that counted.
    expect(fake.calls.filter((n) => n === "a.stl")).toHaveLength(7 + STRIKES);
    expect((await readdir(inbox)).sort()).toEqual([FAILED_DIR]);
    expect(lines.filter((l) => l.includes("the checks cannot see"))).toHaveLength(1);
    expect(lines.filter((l) => l.includes("now count against"))).toHaveLength(1);
  });

  test("files taken out during the hold leave no memory of it: a later pair failing the same way is held from the start, 5 s first, and logged", async () => {
    const tries: number[] = [];
    const fake = fakeIngest((input) => {
      if (input.originalName === "c.stl") tries.push(clock);
      throw diskFull;
    });
    const w = watcher(fake);
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await writeFile(join(inbox, "b.stl"), "solid b\nendsolid b\n");
    await w.pollOnce();
    expect((await tick(w, 15_000)).waiting).toBe(true);

    // The user takes both files out during the hold; the retry finds nothing to try.
    await rm(join(inbox, "a.stl"));
    await rm(join(inbox, "b.stl"));
    const empty = await tick(w, BACKOFF_FIRST_MS);
    expect(empty.waiting).toBe(false);
    expect(fake.calls).toEqual(["a.stl", "b.stl"]);
    // The end of the hold is logged even though no file was tried.
    expect(lines.filter((l) => l.includes("hold") && l.includes("over"))).toHaveLength(1);

    // Days later, two new files meet a full disk.
    clock += 3 * 86_400_000;
    await writeFile(join(inbox, "c.stl"), "solid c\nendsolid c\n");
    await writeFile(join(inbox, "d.stl"), "solid d\nendsolid d\n");
    await w.pollOnce();
    const held = await tick(w, 15_000);
    expect(held.waiting).toBe(true);
    expect(held.failed).toEqual([]);
    expect(lines.filter((l) => l.includes("the checks cannot see"))).toHaveLength(2);
    // 50 s of polls: tries 5 s, 15 s and 35 s after the first.
    for (let i = 0; i < 10; i += 1) await tick(w, 5_000);
    // A new hold: its first wait is 5 s, then 10 s, then 20 s.
    expect(tries.slice(1, 4).map((t, i) => t - (tries[i] ?? 0))).toEqual([5_000, 10_000, 20_000]);
  });

  test("files that reached failed while held tries counted leave no memory of it: a later pair failing the same way is held again, not counted at once", async () => {
    const fake = fakeIngest(() => {
      throw diskFull;
    });
    const w = watcher(fake);
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await writeFile(join(inbox, "b.stl"), "solid b\nendsolid b\n");
    await w.pollOnce();
    await tick(w, 15_000);
    // 25 minutes: seven held tries, then STRIKES that counted, and both are
    // in failed.
    for (let i = 0; i < 300; i += 1) await tick(w, 5_000);
    expect(
      (await readdir(join(inbox, FAILED_DIR))).filter((n) => !n.endsWith(REASON_SUFFIX)),
    ).toEqual(["a.stl", "b.stl"]);
    expect(lines.filter((l) => l.includes("now count against"))).toHaveLength(1);

    // Days later, two new files meet the same fault.
    clock += 3 * 86_400_000;
    await writeFile(join(inbox, "c.stl"), "solid c\nendsolid c\n");
    await writeFile(join(inbox, "d.stl"), "solid d\nendsolid d\n");
    await w.pollOnce();
    const held = await tick(w, 15_000);
    expect(held.waiting).toBe(true);
    expect(lines.filter((l) => l.includes("the checks cannot see"))).toHaveLength(2);
    // Ten minutes of held tries: neither takes a strike or reaches failed.
    for (let i = 0; i < 120; i += 1) expect((await tick(w, 5_000)).failed).toEqual([]);
    expect((await readdir(inbox)).sort()).toEqual(["c.stl", "d.stl", FAILED_DIR]);
  });
});

describe("the size limit", () => {
  /** A sparse file of exactly size bytes, so no disk space is used. */
  async function sparse(path: string, size: number) {
    const handle = await open(path, "w");
    try {
      await handle.truncate(size);
    } finally {
      await handle.close();
    }
  }

  test("is the 512 MiB uploads have", () => {
    expect(MAX_INBOX_BYTES).toBe(536_870_912);
  });

  test("its reason gives the limit in bytes and in MiB, both worked out from the limit", () => {
    expect(TOO_LARGE_REASON).toBe(tooLargeReason(MAX_INBOX_BYTES));
    expect(TOO_LARGE_REASON).toContain("536870912 bytes (512 MiB)");
    // Another limit gives its own figures, not today's.
    expect(tooLargeReason(1_048_576)).toBe(
      "Platehouse could not import this file because it is larger than 1048576 bytes " +
        "(1 MiB), the most it takes; nothing was uploaded.",
    );
    expect(tooLargeReason(1_572_864)).toContain("1572864 bytes (1.5 MiB)");
  });

  test("a file over it moves to failed from its size alone, with nothing read, asked or uploaded", async () => {
    const lookups: string[] = [];
    const calls: string[] = [];
    const w = watcher(fakeIngest(), {
      ingest: {
        async ingestFile(input: IngestInput) {
          calls.push(input.originalName);
          if (input.originalName === "big.3mf") {
            throw new IngestError("unsupported_type", "not this one");
          }
          return { modelId: "model-x", fileId: "file-x" };
        },
      },
      storedFile: async () => undefined,
      findImported: async (q) => {
        lookups.push(copyAsked(q));
        return [];
      },
    });
    await sparse(join(inbox, "big.3mf"), MAX_INBOX_BYTES + 1);
    await sparse(join(inbox, "edge.3mf"), MAX_INBOX_BYTES);
    const edge = await inboxIdOf("edge.3mf");
    await w.pollOnce();
    const pass = await tick(w, 15_000);

    expect(pass.failed.find((f) => f.name === "big.3mf")).toEqual({
      name: "big.3mf",
      reason: TOO_LARGE_REASON,
    });
    expect(await readFile(join(inbox, FAILED_DIR, `big.3mf${REASON_SUFFIX}`), "utf8")).toBe(
      reasonFileText(TOO_LARGE_REASON),
    );
    expect(calls).toEqual(["edge.3mf"]);
    // Only edge.3mf was asked about, under the id of its own size and bytes.
    expect(lookups).toEqual([edge]);
  });
});

describe("names that are not UTF-8", () => {
  const latin1 = (stem: number[]) => Buffer.concat([Buffer.from(stem), Buffer.from(".stl")]);
  // "caf\u00e9.stl" and "caf\u00e8.stl" as Latin-1: one byte each, neither valid UTF-8.
  const cafe = latin1([0x63, 0x61, 0x66, 0xe9]);
  const cafe2 = latin1([0x63, 0x61, 0x66, 0xe8]);

  test("a UTF-8 name is its own key", () => {
    expect(inboxName(Buffer.from("caf\u00e9.stl"))).toEqual({
      key: "caf\u00e9.stl",
      name: "caf\u00e9.stl",
      utf8: true,
    });
  });

  test("names that decode alike keep keys of their own, which no UTF-8 name can equal", () => {
    const a = inboxName(cafe);
    const b = inboxName(cafe2);
    expect(a.utf8).toBe(false);
    expect(a.name).toBe("caf\ufffd.stl");
    expect(b.name).toBe(a.name);
    expect(b.key).not.toBe(a.key);
    expect(a.key.startsWith("/")).toBe(true);
  });

  test("a settled file whose name is not UTF-8 moves to failed with a reason, not skipped without a word", async (ctx) => {
    const fake = fakeIngest();
    const w = watcher(fake);
    const inboxBytes = Buffer.from(`${inbox}/`);
    try {
      await writeFile(Buffer.concat([inboxBytes, cafe]), "solid a\nendsolid a\n");
    } catch (error) {
      // Written reason for the skip: APFS (macOS) refuses a name that is not
      // UTF-8 with EILSEQ, so no such file can exist there to test. ext4 on
      // a Linux server and the ubuntu CI runner take any bytes, and this test
      // runs there.
      if ((error as { code?: string }).code === "EILSEQ") return ctx.skip();
      throw error;
    }
    await writeFile(Buffer.concat([inboxBytes, cafe2]), "solid b\nendsolid b\n");
    await w.pollOnce();
    const early = await tick(w, 14_999);
    expect(early.failed).toEqual([]);

    const pass = await tick(w, 1);
    expect(pass.failed).toEqual([
      { name: "caf\ufffd.stl", reason: NON_UTF8_REASON },
      { name: "caf\ufffd.stl", reason: NON_UTF8_REASON },
    ]);
    expect(fake.calls).toEqual([]);
    expect(await readdir(inbox)).toEqual([FAILED_DIR]);
    expect((await readdir(join(inbox, FAILED_DIR))).sort()).toEqual([
      "caf\ufffd (2).stl",
      `caf\ufffd (2).stl${REASON_SUFFIX}`,
      "caf\ufffd.stl",
      `caf\ufffd.stl${REASON_SUFFIX}`,
    ]);
    // Each is logged with its bytes, so the original name is not lost.
    for (const raw of [cafe, cafe2]) {
      expect(lines.filter((l) => l.includes(`bytes ${raw.toString("hex")}`))).toHaveLength(1);
    }
  });
});

// A name with a control character (a newline, a terminal escape) is
// refused, as the upload route refuses one (ingest/names.ts
// hasControlCharacter): the file moves to failed with a reason that says to
// rename it, and no log line carries the character itself.
describe("names with control characters", () => {
  test.for([
    ["a newline", "line\nbreak.stl"],
    ["an escape", "esc\u001b[31mred.stl"],
  ] as const)(
    "a settled file whose name has %s moves to failed with code control_chars",
    async ([, name], ctx) => {
      const fake = fakeIngest();
      const w = watcher(fake);
      try {
        await writeFile(join(inbox, name), "solid a\nendsolid a\n");
      } catch (error) {
        // Written reason for the skip: a filesystem that refuses such a name
        // can hold no such file to test. APFS and ext4 both take it.
        const code = (error as { code?: string }).code;
        if (code === "EILSEQ" || code === "EINVAL") return ctx.skip();
        throw error;
      }
      await w.pollOnce();
      const early = await tick(w, 14_999);
      expect(early.failed).toEqual([]);

      const pass = await tick(w, 1);
      expect(pass.failed).toEqual([{ name, reason: CONTROL_CHARS_REASON }]);
      expect(CONTROL_CHARS_REASON).toContain("rename it");
      expect(fake.calls).toEqual([]);
      expect(await readdir(inbox)).toEqual([FAILED_DIR]);
      expect((await readdir(join(inbox, FAILED_DIR))).sort()).toEqual(
        [name, `${name}${REASON_SUFFIX}`].sort(),
      );
      expect(await readFile(join(inbox, FAILED_DIR, `${name}${REASON_SUFFIX}`), "utf8")).toBe(
        `control_chars: ${CONTROL_CHARS_REASON}\n`,
      );
      // The name is logged escaped, so it cannot start a made-up log line.
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) expect(hasControl(line)).toBe(false);
      expect(lines.some((l) => l.includes(JSON.stringify(name)))).toBe(true);
    },
  );
});

// A holding folder's name and what is in it are chosen by whoever writes
// the inbox, so a log line names them escaped too.
describe("holding folders named with control characters", () => {
  test("a held file that cannot move to failed is logged with its folder's name escaped", async (ctx) => {
    const fake = fakeIngest();
    const holding = join(inbox, `${HOLD_PREFIX}x\ny`);
    try {
      await mkdir(holding);
    } catch (error) {
      // Written reason for the skip: a filesystem that refuses such a name
      // can hold no such folder to test. APFS and ext4 both take it.
      const code = (error as { code?: string }).code;
      if (code === "EILSEQ" || code === "EINVAL") return ctx.skip();
      throw error;
    }
    await writeFile(join(holding, "a\u001bb.stl"), "solid a\nendsolid a\n");
    // failed is a file, so nothing can move into it.
    await writeFile(join(inbox, FAILED_DIR), "not a folder");
    const w = watcher(fake);
    await w.pollOnce();
    expect(lines.some((l) => l.includes("it stays at"))).toBe(true);
    expect(lines.some((l) => l.includes("could not clear the holding folder"))).toBe(true);
    for (const line of lines) expect(hasControl(line)).toBe(false);
  });
});

/** Whether text holds a C0 control character or DEL. */
function hasControl(text: string): boolean {
  return [...text].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f);
}

// One pass looks at no more than INBOX_PASS_LIMIT names, so an inbox someone
// filled with files cannot make a pass take without end. Every name is
// still listed, so a file past the cut is not taken for gone.
describe("the pass limit", () => {
  test("one pass lstats the first INBOX_PASS_LIMIT names, says it cut, and a file past the cut keeps its state", {
    timeout: 60_000,
  }, async () => {
    expect(INBOX_PASS_LIMIT).toBe(10_000);
    const fake = fakeIngest();
    const w = watcher(fake);
    // last.stl sorts after every a-file below.
    await writeFile(join(inbox, "last.stl"), "solid z\nendsolid z\n");
    await w.pollOnce();
    expect(fake.calls).toEqual([]);

    const crowd = Array.from(
      { length: INBOX_PASS_LIMIT + 4 },
      (_, i) => `a${String(i).padStart(5, "0")}.stl`,
    );
    for (let i = 0; i < crowd.length; i += 500) {
      await Promise.all(crowd.slice(i, i + 500).map((n) => writeFile(join(inbox, n), "x")));
    }
    const lstatted: string[] = [];
    fsHooks.beforeLstat = async (path) => {
      if (path.endsWith(".stl")) lstatted.push(basename(path));
    };
    await tick(w, 5_000);
    fsHooks.beforeLstat = undefined;
    expect(lstatted).toHaveLength(INBOX_PASS_LIMIT);
    expect(lstatted).not.toContain("last.stl");
    expect(lines.filter((l) => l.includes(`${crowd.length + 1} files`))).toHaveLength(1);
    expect(lines.some((l) => l.includes(`looks at ${INBOX_PASS_LIMIT} by name`))).toBe(true);

    // The crowd goes; last.stl was seen 15 seconds ago and never forgotten,
    // so the next pass imports it at once.
    for (let i = 0; i < crowd.length; i += 500) {
      await Promise.all(crowd.slice(i, i + 500).map((n) => rm(join(inbox, n))));
    }
    await tick(w, 10_000);
    expect(fake.calls).toEqual(["last.stl"]);
  });

  // A cut that always took the first INBOX_PASS_LIMIT by name would never
  // reach a file after them while they stay (a file that could not be moved
  // to failed, say), so each pass starts after the last name the one before
  // looked at, and comes round again to the start.
  test("files past the cut get their turn while the first INBOX_PASS_LIMIT stay", {
    timeout: 60_000,
  }, async () => {
    const fake = fakeIngest();
    const w = watcher(fake);
    const stay = Array.from(
      { length: INBOX_PASS_LIMIT },
      (_, i) => `a${String(i).padStart(5, "0")}.stl`,
    );
    const late = ["z0.stl", "z1.stl", "z2.stl", "z3.stl", "z4.stl"];
    const all = [...stay, ...late];
    for (let i = 0; i < all.length; i += 500) {
      await Promise.all(all.slice(i, i + 500).map((n) => writeFile(join(inbox, n), "x")));
    }
    const lstatted = new Set<string>();
    fsHooks.beforeLstat = async (path) => {
      if (path.endsWith(".stl")) lstatted.add(basename(path));
    };
    await w.pollOnce();
    await tick(w, 5_000);
    fsHooks.beforeLstat = undefined;
    for (const name of late) expect(lstatted.has(name)).toBe(true);
  });
});

// The inbox is listed by name only: a listing that asks for each entry's
// type stats every entry on a filesystem that does not say (NFS, XFS
// without ftype, some FUSE), before any limit applies.
describe("the inbox listing", () => {
  test("asks for no entry types, and still sweeps a holding folder but not a symlink named like one", async () => {
    const fake = fakeIngest();
    const holding = join(inbox, `${HOLD_PREFIX}0190a6f0-0000-7000-8000-000000000000`);
    await mkdir(holding);
    await writeFile(join(holding, "left.stl"), "solid a\nendsolid a\n");
    const elsewhere = join(root, "elsewhere");
    await mkdir(elsewhere);
    await writeFile(join(elsewhere, "keep.stl"), "solid a\nendsolid a\n");
    const linked = join(inbox, `${HOLD_PREFIX}0190a6f0-0000-7000-8000-000000000001`);
    await symlink(elsewhere, linked);
    const w = watcher(fake);
    const pass = await w.pollOnce();
    expect(fsHooks.typedListings.filter((p) => p === inbox)).toEqual([]);
    expect(pass.failed).toEqual([{ name: "left.stl", reason: HELD_REASON }]);
    expect(await readdir(elsewhere)).toEqual(["keep.stl"]);
    expect((await lstat(linked)).isSymbolicLink()).toBe(true);
  });
});

// Holding folders count against the same limit: whoever writes the inbox
// can make any number of them, and put any number of files in one.
describe("the holding folder limit", () => {
  test("one pass sweeps at most INBOX_PASS_LIMIT holding folders, and the next pass sweeps the rest", {
    timeout: 60_000,
  }, async () => {
    const fake = fakeIngest();
    const folders = Array.from(
      { length: INBOX_PASS_LIMIT + 5 },
      (_, i) => `${HOLD_PREFIX}${String(i).padStart(6, "0")}`,
    );
    for (let i = 0; i < folders.length; i += 500) {
      await Promise.all(folders.slice(i, i + 500).map((f) => mkdir(join(inbox, f))));
    }
    const holdsLeft = async () =>
      (await readdir(inbox)).filter((e) => e.startsWith(HOLD_PREFIX)).length;
    const w = watcher(fake);
    await w.pollOnce();
    expect(await holdsLeft()).toBe(5);
    expect(lines.filter((l) => l.includes("holding folders")).length).toBe(1);
    await tick(w, 5_000);
    expect(await holdsLeft()).toBe(0);
  });

  test("the files in holding folders count against the same limit", {
    timeout: 120_000,
  }, async () => {
    const fake = fakeIngest();
    const holding = join(inbox, `${HOLD_PREFIX}0190a6f0-0000-7000-8000-000000000000`);
    await mkdir(holding);
    const files = Array.from({ length: INBOX_PASS_LIMIT + 2 }, (_, i) => `f${i}.stl`);
    for (let i = 0; i < files.length; i += 500) {
      await Promise.all(files.slice(i, i + 500).map((f) => writeFile(join(holding, f), "x")));
    }
    const w = watcher(fake);
    // The folder itself counts as one, so 9,999 of its files move at the first pass.
    const first = await w.pollOnce();
    expect(first.failed).toHaveLength(INBOX_PASS_LIMIT - 1);
    const second = await tick(w, 5_000);
    expect(second.failed).toHaveLength(3);
    expect((await readdir(inbox)).filter((e) => e.startsWith(HOLD_PREFIX))).toEqual([]);
  });

  // A held file that cannot move to failed (failed is a file, say) gives up
  // on its folder for this round, as before the limit: the folder is not
  // left part way to be tried, and logged, again at every pass, and the
  // folders after it are still reached.
  test("a holding folder whose files cannot move is given up on, not retried and logged at every pass", {
    timeout: 60_000,
  }, async () => {
    const fake = fakeIngest();
    const big = join(inbox, `${HOLD_PREFIX}0190a6f0-0000-7000-8000-000000000000`);
    const after = join(inbox, `${HOLD_PREFIX}0190a6f0-0000-7000-8000-000000000001`);
    await mkdir(big);
    await mkdir(after);
    const files = Array.from({ length: INBOX_PASS_LIMIT + 2 }, (_, i) => `f${i}.stl`);
    for (let i = 0; i < files.length; i += 500) {
      await Promise.all(files.slice(i, i + 500).map((f) => writeFile(join(big, f), "x")));
    }
    await writeFile(join(after, "later.stl"), "x");
    await writeFile(join(inbox, FAILED_DIR), "not a folder");
    const w = watcher(fake);
    await w.pollOnce();
    const couldNotMove = (l: string) => l.startsWith("inbox: could not move ");
    expect(lines.filter(couldNotMove).length).toBeLessThan(10);
    // The folder after the big one was reached in the same pass.
    expect(lines.some((l) => couldNotMove(l) && l.includes("later.stl"))).toBe(true);
    lines.length = 0;
    await tick(w, 5_000);
    expect(lines.filter(couldNotMove)).toEqual([]);
  });

  // A holding folder is a name in the inbox, which its writer can swap for a
  // symlink after it was checked: the sweep stops at the change and moves
  // nothing from wherever the link leads.
  test("a holding folder swapped for a symlink after its check moves nothing from where the link leads", async () => {
    const fake = fakeIngest();
    const holding = join(inbox, `${HOLD_PREFIX}0190a6f0-0000-7000-8000-000000000000`);
    await mkdir(holding);
    await writeFile(join(holding, "left.stl"), "x");
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "other.stl"), "x");
    let swapped = false;
    fsHooks.beforeReaddir = async (path) => {
      if (path !== holding || swapped) return;
      swapped = true;
      renameSync(holding, join(root, "moved-hold"));
      await symlink(outside, holding);
    };
    const w = watcher(fake);
    const pass = await w.pollOnce();
    expect(swapped).toBe(true);
    expect(pass.failed).toEqual([]);
    expect(await readdir(outside)).toEqual(["other.stl"]);
    expect((await lstat(holding)).isSymbolicLink()).toBe(true);
    const changed = lines.filter((l) => l.includes("changed while it was swept"));
    expect(changed).toHaveLength(1);
    expect(hasControl(changed[0] ?? "")).toBe(false);
  });

  // The folder can still be swapped after the last check and before the
  // move itself. The file that landed in failed is then checked against the
  // one listed in the holding folder; another file is moved back where it
  // came from, and nothing more is moved from that folder.
  test("a holding folder swapped between the check and the move: the file moved is not the one listed, so it goes back", async () => {
    const fake = fakeIngest();
    const holding = join(inbox, `${HOLD_PREFIX}0190a6f0-0000-7000-8000-000000000000`);
    await mkdir(holding);
    await writeFile(join(holding, "a.stl"), "held");
    await writeFile(join(holding, "b.stl"), "held too");
    const outside = join(root, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "a.stl"), "not the inbox's");
    let swapped = false;
    fsHooks.beforeCreate = async (path) => {
      if (swapped || path !== join(inbox, FAILED_DIR, "a.stl")) return;
      swapped = true;
      renameSync(holding, join(root, "moved-hold"));
      await symlink(outside, holding);
    };
    const w = watcher(fake);
    const pass = await w.pollOnce();
    expect(swapped).toBe(true);
    expect(pass.failed).toEqual([]);
    // Back where it was taken from, and nothing of it left in failed.
    expect(await readdir(outside)).toEqual(["a.stl"]);
    expect(await readFile(join(outside, "a.stl"), "utf8")).toBe("not the inbox's");
    expect(await readdir(join(inbox, FAILED_DIR))).toEqual([]);
    // The rest of the folder is left alone.
    expect((await readdir(join(root, "moved-hold"))).sort()).toEqual(["a.stl", "b.stl"]);
    const changed = lines.filter((l) => l.includes("changed while it was swept"));
    expect(changed).toHaveLength(1);
    expect(hasControl(changed[0] ?? "")).toBe(false);
  });

  // Whoever writes the inbox can name a folder like a kept holding folder at
  // any time. Only those found at the first pass, or marked by this process,
  // are swept; any other is left alone.
  test("a folder named like a kept holding folder that appears after the first pass is never swept", async () => {
    const fake = fakeIngest();
    const w = watcher(fake);
    await w.pollOnce();
    const late = join(inbox, `${HOLD_PREFIX}0190a6f0-0000-7000-8000-000000000000-changed`);
    await mkdir(late);
    await writeFile(join(late, "a.stl"), "x");
    const second = await tick(w, 5_000);
    const third = await tick(w, 5_000);
    expect([...second.failed, ...third.failed]).toEqual([]);
    expect(await readdir(late)).toEqual(["a.stl"]);
  });

  test("a kept holding folder found at the first pass is swept, and again at later passes while failed cannot be used", async () => {
    const fake = fakeIngest();
    const kept = join(inbox, `${HOLD_PREFIX}0190a6f0-0000-7000-8000-000000000000-changed`);
    await mkdir(kept);
    await writeFile(join(kept, "a.stl"), "x");
    await writeFile(join(inbox, FAILED_DIR), "not a folder");
    const w = watcher(fake);
    await w.pollOnce();
    expect(await readdir(kept)).toEqual(["a.stl"]);
    await rm(join(inbox, FAILED_DIR));
    const later = await tick(w, 5_000);
    expect(later.failed).toEqual([{ name: "a.stl", reason: CHANGED_REASON }]);
    expect(await exists(kept)).toBe(false);
  });
});

describe("error text in inbox log lines", () => {
  test("a control character in an error's text is escaped, as in a name", async (ctx) => {
    const fake = fakeIngest();
    const name = "a\u001b[31mb.stl";
    try {
      await writeFile(join(inbox, name), "solid a\nendsolid a\n");
    } catch (error) {
      // Written reason for the skip: a filesystem that refuses such a name
      // can hold no such file to test. APFS and ext4 both take it.
      const code = (error as { code?: string }).code;
      if (code === "EILSEQ" || code === "EINVAL") return ctx.skip();
      throw error;
    }
    // The file goes just before it is moved, so the rename's error carries its path.
    fsHooks.beforeCreate = async (path) => {
      if (path.startsWith(join(inbox, FAILED_DIR, "a")) && !path.endsWith(REASON_SUFFIX)) {
        await rm(join(inbox, name), { force: true });
      }
    };
    const w = watcher(fake);
    await w.pollOnce();
    await tick(w, 15_000);
    const couldNot = lines.filter((l) => l.startsWith("inbox: could not move "));
    expect(couldNot).toHaveLength(1);
    expect(couldNot[0]).toContain("ENOENT");
    expect(couldNot[0]).toContain("\\u001b");
    for (const line of lines) expect(hasControl(line)).toBe(false);
  });
});

describe("polling", () => {
  // Each pass lists the inbox once, so the listings count the passes. A real
  // wait is needed: the claim is that nothing runs, and pollMs is 5 ms.
  async function passesInOneQuarterSecond(w: ReturnType<typeof createInboxWatcher>) {
    let passes = 0;
    fsHooks.beforeReaddir = async (p) => {
      if (p === inbox) passes += 1;
    };
    w.start();
    await new Promise((r) => setTimeout(r, 250));
    await w.stop();
    return passes;
  }

  test("during an outage, start() runs no pass before the next check is due", async () => {
    const fake = fakeIngest(() => {
      throw new IngestError(
        "storage_unavailable",
        "Storage is unavailable right now; nothing was saved",
      );
    });
    const { probes } = checks(() => true);
    // The clock is static, so the next check stays 5 s away for the whole wait.
    const w = watcher(fake, { pollMs: 5, probes });
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await w.pollOnce();
    const armed = await tick(w, 15_000);
    expect(armed.waiting).toBe(true);
    expect(await passesInOneQuarterSecond(w)).toBe(1);
  });

  test("with no outage, start() polls every pollMs", async () => {
    const fake = fakeIngest();
    const w = watcher(fake, { pollMs: 5 });
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await w.pollOnce();
    await tick(w, 15_000);
    expect(await passesInOneQuarterSecond(w)).toBeGreaterThanOrEqual(5);
  });

  test("a missing inbox folder is created", async () => {
    await rm(inbox, { recursive: true });
    const w = watcher(fakeIngest());
    await w.pollOnce();
    expect(await exists(inbox)).toBe(true);
  });

  test("a file that vanishes before it settles is forgotten without an error", async () => {
    const fake = fakeIngest();
    const w = watcher(fake);
    await writeFile(join(inbox, "gone.stl"), "solid a\nendsolid a\n");
    await w.pollOnce();
    await rm(join(inbox, "gone.stl"));
    const pass = await tick(w, 15_000);
    expect(pass.imported).toEqual([]);
    expect(pass.failed).toEqual([]);
    expect(fake.calls).toEqual([]);
  });

  test("overlapping polls share one pass and never import a file twice", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fake = fakeIngest(() => gate);
    const w = watcher(fake);
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    await w.pollOnce();
    clock += 15_000;
    const first = w.pollOnce();
    const second = w.pollOnce();
    release();
    const [p1, p2] = await Promise.all([first, second]);
    expect(p1).toBe(p2);
    expect(fake.calls).toEqual(["a.stl"]);
  });

  test("start polls on the interval and stop waits for the pass in flight", async () => {
    const fake = fakeIngest();
    // Each clock read moves time on 5 s, so the settle window passes in a few polls.
    const w = watcher(fake, {
      pollMs: 5,
      now: () => {
        clock += 5_000;
        return clock;
      },
    });
    await writeFile(join(inbox, "a.stl"), "solid a\nendsolid a\n");
    w.start();
    for (let i = 0; i < 200 && fake.calls.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    await w.stop();
    expect(fake.calls).toEqual(["a.stl"]);
    expect(await exists(join(inbox, "a.stl"))).toBe(false);

    // Nothing polls after stop.
    await writeFile(join(inbox, "b.stl"), "solid b\nendsolid b\n");
    await new Promise((r) => setTimeout(r, 100));
    expect(fake.calls).toEqual(["a.stl"]);
  });
});
