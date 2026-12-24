/**
 * CODESYS's conditional pragmas ("Conditional Pragmas" in the CODESYS and TwinCAT help): {define}, {undefine}, {IF},
 * {ELSIF}, {ELSE}, {END_IF} and the operators of their conditions.
 */
import { describe, expect, it } from "vitest";
import { compile, parse } from "../../src/index.js";

const CONFIG =
  "CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 0); PROGRAM I WITH T : Main; END_RESOURCE END_CONFIGURATION";
const DECLARED = `
{attribute 'vision'}
FUNCTION_BLOCK Cam EXTENDS Base VAR nCam : INT; END_VAR
METHOD PUBLIC Shoot : BOOL Shoot := TRUE; END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK Base VAR {attribute 'DoCount'} nBase : DINT; END_VAR
END_FUNCTION_BLOCK
TYPE Rec : STRUCT inner : INT; END_STRUCT; Kind : (One, Two); END_TYPE
VAR_GLOBAL gCount : LREAL; END_VAR
VAR_GLOBAL CONSTANT cMax : INT := 16#10; cName : STRING := 'abc'; END_VAR`;

const build = (body: string, defines: Record<string, string> = {}) =>
  compile(
    `${DECLARED}\nPROGRAM Main VAR x : INT; {attribute 'a'} s : STRING(20); END_VAR\n${body}\nEND_PROGRAM\n${CONFIG}`,
    { defines, codesys: true, target: "modbee" },
  );
/** The numbers `x` is set to in what is left of the body, or the errors. */
const left = (body: string, defines: Record<string, string> = {}) => {
  const r = build(body, defines);
  if (r.errors.length) return r.errors.map((e) => e.message);
  const main = r.modbee!.units.map((u) => u.source).join("\n");
  return [...main.matchAll(/self\.X = \(int16_t\)[^;]*?(\d+)LL/g)].map((m) =>
    Number(m[1]),
  );
};
/** 1 when the condition holds, else 2. */
const holds = (condition: string, defines: Record<string, string> = {}) =>
  left(`{IF ${condition}} x := 1; {ELSE} x := 2; {END_IF}`, defines);

describe("conditional pragmas", () => {
  it("keeps the first part whose condition holds", () => {
    const body =
      "{IF defined(a)} x := 1; {ELSIF defined(b)} x := 2; {ELSIF defined(c)} x := 3; {ELSE} x := 4; {END_IF} x := 5;";
    expect(left(body, { a: "", b: "" })).toEqual([1, 5]);
    expect(left(body, { B: "", c: "" })).toEqual([2, 5]);
    expect(left(body, { c: "" })).toEqual([3, 5]);
    expect(left(body)).toEqual([4, 5]);
  });

  it("takes conditions in conditions, and passes over all that is left out", () => {
    const body = `{IF defined(a)}
  {IF defined(b)} x := 1; {ELSE} x := 2; {END_IF}
{ELSE}
  this is no ST at all {IF defined(b)} ( {ELSE} ' (* {END_IF} *) ' {define b} {error 'not here'}
  x := 3; {END_IF}
{END_IF}
(* {IF defined(q)} *) x := 4; // {ELSE}
s := '{IF defined(q)}';`;
    expect(left(body, { a: "" })).toEqual([2, 4]);
    expect(left(body, { a: "", b: "" })).toEqual([1, 4]);
  });

  it("keeps the lines and columns of what is left", () => {
    const r = build("{IF defined(a)}\nx := 1;\n{ELSE} x := nope;\n{END_IF}");
    const line = DECLARED.split("\n").length + 1 + 3;
    expect(r.errors.map((e) => [e.line, e.column])).toEqual([[line, 13]]);
  });

  it.each([
    ["hasvalue(v, '12')", 1],
    ["hasvalue(v, '1')", 2],
    ["hasvalue(w, '12')", 2],
    ["defined(v) AND NOT defined(w)", 1],
    ["defined(w) OR (defined(v) AND defined(w))", 2],
    ["NOT (defined(w) OR defined(v))", 2],
    ["defined(IsLittleEndian)", 1],
    ["defined(IsSimulationMode)", 2],
    ["defined (pou: Cam)", 1],
    ["defined (pou: cam.shoot)", 1],
    ["defined (pou: Cam.Zoom)", 2],
    ["defined (pou: Rec)", 2],
    ["defined (type: Rec)", 1],
    ["defined (type: Kind)", 1],
    ["defined (type: inner)", 2],
    ["defined (variable: x)", 1],
    ["defined (variable: gCount)", 1],
    ["defined (variable: nCam)", 2],
    ["hasattribute (pou: Cam, 'vision')", 1],
    ["hasattribute (pou: Base, 'vision')", 2],
    ["hasattribute (variable: s, 'a')", 1],
    ["hasattribute (variable: x, 'a')", 2],
    ["hastype (variable: gCount, LREAL)", 1],
    ["hastype (variable: x, DINT)", 2],
    ["hastype (variable: s, STRING)", 1],
    ["hasconstantvalue (cMax, 16, =)", 1],
    ["hasconstantvalue (cMax, 99, >)", 2],
    ["hasconstantvalue (cMax, 99, <=)", 1],
    ["hasconstantvalue (cName, 'abc', <>)", 2],
  ])("%s", (condition, want) => {
    expect(holds(condition, { v: "12" })).toEqual([want]);
  });

  it("knows the variables of a block's bases, and its own in a method", () => {
    const r = compile(`${DECLARED}
FUNCTION_BLOCK Mine EXTENDS Cam VAR k : INT; END_VAR
METHOD M : INT
{IF hasattribute (variable: nBase, 'docount') AND defined (variable: k) AND defined (variable: nCam)} M := 1; {ELSE} nope(); {END_IF}
END_METHOD END_FUNCTION_BLOCK
PROGRAM Main VAR x : INT; m1 : Mine; END_VAR x := m1.M(); END_PROGRAM ${CONFIG}`);
    expect(r.errors).toEqual([]);
  });

  it("{define} and {undefine} hold to the end of their POU, over what the project defines", () => {
    expect(
      left(
        "{define d '7'}{IF hasvalue(d, '7')} x := 1; {END_IF}{undefine d}{IF defined(d)} x := 2; {END_IF}",
        { d: "1" },
      ),
    ).toEqual([1]);
    const r = parse(`FUNCTION A : INT {define only_a} A := 1; END_FUNCTION
FUNCTION B : INT {IF defined(only_a)} this is no ST {ELSE} B := 1; {END_IF} END_FUNCTION`);
    expect(r.errors).toEqual([]);
  });

  it("stands in declarations and around POUs, for defined(name) and hasvalue()", () => {
    const source = `{IF defined(big)}
FUNCTION Size : INT Size := 100; END_FUNCTION
{ELSE}
FUNCTION Size : INT Size := 10; END_FUNCTION
{END_IF}
PROGRAM Main VAR x : INT; {IF defined(big)} y : LREAL; {ELSE} y : REAL; {END_IF} END_VAR x := Size(); END_PROGRAM ${CONFIG}`;
    expect(compile(source).errors).toEqual([]);
    expect(compile(source).headerCode).toContain("IEC_REAL Y");
    expect(compile(source, { defines: { BIG: "" } }).headerCode).toContain(
      "IEC_LREAL Y",
    );
    const r = compile(
      `PROGRAM Main VAR x : INT; {IF defined (variable: z)} y : INT; {END_IF} END_VAR x := 1; END_PROGRAM ${CONFIG}`,
    );
    expect(r.errors.map((e) => e.message)).toEqual([
      expect.stringMatching(/for the implementation part only/),
    ]);
  });

  it("asks for what other sources declare", () => {
    const r = compile(
      `PROGRAM Main VAR x : INT; END_VAR {IF defined (pou: Other)} x := Other(); {ELSE} nope(); {END_IF} END_PROGRAM ${CONFIG}`,
      {
        additionalSources: [
          {
            fileName: "other.st",
            source: "FUNCTION Other : INT Other := 1; END_FUNCTION",
          },
        ],
      },
    );
    expect(r.errors).toEqual([]);
  });

  it.each([
    ["{IF defined(a)} x := 1;", /^\{IF\} without \{END_IF\}$/],
    ["{END_IF} x := 1;", /^\{END_IF\} without \{IF\}$/],
    ["{IF defined(a)}{ELSE}{ELSE}{END_IF}", /^\{ELSE\} after \{ELSE\}$/],
    ["{IF}{END_IF}", /a condition is missing/],
    ["{IF abc}{END_IF}", /'abc' is not a condition/],
    ["{IF defined(a}{END_IF}", /'\)' is expected/],
    ["{IF defined(a) defined(b)}{END_IF}", /'defined' is not expected/],
    ["{IF defined (task: T)}{END_IF}", /not a condition that is known here/],
    ["{IF hastype (variable: x, Rec)}{END_IF}", /takes an elementary type/],
    [
      "{IF hasconstantvalue (x, 1, =)}{END_IF}",
      /the value of 'x' is not known/,
    ],
    ["{define 'a'}", /takes a name/],
  ])("refuses %s", (body, message) => {
    const errors = build(body).errors.map((e) => e.message);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(message);
  });
});
