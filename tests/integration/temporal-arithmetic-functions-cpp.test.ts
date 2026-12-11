/**
 * ADD, SUB, MUL and DIV with durations and dates (IEC 61131-3 Table 30): the
 * call means what the operator means. A ladder or FBD program has no other way
 * to add two durations.
 * Each failed check adds its own power of two; the test wants 0.
 */

import { describe, it, expect } from "vitest";
import { compile } from "../../src/index.js";
import { hasGpp, runE2ETestPipeline } from "./test-helpers.js";

const describeIfGpp = hasGpp ? describe : describe.skip;

const SOURCE = `
FUNCTION F_Arith : DINT
  VAR
    a : TIME := T#1500ms; b : TIME := T#500ms; t : TIME;
    d1 : DT := DT#2026-01-02-00:00:00; d2 : DT := DT#2026-01-01-00:00:00;
    day : DATE := D#2024-02-28; d : DATE; n : INT := 3; r : REAL := 0.5; eno : BOOL; fault : DINT;
  END_VAR
  t := ADD(a, b);
  IF t <> T#2s THEN fault := fault + 1; END_IF;
  t := SUB(a, b);
  IF t <> T#1s THEN fault := fault + 2; END_IF;
  t := MUL(a, n);
  IF t <> T#4500ms THEN fault := fault + 4; END_IF;
  t := DIV(a, 3);
  IF t <> T#500ms THEN fault := fault + 8; END_IF;
  t := MUL(a, r);
  IF t <> T#750ms THEN fault := fault + 16; END_IF;
  t := SUB(d1, d2);
  IF t <> T#24h THEN fault := fault + 32; END_IF;
  IF ADD(d2, T#1d) <> d1 THEN fault := fault + 64; END_IF;
  t := ADD(a, b, b);
  IF t <> T#2500ms THEN fault := fault + 128; END_IF;
  t := ADD(EN := TRUE, IN1 := a, IN2 := b, ENO => eno);
  IF t <> T#2s OR NOT eno THEN fault := fault + 256; END_IF;
  d := day + T#1d;
  IF d <> D#2024-02-29 THEN fault := fault + 512; END_IF;
  d := T#36h + day;
  IF d <> D#2024-02-29 THEN fault := fault + 1024; END_IF;
  d := day - T#1h;
  IF d <> D#2024-02-27 THEN fault := fault + 2048; END_IF;
  t := (day + T#2d) - day;
  IF t <> T#48h THEN fault := fault + 4096; END_IF;
  IF ADD(day, T#2d) <> D#2024-03-01 THEN fault := fault + 8192; END_IF;
  F_Arith := fault;
END_FUNCTION`;

const errors = (expression: string): string[] =>
  compile(
    `PROGRAM P VAR t : TIME; d : DT; i : INT; END_VAR ${expression}; END_PROGRAM`,
    { headerFileName: "generated.hpp" },
  ).errors.map((e) => e.message);

describeIfGpp("ADD, SUB, MUL and DIV of durations and dates", () => {
  it("compute what the operators compute", () => {
    const { stdout, exitCode } = runE2ETestPipeline({
      sourceST: SOURCE,
      testST: "TEST 'arith'\n  ASSERT_EQ(F_Arith(), 0);\nEND_TEST\n",
      testFileName: "test_temporal_functions.st",
      tempDirPrefix: "strucpp-temporal-",
    });
    expect(stdout).not.toContain("FAIL");
    expect(exitCode).toBe(0);
  });
});

describe("the type of ADD, SUB, MUL and DIV with a duration", () => {
  it("is checked like that of the operator", () => {
    expect(errors("t := ADD(t, t)")).toEqual([]);
    expect(errors("t := SUB(d, d)")).toEqual([]);
    expect(errors("i := ADD(t, t)")).toEqual(errors("i := t + t"));
    expect(errors("i := ADD(t, t)")).not.toEqual([]);
  });
});
