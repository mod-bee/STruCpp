// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * The ways a reference or a pointer is declared, bound and called through, run in both outputs: CODESYS online help
 * "Data Type: REFERENCE TO", "Data Type: POINTER TO", "THIS"; IEC 61131-3 Ed.3 6.4.4.10.
 */

import { describe, expect, it } from "vitest";
import { WRITERS, errorsOf, runIn } from "./two-writers.js";

const BLOCK = `
FUNCTION_BLOCK Bas VAR PUBLIC n : INT := 4; END_VAR END_FUNCTION_BLOCK
FUNCTION_BLOCK Other VAR n : INT; END_VAR END_FUNCTION_BLOCK
INTERFACE I_B METHOD M : INT VAR_INPUT k : INT; END_VAR END_METHOD END_INTERFACE`;

/** Title, the program, the variables of Main and their values. */
const RUNS: [string, string, Record<string, number>][] = [
  [
    "REFERENCE TO ARRAY: in a declaration, a type, an input and a structure",
    `
TYPE RA : REFERENCE TO ARRAY[1..3] OF INT; END_TYPE
TYPE PA : POINTER TO ARRAY[1..3] OF INT; END_TYPE
TYPE RI : REFERENCE TO INT; END_TYPE
TYPE S : STRUCT n : INT; r : REFERENCE TO ARRAY[0..1] OF STRING(10); END_STRUCT END_TYPE
FUNCTION F : INT VAR_INPUT r : REFERENCE TO ARRAY[1..3] OF INT; END_VAR r[2] := r[2] + 1; F := r[1] + r[2]; END_FUNCTION
PROGRAM Main
VAR
  a, b, c, d, e, f1, g : INT;
  x : ARRAY[1..3] OF INT := [1, 2, 3];
  y : ARRAY[1..2, 0..1] OF INT := [1, 2, 3, 4];
  t : ARRAY[0..1] OF STRING(10) := ['a', 'abc'];
  r : REFERENCE TO ARRAY[1..3] OF INT;
  r2 : REFERENCE TO ARRAY[1..2, 0..1] OF INT;
  ra : RA; pa : PA; ri : RI; s1 : S;
END_VAR
  r REF= x; r[2] := 5; a := x[2] + x[1];
  ra REF= x; ra[3] := 9; b := x[3];
  c := F(x);
  s1.r REF= t; d := LEN(s1.r[1]);
  r2 REF= y; e := r2[2, 1] + r2[1, 0];
  pa := ADR(x); f1 := pa^[3];
  ri REF= x[1]; ri := 8; g := x[1];
END_PROGRAM`,
    { a: 6, b: 9, c: 7, d: 3, e: 5, f1: 9, g: 8 },
  ],
  [
    "the initial value of a REFERENCE TO, as REF= and as :=",
    `${BLOCK}
VAR_GLOBAL g : INT := 5; gr : REFERENCE TO INT REF= g; gs : REFERENCE TO INT := g; gb : Bas; END_VAR
FUNCTION Get : REFERENCE TO Bas Get REF= gb; END_FUNCTION
FUNCTION F : INT VAR x : INT := 3; r : REFERENCE TO INT := x; END_VAR r := r + 4; F := x; END_FUNCTION
FUNCTION G2 : INT VAR r : REFERENCE TO Bas REF= Get(); END_VAR G2 := r.n; END_FUNCTION
FUNCTION_BLOCK Blk
VAR PUBLIC n : INT := 4; r : REFERENCE TO INT REF= n; s : REFERENCE TO INT REF= r; END_VAR
  s := 8;
END_FUNCTION_BLOCK
PROGRAM Main
VAR
  a, b, c, d, e, f1 : INT;
  x, y : INT := 3;
  r : REFERENCE TO INT REF= x;
  s : REFERENCE TO INT := ADR(y);
  b1 : Blk;
END_VAR
  r := r + 4; a := x;
  s := s + 5; b := y;
  c := gr + gs;
  d := F();
  e := G2();
  b1(); f1 := b1.n;
END_PROGRAM`,
    { a: 7, b: 8, c: 10, d: 7, e: 4, f1: 8 },
  ],
  [
    "REF= of THIS^ and of a call, and a method called on a call",
    `${BLOCK}
FUNCTION_BLOCK Blk IMPLEMENTS I_B
VAR PUBLIC n : INT := 4; r : REFERENCE TO Blk; END_VAR
METHOD PUBLIC M : INT VAR_INPUT k : INT; END_VAR n := n + k; M := n; END_METHOD
METHOD PUBLIC Me : REFERENCE TO Blk Me REF= THIS^; END_METHOD
METHOD PUBLIC More : REFERENCE TO Blk VAR_INPUT k : INT; END_VAR n := n + k; More REF= THIS^; END_METHOD
METHOD PUBLIC G : INT r REF= THIS^; G := r.n; END_METHOD
END_FUNCTION_BLOCK
VAR_GLOBAL gb, gc, gd : Blk; END_VAR
FUNCTION Get : REFERENCE TO Blk Get REF= gb; END_FUNCTION
FUNCTION GetI : I_B VAR_INPUT x : INT; END_VAR GetI := gc; END_FUNCTION
FUNCTION GetD : REFERENCE TO Blk VAR_INPUT x : INT; END_VAR GetD REF= gd; END_FUNCTION
PROGRAM Main
VAR a, b, c, d, e : INT; b1 : Blk; r : REFERENCE TO Blk; END_VAR
  a := b1.G();
  r REF= Get(); r.n := 9; b := gb.n;
  r REF= b1.Me(); r.n := 7; c := b1.n;
  d := GetI(1).M(3);
  GetD(1).M(3);
  GetD(1).More(1).More(2).M(3); e := gd.n;
END_PROGRAM`,
    { a: 4, b: 9, c: 7, d: 7, e: 13 },
  ],
  [
    "THIS as a pointer to the own block",
    `${BLOCK}
FUNCTION Tw : INT VAR_INPUT p : POINTER TO Bas; END_VAR Tw := p^.n * 2; END_FUNCTION
FUNCTION_BLOCK C VAR_INPUT p : POINTER TO Blk; END_VAR VAR_OUTPUT q : INT; END_VAR q := p^.n; END_FUNCTION_BLOCK
FUNCTION Io : INT VAR_IN_OUT b : Blk; END_VAR Io := b.n; END_FUNCTION
FUNCTION_BLOCK Blk EXTENDS Bas
VAR PUBLIC p : POINTER TO Blk := THIS; pb : POINTER TO Bas; c1 : C; END_VAR
METHOD G : INT pb := THIS; pb^.n := 6; G := Tw(THIS); END_METHOD
METHOD Me : POINTER TO Blk IF p = THIS THEN Me := THIS; END_IF END_METHOD
METHOD H : INT c1(p := THIS); H := c1.q + Io(THIS); END_METHOD
END_FUNCTION_BLOCK
PROGRAM Main
VAR a, b, c : INT; b1 : Blk; p : POINTER TO Blk; END_VAR
  a := b1.G();
  p := b1.Me(); p^.n := 11; b := b1.n;
  c := b1.H();
END_PROGRAM`,
    { a: 12, b: 11, c: 22 },
  ],
  [
    "a pointer to a pointer",
    `
TYPE S : STRUCT n : INT; END_STRUCT END_TYPE
PROGRAM Main
VAR
  a, b, c, d : INT;
  x : INT := 3; z : INT := 4; u, v : S; w : ARRAY[1..3] OF INT := [1, 2, 3];
  p : POINTER TO INT; pp : POINTER TO POINTER TO INT;
  q : POINTER TO S; qq : POINTER TO POINTER TO S; qqq : POINTER TO POINTER TO POINTER TO S;
  o : POINTER TO ARRAY[1..3] OF INT; oo : POINTER TO POINTER TO ARRAY[1..3] OF INT;
  r : REF_TO INT; rr : REF_TO REF_TO INT;
END_VAR
  p := ADR(x); pp := ADR(p); pp^^ := 9; a := x;
  v.n := 7; q := ADR(u); qq := ADR(q); qqq := ADR(qq); qq^ := ADR(v); b := qqq^^^.n;
  o := ADR(w); oo := ADR(o); c := oo^^[2];
  r := REF(z); rr := REF(r); d := rr^^;
END_PROGRAM`,
    { a: 9, b: 7, c: 2, d: 4 },
  ],
];

/** Title, the program, a part of the one error. */
const REFUSED: [string, string, RegExp][] = [
  [
    "REF= in the declaration of a variable that is no reference",
    "PROGRAM Main VAR a : INT; x : INT; r : INT REF= x; END_VAR a := x; END_PROGRAM",
    /'r' is not one, so its initial value is written with :=/,
  ],
  [
    "REF= in a declaration to a variable of another type",
    "PROGRAM Main VAR x : DINT; r : REFERENCE TO INT REF= x; END_VAR r := 1; END_PROGRAM",
    /REFERENCE TO INT cannot refer to a variable of type DINT/,
  ],
  [
    "REF= to a call that returns a value",
    "FUNCTION F : INT F := 1; END_FUNCTION PROGRAM Main VAR r : REFERENCE TO INT; END_VAR r REF= F(); END_PROGRAM",
    /this call returns INT/,
  ],
  [
    "REF= to an expression",
    "PROGRAM Main VAR a : INT; r : REFERENCE TO INT; END_VAR r REF= a + 1; END_PROGRAM",
    /refers to a variable; this is a value/,
  ],
  [
    "REF= THIS^ to another block",
    `${BLOCK} FUNCTION_BLOCK Blk METHOD G VAR r : REFERENCE TO Other; END_VAR r REF= THIS^; END_METHOD END_FUNCTION_BLOCK
PROGRAM Main VAR b1 : Blk; END_VAR b1.G(); END_PROGRAM`,
    /REFERENCE TO OTHER cannot refer to a variable of type BLK/,
  ],
  [
    "THIS to a pointer to another block",
    `${BLOCK} FUNCTION_BLOCK Blk VAR p : POINTER TO Other; END_VAR METHOD G p := THIS; END_METHOD END_FUNCTION_BLOCK
PROGRAM Main VAR b1 : Blk; END_VAR b1.G(); END_PROGRAM`,
    /THIS is a POINTER TO BLK, not POINTER TO OTHER/,
  ],
  [
    "a method of a value",
    "FUNCTION F : INT F := 1; END_FUNCTION PROGRAM Main VAR a : INT; END_VAR a := F().M(); END_PROGRAM",
    /INT is not a block or an interface/,
  ],
];

describe("references and pointers", () => {
  for (const w of WRITERS) {
    for (const [title, source, wanted] of RUNS)
      it(`${title} (${w})`, () => {
        expect(runIn(w, source, Object.keys(wanted))).toEqual(
          Object.values(wanted),
        );
      });
    for (const [title, source, error] of REFUSED)
      it(`refused: ${title} (${w})`, () => {
        const errors = errorsOf(source, w);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatch(error);
      });
  }
});
