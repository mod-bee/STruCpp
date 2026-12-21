/**
 * IEC 61131-3 6.6.1.4.2: a formal call may be incomplete. "Any variable to
 * which no value is assigned in the list shall have the initial value, if
 * any, assigned in the declaration of the called entity, or the default value
 * for the associated data type." Table 20 1b: `A := LIMIT(IN := B, MX := 5)`,
 * where MN has the default value 0.
 *
 * A standard function's input left out takes the type the call's other inputs
 * of its kind give it; every call below is checked on the running program.
 * Accepted with the incompleteCalls option (call-binding-cpp.test.ts: without
 * it, an input left out is an error).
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
PROGRAM Main
VAR
  B : INT := 7;
  neg : INT := -3;
  a1, a2, a3, a4, a5, a6 : INT;
  w1, w2 : WORD;
  r1 : REAL;
  rin : REAL := -2.5;
  s1 : STRING := 'x';
  s2 : STRING := 'x';
  pick : BOOL := TRUE;
END_VAR
  a1 := LIMIT(IN := B, MX := 5);
  a2 := LIMIT(IN := neg, MX := 5);
  a3 := SEL(IN0 := 1, IN1 := 2);
  a4 := MUX(IN0 := 4, IN1 := 5);
  a5 := MUX(K := 1, IN0 := 4, IN2 := 6);
  a6 := SEL(G := pick, IN0 := 9);
  w1 := SHL(IN := WORD#16#0003);
  w2 := SHL(N := 2);
  r1 := LIMIT(MN := -1.0, IN := rin);
  s1 := SEL(G := pick, IN0 := 'a');
  s2 := MID(L := 2, P := 1);
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION`;

describeIfGpp("standard functions with inputs left out", () => {
  let tempDir: string;

  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-std-incomplete-"));
  });

  afterAll(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("gives each input left out its type's default", () => {
    const result = compile(SOURCE, {
      headerFileName: "generated.hpp",
      incompleteCalls: true,
    });
    expect(result.errors.map((e) => e.message)).toEqual([]);
    const dir = path.join(tempDir, "incomplete");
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
  check("limit", (double)p.A1, 5);
  check("limit mn 0", (double)p.A2, 0);
  check("sel g false", (double)p.A3, 1);
  check("mux k 0", (double)p.A4, 4);
  check("mux in1 0", (double)p.A5, 0);
  check("sel in1 0", (double)p.A6, 0);
  check("shl n 0", (double)p.W1, 3);
  check("shl in 0", (double)p.W2, 0);
  check("limit mx 0", (double)p.R1, -1);
  check_s("sel in1 empty", p.S1.get().c_str(), "");
  check_s("mid in empty", p.S2.get().c_str(), "");
  printf(fails ? "FAILURES=%d\\n" : "ALL_OK\\n", fails);
  return fails ? 1 : 0;
}
`,
    );
    const bin = path.join(dir, "incomplete");
    execSync(
      `g++ -std=${CXX_STD} -I"${RUNTIME_INCLUDE_PATH}" -I"${dir}" -o "${bin}" ` +
        `"${path.join(dir, "main.cpp")}" "${path.join(dir, "generated.cpp")}"`,
      { encoding: "utf-8", env: cxxEnv },
    );
    expect(execSync(`"${bin}"`, { encoding: "utf-8" }).trim()).toBe("ALL_OK");
  });
});
