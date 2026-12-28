// What PurgeStarted's message says of a model whose marker is set: Empty trash
// may only have marked it, so its files may all still be there.
import { expect, test } from "vitest";
import { PurgeStarted } from "../../src/library/trash.js";

test("PurgeStarted's message names Empty trash and no longer says the files may already be deleted", () => {
  const error = new PurgeStarted("m", new Date("2026-12-03T10:00:00.000Z"));
  expect(error.name).toBe("PurgeStarted");
  expect(error.message).toBe(
    "The trashed model's purge was committed to at 2026-12-03T10:00:00.000Z: Empty trash was confirmed for it, or a purge began and may have deleted some of its files. It cannot be restored; the next purge finishes it.",
  );
  expect(error.message).toContain("Empty trash");
  expect(error.message).not.toContain("may already have deleted its files");
});
