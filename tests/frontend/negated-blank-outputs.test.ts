import { describe, expect, it } from "vitest";
import { analyze, compile } from "../../src/index.js";

// IEC 61131-3 Annex A: Param_Assign : ... | ( 'NOT' ? Variable_Name '=>' Variable ),
// Table 19 8b (NOT Q => out) and Figure 10 c (NOT ENO => NO_ERR). CODESYS: the
// right side of '=>' may be blank.
const FB = `FUNCTION_BLOCK C
VAR_INPUT CU : BOOL; END_VAR
VAR_OUTPUT Q : BOOL; CV : INT; END_VAR
Q := CU; CV := CV + 1;
END_FUNCTION_BLOCK
`;
const errors = (src: string): string[] =>
  analyze(FB + src).errors.map((e) => e.message);

describe("negated and blank outputs", () => {
  it("parses NOT Q => out and NOT ENO => v", () => {
    expect(
      errors(
        "PROGRAM Main VAR c : C; r, o, ne : BOOL; w : WORD; END_VAR c(CU := r, NOT Q => o); w := SHL(EN := r, IN := w, N := 1, NOT ENO => ne); END_PROGRAM",
      ),
    ).toEqual([]);
  });
  it("NOT in an input is still the operator", () => {
    expect(
      errors(
        "PROGRAM Main VAR c : C; r : BOOL; END_VAR c(CU := NOT r); END_PROGRAM",
      ),
    ).toEqual([]);
  });
  it("a blank output and a blank input, and refuses a blank unknown one", () => {
    expect(
      errors(
        "PROGRAM Main VAR c : C; END_VAR c(CU := TRUE, Q =>, CV => ); END_PROGRAM",
      ),
    ).toEqual([]);
    expect(
      errors("PROGRAM Main VAR c : C; END_VAR c(CU := ); END_PROGRAM"),
    ).toEqual([]);
    expect(
      errors("PROGRAM Main VAR c : C; END_VAR c(XX := ); END_PROGRAM").length,
    ).toBeGreaterThan(0);
    expect(
      errors("PROGRAM Main VAR c : C; END_VAR c(XX => ); END_PROGRAM").length,
    ).toBeGreaterThan(0);
  });
  it("refuses NOT on an output that is not BOOL", () => {
    expect(
      errors(
        "PROGRAM Main VAR c : C; v : INT; END_VAR c(CU := TRUE, NOT CV => v); END_PROGRAM",
      ).join(),
    ).toMatch(/only a BOOL output is negated/);
  });
  it("generates C++ that negates the output and drops the blank one", () => {
    const r = compile(
      FB +
        "PROGRAM Main VAR c : C; r, o : BOOL; END_VAR c(CU := r, NOT Q => o, CV => ); END_PROGRAM",
    );
    expect(r.success).toBe(true);
    expect(r.cppCode).toMatch(/O = !\(C_?\.Q\);/);
    expect(r.cppCode).not.toMatch(/= C_?\.CV/);
  });
});
