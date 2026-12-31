/**
 * A variable named like a standard function.
 *
 * IEC 61131-3 keeps variables and functions in separate namespaces, so `sel`,
 * `limit`, `max` or `to_int` may name a variable while the POU still calls
 * SEL, LIMIT, MAX or TO_INT (`time` may not: TIME is an elementary type
 * keyword, IEC 61131-3 6.1.3 and Table 10). In C++ the member or local hid the
 * runtime function (`no match for call to (IEC_INT)(...)`); the generated
 * code now calls standard functions by their qualified name. The variables
 * keep their names, so the debugger sees the same paths.
 *
 * A global is different: its storage shares the runtime's C++ namespace, so
 * one name cannot be both. It is written st<NAME> in the C++ (reserved-names.ts),
 * and the debugger keeps its ST name.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { execSync } from "child_process";
import { compile } from "../../src/index.js";
import {
  hasGpp,
  RUNTIME_INCLUDE_PATH,
  cxxEnv,
  CXX_STD,
} from "./test-helpers.js";

const describeIfGpp = hasGpp ? describe : describe.skip;

const SOURCE = `
TYPE Range : STRUCT
  min : INT := 2;
  max : INT := 8;
END_STRUCT; END_TYPE

FUNCTION Clamp : INT
  VAR_INPUT max : INT; v : INT; END_VAR
  VAR abs : INT; END_VAR
  abs := ABS(v);
  Clamp := MIN(abs, max);
END_FUNCTION

FUNCTION_BLOCK Window
  VAR_INPUT v : INT; END_VAR
  VAR_OUTPUT min, len : INT; END_VAR
  min := MIN(v, 4);
  len := LEN('abc');
END_FUNCTION_BLOCK

PROGRAM Main
VAR
  sel, limit, max, clamped : INT;
  b : BOOL := TRUE;
  to_int : INT;
  r : REAL := 2.6;
  now : TIME;
  range : Range;
  w : Window;
  fromRange : INT;
END_VAR
  sel := SEL(b, 1, 20);
  limit := LIMIT(0, sel * 30, 9);
  max := MAX(sel, limit);
  to_int := REAL_TO_INT(r);
  now := TIME();
  fromRange := LIMIT(range.min, 100, range.max);
  w(v := 7);
  clamped := Clamp(max := 5, v := -12);
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION`;

describeIfGpp("variables named like standard functions", () => {
  let tempDir: string;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-std-names-"));
  });

  afterAll(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("calls the functions and keeps the variables", () => {
    const result = compile(SOURCE, { headerFileName: "generated.hpp" });
    expect(result.errors.map((e) => e.message)).toEqual([]);
    expect(result.cppCode).toContain("SEL = strucpp::SEL(");
    expect(result.cppCode).toContain("TO_INT = strucpp::TO_INT(");

    // The debugger addresses the variables by their IEC names.
    const paths = result.debugMap!.leaves.map((l) => l.path);
    for (const name of [
      "SEL",
      "LIMIT",
      "MAX",
      "TO_INT",
      "NOW",
      "RANGE.MIN",
      "W.MIN",
      "W.LEN",
    ]) {
      expect(paths).toContain(`INSTANCE0.${name}`);
    }

    fs.writeFileSync(path.join(tempDir, "generated.hpp"), result.headerCode);
    fs.writeFileSync(path.join(tempDir, "generated.cpp"), result.cppCode);
    fs.writeFileSync(
      path.join(tempDir, "main.cpp"),
      `#include "generated.hpp"
#include <cstdio>
strucpp::Configuration_CONFIG0 g_config;
static int fails = 0;
static void check(const char* what, double got, double want) {
  if (got != want) { printf("FAIL %s: got %g want %g\\n", what, got, want); ++fails; }
}
int main() {
  auto& p = g_config.INSTANCE0;
  p.run();
  check("sel", p.SEL, 20);
  check("limit", p.LIMIT, 9);
  check("max", p.MAX, 20);
  check("to_int", p.TO_INT, 3);
  check("fromRange", p.FROMRANGE, 8);
  check("w.min", p.W.MIN, 4);
  check("w.len", p.W.LEN, 3);
  check("clamped", p.CLAMPED, 5);
  printf(fails ? "FAILURES=%d\\n" : "ALL_OK\\n", fails);
  return fails ? 1 : 0;
}
`,
    );
    const bin = path.join(tempDir, "names");
    execSync(
      `g++ -std=${CXX_STD} -I"${RUNTIME_INCLUDE_PATH}" -I"${tempDir}" -o "${bin}" ` +
        `"${path.join(tempDir, "main.cpp")}" "${path.join(tempDir, "generated.cpp")}"`,
      { encoding: "utf-8", env: cxxEnv },
    );
    let out = "";
    try {
      out = execSync(`"${bin}"`, { encoding: "utf-8" });
    } catch (e) {
      out = (e as { stdout?: string }).stdout ?? String(e);
    }
    expect(out.trim()).toBe("ALL_OK");
  });
});

const INSTANCES = `
FUNCTION_BLOCK Twice
  VAR_INPUT G : REAL; END_VAR
  VAR_OUTPUT Q : REAL; END_VAR
  Q := Q + 2.0 * G;
END_FUNCTION_BLOCK
FUNCTION Own : INT
  VAR_INPUT G : INT; END_VAR
  Own := G;
END_FUNCTION
PROGRAM Main
VAR
  SEL, MAX, SHL, INT_TO_REAL, Own : Twice;
  a, b, c, d, e : REAL;
END_VAR
  SEL(G := 1.5); SEL(G := 1.5); a := SEL.Q;
  MAX(G := 2.0, Q => b);
  SHL(1.0); c := SHL.Q;
  INT_TO_REAL(G := 0.5); d := INT_TO_REAL.Q;
  Own(G := 3.5); e := Own.Q;
END_PROGRAM
CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION`;

describe("an instance of a block named like a function", () => {
  // A variable is nearer than a function (IEC 61131-3 6.9.1).
  it("is the block that a call runs, checked against the block's inputs", () => {
    for (const options of [{}, { target: "modbee" as const }]) {
      const result = compile(INSTANCES, options);
      expect(result.errors.map((e) => e.message)).toEqual([]);
    }
  });

  it("runs in C++", () => {
    if (!hasGpp) return;
    const result = compile(INSTANCES, { headerFileName: "generated.hpp" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-std-inst-"));
    try {
      fs.writeFileSync(path.join(dir, "generated.hpp"), result.headerCode);
      fs.writeFileSync(path.join(dir, "generated.cpp"), result.cppCode);
      fs.writeFileSync(
        path.join(dir, "main.cpp"),
        `#include "generated.hpp"
#include <cstdio>
strucpp::Configuration_CONFIG0 g_config;
int main() {
  auto& p = g_config.INSTANCE0;
  p.run();
  printf("%g %g %g %g %g", (double)p.A, (double)p.B, (double)p.C, (double)p.D, (double)p.E);
}
`,
      );
      const bin = path.join(dir, "inst");
      execSync(
        `g++ -std=${CXX_STD} -I"${RUNTIME_INCLUDE_PATH}" -I"${dir}" -o "${bin}" "${path.join(dir, "main.cpp")}" "${path.join(dir, "generated.cpp")}"`,
        { encoding: "utf-8", env: cxxEnv },
      );
      expect(execSync(`"${bin}"`, { encoding: "utf-8" })).toBe("6 4 2 1 7");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

const GLOBALS = `
VAR_GLOBAL to_real : INT := 4; END_VAR
PROGRAM Main
VAR_EXTERNAL limit, to_real, delete_str : INT; END_VAR
VAR a, n, l2 : INT; r : REAL; s : STRING; END_VAR
  a := LIMIT(0, 99, limit);
  r := TO_REAL(to_real) + 0.5;
  s := DELETE('abcdef', 2, 3);  (* 'abef': 2 characters from the 3rd *)
  delete_str := LEN(s);
  n := delete_str;
  limit := a + 1;
  l2 := limit;
END_PROGRAM
CONFIGURATION Config0
  VAR_GLOBAL limit : INT := 50; delete_str : INT; END_VAR
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION`;

describe("a global named like a standard function", () => {
  it("is written st<NAME> in C++, and the function is called by its qualified name", () => {
    const result = compile(GLOBALS, { headerFileName: "generated.hpp" });
    expect(result.errors.map((e) => e.message)).toEqual([]);
    const all = result.headerCode + result.cppCode;
    expect(all).toMatch(/\bstLIMIT\b/);
    expect(all).toMatch(/\bstTO_REAL\b/);
    expect(all).toMatch(/\bstDELETE_STR\b/);
    expect(all).toContain("strucpp::LIMIT(");
    // the debugger keeps the ST names (of the configuration's globals: a
    // top-level VAR_GLOBAL is not in the debug map, whatever its name)
    const paths = result.debugMap!.leaves.map((l) => l.path);
    expect(paths).toEqual(expect.arrayContaining(["LIMIT", "DELETE_STR"]));
  });

  (hasGpp ? it : it.skip)("compiles and runs with g++", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-std-globals-"));
    try {
      const result = compile(GLOBALS, { headerFileName: "generated.hpp" });
      expect(result.errors).toEqual([]);
      fs.writeFileSync(path.join(dir, "generated.hpp"), result.headerCode);
      fs.writeFileSync(path.join(dir, "generated.cpp"), result.cppCode);
      fs.writeFileSync(
        path.join(dir, "main.cpp"),
        `#include "generated.hpp"
#include <cstdio>
strucpp::Configuration_CONFIG0 g_config;
int main() {
  auto& p = g_config.INSTANCE0;
  p.run();
  const bool ok = p.A == 50 && p.R == 4.5f && p.N == 4 && p.L2 == 51;
  printf(ok ? "ALL_OK\\n" : "FAIL a=%d r=%g n=%d l2=%d\\n", (int)p.A, (double)p.R, (int)p.N, (int)p.L2);
  return ok ? 0 : 1;
}
`,
      );
      const bin = path.join(dir, "globals");
      execSync(
        `g++ -std=${CXX_STD} -I"${RUNTIME_INCLUDE_PATH}" -I"${dir}" -o "${bin}" ` +
          `"${path.join(dir, "main.cpp")}" "${path.join(dir, "generated.cpp")}"`,
        { encoding: "utf-8", env: cxxEnv },
      );
      let out = "";
      try {
        out = execSync(`"${bin}"`, { encoding: "utf-8" });
      } catch (e) {
        out = (e as { stdout?: string }).stdout ?? String(e);
      }
      expect(out.trim()).toBe("ALL_OK");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves a global named like the IEC name only alone", () => {
    // DELETE's C++ function is DELETE_STR; nothing is called DELETE.
    expect(compile("VAR_GLOBAL delete : INT; END_VAR").errors ?? []).toEqual(
      [],
    );
  });
});
