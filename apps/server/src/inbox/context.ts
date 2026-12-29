// The inbox's shared types: what a pass and a watched file are, and the context
// the watcher's modules take.
// See README.md in this folder for the rules and their reasons.

/**
 * The most names one pass looks at. Every name in the inbox is still listed,
 * so a file past the cut keeps what the watcher knows of it; the first
 * INBOX_PASS_LIMIT by name are looked at, and the rest wait for a pass after
 * those have gone.
 */
export const INBOX_PASS_LIMIT = 10_000;

/** What ingest recorded for a stored file. */
export interface StoredFile {
  size: number;
  sha256: Buffer;
}

/** What one pass did. */
export interface InboxPass {
  /** Files ingest stored, each as a new model. */
  imported: Array<{ name: string; modelId: string; fileId: string }>;
  /** Files moved to failed, with the sentence written beside each. */
  failed: Array<{ name: string; reason: string }>;
  /** True when an outage held back the imports of this pass; the files wait in the inbox. */
  waiting: boolean;
}

export interface Seen {
  signature: string;
  /** When a poll first saw this signature, on the injected clock. */
  since: number;
  /**
   * The file's ctime when a poll first saw this signature: when it reached
   * the inbox. Held so that a later metadata change (chmod, chown, an xattr
   * or ACL write) does not move it while the signature stays the same.
   */
  arrived: Date;
  /** The file's size and SHA-256 while it keeps this signature. */
  hash?: StoredFile;
}

export interface WatcherContext {
  dir: string;
  failedDir: string;
  copyDir: string;
  log: (line: string) => void;
  now: () => number;
  /** Files being watched for the settle window, by name. */
  seen: Map<string, Seen>;
  /** Files not to try again while their signature holds. */
  handled: Map<string, string>;
}
