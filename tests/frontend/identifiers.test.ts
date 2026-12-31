/**
 * The form of an identifier (IEC 61131-3 6.1.2, Table 2): letters, digits and
 * underscores, beginning with a letter or an underscore; not two underscores
 * in a row, not one at the end. CODESYS: "Multiple consecutive underscores are
 * not permitted", and names with two leading underscores are its own.
 * Checked with the iecIdentifiers option; without it these forms compile.
 */
import { describe, it, expect } from "vitest";
import { compile } from "../../src/index.js";

const errorsOf = (vars: string, body = "", iecIdentifiers = true): string[] =>
  compile(
    `PROGRAM Main VAR ${vars} END_VAR ${body} END_PROGRAM CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 0); PROGRAM I WITH T : Main; END_RESOURCE END_CONFIGURATION`,
    { iecIdentifiers },
  ).errors.map((e) => e.message);

describe("identifiers (IEC 61131-3 6.1.2, Table 2)", () => {
  it("takes Table 2's examples, 1 to 3", () => {
    expect(
      errorsOf(
        "IW215 : INT; IW215Z : INT; QX75 : INT; IDENT : INT; LIM_SW_5 : INT; LimSw5 : INT; abcd : INT; ab_Cd : INT; _MAIN : INT; _12V7 : INT;",
        "IW215 := 1; LimSw5 := LIM_SW_5 + ab_Cd + _12V7;",
      ),
    ).toEqual([]);
  });

  it("tells A_BCD from AB_CD, but not abcd from ABCD", () => {
    expect(errorsOf("A_BCD : INT; AB_CD : INT;")).toEqual([]);
    expect(errorsOf("abcd : INT; ABCD : INT;")).toEqual([
      "Symbol 'ABCD' already defined in scope 'MAIN'",
    ]);
  });

  it("refuses two underscores in a row and a trailing one (6.1.2's own examples)", () => {
    expect(errorsOf("LIM__SW5 : INT;")).toEqual([
      `'LIM__SW5' is not an identifier: it has two underscores in a row (IEC 61131-3 6.1.2: "Multiple leading or multiple embedded underlines are not allowed"; CODESYS: "Multiple consecutive underscores are not permitted")`,
    ]);
    expect(errorsOf("LIM_SW5_ : INT;")).toEqual([
      `'LIM_SW5_' is not an identifier: it ends with an underscore (IEC 61131-3 6.1.2: "Trailing underscores are not allowed")`,
    ]);
    expect(errorsOf("__LIM_SW5 : INT;")).toEqual([
      `'__LIM_SW5' cannot be used as a variable name: two leading underscores are not allowed (IEC 61131-3 6.1.2: "Multiple leading or multiple embedded underlines are not allowed"); CODESYS keeps such names for its own (__NEW, __SYSTEM, __XWORD)`,
    ]);
  });

  it("accepts these forms without the iecIdentifiers option (an HMI unit's HMI__Page)", () => {
    expect(
      errorsOf(
        "LIM__SW5 : INT; LIM_SW5_ : INT; __LIM_SW5 : INT; HMI__Page : INT;",
        "LIM__SW5 := LIM_SW5_ + __LIM_SW5 + HMI__Page;",
        false,
      ),
    ).toEqual([]);
  });

  it("keeps CODESYS's system names usable: __XWORD, and the form of its conversions' names", () => {
    expect(errorsOf("p : __XWORD; u : __UXINT; i : __XINT;")).toEqual([]);
    // DINT_TO___XWORD and __XWORD_TO_DINT have the form of names (whether they are known is another matter)
    expect(
      errorsOf(
        "p : __XWORD; d : DINT;",
        "p := DINT_TO___XWORD(d); d := __XWORD_TO_DINT(p);",
      ).filter(
        (m) =>
          m.includes("is not an identifier") ||
          m.includes("leading underscores"),
      ),
    ).toEqual([]);
  });

  it("takes a word that is one only beside a POU or a method as a variable, also of a FOR loop", () => {
    for (const w of ["Override", "Get", "Set", "On", "Final", "Abstract"]) {
      const body = `FOR ${w} := 0 TO 9 BY 2 DO n := n + ${w}; END_FOR; ${w} := 1;`;
      expect([w, errorsOf(`${w} : INT; n : INT;`, body)]).toEqual([w, []]);
    }
  });
});
