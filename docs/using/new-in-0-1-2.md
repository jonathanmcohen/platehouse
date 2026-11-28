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

## Changes

- **Plates laid out for a bigger printer.** When a plate's objects sit wholly off your printer's
  bed, Platehouse estimates a copy of the plate with them moved to the middle of the bed, and says
  so beside the numbers. Your file is not changed. See
  [Printers and estimates](./printers-and-estimates.md#plates-laid-out-for-a-bigger-printer).
