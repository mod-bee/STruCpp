/**
 * References to derived function blocks and the assignment attempt with
 * references (IEC 61131-3 6.6.8.4, 6.6.6.7 Table 52 feature 2), compiled and
 * run as C++ with the standard's own examples. CLASS is written as
 * FUNCTION_BLOCK.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { compile } from "../../src/index.js";
import { hasGpp, createPCH, compileAndRunStandalone } from "./test-helpers.js";

const describeIfGpp = hasGpp ? describe : describe.skip;

function errorsOf(source: string): string[] {
  return compile(source).errors.map((e) => e.message);
}

function runProgram(
  tempDir: string,
  pchPath: string,
  source: string,
  name: string,
): string {
  const result = compile(source);
  if (!result.success) {
    throw new Error(
      result.errors.map((e) => `${e.line}: ${e.message}`).join("\n"),
    );
  }
  return compileAndRunStandalone({
    tempDir,
    pchPath,
    headerCode: result.headerCode,
    cppCode: result.cppCode,
    testName: name,
    mainCode: `#include <cstdio>
int main() {
  strucpp::Program_P p;
  p.run();
  std::printf("%lld\\n", (long long)p.RESULT.get());
  return 0;
}`,
  });
}

// 6.6.8.4 Example 1, with the call RM^() the text describes ("the call of a
// function block ... via a dereferentiation of a reference")
const LIGHTROOM = `
FUNCTION_BLOCK LIGHTROOM
  VAR_OUTPUT LIGHT: BOOL; END_VAR
  VAR_INPUT DAYTIME: BOOL; END_VAR
  LIGHT:= NOT(DAYTIME);
END_FUNCTION_BLOCK
FUNCTION_BLOCK LIGHT2ROOM EXTENDS LIGHTROOM
  VAR_OUTPUT LIGHT2: BOOL; END_VAR
  SUPER();
  LIGHT2:= NOT(DAYTIME);
END_FUNCTION_BLOCK
FUNCTION_BLOCK ROOM_CTRL
  VAR_INPUT RM: REF_TO LIGHTROOM; DAY : BOOL; END_VAR
  IF RM <> NULL THEN
    RM^.DAYTIME:= DAY;
    RM^();
  END_IF
END_FUNCTION_BLOCK
`;

// Table 52 Example 3's declarations, with a method that tells the types apart
const CLASSES = `
INTERFACE ITF1 METHOD M1 : INT END_METHOD END_INTERFACE
INTERFACE ITF2 METHOD M2 : INT END_METHOD END_INTERFACE
INTERFACE ITF3 METHOD M3 : INT END_METHOD END_INTERFACE
FUNCTION_BLOCK ClBase IMPLEMENTS ITF1, ITF2
  METHOD M1 : INT M1 := 1; END_METHOD
  METHOD M2 : INT M2 := 2; END_METHOD
  METHOD Who : INT Who := 10; END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK ClDerived EXTENDS ClBase
  METHOD OVERRIDE Who : INT Who := 20; END_METHOD
END_FUNCTION_BLOCK
`;

describeIfGpp("references to derived blocks (6.6.8.4, Table 52) in C++", () => {
  let tempDir: string;
  let pchPath: string;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-refpoly-"));
    pchPath = createPCH(tempDir);
  });

  afterAll(() => {
    if (tempDir && fs.existsSync(tempDir))
      fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("binds a call through a REF_TO a base dynamically (6.6.8.4 Example 1)", () => {
    const out = runProgram(
      tempDir,
      pchPath,
      `${LIGHTROOM}
PROGRAM P
  VAR MyRoom1: LIGHTROOM; MyRoom2: LIGHT2ROOM; My_Room_Ctrl: ROOM_CTRL; RESULT : DINT; END_VAR
  My_Room_Ctrl(RM:= REF(MyRoom1), DAY := FALSE);
  My_Room_Ctrl(RM:= REF(MyRoom2), DAY := FALSE);
  RESULT := BOOL_TO_DINT(MyRoom1.LIGHT) * 100 + BOOL_TO_DINT(MyRoom2.LIGHT) * 10 + BOOL_TO_DINT(MyRoom2.LIGHT2);
END_PROGRAM`,
      "lightroom",
    );
    expect(out.trim()).toBe("111");
  });

  it("calls a method through a REF_TO a base on a derived instance", () => {
    const out = runProgram(
      tempDir,
      pchPath,
      `${CLASSES}
PROGRAM P
  VAR d : ClDerived; b : ClBase; r : REF_TO ClBase; RESULT : DINT; END_VAR
  r := REF(d); RESULT := r^.Who();
  r := REF(b); RESULT := RESULT * 100 + r^.Who();
END_PROGRAM`,
      "method_ref",
    );
    expect(out.trim()).toBe("2010");
  });

  it("runs Table 52 Example 3: downcasts and casts from interfaces", () => {
    const out = runProgram(
      tempDir,
      pchPath,
      `${CLASSES}
PROGRAM P
  VAR
    instBase: ClBase; instDerived: ClDerived;
    rinstBase1, rinstBase2: REF_TO ClBase;
    rinstDerived1, rinstDerived2: REF_TO ClDerived;
    rinstDerived3, rinstDerived4: REF_TO ClDerived;
    interf1: ITF1; interf2: ITF2;
    RESULT : DINT;
  END_VAR
  rinstBase1:= REF(instBase);
  rinstBase2:= REF(instDerived);
  rinstDerived1 ?= rinstBase1;   // NULL
  rinstDerived2 ?= rinstBase2;   // instDerived
  interf1:= instBase;
  interf2:= instDerived;
  rinstDerived3 ?= interf1;      // NULL
  rinstDerived4 ?= interf2;      // instDerived
  RESULT := BOOL_TO_DINT(rinstDerived1 = NULL) * 1000 + BOOL_TO_DINT(rinstDerived2 = REF(instDerived)) * 100
    + BOOL_TO_DINT(rinstDerived3 = NULL) * 10 + BOOL_TO_DINT(rinstDerived4 = REF(instDerived));
  RESULT := RESULT * 100 + rinstDerived4^.Who();
END_PROGRAM`,
      "table52_ex3",
    );
    expect(out.trim()).toBe("111120");
  });

  it("casts a reference up, to unrelated blocks, and to an interface", () => {
    const out = runProgram(
      tempDir,
      pchPath,
      `${CLASSES}
FUNCTION_BLOCK Other END_FUNCTION_BLOCK
PROGRAM P
  VAR
    d : ClDerived; o : Other;
    rd : REF_TO ClDerived; rb : REF_TO ClBase; ro : REF_TO Other;
    i2 : ITF2; i3 : ITF3;
    RESULT : DINT;
  END_VAR
  rd := REF(d);
  rb ?= rd;                      // an upcast: always the instance
  ro := REF(o);
  rd ?= ro;                      // unrelated: NULL
  i2 ?= rb;                      // ClBase implements ITF2
  i3 ?= rb;                      // nothing implements ITF3: NULL
  RESULT := BOOL_TO_DINT(rb = REF(d)) * 1000 + BOOL_TO_DINT(rd = NULL) * 100
    + BOOL_TO_DINT(i2 <> NULL) * 10 + BOOL_TO_DINT(i3 = NULL);
  RESULT := RESULT * 10 + i2.M2();
END_PROGRAM`,
      "ref_cases",
    );
    expect(out.trim()).toBe("11112");
  });
});

describe("references to derived blocks: what is refused", () => {
  it("refuses a derived block that adds an in-out (6.6.8.4)", () => {
    expect(
      errorsOf(`
FUNCTION_BLOCK B VAR_INPUT x : INT; END_VAR END_FUNCTION_BLOCK
FUNCTION_BLOCK D EXTENDS B VAR_IN_OUT io : INT; END_VAR END_FUNCTION_BLOCK
PROGRAM P VAR d : D; r : REF_TO B; END_VAR r := REF(d); END_PROGRAM`).join(
        "\n",
      ),
    ).toMatch(
      /D has the in-out 'IO', which B does not have \(IEC 61131-3 6.6.8.4\)/,
    );
  });

  it("allows a derived block that adds inputs and outputs (Implementer specific)", () => {
    expect(
      errorsOf(`
FUNCTION_BLOCK B VAR_INPUT x : INT; END_VAR END_FUNCTION_BLOCK
FUNCTION_BLOCK D EXTENDS B VAR_INPUT y : INT; END_VAR VAR_OUTPUT q : INT; END_VAR END_FUNCTION_BLOCK
PROGRAM P VAR d : D; r : REF_TO B; END_VAR r := REF(d); END_PROGRAM`),
    ).toEqual([]);
  });

  it("refuses a reference to a base where one to a derived block is wanted", () => {
    expect(
      errorsOf(`
FUNCTION_BLOCK B END_FUNCTION_BLOCK
FUNCTION_BLOCK D EXTENDS B END_FUNCTION_BLOCK
PROGRAM P VAR b : B; r : REF_TO D; END_VAR r := REF(b); END_PROGRAM`).join(
        "\n",
      ),
    ).toMatch(/Cannot assign REF_TO B to REF_TO D/);
  });

  it("does not let a REF_TO REF_TO a base hold one to a derived block", () => {
    expect(
      errorsOf(`
FUNCTION_BLOCK B END_FUNCTION_BLOCK
FUNCTION_BLOCK D EXTENDS B END_FUNCTION_BLOCK
PROGRAM P VAR rd : REF_TO D; rr : REF_TO REF_TO B; END_VAR rr := REF(rd); END_PROGRAM`).join(
        "\n",
      ),
    ).toMatch(/Cannot assign REF_TO REF_TO D to REF_TO REF_TO B/);
  });

  it("refuses a source of ?= to a reference that is not a reference, an interface or NULL", () => {
    expect(
      errorsOf(`
FUNCTION_BLOCK B END_FUNCTION_BLOCK
PROGRAM P VAR b : B; r : REF_TO B; x : INT; END_VAR r ?= b; r ?= x; END_PROGRAM`),
    ).toEqual([
      "The source of an assignment attempt ?= to a reference must be a REF_TO a function block, an interface variable or NULL (IEC 61131-3 6.6.6.7)",
      "The source of an assignment attempt ?= to a reference must be a REF_TO a function block, an interface variable or NULL (IEC 61131-3 6.6.6.7)",
    ]);
  });
});
