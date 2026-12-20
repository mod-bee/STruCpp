/**
 * IEC 61131-3 6.5.2.2: a VAR_EXTERNAL agrees with its VAR_GLOBAL, a VAR_GLOBAL
 * CONSTANT is used only as VAR_EXTERNAL CONSTANT (Figure 8), and a POU does
 * not modify its VAR_INPUT ("not modifiable within entity", Table 13), which
 * CODESYS compiles (its static analysis flags it, SA0037).
 */
import { describe, expect, it } from "vitest";
import { compile } from "../../src/index.js";

const errorsOf = (src: string, codesys = false): string[] =>
  compile(src, { codesys }).errors.map((e) => e.message);

describe("VAR_EXTERNAL against its VAR_GLOBAL", () => {
  it("accepts the same type, and CONSTANT over a variable", () => {
    expect(
      errorsOf(`
VAR_GLOBAL g : ARRAY[1..3] OF INT; s : STRING(20); END_VAR
VAR_GLOBAL CONSTANT k : INT := 4; END_VAR
FUNCTION F : INT
  VAR_EXTERNAL g : ARRAY[1..3] OF INT; s : STRING(20); END_VAR
  VAR_EXTERNAL CONSTANT k : INT; END_VAR
  F := g[1] + k;
END_FUNCTION
PROGRAM P VAR x : INT; END_VAR x := F(); END_PROGRAM
`),
    ).toEqual([]);
  });

  it("refuses a constant global without CONSTANT, and a type that differs", () => {
    expect(
      errorsOf(`
VAR_GLOBAL CONSTANT k : INT := 4; END_VAR
VAR_GLOBAL r : REAL; s : STRING(20); END_VAR
FUNCTION F : INT
  VAR_EXTERNAL k : INT; r : INT; s : STRING; END_VAR
  F := k;
END_FUNCTION
PROGRAM P VAR x : INT; END_VAR x := F(); END_PROGRAM
`),
    ).toEqual([
      "'k' is a VAR_GLOBAL CONSTANT: declare it VAR_EXTERNAL CONSTANT (IEC 61131-3 6.5.2.2, Figure 8)",
      "The VAR_EXTERNAL 'r' is declared INT, its VAR_GLOBAL REAL: the types shall agree (IEC 61131-3 6.5.2.2)",
      "The VAR_EXTERNAL 's' is declared STRING(254), its VAR_GLOBAL STRING(20): the types shall agree (IEC 61131-3 6.5.2.2)",
    ]);
  });
});

describe("a POU's own VAR_INPUT", () => {
  const src = `
FUNCTION F : INT VAR_INPUT a : INT; END_VAR a := a * 2; F := a; END_FUNCTION
FUNCTION_BLOCK B
  VAR_INPUT i : INT; END_VAR
  VAR_OUTPUT q : INT; END_VAR
  METHOD M : INT M := 0; i := 1; END_METHOD
  i := i + 1; q := i;
END_FUNCTION_BLOCK
PROGRAM P VAR x : INT; b : B; END_VAR x := F(2); b.i := 3; b(); END_PROGRAM
`;
  it("is not written in it: function, block body and method (IEC 61131-3 6.5.2.2)", () => {
    expect(errorsOf(src)).toEqual([
      "Cannot assign to 'A': it is a VAR_INPUT (IEC 61131-3 6.5.2.2)",
      "Cannot assign to 'I': it is a VAR_INPUT (IEC 61131-3 6.5.2.2)",
      "Cannot assign to 'I': it is a VAR_INPUT (IEC 61131-3 6.5.2.2)",
    ]);
  });
  it("is written under CODESYS's rules", () => {
    expect(errorsOf(src, true)).toEqual([]);
  });
});
