// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * Variables a POU keeps between its calls: VAR_INST of a method, one for each instance of the block (CODESYS "Variable:
 * VAR_INST": it "functions like other variables of the function block instance, and it is not reinitialized each time
 * the method is called"), and VAR_STAT, one for the POU ("Variable: VAR_STAT": initialized on download).
 */

import { describe, expect, it } from "vitest";
import { WRITERS, build, errorsOf, runIn } from "./two-writers.js";

const RUNS: [string, string, number][] = [
  [
    "VAR_INST: its initial value once, one for each instance",
    `FUNCTION_BLOCK B METHOD M : INT VAR_INST n : INT := 100; END_VAR n := n + 1; M := n; END_METHOD END_FUNCTION_BLOCK
     PROGRAM Main VAR a, x : INT; b1, b2 : B; END_VAR x := b1.M(); x := b1.M(); a := b1.M() + b2.M() - 1; END_PROGRAM`,
    203,
  ],
  [
    "VAR_INST: an array, a block instance, a structure and a string",
    `TYPE S : STRUCT p : INT := 4; q : INT; END_STRUCT END_TYPE
     FUNCTION_BLOCK C VAR_OUTPUT n : INT; END_VAR n := n + 1; END_FUNCTION_BLOCK
     FUNCTION_BLOCK B METHOD M : INT
     VAR_INST t : ARRAY[0..2] OF INT := [1, 2, 3]; c1 : C; s : S; w : STRING := 'ab'; END_VAR
     c1(); t[1] := t[1] + 10; s.q := s.q + s.p; w := CONCAT(w, 'x'); M := t[1] + c1.n * 100 + s.q + LEN(w);
     END_METHOD END_FUNCTION_BLOCK
     PROGRAM Main VAR a, x : INT; b1 : B; END_VAR x := b1.M(); a := b1.M(); END_PROGRAM`,
    234,
  ],
  [
    "VAR_INST: one name in two methods, and in the method a derived block replaces",
    `FUNCTION_BLOCK B METHOD M : INT VAR_INST n : INT; END_VAR n := n + 1; M := n; END_METHOD
     METHOD K : INT VAR_INST n : INT := 50; END_VAR n := n + 1; K := n; END_METHOD END_FUNCTION_BLOCK
     FUNCTION_BLOCK D EXTENDS B METHOD OVERRIDE M : INT VAR_INST n : INT := 7; END_VAR
     n := n + 1; M := n * 100 + SUPER^.M(); END_METHOD END_FUNCTION_BLOCK
     PROGRAM Main VAR a, x : INT; d1 : D; END_VAR x := d1.K(); x := d1.M(); a := d1.M() + d1.K(); END_PROGRAM`,
    954,
  ],
  [
    "VAR_INST: an instance in an array, a call through an interface, a pointer to it, the variable of a FOR",
    `INTERFACE I METHOD M : INT END_METHOD END_INTERFACE
     FUNCTION_BLOCK B IMPLEMENTS I METHOD M : INT VAR_INST i, n : INT; p : POINTER TO INT; END_VAR
     p := ADR(n); FOR i := 1 TO 2 DO p^ := p^ + 1; END_FOR M := n; END_METHOD END_FUNCTION_BLOCK
     PROGRAM Main VAR a, x : INT; b : ARRAY[0..1] OF B; i1 : I; END_VAR
     i1 := b[1]; x := i1.M(); x := b[0].M(); a := b[1].M() * 10 + x; END_PROGRAM`,
    42,
  ],
  [
    "VAR_INST: from a constant of the method, over a variable of the block, RETAIN and CONSTANT",
    `FUNCTION_BLOCK B VAR n : INT := 7; END_VAR METHOD M : INT VAR CONSTANT K : INT := 5; END_VAR
     VAR_INST RETAIN i : INT := K; END_VAR VAR_INST CONSTANT c : INT := 2; END_VAR VAR_INST n : INT; END_VAR
     n := n + 1; M := i + THIS^.n * 10 + c + n; END_METHOD END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; b1 : B; END_VAR a := b1.M(); a := b1.M(); END_PROGRAM`,
    79,
  ],
  [
    "VAR_STAT: one for every instance of a block, in a method, in a function",
    `FUNCTION_BLOCK B VAR_STAT n : INT; END_VAR VAR_OUTPUT o : INT; END_VAR
     METHOD M : INT VAR_STAT n : INT; END_VAR n := n + 1; M := n; END_METHOD
     n := n + 1; o := n; END_FUNCTION_BLOCK
     FUNCTION F : INT VAR_STAT n : INT := 10; END_VAR n := n + 1; F := n; END_FUNCTION
     PROGRAM Main VAR a, x : INT; b1, b2 : B; END_VAR
     b1(); b2(); b1(); x := b1.M(); x := b2.M(); a := F(); a := F() * 100 + x * 10 + b1.o; END_PROGRAM`,
    1223,
  ],
  [
    "VAR_STAT: from constants, a block instance in it, in a derived block, a property and by THIS^",
    `FUNCTION_BLOCK C VAR_OUTPUT n : INT; END_VAR n := n + 1; END_FUNCTION_BLOCK
     FUNCTION_BLOCK B VAR CONSTANT K : INT := 2; END_VAR
     VAR_STAT n : INT := K * 10; t : ARRAY[0..1] OF INT := [K, 5]; c1 : C; END_VAR
     PROPERTY P : INT GET P := n; END_GET END_PROPERTY
     METHOD M : INT VAR CONSTANT L : INT := K + 1; END_VAR VAR_STAT n : INT := L; END_VAR
     n := n + 1; M := n * 1000 + THIS^.n; END_METHOD
     c1(); n := n + c1.n + t[1]; END_FUNCTION_BLOCK
     FUNCTION_BLOCK D EXTENDS B n := n + 100; SUPER^(); END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; b1 : B; d1 : D; END_VAR b1(); d1(); a := b1.P + b1.M() + d1.M(); END_PROGRAM`,
    9399,
  ],
];

describe.each(WRITERS)("kept variables, %s", (writer) => {
  it.each(RUNS)("%s", (_, source, value) => {
    expect(runIn(writer, source, ["a"])).toEqual([value]);
  });
  it("refuses an initial value that no call has set yet", () => {
    const of = (sections: string) =>
      errorsOf(
        `FUNCTION_BLOCK B VAR v : INT; END_VAR METHOD M : INT VAR_INPUT i : INT; END_VAR ${sections} M := n; END_METHOD END_FUNCTION_BLOCK
         PROGRAM Main VAR a : INT; b1 : B; END_VAR a := b1.M(3); END_PROGRAM`,
        writer,
      );
    expect(of("VAR_INST n : INT := i; END_VAR")).toEqual([
      "The initial value of VAR_INST 'n' names the variable 'I': it is set with the instance, not by a call of the method, so only constants can stand there",
    ]);
    expect(of("VAR_STAT n : INT := v; END_VAR")).toEqual([
      "The initial value of VAR_STAT 'n' names the variable 'V': it is set once, when the program is loaded, so only constants can stand there",
    ]);
  });
});

it("a controller lists them: VAR_INST in its instance, under the method; VAR_STAT under the POU", () => {
  const r = build(
    `FUNCTION_BLOCK B METHOD M : INT VAR_INST RETAIN n : INT; END_VAR VAR_STAT s : INT; END_VAR n := n + 1; M := n + s; END_METHOD END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; b1 : B; END_VAR a := b1.M(); END_PROGRAM`,
    "modbee",
  );
  expect(r.errors).toEqual([]);
  expect(
    r.modbee!.leaves.map((l) => [l.path, l.type, l.retain === true]),
  ).toEqual([
    ["B.M.S", "INT", false],
    ["P.A", "INT", false],
    ["P.B1.M.N", "INT", true],
  ]);
});
