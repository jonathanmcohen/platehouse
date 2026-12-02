// What the inbox calls a file: the names it ignores, shows and shortens for failed/
// and the holding folders, and the signature that tells one file from another.
// See README.md in this folder for the rules and their reasons.
import { isUtf8 } from "node:buffer";
import type { BigIntStats, PathLike } from "node:fs";
import { lstat } from "node:fs/promises";
import { uuidv7 } from "../db/ids.js";
import { hasControlCharacter } from "../ingest/names.js";
import { codeOf } from "./errors.js";
import { HOLD_ASIDE_PREFIX, REASON_SUFFIX } from "./reasons.js";

export const IGNORED_SUFFIXES = [".part", ".crdownload", ".tmp"];

// The longest file name, in bytes, on ext4 and APFS.
export const NAME_MAX_BYTES = 255;

/** Whether the watcher leaves a file with this name alone. */
export function isIgnoredName(name: string): boolean {
  if (name.startsWith(".")) return true;
  const lower = name.toLowerCase();
  return IGNORED_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

/**
 * A name as a log line shows it: as it is, or quoted with its control
 * characters escaped (JSON), so a newline in a name cannot start a made-up
 * log line.
 */
export function shownName(name: string): string {
  return hasControlCharacter(name) ? JSON.stringify(name) : name;
}

/** A listed name: the key the watcher remembers it by and the name it shows. */
export interface InboxName {
  /** The name itself, or "/" and its bytes in hex when it is not UTF-8. */
  key: string;
  /** The name decoded as UTF-8, each bad byte shown as U+FFFD. */
  name: string;
  /** Whether the bytes are valid UTF-8, so the name can be passed as a string. */
  utf8: boolean;
}

/** How the watcher names a file it listed as raw bytes. */
export function inboxName(raw: Buffer): InboxName {
  const name = raw.toString("utf8");
  if (isUtf8(raw)) return { key: name, name, utf8: true };
  // Two such names can decode alike, so the key is the bytes. "/" cannot occur
  // in a file name, so this key never equals a UTF-8 name.
  return { key: `/${raw.toString("hex")}`, name, utf8: false };
}

export function signature(st: BigIntStats): string {
  return `${st.dev}:${st.size}:${st.mtimeNs}:${st.ino}`;
}

/** The longest prefix of text that fits in maxBytes of UTF-8, cut between code points. */
export function truncateUtf8(text: string, maxBytes: number): string {
  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch, "utf8");
    if (bytes + size > maxBytes) break;
    out += ch;
    bytes += size;
  }
  return out;
}

/**
 * The name a failed file takes on its nth try for a free slot: the name
 * itself, then "<stem> (2)<ext>" and so on, shortened so that the name with
 * its reason suffix still fits in a file name.
 */
export function failedName(name: string, n: number): string {
  const suffix = n === 1 ? "" : ` (${n})`;
  return fitName(name, NAME_MAX_BYTES - Buffer.byteLength(REASON_SUFFIX), suffix);
}

/**
 * name with suffix before its extension, in at most maxBytes of UTF-8: the
 * stem is shortened and the extension kept, so a long name still ends in
 * .stl or .3mf. An "extension" longer than a quarter of a file name is taken
 * as part of the name.
 */
export function fitName(name: string, maxBytes: number, suffix = ""): string {
  const dot = name.lastIndexOf(".");
  let ext = dot > 0 ? name.slice(dot) : "";
  let stem = dot > 0 ? name.slice(0, dot) : name;
  if (Buffer.byteLength(ext) > NAME_MAX_BYTES / 4) {
    // An "extension" this long is part of the name.
    stem = name;
    ext = "";
  }
  const budget = maxBytes - Buffer.byteLength(suffix) - Buffer.byteLength(ext);
  return `${truncateUtf8(stem, budget)}${suffix}${ext}`;
}

// The length of a UUIDv7 in text, and the dash after it, in an aside name.
export const ASIDE_ID_CHARS = 36 + 1;

/**
 * The name takeBackCopy sets aside under: HOLD_ASIDE_PREFIX, a fresh uuid, a
 * dash and the inbox name, shortened to fit in a file name, so the rename is
 * never refused for its length (which would leave the copy under the name).
 * The stem is shortened and the extension kept (fitName, as failedName
 * does), so a file the restart sweep moves to failed keeps its extension.
 */
export function asideName(name: string): string {
  const head = `${HOLD_ASIDE_PREFIX}${uuidv7()}-`;
  return `${head}${fitName(name, NAME_MAX_BYTES - Buffer.byteLength(head))}`;
}

/** The inbox name an aside name was made from (asideName), or the entry itself. */
export function asideOrigin(entry: string): string {
  const name = entry.slice(HOLD_ASIDE_PREFIX.length + ASIDE_ID_CHARS);
  return name === "" ? entry : name;
}

export async function exists(path: PathLike): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (codeOf(error) === "ENOENT") return false;
    throw error;
  }
}

export async function currentSignature(path: PathLike): Promise<string | undefined> {
  try {
    return signature(await lstat(path, { bigint: true }));
  } catch {
    return undefined;
  }
}
