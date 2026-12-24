// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * `GVL.x` (CODESYS "Operator: Namespace for Global Variable Lists": "<global variable list name>.<variable>", to "use
 * variables with the same name in different global variable lists"), and {attribute 'qualified_only'} on a list.
 */

import { describe, expect, it } from "vitest";
import { WRITERS, build, errorsOf, runIn, type Source } from "./two-writers.js";

/** Lists by name, and main.st. */
const of = (main: string, lists: Record<string, string>): Source => [
  { name: "main.st", text: main },
  ...Object.entries(lists).map(([list, text]) => ({
    name: `${list}.st`,
    text,
    list,
  })),
];

const RUNS: [string, Source, number][] = [
  [
    "read and written, a bit, an element, an instance and its method, a bound; also without the list's name",
    of(
      `FUNCTION_BLOCK F VAR_INPUT i : INT; END_VAR VAR_OUTPUT o : INT; END_VAR METHOD M : INT M := o * 2; END_METHOD o := i + 1; END_FUNCTION_BLOCK
       PROGRAM Main VAR a : INT; q : ARRAY[0..GVL.N] OF INT; END_VAR
       GVL.x := GVL.x + 1; GVL.w.3 := TRUE; GVL.t[GVL.N] := 5; GVL.f1(i := GVL.x); gvl.b := NOT GVL.b;
       a := x * 1000 + WORD_TO_INT(GVL.w) + GVL.t[2] + GVL.f1.o + GVL.f1.M() + LEN(GVL.s) + DINT_TO_INT(UPPER_BOUND(q, 1)); END_PROGRAM`,
      {
        GVL: `VAR_GLOBAL x : INT := 3; w : WORD; s : STRING := 'ab'; t : ARRAY[0..2] OF INT := [1, 2, 3]; f1 : F; b : BOOL; END_VAR
              VAR_GLOBAL CONSTANT N : INT := 2; END_VAR`,
      },
    ),
    4032,
  ],
  [
    "one name in two lists, a constant too",
    of(
      `PROGRAM Main VAR a, b : INT; END_VAR G1.x := G1.x + G2.x; a := G1.x + y * 100 + y2 * 1000;
       b := DINT_TO_INT(UPPER_BOUND(z, 1) + UPPER_BOUND(z2, 1) * 10); a := a + b * 100; END_PROGRAM`,
      {
        G1: `VAR_GLOBAL x : INT := 3; y : INT := K; END_VAR VAR_GLOBAL CONSTANT K : INT := 2; END_VAR VAR_GLOBAL z : ARRAY[0..K] OF INT; END_VAR`,
        G2: `VAR_GLOBAL x : INT := 40; y2 : INT := K; END_VAR VAR_GLOBAL CONSTANT K : INT := 4; END_VAR VAR_GLOBAL z2 : ARRAY[0..K] OF INT; END_VAR`,
      },
    ),
    8443,
  ],
  [
    "the list's x and one of the POU, of a base block, under VAR_EXTERNAL",
    of(
      `FUNCTION_BLOCK B VAR y : INT := 7; END_VAR END_FUNCTION_BLOCK
       FUNCTION_BLOCK D EXTENDS B VAR_OUTPUT o : INT; END_VAR o := y * 10 + GVL.y; END_FUNCTION_BLOCK
       FUNCTION Fn : INT VAR_EXTERNAL x : INT; END_VAR Fn := x * 2; END_FUNCTION
       PROGRAM Main VAR a : INT; x : INT := 100; d1 : D; END_VAR d1(); GVL.x := GVL.x + 1;
       a := x + GVL.x + d1.o * 100 + Fn() * 1000; END_PROGRAM`,
      { GVL: `VAR_GLOBAL x : INT := 3; y : INT := 5; END_VAR` },
    ),
    15604,
  ],
  [
    "in methods and properties, of a program too, as in-out, output and FOR variable, under ADR",
    of(
      `FUNCTION_BLOCK F VAR_IN_OUT io : INT; END_VAR VAR_OUTPUT o : INT; END_VAR METHOD M : INT M := GVL.p; END_METHOD
       PROPERTY P : INT GET P := GVL.p + 1; END_GET END_PROPERTY io := io + 1; o := io; END_FUNCTION_BLOCK
       PROGRAM Main VAR a : INT; f1 : F; q : POINTER TO INT; END_VAR
       METHOD K : INT K := GVL.p; END_METHOD
       FOR i := 0 TO 3 DO a := a + 1; END_FOR
       f1(io := GVL.p, o => GVL.i); q := ADR(GVL.p); q^ := q^ + 1;
       a := a + f1.M() * 10 + f1.P * 100 + GVL.i * 1000 + K() + REAL_TO_INT(GVL.r * 2.0); END_PROGRAM`,
      { GVL: `VAR_GLOBAL i : INT; p : INT := 4; r : REAL := 1.5; END_VAR` },
    ),
    5773,
  ],
  [
    "a list with the name of an instance, which hides it, and of a program",
    of(
      `FUNCTION_BLOCK M VAR_OUTPUT speed : INT := 8; END_VAR END_FUNCTION_BLOCK
       PROGRAM Other VAR_OUTPUT o : INT := 20; END_VAR END_PROGRAM
       PROGRAM Main VAR a : INT; motor : M; END_VAR a := motor.speed + Other.o + Other.k; END_PROGRAM`,
      {
        Motor: `VAR_GLOBAL speed : INT := 3; END_VAR`,
        Other: `VAR_GLOBAL k : INT := 100; END_VAR`,
      },
    ),
    128,
  ],
];

const REFUSED: [string, Source, RegExp][] = [
  [
    "a name of two lists alone",
    of(`PROGRAM Main VAR a : INT; END_VAR a := x; END_PROGRAM`, {
      G1: `VAR_GLOBAL x : INT; END_VAR`,
      G2: `VAR_GLOBAL x : INT; END_VAR`,
    }),
    /^'X' is declared in several global variable lists: write G1\.X or G2\.X$/,
  ],
  [
    "a name of a qualified_only list alone",
    of(
      `PROGRAM Main VAR a : INT; END_VAR a := G1.x + G1.y; a := x; END_PROGRAM`,
      {
        G1: `{attribute 'qualified_only'}\nVAR_GLOBAL x : INT; y : INT; END_VAR`,
      },
    ),
    /^'X' is of a global variable list with \{attribute 'qualified_only'\}: write G1\.X$/,
  ],
  [
    "a variable the list does not have",
    of(`PROGRAM Main VAR a : INT; END_VAR a := GVL.zz; END_PROGRAM`, {
      GVL: `VAR_GLOBAL x : INT; END_VAR`,
    }),
    /^'ZZ' is not a variable of the global variable list 'GVL'$/,
  ],
];

describe("global variable lists by name", () => {
  for (const writer of WRITERS) {
    for (const [name, source, want] of RUNS)
      it(`${writer}: ${name}`, { timeout: 60_000 }, () => {
        expect(runIn(writer, source, ["a"])).toEqual([want]);
      });
    for (const [name, source, message] of REFUSED)
      it(`${writer}: refused: ${name}`, () => {
        const errors = errorsOf(source, writer);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatch(message);
      });
  }
  it("paths in the controller: LIST.X only where two lists have an X", () => {
    const out = build(
      of(
        `PROGRAM Main VAR a, y : INT; END_VAR a := G1.x + G2.x + G1.y; END_PROGRAM`,
        {
          G1: `VAR_GLOBAL x : INT; y : INT; END_VAR`,
          G2: `VAR_GLOBAL x : INT; z : INT; END_VAR`,
        },
      ),
      "modbee",
    );
    expect(out.errors).toEqual([]);
    expect(out.modbee!.leaves.map((l) => l.path)).toEqual([
      "G1.X",
      "Y",
      "G2.X",
      "Z",
      "P.A",
      "P.Y",
    ]);
  });
});
