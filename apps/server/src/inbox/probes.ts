// The inbox's environment checks: that the database, the store and the temp folder
// answer, and the time limit each check runs under.
// See README.md in this folder for the rules and their reasons.
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { type Kysely, sql } from "kysely";
import { uuidv7 } from "../db/ids.js";
import type { DB } from "../db/types.js";
import { createRepos } from "../repos/index.js";
import type { BlobStore } from "../storage/s3.js";
import { COPY_DIR, COPY_SUFFIX } from "./copy.js";

/** How long each environment check may take before it counts as failed. */
export const PROBE_TIMEOUT_MS = 5_000;

/** What the temp folder check writes: one 4 KiB block, so a full filesystem refuses it. */
const TMP_CHECK_BYTES = Buffer.alloc(4096);

/**
 * Cheap checks that the database, the store and the temp folder answer; each
 * rejects when it does not.
 */
export interface InboxProbes {
  database(): Promise<unknown>;
  store(): Promise<unknown>;
  /** That TMP_DIR/inbox-copies takes a write, as the copy ingest reads needs. */
  tmpDir(): Promise<unknown>;
}

/** Thrown inside the database check's transaction so that it rolls back. */
class RollBack extends Error {}

/**
 * The checks the server wires in. Each reads and writes, as an import does.
 *
 * The database check reads from files (so a role with no grant fails it),
 * fails when the session is read-only (a standby after a failover, or
 * default_transaction_read_only) or the role may not insert into files, and
 * then, in one transaction it rolls back, inserts a model, a pending blob and
 * a file row: the rows every import writes, through the same repositories.
 * So a fault that breaks writes and not reads fails it whenever it fails
 * those inserts, and nothing is left behind.
 *
 * The store check lists at most one object under models/, where ingest
 * writes, and puts and deletes the store's own write-check object
 * (BlobStore.checkWrite), whose key is outside models/.
 *
 * The temp folder check makes TMP_DIR/inbox-copies when it is missing, as
 * the copy does, then writes TMP_CHECK_BYTES to a new file there, flushes it
 * to disk and deletes it. So a TMP_DIR that is full, read-only, unwritable,
 * not a folder or gone fails it. tmpDir is the same TMP_DIR the watcher is
 * given as its own tmpDir. Like the other checks it cannot see every fault:
 * a temp folder with a little room left takes the check and can still
 * refuse a large copy, which is why a copy that cannot be written is an
 * outage whatever the checks say.
 */
export function inboxProbes(deps: {
  db: Kysely<DB>;
  store: Pick<BlobStore, "listPage" | "checkWrite">;
  tmpDir: string;
}): InboxProbes {
  return {
    async database() {
      const { rows } = await sql<{ ro: string; ins: boolean; found: boolean }>`
        select current_setting('transaction_read_only') as ro,
               has_table_privilege('files', 'INSERT') as ins,
               exists (select 1 from files) as found
      `.execute(deps.db);
      const row = rows[0];
      if (row === undefined) throw new Error("the database check returned no row");
      if (row.ro !== "off") throw new Error("the database is read-only");
      if (!row.ins) throw new Error("the database role may not insert into files");
      try {
        await deps.db.transaction().execute(async (trx) => {
          const repos = createRepos(trx);
          const model = await repos.models.create({ name: "inbox write check" });
          const blobId = uuidv7();
          await repos.blobs.insertPending({
            id: blobId,
            modelId: model.id,
            kind: "source",
            contentType: "model/stl",
            size: 0,
          });
          await repos.files.create({
            modelId: model.id,
            blobId,
            name: "inbox write check.stl",
            originalName: "inbox write check.stl",
            kind: "stl",
            size: 0,
            sha256: Buffer.alloc(32),
          });
          throw new RollBack();
        });
      } catch (error) {
        if (!(error instanceof RollBack)) throw error;
      }
    },
    async store() {
      await deps.store.listPage("models/", { maxKeys: 1 });
      await deps.store.checkWrite();
    },
    async tmpDir() {
      const folder = join(deps.tmpDir, COPY_DIR);
      await mkdir(folder, { recursive: true });
      // Ends in COPY_SUFFIX, so a check cut short is swept with the copies.
      const path = join(folder, `write-check-${uuidv7()}${COPY_SUFFIX}`);
      const handle = await open(path, "wx", 0o600);
      try {
        try {
          await handle.write(TMP_CHECK_BYTES);
          await handle.sync();
        } finally {
          await handle.close();
        }
      } finally {
        await rm(path, { force: true });
      }
    },
  };
}

/** Runs one check, failing it when it takes longer than ms. */
export async function withTimeout(
  check: () => Promise<unknown>,
  what: string,
  ms: number,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`the ${what} check took longer than ${ms} ms`)), ms);
  });
  try {
    await Promise.race([Promise.resolve().then(check), late]);
  } finally {
    clearTimeout(timer);
  }
}
