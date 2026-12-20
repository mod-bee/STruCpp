/**
 * VAR_ACCESS (IEC 61131-3 6.8.1): access paths, the names communication
 * services reach variables by, in a PROGRAM (Table 47 9, Prog_Access_Decl) and
 * in a CONFIGURATION (Table 62 10a to 10i, Access_Decl). The front end parses
 * them and carries them in the AST; resolving a path needs the program
 * instances of the tasks, which the code generator knows. STruC++'s own C++
 * output has no communication services, so it leaves them out.
 */
import { describe, it, expect } from "vitest";
import { compile, parse } from "../../src/index.js";
import type {
  ConfigurationDeclaration,
  ProgramDeclaration,
} from "../../src/frontend/ast.js";

const PROGRAMS = `
FUNCTION_BLOCK FB1 VAR_INPUT c1 : BOOL; END_VAR VAR_OUTPUT C3 : INT; END_VAR END_FUNCTION_BLOCK
FUNCTION_BLOCK FB2 VAR_INPUT d1 : BOOL; END_VAR END_FUNCTION_BLOCK
PROGRAM F VAR_INPUT x2 : UINT; END_VAR VAR_OUTPUT y1 : BYTE; END_VAR VAR COUNT : INT; END_VAR END_PROGRAM
PROGRAM H VAR_OUTPUT HOUT1 : INT; END_VAR VAR FB1 : FB1; FB2 : FB2; END_VAR END_PROGRAM
`;

// Figure 28's VAR_ACCESS, in a configuration of its two resources
const CONFIG = `${PROGRAMS}
CONFIGURATION CELL_1
  VAR_GLOBAL w: UINT; END_VAR
  RESOURCE STATION_1 ON PROCESSOR_TYPE_1
    TASK SLOW_1(INTERVAL:= t#20ms, PRIORITY:= 2);
    PROGRAM P1 WITH SLOW_1: F;
  END_RESOURCE
  RESOURCE STATION_2 ON PROCESSOR_TYPE_2
    TASK PER_2(INTERVAL:= t#50ms, PRIORITY:= 2);
    PROGRAM P1 WITH PER_2: F;
    PROGRAM P4 WITH PER_2: H;
  END_RESOURCE
  VAR_ACCESS
    ABLE          : STATION_1.%IX1.1               : BOOL READ_ONLY;
    BAKER         : STATION_1.P1.x2                : UINT READ_WRITE;
    DOG           : w                              : UINT READ_ONLY;
    ALPHA         : STATION_2.P1.y1                : BYTE READ_ONLY;
    BETA          : STATION_2.P4.HOUT1             : INT READ_ONLY;
    S1_COUNT      : STATION_1.P1.COUNT             : INT;
    THETA         : STATION_2.P4.FB2.d1            : BOOL READ_WRITE;
    ZETA          : STATION_2.P4.FB1.c1            : BOOL READ_ONLY;
    OMEGA         : STATION_2.P4.FB1.C3            : INT READ_WRITE;
  END_VAR
END_CONFIGURATION
`;

describe("VAR_ACCESS in a CONFIGURATION (Table 62 10a to 10i)", () => {
  it("parses Figure 28's access paths with their types and directions", () => {
    const r = parse(CONFIG);
    expect(r.errors).toEqual([]);
    const c = r.ast!.configurations[0] as ConfigurationDeclaration;
    const entries = c.varAccessBlocks![0]!.entries;
    expect(
      entries.map((e) => [
        e.declaredName,
        e.path
          .map((s) =>
            "name" in s ? s.declaredName : "direct" in s ? s.direct : "?",
          )
          .join("."),
        e.type.name,
        e.direction ?? "-",
      ]),
    ).toEqual([
      ["ABLE", "STATION_1.%IX1.1", "BOOL", "READ_ONLY"],
      ["BAKER", "STATION_1.P1.x2", "UINT", "READ_WRITE"],
      ["DOG", "w", "UINT", "READ_ONLY"],
      ["ALPHA", "STATION_2.P1.y1", "BYTE", "READ_ONLY"],
      ["BETA", "STATION_2.P4.HOUT1", "INT", "READ_ONLY"],
      ["S1_COUNT", "STATION_1.P1.COUNT", "INT", "-"],
      ["THETA", "STATION_2.P4.FB2.d1", "BOOL", "READ_WRITE"],
      ["ZETA", "STATION_2.P4.FB1.c1", "BOOL", "READ_ONLY"],
      ["OMEGA", "STATION_2.P4.FB1.C3", "INT", "READ_WRITE"],
    ]);
  });

  it("compiles: the C++ output has no communication services and leaves them out", () => {
    expect(compile(CONFIG).errors).toEqual([]);
  });

  it("comes after the resources and before VAR_CONFIG (Config_Decl)", () => {
    const r = parse(`${PROGRAMS}
CONFIGURATION C
  RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 0); PROGRAM P1 WITH T : F; END_RESOURCE
  VAR_ACCESS A : R.P1.COUNT : INT; END_VAR
  VAR_CONFIG R.P1.COUNT : INT := 1; END_VAR
END_CONFIGURATION`);
    expect(r.errors).toEqual([]);
  });

  it("takes subscripts: an element of an array or of a structure", () => {
    const r = parse(`
TYPE S : STRUCT a : ARRAY [1..3] OF INT; END_STRUCT; END_TYPE
PROGRAM M VAR v : ARRAY [0..1] OF S; END_VAR END_PROGRAM
CONFIGURATION C
  RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 0); PROGRAM P WITH T : M; END_RESOURCE
  VAR_ACCESS A : P.v[1].a[2] : INT READ_WRITE; END_VAR
END_CONFIGURATION`);
    expect(r.errors).toEqual([]);
    const path = (r.ast!.configurations[0] as ConfigurationDeclaration)
      .varAccessBlocks![0]!.entries[0]!.path;
    expect(
      path.map((s) => ("name" in s ? s.name : "subscripts" in s ? "[]" : "?")),
    ).toEqual(["P", "V", "[]", "A", "[]"]);
  });
});

describe("VAR_ACCESS in a PROGRAM (Table 47 9)", () => {
  it("parses Table 47's example", () => {
    const r = parse(`
PROGRAM P
  VAR x2 : UINT; END_VAR
  VAR_ACCESS
    ABLE: STATION_1.%IX1.1: BOOL READ_ONLY;
    BAKER: STATION_1.P1.x2: UINT READ_WRITE;
  END_VAR
END_PROGRAM`);
    expect(r.errors).toEqual([]);
    const p = r.ast!.programs[0] as ProgramDeclaration;
    expect(p.varAccessBlocks![0]!.entries.map((e) => e.name)).toEqual([
      "ABLE",
      "BAKER",
    ]);
    // not a section of variables of the program
    expect(p.varBlocks).toHaveLength(1);
  });

  it("takes a partial access at the end (Multibit_Part_Access)", () => {
    const r = parse(`
PROGRAM P
  VAR w : WORD; END_VAR
  VAR_ACCESS B3 : w.%X3 : BOOL; B4 : w.4 : BOOL; HI : w.%B1 : BYTE; END_VAR
END_PROGRAM`);
    expect(r.errors).toEqual([]);
    const e = (r.ast!.programs[0] as ProgramDeclaration).varAccessBlocks![0]!
      .entries;
    expect(
      e.map((x) =>
        x.path.map((s) =>
          "partial" in s ? s.partial : "name" in s ? s.name : "?",
        ),
      ),
    ).toEqual([
      ["W", "%X3"],
      ["W", "4"],
      ["W", "%B1"],
    ]);
  });

  it("makes READ_ONLY and READ_WRITE keywords (IEC 61131-3 6.1.3 and Access_Direction; CODESYS lists them as keywords too)", () => {
    expect(
      parse(`PROGRAM P VAR READ_ONLY : BOOL; END_VAR END_PROGRAM`).errors
        .length,
    ).toBeGreaterThan(0);
  });
});
