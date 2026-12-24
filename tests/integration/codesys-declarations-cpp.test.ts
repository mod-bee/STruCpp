// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * Declarations as CODESYS projects write them: FB_Init arguments without names, a result that is a subrange written in
 * place, a structure or an array at an address with an initial value, and a program's variables read from another POU.
 */

import { describe, expect, it } from "vitest";
import { WRITERS, errorsOf, runIn } from "./two-writers.js";

const INIT = `FUNCTION_BLOCK B VAR_OUTPUT x : INT; END_VAR
  METHOD FB_Init : BOOL VAR_INPUT bInitRetains, bInCopyCode : BOOL; p : INT; q : INT := 7; END_VAR x := p * 10 + q; END_METHOD
  END_FUNCTION_BLOCK\n`;

const RUNS: [string, string, number][] = [
  [
    "FB_Init arguments without names, in the order of its inputs, beside an initial value",
    `${INIT}VAR_GLOBAL CONSTANT K : INT := 1; END_VAR
     PROGRAM Main VAR a : INT; b1 : B(11, 2); b2 : B(K) := (x := 5); b3 : B(p := 3); b4 : B(K + 1); END_VAR
     a := b1.x + b2.x * 1000 + b3.x * 100 + b4.x; END_PROGRAM`,
    8839,
  ],
  [
    "FB_Init arguments without names: an address and a string",
    `FUNCTION_BLOCK B VAR p1 : POINTER TO INT; END_VAR VAR_OUTPUT o : INT; END_VAR
       METHOD FB_Init : BOOL VAR_INPUT bInitRetains, bInCopyCode : BOOL; p : POINTER TO INT; s : STRING; END_VAR
       p1 := p; o := LEN(s); END_METHOD
       o := o + p1^; END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; n : INT := 40; b1 : B(ADR(n), 'abc'); END_VAR b1(); a := b1.o; END_PROGRAM`,
    43,
  ],
  [
    "a subrange as the result of a function, a method and a property, repeated by an implementation and an override",
    `FUNCTION F : INT(0..100) VAR_INPUT i : INT; END_VAR F := i + 1; END_FUNCTION
     INTERFACE I METHOD M : INT(-5..5) VAR_INPUT i : INT(-9..9); END_VAR END_METHOD
       PROPERTY P : UINT(0..10) GET END_GET SET END_SET END_PROPERTY END_INTERFACE
     FUNCTION_BLOCK B IMPLEMENTS I VAR n : UINT(0..10); END_VAR
       METHOD M : INT(-5..5) VAR_INPUT i : INT(-9..9); END_VAR M := i; END_METHOD
       PROPERTY P : UINT(0..10) GET P := n; END_GET SET n := P; END_SET END_PROPERTY END_FUNCTION_BLOCK
     FUNCTION_BLOCK D EXTENDS B
       METHOD OVERRIDE M : INT(-5..5) VAR_INPUT i : INT(-9..9); END_VAR M := SUPER^.M(i) - 1; END_METHOD END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; b1 : B; d1 : D; i1 : I; x : ARRAY[0..1] OF INT(0..9); END_VAR
     i1 := d1; b1.P := 7; x[1] := 4;
     a := F(41) * 100 + b1.M(3) * 10 + i1.M(3) + UINT_TO_INT(b1.P) * 1000 + x[1]; END_PROGRAM`,
    11236,
  ],
  [
    "a program with a method and types of its own written in place",
    `PROGRAM Main VAR a : INT; x : INT(0..10) := 3; e : (one, two) := two; END_VAR
     METHOD M : INT(0..10) VAR_INPUT i : INT(0..5); END_VAR M := i + x; END_METHOD
     a := M(4); IF e = two THEN a := a + 100; END_IF END_PROGRAM`,
    107,
  ],
  [
    "a structure in a global list with an initial value, at an address",
    `TYPE E : (one, two := 5, three); S : STRUCT b : BOOL; r : REAL := 1.5; e : E := E.two; t : TIME := T#2s; END_STRUCT END_TYPE
     VAR_GLOBAL g AT %MD10 : S := (b := TRUE, t := T#3s); h : S := (r := 2.0); END_VAR
     PROGRAM Main VAR a : INT; END_VAR
     a := BOOL_TO_INT(g.b) + REAL_TO_INT(g.r * 10.0) * 10 + E_TO_INT(g.e) * 1000 + REAL_TO_INT(h.r) * 10000;
     IF g.t = T#3S THEN a := a + 2; END_IF END_PROGRAM`,
    25153,
  ],
  [
    "another program's local variables read, also from a block and a method",
    `TYPE S : STRUCT m : INT := 4; w : WORD := 2; END_STRUCT END_TYPE
     FUNCTION_BLOCK F VAR_INPUT i : INT; END_VAR VAR_OUTPUT o : INT; END_VAR o := i + 1; END_FUNCTION_BLOCK
     FUNCTION_BLOCK U VAR_OUTPUT o : INT; END_VAR METHOD M : INT M := Other.n; END_METHOD o := Other.n + Other.f1.o; END_FUNCTION_BLOCK
     PROGRAM Other VAR n : INT; s : S; t : ARRAY[0..2] OF INT := [1, 2, 3]; f1 : F; END_VAR n := n + 1; f1(i := n); END_PROGRAM
     PROGRAM Main VAR a, i : INT; u1 : U; p : POINTER TO INT; END_VAR
     Other(); Other(); i := 2; u1(); p := ADR(Other.n);
     a := Other.n + Other.s.m * 10 + Other.t[i] * 100 + u1.o * 1000 + u1.M() * 10000;
     IF Other.s.w.1 THEN a := a + p^; END_IF END_PROGRAM`,
    25344,
  ],
  [
    "a program's own variable by its name, in its body and its method",
    `PROGRAM Other VAR n : INT; END_VAR METHOD M : INT n := n + 1; Other.n := Other.n + 1; M := n; END_METHOD
     n := n + 1; Other.n := Other.n + 10; END_PROGRAM
     PROGRAM Main VAR a : INT; END_VAR Other(); a := Other.M(); a := a * 10 + Other.n; END_PROGRAM`,
    143,
  ],
];

/** What another program's local variable is not for. */
const PROGRAM_LOCAL: [string, string][] = [
  ["Other.n := 1;", "assign to 'OTHER.N'"],
  ["Other.t[1] := 1;", "assign to 'OTHER.T'"],
  ["Other.f1.i := 1;", "assign to 'OTHER.F1'"],
  ["a := G(io := Other.n);", "give in-out 'IO' 'OTHER.N'"],
  ["a := G(io := a, q => Other.n);", "write an output into 'OTHER.N'"],
  ["r REF= Other.n;", "bind a reference to 'OTHER.N'"],
  ["Other.f1(i := 1);", "call 'OTHER.F1'"],
  ["Other.f1.M();", "call a method of 'OTHER.F1'"],
  ["Other.fs[0](i := 1);", "call 'OTHER.FS'"],
  ["Other.fs[0].M();", "call a method of 'OTHER.FS'"],
];
const other = (statement: string): string =>
  `FUNCTION_BLOCK F VAR_INPUT i : INT; END_VAR METHOD M : INT END_METHOD END_FUNCTION_BLOCK
   FUNCTION G : INT VAR_IN_OUT io : INT; END_VAR VAR_OUTPUT q : INT; END_VAR io := 1; END_FUNCTION
   PROGRAM Other VAR n : INT; t : ARRAY[0..2] OF INT; f1 : F; fs : ARRAY[0..1] OF F; END_VAR n := n + 1; END_PROGRAM
   PROGRAM Main VAR a : INT; r : REFERENCE TO INT; END_VAR ${statement} END_PROGRAM`;

/** At an address in a POU, and at relative ones: the other output takes elementary types there only. */
const LOCATED: [string, string, number][] = [
  [
    "a structure of structures and arrays at an address",
    `TYPE S : STRUCT p : INT; q : INT := 2; END_STRUCT;
       T : STRUCT s : S := (p := 3); r : ARRAY[0..1] OF S := [(p := 5), (q := 6)]; m : ARRAY[0..1, 0..1] OF BYTE := [[1, 2], [3, 4]];
         n : STRING(5) := 'abc'; END_STRUCT END_TYPE
     PROGRAM Main VAR a : INT; g AT %MB0 : T := (s := (q := 4), n := 'hi'); h AT %MB40 : ARRAY[0..1] OF S := [(p := 8), (p := 9)]; END_VAR
     a := g.s.p * 1000 + g.s.q * 100 + g.r[1].q * 10 + h[1].p + h[1].q + g.m[1, 0] * 100 + LEN(g.n); END_PROGRAM`,
    3773,
  ],
  [
    "an array of structures at an address lies as in memory, element by element",
    `TYPE S : STRUCT p : INT; q : INT := 2; END_STRUCT; T : STRUCT r : ARRAY[0..1, 0..1] OF S; z : INT := 7; END_STRUCT END_TYPE
     PROGRAM Main VAR a, i : INT; g AT %MB0 : T; h AT %MB32 : ARRAY[0..7] OF S; w AT %MW36 : INT; END_VAR
     i := 1; g.r[i, i].q := 9; h[1].p := 1; h[i + 1].p := 6;
     a := g.z * 1000 + g.r[1, 1].q * 100 + g.r[0, 1].q * 10 + h[2].p + h[7].q * 100 + w * 10000; END_PROGRAM`,
    18126,
  ],
  [
    "a structure with relative addresses with an initial value, at an address and not",
    `TYPE S : STRUCT p AT %B0 : INT; q AT %B2 : INT := 2; b AT %X4.1 : BOOL := TRUE; w AT %B6 : ARRAY[0..1] OF INT := [3, 4]; END_STRUCT;
       O : STRUCT s : S := (p := 1); ss : ARRAY[0..1] OF S := [(q := 5), (w := [7])]; END_STRUCT END_TYPE
     VAR_GLOBAL g AT %MW10 : S := (p := 4); h : S := (p := 7, b := FALSE); oo : O := (s := (q := 9)); END_VAR
     PROGRAM Main VAR a : INT; END_VAR
     a := g.p * 10 + g.q + BOOL_TO_INT(g.b) * 100 + BOOL_TO_INT(h.b) * 100 + h.p * 1000 + oo.s.q + oo.ss[1].w[0] + oo.ss[0].q * 200; END_PROGRAM`,
    8158,
  ],
];

const REFUSED: [string, string, string[]][] = [
  [
    "FB_Init arguments",
    `${INIT}PROGRAM Main VAR a : INT; b1 : B(1, 2, 3); b2 : B(1, q := 2); b4 : B(p => a); END_VAR a := 1; END_PROGRAM`,
    [
      "'B1': FB_Init of 'B' has 2 inputs to set (P, Q), got 3 arguments",
      "'B2': the FB_Init arguments are either all named or all without names",
      "'B4': '=>' takes an output; an FB_Init argument sets an input, `P := value`",
    ],
  ],
  [
    "a value outside a result's range, or of another type",
    `FUNCTION F : INT(0..10) F := 11; END_FUNCTION
     FUNCTION G : INT G := T#1s; END_FUNCTION
     FUNCTION_BLOCK B METHOD M : INT(0..10) M := -1; END_METHOD PROPERTY P : INT(0..10) GET P := 12; END_GET END_PROPERTY END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; END_VAR a := 1; END_PROGRAM`,
    [
      "11 is outside the range of INT(0..10)",
      "Cannot assign TIME to INT",
      "-1 is outside the range of INT(0..10)",
      "12 is outside the range of INT(0..10)",
    ],
  ],
  [
    "another range than the base's",
    `FUNCTION_BLOCK B METHOD M : INT(0..10) M := 1; END_METHOD END_FUNCTION_BLOCK
     FUNCTION_BLOCK D EXTENDS B METHOD OVERRIDE M : INT(0..20) M := 1; END_METHOD END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; END_VAR a := 1; END_PROGRAM`,
    [
      "Method 'M' in 'D' has different signature than parent method in 'B'. Expected: (void) : INT(0..10), got: (void) : INT(0..20).",
    ],
  ],
  [
    "a subrange of no integer type",
    `FUNCTION F : REAL(0..10) F := 1; END_FUNCTION PROGRAM Main VAR a : INT; END_VAR a := 1; END_PROGRAM`,
    ["A subrange is one of an integer type, not of REAL (IEC 61131-3 6.4.4.4)"],
  ],
];

describe("declarations as CODESYS writes them", () => {
  for (const writer of WRITERS) {
    for (const [name, source, want] of RUNS)
      it(`${writer}: ${name}`, { timeout: 60_000 }, () => {
        expect(runIn(writer, source, ["a"])).toEqual([want]);
      });
    for (const [name, source, messages] of REFUSED)
      it(`${writer}: refused: ${name}`, () => {
        expect(errorsOf(source, writer)).toEqual(messages);
      });
    for (const [statement, what] of PROGRAM_LOCAL)
      it(`${writer}: refused of another program's variable: ${statement}`, () => {
        expect(errorsOf(other(statement), writer)).toEqual([
          `Cannot ${what}: it is a local variable of PROGRAM 'OTHER', which other POUs only read (CODESYS "Variable: VAR"); make it a VAR_INPUT, or do it in 'OTHER'`,
        ]);
      });
  }
  for (const [name, source, want] of LOCATED)
    it(`modbee: ${name}`, { timeout: 60_000 }, () => {
      expect(runIn("modbee", source, ["a"])).toEqual([want]);
    });
});
