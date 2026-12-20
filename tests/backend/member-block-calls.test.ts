import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { analyze, compile } from "../../src/index.js";

// IEC 61131-3 Table 11 7: a function block instance as a structure element,
// called through its path (CODESYS, TwinCAT).
const TIMER = {
  fileName: "timer.st",
  source: readFileSync("libs/sources/iec-standard-fb/timer.st", "utf8"),
};
const COOLER = `TYPE Cooler : STRUCT Temp : INT; Cooling : TON := (PT := T#20ms); END_STRUCT; END_TYPE
TYPE Plant : STRUCT c : ARRAY[0..1] OF Cooler; END_STRUCT; END_TYPE
`;

describe("a block that is a member of a structure", () => {
  it("is called as an instance through a path with a subscript", () => {
    const r = compile(
      COOLER +
        "PROGRAM Main VAR p : Plant; r : BOOL; END_VAR p.c[1].Cooling(IN := r); END_PROGRAM",
      { additionalSources: [TIMER] },
    );
    expect(r.success).toBe(true);
    expect(r.cppCode).toMatch(/P\.C\.at\(1\)\.COOLING\.IN = R;/);
    expect(r.cppCode).toMatch(/P\.C\.at\(1\)\.COOLING\(\);/);
  });
  it("a structure nesting one with a block has no layout table either", () => {
    const r = compile(
      COOLER + "PROGRAM Main VAR p : Plant; END_VAR END_PROGRAM",
      { additionalSources: [TIMER] },
    );
    expect(r.success).toBe(true);
    expect(r.cppCode).not.toMatch(/&COOLER__TYPEDESC/);
    expect(r.cppCode).not.toMatch(/PLANT__TYPEDESC =/);
  });
  it("a block's own VAR instance called from outside is refused (6.6.5.10)", () => {
    const errs = analyze(
      "FUNCTION_BLOCK Outer VAR t : Inner; END_VAR END_FUNCTION_BLOCK FUNCTION_BLOCK Inner END_FUNCTION_BLOCK PROGRAM Main VAR o : Outer; END_VAR o.t(); END_PROGRAM",
    ).errors.map((e) => e.message);
    expect(errs.join()).toMatch(/PROTECTED/);
  });
});
