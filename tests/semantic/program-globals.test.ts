/**
 * VAR_GLOBAL and VAR_GLOBAL CONSTANT within a PROGRAM (IEC 61131-3 Table 47,
 * 8a and 8b): one project-wide global, as CODESYS has it, reached through
 * VAR_EXTERNAL (6.5.2.2, Figure 8) or directly; refused for a program
 * instantiated more than once, where IEC 61131-3 gives each instance its own.
 */
import { describe, it, expect } from "vitest";
import { compile } from "../../src/index.js";

const CFG = (n: number): string =>
  `CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 0); ${Array.from(
    { length: n },
    (_, i) => `PROGRAM I${i} WITH T : Main;`,
  ).join(" ")} END_RESOURCE END_CONFIGURATION`;

const errorsOf = (src: string): string[] =>
  compile(src).errors.map((e) => e.message);

describe("VAR_GLOBAL within a PROGRAM (Table 47, 8a 8b)", () => {
  it("is reached in the program and through VAR_EXTERNAL", () => {
    expect(
      errorsOf(`
FUNCTION_BLOCK FB VAR_EXTERNAL z1 : BYTE; END_VAR z1 := z1 + 1; END_FUNCTION_BLOCK
PROGRAM Main
  VAR_GLOBAL z1: BYTE; END_VAR
  VAR_GLOBAL CONSTANT z2: BYTE := 5; END_VAR
  VAR f : FB; x : BYTE; END_VAR
  f(); x := z1 + z2;
END_PROGRAM ${CFG(1)}`),
    ).toEqual([]);
  });

  it("keeps Figure 8's rule: no plain VAR_EXTERNAL of a VAR_GLOBAL CONSTANT", () => {
    expect(
      errorsOf(`
FUNCTION_BLOCK FB VAR_EXTERNAL z2 : BYTE; END_VAR END_FUNCTION_BLOCK
PROGRAM Main VAR_GLOBAL CONSTANT z2: BYTE := 5; END_VAR VAR f : FB; END_VAR f(); END_PROGRAM ${CFG(1)}`),
    ).toEqual([
      "VAR_EXTERNAL 'Z2' in function block 'FB' refers to a VAR_GLOBAL CONSTANT: declare it VAR_EXTERNAL CONSTANT (IEC 61131-3 Figure 8)",
    ]);
  });

  it("refuses a name the program declares in another section too", () => {
    expect(
      errorsOf(
        `PROGRAM Main VAR_GLOBAL z1: BYTE; END_VAR VAR z1 : INT; END_VAR END_PROGRAM ${CFG(1)}`,
      ),
    ).toEqual([
      "'Z1' is declared twice in PROGRAM 'MAIN': in VAR_GLOBAL and in another section",
    ]);
  });

  it("refuses a program instantiated more than once", () => {
    expect(
      errorsOf(
        `PROGRAM Main VAR_GLOBAL z1: BYTE; END_VAR END_PROGRAM ${CFG(2)}`,
      ).join("\n"),
    ).toMatch(
      /VAR_GLOBAL in PROGRAM 'MAIN' is one variable for the whole project.*instantiated 2 times.*6\.5\.2\.2/,
    );
  });

  it("clashes with a global of the same name", () => {
    expect(
      errorsOf(
        `VAR_GLOBAL z1 : BYTE; END_VAR PROGRAM Main VAR_GLOBAL z1: BYTE; END_VAR END_PROGRAM ${CFG(1)}`,
      ).length,
    ).toBeGreaterThan(0);
  });
});
