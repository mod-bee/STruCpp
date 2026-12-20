/**
 * Partly specified locations (`AT %I*`, `%Q*`, `%M*`; IEC 61131-3 6.5.5.4,
 * Table 16 11, and 6.4.4.8, Table 11 10) and VAR_CONFIG (6.8.1, Table 62 11a
 * 11b). The standard's own examples come first: HW_COMP of 6.4.4.8 and the
 * VAR_CONFIG block of Figure 28.
 */
import { describe, expect, it } from "vitest";
import { analyze, parse } from "../../src/index.js";

const messages = (src: string, externalCodegen = true): string[] =>
  analyze(src, { externalCodegen }).errors.map((e) => e.message);

// The standard writes `HW_COMP: STRUCT;`; its grammar (Struct_Decl) has no
// semicolon after STRUCT, so it is left out here.
const HW_COMP = `TYPE
   HW_COMP: STRUCT
    IN       AT %I*: BOOL;
    VAL      AT %I*: DWORD;
    OUT      AT %Q*: BOOL;
    OUT_VAR AT %Q*: WORD;
    ITNL_VAR: REAL; // not located
    END_STRUCT;
END_TYPE
`;

const FIGURE_28_CONFIG = `
  VAR_CONFIG
    STATION_1.P1.COUNT: INT:= 1;
    STATION_2.P1.COUNT: INT:= 100;
    STATION_1.P1.TIME1: TON:= (PT:= T#2.5s);
    STATION_2.P1.TIME1: TON:= (PT:= T#4.5s);
    STATION_2.P4.FB1.C2 AT %QB25: BYTE;
  END_VAR
`;

describe("partly specified locations (IEC 61131-3 6.5.5.4, 6.4.4.8)", () => {
  it("parses the standard's HW_COMP", () => {
    const r = parse(HW_COMP);
    expect(r.errors).toEqual([]);
    const d = r.ast!.types[0]!.definition;
    if (d.kind !== "StructDefinition") throw new Error();
    expect(d.fields.map((f) => [f.address, f.addressKind])).toEqual([
      ["%I*", "partly"],
      ["%I*", "partly"],
      ["%Q*", "partly"],
      ["%Q*", "partly"],
      [undefined, undefined],
    ]);
    const src =
      HW_COMP +
      "PROGRAM Main\nVAR hw : HW_COMP; hws : ARRAY[1..2] OF HW_COMP; END_VAR\nEND_PROGRAM\n";
    expect(messages(src)).toEqual([]);
  });

  it("takes %I*, %Q* and %M* in the VAR of a program and a function block", () => {
    const src = `FUNCTION_BLOCK Valve
VAR open AT %Q* : BOOL; fb AT %I* : BOOL; level AT %I* : INT; m AT %M* : ARRAY[0..3] OF BYTE; END_VAR
VAR RETAIN kept AT %M* : DINT; END_VAR
open := fb;
END_FUNCTION_BLOCK
PROGRAM Main
VAR v1, v2 : Valve; lamp AT %Q* : BOOL; END_VAR
v1(); v2();
lamp := TRUE;
END_PROGRAM
`;
    const r = parse(src);
    expect(r.errors).toEqual([]);
    expect(messages(src)).toEqual([]);
  });

  it("refuses them where VAR_CONFIG cannot reach", () => {
    const cases: [string, RegExp][] = [
      [
        "FUNCTION_BLOCK F\nVAR_INPUT x AT %I* : BOOL; END_VAR\nEND_FUNCTION_BLOCK\n",
        /shall not be used in the VAR_INPUT and VAR_IN_OUT section/,
      ],
      [
        "FUNCTION_BLOCK F\nVAR_IN_OUT x AT %I* : BOOL; END_VAR\nEND_FUNCTION_BLOCK\n",
        /shall not be used in the VAR_INPUT and VAR_IN_OUT section/,
      ],
      [
        "FUNCTION_BLOCK F\nVAR_OUTPUT x AT %Q* : BOOL; END_VAR\nEND_FUNCTION_BLOCK\n",
        /not in VAR_OUTPUT of FUNCTION_BLOCK F/,
      ],
      [
        "FUNCTION_BLOCK F\nVAR_TEMP x AT %I* : BOOL; END_VAR\nEND_FUNCTION_BLOCK\n",
        /not in VAR_TEMP of FUNCTION_BLOCK F/,
      ],
      [
        "FUNCTION F : INT\nVAR x AT %I* : BOOL; END_VAR\nF := 0;\nEND_FUNCTION\n",
        /not in VAR of FUNCTION F/,
      ],
      [
        "FUNCTION_BLOCK F\nMETHOD M\nVAR x AT %I* : BOOL; END_VAR\nEND_METHOD\nEND_FUNCTION_BLOCK\n",
        /not in VAR of METHOD F.M/,
      ],
      [
        "VAR_GLOBAL x AT %I* : BOOL; END_VAR\n",
        /partly specified location.*(needs its full address|not part of an instance)/,
      ],
      [
        "FUNCTION_BLOCK F\nVAR CONSTANT x AT %I* : BOOL := FALSE; END_VAR\nEND_FUNCTION_BLOCK\n",
        /a constant has no location/,
      ],
      [
        "FUNCTION_BLOCK F\nVAR a, b AT %I* : BOOL; END_VAR\nEND_FUNCTION_BLOCK\n",
        /places one variable/,
      ],
      [
        "FUNCTION_BLOCK F\nVAR AT %I* : BOOL; END_VAR\nEND_FUNCTION_BLOCK\n",
        /needs a variable to give it to/,
      ],
      [
        "FUNCTION_BLOCK G\nEND_FUNCTION_BLOCK\nFUNCTION_BLOCK F\nVAR g AT %I* : G; END_VAR\nEND_FUNCTION_BLOCK\n",
        /a function block instance has no location/,
      ],
      [
        "FUNCTION_BLOCK F\nVAR p AT %I* : REF_TO INT; END_VAR\nEND_FUNCTION_BLOCK\n",
        /a reference or pointer has no location/,
      ],
    ];
    for (const [src, re] of cases) {
      const m = messages(src);
      expect(
        m.some((x) => re.test(x)),
        `${src}\n${m.join("\n")}`,
      ).toBe(true);
    }
  });

  it("keeps a type that holds them out of VAR_INPUT, VAR_IN_OUT and VAR_TEMP", () => {
    const where = (decl: string) =>
      messages(`${HW_COMP}FUNCTION_BLOCK F\n${decl}\nEND_FUNCTION_BLOCK\n`);
    for (const sec of ["VAR_INPUT", "VAR_IN_OUT", "VAR_TEMP"])
      expect(where(`${sec} h : HW_COMP; END_VAR`).join("\n")).toMatch(
        /shall not be used in a VAR_INPUT, VAR_IN_OUT, or VAR_TEMP section/,
      );
    expect(where("VAR_OUTPUT h : HW_COMP; END_VAR")).toEqual([]);
    expect(
      where("VAR h : ARRAY[1..3] OF HW_COMP; r : REF_TO HW_COMP; END_VAR"),
    ).toEqual([]);
  });

  it("keeps a type that holds them out of variables VAR_CONFIG cannot reach", () => {
    const cases = [
      "VAR_GLOBAL h : HW_COMP; END_VAR\n",
      "FUNCTION F : INT\nVAR h : HW_COMP; END_VAR\nF := 0;\nEND_FUNCTION\n",
      "FUNCTION F : HW_COMP\nEND_FUNCTION\n",
      "FUNCTION_BLOCK F\nVAR_STAT h : HW_COMP; END_VAR\nEND_FUNCTION_BLOCK\n",
      "FUNCTION_BLOCK F\nMETHOD M : HW_COMP\nEND_METHOD\nEND_FUNCTION_BLOCK\n",
      "FUNCTION_BLOCK F\nMETHOD M : INT\nVAR h : HW_COMP; END_VAR\nM := 0;\nEND_METHOD\nEND_FUNCTION_BLOCK\n",
    ];
    for (const c of cases) {
      const m = messages(HW_COMP + c);
      expect(
        m.some((x) => /partly specified location/.test(x)),
        `${c}\n${m.join("\n")}`,
      ).toBe(true);
    }
  });

  it("follows them through function blocks: an instance holding one is a variable of such a type", () => {
    const fb =
      "FUNCTION_BLOCK Valve\nVAR open AT %Q* : BOOL; END_VAR\nEND_FUNCTION_BLOCK\n";
    expect(
      messages(
        fb +
          "FUNCTION_BLOCK F\nVAR_INPUT v : Valve; END_VAR\nEND_FUNCTION_BLOCK\n",
      ).join("\n"),
    ).toMatch(/Valve has OPEN at a partly specified location/i);
    // by reference, the instance's own locations travel with it
    expect(
      messages(
        fb +
          "FUNCTION_BLOCK F\nVAR_IN_OUT v : Valve; END_VAR\nEND_FUNCTION_BLOCK\n",
      ),
    ).toEqual([]);
  });

  it("is refused by the C++ code generator", () => {
    expect(
      messages(
        "FUNCTION_BLOCK F\nVAR x AT %I* : BOOL; END_VAR\nEND_FUNCTION_BLOCK\n",
        false,
      ).join("\n"),
    ).toMatch(/not supported by the C\+\+ code generator/);
    expect(messages(HW_COMP, false).join("\n")).toMatch(
      /not supported by the C\+\+ code generator/,
    );
  });

  it("says what %I* in a body is", () => {
    const src = "PROGRAM Main\nVAR b : BOOL; END_VAR\nb := %I*;\nEND_PROGRAM\n";
    expect(messages(src).join("\n")).toMatch(
      /%I\* is a partly specified location/,
    );
  });
});

describe("VAR_CONFIG (IEC 61131-3 6.8.1, Table 62 11a 11b)", () => {
  it("parses Figure 28's block in a CONFIGURATION", () => {
    const src = `CONFIGURATION CELL_1\n  VAR_GLOBAL w: UINT; END_VAR\n${FIGURE_28_CONFIG}END_CONFIGURATION\n`;
    const r = parse(src);
    expect(r.errors).toEqual([]);
    const blocks = r.ast!.configurations[0]!.varConfigBlocks!;
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.configuration).toBe("CELL_1");
    const e = blocks[0]!.entries;
    expect(
      e.map((x) =>
        x.path.map((s) => ("name" in s ? s.declaredName : "[]")).join("."),
      ),
    ).toEqual([
      "STATION_1.P1.COUNT",
      "STATION_2.P1.COUNT",
      "STATION_1.P1.TIME1",
      "STATION_2.P1.TIME1",
      "STATION_2.P4.FB1.C2",
    ]);
    expect(e[0]!.declaration.type.name).toBe("INT");
    expect(e[0]!.declaration.initialValue).toBeDefined();
    expect(e[0]!.declaration.names).toEqual([]);
    expect(e[4]!.declaration.address).toBe("%QB25");
    expect(e[4]!.declaration.addressKind).toBe("direct");
    expect(e[4]!.declaration.anonymousAt).toBeUndefined();
    expect(e[2]!.declaration.type.name).toBe("TON");
  });

  it("parses a VAR_CONFIG in a global variable list, as CODESYS has it", () => {
    const src = `VAR_CONFIG\n  PLC_PRG.locioVar1.xLocIn AT %IX1.0 : BOOL;\n  PLC_PRG.valves[2].open AT %QX0.3 : BOOL;\n  PLC_PRG.grid[1, 2].c AT %QB4 : BYTE;\nEND_VAR\n`;
    const r = parse(src);
    expect(r.errors).toEqual([]);
    const e = r.ast!.varConfigBlocks![0]!.entries;
    expect(e[0]!.path.map((s) => ("name" in s ? s.name : "[]"))).toEqual([
      "PLC_PRG",
      "LOCIOVAR1",
      "XLOCIN",
    ]);
    expect(
      e[1]!.path.map((s) =>
        "name" in s ? s.name : `[${s.subscripts.length}]`,
      ),
    ).toEqual(["PLC_PRG", "VALVES", "[1]", "OPEN"]);
    expect(
      e[2]!.path.map((s) =>
        "name" in s ? s.name : `[${s.subscripts.length}]`,
      ),
    ).toEqual(["PLC_PRG", "GRID", "[2]", "C"]);
  });

  it("checks the arrays in a VAR_CONFIG initial value (IEC 61131-3 6.4.4.5.2)", () => {
    const r = analyze(
      `TYPE S : STRUCT arr : ARRAY[0..1] OF INT; END_STRUCT; END_TYPE
PROGRAM Main VAR s : S; END_VAR END_PROGRAM
VAR_CONFIG Main.s : S := (arr := [9, 9, 9, 9]); END_VAR
`,
      { externalCodegen: true },
    );
    expect(r.errors.map((e) => e.message)).toEqual([]);
    expect(r.warnings.map((w) => w.message)).toEqual([
      expect.stringMatching(
        /'Main\.s\.ARR' has 4 values but the array holds 2: the last 2 are ignored/,
      ),
    ]);
  });

  it("wants a full address", () => {
    const m = messages("VAR_CONFIG\n  P.x AT %I* : BOOL;\nEND_VAR\n");
    expect(m.join("\n")).toMatch(
      /VAR_CONFIG gives a variable its full address/,
    );
  });

  it("is refused by the C++ code generator", () => {
    expect(
      messages("VAR_CONFIG\n  P.x : INT := 1;\nEND_VAR\n", false).join("\n"),
    ).toMatch(/VAR_CONFIG .* is not supported by the C\+\+ code generator/);
  });
});
