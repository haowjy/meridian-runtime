import { describe, expect, it } from "vitest";
import { splitOversizedText } from "./split-oversized-text.js";

describe("splitOversizedText", () => {
  it("splits along newline boundaries near the limit without losing characters", () => {
    const input = "alpha line\nbeta line\ngamma line\ndelta line";
    const pieces = splitOversizedText(input, (piece) => piece.length <= 22);
    expect(pieces.join("")).toBe(input);
    expect(pieces.every((piece) => piece.length <= 22)).toBe(true);
    expect(pieces[0]).toBe("alpha line\nbeta line\n");
  });

  it("never splits a UTF-16 surrogate pair", () => {
    const input = "😀".repeat(5);
    const pieces = splitOversizedText(input, (piece) => piece.length <= 3);
    expect(pieces.join("")).toBe(input);
    for (const piece of pieces) {
      expect(piece.length % 2).toBe(0);
    }
  });

  it("returns the remainder intact when even one character does not fit", () => {
    expect(splitOversizedText("abc", () => false)).toEqual(["abc"]);
  });
});
