/**
 * Directly represented variables in bodies, IEC 61131-3 6.5.5 Table 16: "The
 * use of directly represented variables is permitted in the body of functions,
 * function blocks, programs, methods" (deprecated functionality). Each address
 * becomes a hidden located global of the type its size gives (X or none BOOL,
 * B BYTE, W WORD, D DWORD, L LWORD); one declared at the address with a type
 * of that width is used instead.
 */
import { describe, expect, it } from "vitest";
import { analyze, compile } from "../../src/index.js";

const cfg = `CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1);
PROGRAM P WITH T : Main; END_RESOURCE END_CONFIGURATION\n`;
const located = (src: string, externalCodegen: boolean) => {
  const r = analyze(src, { externalCodegen });
  const all = [
    ...(r.ast?.globalVarBlocks ?? []),
    ...(r.ast?.configurations.flatMap((c) => c.varBlocks) ?? []),
  ];
  return {
    errors: r.errors.map((e) => e.message),
    globals: all.flatMap((b) =>
      b.declarations.map(
        (d) => `${d.names[0]} AT ${d.address} : ${d.type.name}`,
      ),
    ),
    ast: r.ast,
  };
};

describe("direct addresses in bodies (IEC 61131-3 Table 16)", () => {
  it("reads and writes every size, the size letter optional for a bit", () => {
    const { errors, globals } = located(
      `PROGRAM Main VAR b : BOOL; n : INT; END_VAR
%QX0.0 := NOT %QX0.0; b := %IX0.1; %Q1.3 := TRUE; %QB2 := 5; %QW4 := INT_TO_WORD(n);
%MD8 := %MD8 + 1; %ML16 := 1; END_PROGRAM\n`,
      true,
    );
    expect(errors).toEqual([]);
    expect(globals).toEqual([
      "__DIRECT_QX0_0 AT %QX0.0 : BOOL",
      "__DIRECT_IX0_1 AT %IX0.1 : BOOL",
      "__DIRECT_QX1_3 AT %QX1.3 : BOOL",
      "__DIRECT_QB2 AT %QB2 : BYTE",
      "__DIRECT_QW4 AT %QW4 : WORD",
      "__DIRECT_MD8 AT %MD8 : DWORD",
      "__DIRECT_ML16 AT %ML16 : LWORD",
    ]);
  });
  it("uses a variable declared at the address with a type of that width", () => {
    const { errors, globals } = located(
      `VAR_GLOBAL g AT %QW2 : INT; END_VAR
PROGRAM Main VAR l AT %MX0.1 : BOOL; END_VAR %QW2 := 3; %MX0.1 := TRUE; %MB0 := 1; END_PROGRAM\n`,
      true,
    );
    expect(errors).toEqual([]);
    expect(globals).toEqual(["G AT %QW2 : INT", "__DIRECT_MB0 AT %MB0 : BYTE"]);
  });
  it("works in functions, function blocks and methods", () => {
    const { errors } = located(
      `FUNCTION F : BOOL F := %IX0.3; END_FUNCTION
FUNCTION_BLOCK FB VAR_OUTPUT o : BOOL; END_VAR
METHOD M : BOOL M := %QX0.5; END_METHOD o := %IX0.2; END_FUNCTION_BLOCK
PROGRAM Main VAR f : FB; c : BOOL; END_VAR f(); c := F() AND f.M(); END_PROGRAM\n`,
      true,
    );
    expect(errors).toEqual([]);
  });
  it("puts them in the configuration, with a VAR_EXTERNAL, for the C++ back end", () => {
    const src = `FUNCTION_BLOCK FB %QX0.5 := TRUE; END_FUNCTION_BLOCK
PROGRAM Main VAR f : FB; END_VAR f(); %QX0.0 := %IX0.1; END_PROGRAM\n${cfg}`;
    const { errors, ast } = located(src, false);
    expect(errors).toEqual([]);
    expect(
      ast!.configurations[0]!.varBlocks.flatMap((b) =>
        b.declarations.map((d) => d.names[0]),
      ),
    ).toEqual(["__DIRECT_QX0_0", "__DIRECT_IX0_1", "__DIRECT_QX0_5"]);
    const ext = (
      blocks: { blockType: string; declarations: { names: string[] }[] }[],
    ) =>
      blocks
        .filter((b) => b.blockType === "VAR_EXTERNAL")
        .flatMap((b) => b.declarations.map((d) => d.names[0]));
    expect(ext(ast!.programs[0]!.varBlocks)).toEqual([
      "__DIRECT_QX0_0",
      "__DIRECT_IX0_1",
    ]);
    expect(ext(ast!.functionBlocks[0]!.varBlocks)).toEqual(["__DIRECT_QX0_5"]);
    const c = compile(src, {});
    expect(c.success).toBe(true);
    expect([c.headerCode, c.cppCode].join("\n")).toMatch(
      /locatedVarsCount = 3/,
    );
  });
  it("says what is wrong with an address of more levels", () => {
    expect(
      located(
        `PROGRAM Main VAR x : WORD; END_VAR x := %IW2.5.7; END_PROGRAM\n`,
        true,
      ).errors.join("\n"),
    ).toMatch(/deeper hierarchical addresses are Implementer specific/);
  });
  it("refuses partial access of a direct variable (IEC 61131-3 6.6.1.3), and only that", () => {
    const errors = located(
      `PROGRAM Main VAR b : BYTE; END_VAR b := %MW0.%B1; END_PROGRAM\n`,
      true,
    ).errors;
    expect(errors.join("\n")).toMatch(
      /Partial access shall not be used with a direct variable/,
    );
    expect(errors).toHaveLength(1);
  });
  it("reads a bit given with one level as the bit of the area counted from its first byte (Table 16, 9)", () => {
    const r = analyze(
      `PROGRAM Main VAR a AT %IX9 : BOOL; AT %I10 : BOOL; x : BOOL; END_VAR
x := %MX17; x := %IX10; END_PROGRAM\n`,
      { externalCodegen: true },
    );
    expect(r.errors.map((e) => e.message)).toEqual([]);
    const decls = [
      ...r.ast!.programs[0]!.varBlocks,
      ...r.ast!.globalVarBlocks,
    ].flatMap((b) =>
      b.declarations.map((d) => `${d.names[0]} AT ${d.address}`),
    );
    expect(decls).toContain("A AT %IX1.1");
    expect(decls).toContain("__DIRECT_IX1_2 AT %IX1.2");
    expect(decls).toContain("__DIRECT_MX2_1 AT %MX2.1");
  });
  it("takes a located declaration without a name, which types the direct variable (6.5.5.3)", () => {
    const r = analyze(
      `PROGRAM Main VAR AT %IB12 : REAL; r : REAL; AT %Q1.0 : BOOL; END_VAR
r := %IB12; %QX1.0 := r > 1.0; END_PROGRAM\n`,
      { externalCodegen: true },
    );
    expect(r.errors.map((e) => e.message)).toEqual([]);
    expect(
      r.ast!.programs[0]!.varBlocks.flatMap((b) =>
        b.declarations
          .filter((d) => d.anonymousAt)
          .map((d) => `${d.names[0]} AT ${d.address} : ${d.type.name}`),
      ),
    ).toEqual([
      "__DIRECT_IB12 AT %IB12 : REAL",
      "__DIRECT_QX1_0 AT %QX1.0 : BOOL",
    ]);
    expect(r.ast!.globalVarBlocks).toEqual([]);
  });
  it("refuses a global without a name (Global_Var_Spec)", () => {
    expect(
      located(
        `VAR_GLOBAL AT %MW0 : INT; END_VAR PROGRAM Main END_PROGRAM\n`,
        true,
      ).errors.join("\n"),
    ).toMatch(/A global needs a name/);
  });
});
