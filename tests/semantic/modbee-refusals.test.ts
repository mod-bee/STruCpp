/**
 * What STruC++'s own C++ output refuses, as ModBee's compiler does, so the two
 * outputs of a program agree (IEC 61131-3 first, CODESYS where it is silent).
 * With `externalCodegen` (the IDE's front end, whose own code generator makes
 * these checks) none of them is reported.
 */
import { describe, it, expect } from "vitest";
import { analyze, compile } from "../../src/index.js";

const CONFIG = `
CONFIGURATION C RESOURCE R ON PLC
  TASK T(INTERVAL := T#10ms, PRIORITY := 1);
  PROGRAM P WITH T : Main;
END_RESOURCE END_CONFIGURATION`;

const main = (vars: string, body: string): string =>
  `PROGRAM Main VAR ${vars} END_VAR ${body} END_PROGRAM${CONFIG}`;
const errors = (src: string): string[] =>
  compile(src).errors.map((e) => e.message);
const external = (src: string): string[] =>
  analyze(src, { externalCodegen: true }).errors.map((e) => e.message);

describe("standard functions used against their rules", () => {
  const cases: Array<[string, string, string]> = [
    [
      "a : INT; b : INT; c : INT; x : BOOL;",
      "x := NE(a, b, c);",
      "NE takes 2 inputs: it is not extensible (IEC 61131-3 Table 33, 6)",
    ],
    [
      "w : WORD;",
      "w := SHL(w, -1);",
      "SHL shifts by a negative N: it is an error (IEC 61131-3 Table 30 a)",
    ],
    [
      "s : STRING; ws : WSTRING;",
      "s := CONCAT(s, ws);",
      "CONCAT mixes STRING or CHAR with WSTRING or WCHAR (IEC 61131-3 6.6.2.5.11); convert one, e.g. STRING_TO_WSTRING",
    ],
    [
      "a : ARRAY [1..20, -2..2] OF INT; l : DINT;",
      "l := LOWER_BOUND(a, 3);",
      "LOWER_BOUND: the array has no dimension 3",
    ],
    [
      "a : ARRAY [1..3] OF INT; b : ARRAY [1..4] OF INT; x : BOOL;",
      "x := a = b;",
      "cannot compare ARRAY[1..3] OF INT with ARRAY[1..4] OF INT: the two sides must have the same type (IEC 61131-3 7.3.3.2.2)",
    ],
    ["r : REAL;", "r := r MOD 2.0;", "operator MOD is not defined for REAL"],
  ];
  it.each(cases)("%s %s", (vars, body, message) => {
    expect(errors(main(vars, body))).toContain(message);
    expect(external(main(vars, body))).not.toContain(message);
  });

  it("accepts what ModBee accepts", () => {
    expect(
      errors(
        main(
          "a : ARRAY [1..20, -2..2] OF INT; b : ARRAY [1..20, -2..2] OF INT; s : STRING[5]; t : STRING[9]; l : DINT; x : BOOL;",
          "l := LOWER_BOUND(a, 2); x := a = b; x := NE(l, 1); s := CONCAT(s, t, 'x');",
        ),
      ),
    ).toEqual([]);
  });
});

describe("configurations as ModBee has them", () => {
  const PRG = "PROGRAM M VAR n : INT; END_VAR n := n + 1; END_PROGRAM\n";
  it("refuses a task INTERVAL that is no constant", () => {
    const src = `${PRG}VAR_GLOBAL t : TIME := T#10ms; END_VAR
CONFIGURATION C RESOURCE R ON PLC TASK T1(INTERVAL := t, PRIORITY := 1); PROGRAM P WITH T1 : M; END_RESOURCE END_CONFIGURATION`;
    expect(errors(src)).toContain(
      "TASK T1: INTERVAL is a constant TIME here, a literal such as T#20ms or a VAR_GLOBAL CONSTANT (as CODESYS's task configuration has it)",
    );
    expect(errors(src.replace("VAR_GLOBAL t", "VAR_GLOBAL CONSTANT t"))).toEqual(
      [],
    );
  });

  it("refuses a task or a program instance declared twice", () => {
    const src = `${PRG}CONFIGURATION C
RESOURCE R1 ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1); PROGRAM P WITH T : M; PROGRAM P WITH T : M; END_RESOURCE
RESOURCE R2 ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1); END_RESOURCE
END_CONFIGURATION`;
    expect(errors(src)).toEqual(
      expect.arrayContaining([
        "TASK T is declared twice",
        "program instance P is declared twice",
      ]),
    );
  });

  it("checks the connections of a program instance as ModBee does (Table 62 8, 9)", () => {
    const config = (body: string): string => `PROGRAM M VAR_INPUT i : INT; END_VAR VAR_OUTPUT o : INT; END_VAR o := i; END_PROGRAM
VAR_GLOBAL go : INT; gi : INT; END_VAR
CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1); ${body} END_RESOURCE END_CONFIGURATION`;
    expect(
      errors(config("PROGRAM P WITH T : M(i := 7, o => go); PROGRAM P2 WITH T : M(i := P.o, o => %QW2);")),
    ).toEqual([]);
    expect(errors(config("PROGRAM P WITH T : M(o := 1);"))).toEqual([
      "P(O := ...): O is not a VAR_INPUT of PROGRAM M",
    ]);
    expect(errors(config("PROGRAM P WITH T : M(i => go);"))).toEqual([
      "P(I => ...): I is not a VAR_OUTPUT of PROGRAM M",
    ]);
    expect(errors(config("PROGRAM P WITH T : M(i := gi + 1);"))).toEqual([
      "P(I := ...): an input takes a constant, a global variable, a direct address or an output of a program instance (IEC 61131-3 Annex A, Prog_Data_Source)",
    ]);
    expect(errors(config("PROGRAM P WITH T : M(o => 5);"))).toEqual([
      "P(O => ...): an output goes to a global variable or a direct address (IEC 61131-3 Annex A, Data_Sink)",
    ]);
  });

  it("checks a block WITH a task as ModBee does (Table 62 6b)", () => {
    const src = (decl: string): string => `FUNCTION_BLOCK IO VAR_IN_OUT x : INT; END_VAR x := x + 1; END_FUNCTION_BLOCK
FUNCTION_BLOCK WM METHOD Go END_METHOD END_FUNCTION_BLOCK
FUNCTION_BLOCK OK VAR_OUTPUT n : INT; END_VAR n := n + 1; END_FUNCTION_BLOCK
PROGRAM M VAR ${decl} END_VAR END_PROGRAM
CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1); PROGRAM P WITH T : M(b WITH T); END_RESOURCE END_CONFIGURATION`;
    expect(errors(src("b : OK;"))).toEqual([]);
    expect(errors(src("b : IO;"))).toEqual([
      "M.B WITH a task: IO has VAR_IN_OUT, which would reach the program's variables while its task runs it",
    ]);
    expect(errors(src("b : WM;"))).toEqual([
      "M.B WITH a task: WM has methods, which run in the POU that calls them (IEC 61131-3 6.8.2 NOTE 2), not under the block's task",
    ]);
    expect(errors(src("b : INT;"))).toEqual([
      "M.B WITH a task: B is not a function block instance (IEC 61131-3 6.8.2 e: a task runs a function block instance)",
    ]);
  });

  it("runs a program without a task freewheeling, and a SINGLE task on its BOOL", () => {
    const r = compile(`${PRG}VAR_GLOBAL go : BOOL; END_VAR
CONFIGURATION C RESOURCE R ON PLC
  TASK E(SINGLE := go, PRIORITY := 1);
  PROGRAM P WITH E : M; PROGRAM Q : M;
END_RESOURCE END_CONFIGURATION`);
    expect(r.errors.map((e) => e.message)).toEqual([]);
    const tasks = r.projectModel!.configurations[0]!.resources[0]!.tasks;
    expect(tasks.map((t) => [t.name, t.kind, t.programInstances.map((p) => p.instanceName)])).toEqual([
      ["E", "event", ["P"]],
      ["FREEWHEELING", "freewheeling", ["Q"]],
    ]);
    expect(r.cppCode).toContain('extern "C" int32_t strucpp_task_kind(');
    expect(r.cppCode).toContain('extern "C" int32_t strucpp_task_event(');
  });
});
