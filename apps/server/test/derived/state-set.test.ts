// Issue #419: stateSet is the one set() a render recorder writes for a job's
// state, and it names only derived_status and derived_message: a picture's
// preview_status and preview_message are worked out by recomputePreview, so
// no set from stateSet may carry them (the picture recorder does not write
// through stateSet).
import { describe, expect, test } from "vitest";
import { stateSet } from "../../src/derived/kinds.js";

describe("stateSet", () => {
  test("sets derived_status and derived_message and nothing else", () => {
    expect(stateSet("failed", "It broke.")).toEqual({
      derivedStatus: "failed",
      derivedMessage: "It broke.",
    });
  });

  test("clears both with nulls", () => {
    expect(stateSet(null, null)).toEqual({ derivedStatus: null, derivedMessage: null });
  });
});
