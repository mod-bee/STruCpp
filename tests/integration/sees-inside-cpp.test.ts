// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/** CompileOptions.seesInside: the sources of tests reach what access specifiers hide (IEC 61131-3 6.6.5.9, 6.6.5.10). */

import { describe, expect, it } from "vitest";
import { compile } from "../../src/index.js";
import { build, runIn, type Writer } from "./two-writers.js";

const PLANT = `
FUNCTION_BLOCK C VAR_INPUT i : INT; END_VAR VAR_OUTPUT q : INT; END_VAR VAR n : INT; END_VAR n := n + i; q := n; END_FUNCTION_BLOCK
CLASS K VAR v : INT := 2; END_VAR METHOD PRIVATE Get : INT Get := v; END_METHOD END_CLASS
FUNCTION_BLOCK Pump
  VAR On : C; ks : ARRAY[1..2] OF K; END_VAR VAR PRIVATE secret : INT := 7; END_VAR VAR INTERNAL inner : INT := 1; END_VAR
  VAR_TEMP tt : INT; END_VAR
  METHOD PRIVATE Hidden : INT VAR_INPUT k : INT; END_VAR Hidden := secret * k; END_METHOD
  METHOD PROTECTED Half : INT Half := secret / 2; END_METHOD
  PROPERTY PRIVATE Lev : INT GET Lev := secret; END_GET SET secret := Lev; END_SET END_PROPERTY
END_FUNCTION_BLOCK
FUNCTION_BLOCK Big EXTENDS Pump END_FUNCTION_BLOCK
PROGRAM Plant VAR n : INT := 3; b : INT; P1 : Pump; ps : ARRAY[0..1] OF Big; sub : ARRAY[0..1] OF C; END_VAR b := b + 1; END_PROGRAM
`;
const main = (body: string, vars = "", before = "") =>
  `${before} PROGRAM Main VAR a : INT; ${vars} END_VAR ${body} END_PROGRAM`;
const sources = (test: string) => [
  { name: "main.st", text: PLANT },
  { name: "test.st", text: test },
];
const inside = { seesInside: ["test.st"] };

/** What a test does, and what comes out of it. */
const RUNS: [string, string, number][] = [
  [
    "a program's variables",
    main("Plant.n := Plant.n + 1; Plant(); a := Plant.n * 10 + Plant.b;"),
    41,
  ],
  [
    "instances in a program are called",
    main(
      "Plant.P1.On(i := 5); Plant.P1.On(i := 5, q => a); Plant.sub[1](i := 9); a := a + Plant.sub[1].q * 100;",
    ),
    910,
  ],
  [
    "at any depth",
    main(`Plant.P1.On.n := 4; Plant.P1.secret := 6; Plant.ps[1].secret := 5; Plant.ps[1].On.n := 2; Plant.P1.inner := 3;
      a := Plant.P1.On.n + Plant.P1.secret * 10 + Plant.ps[1].secret * 100 + Plant.ps[1].On.n * 1000 + Plant.P1.inner * 10000;`),
    32564,
  ],
  [
    "methods",
    main(
      "a := Plant.P1.Hidden(k := 2) + Plant.P1.Half() * 100 + Plant.ps[0].Hidden(3) + Plant.P1.ks[2].Get() * 1000; Plant.P1.Hidden(1);",
    ),
    2335,
  ],
  [
    "properties",
    main("Plant.P1.Lev := 9; a := Plant.P1.Lev + Plant.P1.secret * 10;"),
    99,
  ],
  [
    "pointers and references",
    main(
      `p := ADR(Plant.P1.secret); p^ := 11; r REF= Plant.P1.On; r(i := 3); q := REF(Plant.n); q^ := 5;
       a := Plant.P1.secret + Plant.P1.On.n * 100 + Plant.n * 1000;`,
      "p : POINTER TO INT; r : REFERENCE TO C; q : REF_TO INT;",
    ),
    5311,
  ],
  [
    "an in-out and an output",
    main(
      "G(x := Plant.P1.secret, y => Plant.P1.On.n); a := Plant.P1.secret * 10 + Plant.P1.On.n;",
      "",
      "FUNCTION G : INT VAR_IN_OUT x : INT; END_VAR VAR_OUTPUT y : INT; END_VAR x := x + 1; y := 4; END_FUNCTION",
    ),
    84,
  ],
  [
    "from a function, a block and a method",
    main(
      "t(); a := F() + t.o;",
      "t : T;",
      `FUNCTION F : INT Plant.P1.secret := Plant.P1.secret + 3; F := Plant.P1.secret; END_FUNCTION
       FUNCTION_BLOCK T VAR_OUTPUT o : INT; END_VAR METHOD M : INT M := Plant.P1.Hidden(k := 10); END_METHOD
         o := M(); Plant.P1.secret := 1; END_FUNCTION_BLOCK`,
    ),
    74,
  ],
];
/** Instances of the test's own: these run in the C++ classes too. */
const OWN: [string, string, number][] = [
  [
    "an instance of the test's own",
    main(
      "x.secret := 1; x.On(i := 2); a := x.On.q + x.Hidden(5) * 10;",
      "x : Big;",
    ),
    52,
  ],
  [
    "the initialization list",
    main(
      "a := x.secret + x.On.n * 100;",
      "x : Pump := (secret := 4, On := (n := 2));",
    ),
    204,
  ],
];

describe("sources that see inside", () => {
  const check = (w: Writer, test: string, a: number) => {
    // without the option the same is refused
    const refused = build(sources(test), w).errors;
    expect(refused.length).toBeGreaterThan(0);
    for (const e of refused) {
      expect(e.file).toBe("test.st");
      expect(e.message).toMatch(
        /PRIVATE|PROTECTED|INTERNAL|a local variable of PROGRAM/,
      );
    }
    expect(runIn(w, sources(test), ["a"], 1, "", inside)).toEqual([a]);
  };
  it.each(RUNS)("%s", (_, test, a) => check("modbee", test, a));
  it.each(OWN)("%s", (_, test, a) => {
    check("modbee", test, a);
    check("codegen", test, a);
  });

  it("only those named, and every other rule stays", () => {
    const errors = (body: string, more = inside) =>
      build(sources(main(body)), "modbee", more).errors.map((e) => e.message);
    expect(
      errors("a := Plant.P1.secret;", { seesInside: ["other.st"] })[0],
    ).toMatch(/^'PLANT\.P1\.SECRET' is a PRIVATE/);
    expect(errors("a := Plant.P1.tt;")[0]).toMatch(/VAR_TEMP of 'PUMP'/);
    expect(errors("a := Plant.P1.zz;")).toEqual([
      "'ZZ' is not a member of function block type PUMP",
    ]);
    expect(errors("Plant.P1.zz();")).toEqual(["'PUMP' has no method 'ZZ'"]);
    expect(errors("a := Plant.zz;")).toEqual([
      "'ZZ' is not a variable of program 'PLANT'",
    ]);
    // the tested source does not see into its own blocks
    const own = `${PLANT} PROGRAM Main VAR a : INT; END_VAR Plant.n := 1; END_PROGRAM`;
    expect(
      build(
        [
          { name: "main.st", text: own },
          { name: "test.st", text: "" },
        ],
        "modbee",
        inside,
      ).errors[0]?.message,
    ).toMatch(/^Cannot assign to 'PLANT\.N'/);
  });

  it("a program's instances by their names", () => {
    const errors = (test: string, tested = "") =>
      compile(
        `${PLANT} FUNCTION_BLOCK S VAR a : INT; END_VAR ${tested} END_FUNCTION_BLOCK
         CONFIGURATION X RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1);
         PROGRAM P WITH T : Main; PROGRAM Q WITH T : Plant; PROGRAM Z WITH T : Plant; END_RESOURCE END_CONFIGURATION`,
        {
          fileName: "main.st",
          codesys: true,
          target: "modbee",
          additionalSources: [{ fileName: "test.st", source: main(test) }],
          ...inside,
        },
      );
    const ok = errors("Q.n := 4; Z.P1.On(i := 1); a := Q.n + Z.P1.On.n;");
    expect(ok.errors).toEqual([]);
    const body = ok.modbee!.units.map((u) => u.source).join("\n");
    expect(body).toMatch(/IMG\.Q\.N = /);
    expect(body).toMatch(/IMG\.Z\.P1\.ON/);
    expect(errors("a := Plant.n;").errors[0]?.message).toMatch(
      /^program PLANT runs as Q, Z/,
    );
    expect(
      errors("a := 1;", "a := Q.n; Q();").errors.map((e) => e.message),
    ).toEqual(["Undeclared variable 'Q'", "Undeclared variable 'Q'"]);
  });
});
