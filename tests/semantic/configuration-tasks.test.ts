/**
 * Configurations, resources and tasks as IEC 61131-3 6.8 and Annex A have
 * them (Table 62, Table 63), with the standard's own example (Figure 27 b,
 * Figure 28): RESOURCE globals, SINGLE tasks, PROGRAM RETAIN, a function block
 * WITH a task, connections of a program's inputs and outputs, and the tasks
 * and programs of a configuration's one resource written without RESOURCE.
 */
import { describe, it, expect } from "vitest";
import { analyze, compile } from "../../src/index.js";

/** Figure 27 b): the skeleton blocks and programs, with bodies that compile
 *  (a stand-in for the standard TON: these tests run without the library). */
const FIGURE_27B = `
FUNCTION_BLOCK TON VAR_INPUT IN : BOOL; PT : TIME; END_VAR VAR_OUTPUT Q : BOOL; ET : TIME; END_VAR END_FUNCTION_BLOCK
FUNCTION_BLOCK A VAR_OUTPUT y1 : UINT; y2 : BYTE; END_VAR END_FUNCTION_BLOCK
FUNCTION_BLOCK B VAR_INPUT b1 : UINT; b2 : BYTE; END_VAR END_FUNCTION_BLOCK
FUNCTION_BLOCK C VAR_OUTPUT c1 : BOOL; END_VAR VAR C2 AT %Q* : BYTE; C3 : INT; END_VAR END_FUNCTION_BLOCK
FUNCTION_BLOCK D VAR_INPUT d1 : BOOL; END_VAR VAR_OUTPUT y2 : INT; END_VAR END_FUNCTION_BLOCK
PROGRAM F
  VAR_INPUT x1 : BOOL; x2 : UINT; END_VAR
  VAR_OUTPUT y1 : BYTE; END_VAR
  VAR COUNT : INT; TIME1 : TON; END_VAR
END_PROGRAM
PROGRAM G
  VAR_OUTPUT out1 : UINT; END_VAR
  VAR_EXTERNAL z1 : BYTE; END_VAR
  VAR FB1 : A; FB2 : B; END_VAR
  FB1();
  out1 := FB1.y1;
  z1 := FB1.y2;
  FB2(b1 := FB1.y1, b2 := FB1.y2);
END_PROGRAM
PROGRAM H
  VAR_OUTPUT HOUT1 : INT; END_VAR
  VAR FB1 : C; FB2 : D; END_VAR
  FB1();
  FB2();
  HOUT1 := FB2.y2;
END_PROGRAM
`;

/** Figure 28, as the standard writes it. */
const FIGURE_28 = `
CONFIGURATION CELL_1
  VAR_GLOBAL w : UINT; END_VAR
  RESOURCE STATION_1 ON PROCESSOR_TYPE_1
    VAR_GLOBAL z1 : BYTE; END_VAR
    TASK SLOW_1(INTERVAL := t#20ms, PRIORITY := 2);
    TASK FAST_1(INTERVAL := t#10ms, PRIORITY := 1);
    PROGRAM P1 WITH SLOW_1 :
      F(x1 := %IX1.1);
    PROGRAM P2 : G(OUT1 => w,
                   FB1 WITH SLOW_1,
                   FB2 WITH FAST_1);
  END_RESOURCE
  RESOURCE STATION_2 ON PROCESSOR_TYPE_2
    VAR_GLOBAL z2 : BOOL;
               AT %QW5 : INT;
    END_VAR
    TASK PER_2(INTERVAL := t#50ms, PRIORITY := 2);
    TASK INT_2(SINGLE := z2, PRIORITY := 1);
    PROGRAM P1 WITH PER_2 :
      F(x1 := z2, x2 := w);
    PROGRAM P4 WITH INT_2 :
      H(HOUT1 => %QW5,
        FB1 WITH PER_2);
  END_RESOURCE
  VAR_ACCESS
    ABLE : STATION_1.%IX1.1 : BOOL READ_ONLY;
    BAKER : STATION_1.P1.x2 : UINT READ_WRITE;
    CHARLIE : STATION_1.z1 : BYTE;
    DOG : w : UINT READ_ONLY;
  END_VAR
  VAR_CONFIG
    STATION_1.P1.COUNT : INT := 1;
    STATION_2.P1.COUNT : INT := 100;
    STATION_2.P4.FB1.C2 AT %QB25 : BYTE;
  END_VAR
END_CONFIGURATION
`;

const external = (src: string) =>
  analyze(src, { externalCodegen: true }).errors.map((e) => e.message);

describe("Table 62: configurations and resources (Figure 28)", () => {
  it("[1, 2, 3, 4, 5a, 5b, 6a, 6b, 6c, 7, 8a, 8b, 9a, 9b] the standard's example builds", () => {
    expect(external(FIGURE_27B + FIGURE_28)).toEqual([]);
    const ast = analyze(FIGURE_27B + FIGURE_28, { externalCodegen: true }).ast!;
    const [s1, s2] = ast.configurations[0]!.resources;
    // the resources' globals are the configuration's (one name space)
    expect(
      ast.configurations[0]!.varBlocks.flatMap((b) =>
        b.declarations.flatMap((d) => d.names),
      ),
    ).toEqual(["W", "Z1", "Z2", expect.stringMatching(/./)]);
    expect(s1!.varBlocks).toEqual([]);
    const p2 = s1!.programInstances[1]!;
    expect([p2.instanceName, p2.taskName, p2.programType]).toEqual([
      "P2",
      undefined,
      "G",
    ]);
    expect(p2.fbTasks!.map((f) => [f.instanceName, f.taskName])).toEqual([
      ["FB1", "SLOW_1"],
      ["FB2", "FAST_1"],
    ]);
    expect(
      p2.connections!.map((c) => [c.name, c.direction, c.value.kind]),
    ).toEqual([["OUT1", "output", "VariableExpression"]]);
    const p4 = s2!.programInstances[1]!;
    expect(
      p4.connections!.map((c) => [c.name, c.direction, c.value.kind]),
    ).toEqual([["HOUT1", "output", "VariableExpression"]]);
    const int2 = s2!.tasks[1]!;
    expect(int2.parameterNames).toEqual(["SINGLE", "PRIORITY"]);
  });

  it("refuses what STruC++'s own C++ output cannot run, with the reason", () => {
    const errors = compile(FIGURE_27B + FIGURE_28).errors.map((e) => e.message);
    // SINGLE tasks (5b), blocks WITH a task (6b) and connections (8, 9) run;
    // a partly specified location and VAR_CONFIG do not
    expect(errors.filter((e) => /INT_2|P2|connections/.test(e))).toEqual([]);
    expect(errors).toContain(
      "VAR_CONFIG (IEC 61131-3 6.8.1, Table 62 11) is not supported by the C++ code generator",
    );
  });

  it("tasks and programs of the one resource without RESOURCE (6.8.1 NOTE 1); not both", () => {
    const one = `PROGRAM M VAR_INPUT a : BOOL; END_VAR END_PROGRAM
CONFIGURATION C
  VAR_GLOBAL g : BOOL; END_VAR
  TASK T(INTERVAL := T#10ms, PRIORITY := 0);
  PROGRAM RETAIN P WITH T : M(a := g);
END_CONFIGURATION`;
    expect(external(one)).toEqual([]);
    const r = analyze(one, { externalCodegen: true }).ast!.configurations[0]!
      .resources[0]!;
    expect([r.implicit, r.name, r.programInstances[0]!.retain]).toEqual([
      true,
      "C",
      "RETAIN",
    ]);
    expect(
      external(
        one.replace(
          "END_CONFIGURATION",
          "RESOURCE R ON PLC TASK U(INTERVAL := T#10ms, PRIORITY := 0); PROGRAM Q WITH U : M; END_RESOURCE END_CONFIGURATION",
        ),
      ),
    ).toEqual([
      "CONFIGURATION 'C' declares TASKs or PROGRAMs outside its RESOURCEs: a configuration has either RESOURCEs or the tasks and programs of its one resource (IEC 61131-3 6.8.1, Config_Decl)",
    ]);
  });

  it("[12a, 13a, 13b] VAR_GLOBAL CONSTANT and VAR_EXTERNAL in a RESOURCE", () => {
    const src = (
      res: string,
    ) => `PROGRAM M VAR_EXTERNAL k : INT; END_VAR END_PROGRAM
CONFIGURATION C
  VAR_GLOBAL CONSTANT n : INT := 5; END_VAR
  VAR_GLOBAL v : BOOL; END_VAR
  RESOURCE R ON PLC
    ${res}
    TASK T(INTERVAL := T#10ms, PRIORITY := 0);
    PROGRAM P WITH T : M;
  END_RESOURCE
END_CONFIGURATION`;
    expect(
      external(
        src(
          "VAR_GLOBAL k : INT := 3; END_VAR VAR_GLOBAL CONSTANT m : INT := 4; END_VAR VAR_EXTERNAL CONSTANT n : INT; END_VAR VAR_EXTERNAL v : BOOL; END_VAR",
        ),
      ),
    ).toEqual([]);
    expect(
      external(
        src("VAR_GLOBAL k : INT; END_VAR VAR_EXTERNAL n : INT; END_VAR"),
      ),
    ).toEqual([
      "'n' is a VAR_GLOBAL CONSTANT: declare it VAR_EXTERNAL CONSTANT (IEC 61131-3 6.5.2.2, Figure 8)",
    ]);
    expect(
      external(
        src("VAR_GLOBAL k : INT; END_VAR VAR_EXTERNAL v : INT; END_VAR"),
      ),
    ).toEqual([
      "The VAR_EXTERNAL 'v' is declared INT, its VAR_GLOBAL BOOL: the types shall agree (IEC 61131-3 6.5.2.2)",
    ]);
    expect(
      external(
        src("VAR_GLOBAL k : INT; END_VAR VAR_EXTERNAL x : INT; END_VAR"),
      ),
    ).toEqual([
      "The VAR_EXTERNAL 'x' of RESOURCE 'R' names no VAR_GLOBAL of CONFIGURATION 'C' (IEC 61131-3 6.5.2.2)",
    ]);
    expect(
      external(src("VAR_GLOBAL k : INT; END_VAR VAR x : INT; END_VAR")),
    ).toEqual([
      "RESOURCE 'R' has a VAR section: a resource declares VAR_GLOBAL and VAR_EXTERNAL only (IEC 61131-3 Table 62, 4, 12a, 13a, 13b)",
    ]);
  });

  it("one global name space for all resources: the same name twice is refused", () => {
    const errors = external(`PROGRAM M END_PROGRAM
CONFIGURATION C
  RESOURCE R1 ON PLC VAR_GLOBAL g : BOOL; END_VAR TASK T(INTERVAL := T#10ms, PRIORITY := 0); PROGRAM P WITH T : M; END_RESOURCE
  RESOURCE R2 ON PLC VAR_GLOBAL g : BOOL; END_VAR TASK T(INTERVAL := T#10ms, PRIORITY := 0); PROGRAM P WITH T : M; END_RESOURCE
END_CONFIGURATION`);
    expect(errors).toEqual([
      "The global variable 'g' is declared in RESOURCE 'R1' and in RESOURCE 'R2': the resources of a configuration share one name space for their globals here (IEC 61131-3 6.8.1 lets each resource have its own); give one of them another name",
    ]);
    expect(
      external(`PROGRAM M END_PROGRAM
CONFIGURATION C VAR_GLOBAL g : BOOL; END_VAR VAR_GLOBAL g : INT; END_VAR
  TASK T(INTERVAL := T#10ms, PRIORITY := 0); PROGRAM P WITH T : M;
END_CONFIGURATION`),
    ).toEqual([
      "The global variable 'g' is declared twice in CONFIGURATION 'C'",
    ]);
  });
});

describe("Table 63: the inputs of a TASK (Task_Init)", () => {
  const task = (init: string) =>
    external(`PROGRAM M END_PROGRAM
CONFIGURATION C VAR_GLOBAL e : BOOL; END_VAR RESOURCE R ON PLC TASK T${init}; PROGRAM P WITH T : M; END_RESOURCE END_CONFIGURATION`);

  it("[1a, 1b] SINGLE, INTERVAL, PRIORITY in this order; PRIORITY always", () => {
    expect(task("(INTERVAL := T#10ms, PRIORITY := 2)")).toEqual([]);
    expect(task("(SINGLE := e, PRIORITY := 1)")).toEqual([]);
    expect(task("(SINGLE := e, INTERVAL := T#1s, PRIORITY := 1)")).toEqual([]);
    const order =
      "TASK 'T': write ( SINGLE := ..., INTERVAL := ..., PRIORITY := n ), each at most once and in this order, PRIORITY always (IEC 61131-3 Annex A, Task_Init)";
    expect(task("(INTERVAL := T#10ms)")).toEqual([order]);
    expect(task("(PRIORITY := 1, INTERVAL := T#10ms)")).toEqual([order]);
    expect(
      task("(INTERVAL := T#10ms, INTERVAL := T#20ms, PRIORITY := 1)"),
    ).toEqual([order]);
    expect(task("(CYCLE := T#10ms, PRIORITY := 1)")).toEqual([
      "TASK 'T': 'CYCLE' is not one of its inputs SINGLE, INTERVAL, PRIORITY (IEC 61131-3 6.8.2, Table 63)",
    ]);
    expect(task("(INTERVAL := T#10ms, PRIORITY := e)")).toEqual([
      "TASK 'T': PRIORITY is an unsigned integer literal (IEC 61131-3 Annex A, Task_Init)",
    ]);
  });
});
