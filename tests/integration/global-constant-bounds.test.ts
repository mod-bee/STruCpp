/**
 * Array bounds and STRING lengths written with a VAR_GLOBAL CONSTANT
 * (IEC 61131-3 6.4.4.5.1): the value is known to every declaration that uses
 * it, and a bound without a constant value is an error.
 */

import { describe, it, expect } from "vitest";
import { compile } from "../../src/index.js";

const header = (
  source: string,
  options: Parameters<typeof compile>[1] = {},
): string => {
  const result = compile(source, options);
  expect(result.errors.map((e) => e.message)).toEqual([]);
  return result.headerCode;
};
const errors = (source: string): string[] =>
  compile(source).errors.map((e) => `${e.line}: ${e.message}`);

const DECLARATIONS = `
TYPE
  Row : ARRAY[0..K] OF INT;
  Rec : STRUCT a : ARRAY[0..K-1, 1..2] OF INT; t : STRING[K]; END_STRUCT;
END_TYPE
PROGRAM P
VAR r : Row; s : Rec; v : ARRAY[1..K] OF INT; t : STRING[K]; n : ARRAY[0..1] OF STRING[K]; END_VAR
END_PROGRAM`;

const expectSized = (h: string): void => {
  expect(h).toContain("using ROW = Array1D<IEC_INT, 0, 3>;");
  expect(h).toContain("Array2D<IEC_INT, 0, 2, 1, 2> A");
  expect(h).toContain("IECStringVar<3> T");
  expect(h).toContain("Array1D<IEC_INT, 1, 3> V;");
  expect(h).toContain("Array1D<IECStringVar<3>, 0, 1> N;");
};

describe("global constants in array bounds and string lengths", () => {
  it("top level, before or after their use", () => {
    const constant = "VAR_GLOBAL CONSTANT K : INT := 3; END_VAR";
    expectSized(header(`${constant} ${DECLARATIONS}`));
    expectSized(header(`${DECLARATIONS} ${constant}`));
  });

  it("in a CONFIGURATION, computed from another constant", () => {
    expectSized(
      header(`${DECLARATIONS}
CONFIGURATION C
  VAR_GLOBAL CONSTANT J : INT := 2; K : INT := J + 1; END_VAR
  RESOURCE R ON PLC
    TASK T0(INTERVAL := T#10ms, PRIORITY := 0);
    PROGRAM I WITH T0 : P;
  END_RESOURCE
END_CONFIGURATION`),
    );
  });

  it("in another source, whatever the order", () => {
    expectSized(
      header(DECLARATIONS, {
        additionalSources: [
          {
            fileName: "k.st",
            source: "VAR_GLOBAL CONSTANT K : INT := J; END_VAR",
          },
          {
            fileName: "j.st",
            source: "VAR_GLOBAL CONSTANT J : INT := 3; END_VAR",
          },
        ],
      }),
    );
  });

  it("a constant of the POU hides the global one", () => {
    const h = header(`VAR_GLOBAL CONSTANT K : INT := 3; END_VAR
PROGRAM P VAR CONSTANT K : INT := 7; END_VAR VAR a : ARRAY[1..K] OF INT; END_VAR END_PROGRAM
TYPE R : ARRAY[1..K] OF INT; END_TYPE`);
    expect(h).toContain("Array1D<IEC_INT, 1, 7> A;");
    expect(h).toContain("using R = Array1D<IEC_INT, 1, 3>;");
  });

  it("a build setting sizes an array type and keeps its name in a string length", () => {
    const h = header(
      "TYPE R : ARRAY[0..K] OF INT; END_TYPE PROGRAM P VAR r : R; t : STRING[K]; END_VAR END_PROGRAM",
      { globalConstants: { K: 5 } },
    );
    expect(h).toContain("using R = Array1D<IEC_INT, 0, 5>;");
    expect(h).toContain("IECStringVar<K> T;");
  });

  it("reports a bound without a constant value", () => {
    const message = "An array bound must be an integer constant";
    expect(
      errors("PROGRAM P VAR a : ARRAY[1..ZZ] OF INT; END_VAR END_PROGRAM"),
    ).toEqual([`1: ${message}`]);
    expect(
      errors(
        "PROGRAM P VAR n : INT; a : ARRAY[1..2, 0..n] OF INT; END_VAR END_PROGRAM",
      ),
    ).toEqual([`1: ${message}`]);
    expect(
      errors(
        "TYPE R : ARRAY[0..ZZ] OF INT; END_TYPE PROGRAM P VAR r : R; END_VAR END_PROGRAM",
      ),
    ).toEqual([`1: ${message}`]);
    expect(
      errors(
        "FUNCTION_BLOCK F VAR_IN_OUT a : ARRAY[*] OF INT; END_VAR END_FUNCTION_BLOCK",
      ),
    ).toEqual([]);
  });
});
