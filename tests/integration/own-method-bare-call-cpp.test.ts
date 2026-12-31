// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Autonomy / OpenPLC Project
/**
 * A bare call of a block's own method, when something of the global namespace
 * has the method's name (IEC 61131-3 Ed.3 6.6.5.4, 6.6.7.2.3, 6.9.1).
 */

import { describe, it, expect } from "vitest";
import { analyze, compile } from "../../src/index.js";
import { hasGpp } from "./test-helpers.js";
import { WRITERS, runIn } from "./two-writers.js";

const describeIfGpp = hasGpp ? describe : describe.skip;
const errors = (st: string, o = {}): string[] =>
  compile(st, o).errors.map((e) => e.message);

const BLOCK = `
FUNCTION_BLOCK FB_Base
  VAR n : INT; END_VAR
  VAR_OUTPUT total : INT; END_VAR
  METHOD PUBLIC Stop : INT
    VAR_INPUT amount : INT; END_VAR
    n := n + amount;
    Stop := n;
  END_METHOD
  METHOD PUBLIC Twice : INT
    Twice := Stop(amount := 1) + Stop(amount := 1);
  END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK FB_A EXTENDS FB_Base
  total := Stop(amount := 10);
  Stop(amount := 100);
END_FUNCTION_BLOCK
`;
const PROGRAM = `
PROGRAM Stop
  VAR k : INT; END_VAR
  k := k + 1;
END_PROGRAM
`;

describe("a block's own method called by its bare name", () => {
  it.each([
    ["a program", PROGRAM],
    ["a data type", "TYPE Stop : INT; END_TYPE\n"],
    [
      "a function block",
      "FUNCTION_BLOCK Stop\n VAR k : INT; END_VAR\n k := 1;\nEND_FUNCTION_BLOCK\n",
    ],
    ["a global variable", "VAR_GLOBAL\n  Stop : INT;\nEND_VAR\n"],
    [
      "a global block instance",
      "FUNCTION_BLOCK FB_X\n VAR k : INT; END_VAR\n k := 1;\nEND_FUNCTION_BLOCK\nVAR_GLOBAL\n  Stop : FB_X;\nEND_VAR\n",
    ],
  ])("is the method where %s has its name", (_, other) => {
    for (const st of [other + BLOCK, BLOCK + other]) {
      expect(errors(st)).toEqual([]);
      expect(errors(st, { codesys: true })).toEqual([]);
      expect(
        analyze(st, { externalCodegen: true }).errors.map((e) => e.message),
      ).toEqual([]);
    }
  });

  it("checks the call as the method's", () => {
    const says = (call: string): string[] =>
      analyze(PROGRAM + BLOCK.replace("Stop(amount := 100)", call), {
        externalCodegen: true,
      }).errors.map((e) => e.message);
    for (const args of ["(wrong := 1)", "(amount => k)"]) {
      expect(says(`Stop${args}`)).toEqual(says(`THIS^.Stop${args}`));
      expect(says(`Stop${args}`)).not.toEqual([]);
    }
  });

  it("is no call of a method in itself, where its name is its result", () => {
    const st = BLOCK.replace("n := n + amount;", "Stop(amount := 1);");
    for (const other of ["", PROGRAM])
      expect(
        compile(other + st, { target: "modbee" }).errors.map((e) => e.message),
      ).toEqual([expect.stringMatching(/calls itself through THIS\^\.Stop/i)]);
  });

  it("is the function where one has the name: THIS^ calls the method", () => {
    const st = `
FUNCTION Stop : INT
  VAR_INPUT amount : INT; END_VAR
  Stop := amount;
END_FUNCTION
${BLOCK.replace("Stop(amount := 100)", "THIS^.Stop(amount := 100)")}`;
    const r = compile(st);
    expect(r.errors.map((e) => e.message)).toEqual([]);
    expect(r.cppCode).toMatch(/TOTAL = STOP\(/);
    expect(r.cppCode).toMatch(/this->STOP\w*\(/);
  });
});

describe("a program's own method called by its bare name", () => {
  it("is the method where another program has its name", () => {
    const st = `${PROGRAM}
PROGRAM Main
  VAR r : INT; END_VAR
  METHOD Stop : INT VAR_INPUT v : INT; END_VAR Stop := v + 1; END_METHOD
  METHOD Twice : INT Twice := Stop(v := 1) + Stop(v := 2); END_METHOD
  r := Stop(v := 1) + Twice();
END_PROGRAM
`;
    expect(errors(st)).toEqual([]);
    expect(
      analyze(st, { externalCodegen: true }).errors.map((e) => e.message),
    ).toEqual([]);
  });
});

const PROPERTY = `
FUNCTION_BLOCK FB_P
  VAR n : INT; END_VAR
  PROPERTY PUBLIC Fill : INT
    GET
      Fill := n;
      IF Fill < 0 THEN Fill := 0; END_IF;
    END_GET
    SET
      n := Fill + 1;
    END_SET
  END_PROPERTY
  Fill := 3;
END_FUNCTION_BLOCK
`;
const NAMESAKES: [string, string][] = [
  [
    "a global variable of another type",
    "VAR_GLOBAL\n  Fill : STRING;\nEND_VAR\n",
  ],
  ["a value of an enumeration", "TYPE T_Mode : (Off, Fill); END_TYPE\n"],
  ["a data type", "TYPE Fill : STRUCT a : INT; END_STRUCT END_TYPE\n"],
  [
    "a program",
    "PROGRAM Fill\n  VAR k : INT; END_VAR\n  k := k + 1;\nEND_PROGRAM\n",
  ],
];

describe("a property's own name in its accessors", () => {
  it.each(NAMESAKES)("is the property where %s has it", (_, other) => {
    for (const st of [other + PROPERTY, PROPERTY + other]) {
      expect(errors(st)).toEqual([]);
      expect(errors(st, { codesys: true })).toEqual([]);
      expect(
        analyze(st, { externalCodegen: true }).errors.map((e) => e.message),
      ).toEqual([]);
    }
  });
  it("has the property's type", () => {
    const st = PROPERTY.replace("Fill := n;", "Fill := 'text';");
    expect(errors(st).length).toBeGreaterThan(0);
  });
});

const RUNS: [string, string, number][] = [
  ...NAMESAKES.map(([name, other]): [string, string, number] => [
    `a property's own name in its accessors, and ${name}`,
    `${other}${PROPERTY}
     PROGRAM Main VAR p : FB_P; a : INT; END_VAR p(); a := p.Fill; END_PROGRAM`,
    4,
  ]),
  [
    "a function's and a method's own name, and values of an enumeration",
    `TYPE T_Mode : (Off, Fill, Drain); END_TYPE
     FUNCTION Fill : INT VAR_INPUT v : INT; END_VAR Fill := v; Fill := Fill + 1; END_FUNCTION
     FUNCTION_BLOCK F METHOD Drain : INT Drain := 5; Drain := Drain * 2; END_METHOD END_FUNCTION_BLOCK
     PROGRAM Main VAR f1 : F; a : INT; END_VAR a := Fill(v := 1) + f1.Drain(); END_PROGRAM`,
    12,
  ],
  [
    "a block's own method, and a program",
    `${PROGRAM}${BLOCK}
     PROGRAM Main VAR b : FB_A; a : INT; END_VAR b(); a := b.total + b.Twice(); END_PROGRAM`,
    233,
  ],
  [
    "a program's own method, and another program",
    `${PROGRAM}
     PROGRAM Main VAR a : INT; END_VAR
     METHOD Stop : INT VAR_INPUT v : INT; END_VAR Stop := v + 1; END_METHOD
     METHOD Twice : INT Twice := Stop(v := 1) + Stop(v := 2); END_METHOD
     a := Stop(v := 1) * 10 + Twice(); END_PROGRAM`,
    25,
  ],
];

describeIfGpp("in both outputs", () => {
  for (const writer of WRITERS)
    for (const [name, source, want] of RUNS)
      it(`${writer}: ${name}`, { timeout: 60_000 }, () => {
        expect(runIn(writer, source, ["a"])).toEqual([want]);
      });
});
