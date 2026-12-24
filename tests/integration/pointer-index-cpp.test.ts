/**
 * Index access to pointers (CODESYS "Data Type: POINTER TO"): p[i] is (p + i * SIZEOF(type))^, what lies i of the type
 * pointed to after what p names, as a value and as a target; p + n counts bytes. In both C++ outputs.
 */
import { describe, expect, it } from "vitest";
import { WRITERS, errorsOf, runIn } from "./two-writers.js";

const main = (
  body: string,
) => `TYPE S : STRUCT x : INT; w : WORD; n : ARRAY[0..2] OF INT; END_STRUCT END_TYPE
TYPE Row : ARRAY[0..2] OF INT; END_TYPE
TYPE Colour : (Red, Green, Blue); END_TYPE
TYPE Holder : STRUCT p : POINTER TO S; END_STRUCT END_TYPE
FUNCTION_BLOCK Fb VAR_INPUT x : INT; END_VAR VAR_OUTPUT q : INT; END_VAR
METHOD M : INT M := 2 * x; END_METHOD
PROPERTY P : INT GET P := x; END_GET SET x := P; END_SET END_PROPERTY
q := x + 1; END_FUNCTION_BLOCK
FUNCTION Bump : INT VAR_IN_OUT v : S; END_VAR v.x := v.x + 1; Bump := v.x; END_FUNCTION
FUNCTION Nth : INT VAR_INPUT p : POINTER TO S; k : INT; END_VAR Nth := p[k].x; END_FUNCTION
PROGRAM Main VAR k : INT := 2; a, b, c : INT;
q : ARRAY[0..4] OF S := [(x := 1), (x := 2), (x := 3), (x := 4), (x := 5)]; one : S; pq : POINTER TO S; h : Holder; ps : ARRAY[0..1] OF POINTER TO S;
qi : ARRAY[0..4] OF INT := [10, 20, 30, 40, 50]; pi : POINTER TO INT; dw : DWORD := 16#04030201; py : POINTER TO BYTE;
fs : ARRAY[0..2] OF Fb; pf : POINTER TO Fb; rs : ARRAY[0..2] OF Row; pr : POINTER TO Row; cs : ARRAY[0..2] OF Colour; pc : POINTER TO Colour;
ts : ARRAY[0..2] OF STRING(7) := ['a', 'bc', 'def']; pt : POINTER TO STRING(7); t : STRING(7);
bs : ARRAY[0..7] OF BOOL; pb : POINTER TO BOOL; ws : ARRAY[0..2] OF WORD; pw : POINTER TO WORD; END_VAR
${body} END_PROGRAM`;

describe.each(WRITERS)("p[i] of a POINTER TO (%s)", (w) => {
  it.each([
    [
      "a structure as a value",
      "pq := ADR(q); one := pq[k]; q[0] := pq[k + 1]; a := one.x; b := q[0].x;",
      [3, 4],
    ],
    [
      "a structure as a target",
      "pq := ADR(q); one.x := 9; pq[k] := one; pq[4] := pq[0]; a := q[2].x; b := q[4].x;",
      [9, 1],
    ],
    [
      "its members",
      "pq := ADR(q); a := pq[k].x; pq[1].x := 7; b := q[1].x; pq[1].n[2] := 8; c := q[1].n[2];",
      [3, 7, 8],
    ],
    [
      "a bit of a member",
      "pq := ADR(q); pq[1].w.3 := TRUE; a := WORD_TO_INT(q[1].w); IF pq[1].w.3 THEN b := 1; END_IF",
      [8, 1],
    ],
    ["before what it names", "pq := ADR(q[1]); a := pq[-1].x;", [1]],
    [
      "as an in-out",
      "pq := ADR(q); a := Bump(pq[2]); b := q[2].x; c := Nth(ADR(q), 4);",
      [4, 4, 5],
    ],
    [
      "a pointer in a structure or an array",
      "h.p := ADR(q); a := h.p[3].x; h.p[3] := h.p[0]; b := q[3].x; ps[1] := ADR(q); c := ps[1][2].x;",
      [4, 1, 3],
    ],
    [
      "an address of it",
      "pq := ADR(q); pq := ADR(pq[1]); a := pq^.x; b := pq[1].x;",
      [2, 3],
    ],
    [
      "a block: method, property, call and input",
      "pf := ADR(fs); fs[1].x := 4; a := pf[1].M(); pf[1](x := 6); pf[2].P := 3; b := fs[1].q; c := pf[1].P * 10 + fs[2].x;",
      [8, 7, 63],
    ],
    [
      "an array",
      "pr := ADR(rs); pr[1][2] := 6; a := rs[1][2]; pr[2] := pr[1]; b := rs[2][2]; c := pr[2][2];",
      [6, 6, 6],
    ],
    [
      "an integer",
      "pi := ADR(qi); a := pi[3]; pi[k] := 5; b := qi[2]; pi[1] := pi[1] + 2 * pi[4]; c := qi[1];",
      [40, 5, 120],
    ],
    [
      "a BOOL and a WORD",
      "pb := ADR(bs); pb[3] := TRUE; IF bs[3] AND pb[3] THEN a := 1; END_IF pw := ADR(ws); pw[1] := 16#F0; pw[1].0 := TRUE; b := WORD_TO_INT(ws[1]);",
      [1, 241],
    ],
    [
      "an enumeration",
      "pc := ADR(cs); pc[1] := Blue; IF cs[1] = Blue AND pc[1] = Blue AND pc[0] = Red THEN a := 1; END_IF",
      [1],
    ],
    [
      "a text",
      "pt := ADR(ts); t := pt[2]; a := LEN(t); pt[0] := 'wxyz'; b := LEN(ts[0]); c := LEN(pt[1]);",
      [3, 4, 2],
    ],
    [
      "the bytes of a DWORD",
      "py := ADR(dw); a := BYTE_TO_INT(py[1]); b := BYTE_TO_INT(py[3]);",
      [2, 4],
    ],
    [
      "is (p + i * SIZEOF(type))^",
      "pq := ADR(q) ; pq := pq + 3 * SIZEOF(S); a := pq^.x; pi := ADR(qi); pi := pi + k * SIZEOF(INT); b := pi^ + pi[1]; pt := ADR(ts); pt := pt + SIZEOF(ts[0]); c := LEN(pt^);",
      [4, 70, 2],
    ],
  ])("%s", (_, body, wanted) => {
    expect(
      runIn(w, main(body), ["a", "b", "c"].slice(0, wanted.length)),
    ).toEqual(wanted);
  });

  it("through a null pointer is a fault", () => {
    expect(() => runIn(w, main("a := pq[1].x;"), ["a"])).toThrow();
  });

  it("another type and a second index are refused", () => {
    for (const body of [
      "a := pq[0];",
      "pq[0] := a;",
      "one := pi[0];",
      "a := pi[0, 1];",
    ])
      expect(errorsOf(main(body), w).length, body).toBeGreaterThan(0);
  });
});
