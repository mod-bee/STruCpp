/**
 * IEC 61131-3 6.4.4.10.3: "Applying the REF() operator to a temporary variable
 * (e.g. variables of any VAR_TEMP section and any variables inside functions)
 * is not permitted." A method's variables are temporary like a function's
 * (6.6.5.3, rule 9).
 */
import { describe, expect, it } from "vitest";
import { compile } from "../../src/index.js";

const refused = (src: string): boolean =>
  compile(src).errors.some((e) =>
    /REF\(\) cannot take the temporary variable/.test(e.message),
  );

describe("REF() of a temporary variable", () => {
  it("refuses a VAR_TEMP of a program and of a function block", () => {
    expect(
      refused(`PROGRAM Main VAR r : REF_TO INT; END_VAR VAR_TEMP t : INT; END_VAR
r := REF(t); END_PROGRAM`),
    ).toBe(true);
    expect(
      refused(`FUNCTION_BLOCK FB VAR r : REF_TO INT; END_VAR VAR_TEMP t : INT; END_VAR
r := REF(t); END_FUNCTION_BLOCK`),
    ).toBe(true);
  });

  it("refuses a function's variables, inputs, outputs and result", () => {
    for (const operand of ["i", "a", "o", "F"]) {
      expect(
        refused(`FUNCTION F : INT VAR_INPUT a : INT; END_VAR VAR_OUTPUT o : INT; END_VAR
VAR i : INT; r : REF_TO INT; END_VAR
r := REF(${operand}); F := 0; END_FUNCTION`),
        operand,
      ).toBe(true);
    }
  });

  it("refuses a method's own variables and leaves the block's to it", () => {
    const src = (operand: string): string => `FUNCTION_BLOCK FB
VAR kept : INT; r : REF_TO INT; END_VAR
METHOD M : INT VAR i : INT; END_VAR VAR_INPUT a : INT; END_VAR
r := REF(${operand}); M := 0; END_METHOD
END_FUNCTION_BLOCK`;
    expect(refused(src("i"))).toBe(true);
    expect(refused(src("a"))).toBe(true);
    expect(refused(src("kept"))).toBe(false);
  });

  it("allows a function's in-out, external and static variables, and a dereferenced one", () => {
    const src = `VAR_GLOBAL g : INT; END_VAR
FUNCTION F : INT
VAR_IN_OUT io : INT; END_VAR VAR_EXTERNAL g : INT; END_VAR VAR_STAT s : INT; END_VAR
VAR p : REF_TO INT; r : REF_TO INT; END_VAR
r := REF(io); r := REF(g); r := REF(s); r := REF(p^); F := 0; END_FUNCTION`;
    expect(refused(src)).toBe(false);
  });

  it("allows a program's and a function block's own variables", () => {
    expect(
      refused(
        `PROGRAM Main VAR x : INT; r : REF_TO INT; END_VAR r := REF(x); END_PROGRAM`,
      ),
    ).toBe(false);
  });

  it("refuses one in an initial value as well", () => {
    expect(
      refused(
        `FUNCTION F : INT VAR i : INT; r : REF_TO INT := REF(i); END_VAR F := 0; END_FUNCTION`,
      ),
    ).toBe(true);
  });
});

// CODESYS compiles REF() and ADR() of a function's or method's variable; its
// static analysis flags only the address carried out of the call (SA0021,
// "Transporting the address of a temporary variable").
describe("with CODESYS's rules", () => {
  const warnings = (src: string) => {
    const r = compile(src, { codesys: true });
    expect(r.errors.map((e) => e.message)).toEqual([]);
    return r.warnings.map((w) => w.message).filter((m) => m.includes("SA0021"));
  };

  it("accepts the address kept in another temporary", () => {
    expect(
      warnings(`
FUNCTION F : INT
  VAR x : INT := 4; r : REF_TO INT; END_VAR
  VAR_TEMP t : INT; END_VAR
  r := REF(x); F := r^; r := REF(t);
END_FUNCTION
PROGRAM P VAR n : INT; END_VAR n := F(); END_PROGRAM
`),
    ).toEqual([]);
  });

  it("warns when the address outlives the call: the result, an output, a global", () => {
    expect(
      warnings(`
VAR_GLOBAL g : REF_TO INT; END_VAR
FUNCTION F : POINTER TO UINT
  VAR_EXTERNAL g : REF_TO INT; END_VAR
  VAR_OUTPUT o : REF_TO INT; END_VAR
  VAR uiTemp : UINT; x : INT; END_VAR
  F := ADR(uiTemp);
  o := REF(x);
  g := REF(x);
END_FUNCTION
PROGRAM P VAR p : POINTER TO UINT; END_VAR p := F(); END_PROGRAM
`),
    ).toHaveLength(3);
  });
});
