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
    // with or without it: STruC++'s own C++ writes such a global st<NAME>
    // (std-function-name-variables-cpp.test.ts)
    const src = `VAR_GLOBAL MID : INT; END_VAR PROGRAM Main END_PROGRAM`;
    expect(messages(src)).toEqual([]);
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

describe("an output of a function block is read-only outside it (IEC 61131-3 6.6.7.2.6)", () => {
  const fbs = `FUNCTION_BLOCK Inner VAR_INPUT go : BOOL; END_VAR VAR_OUTPUT q : BOOL; n : INT; END_VAR q := go; THIS^.n := 1; END_FUNCTION_BLOCK
FUNCTION_BLOCK Outer VAR_INPUT a : Inner; END_VAR VAR_OUTPUT b : Inner; END_VAR END_FUNCTION_BLOCK
FUNCTION_BLOCK Child EXTENDS Inner END_FUNCTION_BLOCK
`;
  const prog = (body: string) =>
    messages(
      `${fbs}PROGRAM Main VAR o : Outer; c : Child; x : BOOL; END_VAR ${body} END_PROGRAM`,
    );
  it("an output written through the instance is refused", () => {
    expect(prog("o.a.q := TRUE;")).toEqual([
      "Cannot assign to 'O.A.Q': 'Q' is an output of 'INNER', read-only outside the block (IEC 61131-3 6.6.7.2.6)",
    ]);
    expect(prog("c.n := 2;").length).toBe(1);
  });
  it("a part of an output is read-only too", () => {
    expect(prog("o.b.go := TRUE;").length).toBe(1);
  });
  it("inputs are written, outputs read, through the path", () => {
    expect(prog("o.a.go := TRUE; x := o.a.q; x := o.b.q; c.go := x;")).toEqual(
      [],
    );
  });
  it("the block writes its own outputs", () => {
    expect(
      messages(
        `${fbs}PROGRAM Main VAR i : Inner; END_VAR i(go := TRUE); END_PROGRAM`,
      ),
    ).toEqual([]);
  });
});
