// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * An instance a block inherits, called in the derived block: a VAR section is PROTECTED by default, so the derived
 * block reaches it (IEC 61131-3 6.6.5.10; 6.6.5.5.2 rule 2).
 */

import * as fs from "fs";
import * as path from "path";
import { describe, expect, it } from "vitest";
import { WRITERS, errorsOf, runIn } from "./two-writers.js";

const COUNTER = `FUNCTION_BLOCK C VAR_INPUT i : INT; END_VAR VAR_OUTPUT q : INT; END_VAR VAR n : INT; END_VAR
  METHOD Reset : INT VAR_INPUT v : INT; END_VAR n := v; q := v; Reset := v + 1; END_METHOD
  n := n + i; q := n; END_FUNCTION_BLOCK
`;
const MAIN =
  "\nPROGRAM Main VAR a : INT; x : B; END_VAR x(); a := x.o; END_PROGRAM";

const RUNS: [string, string, number][] = [
  [
    "in the body and in a method, its outputs taken",
    `FUNCTION_BLOCK A VAR t : C; END_VAR END_FUNCTION_BLOCK
     FUNCTION_BLOCK B EXTENDS A VAR_OUTPUT o : INT; END_VAR METHOD M t(i := 5, q => o); END_METHOD
       M(); t(i := 1); o := o * 10 + t.q; END_FUNCTION_BLOCK`,
    56,
  ],
  [
    "over two levels of EXTENDS, by position",
    `FUNCTION_BLOCK A VAR t : C; END_VAR END_FUNCTION_BLOCK
     FUNCTION_BLOCK A2 EXTENDS A VAR y : INT; END_VAR END_FUNCTION_BLOCK
     FUNCTION_BLOCK B EXTENDS A2 VAR_OUTPUT o : INT; END_VAR METHOD M t(i := 5, q => o); END_METHOD
       M(); t(1, q => y); o := o * 10 + y; END_FUNCTION_BLOCK`,
    56,
  ],
  [
    "elements of an array of instances",
    `FUNCTION_BLOCK A VAR ts : ARRAY[1..3] OF C; k : INT; END_VAR END_FUNCTION_BLOCK
     FUNCTION_BLOCK B EXTENDS A VAR_OUTPUT o : INT; END_VAR METHOD M ts[2](i := 7, q => o); END_METHOD
       FOR k := 1 TO 3 DO ts[k](i := k); END_FOR M(); o := o * 10 + ts[3].q; END_FUNCTION_BLOCK`,
    93,
  ],
  [
    "methods of an instance and of an element",
    `FUNCTION_BLOCK A VAR t : C; ts : ARRAY[0..1] OF C; END_VAR END_FUNCTION_BLOCK
     FUNCTION_BLOCK B EXTENDS A VAR_OUTPUT o : INT; END_VAR METHOD M : INT M := t.Reset(20) + ts[1].Reset(v := 2); END_METHOD
       o := M(); t.Reset(v := 9); t(i := 1); ts[1](i := 1); o := o + t.q * 100 + ts[1].q * 1000; END_FUNCTION_BLOCK`,
    4024,
  ],
  [
    "through THIS^ and SUPER^, in a property",
    `FUNCTION_BLOCK A VAR t : C; END_VAR END_FUNCTION_BLOCK
     FUNCTION_BLOCK B EXTENDS A VAR_OUTPUT o : INT; END_VAR
       PROPERTY P : INT GET t(i := 3); P := t.q; END_GET END_PROPERTY
       THIS^.t(i := 10); SUPER^.t(20, q => o); o := o * 10 + THIS^.P; END_FUNCTION_BLOCK`,
    333,
  ],
  [
    "named like a global variable and like functions",
    `VAR_GLOBAL t : INT := 7; END_VAR
     FUNCTION F : INT F := 1; END_FUNCTION
     FUNCTION_BLOCK A VAR t, LIMIT, F, ABS : C; END_VAR END_FUNCTION_BLOCK
     FUNCTION_BLOCK B EXTENDS A VAR_OUTPUT o : INT; END_VAR
       t(i := 4); LIMIT(i := 3); F(i := 5); ABS(i := 6); o := t.q + LIMIT.q * 10 + F.q * 100 + ABS.q * 1000; END_FUNCTION_BLOCK`,
    6534,
  ],
];

describe("an inherited instance is called in the derived block", () => {
  it.each(RUNS)("%s", (_, source, a) => {
    for (const w of WRITERS)
      expect([w, ...runIn(w, COUNTER + source + MAIN, ["a"])]).toEqual([w, a]);
  });

  it("a standard timer", () => {
    const text = fs.readFileSync(
      path.resolve(__dirname, "../../libs/sources/iec-standard-fb/timer.st"),
      "utf8",
    );
    const source = [
      {
        name: "main.st",
        text: `FUNCTION_BLOCK A VAR t : TON; END_VAR END_FUNCTION_BLOCK
          FUNCTION_BLOCK B EXTENDS A VAR_OUTPUT o : INT; END_VAR t(IN := TRUE, PT := T#0s); IF t.Q THEN o := 1; END_IF END_FUNCTION_BLOCK
          ${MAIN}`,
      },
      { name: "timer.st", text },
    ];
    for (const w of WRITERS) expect(errorsOf(source, w)).toEqual([]);
  });

  it("not a PRIVATE one, and its inputs are checked", () => {
    const block = (section: string, body: string) =>
      `${COUNTER}FUNCTION_BLOCK A ${section} t : C; ts : ARRAY[0..1] OF C; END_VAR END_FUNCTION_BLOCK
       FUNCTION_BLOCK B EXTENDS A VAR_OUTPUT o : INT; END_VAR ${body} END_FUNCTION_BLOCK ${MAIN}`;
    for (const w of WRITERS) {
      const refused = errorsOf(
        block("VAR PRIVATE", "t(i := 3); ts[1](i := 1); THIS^.t(i := 3);"),
        w,
      );
      expect(refused.map((m) => m.slice(0, 46))).toEqual([
        "'T' is a PRIVATE variable of 'A' and cannot be",
        "'TS' is a PRIVATE variable of 'A' and cannot b",
        "'THIS.T' is a PRIVATE variable of 'A' and cann",
      ]);
      expect(errorsOf(block("VAR", "t(zz := 3);"), w)).toEqual([
        "Function block 'C' has no input 'ZZ' (its inputs are I)",
      ]);
    }
  });
});
