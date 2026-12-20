/**
 * The element access specifier of IEC 61131-3 6.9.2 (Table 64, Figure 29): a
 * function, function block, class, interface, program or type declared
 * INTERNAL (written after its keyword, `FUNCTION INTERNAL f`) is reachable only
 * within its own namespace; PUBLIC, the default, may be written too. In a
 * NAMESPACE INTERNAL its members are reachable from one level above, an
 * INTERNAL member from its own namespace only. Also: an interface method may
 * be named Get or Set, as a method body may.
 */

import { describe, expect, it } from "vitest";
import { analyze, parse } from "../../src/index.js";

const errors = (source: string): string[] =>
  analyze(source).errors.map((e) => e.message);

const LIB = `
NAMESPACE N
  FUNCTION PUBLIC pubF : INT pubF := 1; END_FUNCTION
  FUNCTION INTERNAL intF : INT intF := 2; END_FUNCTION
  FUNCTION_BLOCK INTERNAL IntFB VAR_OUTPUT q : INT; END_VAR q := 3; END_FUNCTION_BLOCK
  CLASS INTERNAL IntC METHOD m : INT m := 4; END_METHOD END_CLASS
  INTERFACE INTERNAL IInt METHOD Get : INT END_METHOD END_INTERFACE
  PROGRAM INTERNAL IntP VAR_OUTPUT o : INT; END_VAR o := 5; END_PROGRAM
  TYPE INTERNAL IntT : INT (0..9); END_TYPE
  FUNCTION inside : INT
    VAR f : IntFB; c : IntC; t : IntT := 6; END_VAR
    f();
    inside := intF() + f.q + c.m() + t;
  END_FUNCTION
  NAMESPACE INTERNAL Sub
    FUNCTION subF : INT subF := 7; END_FUNCTION
    FUNCTION INTERNAL subI : INT subI := 8; END_FUNCTION
    FUNCTION own : INT own := subI(); END_FUNCTION
  END_NAMESPACE
  FUNCTION above : INT above := Sub.subF() + Sub.own(); END_FUNCTION
END_NAMESPACE
`;

describe("the element access specifier (IEC 61131-3 6.9.2)", () => {
  it("parses after each element keyword and is reachable inside its namespace", () => {
    const { errors: parseErrors } = parse(LIB);
    expect(parseErrors).toEqual([]);
    expect(
      errors(
        `${LIB}PROGRAM P VAR x : INT; END_VAR x := N.pubF() + N.inside() + N.above(); END_PROGRAM`,
      ),
    ).toEqual([]);
  });

  it.each([
    ["x := N.intF();", "", "'N.intF' is INTERNAL to its namespace"],
    ["", "f : N.IntFB;", "'N.IntFB' is INTERNAL to its namespace"],
    ["", "c : N.IntC;", "'N.IntC' is INTERNAL to its namespace"],
    ["", "i : N.IInt;", "'N.IInt' is INTERNAL to its namespace"],
    ["", "t : N.IntT;", "'N.IntT' is INTERNAL to its namespace"],
    ["x := N.Sub.subF();", "", "'N.Sub.subF' is INTERNAL to its namespace"],
  ])("refuses %s%s from outside", (body, decl, message) => {
    expect(
      errors(
        `${LIB}PROGRAM P VAR x : INT; ${decl} END_VAR ${body} END_PROGRAM`,
      ),
    ).toEqual([message]);
  });

  it("refuses an INTERNAL program as the type of a configuration's program instance", () => {
    expect(
      errors(
        `${LIB}CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1); PROGRAM i WITH T : N.IntP; END_RESOURCE END_CONFIGURATION`,
      ),
    ).toEqual(["'N.IntP' is INTERNAL to its namespace"]);
  });

  it("an INTERNAL member of an INTERNAL namespace: not even from one level above", () => {
    expect(
      errors(
        LIB.replace(
          "above := Sub.subF() + Sub.own();",
          "above := Sub.subI();",
        ) + "PROGRAM P END_PROGRAM",
      ),
    ).toEqual(["'N.Sub.subI' is INTERNAL to its namespace"]);
  });
});

describe("an interface method named Get or Set", () => {
  it("parses, and a block implements it", () => {
    const source = `
INTERFACE I METHOD Get : INT END_METHOD METHOD Set VAR_INPUT v : INT; END_VAR END_METHOD END_INTERFACE
FUNCTION_BLOCK B IMPLEMENTS I
  VAR s : INT; END_VAR
  METHOD Get : INT Get := s; END_METHOD
  METHOD Set VAR_INPUT v : INT; END_VAR s := v; END_METHOD
END_FUNCTION_BLOCK
PROGRAM P VAR b : B; i : I; x : INT; END_VAR i := b; i.Set(v := 3); x := i.Get(); END_PROGRAM`;
    const { ast, errors: parseErrors } = parse(source);
    expect(parseErrors).toEqual([]);
    expect(ast?.interfaces[0]?.methods.map((m) => m.declaredName)).toEqual([
      "Get",
      "Set",
    ]);
    expect(errors(source)).toEqual([]);
  });
});
