import { describe, expect, it } from "vitest";
import { analyze } from "../../src/index.js";

const messages = (
  src: string,
  o: { codesys?: boolean; externalCodegen?: boolean } = {},
): string[] => analyze(src, o).errors.map((e) => e.message);

describe("codesys option", () => {
  const enumToInt = `TYPE M : (Idle, Run := 5, Done); END_TYPE
PROGRAM Main VAR m : M := Run; z : INT; END_VAR z := m; END_PROGRAM`;
  it("an enumeration without a base type reads as INT", () => {
    expect(messages(enumToInt)).toEqual(["Cannot assign M to INT"]);
    expect(messages(enumToInt, { codesys: true })).toEqual([]);
  });
  it("still refuses an INT variable assigned to an enumeration", () => {
    const src = `TYPE M : (Idle, Run := 5); END_TYPE
PROGRAM Main VAR m : M; z : INT; END_VAR m := z; END_PROGRAM`;
    expect(messages(src, { codesys: true }).length).toBeGreaterThan(0);
  });
  it("a located variable in a function block's VAR", () => {
    const src = `FUNCTION_BLOCK FB VAR lamp AT %QX0.1 : BOOL; END_VAR END_FUNCTION_BLOCK
PROGRAM Main VAR f : FB; END_VAR f(); END_PROGRAM`;
    expect(
      messages(src).some((m) => /not allowed in FUNCTION_BLOCK/.test(m)),
    ).toBe(true);
    expect(messages(src, { codesys: true })).toEqual([]);
  });
});

describe("CODESYS enumeration base type after the list", () => {
  it("(Small, Big := 100000) DINT is a DINT data type with named values", () => {
    const r = analyze(`TYPE E : (Small, Big := 100000) DINT := Small; END_TYPE
PROGRAM Main VAR e : E; d : DINT; END_VAR e := E.Big; d := e; END_PROGRAM`);
    expect(r.errors.map((e) => e.message)).toEqual([]);
  });
});

describe("conversions from 64-bit time types", () => {
  it("LTIME_TO_LINT", () => {
    expect(
      messages(
        `PROGRAM Main VAR l : LINT; t : LTIME; END_VAR l := LTIME_TO_LINT(t); END_PROGRAM`,
      ),
    ).toEqual([]);
  });
});

describe("externalCodegen option", () => {
  it("a global may be named as a standard function's C++ name", () => {
    const src = `VAR_GLOBAL MID : INT; END_VAR PROGRAM Main END_PROGRAM`;
    expect(messages(src).length).toBe(1);
    expect(messages(src, { externalCodegen: true })).toEqual([]);
  });
});

describe("IEC 61131-3 6.4.4.3: named values as array bounds", () => {
  it("T#A and T.A of a data type with named values", () => {
    const src = `TYPE TL : INT (Red := 1, Amber, Green := 5); END_TYPE
PROGRAM Main VAR a : ARRAY[TL#Red..TL#Green] OF INT; b : ARRAY[TL.Amber..TL.Green] OF INT; END_VAR END_PROGRAM`;
    expect(messages(src)).toEqual([]);
  });
  it("not the values of an enumeration without a base type", () => {
    const src = `TYPE E : (A, B, C); END_TYPE PROGRAM Main VAR a : ARRAY[E.A..E.C] OF INT; END_VAR END_PROGRAM`;
    expect(messages(src)).toEqual([
      "An array bound must be an integer constant",
    ]);
  });
  it("a type declared in another source", () => {
    const r = analyze(
      `PROGRAM Main VAR a : ARRAY[TL#Red..TL#Green] OF INT; END_VAR END_PROGRAM`,
      {
        additionalSources: [
          {
            fileName: "t.st",
            source: "TYPE TL : INT (Red := 1, Green := 3); END_TYPE",
          },
        ],
      },
    );
    expect(r.errors.map((e) => e.message)).toEqual([]);
  });
});

describe("incompleteCalls option (IEC 61131-3 6.6.1.4.2)", () => {
  const fn = `FUNCTION F : INT VAR_INPUT a : INT; b : INT; END_VAR F := a + b; END_FUNCTION`;
  it("a formal call may leave inputs out", () => {
    const src = `${fn} PROGRAM Main VAR x : INT; END_VAR x := F(b := 2); x := F(); END_PROGRAM`;
    expect(messages(src).length).toBe(2);
    expect(messages(src, { incompleteCalls: true })).toEqual([]);
  });
  it("a non-formal call still gives every input without an initial value", () => {
    const src = `${fn} PROGRAM Main VAR x : INT; END_VAR x := F(1); END_PROGRAM`;
    expect(messages(src, { incompleteCalls: true }).length).toBe(1);
  });
});
