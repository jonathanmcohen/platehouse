// The inbox's error helpers: how an error's code, fault and text are read for the
// retry rules and the log, and how a message becomes one sentence.
// See README.md in this folder for the rules and their reasons.
import { IngestError, IngestOutcomeUnknown } from "../ingest/ingest.js";

// The longest error text the log takes from one error.
export const ERROR_TEXT_MAX = 500;

export function codeOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

// How many causes deep the watcher looks into an error.
export const CAUSE_DEPTH = 4;

/**
 * The error that says what went wrong: the cause inside ingest's wrappers
 * (IngestError ingest_failed and IngestOutcomeUnknown carry the error they
 * met as their cause), or the error itself.
 */
export function faultOf(error: unknown): unknown {
  let fault = error;
  for (let depth = 0; depth < CAUSE_DEPTH; depth += 1) {
    const wrapper =
      (fault instanceof IngestError && fault.code === "ingest_failed") ||
      fault instanceof IngestOutcomeUnknown;
    if (!wrapper || (fault as Error).cause === undefined) return fault;
    fault = (fault as Error).cause;
  }
  return fault;
}

/**
 * Whether two errors look like the same fault: compared by what is inside
 * ingest's wrappers (faultOf), the same code when either has one, otherwise
 * the same error name.
 */
export function sameFault(first: unknown, second: unknown): boolean {
  const a = faultOf(first);
  const b = faultOf(second);
  const code = codeOf(a);
  if (code !== undefined || codeOf(b) !== undefined) return code === codeOf(b);
  const name = (error: unknown) => (error instanceof Error ? error.name : undefined);
  return name(a) === name(b);
}

/**
 * One line of an error and its causes for the log, capped. Whitespace folds
 * to a space; any other control character (C0 or DEL), which an error's
 * text can carry from a file's name, is written as its \u escape, as
 * shownName writes a name, so it cannot reach the log as it is.
 */
export function errorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < CAUSE_DEPTH && current !== undefined; depth += 1) {
    parts.push(
      current instanceof Error
        ? `${current.name}: ${current.message}`
        : `non-error thrown: ${String(current)}`,
    );
    current = current instanceof Error ? current.cause : undefined;
  }
  const text = parts.join(", caused by ");
  let line = "";
  for (const c of text.replace(/\s+/g, " ").trim()) {
    const code = c.charCodeAt(0);
    line += code < 0x20 || code === 0x7f ? `\\u${code.toString(16).padStart(4, "0")}` : c;
  }
  return line.length > ERROR_TEXT_MAX ? `${line.slice(0, ERROR_TEXT_MAX)}...` : line;
}

/** A message as one sentence ending in a full stop. */
export function sentence(message: string): string {
  const text = message.replace(/\s+/g, " ").trim();
  return /[.!?]$/.test(text) ? text : `${text}.`;
}
