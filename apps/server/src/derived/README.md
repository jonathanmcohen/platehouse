The modules derived.ts was split into, in the order a job reaches them (derived.ts is the entry and
composes the rest):

- derived.ts: createDerived, the job handlers, and the public exports.
- kinds.ts: the job kinds, the file and column tables, the constants and messages, slicerSendOptions and RECORDER_OF.
- context.ts: createDerivedContext, the repos, the slicer's limits and targets, and the helpers every job body uses.
- picture-recorder.ts: the picture's recorder: recomputePreview and pictureFailure.
- render-recorder.ts: the render's recorder, and the previous-version sentences.
- record.ts: the shared transactions that write a job's outcome (commitOutputs, commitRenderError, commitSlicerError, commitQueueFailed).
- queueing.ts: queueJob, the three renders' entry points, afterUpload and replaceFile.
- check.ts: the render check (checkRenders).
- backfill.ts: the preview backfill and the sandbox requeue.
- run.ts: runJob, which runs one job and waits out a slicer or a store that is down.

OpenSCAD renders and STEP meshes in the app, so STL and STEP files can be
viewed in 3D, and replacing a .scad file renders it again. A .scad file gets an STL and a PNG preview, a STEP file a
GLB mesh, all made by the slicer container (scad.ts, step.ts, client.ts)
and stored as new blobs. Ingest never calls the slicer: once a .scad, STEP
or STL file's row commits, ingest's afterCommit (afterUpload here) sends a
job to the singleton slicer queue (jobs/queues.ts), and runJob does the work there.

Preview pictures for STL and STEP files (issue #316), shown on the library
card and the model page in place of the file-type icon (preview.ts):

- an STL gets a render-stl job, which streams its source to the slicer's
  /v1/stl/png and stores the PNG as render_png. It is a file kind with a
  derived blob like the others: replaceFile, the waits, the retries and
  the render check all apply to it as they do to a .scad.
- a STEP file's convert-step job, once its mesh is stored, queues a
  preview-step job in the same transaction, while derived_status says the
  mesh is ok. That job reads the stored GLB back and sends it as an STL,
  so the STEP file is never converted twice. A preview that fails leaves
  the mesh, its derived_status and the 3D view as they are (issue #380).
- A picture's status is never written by a job (issue #389). Each
  transaction that changes a fact about it (the picture and the source it
  was made from, a failed attempt and its source, a picture job queued or
  finished, the file's source) writes only that fact, then calls
  recomputePreview, which stores what picture.ts's previewState works out
  from all of them: ok for a picture of the current source, pending while
  a picture job for it is live, failed with the newest attempt's reason,
  else none. A replacement that is not saved changes no fact about the
  current source, so it never changes the picture's status.
- A preview picture is only ever of the file's current source. Unlike a
  .scad's STL and PNG, or a STEP file's mesh, it is not kept as "the
  previous version's" when a later render fails (issue #103's rule): the
  card cannot say a picture is of an earlier version, so a render or
  conversion the program rejects deletes the earlier preview, and the card
  shows the icon until a render succeeds (render-recorder.ts's KEPT_ON_FAILURE,
  which has no entry for a picture).
- Files stored before previews existed get one from backfillPreviews, a
  maintenance task that queues one batch at a time. It also queues again
  a preview that failed because the slicer or the store stayed down, or
  its job could not be queued (PREVIEW_RETRIED), so an outage or an old
  slicer image does not leave a file with no picture for good.

The jobs are kinds on the slicer queue (DERIVED_KINDS): the queue's one
worker hands each to its handler from derivedJobHandlers, beside the estimates module's
"slice" handler, so there is never a second worker on that queue.

Retries (shared with the estimate jobs): every job is sent with SLICER_RETRY. When the
slicer answers 409 busy or the connection is lost, runJob throws and
pg-boss runs the job again with backoff; there is no retry loop here. On
the last attempt runJob records slicer_error instead (DERIVED_MESSAGES)
and the job completes, so the file does not wait on a render forever (a
last attempt that dies first is settled by the render check below). The
slicer message is kept for the slicer's own failures: any other error on
the last attempt (a database error, a bug) is rethrown with nothing
recorded, and the render check settles the file. A render or conversion
error is the program's own answer: it is never retried, the source is
kept, and the program's message goes into files.derived_message exactly as
written (after a sentence saying the renders shown are the previous
version's, when they are; see replaceFile below), or, for a preview
picture, into files.preview_failure_message (with its reason code in
preview_failure_reason, which the backfill retries by), from which recomputePreview
fills preview_message. It is text, for the page to show as text, never
HTML.

A slicer that cannot render right now uses no retry (SlicerDown): one
that takes no connection at all (stopped, restarting or being re-pulled,
so it never saw the file), or one that answers 404 because its image is
older than this app and lacks the route. Neither says anything about the
file, so the job records nothing: it sends the same job again to start
after a wait (retryDelay doubled on each wait, at most
SLICER_DOWN_MAX_WAIT_SECONDS) and completes. The file stays 'pending', a
replacement keeps the previous version until it renders, and the new job
keeps the retries the old one had left, so a file that crashes the slicer
(a connection lost mid-render) still runs out of retries and cannot loop
through the restarts it causes. The wait has a limit, SLICER_DOWN_LIMIT_MS
(2 hours), counted from the job's first SlicerDown answer. The deadline
travels in the job's data (waitDeadline), so it holds across a restart.
The first SlicerDown answer after it ends the render as any other final
failure does: the file is marked failed with DERIVED_MESSAGES.slicerDown
(replaceSlicerDown for a replacement, whose staged source is discarded
and whose previous version is kept), no job is sent, and no retry is
used. The job reads the deadline only when it runs, so the render ends on
its first run after the deadline: one wait (at most 15 minutes) past it
when the slicer queue is otherwise empty, and later when other jobs are
queued ahead of it, since the queue runs one job at a time. A slicer whose
sandbox is off (SandboxOff) is not waited for: the job ends at once, with no
retry. A refused first render stores the sandbox sentence, and
requeueSandboxOff queues it again once the slicer says the sandbox is on (a
STEP conversion also when the slicer allows it without the sandbox). A
refused replacement is dropped and never queued again. When the file's
current source has a render of its own, the file keeps it and stores the
replace sentence, which is not queued again. When it has none, the file
stores the sandbox sentence, so its current source is queued again the same
way (issue #516).

A store that cannot be reached (StoreUnavailable, reading the source or
storing the renders) is handled the same way, as the estimate jobs handle it: it
says nothing about the file or the slicer, so the job uses no retry and
waits for the store, on the same waits and the same deadline. Past the
deadline the file is marked failed with DERIVED_MESSAGES.storeDown
(replaceStoreDown for a replacement), never with a message that blames
the slicer.

A store that answers and refuses (StoreError: an HTTP 500, AccessDenied,
NoSuchBucket, a body that failed with no network code) or a source object
that is gone (BlobNotFound) is not an outage and not the slicer's doing
either (issue #102), wherever it comes from: reading the source, a STEP
body sent to the slicer, or storing the renders. The file is marked failed
with DERIVED_MESSAGES.storeRefused (replaceStoreRefused for a replacement,
whose staged source is discarded and whose previous version is kept). A
5xx, a failure with no HTTP status, or a throttled or timed-out request
(408, 429, SlowDown, RequestTimeout) may pass, so it is left to pg-boss's
retries and recorded on the last attempt; any other 4xx refusal or a
missing object will not pass on a retry, so it is recorded on the attempt
that meets it.

Replacing a file (replaceFile) stores the new source as a blob of its own,
next to the file's current one, and queues a job for it. The staged
source's row, the file marked pending, and its job are written in one
transaction, so a crash while staging cannot leave a staged row, or a file
pending, with no job. Only when that job has stored the new renders does
one transaction point the file at the new source and renders and delete
the old rows; the old objects are deleted after that commit. So a failure
at any point before it (a store outage, a slicer that stays away) leaves
the previous version whole: its source, its renders and its rows.

A replacement that OpenSCAD or the STEP converter rejects itself is the
exception (the maintainer, issue #103): it is the file the user uploaded, so it becomes
the file's source as uploaded and the file shows the program's message.
The previous version's STL and PNG, or GLB, stay attached until a later
render succeeds, which replaces and deletes them as any render does; only
the old source is deleted, its row in the transaction that makes the
replacement the source and its object after that commit. The kept renders
are marked as the previous version's with the existing columns, so no
migration: the message starts with DERIVED_MESSAGES.previousRendersScad
or previousRendersStep, and each derived blob row's created_at is set to
its source blob row's created_at when it is stored, not the time it was
written, so a derived row with a created_at older than the file's source
row was rendered from an earlier source. The write time could not say
that: a render of the old source can commit after a replacement was
staged, and its rows would then look newer than the replacement's. When
the replacement itself is rejected, every render still attached is the
previous version's, since a render of the replacement can only be
attached by the swap that makes it the source. A
slicer that stays down, a store that stays down or refuses, or a slicer
error is not the file's doing, so for those the replacement is still
discarded and the previous version kept, as above. An object left with
no row by a crash between steps
is removed by the orphan sweep (ingest/orphans.ts). A replacement over the
renderer's limit (a .scad over 1 MiB, a STEP file over 256 MiB) is
refused by replaceFile before anything is stored, since it could never
render.

Until a render succeeds, every later message for that file keeps saying
the renders shown are the previous version's (issue #104): a final
failure that is the slicer's or the store's, for a render of the rejected
source or for a further replacement, a render that could not be queued
(queueFailed), and a render the render check finds dead, all put the
sentence (previousRendersScad or previousRendersStep
without its "said:" lead-in, PREVIOUS_RENDERS_SENTENCE) before their own
message whenever an attached render is older than the file's source. A
file that is pending meanwhile (a render queued again, a further
replacement, or a job that settled while a newer replacement is queued)
carries the sentence alone as its message, rather than none (issue #146).

The render check (checkRenders, issues #90 and #91) repairs what a job or
an upload that died part way leaves behind. It is a maintenance-queue job
(CHECK_RENDERS_CRON, every 15 minutes; main.ts registers the schedule),
and it acts only on rows written more than RENDER_CHECK_GRACE_MS ago,
twice pg-boss's default 15-minute job expiry, and longer than a STEP
conversion's own (CONVERT_EXPIRE_SECONDS, 1050 s). Each step re-checks,
holding the row's lock, that no queued or active job owns what it changes:

- If the database fails right after ingest commits, afterUpload cannot
  queue the job or record queueFailed, and the .scad or STEP file is left
  with derived_status null and no job. The check queues it.
- If a job's last attempt ends before it records its outcome (the process
  dies, pg-boss expires the job, or commitSlicerError's transaction fails
  during a Postgres restart), pg-boss marks the job failed and the file
  stays 'pending'. The check marks it failed ("The render did not
  finish.") and does not queue it again, so a file that kills the slicer
  cannot loop.
- For a replacement in that case, the staged source's row (kind 'source',
  state 'stored') and its object are left with no file pointing at them,
  and the orphan sweep skips an object that has a row. The check deletes
  them, object first, then row, so a run that fails part way is finished
  by the next one.
- A preview picture can be left 'pending' with no job behind it: one
  committed while a newer replacement was queued, whose conversion then
  died, or a preview job that found the file changed under it and did
  nothing. With no job of the file queued or running, the check settles
  it: 'ok' when the picture is of the file's current source, else none,
  for the preview backfill to queue again. A replacement's conversion
  that ends with a final failure (commitSlicerError) settles it at once.

derived_status is 'pending' while a .scad's render or a STEP file's mesh
conversion is queued or running, then 'ok' or 'failed'; it stays null for
a .3mf and an STL, which have neither. preview_status (migration 0012,
issue #380) is the same for an STL's or STEP file's preview picture, and
null until one is queued. No job writes it: the preview kinds write only
the fact columns, and recomputePreview works preview_status out from them
(in picture-recorder.ts), so derived_status, which the public API answers as
derivedStatus, keeps its 0.1.0 meaning: a STEP file whose mesh is stored
is 'ok' whatever becomes of its picture. A job that finishes while a newer
replacement of the file is still queued leaves its status 'pending'
(newerQueued), so the file never reads as done, or as failed, before its
last upload has rendered.
