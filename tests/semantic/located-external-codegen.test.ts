/**
 * Located variables when another compiler generates the code (externalCodegen).
 *
 * IEC 61131-3 6.5.5.3: a variable declared AT an address may be of any type,
 * "the location of the variable defines the start address of the memory
 * location and does not need to be of equal or bigger size than the given
 * direct representation, i.e. empty memory or overlapping is permitted".
 * STruC++'s own C++ backend binds each located variable to one slot of the
 * size its letter gives, so it refuses a type of another size, overlap, a
 * multi-dimensional array and a located program run twice; those rules belong
 * to that backend and do not apply when the caller generates the code.
 */
import { describe, expect, it } from "vitest";
import { analyze } from "../../src/index.js";

const messages = (src: string, externalCodegen: boolean): string[] =>
  analyze(src, { externalCodegen }).errors.map((e) => e.message);
const main = (vars: string) =>
  `PROGRAM Main\nVAR ${vars} END_VAR\nEND_PROGRAM\n`;

describe("located variables under externalCodegen (IEC 61131-3 6.5.5.3)", () => {
  it("allows a type of another size than the address letter", () => {
    const src = main("r AT %IB12 : REAL; s AT %MB0 : STRING(10);");
    expect(
      messages(src, false).some((m) =>
        m.includes("not compatible with address size"),
      ),
    ).toBe(true);
    expect(messages(src, true)).toEqual([]);
  });
  it("allows a structure and an array at a byte address", () => {
    const src = `TYPE PV : STRUCT a : BYTE; b : INT; END_STRUCT END_TYPE\n${main("p AT %IB20 : PV; a AT %QW6 : ARRAY[0..2] OF INT := [3(1)];")}`;
    expect(messages(src, true)).toEqual([]);
  });
  it("allows a multi-dimensional array at an address", () => {
    expect(
      messages(main("m AT %MB0 : ARRAY[0..1, 0..1] OF BYTE;"), true),
    ).toEqual([]);
  });
  it("allows overlapping and equal addresses", () => {
    const src = main("w AT %MW0 : WORD; b AT %MB1 : BYTE; w2 AT %MW0 : WORD;");
    expect(messages(src, false).length).toBeGreaterThan(0);
    expect(messages(src, true)).toEqual([]);
  });
  it("allows a program with located variables to run twice (both name the same memory)", () => {
    const src = `${main("q AT %QX0.0 : BOOL;")}CONFIGURATION C RESOURCE R ON PLC
TASK T(INTERVAL := T#20ms, PRIORITY := 1);
PROGRAM P1 WITH T : Main; PROGRAM P2 WITH T : Main;
END_RESOURCE END_CONFIGURATION\n`;
    expect(messages(src, false).length).toBeGreaterThan(0);
    expect(messages(src, true)).toEqual([]);
  });
  it("still refuses a bit address on a type other than BOOL", () => {
    expect(messages(main("x AT %QX0.0 : INT;"), true).length).toBeGreaterThan(
      0,
    );
  });
});
