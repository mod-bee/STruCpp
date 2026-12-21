/**
 * ST names that begin with one underscore (IEC 61131-3 6.1.2, Table 2
 * feature 3) are written upper case, `_X`, a form C++ reserves: they are
 * written `st_X` in every C++ text (src/backend/reserved-names.ts).
 */

import { describe, it, expect } from "vitest";
import { compile } from "../../src/index.js";
import {
  renameReservedNames,
  reservedStNames,
} from "../../src/backend/reserved-names.js";

describe("reserved ST names in the C++ output", () => {
  it("finds the names with one leading underscore, in paths too", () => {
    const names = reservedStNames({
      a: "_new",
      b: ["S1._x", "plain", "__DIRECT_QX0_0", "_12V7", "not a name _y"],
      c: new Map([["_t", 1]]),
    });
    expect([...names].sort()).toEqual(["_NEW", "_T", "_X"]);
  });

  it("renames tokens only: not in literals, comments or preprocessor lines", () => {
    const names = new Set(["_X", "_NEW"]);
    const cpp = [
      "#ifndef _NEW",
      "S1._X = _NEW; // _X",
      '/* _X */ f("_X", \'_\', u8"_X", R"D(_X)D", A_X, _XY, __X);',
    ].join("\n");
    expect(renameReservedNames(cpp, names)).toBe(
      [
        "#ifndef _NEW",
        "S1.st_X = st_NEW; // _X",
        '/* _X */ f("_X", \'_\', u8"_X", R"D(_X)D", A_X, _XY, __X);',
      ].join("\n"),
    );
  });

  it("writes them alike in the header, the bodies and the debug table", () => {
    const result = compile(`
      FUNCTION_BLOCK Step
      VAR PUBLIC _x : BOOL; _new : BOOL; END_VAR
      METHOD PUBLIC Activate
        _x := TRUE; _new := TRUE;
      END_METHOD
      END_FUNCTION_BLOCK
      PROGRAM Main
      VAR S1 : Step := (_x := TRUE, _new := TRUE); _count : INT; END_VAR
        IF S1._x THEN _count := _count + 1; END_IF;
      END_PROGRAM
      CONFIGURATION Cfg RESOURCE Res ON PLC
        TASK T(INTERVAL := T#10ms, PRIORITY := 1);
        PROGRAM P WITH T : Main;
      END_RESOURCE END_CONFIGURATION
    `);
    expect(result.errors.map((e) => e.message)).toEqual([]);
    const all = [
      result.headerCode,
      result.cppCode,
      result.debugTableCpp ?? "",
    ].join("\n");
    expect(all).toMatch(/\bst_NEW\b/);
    expect(all).toMatch(/\bst_X\b/);
    expect(all).toMatch(/\bst_COUNT\b/);
    // no reserved spelling left outside literals and comments
    const code = all
      .replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "")
      .replace(/"(?:[^"\\\n]|\\.)*"/g, "")
      .replace(/^\s*#.*$/gm, "");
    expect(code).not.toMatch(/(?<![A-Za-z0-9_])_(NEW|X|COUNT)\b/);
    // the debugger's paths keep the ST names
    expect(
      result.debugMap?.leaves.map((l) => l.path.toUpperCase()) ?? [],
    ).toContain("P.S1._X");
  });
});
