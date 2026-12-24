// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * What a statement needs beside it (the place of an output a call leaves out, a default of SEL) does not stand in the
 * way of a RETURN before it, nor of a condition that is worked out elsewhere (ELSIF, UNTIL).
 */

import { describe, expect, it } from "vitest";
import { WRITERS, runIn } from "./two-writers.js";

const F = `
TYPE TS : STRUCT v : INT := 4; w : LREAL; END_STRUCT END_TYPE
VAR_GLOBAL n : INT; g : TS; END_VAR
FUNCTION F : BOOL VAR_INPUT x : LREAL; END_VAR VAR_OUTPUT o : LREAL; s : STRING(9); q : TS; b : BOOL; END_VAR o := x; n := n + 1; F := x > 0.0; END_FUNCTION
FUNCTION P : INT VAR_INPUT s : TS; END_VAR P := s.v; END_FUNCTION
FUNCTION_BLOCK K VAR_INPUT a : ANY; END_VAR VAR_IN_OUT b : BOOL; END_VAR VAR_OUTPUT o : INT; END_VAR
  METHOD PUBLIC M : BOOL VAR_INPUT x : INT; END_VAR VAR_OUTPUT o : INT; t : TIME; END_VAR o := x; n := n + 1; M := TRUE; END_METHOD
  PROPERTY PUBLIC T : TS GET T := g; END_GET SET g := T; END_SET END_PROPERTY
  o := o + 1; n := n + 1;
END_FUNCTION_BLOCK
`;
/** Statements after a RETURN: 7 calls that count, and 10. */
const REST = `F(x := 1.0); c := F(x := 1.0); k(a := n, b := c); c := k.M(x := 1); k.M(2); g := SEL(c, g, g); k.T := g;
  CASE n OF 1..9: c := F(2.0); END_CASE
  IF F(3.0) THEN n := n + 10; END_IF`;
const VARS = "c : BOOL; k : K;";

/** Each kind of body: a program that runs it twice; the first time it returns early. */
const BODIES: [string, string][] = [
  [
    "PROGRAM",
    `PROGRAM Main VAR r : BOOL := TRUE; a, b : INT; ${VARS} END_VAR IF r THEN r := FALSE; a := n; RETURN; END_IF ${REST} b := n; END_PROGRAM`,
  ],
  [
    "FUNCTION_BLOCK",
    `FUNCTION_BLOCK BB VAR_INPUT r : BOOL; END_VAR VAR ${VARS} END_VAR IF r THEN RETURN; END_IF ${REST} END_FUNCTION_BLOCK
     PROGRAM Main VAR a, b : INT; x : BB; END_VAR x(r := TRUE); a := n; x(r := FALSE); b := n; END_PROGRAM`,
  ],
  [
    "METHOD",
    `FUNCTION_BLOCK BB METHOD PUBLIC R : INT VAR_INPUT r1 : BOOL; END_VAR VAR ${VARS} END_VAR IF r1 THEN RETURN; END_IF ${REST} END_METHOD END_FUNCTION_BLOCK
     PROGRAM Main VAR a, b : INT; x : BB; END_VAR x.R(r1 := TRUE); a := n; x.R(r1 := FALSE); b := n; END_PROGRAM`,
  ],
  [
    "FUNCTION",
    `FUNCTION R : INT VAR_INPUT r1 : BOOL; END_VAR VAR ${VARS} END_VAR IF r1 THEN RETURN; END_IF ${REST} END_FUNCTION
     PROGRAM Main VAR a, b : INT; END_VAR R(r1 := TRUE); a := n; R(r1 := FALSE); b := n; END_PROGRAM`,
  ],
  [
    "GET and SET",
    `FUNCTION_BLOCK BB VAR PUBLIC r : BOOL; ${VARS} END_VAR
       PROPERTY PUBLIC G1 : INT GET IF r THEN RETURN; END_IF ${REST} END_GET END_PROPERTY
       PROPERTY PUBLIC S1 : INT SET IF r THEN RETURN; END_IF ${REST} END_SET END_PROPERTY END_FUNCTION_BLOCK
     PROGRAM Main VAR a, b, m, h : INT; x : BB; END_VAR x.r := TRUE; h := x.G1; x.S1 := 1; a := n; x.r := FALSE; h := x.G1; m := n; n := 0; x.S1 := 1; b := n; IF m <> n THEN b := -1; END_IF END_PROGRAM`,
  ],
];

describe("RETURN before calls that leave outputs out", () => {
  it.each(BODIES)("in a %s", (body, source) => {
    for (const w of WRITERS)
      expect([
        w,
        ...runIn(w, F + source, ["a", "b"], body === "PROGRAM" ? 2 : 1),
      ]).toEqual([w, 0, 17]);
  });

  it("such a call in the conditions of ELSIF, UNTIL, WHILE, in CASE and FOR", () => {
    const source = `${F}PROGRAM Main VAR a, b, i : INT; END_VAR
      IF a > 0 THEN RETURN; ELSIF NOT F(1.0) THEN b := 1; ELSIF F(-1.0) THEN b := 2; ELSE b := 3; END_IF
      REPEAT i := i + 1; UNTIL F(INT_TO_LREAL(i) - 3.5) END_REPEAT
      WHILE F(INT_TO_LREAL(i) - 1.5) DO i := i - 1; END_WHILE
      CASE BOOL_TO_INT(F(1.0)) OF 1: b := b + 10; END_CASE
      FOR i := BOOL_TO_INT(F(1.0)) TO BOOL_TO_INT(F(1.0)) + 1 DO b := b + 100; END_FOR
      a := n; END_PROGRAM`;
    for (const w of WRITERS)
      expect([w, ...runIn(w, source, ["a", "b"])]).toEqual([w, 13, 213]);
  });
});
