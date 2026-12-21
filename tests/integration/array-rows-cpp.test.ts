/**
 * A row of a multi-dimensional array in the C++ output (IEC 61131-3 6.5.3):
 * fewer subscripts than dimensions name an array of the remaining ones.
 * EXAMPLE 2 of 6.5.3 passes `A2[2]` of an `ARRAY [1..20, -2..2]` to `ARRAY [*]`;
 * a row may also be assigned either way and indexed again. The C++ writes it
 * `.at(i)`, a view of the row's elements (iec_array.hpp).
 */
import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { execSync } from "child_process";
import { compile } from "../../src/index.js";
import { hasGpp, RUNTIME_INCLUDE_PATH, cxxEnv, CXX_STD } from "./test-helpers.js";

const SOURCE = `
FUNCTION SUM : INT
VAR_IN_OUT A : ARRAY [*] OF INT; END_VAR
VAR i : DINT; END_VAR
  SUM := 0;
  FOR i := LOWER_BOUND(A, 1) TO UPPER_BOUND(A, 1) DO SUM := SUM + A[i]; END_FOR;
END_FUNCTION

FUNCTION ROWS : INT
VAR_IN_OUT M : ARRAY [*, *] OF INT; END_VAR
  ROWS := SUM(M[LOWER_BOUND(M, 1) + 1]);
END_FUNCTION

PROGRAM Main
VAR
  A2 : ARRAY [1..20, -2..2] OF INT := [20(5(1))];
  A3 : ARRAY [0..1, 1..2, 1..3] OF INT := [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  row : ARRAY [-2..2] OF INT;
  r3 : ARRAY [1..3] OF INT;
  s1, s2, s3, s4, s5, s6, e : INT;
END_VAR
  s1 := SUM(A2[2]);
  A2[3, 0] := 7;
  row := A2[3];
  s2 := row[0];
  row[2] := 9;
  A2[4] := row;
  s3 := A2[4, 2];
  e := A2[2][1];
  r3 := A3[1, 2];
  s4 := r3[3];
  A3[0, 1] := A3[1, 1];
  s5 := A3[0, 1, 2];
  s6 := ROWS(A2);
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION`;

(hasGpp ? describe : describe.skip)("rows of multi-dimensional arrays in C++", () => {
  it("passes, assigns and indexes them as the standard does", () => {
    const result = compile(SOURCE, { headerFileName: "generated.hpp" });
    expect(result.errors.map((e) => e.message)).toEqual([]);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-rows-"));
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
  printf("%d %d %d %d %d %d %d\\n", (int)p.S1, (int)p.S2, (int)p.S3, (int)p.E, (int)p.S4, (int)p.S5, (int)p.S6);
  return 0;
}
`,
      );
      const bin = path.join(dir, "rows");
      execSync(
        `g++ -std=${CXX_STD} -I"${RUNTIME_INCLUDE_PATH}" -I"${dir}" -o "${bin}" ` +
          `"${path.join(dir, "main.cpp")}" "${path.join(dir, "generated.cpp")}"`,
        { encoding: "utf-8", env: cxxEnv },
      );
      // SUM of a row of ones; the row copied out; the row copied in; one
      // element of a row; a row of a 3D array; a 3D row copied; a row of a view
      expect(execSync(`"${bin}"`, { encoding: "utf-8" }).trim()).toBe("5 7 9 1 12 8 5");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes a row as the checked access .at(i), whose index out of bounds faults", () => {
    const result = compile(
      SOURCE.replace("s1 := SUM(A2[2]);", "s1 := SUM(A2[21]);"),
      { headerFileName: "generated.hpp" },
    );
    expect(result.errors.map((e) => e.message)).toEqual([]);
    expect(result.cppCode).toMatch(/A2\.at\(21\)/);
  });
});
