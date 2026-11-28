-- Platehouse schema 0018: an estimate says when its plate was moved onto the
-- printer's bed (0.1.2 step 5, #489). Hand-written; every statement is read in
-- review. Never edit it once applied anywhere: a change is a new file.
--
-- - estimates.moved_to_bed: true when the slicer sliced a copy of the plate
--   moved to the middle of the printer's bed (the file itself is never
--   changed). Every estimate made before this reads false.
-- - settings.bed_too_small_requeued: set once, after the upgrade has queued
--   again the plates 0.1.1 refused as too big for the bed, so that it never
--   runs twice.

alter table estimates add column moved_to_bed boolean not null default false;
alter table settings add column bed_too_small_requeued boolean not null default false;
