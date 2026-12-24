// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * Methods and properties as CODESYS has them: variables of a property's GET and SET ("Object: Property"), methods and
 * properties of a PROGRAM ("below a program or a function block"), and ABSTRACT, FINAL and the access word in any order.
 */

import { describe, expect, it } from "vitest";
import { WRITERS, build, errorsOf, runIn } from "./two-writers.js";

const RUNS: [string, string, number][] = [
  [
    "variables in GET and SET, start again at each call",
    `FUNCTION_BLOCK B VAR v : INT; END_VAR
     PROPERTY P : INT GET VAR t : INT; END_VAR t := t + v * 2; P := t; END_GET
     SET VAR t : INT := 1; END_VAR t := t + P; v := t; END_SET END_PROPERTY END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; b1 : B; END_VAR b1.P := 5; a := b1.P; a := b1.P; END_PROGRAM`,
    12,
  ],
  [
    "a property's constant, array and VAR_STAT; a derived block's own GET of the name",
    `FUNCTION_BLOCK B
     PROPERTY P : INT GET VAR i : INT; s : ARRAY[0..2] OF INT := [1, 2, 3]; END_VAR VAR CONSTANT K : INT := 3; END_VAR
     VAR_STAT n : INT; END_VAR n := n + 1; FOR i := 0 TO 2 DO P := P + s[i] * K; END_FOR P := P + n * 100; END_GET
     END_PROPERTY END_FUNCTION_BLOCK
     FUNCTION_BLOCK D EXTENDS B PROPERTY P : INT GET VAR i : INT := 7; END_VAR P := i; END_GET END_PROPERTY END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; b1, b2 : B; d1 : D; END_VAR a := b1.P; a := b2.P + d1.P; END_PROGRAM`,
    225,
  ],
  [
    "METHOD of a PROGRAM",
    `PROGRAM Main VAR a, n : INT; END_VAR
     METHOD M : INT VAR_INPUT x : INT; END_VAR n := n + 1; M := x * 10 + n; END_METHOD
     a := M(3) + M(4); END_PROGRAM`,
    73,
  ],
  [
    "PROPERTY of a PROGRAM",
    `PROGRAM Main VAR a, n : INT; END_VAR
     PROPERTY P : INT GET P := n * 2; END_GET SET n := P; END_SET END_PROPERTY
     P := 4; a := P; END_PROGRAM`,
    8,
  ],
  [
    "a program's methods: VAR_INST, VAR_STAT, one that calls another, a global, a PRIVATE one",
    `VAR_GLOBAL g : INT := 5; END_VAR
     PROGRAM Main VAR a : INT; t : ARRAY[0..3] OF INT; s : STRING; END_VAR VAR_EXTERNAL g : INT; END_VAR
     METHOD PRIVATE K : INT VAR_INST c : INT := 10; END_VAR VAR_STAT s1 : INT := 100; END_VAR
     c := c + 1; s1 := s1 + 1; g := g + 1; K := c + s1; END_METHOD
     METHOD L : INT L := K() + K() + g; END_METHOD
     METHOD Fill VAR_INPUT v : INT; END_VAR VAR i : INT; END_VAR FOR i := 0 TO 3 DO t[i] := v + i; END_FOR END_METHOD
     METHOD W : STRING W := CONCAT('x', INT_TO_STRING(t[2])); END_METHOD
     Fill(v := 5); s := W(); a := L() + t[3] * 1000 + LEN(s); END_PROGRAM`,
    8235,
  ],
  [
    "a program's located and retained variables, and a block built with FB_Init",
    `FUNCTION_BLOCK F VAR n : INT; END_VAR
     METHOD FB_Init : BOOL VAR_INPUT bInitRetains, bInCopyCode : BOOL; x : INT; END_VAR n := x; END_METHOD
     METHOD G : INT G := n; END_METHOD END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; q AT %QX0.1 : BOOL; i AT %IW1 : INT; f1 : F(x := 9); END_VAR VAR RETAIN k : INT := 2; END_VAR
     METHOD M : INT q := TRUE; k := k + 1; M := k + i + f1.G(); END_METHOD
     a := M(); END_PROGRAM`,
    12,
  ],
  [
    "another program's methods and properties, from a program and a block",
    `TYPE S : STRUCT x, y : INT; END_STRUCT END_TYPE
     PROGRAM Other VAR n : INT := 3; END_VAR
     PROPERTY PUBLIC P : INT GET VAR k : INT := 4; END_VAR P := n + k; END_GET SET n := P; END_SET END_PROPERTY
     METHOD PUBLIC M : S VAR_INPUT i : INT; END_VAR M.x := i; M.y := i * 100; END_METHOD END_PROGRAM
     FUNCTION_BLOCK FB VAR_OUTPUT o : INT; END_VAR VAR r : S; END_VAR r := Other.M(2); o := Other.P + r.y; END_FUNCTION_BLOCK
     PROGRAM Main VAR a, b : INT; f : FB; END_VAR Other.P := 5; f(); b := Other.P; a := f.o + b; END_PROGRAM`,
    218,
  ],
  [
    "PROPERTY ABSTRACT and FINAL, read by a method of the base",
    `FUNCTION_BLOCK ABSTRACT B PROPERTY PUBLIC ABSTRACT P : INT GET END_GET END_PROPERTY
     PROPERTY ABSTRACT Q : INT END_PROPERTY METHOD M : INT Q := 1; M := P * 2 + Q; END_METHOD END_FUNCTION_BLOCK
     FUNCTION_BLOCK D EXTENDS B VAR z : INT; END_VAR
     PROPERTY PUBLIC FINAL P : INT GET VAR k : INT := 5; END_VAR P := k; END_GET END_PROPERTY
     PROPERTY Q : INT GET Q := z; END_GET SET z := Q + 6; END_SET END_PROPERTY END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; d1 : D; END_VAR a := d1.M(); END_PROGRAM`,
    17,
  ],
  [
    "the access word after ABSTRACT or FINAL, and before it",
    `FUNCTION_BLOCK ABSTRACT B METHOD ABSTRACT PUBLIC M : INT END_METHOD
     METHOD FINAL PROTECTED N : INT N := 2; END_METHOD PROPERTY ABSTRACT PUBLIC P : INT GET END_GET END_PROPERTY END_FUNCTION_BLOCK
     FUNCTION_BLOCK FINAL PUBLIC D EXTENDS B METHOD PUBLIC FINAL M : INT M := N() * 10; END_METHOD
     PROPERTY PUBLIC FINAL P : INT GET P := 3; END_GET END_PROPERTY END_FUNCTION_BLOCK
     PROGRAM Main VAR a : INT; d1 : D; END_VAR a := d1.M() + d1.P; END_PROGRAM`,
    23,
  ],
];

const MAIN = `PROGRAM Main VAR a : INT; END_VAR a := 1; END_PROGRAM`;
const REFUSED: [string, string, RegExp][] = [
  [
    "inputs in GET",
    `FUNCTION_BLOCK F PROPERTY P : INT GET VAR_INPUT i : INT; END_VAR P := i; END_GET END_PROPERTY END_FUNCTION_BLOCK ${MAIN}`,
    /^The GET of PROPERTY 'P' has no VAR_INPUT: only variables of its own, under VAR, VAR_TEMP or VAR_STAT$/,
  ],
  [
    "VAR_INST in SET",
    `FUNCTION_BLOCK F PROPERTY P : INT SET VAR_INST i : INT; END_VAR i := P; END_SET END_PROPERTY END_FUNCTION_BLOCK ${MAIN}`,
    /^The SET of PROPERTY 'P' has no VAR_INST/,
  ],
  [
    "an ABSTRACT property in a block that is not",
    `FUNCTION_BLOCK F PROPERTY ABSTRACT P : INT END_PROPERTY END_FUNCTION_BLOCK ${MAIN}`,
    /^PROPERTY 'P' is ABSTRACT but FUNCTION_BLOCK 'F' is not: only an ABSTRACT function block/,
  ],
  [
    "an ABSTRACT property with code",
    `FUNCTION_BLOCK ABSTRACT F PROPERTY ABSTRACT P : INT GET P := 1; END_GET END_PROPERTY END_FUNCTION_BLOCK ${MAIN}`,
    /^PROPERTY 'P' of 'F' is ABSTRACT and has no code of its own/,
  ],
  [
    "an ABSTRACT property that no block implements",
    `FUNCTION_BLOCK ABSTRACT F PROPERTY ABSTRACT P : INT END_PROPERTY END_FUNCTION_BLOCK
     FUNCTION_BLOCK G EXTENDS F END_FUNCTION_BLOCK ${MAIN}`,
    /^FUNCTION_BLOCK 'G' does not implement ABSTRACT property 'P' of 'F'$/,
  ],
  [
    "a FINAL property replaced",
    `FUNCTION_BLOCK F PROPERTY FINAL P : INT GET P := 1; END_GET END_PROPERTY END_FUNCTION_BLOCK
     FUNCTION_BLOCK G EXTENDS F PROPERTY P : INT GET P := 2; END_GET END_PROPERTY END_FUNCTION_BLOCK ${MAIN}`,
    /^Cannot override FINAL property 'P' of 'F'$/,
  ],
  [
    "THIS in a program's method",
    `PROGRAM Main VAR a : INT; END_VAR METHOD M THIS^.a := 1; END_METHOD M(); END_PROGRAM`,
    /^THIS is the instance of a FUNCTION_BLOCK; a method or property of PROGRAM 'MAIN' names its variables/,
  ],
  [
    "a PRIVATE method of another program",
    `PROGRAM Other METHOD PRIVATE M : INT M := 1; END_METHOD END_PROGRAM
     PROGRAM Main VAR a : INT; END_VAR a := Other.M(); END_PROGRAM`,
    /^Cannot call PRIVATE method 'M' of 'OTHER' from outside 'OTHER'/,
  ],
  [
    "a program as a type",
    `PROGRAM Other METHOD M : INT M := 1; END_METHOD END_PROGRAM
     PROGRAM Main VAR a : INT; o : Other; END_VAR a := 1; END_PROGRAM`,
    /^'OTHER' is a PROGRAM, not a type: it is called and read by its name, or make it a FUNCTION_BLOCK$/,
  ],
  [
    "an ABSTRACT method in a program",
    `PROGRAM Main VAR a : INT; END_VAR METHOD ABSTRACT M : INT END_METHOD a := 1; END_PROGRAM`,
    /^Method 'M' is ABSTRACT but PROGRAM 'MAIN' is not ABSTRACT/,
  ],
];

it("a program with methods: AT %I* without an address is reported at its declaration", () => {
  const r = build(
    `PROGRAM Main\nVAR a : INT;\n i AT %I* : INT; END_VAR\nMETHOD M a := i; END_METHOD\nM();\nEND_PROGRAM`,
    "modbee",
  );
  expect(r.errors.map((e) => [e.file, e.line])).toEqual([["main.st", 3]]);
});

describe("variables in a property, members of a program, modifiers in any order", () => {
  for (const writer of WRITERS) {
    for (const [name, source, want] of RUNS)
      it(`${writer}: ${name}`, { timeout: 60_000 }, () => {
        expect(runIn(writer, source, ["a"])).toEqual([want]);
      });
    for (const [name, source, message] of REFUSED)
      it(`${writer}: refused: ${name}`, () => {
        expect(errorsOf(source, writer).join("\n")).toMatch(
          new RegExp(message.source, "m"),
        );
      });
    it(`${writer}: an error in a program's declaration is there once`, () => {
      const r = build(
        `PROGRAM Main\nVAR a : INT;\n b : NoType;\nEND_VAR\nMETHOD M a := 1; END_METHOD\nM();\nEND_PROGRAM`,
        writer,
      );
      expect(r.errors.map((e) => [e.file, e.line])).toEqual([["main.st", 3]]);
    });
    it(`${writer}: a program with methods runs once`, () => {
      const r = build(
        `PROGRAM Two VAR n : INT; END_VAR METHOD M n := 1; END_METHOD M(); END_PROGRAM
         CONFIGURATION K RESOURCE R2 ON PLC TASK U(INTERVAL := T#10ms, PRIORITY := 1);
         PROGRAM A WITH U : Two; PROGRAM B WITH U : Two; END_RESOURCE END_CONFIGURATION`,
        writer,
      );
      expect(r.errors[0]?.message).toMatch(
        /^PROGRAM 'Two' has methods or properties, .* but it runs as A, B: run it once, or make it a FUNCTION_BLOCK$/i,
      );
    });
  }
});
