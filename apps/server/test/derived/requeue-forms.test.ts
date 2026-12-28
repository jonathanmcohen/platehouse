// The sentences a refused render or conversion stores and the ones the sandbox
// requeue looks for are written in two places: run.ts picks what is stored,
// and sandboxRequeueForms lists what is found again. These tests hold the two
// together, so a refused file is never left out, and a replacement that was
// not saved over a rendered file is never taken for one.
import { describe, expect, test } from "vitest";
import {
  LEGACY_SANDBOX_OFF_KERNEL,
  PREVIOUS_RENDERS_SENTENCE,
  replaceSandboxMessage,
  sandboxMessage,
  sandboxRequeueForms,
} from "../../src/derived/client.js";

const KINDS = ["scad", "step"] as const;
const REASONS = ["old_kernel", "check_failed"] as const;

describe("the messages the sandbox requeue looks for", () => {
  test("every sentence a sandbox refusal stores is a requeue form", () => {
    for (const kind of KINDS) {
      const forms = sandboxRequeueForms(kind);
      for (const reason of REASONS) {
        const sentence = sandboxMessage(kind, reason);
        expect(forms, `${kind}, ${reason}`).toContain(sentence);
        expect(forms, `${kind}, ${reason}, after the previous-renders sentence`).toContain(
          `${PREVIOUS_RENDERS_SENTENCE[kind]} ${sentence}`,
        );
      }
    }
  });

  test("the replace sentences are not", () => {
    for (const kind of KINDS) {
      const forms = sandboxRequeueForms(kind);
      for (const reason of REASONS) {
        const sentence = replaceSandboxMessage(reason);
        expect(forms, `${kind}, ${reason}`).not.toContain(sentence);
        expect(forms, `${kind}, ${reason}, after the previous-renders sentence`).not.toContain(
          `${PREVIOUS_RENDERS_SENTENCE[kind]} ${sentence}`,
        );
      }
    }
  });

  test("the legacy kernel sentence is still a form", () => {
    for (const kind of KINDS) {
      const forms = sandboxRequeueForms(kind);
      expect(forms, kind).toContain(LEGACY_SANDBOX_OFF_KERNEL[kind]);
      expect(forms, `${kind}, after the previous-renders sentence`).toContain(
        `${PREVIOUS_RENDERS_SENTENCE[kind]} ${LEGACY_SANDBOX_OFF_KERNEL[kind]}`,
      );
    }
  });
});
