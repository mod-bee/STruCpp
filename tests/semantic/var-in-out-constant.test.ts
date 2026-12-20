/**
 * VAR_IN_OUT CONSTANT, as CODESYS and TwinCAT have it ("Input/Output
 * Variables - VAR_IN_OUT, VAR_IN_OUT CONSTANT"): passed by reference and only
 * read. A STRING or WSTRING one takes a variable, a constant or a literal of
 * any length; any other type takes a variable (a constant of an elementary
 * type is replaced by its value, CODESYS "Replace constants"). IEC 61131-3 has
 * no CONSTANT on In_Out_Decls (Annex A), so without `codesys` it is refused.
 *
 * Also a plain VAR_IN_OUT STRING(n) refuses a shorter actual, into which the
 * callee could write n characters (TwinCAT "String variable ... too short for
 * VAR_IN_OUT parameter").
 */

import { describe, expect, it } from "vitest";

import { compile } from "../../src/index.js";

const errors = (src: string, codesys = true): string[] =>
  compile(src, { codesys }).errors.map((e) => e.message);

const LIB = `
TYPE PT : STRUCT v : INT; END_STRUCT END_TYPE
FUNCTION Len2 : DINT
  VAR_IN_OUT CONSTANT s : STRING(4); END_VAR
  Len2 := LEN(s);
END_FUNCTION
FUNCTION Twice : INT
  VAR_IN_OUT CONSTANT k : INT; p : PT; END_VAR
  Twice := k * 2 + p.v;
END_FUNCTION
FUNCTION_BLOCK FB
  VAR_IN_OUT CONSTANT w : WSTRING(2); END_VAR
  VAR_OUTPUT n : DINT; END_VAR
  METHOD M : DINT
    VAR_IN_OUT CONSTANT s : STRING(4); END_VAR
    M := Len2(s);
  END_METHOD
  n := LEN(w);
END_FUNCTION_BLOCK
`;

describe("VAR_IN_OUT CONSTANT", () => {
  it("takes a variable, a constant or a literal STRING / WSTRING of any length", () => {
    expect(
      errors(`${LIB}
PROGRAM Main
  VAR CONSTANT c : STRING(40) := 'longer than four'; cp : PT := (v := 3); END_VAR
  VAR a : STRING(30); w : WSTRING(9); i : INT; r : DINT; t : INT; f : FB; END_VAR
  r := Len2(a);
  r := Len2('a literal longer than four');
  r := Len2(s := c);
  t := Twice(i, cp);
  f(w := "wide");
  f(w := w);
  r := f.M('abcdefgh');
END_PROGRAM`),
    ).toEqual([]);
  });

  it("is passed on to another VAR_IN_OUT CONSTANT, and an input to one", () => {
    expect(
      errors(`
FUNCTION G : INT VAR_IN_OUT CONSTANT k : INT; END_VAR G := k; END_FUNCTION
FUNCTION F : INT
  VAR_IN_OUT CONSTANT k : INT; END_VAR
  VAR_INPUT CONSTANT j : INT; END_VAR
  F := G(k) + G(j);
END_FUNCTION
PROGRAM Main VAR i : INT; END_VAR i := F(i, 2); END_PROGRAM`),
    ).toEqual([]);
  });

  it("is never written", () => {
    expect(
      errors(`
TYPE PT : STRUCT v : INT; END_STRUCT END_TYPE
FUNCTION G : INT VAR_IN_OUT k : INT; END_VAR G := k; END_FUNCTION
FUNCTION F : INT
  VAR_IN_OUT CONSTANT k : INT; p : PT; END_VAR
  k := 1;
  p.v := 2;
  F := G(k);
END_FUNCTION
PROGRAM Main VAR i : INT; p : PT; END_VAR i := F(i, p); END_PROGRAM`),
    ).toEqual([
      "Cannot assign to CONSTANT variable 'K'",
      "Cannot assign to CONSTANT variable 'P'",
      "'K' is CONSTANT and cannot be assigned to in-out 'K' of 'G'",
    ]);
  });

  it("of another type takes a variable only", () => {
    const e = errors(`${LIB}
PROGRAM Main
  VAR CONSTANT c : INT := 3; END_VAR
  VAR i : INT; t : INT; p : PT; END_VAR
  t := Twice(3, p);
  t := Twice(c, p);
  t := Twice(i + 1, p);
END_PROGRAM`);
    expect(e).toEqual([
      expect.stringMatching(
        /^A literal can be passed to VAR_IN_OUT CONSTANT 'K' of 'TWICE' only when it is a STRING or WSTRING/,
      ),
      expect.stringMatching(
        /^'C' is a constant INT, which is replaced by its value where it is used, and cannot be passed to VAR_IN_OUT CONSTANT 'K' of 'TWICE'/,
      ),
      expect.stringMatching(
        /^Only a variable may be passed to VAR_IN_OUT CONSTANT 'K' of 'TWICE'/,
      ),
    ]);
  });

  it("refuses an expression, a literal of the other width and a type that is not converted", () => {
    const e = errors(`${LIB}
PROGRAM Main
  VAR a : STRING(30); w : WSTRING(9); r : DINT; f : FB; END_VAR
  r := Len2(CONCAT(a, 'x'));
  r := Len2("wide");
  r := Len2(w);
  f(w := 'narrow');
END_PROGRAM`);
    expect(e).toEqual([
      expect.stringMatching(
        /^Only a variable, a constant or a literal may be passed to VAR_IN_OUT CONSTANT 'S' of 'LEN2'/,
      ),
      "VAR_IN_OUT CONSTANT 'S' of 'LEN2' is STRING: it takes a '...' STRING literal",
      "'W' is WSTRING but VAR_IN_OUT CONSTANT 'S' of 'LEN2' is STRING — an in-out is not converted",
      `VAR_IN_OUT CONSTANT 'W' of 'F' is WSTRING: it takes a "..." WSTRING literal`,
    ]);
  });

  it("has no initial value", () => {
    expect(
      errors(`
FUNCTION F : DINT VAR_IN_OUT CONSTANT s : STRING := 'a'; END_VAR F := LEN(s); END_FUNCTION
PROGRAM Main VAR i : DINT; s : STRING; END_VAR i := F(s); END_PROGRAM`),
    ).toEqual([
      "VAR_IN_OUT 'S' cannot have an initial value — the caller supplies the variable",
    ]);
  });

  it("is refused without CODESYS (IEC 61131-3 has none)", () => {
    expect(
      errors(
        `
FUNCTION F : DINT VAR_IN_OUT CONSTANT s : STRING; END_VAR F := LEN(s); END_FUNCTION
PROGRAM Main VAR i : DINT; s : STRING; END_VAR i := F(s); END_PROGRAM`,
        false,
      ),
    ).toContain(
      "VAR_IN_OUT cannot be CONSTANT (IEC 61131-3; VAR_IN_OUT CONSTANT is a CODESYS extension)",
    );
  });
});

describe("a VAR_IN_OUT STRING(n) refuses a shorter actual", () => {
  it("variable, element, member, alias, wide, block and method", () => {
    const e = errors(`
TYPE S10 : STRING(10); END_TYPE
TYPE R : STRUCT t : STRING(10); END_STRUCT END_TYPE
FUNCTION F : INT VAR_IN_OUT s : STRING(16); END_VAR F := 0; END_FUNCTION
FUNCTION W : INT VAR_IN_OUT s : WSTRING(16); END_VAR W := 0; END_FUNCTION
FUNCTION_BLOCK B
  VAR_IN_OUT s : STRING(16); END_VAR
  METHOD M : INT VAR_IN_OUT s : STRING(16); END_VAR M := 0; END_METHOD
END_FUNCTION_BLOCK
PROGRAM Main
  VAR a : STRING(10); arr : ARRAY[0..1] OF STRING(10); r : R; al : S10; ws : WSTRING(4); b : B; i : INT; END_VAR
  i := F(a);
  i := F(arr[1]);
  i := F(r.t);
  i := F(al);
  i := W(ws);
  b(s := a);
  i := b.M(a);
END_PROGRAM`);
    expect(e).toEqual([
      "'A' is STRING(10), too short for in-out 'S' of 'F', a STRING(16) — the callee may write 16 characters into it",
      "'ARR[...]' is STRING(10), too short for in-out 'S' of 'F', a STRING(16) — the callee may write 16 characters into it",
      "'R.T' is STRING(10), too short for in-out 'S' of 'F', a STRING(16) — the callee may write 16 characters into it",
      "'AL' is STRING(10), too short for in-out 'S' of 'F', a STRING(16) — the callee may write 16 characters into it",
      "'WS' is WSTRING(4), too short for in-out 'S' of 'W', a WSTRING(16) — the callee may write 16 characters into it",
      "'A' is STRING(10), too short for in-out 'S' of 'B', a STRING(16) — the callee may write 16 characters into it",
      "'A' is STRING(10), too short for in-out 'S' of 'B.M', a STRING(16) — the callee may write 16 characters into it",
    ]);
  });

  it("takes one as long or longer, and the default 254", () => {
    expect(
      errors(`
FUNCTION F : INT VAR_IN_OUT s : STRING(16); END_VAR F := 0; END_FUNCTION
PROGRAM Main VAR a : STRING(16); b : STRING(30); c : STRING; i : INT; END_VAR
  i := F(a); i := F(b); i := F(c);
END_PROGRAM`),
    ).toEqual([]);
  });
});
