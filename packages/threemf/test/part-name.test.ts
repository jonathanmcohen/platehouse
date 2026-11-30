// Issue #492: the name a 3MF part is compared by, the way the Open Packaging
// Conventions compare part names: percent-decoded as UTF-8, then ASCII
// letters compared without case. A name that cannot be a part name (not
// UTF-8, a broken or forbidden escape) has none, and never throws.
import { describe, expect, it } from "vitest";
import { canonicalPartName } from "../src/archive.js";

const bytes = (text: string): Uint8Array => Buffer.from(text, "utf8");

describe("canonicalPartName", () => {
  it("lowercases ASCII letters", () => {
    expect(canonicalPartName(bytes("3D/Objects/Part.model"))).toBe("3d/objects/part.model");
  });

  it.each(["%C3%A9", "%c3%a9"])("decodes %s as UTF-8 to é", (escaped) => {
    expect(canonicalPartName(bytes(escaped))).toBe("é");
  });

  it("decodes an escaped ASCII letter and lowercases it", () => {
    expect(canonicalPartName(bytes("%50art"))).toBe("part");
  });

  it("keeps a raw UTF-8 É as it is: only ASCII letters are folded", () => {
    expect(canonicalPartName(bytes("É"))).toBe("É");
  });

  it("keeps an escaped É as it is", () => {
    expect(canonicalPartName(bytes("%C3%89"))).toBe("É");
  });

  it.each([
    ["an escaped slash", "a%2Fb"],
    ["an escaped slash in lowercase hex", "a%2fb"],
    ["an escaped backslash", "a%5Cb"],
    ["an escaped NUL", "a%00b"],
    ["an escaped byte that is not UTF-8", "a%FFb"],
    ["a lone percent sign", "a%"],
    ["a percent sign and one hex digit", "a%4"],
    ["a percent sign and a letter that is not hex", "a%G1"],
  ])("has no name for %s", (_label, name) => {
    expect(canonicalPartName(bytes(name))).toBeNull();
  });

  it("has no name for raw bytes that are not UTF-8", () => {
    expect(canonicalPartName(Uint8Array.from([0x82]))).toBeNull();
  });

  it("has no name for a raw lead byte that an escape would complete", () => {
    // 0xC3 then %A9 decodes to valid UTF-8 (é), but the raw name was not UTF-8.
    expect(canonicalPartName(Uint8Array.from([0xc3, 0x25, 0x41, 0x39]))).toBeNull();
  });

  it("has an empty name for no bytes", () => {
    expect(canonicalPartName(new Uint8Array(0))).toBe("");
  });
});
