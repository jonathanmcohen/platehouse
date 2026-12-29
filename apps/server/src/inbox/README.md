Modules in this folder, in the order a pass reaches them (watch.ts is the entry and
composes the rest):

- errors.ts: how an error's code, fault and text are read, and how a message becomes one sentence.
- reasons.ts: the failed folder's names, the reason texts and their codes, the holding-folder names, the size limit and the strike count.
- names.ts: the names the inbox ignores, shows and shortens, and the signature that tells one file from another.
- context.ts: the shared types (a pass, a watched file) and the context the other modules take.
- copy.ts: opening a settled file, checking it against what settled, and copying it out for ingest.
- ids.ts: the file id each import attempt chooses, and earlierImport, which finds an import whose answer was lost.
- probes.ts: the checks that the database, the store and the temp folder answer, under a time limit.
- outage.ts: holding the imports through an outage, backing off between checks and saying so once.
- failed.ts: moving a file to failed with its reason file, and checking a file in a holding folder.
- put-back.ts: putting back what took an imported file's name, only while the name is free.
- holds.ts: settling an imported file in a holding folder, and sweeping the folders a stopped process left.
- watch.ts: createInboxWatcher, the pass, the import and the loop, and the exports the server and the tests use.

The inbox watcher. A supported file placed in
the inbox folder (INBOX_DIR, /data/inbox in the container) becomes a
model with no manual step, through ingestFile (ingest/ingest.ts), each file
a model of its own.

The rules, in the order a file meets them:

- The folder is polled every 5 seconds (POLL_MS), not watched with inotify:
  bind mounts and network copies drop events.
- Dotfiles and names ending in .part, .crdownload or .tmp (any case) are
  ignored, as are folders (failed/ among them), symlinks and anything else
  that is not a regular file. They are never imported and never moved.
  The listing's lstat is not the only check, since a writer can rename a
  symlink over a settled file after it: a settled file is opened once,
  with O_NOFOLLOW, and fstat on the open file must show the regular file
  that settled (the same device, inode, size and mtime). Otherwise nothing
  is read, the file is looked at again from the start, and a symlink there
  is ignored as any symlink is. Everything after reads that open file,
  never the inbox path again: its hash, and a copy in TMP_DIR/inbox-copies
  that ingest reads and that is deleted once ingest is done with it.
- The copy holds no more than the size that settled (the fstat size), so
  bytes appended after the check never reach it and what ingest stores is
  never larger than the size the size limit was checked against. After
  the copy, the copy's size and a fresh fstat must still match what
  settled. A file that grew, shrank or was written to after it settled (a
  stalled copy that resumed, a writer still appending) is not imported on
  that pass and takes no strike: it is looked at again from the start and
  imported as it is once it settles again.
- A file is settled when its size and mtime (and device and inode, so a
  replaced file counts as new) are unchanged across consecutive polls for
  INBOX_SETTLE_SECONDS. The window starts when a poll first sees the
  current size and mtime, never at the mtime itself: a copy that keeps its
  source's mtime (rsync -t, cp -p) would otherwise look settled at once.
  The clock is read for each file as it is looked at, not once per pass,
  so a slow import earlier in a pass does not shorten a later file's window.
- A settled file goes to ingestFile with duplicates "skip" (approved for
  0.1.0 by the maintainer, 2026-11-19): a file whose SHA-256 a live model already
  holds is not imported. Ingest refuses it with DuplicateFile before any
  byte is stored, and it moves to failed as any refusal does (FILE_FAULTS,
  below), only while its name still holds the file ingest read, with a
  reason naming the model that holds it, by name and id. A file in a
  trashed model does not count. The check for an earlier attempt of this
  same copy (findImported, below) comes first, so an import whose answer
  was lost is found as before and never taken for a duplicate of itself.
- A settled file goes to ingestFile. Once it returns, the watcher runs
  onIngested with the stored file, as the ingest queue's worker does
  (jobs/queues.ts), so an inbox file's plates are queued for estimates
  as soon as it is stored, not at the next Orca poll. It runs too
  for an earlier attempt's import found by its id (below), since that
  attempt's answer was lost before it could. A failure there is logged,
  never thrown: the file is stored, and the Orca poll queues what was
  missed. Then the watcher reads
  the size and SHA-256 that ingest recorded for the stored file and hashes
  the open inbox file again; the inbox copy is deleted only when both match
  and its name still holds that same file (an inbox copy is deleted only
  once its upload is verified). A new file put under the name during the import (while
  ingest or onIngested ran: a different device or inode under the name)
  was never imported, so it is left in the inbox untouched and looked at
  from the start as a file of its own; the import that finished stands. If
  the imported file itself changed in the meantime, or the record cannot
  be read, it is moved to failed with a reason that says a model was made,
  so it is neither lost nor imported a second time. A symlink or anything
  else that is not a regular file found under the name then is left alone.
- The delete, and that move to failed, never act by name, since that acts
  on whatever the name holds at that moment, and rsync renames a new file
  over a name. What holds the name is renamed into a new folder of its own
  in the inbox (HOLD_PREFIX, a dot-folder, so on the inbox's filesystem and
  never listed), and deleted there, or moved from there to failed, only
  when it is the open file (the same device and inode). It is deleted only
  while its size and mtime are still those that settled: one written in
  place since the check (O_TRUNC, as Windows Explorer or cp onto an
  existing name do) holds bytes never imported, so it moves to failed
  with CHANGED_REASON instead. When what is held cannot be checked or
  deleted (an lstat, fstat or unlink that throws), it may be the imported
  file, so it moves to failed, never back under the name. When only the
  unlink threw, after it was shown to be the imported file, it gets
  UNREMOVED_REASON (stored, but not removed from the inbox; the unlink runs
  only after an import with nothing wrong); when the lstat or fstat threw,
  it may instead be a
  newer file renamed over the name just before it was held, so it gets
  UNCHECKED_REASON, which does not say it was imported, whatever the
  import's verdict (CHANGED_REASON or UNCONFIRMED_REASON). When the imported
  file (changed, its stored copy
  unconfirmed, or not checkable or deletable) cannot be moved to failed,
  it is not put back under the name, since a link or a copy back moves its ctime and a
  restart would import it again under new ids: it stays in the holding
  folder, logged, the folder renamed to say why (KEPT_HOLD_SUFFIXES), for
  the sweep below, which gives that reason and tries a marked folder at
  every pass, so it moves to failed at the first pass after failed can be
  used. A file put under
  the name after the check is put back under it, never over anything that
  took the name since, and looked at from the start as a new file; when
  another file took the name meanwhile, it moves to failed with
  SWAPPED_REASON instead, and when putting it back fails with an error (a
  full disk, a held file that cannot be read), with PUT_BACK_FAILED_REASON,
  since nothing is known to have taken the name. Putting back never checks
  the name and then writes it, which a writer could slip in between: a
  regular file is hard-linked back, or, where hard links are refused
  (EPERM under fs.protected_hardlinks for a file the watcher does not
  own), copied whole into a file of the watcher's own in the holding
  folder and that hard-linked under the name, so nothing part-written ever
  appears there (a full disk fails the copy in the holding folder). When
  the held file's size or mtime moved during the copy, a writer still has
  it open (an SMB client, say): the copy is not linked, or is taken back
  out by a rename aside inside the holding folder it was made in
  (HOLD_ASIDE_PREFIX; no new folder, so a full disk cannot leave it under
  the name), never deleted by name, and the held file, the inode the
  writer goes on writing, moves to failed with STILL_WRITING_REASON. On a
  filesystem with no hard links at all it is not put back and moves to
  failed with PUT_BACK_FAILED_REASON; a symlink is made again with its
  target; a folder is renamed back, which can replace only an empty
  folder; anything else (a FIFO, a socket) is not put back and moves to
  failed with PUT_BACK_FAILED_REASON. The holding folder is removed after. One a stopped process left
  behind (a crash in that moment) is emptied into failed with HELD_REASON
  at the first pass, or the passes after past INBOX_PASS_LIMIT (one holding an imported file that could not be moved
  to failed, with the reason its name gives), a copy being put back
  (HOLD_COPY_PREFIX) deleted rather than kept, and anything set aside from
  under the name (HOLD_ASIDE_PREFIX) kept under its inbox name; while
  failed is still unusable it stays there, logged. A marked folder (one
  holding an imported file that could not be moved to failed) is tried
  again at every later pass too, and is logged as not moved once, not on
  every pass.
- A file that goes to failed (the rules below) moves to `failed/<name>` (`"<stem> (2)<ext>"`
  and so on when the name is taken) with `<name>.reason.txt` beside it,
  holding one line: a stable code, a colon and a space, then one plain
  sentence, such as "changed: This file changed while ..." (reasonFileText
  and reasonCode below; the maintainer, 2026-11-19). failed/ is made when missing, and refused
  when it is anything but a real folder (a symlink copied in by rsync -a,
  say): nothing moves through it, and each file that would have is logged
  and left in the inbox, as a file that cannot be moved is (below), or,
  for an imported file, left in its holding folder (above).
- The folder is listed as raw bytes, so a name that is not valid UTF-8 (a
  Latin-1 name from an old archive, say) still reaches lstat and the move.
  Ingest takes the file by a string path, which cannot spell such a name,
  so once settled the file moves to failed under its name with each bad
  byte shown as U+FFFD, with a reason that says to rename it.
- A settled file larger than MAX_INBOX_BYTES (the upload limit,
  MAX_UPLOAD_BYTES from uploads/tus.ts: 512 MiB) moves to failed from its
  size alone, before anything is read or uploaded.
- A file goes to failed at once only for a reason that belongs to the
  file: ingest's IngestError with code unsupported_type (its type or
  content), model_not_found or duplicate (FILE_FAULTS), or the watcher's
  own refusals, the size limit and a name that is not UTF-8. Since resumable uploads were added,
  ingest wraps every failure that is not its own in IngestError
  ingest_failed, with the error it met as the cause: a database or
  filesystem fault, or anything else that failed before COMMIT. That says
  the save failed, not that the file is bad, so ingest_failed,
  storage_unavailable, IngestOutcomeUnknown (the commit's outcome is not
  known) and any other error, from any source (the store, the database,
  findImported, anything unexpected), are not the file's fault until shown
  to be. A damaged .3mf is not a failure at all: ingest stores it as a
  model with parse status no_plate_data, like any file over a ceiling. For such an error the
  file stays where it is, the pass stops, and the watcher checks the
  environment once (probes, inboxProbes): the database check reads, then
  in a transaction it rolls back writes a model, a pending blob and a file
  row, the rows every import writes; the store check lists under models/,
  then puts and deletes the store's write-check object, whose key is
  outside models/ so the orphan sweep never sees it; the temp folder check
  writes a 4 KiB file in TMP_DIR/inbox-copies, flushes it and deletes it.
  Each check has PROBE_TIMEOUT_MS (5 s). Logs and reasons quote the error with its
  causes, and two errors are compared by the cause inside ingest's
  wrappers (faultOf), not by the wrapper's code.
  - A copy that cannot be written in TMP_DIR/inbox-copies (TMP_DIR full,
    read-only, unwritable, not a folder or gone: ENOSPC, EROFS, EACCES,
    EPERM, ENOTDIR, ENOENT and the like, from making the folder, creating
    the file, writing or closing it) is the environment's fault, never the
    file's, so it never counts against the file. The checks run: when one
    fails, it is an outage as below. When they all pass (a temp folder with
    room for the check but not the copy), it is still an outage: the file
    and those after it wait, the next try comes BACKOFF_FIRST_MS later,
    doubling with each copy that fails in a row up to BACKOFF_MAX_MS, and
    the first copy that is written ends it, logged. A failure reading the
    inbox file itself is not this: it is handled like any other error.
  - A check fails: it is an outage. It is logged once when it starts, with
    the error, and once when it ends. No file is tried, and so none is
    uploaded, until a check passes. The checks back off: the next comes
    BACKOFF_FIRST_MS (5 s) later, the wait doubles after each failed
    check up to BACKOFF_MAX_MS (5 minutes), and it starts again at 5 s
    after a good pass. A fault in the environment never moves the inbox to
    failed one file at a time, and never uploads a file on every poll.
    Because the checks write, a fault that breaks the writes an import
    makes but not reads (the data disk full, 53100; a write I/O error,
    58030; a bucket that lists but refuses writes) is seen here, as an
    outage, whenever it also fails the checks' own writes.
  - All three checks pass: the error counts against that file. After STRIKES
    (3) such failures in a row while its size, mtime and inode stay the
    same, it moves to failed with a reason quoting the error; a change to
    the file starts its count again. The pass goes on to the next file, so
    one file cannot hold up the inbox. The move of a file on its last
    strike waits for the end of the pass, for the rule below, and happens
    only when the name still holds the file that was struck (the same
    device, inode, size and mtime): a corrected copy or a symlink put there
    in the meantime is not moved, and is looked at again from the start.
    An ingest refusal (FILE_FAULTS) is moved under the same check.
  - All three checks pass, and another file has already failed in this pass
    with the checks passing and the same fault (the same error code, or,
    when neither has a code, the same error name): the fault is taken to be
    one the checks cannot see, not the files'. The checks' writes are
    small and rolled back or deleted, so a fault can still miss them: a
    full disk fails an insert only when the table file must grow, and a
    rolled-back write is not flushed. Neither failure counts against its
    file (the first file's strike is taken back, and it is not moved to
    failed even on what would have been its last), the files stay where
    they are and the pass stops. It is logged once when it starts, with
    both errors, and once when it ends. The checks cannot say when such a
    fault ends, so a try of the files does: the next comes
    BACKOFF_FIRST_MS later and, while each try ends the same way, the wait
    doubles up to BACKOFF_MAX_MS as above. It ends at the first pass that
    leaves no hold armed: one that tries a file without two failing the
    same way, or one with no held file left to try (taken out of the inbox,
    or moved to failed). The hold's memory (unseenTries) is cleared then,
    so a later fault starts a hold of its own, from 5 s and logged. Two
    files that fail with different errors are each taken to be bad on
    their own: each takes its strike and the pass goes on.
  - Two files can each be bad on their own and fail the same way (two
    unreadable files, EACCES; two that break the parser alike), which
    nothing tells from such a fault. So the hold does not last for ever:
    once the wait between tries has reached BACKOFF_MAX_MS, each try
    counts against the files that fail, as when one file fails alone, and
    the pass goes on to the files after them. The tries stay BACKOFF_MAX_MS
    apart while two files still fail the same way, and it is logged once
    when they start to count. So two such files reach failed after
    STRIKES of those tries, and the files after them import at the first.
    A fault the checks cannot see that lasts that long (about 10 minutes of
    held tries, then STRIKES tries 5 minutes apart, about 20 minutes in
    all) moves the files it meets to failed, as does one with only one
    file in the inbox, or files settling far enough apart that no two are
    tried in one pass, which cost each file 3 tries before it moves to
    failed.
- A commit can land with its answer lost when the database connection drops
  (ingest then throws the connection error it met), and the process can
  restart before the file is tried again (a container recreate, a crash, a
  host reboot that stops Postgres mid-commit). So the watcher chooses the
  file row's id itself and passes it to ingest (inboxFileId): UUIDv7-shaped,
  derived from the file's name, size, SHA-256 and the time it reached the
  inbox, so the same copy gets the same id in this process and the next.
  Before every ingest it asks findImported (repos files.findImported), in
  one query, for the rows under every id this copy can have (attempt 0 up
  to MAX_INBOX_IDS). Only an inbox attempt for this copy can have
  written it: an upload of the same name and bytes through the web UI or
  the API (tus) gets a random id, so it never stands in for the inbox copy,
  whenever it came. The arrival time is the file's ctime, which a copy, a
  move or a rename sets, unlike its mtime, and which survives a restart
  because it is on disk. ctime also moves on any metadata change (chmod,
  chown, an xattr or ACL write such as Samba storing a Finder xattr, a
  link-count change), so the watcher takes it when a poll first sees the
  file's size, mtime and inode and keeps that value while they stay the
  same: a metadata change during an outage does not move it. That memory
  is the process's own. After a restart the next process reads the ctime
  afresh, so a metadata change made after a lost answer and before a
  restart can still let the file be imported twice. Birth time is not used
  instead: a move within one filesystem keeps the inode and its birth time
  from before the file reached the inbox, so the same file moved in again
  after an earlier import would get that import's id and be deleted
  without a model of its own. A live row under any of the ids is the
  import, so it is not made twice; the inbox copy is checked and deleted
  as after any import. A row whose model is in the trash or being purged
  (the lost answer's model, trashed before the retry) does not count: a
  purge deletes its stored bytes, so with no live row this copy is
  imported as a model of its own under the lowest id with no row (attempt
  1, 2 and so on, up to MAX_INBOX_IDS). Every id is asked about, not only
  those up to the first with no row, because a purge can delete an
  earlier attempt's row after a later attempt committed with its answer
  lost. The question comes before the upload, so a database that does not
  answer it stops the file before anything reaches the bucket.

No file is retried in a loop and none is dropped without a word. A file that
cannot be moved to failed (or whose inbox copy cannot be deleted after a
verified import) stays in the inbox, is logged, and is not tried again
while its size, mtime and inode stay the same; a new copy under the same
name is a new file. That memory is the process's own, so after a restart
such a file is tried once more. The exception is an imported file that
changed, could not be confirmed, or could not be checked or deleted in its
holding folder, when failed cannot be used: it waits in its holding folder
(above), out of the inbox, the folder renamed with -changed,
-unconfirmed, -unremoved or -unchecked to say why, so a restart never
imports it again, and the sweep moves it to failed with that reason at
the first pass after failed can be used, in this process or the next.

The wiring the server gives the watcher (what main.ts passes to createInboxWatcher) stays in watch.ts, in the comment above createInboxWatcher.
