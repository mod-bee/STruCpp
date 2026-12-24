// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/** What one of the two C++ outputs took and the other did not. */

import { describe, expect, it } from "vitest";
import { WRITERS, build, runIn } from "./two-writers.js";

const RUNS: [string, string, number][] = [
  [
    "a REFERENCE TO an enumeration: bound, read, written, an input",
    `TYPE TC : (RED, GREEN := 5, BLUE); END_TYPE
     FUNCTION F : INT VAR_INPUT r : REFERENCE TO TC; END_VAR r := TC.BLUE; F := TC_TO_INT(r); END_FUNCTION
     PROGRAM Main VAR a : INT; c : TC := TC.GREEN; r : REFERENCE TO TC; END_VAR
       r REF= c; IF r = TC.GREEN THEN a := 1; END_IF a := a * 10 + F(c); IF c = TC.BLUE THEN a := a + 100; END_IF END_PROGRAM`,
    116,
  ],
  [
    "two dimensions of arrays with initial values",
    `PROGRAM Main VAR a : INT; t : ARRAY[1..2, 0..1] OF ARRAY[0..2] OF INT := [[[1, 2, 3], [4, 5, 6]], [[7, 8, 9], [10, 11, 12]]]; END_VAR
       a := t[2, 0][1] * 100 + t[1, 1][2]; END_PROGRAM`,
    806,
  ],
];

describe("both C++ outputs", () => {
  it.each(RUNS)("%s", (_, source, a) => {
    for (const w of WRITERS)
      expect([w, ...runIn(w, source, ["a"])]).toEqual([w, a]);
  });

  it("EXIT outside a loop is an error", () => {
    const source =
      "PROGRAM Main VAR a : INT; END_VAR\nWHILE a < 2 DO EXIT; END_WHILE\nIF a = 0 THEN EXIT; END_IF END_PROGRAM";
    for (const w of WRITERS)
      expect(build(source, w).errors.map((e) => [e.line, e.message])).toEqual([
        [3, "EXIT outside a loop"],
      ]);
  });

  it("a global variable may have the name of a program's instance", () => {
    const source =
      "VAR_GLOBAL P : INT := 4; END_VAR PROGRAM Main VAR a : INT; END_VAR a := P; END_PROGRAM";
    const r = build(source, "modbee");
    expect(r.errors).toEqual([]);
    expect(r.modbee!.header).toMatch(/int16_t P;/);
    expect(r.modbee!.header).toMatch(/MAIN\S* P__INSTANCE\b/);
    expect(r.cppCode).toContain("&IMG.P__INSTANCE");
  });
});
