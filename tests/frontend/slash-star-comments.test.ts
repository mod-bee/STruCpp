import { describe, expect, it } from "vitest";
import { analyze, compile } from "../../src/index.js";

// IEC 61131-3 6.1.5, Table 3: (* *) and slash-star comments, each nested by
// its own pair only; // means nothing inside either; none inside a string.
const errors = (src: string): string[] =>
  analyze(src).errors.map((e) => e.message);

describe("slash-star comments (Table 3 2b, 3b)", () => {
  it("one line, several lines, nested by their own pair", () => {
    expect(
      errors(
        "PROGRAM Main VAR a : INT; END_VAR /* c */ a := 1; /* a /* b */ c */\n/*\n x\n*/ a := a + 1; END_PROGRAM",
      ),
    ).toEqual([]);
  });
  it("a (* inside one, a slash-star inside (* *), and // inside either mean nothing", () => {
    expect(
      errors(
        "PROGRAM Main VAR a : INT; END_VAR /* (* */ a := 1; (* /* *) a := 2; /* // */ a := 3; END_PROGRAM",
      ),
    ).toEqual([]);
  });
  it("keeps the case of the code after it", () => {
    const r = compile(
      "PROGRAM Main VAR a : INT; END_VAR /* (* */ a := 1; END_PROGRAM",
    );
    expect(r.success).toBe(true);
  });
  it("an unclosed one is an error, and none starts inside a string", () => {
    expect(
      errors("PROGRAM Main VAR a : INT; END_VAR /* /* */ a := 1; END_PROGRAM"),
    ).toContain("Unclosed block comment");
    expect(
      errors("PROGRAM Main VAR s : STRING := '/* x'; END_VAR s := '*/'; END_PROGRAM"),
    ).toEqual([]);
  });
});
