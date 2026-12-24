/**
 * Properties of STRING, STRUCT and ARRAY types (CODESYS "Object: Property"; IEC 61131-3 has none): read and written as
 * a variable of the type, on an instance, through an interface, a pointer and THIS, in both C++ outputs.
 */
import { describe, expect, it } from "vitest";
import { WRITERS, errorsOf, runIn } from "./two-writers.js";

const B = `
TYPE S : STRUCT a : INT; b : ARRAY[0..2] OF INT; t : STRING(8); END_STRUCT END_TYPE
TYPE A3 : ARRAY[0..2] OF INT; END_TYPE
INTERFACE I_B
PROPERTY N : STRING(20) GET END_GET SET END_SET END_PROPERTY
PROPERTY P : S GET END_GET SET END_SET END_PROPERTY
PROPERTY L : A3 GET END_GET END_PROPERTY
END_INTERFACE
FUNCTION_BLOCK B IMPLEMENTS I_B
VAR x : STRING(20) := 'abc'; v : S := (a := 5, b := [1, 2, 3], t := 'xy'); gets, sets : DINT; END_VAR
VAR_OUTPUT seen : DINT; END_VAR
PROPERTY PUBLIC N : STRING(20) GET N := x; gets := gets + 1; END_GET SET x := N; sets := sets + 1; END_SET END_PROPERTY
PROPERTY PUBLIC P : S GET P := v; gets := gets + 1; END_GET SET v := P; sets := sets + 1; END_SET END_PROPERTY
PROPERTY PUBLIC K : DINT GET K := seen; END_GET SET seen := K; END_SET END_PROPERTY
PROPERTY PUBLIC L : A3 GET L[0] := v.b[2]; L[2] := v.b[0]; END_GET END_PROPERTY
METHOD PUBLIC Own : DINT THIS^.N := 'own!'; Own := LEN(THIS^.N) + THIS^.P.a; END_METHOD
METHOD PUBLIC Calls : DINT Calls := gets * 100 + sets; END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK D EXTENDS B
PROPERTY PUBLIC N : STRING(20) GET N := 'derived'; END_GET END_PROPERTY
END_FUNCTION_BLOCK
FUNCTION Sum : INT VAR_INPUT s : S; END_VAR Sum := s.a + s.b[0] + s.b[1] + s.b[2]; END_FUNCTION
FUNCTION Size : INT VAR_INPUT s : STRING(20); END_VAR Size := LEN(s); END_FUNCTION
FUNCTION_BLOCK Take VAR_INPUT s : S; n : STRING(20); END_VAR VAR_OUTPUT r : INT; END_VAR r := s.a * 10 + LEN(n); END_FUNCTION_BLOCK
FUNCTION_BLOCK Give VAR_OUTPUT s : S := (a := 3); n : STRING(20) := 'give'; k : DINT := 7; END_VAR END_FUNCTION_BLOCK
FUNCTION InOut : INT VAR_IN_OUT s : S; END_VAR VAR_OUTPUT o : DINT; END_VAR END_FUNCTION`;
const main = (vars: string, body: string) =>
  `${B}\nPROGRAM Main VAR c : B; d : D; i : I_B; p : POINTER TO B; r, q, w : DINT; ${vars} END_VAR ${body} END_PROGRAM`;

const ROWS: [string, string, string, number[]][] = [
  ["declared only", "", "r := 1;", [1]],
  [
    "a STRING read",
    "t : STRING(20);",
    "t := c.N; r := LEN(t); IF t = 'abc' THEN q := 1; END_IF;",
    [3, 1],
  ],
  ["a structure read", "s : S;", "s := c.P; r := s.a; q := s.b[1];", [5, 2]],
  ["an array read", "a : A3;", "a := c.L; r := a[0]; q := a[2];", [3, 1]],
  [
    "a STRING written",
    "",
    "c.N := 'hello'; r := LEN(c.N); q := c.Calls();",
    [5, 101],
  ],
  [
    "a structure written",
    "s : S;",
    "s.a := 9; s.b[2] := 4; c.P := s; r := c.P.a; q := c.P.b[2]; w := c.Calls();",
    [9, 4, 201],
  ],
  [
    "a value of one property into another",
    "e : B;",
    "c.N := 'four'; e.N := c.N; r := LEN(e.N); s2 := c.P; s2.a := 7; c.P := s2; e.P := c.P; q := Sum(e.P);".replaceAll(
      "s2",
      "k",
    ),
    [4, 13],
  ],
  [
    "a member and an element read",
    "",
    "r := c.P.a; q := c.P.b[2] * 10 + c.L[0]; w := LEN(c.P.t);",
    [5, 33, 2],
  ],
  [
    "in expressions",
    "t : STRING(40);",
    "t := CONCAT(c.N, 'de'); r := LEN(t); IF c.N = 'abc' AND c.N <> t THEN q := 1; END_IF; w := LEN(CONCAT(c.N, c.N));",
    [5, 1, 6],
  ],
  ["passed to functions", "", "r := Sum(c.P); q := Size(c.N);", [11, 3]],
  ["passed to a block", "k : Take;", "k(s := c.P, n := c.N); r := k.r;", [53]],
  [
    "through an interface",
    "s : S; t : STRING(20);",
    "i := c; i.N := 'four'; t := i.N; r := LEN(t); s := i.P; s.a := 8; i.P := s; q := i.P.a; w := i.L[0];",
    [4, 8, 3],
  ],
  [
    "through a pointer",
    "s : S;",
    "p := ADR(c); p^.N := 'four'; r := LEN(p^.N); s := p^.P; s.a := 6; p^.P := s; q := p^.P.a;",
    [4, 6],
  ],
  ["through THIS", "", "r := c.Own();", [9]],
  [
    "of the block's own type",
    "t : STRING(20);",
    "p := ADR(d); i := d; t := p^.N; r := LEN(t); t := i.N; q := LEN(t); w := LEN(d.N);",
    [7, 7, 7],
  ],
  [
    "given a block's outputs",
    "g : Give; s : S;",
    "g(s => c.P, n => c.N, k => c.K); r := c.P.a; q := LEN(c.N); w := c.K; g(s => s);",
    [3, 4, 7],
  ],
  [
    "a longer text",
    "t : STRING(60) := '0123456789012345678901234567890123456789';",
    "c.N := t; r := LEN(c.N); q := c.Calls();",
    [20, 101],
  ],
];

describe("properties of STRING, STRUCT and ARRAY types", () => {
  for (const w of WRITERS)
    it.each(ROWS)(
      `%s (${w})`,
      (_, vars, body, want) => {
        const src = main(vars.replace("e : B;", "e : B; k : S;"), body);
        const names = ["r", "q", "w"].slice(0, want.length);
        expect(runIn(w, src, names)).toEqual(want);
      },
      60000,
    );

  // what would act on the copy a GET gives, and be lost, is refused
  it.each([
    ["c.P.a := 3;", "'C.P.A' is no valid assignment target"],
    ["c.P.b[0] := 3;", "'C.P.B[...]' is no valid assignment target"],
    ["c.K.1 := TRUE;", "'C.K.1' is no valid assignment target"],
    ["g(k => c.P.a);", "'C.P.A' is no valid assignment target"],
    ["r := InOut(c.P);", "'C.P' cannot be assigned to in-out 'S'"],
    ["r := InOut(s, o => c.K);", "'C.K' cannot be given to output 'O'"],
    ["p2 := ADR(c.P);", "'C.P' cannot be the operand of ADR"],
    ["p3 REF= c.P;", "'C.P' cannot be bound to a reference"],
  ])("refuses %s", (body, message) => {
    const src = main(
      "g : Give; s : S; p2 : POINTER TO S; p3 : REFERENCE TO S;",
      body,
    );
    for (const w of WRITERS)
      expect(errorsOf(src, w)).toEqual([expect.stringContaining(message)]);
  });
});
