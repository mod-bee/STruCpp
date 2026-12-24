// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * Constants that are pointed at (ADR of a constant array, structure or number), a method's result as an in-out, and a
 * variable of the type __SYSTEM.TYPE_CLASS (CODESYS "Data Type: ANY and ANY_<type>").
 */

import { describe, expect, it } from "vitest";
import { compile } from "../../src/index.js";
import { WRITERS, errorsOf, runIn } from "./two-writers.js";

const RUNS: [string, string, Record<string, number>][] = [
  [
    "a constant array of ADR(...) is itself pointed at",
    `
FUNCTION_BLOCK R VAR_INPUT n : INT; p : POINTER TO INT; END_VAR END_FUNCTION_BLOCK
FUNCTION_BLOCK Mg VAR_INPUT Count : INT; pList : POINTER TO POINTER TO R; END_VAR VAR PUBLIC s : INT; END_VAR VAR q : POINTER TO R; END_VAR
  q := pList^; s := q^.p^;
END_FUNCTION_BLOCK
VAR_GLOBAL CONSTANT D : ARRAY[0..2] OF INT := [7, 8, 9]; END_VAR
VAR_GLOBAL P1 : R := (n := 1, p := ADR(D)); END_VAR
VAR_GLOBAL CONSTANT L : ARRAY[0..0] OF POINTER TO R := [ADR(P1)]; END_VAR
VAR_GLOBAL m : Mg := (Count := 1, pList := ADR(L)); END_VAR
PROGRAM Main VAR a : INT; END_VAR m(); a := m.s; END_PROGRAM`,
    { a: 7 },
  ],
  [
    "a constant number, structure, member and element",
    `
TYPE T1 : STRUCT v : INT; w : INT; END_STRUCT END_TYPE
VAR_GLOBAL CONSTANT K : INT := 5; N : INT := 1; S1 : T1 := (v := 3, w := 4); A2 : ARRAY[0..1] OF T1 := [(v := 1), (v := 2)]; END_VAR
VAR_GLOBAL
  pk : POINTER TO INT := ADR(K); ps : POINTER TO T1 := ADR(S1); pw : POINTER TO INT := ADR(S1.w);
  pa : POINTER TO INT := ADR(A2[N].v);
END_VAR
PROGRAM Main VAR a : INT; END_VAR a := pk^ + ps^.v * 10 + pw^ * 100 + pa^ * 1000; END_PROGRAM`,
    { a: 2435 },
  ],
  [
    "a global constant pointed at from a program and a block",
    `
VAR_GLOBAL CONSTANT K : INT := 5; T : ARRAY[0..1] OF INT := [3, 4]; END_VAR
FUNCTION_BLOCK B1 VAR p : POINTER TO INT := ADR(T[1]); END_VAR VAR_OUTPUT o : INT; END_VAR o := p^; END_FUNCTION_BLOCK
PROGRAM Main VAR a : INT; pk : POINTER TO INT := ADR(K); b : B1; END_VAR b(); a := pk^ * 10 + b.o; END_PROGRAM`,
    { a: 54 },
  ],
  [
    "the result of a function, method or property as an in-out",
    `
TYPE S : STRUCT v : INT; END_STRUCT END_TYPE
FUNCTION F : BOOL VAR_IN_OUT x : S; END_VAR x.v := x.v + 5; END_FUNCTION
FUNCTION G : S G.v := 1; F(x := G); END_FUNCTION
FUNCTION H : BOOL VAR_IN_OUT x : INT; END_VAR x := x * 2; END_FUNCTION
FUNCTION_BLOCK FB1 VAR p0 : S; END_VAR
  METHOD PUBLIC M : S M.v := 2; F(M); END_METHOD
  METHOD PUBLIC N : INT N := 4; H(N); END_METHOD
  PROPERTY PUBLIC P : S GET P := p0; F(P); END_GET END_PROPERTY
END_FUNCTION_BLOCK
PROGRAM Main VAR f, m, n, p : INT; f1 : FB1; t : S; END_VAR
  t := G(); f := t.v; t := f1.M(); m := t.v; n := f1.N(); t := f1.P; p := t.v;
END_PROGRAM`,
    { f: 6, m: 7, n: 8, p: 5 },
  ],
  [
    "a variable of the type __SYSTEM.TYPE_CLASS",
    `
FUNCTION C : INT VAR_INPUT x : ANY; END_VAR VAR i : __SYSTEM.TYPE_CLASS; END_VAR
  i := x.typeclass;
  IF i = __SYSTEM.TYPE_CLASS.TYPE_INT THEN C := 2; END_IF
  CASE i OF __SYSTEM.TYPE_CLASS.TYPE_LREAL: C := 3; END_CASE
END_FUNCTION
PROGRAM Main VAR a, b, k : INT; r : LREAL; END_VAR a := C(k); b := C(r); END_PROGRAM`,
    { a: 2, b: 3 },
  ],
];

describe("constants pointed at, results as in-outs, type classes", () => {
  for (const w of WRITERS) {
    for (const [title, source, wanted] of RUNS)
      it(`${title} (${w})`, () => {
        expect(runIn(w, source, Object.keys(wanted))).toEqual(
          Object.values(wanted),
        );
      });
    it(`a method's result of another type is refused (${w})`, () => {
      const errors = errorsOf(
        `FUNCTION H : BOOL VAR_IN_OUT x : INT; END_VAR x := x * 2; END_FUNCTION
FUNCTION_BLOCK FB1 METHOD PUBLIC N : REAL N := 4; H(N); END_METHOD END_FUNCTION_BLOCK
PROGRAM Main VAR f1 : FB1; END_VAR f1.N(); END_PROGRAM`,
        w,
      );
      expect(errors).toHaveLength(1);
    });
  }
  it("an error in a global's initial value names its line", () => {
    const r = compile(
      `PROGRAM Main VAR a : INT; END_VAR a := 1; END_PROGRAM
FUNCTION F : INT F := 1; END_FUNCTION
VAR_GLOBAL
  x : ARRAY[0..2] OF INT;
  i : INT;
  p : POINTER TO INT := ADR(x[i]);
END_VAR`,
      { target: "modbee" },
    );
    expect(r.errors.map((e) => e.line)).toEqual([6]);
  });
});
