/**
 * Relative locations of structure members and STRUCT OVERLAP (IEC 61131-3
 * 6.4.4.7, Table 11 features 8a, 8b, 9a, 9b). The standard's own example is
 * the first case; the rules are those of 6.4.4.7.1 and 6.4.4.7.2.
 */
import { describe, expect, it } from "vitest";
import { analyze, parse } from "../../src/index.js";

const messages = (src: string, externalCodegen = true): string[] =>
  analyze(src, { externalCodegen }).errors.map((e) => e.message);
const main = "PROGRAM Main\nVAR c1 : Com1_data; END_VAR\nEND_PROGRAM\n";

const STANDARD = `TYPE
  Com1_data: STRUCT
   head       AT %B0:               INT;
   length     AT %B2:               USINT:= 26;
   flag1      AT %X3.0:             BOOL;
   end        AT %B25:              BYTE;
  END_STRUCT;

  Com2_data: STRUCT OVERLAP
   head       AT %B0:       INT;
   length     AT %B2:       USINT;
   flag2      AT %X3.3:     BOOL;
   data1      AT %B5:       BYTE;
   data2      AT %B5:       REAL;
   end        AT %B19:      BYTE;
  END_STRUCT;

  Com_data: STRUCT OVERLAP
   C1 at %B0: Com1_data;
   C2 at %B0: Com2_data;
 END_STRUCT;
END_TYPE
`;

describe("relative locations in structures (IEC 61131-3 6.4.4.7)", () => {
  it("parses the standard's example", () => {
    const r = parse(STANDARD + main);
    expect(r.errors).toEqual([]);
    const types = r.ast!.types;
    const c1 = types.find((t) => t.name === "COM1_DATA")!.definition;
    const c2 = types.find((t) => t.name === "COM2_DATA")!.definition;
    expect(c1.kind === "StructDefinition" && c1.overlap).toBeFalsy();
    expect(c2.kind === "StructDefinition" && c2.overlap).toBe(true);
    if (c1.kind !== "StructDefinition") throw new Error();
    expect(c1.fields.map((f) => [f.address, f.addressKind])).toEqual([
      ["%B0", "relative"],
      ["%B2", "relative"],
      ["%X3.0", "relative"],
      ["%B25", "relative"],
    ]);
    expect(messages(STANDARD + main)).toEqual([]);
  });
  it("keeps OVERLAP usable as a member name", () => {
    const src = `TYPE S : STRUCT OVERLAP : INT; b : INT; END_STRUCT END_TYPE\n`;
    const r = parse(src);
    expect(r.errors).toEqual([]);
    const d = r.ast!.types[0]!.definition;
    expect(d.kind === "StructDefinition" && d.overlap).toBeFalsy();
    expect(d.kind === "StructDefinition" && d.fields[0]!.names).toEqual([
      "OVERLAP",
    ]);
  });
  it("needs a location on every member when one has one", () => {
    const m = messages(
      `TYPE S : STRUCT a AT %B0 : INT; b : INT; END_STRUCT END_TYPE\n`,
    );
    expect(m).toHaveLength(1);
    expect(m[0]).toContain("every member needs one");
  });
  it("takes a byte or a bit location only", () => {
    const m = (loc: string, type = "INT") =>
      messages(`TYPE S : STRUCT a AT ${loc} : ${type}; END_STRUCT END_TYPE\n`);
    expect(m("%W0")[0]).toContain("is a byte, %Bn, or a bit, %Xn.b");
    expect(m("%X3", "BOOL")[0]).toContain("needs its bit: %X3.0 to %X3.7");
    expect(m("%X3.8", "BOOL")[0]).toContain("the bit offset is 0 to 7");
    expect(m("%X3.1")[0]).toContain("the member must be BOOL");
    expect(m("%B3.1")[0]).toContain("a byte location has no bit");
    expect(m("%B3", "BOOL")).toEqual([]);
  });
  it("refuses initial values in an overlapped structure", () => {
    const m = messages(
      `TYPE S : STRUCT OVERLAP a AT %B0 : INT := 1; b AT %B0 : BYTE; END_STRUCT END_TYPE\n`,
    );
    expect(m).toHaveLength(1);
    expect(m[0]).toContain("cannot be initialized explicitly");
  });
  it("refuses an initializer that reaches into an overlapped structure", () => {
    const src = (vars: string) =>
      `${STANDARD}TYPE Outer : STRUCT k : INT; c : Com2_data; END_STRUCT END_TYPE
PROGRAM Main VAR ${vars} END_VAR END_PROGRAM\n`;
    expect(messages(src("x : Com2_data := (head := 1);"))[0]).toContain(
      "COM2_DATA is an overlapped structure",
    );
    expect(messages(src("o : Outer := (c := (head := 1));"))[0]).toContain(
      "cannot be initialized explicitly",
    );
    expect(
      messages(
        src("a : ARRAY[1..2] OF Com2_data := [(head := 1), (head := 2)];"),
      )[0],
    ).toContain("cannot be initialized explicitly");
    expect(messages(src("o : Outer := (k := 3);"))).toEqual([]);
    expect(messages(src("c : Com1_data := (length := 3);"))).toEqual([]);
  });
  it("refuses a type that initializes an overlapped structure", () => {
    const m = messages(`${STANDARD}TYPE C2 : Com2_data := (head := 1); END_TYPE
PROGRAM Main VAR x : C2; END_VAR END_PROGRAM\n`);
    expect(m).toHaveLength(1);
    expect(m[0]).toContain("TYPE C2");
  });
  it("refuses relative locations in a UNION, a derived structure or a variable", () => {
    expect(
      messages(`TYPE U : UNION a AT %B0 : INT; END_UNION END_TYPE\n`)[0],
    ).toContain("every member of a UNION starts at its beginning");
    expect(
      messages(`TYPE B : STRUCT x : INT; END_STRUCT END_TYPE
TYPE D EXTENDS B : STRUCT y AT %B0 : INT; END_STRUCT END_TYPE\n`)[0],
    ).toContain("EXTENDS B");
    expect(
      messages(`PROGRAM Main VAR v AT %B2 : INT; END_VAR END_PROGRAM\n`)[0],
    ).toContain(
      "is a relative location, the place of a member in its structure",
    );
  });
  it("leaves a member at a direct address to the code generator that places it", () => {
    const src = `TYPE S : STRUCT a AT %QX0.1 : BOOL; b : INT; END_STRUCT END_TYPE
PROGRAM Main VAR s : S; END_VAR END_PROGRAM\n`;
    expect(messages(src)).toEqual([]);
    expect(messages(src, false)[0]).toContain(
      "a structure member at a direct address is not supported by the C++ code generator",
    );
    expect(
      messages(
        `TYPE S : STRUCT a AT %QX0.1 : BOOL; b AT %B2 : INT; END_STRUCT END_TYPE\n`,
      )[0],
    ).toContain("every member needs one");
  });
  it("is not supported by the C++ code generator", () => {
    expect(messages(STANDARD + main, false)[0]).toContain(
      "not supported by the C++ code generator",
    );
  });
});
