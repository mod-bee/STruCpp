// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * CODESYS forms of arrays: bounds and indexes that are values of an enumeration without a base type (its base is INT),
 * and an array written as the type of a function, a method or a property.
 */

import { describe, expect, it } from "vitest";
import { WRITERS, runIn } from "./two-writers.js";

const COLOURS =
  "TYPE TC : (RED, GREEN := 5, BLUE); NV : INT (N1 := 1, N2 := 2); END_TYPE\n";
const RUNS: [string, string, number][] = [
  [
    "bounds and indexes from an enumeration",
    `${COLOURS}PROGRAM Main VAR a : INT; t : ARRAY[TC.RED..TC.BLUE] OF INT; c : TC := TC.GREEN; END_VAR
     t[TC.BLUE] := 4; t[c] := 3; a := t[6] * 10 + t[5]; END_PROGRAM`,
    43,
  ],
  [
    "in a TYPE, two dimensions, a reference as the index",
    `${COLOURS}TYPE ARR : ARRAY[TC#RED..TC#BLUE, NV#N1..NV#N2] OF INT; END_TYPE
     PROGRAM Main VAR a : INT; t : ARR; c : TC := BLUE; n : NV := NV#N2; r : REFERENCE TO TC; END_VAR
     FOR a := 0 TO 6 DO t[a, 1] := a; t[a, 2] := 10 * a; END_FOR
     r REF= c; a := t[c, n] + t[TC.GREEN, NV#N1] + t[r, 1]; END_PROGRAM`,
    71,
  ],
  [
    "a function with an array as its result",
    `${COLOURS}FUNCTION F : ARRAY[0..2] OF INT VAR_INPUT x : INT; END_VAR F[0] := x; F[2] := x * 2; END_FUNCTION
     FUNCTION G : ARRAY[TC.RED..TC.GREEN] OF ARRAY[0..1] OF INT G[TC.GREEN][1] := 3; END_FUNCTION
     PROGRAM Main VAR a : INT; t : ARRAY[0..2] OF INT; g : ARRAY[0..5] OF ARRAY[0..1] OF INT; END_VAR
     t := F(4); g := G(); a := g[5][1] * 100 + t[0] * 10 + t[2]; END_PROGRAM`,
    348,
  ],
  [
    "a method and a property with one",
    `FUNCTION_BLOCK B METHOD F : ARRAY[0..2] OF INT F[2] := 7; END_METHOD
       PROPERTY P : ARRAY[1..2] OF INT GET P[2] := 3; END_GET END_PROPERTY END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; b : B; t : ARRAY[0..2] OF INT; u : ARRAY[1..2] OF INT; END_VAR
     t := b.F(); u := b.P; a := t[2] * 10 + u[2]; END_PROGRAM`,
    73,
  ],
];

describe("arrays as CODESYS writes them", () => {
  it.each(RUNS)("%s", (_, source, a) => {
    for (const w of WRITERS)
      expect([w, ...runIn(w, source, ["a"])]).toEqual([w, a]);
  });
});
