// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * A VAR_IN_OUT of the block in its methods and properties: CODESYS compiles it with warning C0371 ("Access to VAR_IN_OUT
 * ... from external context"), IEC 61131-3 6.6.7.2.3 rule 4 has no access. It is the variable of the block's last call;
 * before the first a fault, which __ISVALIDREF tests for (TwinCAT).
 */

import { describe, expect, it } from "vitest";
import { WRITERS, build, errorsOf, runIn, warningsOf } from "./two-writers.js";

const ONE = `FUNCTION_BLOCK B VAR_IN_OUT io : INT; END_VAR METHOD M : INT io := io + 1; M := io; END_METHOD END_FUNCTION_BLOCK`;
const RUNS: [string, string, number][] = [
  [
    "read and written, from outside and from the body",
    `FUNCTION_BLOCK B VAR_IN_OUT io : INT; END_VAR METHOD M : INT io := io + 1; M := io; END_METHOD M(); END_FUNCTION_BLOCK
     PROGRAM Main VAR a, x : INT; b1 : B; END_VAR b1(io := x); a := b1.M(); a := a * 10 + x; END_PROGRAM`,
    22,
  ],
  [
    "a structure, in a property's GET and SET",
    `TYPE S : STRUCT p : INT; END_STRUCT END_TYPE
     FUNCTION_BLOCK B VAR_IN_OUT io : S; END_VAR PROPERTY P : INT GET P := io.p; END_GET SET VAR k : INT := 2; END_VAR io.p := P * k; END_SET END_PROPERTY END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; x : S; b1 : B; END_VAR b1(io := x); b1.P := 7; a := b1.P + x.p; END_PROGRAM`,
    28,
  ],
  [
    "__ISVALIDREF before and after the first call, a value and an instance",
    `FUNCTION_BLOCK C VAR_OUTPUT n : INT; END_VAR n := n + 1; END_FUNCTION_BLOCK
     FUNCTION_BLOCK B VAR_IN_OUT io : INT; c1 : C; END_VAR
     METHOD M : INT IF __ISVALIDREF(io) AND __ISVALIDREF(c1) THEN M := io; ELSE M := 9; END_IF END_METHOD END_FUNCTION_BLOCK
     PROGRAM Main VAR a, x : INT := 5; b1 : B; c1 : C; END_VAR a := b1.M(); b1(io := x, c1 := c1); a := a * 10 + b1.M(); END_PROGRAM`,
    95,
  ],
  [
    "an array, a string, an instance, ARRAY[*], of the base block; one a local variable hides",
    `FUNCTION_BLOCK C VAR_OUTPUT n : INT; END_VAR n := n + 1; END_FUNCTION_BLOCK
     FUNCTION_BLOCK B VAR_IN_OUT t : ARRAY[0..2] OF INT; s : STRING(20); c1 : C; o : ARRAY[*] OF INT; h : INT; END_VAR END_FUNCTION_BLOCK
     FUNCTION_BLOCK D EXTENDS B METHOD M : INT VAR h : INT := 3; END_VAR
     t[1] := t[1] + 4; s := CONCAT(s, 'yz'); c1(); o[2] := 6; M := h + K(); END_METHOD
     METHOD K : INT h := h + 1; K := c1.n; END_METHOD END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; d1 : D; t : ARRAY[0..2] OF INT; s : STRING(20) := 'ab'; c1 : C; o : ARRAY[1..3] OF INT; h : INT := 1; END_VAR
     d1(t := t, s := s, c1 := c1, o := o, h := h); a := d1.M();
     a := a + t[1] * 10 + LEN(s) * 100 + o[2] * 1000 + h * 10000; END_PROGRAM`,
    26444,
  ],
  [
    "through THIS, also where a local variable hides it, and in the body",
    `TYPE S : STRUCT p : INT; END_STRUCT END_TYPE
     FUNCTION_BLOCK C VAR_OUTPUT n : INT; END_VAR n := n + 1; END_FUNCTION_BLOCK
     FUNCTION_BLOCK B VAR_IN_OUT io : S; c1 : C; k : INT; END_VAR
     METHOD M : INT VAR k : INT := 7; END_VAR THIS^.io.p := THIS^.io.p + 1; THIS^.c1(); M := THIS^.k + k; END_METHOD
     THIS^.k := THIS^.k + 1; END_FUNCTION_BLOCK
     PROGRAM Main VAR a, x : INT := 4; s : S; c1 : C; b1 : B; END_VAR
     b1(io := s, c1 := c1, k := x); a := b1.M() + s.p * 100 + c1.n * 1000; END_PROGRAM`,
    1112,
  ],
  [
    "a program's, called by name",
    `PROGRAM Other VAR_IN_OUT io : INT; END_VAR METHOD M : INT M := io * 2; END_METHOD io := io + 1; END_PROGRAM
     PROGRAM Main VAR a, x : INT := 4; END_VAR Other(io := x); a := Other.M(); END_PROGRAM`,
    10,
  ],
];

describe("a method and the VAR_IN_OUT of its block", () => {
  for (const writer of WRITERS) {
    for (const [name, source, want] of RUNS)
      it(`${writer}: ${name}`, { timeout: 60_000 }, () => {
        expect(runIn(writer, source, ["a"])).toEqual([want]);
      });
    it(`${writer}: a warning for each in-out and method, none where it is tested`, () => {
      const w = warningsOf(
        `${ONE} PROGRAM Main VAR a : INT; END_VAR a := 1; END_PROGRAM`,
        writer,
      );
      expect(w).toEqual([
        "'IO' is a VAR_IN_OUT of FUNCTION_BLOCK 'B', which METHOD 'M' uses: it is the variable the last call of 'B' was given, " +
          "and before the first call there is none, which stops the program. Test it with __ISVALIDREF(IO), or give the method an in-out of its own",
      ]);
      expect(warningsOf(RUNS[2]![1], writer).join()).not.toMatch(/ uses: /);
    });
    it(`${writer}: before the first call a fault, not a wild write`, () => {
      const never = `${ONE} PROGRAM Main VAR a : INT; b1 : B; END_VAR a := b1.M(); END_PROGRAM`;
      expect(() => runIn(writer, never, ["a"])).toThrow(/fault 10|IN_OUT used/);
    });
  }
  it("without the CODESYS rules it is an error (IEC 61131-3 6.6.7.2.3 rule 4)", () => {
    expect(
      build(`${ONE} PROGRAM Main END_PROGRAM`, "codegen", {
        codesys: false,
      }).errors.map((e) => e.message),
    ).toEqual([
      "'IO' is a VAR_IN_OUT of FUNCTION_BLOCK 'B', which METHOD 'M' cannot use (IEC 61131-3 6.6.7.2.3 rule 4)",
    ]);
    expect(errorsOf(`${ONE} PROGRAM Main END_PROGRAM`, "modbee")).toEqual([]);
  });
});
