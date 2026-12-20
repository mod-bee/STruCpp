import { describe, expect, it } from "vitest";
import { analyze } from "../../src/index.js";

// CODESYS "Object: Program": a program is called by name from a program or a function block,
// PLC_PRG(in1 := 2, out1 => erg), and its outputs are read as PLC_PRG.out2. For an external
// code generator the analyzer accepts that and applies a block instance's access rules.
const SUB = `PROGRAM SubPrg
VAR_INPUT in1 : INT; END_VAR
VAR_OUTPUT out1 : INT; END_VAR
VAR n : INT; END_VAR
n := n + 1; out1 := in1 * 2;
END_PROGRAM
`;
const messages = (src: string): string[] =>
  analyze(src, { externalCodegen: true }).errors.map((e) => e.message);

describe("program calls (externalCodegen)", () => {
  it("a call with inputs and outputs, and an output read by name", () => {
    expect(
      messages(
        SUB +
          "PROGRAM Main VAR e : INT; f : INT; END_VAR SubPrg(in1 := 2, out1 => e); f := SubPrg.out1; END_PROGRAM",
      ),
    ).toEqual([]);
  });
  it("an input written by name, and a call from a function block", () => {
    expect(
      messages(
        SUB +
          "FUNCTION_BLOCK FB SubPrg.in1 := 1; SubPrg(); END_FUNCTION_BLOCK PROGRAM Main VAR f : FB; END_VAR f(); END_PROGRAM",
      ),
    ).toEqual([]);
  });
  it("a program's local is protected and its output read-only", () => {
    expect(
      messages(SUB + "PROGRAM Main VAR e : INT; END_VAR e := SubPrg.n; END_PROGRAM").length,
    ).toBeGreaterThan(0);
    expect(
      messages(SUB + "PROGRAM Main SubPrg.out1 := 1; END_PROGRAM").length,
    ).toBeGreaterThan(0);
  });
});
