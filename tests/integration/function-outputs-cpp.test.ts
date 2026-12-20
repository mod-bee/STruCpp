/**
 * A function stores nothing from one call to the next, its outputs neither
 * (IEC 61131-3 6.6.2.1, 6.6.2.3; a method's variables likewise, 6.6.5.4.4
 * rule 9): an output the body does not write has its initial value after the
 * call, declared or its type's, not what the caller's variable held before.
 * A VAR_OUTPUT ARRAY [*] is a view onto the caller's array (6.6.2.2 rule 7),
 * each element set to its type's initial value at the start of the call. An
 * ARRAY [*] OF STRING(n) is a view over elements of that length.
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
TYPE MYINT : INT := 5; END_TYPE
TYPE PT : STRUCT v : INT := 7; END_STRUCT END_TYPE
FUNCTION Some : BOOL
  VAR_INPUT w : BOOL; END_VAR
  VAR_OUTPUT o1 : INT; o2 : INT := 3; o3 : MYINT; o4 : PT; o5 : STRING(5) := 'xy'; END_VAR
  IF w THEN o1 := 11; o2 := 12; o3 := 13; o4.v := 14; o5 := 'zz'; END_IF
  Some := TRUE;
END_FUNCTION
FUNCTION SetOne : BOOL
  VAR_INPUT i : DINT; END_VAR
  VAR_OUTPUT a : ARRAY[*] OF MYINT; END_VAR
  a[i] := 1; SetOne := TRUE;
END_FUNCTION
FUNCTION Grid : BOOL
  VAR_OUTPUT g : ARRAY[*, *] OF INT; END_VAR
  g[UPPER_BOUND(g, 1), UPPER_BOUND(g, 2)] := 9;
END_FUNCTION
FUNCTION Lens : DINT
  VAR_IN_OUT s : ARRAY[*] OF STRING(10); END_VAR
  VAR i : DINT; END_VAR
  FOR i := LOWER_BOUND(s, 1) TO UPPER_BOUND(s, 1) DO Lens := Lens + LEN(s[i]); END_FOR
END_FUNCTION
FUNCTION_BLOCK Holder
  METHOD M : BOOL
    VAR_INPUT w : BOOL; END_VAR
    VAR_OUTPUT q : INT := 4; r : ARRAY[*] OF INT; END_VAR
    IF w THEN q := 21; r[LOWER_BOUND(r, 1)] := 22; END_IF
    M := TRUE;
  END_METHOD
END_FUNCTION_BLOCK
PROGRAM Main
VAR
  k : INT;
  a1, a2, a3 : INT;
  a4 : PT;
  a5 : STRING(5);
  x : ARRAY[0..2] OF MYINT := [9, 9, 9];
  g : ARRAY[1..2, 1..3] OF INT := [6(8)];
  s : ARRAY[0..1] OF STRING(10) := ['ab', 'cde'];
  n : DINT;
  h : Holder;
  mq : INT;
  mr : ARRAY[1..2] OF INT;
  b : BOOL;
END_VAR
  k := k + 1;
  b := Some(w := k = 1, o1 => a1, o2 => a2, o3 => a3, o4 => a4, o5 => a5);
  b := SetOne(i := k, a => x);
  b := Grid(g => g);
  n := Lens(s);
  b := h.M(w := k = 1, q => mq, r => mr);
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION`;

describeIfGpp("function and method outputs", () => {
  let tempDir: string;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-fn-outputs-"));
  });

  afterAll(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("start each call from their initial values; ARRAY [*] outputs are the caller's", () => {
    const result = compile(SOURCE, { headerFileName: "generated.hpp" });
    expect(result.errors.map((e) => e.message)).toEqual([]);
    const dir = path.join(tempDir, "outputs");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "generated.hpp"), result.headerCode);
    fs.writeFileSync(path.join(dir, "generated.cpp"), result.cppCode);
    fs.writeFileSync(
      path.join(dir, "main.cpp"),
      `#include "generated.hpp"
#include <cstdio>
#include <string>
strucpp::Configuration_CONFIG0 g_config;
static int fails = 0;
static void check(const char* what, double got, double want) {
  if (got != want) { printf("FAIL %s: got %g want %g\\n", what, got, want); ++fails; }
}
static void check_s(const char* what, const std::string& got, const char* want) {
  if (got != want) { printf("FAIL %s: got '%s' want '%s'\\n", what, got.c_str(), want); ++fails; }
}
int main() {
  auto& p = g_config.INSTANCE0;
  p.run();
  check("o1 written", (double)p.A1, 11);
  check("x[1] written", (double)p.X[1], 1);
  check("x[0] reset", (double)p.X[0], 5);
  check("x[2] reset", (double)p.X[2], 5);
  check("g reset", (double)p.G(1, 1), 0);
  check("g written", (double)p.G(2, 3), 9);
  check("string view", (double)p.N, 5);
  check("method q written", (double)p.MQ, 21);
  check("method r written", (double)p.MR[1], 22);
  p.run();
  check("o1 not written: 0", (double)p.A1, 0);
  check("o2 not written: its initial value", (double)p.A2, 3);
  check("o3 not written: its type's", (double)p.A3, 5);
  check("o4 not written: the structure's", (double)p.A4.V, 7);
  check_s("o5 not written: its initial value", p.A5.get().c_str(), "xy");
  check("x[1] reset", (double)p.X[1], 5);
  check("x[2] written", (double)p.X[2], 1);
  check("method q not written", (double)p.MQ, 4);
  check("method r reset", (double)p.MR[1], 0);
  printf(fails ? "FAILURES=%d\\n" : "ALL_OK\\n", fails);
  return fails ? 1 : 0;
}
`,
    );
    const bin = path.join(dir, "outputs");
    execSync(
      `g++ -std=${CXX_STD} -I"${RUNTIME_INCLUDE_PATH}" -I"${dir}" -o "${bin}" ` +
        `"${path.join(dir, "main.cpp")}" "${path.join(dir, "generated.cpp")}"`,
      { encoding: "utf-8", env: cxxEnv },
    );
    expect(execSync(`"${bin}"`, { encoding: "utf-8" }).trim()).toBe("ALL_OK");
  });
});
