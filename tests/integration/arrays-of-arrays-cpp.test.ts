// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/** ARRAY[..] OF ARRAY[..] OF T written in a declaration (CODESYS "Data Type: ARRAY", "Array of arrays"). */

import { describe, expect, it } from "vitest";
import { compile, parse } from "../../src/index.js";
import { WRITERS, errorsOf, runIn } from "./two-writers.js";

const RUNS: [string, string, number][] = [
  [
    "a variable, its rows and elements",
    `PROGRAM Main VAR a : INT; s : ARRAY[1..2] OF ARRAY[1..2] OF INT := [[1, 2], [3, 4]]; t : ARRAY[1..2] OF INT; END_VAR
       t := s[2]; s[1] := t; a := s[1][2] * 10 + s[2][1]; END_PROGRAM`,
    43,
  ],
  [
    "in a TYPE, three deep, in a structure, a global with a constant's bound, an input, through pointers",
    `TYPE M3 : ARRAY[0..1] OF ARRAY[0..1] OF ARRAY[0..2] OF INT := [[[1, 2, 3], [4, 5, 6]], [[7, 8, 9], [10, 11, 12]]]; END_TYPE
     TYPE S3 : STRUCT v : ARRAY[1..2] OF ARRAY[0..2] OF INT; END_STRUCT END_TYPE
     VAR_GLOBAL CONSTANT N : INT := 2; END_VAR
     VAR_GLOBAL gg : ARRAY[0..1] OF ARRAY[0..N] OF INT; END_VAR
     FUNCTION_BLOCK FB1 VAR_INPUT i : ARRAY[0..1] OF ARRAY[0..2] OF INT; END_VAR VAR_OUTPUT o : INT; END_VAR o := i[1][2]; END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; m : M3; x : S3; k : INT := 1; f : FB1; g1, g2 : ARRAY[0..1] OF ARRAY[0..2] OF INT;
       p : ARRAY[0..1] OF POINTER TO ARRAY[0..2] OF INT; q : POINTER TO ARRAY[0..1] OF ARRAY[0..2] OF INT; END_VAR
       p[1] := ADR(m[1][0]); q := ADR(g1); g1[1][2] := 7; gg[1][N] := 5; f(i := g1); g2 := g1; g2[0] := m[1][1]; x.v[2] := g2[0];
       a := p[1]^[2] * 1000 + g2[k][2] * 100 + x.v[2][2] + q^[1][2] + f.o + gg[1][2]; END_PROGRAM`,
    9731,
  ],
  [
    "of blocks, and as an ARRAY[*]",
    `FUNCTION_BLOCK FB1 VAR PUBLIC n : INT; END_VAR n := n + 1; END_FUNCTION_BLOCK
     FUNCTION SUM : INT VAR_IN_OUT x : ARRAY[*] OF ARRAY[1..2] OF INT; END_VAR VAR i : DINT; END_VAR
       FOR i := LOWER_BOUND(x, 1) TO UPPER_BOUND(x, 1) DO SUM := SUM + x[i][2]; END_FOR END_FUNCTION
     PROGRAM Main VAR a : INT; f : ARRAY[1..2] OF ARRAY[1..2] OF FB1; v : ARRAY[1..3] OF ARRAY[1..2] OF INT := [3([1, 5])]; END_VAR
       f[2][1](); f[2][1](); a := f[2][1].n * 100 + SUM(v); END_PROGRAM`,
    215,
  ],
];

describe("arrays of arrays", () => {
  it.each(RUNS)("%s", (_, source, a) => {
    for (const w of WRITERS)
      expect([w, ...runIn(w, source, ["a"])]).toEqual([w, a]);
  });

  it("no message names the inner array's own type", () => {
    const r = compile(
      "PROGRAM Main VAR s : ARRAY[1..2] OF ARRAY[1..2] OF INT; END_VAR s[1][1] := 1; END_PROGRAM",
      { target: "modbee", codesys: true, iecIdentifiers: true },
    );
    expect([...r.errors, ...r.warnings].map((e) => e.message)).toEqual([]);
  });

  it("the inner array's type is not among the parsed source's own", () => {
    const { ast } = parse(
      "PROGRAM Main VAR s : ARRAY[1..2] OF ARRAY[1..2] OF INT; END_VAR END_PROGRAM",
    );
    expect(ast?.types).toEqual([]);
  });

  it("other bounds are another type, an element is not a row", () => {
    const main = (body: string) =>
      `PROGRAM Main VAR s : ARRAY[1..2] OF ARRAY[1..2] OF INT; t : ARRAY[1..2] OF ARRAY[1..3] OF INT; END_VAR ${body} END_PROGRAM`;
    expect(errorsOf(main("s := t;"), "modbee")).toEqual([
      "type mismatch: ARRAY[1..2] OF ARRAY[1..3] OF INT to ARRAY[1..2] OF ARRAY[1..2] OF INT",
    ]);
    for (const w of WRITERS)
      expect(errorsOf(main("s[1] := 5;"), w)).toEqual([
        "Cannot assign INT to ARRAY[1..2] OF INT",
      ]);
  });
});
