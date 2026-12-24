// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * Statements as CODESYS writes them: S= and R= ("ExST Assignment: S=", "R="), a call with inputs left empty
 * (`F(a := , b := 1)`, as its input assistant writes them), a call without its parentheses (refused, C0130), and
 * assignments of every kind to a variable of THIS or SUPER.
 */

import { describe, expect, it } from "vitest";
import { WRITERS, build, errorsOf, runIn } from "./two-writers.js";

const RUNS: [string, string, number][] = [
  [
    "S= and R=: kept while the operand is FALSE",
    `PROGRAM Main VAR a : INT; s, t, c : BOOL; u : BOOL := TRUE; END_VAR
     c := TRUE; s S= c; c := FALSE; s S= c; u R= TRUE; t := TRUE; t R= FALSE;
     a := BOOL_TO_INT(s) * 100 + BOOL_TO_INT(u) * 10 + BOOL_TO_INT(t); END_PROGRAM`,
    101,
  ],
  [
    "S= and R= in a chain, on a bit and an element, the operand called once, beside variables s and r",
    `VAR_GLOBAL n : INT; END_VAR
     FUNCTION F : BOOL VAR_INPUT x : BOOL; END_VAR VAR_EXTERNAL n : INT; END_VAR n := n + 1; F := x; END_FUNCTION
     PROGRAM Main VAR a : INT; s, t, r, v : BOOL; w : WORD; arr : ARRAY[0..1] OF BOOL; END_VAR
     r := TRUE; s S= r R= F(TRUE); IF s=TRUE THEN a := 1; END_IF
     w.3 S= s; arr[1] s= s AND NOT r; v := t S= F(FALSE); IF r=FALSE THEN a := a + 1; END_IF
     a := a + WORD_TO_INT(w) * 10 + BOOL_TO_INT(arr[1]) * 1000 + n * 100 + BOOL_TO_INT(v OR t) * 10000; END_PROGRAM`,
    1282,
  ],
  [
    "S= on a property, of a block's output",
    `FUNCTION_BLOCK F VAR n : INT; END_VAR VAR_OUTPUT Q : BOOL; END_VAR
     PROPERTY P : BOOL GET P := n > 0; END_GET SET n := n + 1; END_SET END_PROPERTY END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; f1, t1 : F; b : BOOL; END_VAR
     f1.P S= b; b := TRUE; IF NOT f1.P THEN a := 1; END_IF f1.P S= b; f1.P S= t1.Q; IF f1.P THEN a := a + 10; END_IF
     b R= NOT t1.Q; IF NOT b THEN a := a + 100; END_IF END_PROGRAM`,
    111,
  ],
  [
    "empty inputs of a block keep their value, those of a function and a method have their default",
    `FUNCTION_BLOCK F VAR_INPUT i : INT := 4; s : STRING := 'abc'; END_VAR VAR_OUTPUT o, q : INT; END_VAR
     METHOD M : INT VAR_INPUT p : INT; k : INT := 7; END_VAR M := p * 10 + k + i; END_METHOD o := i * 10 + LEN(s); END_FUNCTION_BLOCK
     FUNCTION G : INT VAR_INPUT a : INT := 5; b : INT; END_VAR G := a * 10 + b; END_FUNCTION
     PROGRAM Main VAR a : INT; f1 : F; END_VAR f1(i := 6, s := 'x'); f1(i := , s := , q => );
     a := f1.o + f1.M(p := 2, k := ) * 100 + G(a := , b := 1) * 200; END_PROGRAM`,
    13561,
  ],
  [
    "THIS^.x.0, THIS^.x REF=, S=, ?=, a chain, and as a value",
    `VAR_GLOBAL g : INT := 9; END_VAR
     INTERFACE I METHOD V : INT END_METHOD END_INTERFACE
     FUNCTION_BLOCK C IMPLEMENTS I METHOD V : INT V := 5; END_METHOD END_FUNCTION_BLOCK
     FUNCTION_BLOCK B VAR_INPUT i1 : I; END_VAR VAR_OUTPUT x : WORD; o, o2 : INT; END_VAR
     VAR r : REFERENCE TO INT; c : REF_TO C; ok : BOOL; END_VAR
     THIS^.x.0 := TRUE; THIS^.x.3 := TRUE; THIS^.r REF= g; THIS^.c ?= i1; THIS^.ok S= THIS^.x.3; THIS^.o := THIS^.o2 := THIS^.r;
     IF THIS^.ok THEN o := o + c^.V(); END_IF END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; b1 : B; c1 : C; END_VAR b1(i1 := c1); a := WORD_TO_INT(b1.x) + b1.o * 10 + b1.o2 * 1000; END_PROGRAM`,
    9149,
  ],
  [
    "SUPER^.x :=, its bit, its element and its value",
    `FUNCTION_BLOCK B VAR_OUTPUT x : INT; w : WORD; t : ARRAY[0..2] OF INT; END_VAR END_FUNCTION_BLOCK
     FUNCTION_BLOCK D EXTENDS B SUPER^.x := 5; SUPER^.w.1 := TRUE; SUPER.t[2] := SUPER^.x + 1; x := x + SUPER^.t[2]; END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; d1 : D; END_VAR d1(); a := d1.x + WORD_TO_INT(d1.w) * 100 + d1.t[2] * 1000; END_PROGRAM`,
    6211,
  ],
];

const F = `FUNCTION_BLOCK F VAR_INPUT i : INT; END_VAR VAR n : INT; END_VAR METHOD M : INT VAR_INPUT p : INT; END_VAR M := p; END_METHOD END_FUNCTION_BLOCK\n`;
const main = (body: string): string =>
  `${F}PROGRAM Main VAR a : INT; f1 : F; fs : ARRAY[0..1] OF F; b : BOOL; END_VAR\n${body}\nEND_PROGRAM`;
const REFUSED: [string, string, string][] = [
  [
    "an instance",
    main("f1;"),
    "'f1' alone is no statement: a call has parentheses, f1();",
  ],
  [
    "a method",
    main("f1.M;"),
    "'f1.M' alone is no statement: a call has parentheses, f1.M();",
  ],
  [
    "in an IF",
    main("IF b THEN\nf1; END_IF"),
    "'f1' alone is no statement: a call has parentheses, f1();",
  ],
  [
    "S= of an INT",
    main("b S= a;"),
    "S= and R= take BOOL variables and a BOOL operand, got INT",
  ],
  [
    "R= on an INT",
    main("a R= b;"),
    "S= and R= take BOOL variables and a BOOL operand, got INT",
  ],
  [
    "an empty input it does not have",
    main("f1(zz := );"),
    "Function block 'F' has no input 'ZZ' (its inputs are I)",
  ],
  [
    "the same of a method on a path",
    main("a := fs[0].M(zz := );"),
    "Method 'F.M' has no input 'ZZ' (its inputs are P)",
  ],
];

describe("statements as CODESYS writes them", () => {
  for (const writer of WRITERS) {
    for (const [name, source, want] of RUNS)
      it(`${writer}: ${name}`, { timeout: 60_000 }, () => {
        expect(runIn(writer, source, ["a"])).toEqual([want]);
      });
    for (const [name, source, message] of REFUSED)
      it(`${writer}: refused: ${name}`, () => {
        expect(errorsOf(source, writer)).toEqual([message]);
      });
  }
  it("a call without parentheses is reported at its line, once, and the rest is checked", () => {
    const { errors } = build(main("a := 1;\nf1;\na := 2;\nf1.M;"), "modbee");
    expect(errors.map((e) => e.line)).toEqual([4, 6]);
  });
});
