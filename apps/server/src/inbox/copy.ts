// The inbox's copy of a settled file: how the file is opened, checked against what
// settled and copied into the temp folder for ingest to read.
// See README.md in this folder for the rules and their reasons.
import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { constants } from "node:fs";
import { type FileHandle, mkdir, open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { uuidv7 } from "../db/ids.js";
import type { Seen, StoredFile, WatcherContext } from "./context.js";
import { codeOf } from "./errors.js";
import { signature } from "./names.js";

/** The folder in TMP_DIR that ingest reads the watcher's copies from. */
export const COPY_DIR = "inbox-copies";

/** What ends the name of each copy in COPY_DIR, so a sweep removes only those. */
export const COPY_SUFFIX = ".inbox-copy";

/** How much of the inbox file the copy reads and writes at a time. */
export const COPY_CHUNK_BYTES = 1_048_576;

/**
 * A failure writing the copy in TMP_DIR/inbox-copies (making the folder,
 * creating the file, writing or closing it): the environment's fault, never
 * the file's, so it is an outage and never a strike. A failure reading the
 * inbox file is not one of these.
 */
export class CopyWriteError extends Error {
  constructor(folder: string, cause: unknown) {
    super(`could not write the copy ingest reads in the temp folder ${folder}`, { cause });
    this.name = "CopyWriteError";
  }
}

/**
 * How a settled file is opened: read-only, never through a symlink
 * (O_NOFOLLOW fails with ELOOP on one), and without waiting on a FIFO put in
 * its place (O_NONBLOCK; it has no effect on a regular file). The fstat after
 * the open is the check that counts: a platform without O_NOFOLLOW would
 * follow a link, and the inode it reached would not be the settled one.
 * The Activity page opens failed/'s reason files the same way
 * (app-api/activity.ts), since whoever writes the inbox can write there too.
 */
export const OPEN_SETTLED =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** The size and SHA-256 of an open file, read from its start. */
export async function hashHandle(handle: FileHandle): Promise<StoredFile> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of handle.createReadStream({ start: 0, autoClose: false })) {
    hash.update(chunk as Buffer);
    size += (chunk as Buffer).length;
  }
  return { size, sha256: hash.digest() };
}

export function createCopy(ctx: WatcherContext) {
  // Whether copies a process before this one left behind (a crash during an
  // import) have been swept; done once, before this watcher's first copy.
  let copiesSwept = false;

  /**
   * Opens the settled file without following a symlink and checks, on the
   * open file, that it is still the regular file the settle window watched
   * (the same device, inode, size and mtime). Returns the open file with the
   * size that settled, or undefined, with nothing left open, when it is not:
   * a symlink, FIFO or other file renamed over the name after the listing's
   * lstat, or the file changed since. Any other error is thrown, as a read of
   * the file would throw it.
   */
  async function openSettled(
    path: string,
    entry: Seen,
  ): Promise<{ handle: FileHandle; size: number } | undefined> {
    let handle: FileHandle;
    try {
      handle = await open(path, OPEN_SETTLED);
    } catch (error) {
      // O_NOFOLLOW on a symlink.
      if (codeOf(error) === "ELOOP") return undefined;
      throw error;
    }
    let st: BigIntStats;
    try {
      st = await handle.stat({ bigint: true });
    } catch (error) {
      await handle.close();
      throw error;
    }
    if (st.isFile() && signature(st) === entry.signature) return { handle, size: Number(st.size) };
    await handle.close();
    return undefined;
  }

  /**
   * Copies at most size bytes (the size that settled) of the open file into
   * TMP_DIR/inbox-copies for ingest to read, hashing them on the way, and
   * returns the copy's path with the size and SHA-256 of what was copied. So
   * nothing appended after the file settled reaches the copy, and the copy is
   * never larger than the size the size limit was checked against. A file
   * that shrank gives a shorter copy, which the caller refuses. Any failure
   * writing the copy is thrown as CopyWriteError; a failure reading the
   * inbox file is thrown as it is. The copy is removed if the copy fails.
   */
  async function copyOut(
    handle: FileHandle,
    size: number,
  ): Promise<{ path: string; hash: StoredFile }> {
    const path = join(ctx.copyDir, `${uuidv7()}${COPY_SUFFIX}`);
    let out: FileHandle;
    try {
      await mkdir(ctx.copyDir, { recursive: true });
      if (!copiesSwept) {
        for (const entry of await readdir(ctx.copyDir, { withFileTypes: true })) {
          if (entry.isFile() && entry.name.endsWith(COPY_SUFFIX)) {
            await rm(join(ctx.copyDir, entry.name), { force: true });
          }
        }
        copiesSwept = true;
      }
      out = await open(path, "wx", 0o600);
    } catch (error) {
      throw new CopyWriteError(ctx.copyDir, error);
    }
    const hash = createHash("sha256");
    let copied = 0;
    try {
      const buffer = Buffer.allocUnsafe(Math.max(1, Math.min(size, COPY_CHUNK_BYTES)));
      while (copied < size) {
        const want = Math.min(buffer.length, size - copied);
        // A read error is the inbox file's, not the temp folder's.
        const { bytesRead } = await handle.read(buffer, 0, want, copied);
        // The end came early: the file is shorter than when it settled.
        if (bytesRead === 0) break;
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        try {
          let written = 0;
          while (written < chunk.length) {
            written += (await out.write(chunk, written, chunk.length - written)).bytesWritten;
          }
        } catch (error) {
          throw new CopyWriteError(ctx.copyDir, error);
        }
        copied += bytesRead;
      }
    } catch (error) {
      await out.close().catch(() => undefined);
      await rm(path, { force: true }).catch(() => undefined);
      throw error;
    }
    try {
      await out.close();
    } catch (error) {
      await rm(path, { force: true }).catch(() => undefined);
      throw new CopyWriteError(ctx.copyDir, error);
    }
    return { path, hash: { size: copied, sha256: hash.digest() } };
  }

  return { openSettled, copyOut };
}
