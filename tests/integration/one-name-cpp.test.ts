/**
 * One name, one element of the global name space (IEC 61131-3 6.9.1): a data type, function, function block, interface
 * and program cannot share a name. The C++ compiler said "redefinition" of a STRUCT and a PROGRAM that did.
 */
import { describe, expect, it } from "vitest";
import { WRITERS, build, errorsOf, runIn } from "./two-writers.js";

const KINDS: [string, string][] = [
  ["a data type", "TYPE Pump : STRUCT a : INT; END_STRUCT END_TYPE"],
  ["a data type", "TYPE PUMP : (Off, On); END_TYPE"],
  ["a function", "FUNCTION Pump : INT Pump := 1; END_FUNCTION"],
  [
    "a function block",
    "FUNCTION_BLOCK pump VAR a : INT; END_VAR END_FUNCTION_BLOCK",
  ],
  ["an interface", "INTERFACE Pump METHOD M END_METHOD END_INTERFACE"],
  ["a program", "PROGRAM Pump VAR a : INT; END_VAR END_PROGRAM"],
];
const MAIN = "PROGRAM Main VAR z : INT; END_VAR z := 1; END_PROGRAM";

describe("one name, one declaration", () => {
  const pairs = KINDS.flatMap(([a, x]) =>
    KINDS.filter(([b]) => a !== b).map(([b, y]) => [a, b, x, y] as const),
  );
  it.each(pairs)("%s and %s", (a, b, x, y) => {
    for (const w of WRITERS) {
      const one = build(`${x}\n${y}\n${MAIN}`, w).errors;
      expect(one).toHaveLength(1);
      expect(one[0]!.line).toBe(2);
      expect(one[0]!.message).toMatch(
        new RegExp(
          `^'pump' is declared as ${b}, but the name is already that of ${a} \\(main\\.st:1\\): `,
          "i",
        ),
      );
      // in two files: both are named
      const two = build(
        [
          { name: "a.st", text: x },
          { name: "b.st", text: `\n${y}` },
          { name: "main.st", text: MAIN },
        ],
        w,
      ).errors;
      expect(two).toHaveLength(1);
      const said = `${two[0]!.file}:${two[0]!.line} ${two[0]!.message}`;
      expect(said).toContain("a.st:1");
      expect(said).toContain("b.st:2");
    }
  });

  it.each([
    ...KINDS,
    ["a global variable", "VAR_GLOBAL PUMP : BOOL; END_VAR"],
    ["a global constant", "VAR_GLOBAL CONSTANT PUMP : BOOL := TRUE; END_VAR"],
  ])("a global variable and %s", (what, x) => {
    const g = "VAR_GLOBAL Pump : INT; END_VAR";
    for (const w of WRITERS) {
      const one = build(`${x}\n${g}\n${MAIN}`, w).errors;
      expect(one).toHaveLength(1);
      expect(one[0]!.line).toBe(2);
      expect(one[0]!.message).toMatch(
        new RegExp(
          `^The global variable 'Pump' has the name of ${what} \\(main\\.st:1\\): `,
        ),
      );
      const files = [
        { name: "g.st", text: `\n${g}` },
        { name: "x.st", text: x },
        { name: "main.st", text: MAIN },
      ];
      const two = build(files, w).errors;
      expect(two).toHaveLength(1);
      const said = `${two[0]!.file}:${two[0]!.line} ${two[0]!.message}`;
      expect(said).toContain("g.st:2");
      expect(said).toContain("x.st:1");
    }
  });

  it("two interfaces of one name", () => {
    const i = "INTERFACE Pump METHOD M END_METHOD END_INTERFACE";
    for (const w of WRITERS)
      expect(errorsOf(`${i}\n${i}\n${MAIN}`, w)).toEqual([
        expect.stringContaining("already that of an interface (main.st:1)"),
      ]);
  });

  it("a variable, a member or a method may have the name of a type or POU", () => {
    const src = `TYPE Pump : STRUCT Motor : INT; END_STRUCT END_TYPE
FUNCTION Motor : INT Motor := 3; END_FUNCTION
FUNCTION_BLOCK Fan METHOD Motor : INT Motor := 4; END_METHOD END_FUNCTION_BLOCK
PROGRAM Main VAR p : Pump; f : Fan; r : INT; END_VAR p.Motor := Motor(); r := p.Motor * 10 + f.Motor(); END_PROGRAM`;
    for (const w of WRITERS) expect(runIn(w, src, ["r"])).toEqual([34]);
  }, 60000);
});
