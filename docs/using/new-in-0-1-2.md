---
description: What changed for people using Platehouse in 0.1.2, with a link to the page that covers each change.
---

# New in 0.1.2

This page points to what changed in 0.1.2 for the people who use and run Platehouse. Every change,
including the fixes, is in the [changelog](../changelog.md).

## Before you upgrade

Upgrade the app and the slicer images together: an older slicer cannot move plates onto the bed.
Plates refused as too big in 0.1.1 are tried once more after the upgrade, once the slicer reports
its sandbox on and has been upgraded to a version that can move plates. That retry covers the
plates OrcaSlicer refused with code -50 on My printers, not every too-big plate; an older slicer
simply delays it until it is upgraded.

If you run the Manyfold importer with `--allow-redirect-host` or `MANYFOLD_ALLOW_REDIRECT_HOSTS` and
your object store is not on port 443, add its port, for example `minio.lan:9000`. A host with no
port now means port 443 only. A loopback, link-local or unspecified address, or a loopback name
such as `localhost` or `localhost.localdomain`, in that list now stops the importer at start-up;
remove it. See [Importing from Manyfold](./importing-from-manyfold.md).

## Changes

- **Plates laid out for a bigger printer.** The slicer now uses OrcaSlicer 2.5.5. Since 2.5.3,
  OrcaSlicer puts a plate whose objects together fit your printer's bed in the middle of it and
  keeps every object. Where OrcaSlicer still refuses such a plate, Platehouse estimates a copy of
  the plate with the objects moved to the middle of the bed, and says so beside the numbers. Your
  file is not changed. See
  [Printers and estimates](./printers-and-estimates.md#plates-laid-out-for-a-bigger-printer).
