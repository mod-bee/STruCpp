/**
 * IEC 61131-3 6.5.3: "Variable-length arrays can only be used as input,
 * output or in-out variables of functions and methods, as in-out variables of
 * function blocks" (6.6.2.2 rule 7 for a function's VAR_INPUT, VAR_OUTPUT and
 * VAR_IN_OUT). 6.6.2.3: "If a variable-length array is used as a parameter,
 * the parameter shall be connected to the static variable." An input is passed
 * by value, and an array whose size the function does not know cannot be
 * copied into it: a VAR_INPUT ARRAY [*] is only read.
 */

import { describe, expect, it } from "vitest";

import { compile } from "../../src/index.js";

const errors = (src: string): string[] =>
  compile(src).errors.map((e) => e.message);
const PLACE =
  /a variable-length array can only be an input, output or in-out variable of a function or method, or an in-out variable of a function block \(IEC 61131-3 6\.5\.3\)/;

describe("where an ARRAY [*] may be declared", () => {
  it("a function's and a method's inputs, outputs and in-outs, a block's in-outs", () => {
    expect(
      errors(`
FUNCTION F : BOOL
  VAR_INPUT a : ARRAY[*] OF INT; END_VAR
  VAR_OUTPUT b : ARRAY[*] OF INT; END_VAR
  VAR_IN_OUT c : ARRAY[*, *] OF INT; END_VAR
END_FUNCTION
FUNCTION_BLOCK B
  VAR_IN_OUT c : ARRAY[*] OF INT; END_VAR
  METHOD M : BOOL
    VAR_INPUT a : ARRAY[*] OF INT; END_VAR
    VAR_OUTPUT b : ARRAY[*] OF INT; END_VAR
  END_METHOD
END_FUNCTION_BLOCK
PROGRAM Main END_PROGRAM`),
    ).toEqual([]);
  });

  it("nowhere else", () => {
    for (const src of [
      "FUNCTION_BLOCK B VAR_INPUT a : ARRAY[*] OF INT; END_VAR END_FUNCTION_BLOCK",
      "FUNCTION_BLOCK B VAR_OUTPUT a : ARRAY[*] OF INT; END_VAR END_FUNCTION_BLOCK",
      "FUNCTION_BLOCK B VAR a : ARRAY[*] OF INT; END_VAR END_FUNCTION_BLOCK",
      "FUNCTION F : INT VAR a : ARRAY[*] OF INT; END_VAR END_FUNCTION",
      "FUNCTION F : INT VAR_TEMP a : ARRAY[*] OF INT; END_VAR END_FUNCTION",
      "VAR_GLOBAL a : ARRAY[*] OF INT; END_VAR",
      "TYPE S : STRUCT a : ARRAY[*] OF INT; END_STRUCT END_TYPE",
    ]) {
      expect(
        errors(`${src}\nPROGRAM Main END_PROGRAM`).some((m) => PLACE.test(m)),
      ).toBe(true);
    }
    expect(
      errors("PROGRAM Main VAR a : ARRAY[*] OF INT; END_VAR END_PROGRAM").some(
        (m) => PLACE.test(m),
      ),
    ).toBe(true);
  });

  it("has no initial value: the caller gives its size and values", () => {
    expect(
      errors(`FUNCTION G : BOOL
  VAR_OUTPUT a : ARRAY[*] OF INT := [1, 2]; END_VAR
END_FUNCTION
PROGRAM Main END_PROGRAM`).some((m) => /has no initial value/.test(m)),
    ).toBe(true);
  });
});

describe("a call of an ARRAY [*] parameter (6.6.2.3)", () => {
  const LIB = `
FUNCTION SumIn : DINT
  VAR_INPUT a : ARRAY[*] OF INT; END_VAR
  SumIn := a[LOWER_BOUND(a, 1)];
END_FUNCTION
FUNCTION Fill : BOOL
  VAR_OUTPUT a : ARRAY[*] OF INT; END_VAR
  a[LOWER_BOUND(a, 1)] := 1;
END_FUNCTION
FUNCTION_BLOCK B
  METHOD M : BOOL
    VAR_OUTPUT o : ARRAY[*] OF INT; END_VAR
  END_METHOD
END_FUNCTION_BLOCK`;
  const call = (vars: string, body: string): string[] =>
    errors(`${LIB}\nPROGRAM Main VAR ${vars} END_VAR ${body} END_PROGRAM`);

  it("connects each to a variable", () => {
    expect(
      call(
        "x, y : ARRAY[0..1] OF INT; s : DINT; b : BOOL; f : B;",
        "s := SumIn(x); s := SumIn(a := x); b := Fill(a => y); b := f.M(o => y);",
      ),
    ).toEqual([]);
  });

  it("refuses one left unconnected, an input's, an output's, a method's", () => {
    expect(call("s : DINT;", "s := SumIn();")).toContain(
      "'SUMIN' leaves ARRAY [*] input 'A' unconnected — a variable-length array parameter shall be connected to a variable (IEC 61131-3 6.6.2.3)",
    );
    expect(call("b : BOOL;", "b := Fill();")[0]).toMatch(
      /leaves ARRAY \[\*\] output 'A' unconnected/,
    );
    expect(call("b : BOOL; f : B;", "b := f.M();")[0]).toMatch(
      /'F\.M' leaves ARRAY \[\*\] output 'O' unconnected/,
    );
  });

  it("refuses an expression", () => {
    expect(call("s : DINT;", "s := SumIn(a := [1, 2]);")[0]).toMatch(
      /connects ARRAY \[\*\] input 'A' to an expression/,
    );
  });
});

describe("a VAR_INPUT ARRAY [*] is only read", () => {
  const fn = (body: string): string[] =>
    errors(`FUNCTION W : DINT
  VAR_INPUT a : ARRAY[*] OF INT; END_VAR
  VAR o : INT; END_VAR
  ${body}
END_FUNCTION
FUNCTION Out : BOOL VAR_OUTPUT q : INT; END_VAR END_FUNCTION
FUNCTION Sink : BOOL VAR_IN_OUT b : ARRAY[*] OF INT; END_VAR END_FUNCTION
PROGRAM Main END_PROGRAM`);

  it("read: fine", () => {
    expect(fn("W := a[0] + a[1]; o := a[0];")).toEqual([]);
  });
  it("no assignment to it or its elements", () => {
    expect(fn("a[0] := 1;")).toEqual([
      "Cannot assign to 'A': a VAR_INPUT ARRAY [*] is the caller's array, which the function only reads (declare it VAR_IN_OUT to change it)",
    ]);
  });
  it("no output into it", () => {
    expect(fn("Out(q => a[0]);")[0]).toMatch(
      /Cannot write an output into 'A': a VAR_INPUT ARRAY \[\*\]/,
    );
  });
  it("not passed to an in-out", () => {
    expect(fn("Sink(a);")[0]).toMatch(
      /'A' is a VAR_INPUT and cannot be assigned to in-out/,
    );
  });
  it("a method's too", () => {
    expect(
      errors(`FUNCTION_BLOCK B
  METHOD M : BOOL
    VAR_INPUT a : ARRAY[*] OF INT; END_VAR
    a[0] := 1;
  END_METHOD
END_FUNCTION_BLOCK
PROGRAM Main END_PROGRAM`)[0],
    ).toMatch(/Cannot assign to 'A': a VAR_INPUT ARRAY \[\*\]/);
  });
});
