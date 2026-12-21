/**
 * Located variables in a flat image of fixed size (CompileOptions.locatedAreas): an address's number is the byte it
 * starts at, and a variable whose bytes go past the end of its area is an error. ModBee's image has %I 64, %Q 64 and
 * %M 128 bytes, so IEC 61131-3 Table 16's own %IW215 does not fit there.
 */
import { describe, expect, it } from "vitest";
import { analyze } from "../../src/index.js";

const AREAS = { I: 64, Q: 64, M: 128 };
const main = (vars: string) => `PROGRAM Main\nVAR ${vars} END_VAR\nEND_PROGRAM\n`;
const messages = (vars: string, externalCodegen = true, locatedAreas: typeof AREAS | null = AREAS): string[] =>
  analyze(main(vars), { externalCodegen, ...(locatedAreas ? { locatedAreas } : {}) }).errors.map((e) => e.message);

describe("located variables in a flat image of fixed size (locatedAreas)", () => {
  it("refuses an address past the end of its area, saying the area's size", () => {
    expect(messages("a AT %IW215 : WORD;")).toEqual(["%IW215 out of range: WORD takes 2 bytes, the %I area 64"]);
    expect(messages("a AT %QB64 : BYTE;")).toEqual(["%QB64 out of range: the %Q area is 64 bytes"]);
    expect(messages("a AT %IX64.0 : BOOL;")).toEqual(["%IX64.0 out of range: the %I area is 64 bytes"]);
    // one level, a bit counted from the area's first byte (Table 16, 9), is named as two levels
    expect(messages("a AT %IX512 : BOOL;")).toEqual(["%IX64.0 out of range: the %I area is 64 bytes"]);
  });

  it("counts every byte of the variable", () => {
    expect(messages("a AT %ID61 : DWORD;")).toEqual(["%ID61 out of range: DWORD takes 4 bytes, the %I area 64"]);
    expect(messages("a AT %MW120 : ARRAY[0..4] OF WORD;")).toEqual([
      "%MW120 out of range: 5 x WORD takes 10 bytes, the %M area 128",
    ]);
    expect(messages("r AT %QB62 : REAL;")).toEqual(["%QB62 out of range: REAL takes 4 bytes, the %Q area 64"]);
  });

  it("takes the last bytes of each area", () => {
    expect(
      messages("a AT %ID60 : DWORD; b AT %QL56 : LWORD; c AT %MW126 : WORD; d AT %IX63.7 : BOOL; e AT %IX511 : BOOL; f AT %MW118 : ARRAY[0..4] OF WORD;"),
    ).toEqual([]);
  });

  it("checks nothing of the kind without the option (the runtime binds the addresses)", () => {
    expect(messages("a AT %IW215 : WORD;", true, null)).toEqual([]);
    expect(messages("a AT %IW215 : WORD;", false, null)).toEqual([]);
  });
});
