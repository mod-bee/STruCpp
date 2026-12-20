/**
 * VAR_IN_OUT CONSTANT (CODESYS, TwinCAT) in C++: a function's and a method's
 * is a `const T&`, a block's a `strucpp::InOutConst<T>`. An actual of the
 * parameter's own type is bound as it is; a literal, a constant or a string of
 * another length is passed as a copy in the parameter's type (`by_cref`),
 * never written back. The copy holds the declared number of characters, so a
 * string that may hold more is refused when the C++ is compiled (a
 * static_assert), not cut short.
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

const PROGRAM = (body: string, decl = "s : STRING(40)"): string => `
TYPE PT : STRUCT v : INT := 7; END_STRUCT END_TYPE
FUNCTION Len2 : DINT
  VAR_IN_OUT CONSTANT ${decl}; END_VAR
  Len2 := LEN(s) * 2;
END_FUNCTION
FUNCTION Twice : INT
  VAR_IN_OUT CONSTANT k : INT; p : PT; END_VAR
  Twice := k * 2 + p.v;
END_FUNCTION
FUNCTION_BLOCK FB
  VAR_IN_OUT CONSTANT w : WSTRING(20); END_VAR
  VAR_OUTPUT n : DINT; END_VAR
  n := LEN(w);
END_FUNCTION_BLOCK
FUNCTION_BLOCK Obj
  METHOD M : DINT
    VAR_IN_OUT CONSTANT s : STRING(40); END_VAR
    M := Len2(s) + 1;
  END_METHOD
END_FUNCTION_BLOCK
PROGRAM Main
  VAR CONSTANT c : STRING(40) := 'a constant longer than sixteen chars'; cp : PT := (v := 3); END_VAR
  VAR
    a : STRING(30) := 'thirty characters at most here';
    i : INT := 4;
    r1, r2, r3, r4, r5, r6, r7 : DINT;
    t : INT;
    f : FB;
    o : Obj;
    ws : WSTRING(12) := "twelve wides";
  END_VAR
${body}
END_PROGRAM

CONFIGURATION Config0
  RESOURCE Res0 ON PLC
    TASK task0(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM instance0 WITH task0 : Main;
  END_RESOURCE
END_CONFIGURATION`;

const MAIN = `#include "generated.hpp"
#include <cstdio>
strucpp::Configuration_CONFIG0 g_config;
static int fails = 0;
static void check(const char* what, double got, double want) {
  if (got != want) { printf("FAIL %s: got %g want %g\\n", what, got, want); ++fails; }
}
int main() {
  auto& p = g_config.INSTANCE0;
  p.run();
  check("variable", (double)p.R1, 60);
  check("literal", (double)p.R2, 10);
  check("constant", (double)p.R3, 72);
  check("elementary and structure", (double)p.T, 11);
  check("block, literal", (double)p.R4, 9);
  check("method, literal", (double)p.R5, 7);
  check("named literal", (double)p.R6, 76);
  check("block, variable", (double)p.R7, 12);
  printf(fails ? "FAILURES=%d\\n" : "ALL_OK\\n", fails);
  return fails ? 1 : 0;
}
`;

describeIfGpp("VAR_IN_OUT CONSTANT in C++", () => {
  let tempDir: string;
  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-inout-const-"));
  });
  afterAll(() => {
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  const build = (name: string, source: string): string => {
    const result = compile(source, {
      headerFileName: "generated.hpp",
      codesys: true,
    });
    expect(result.errors.map((e) => e.message)).toEqual([]);
    const dir = path.join(tempDir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "generated.hpp"), result.headerCode);
    fs.writeFileSync(path.join(dir, "generated.cpp"), result.cppCode);
    fs.writeFileSync(path.join(dir, "main.cpp"), MAIN);
    const bin = path.join(dir, name);
    execSync(
      `g++ -std=${CXX_STD} -I"${RUNTIME_INCLUDE_PATH}" -I"${dir}" -o "${bin}" ` +
        `"${path.join(dir, "main.cpp")}" "${path.join(dir, "generated.cpp")}" 2>&1`,
      { encoding: "utf-8", env: cxxEnv },
    );
    return bin;
  };

  it("reads variables, constants and literals, and writes nothing back", () => {
    const bin = build(
      "reads",
      PROGRAM(`
  r1 := Len2(a);
  r2 := Len2('hello');
  r3 := Len2(c);
  t := Twice(i, cp);
  f(w := "wide text");
  r4 := f.n;
  r5 := o.M('abc');
  r6 := Len2(s := 'a literal of thirty-nine characters ok');
  f(w := ws);
  r7 := f.n;`),
    );
    expect(execSync(`"${bin}"`, { encoding: "utf-8" }).trim()).toBe("ALL_OK");
  });

  it("refuses, when the C++ is compiled, a string longer than the parameter holds", () => {
    for (const body of ["  r1 := Len2(a);", "  r2 := Len2('hello there');"]) {
      let message = "";
      try {
        build(`long${body.length}`, PROGRAM(body, "s : STRING(5)"));
      } catch (e) {
        message = String((e as { stdout?: string }).stdout ?? e);
      }
      expect(message).toMatch(
        /VAR_IN_OUT CONSTANT STRING\(n\): the C\+\+ backend passes a copy of n characters/,
      );
    }
  });
});
