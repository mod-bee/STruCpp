/**
 * FOR with a step that is not a literal runs in the direction of the step's
 * value (IEC 61131-3 7.3.3.4.2), and STRING_TO_* accepts a string literal.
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
FUNCTION Step : INT
VAR_EXTERNAL calls : INT; END_VAR
  calls := calls + 1;
  Step := -2;
END_FUNCTION

PROGRAM Main
VAR CONSTANT c : INT := -5; END_VAR
VAR
  i, j : INT; down : INT := -3; up : INT := 4; us : USINT; two : USINT := 2;
  s1, s2, s3, s4, s5, n : INT;
  a : INT; b : REAL; l : LREAL; d : DINT; t : TIME; w : WORD; o : BOOL;
END_VAR
VAR_EXTERNAL calls : INT; END_VAR
  FOR i := 9 TO 0 BY down DO s1 := s1 + i; END_FOR;
  FOR i := 0 TO 9 BY up DO s2 := s2 + i; END_FOR;
  FOR i := 10 TO 0 BY c DO
    FOR j := 4 TO 0 BY Step() DO
      IF j = 0 THEN EXIT; END_IF;
      s3 := s3 + j;
    END_FOR;
  END_FOR;
  FOR us := 1 TO 5 BY two DO s4 := s4 + USINT_TO_INT(us); END_FOR;
  FOR i := 1 TO 5 BY (up - 2) DO IF i = 3 THEN CONTINUE; END_IF; s5 := s5 + i; END_FOR;
  n := calls;
  a := STRING_TO_INT('42'); b := STRING_TO_REAL('2.5'); l := STRING_TO_LREAL('-0.25');
  d := STRING_TO_DINT('-70000'); t := STRING_TO_TIME('T#1s500ms'); w := STRING_TO_WORD('65535');
  o := STRING_TO_BOOL('TRUE');
END_PROGRAM

CONFIGURATION Config0
  VAR_GLOBAL calls : INT; END_VAR
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION`;

describeIfGpp("FOR step values and string literal conversions", () => {
  let dir: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-for-step-"));
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("gives the values of the standard", () => {
    const result = compile(SOURCE, { headerFileName: "generated.hpp" });
    expect(result.errors.map((e) => e.message)).toEqual([]);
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
  printf("%d %d %d %d %d %d\\n", (int)p.S1, (int)p.S2, (int)p.S3, (int)p.S4, (int)p.S5, (int)p.N);
  printf("%d %g %g %ld %lld %u %d\\n", (int)p.A, (double)p.B, (double)p.L, (long)p.D, (long long)p.T, (unsigned)p.W, (int)p.O);
}
`,
    );
    const bin = path.join(dir, "main");
    execSync(
      `g++ -std=${CXX_STD} -I"${RUNTIME_INCLUDE_PATH}" -I"${dir}" -o "${bin}" ` +
        `"${path.join(dir, "main.cpp")}" "${path.join(dir, "generated.cpp")}"`,
      { encoding: "utf-8", env: cxxEnv },
    );
    expect(
      execSync(`"${bin}"`, { encoding: "utf-8" }).trim().split("\n"),
    ).toEqual(["18 12 18 9 6 3", "42 2.5 -0.25 -70000 1500000000 65535 1"]);
  });
});
