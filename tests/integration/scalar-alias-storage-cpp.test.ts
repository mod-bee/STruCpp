/**
 * A variable of an alias or subrange type is stored like one of its base type
 * (IEC 61131-3 6.4.4.3, 6.4.4.4): the debug table reads, forces and releases
 * it, and its neighbours keep their values.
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
TYPE
  Temp : REAL := 21.5;
  Level : INT(0..100) := 50;
  Warm : Temp;
  Tag : STRING[4] := 'ab';
  Rec : STRUCT t : Temp; l : Level; g : Tag; END_STRUCT;
END_TYPE
FUNCTION Twice : Temp VAR_INPUT x : Temp; END_VAR Twice := x * 2.0; END_FUNCTION
FUNCTION_BLOCK Fb VAR_INPUT i : Level; END_VAR VAR_OUTPUT o : Level; END_VAR o := i + 1; END_FUNCTION_BLOCK
PROGRAM P
VAR t : Temp; l : Level; w : Warm := 2.5; g : Tag; r : Rec; a : ARRAY[1..2] OF Level; f : Fb; v : Temp; after : INT := 7; END_VAR
VAR_EXTERNAL glob : Temp; END_VAR
  f(i := l); a[2] := f.o; v := Twice(x := w); g := 'abcdefgh'; glob := t;
END_PROGRAM
CONFIGURATION C
  VAR_GLOBAL glob : Temp; END_VAR
  RESOURCE Res ON PLC
    TASK T0(INTERVAL := T#10ms, PRIORITY := 0);
    PROGRAM I WITH T0 : P;
  END_RESOURCE
END_CONFIGURATION`;

describeIfGpp("variables of scalar alias types", () => {
  let dir: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-alias-"));
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("are read and forced through the debug table", () => {
    const result = compile(SOURCE, { headerFileName: "generated.hpp" });
    expect(result.errors.map((e) => e.message)).toEqual([]);
    const leaf = (p: string): string => {
      const l = result.debugMap!.leaves.find((x) => x.path === p);
      expect(l, p).toBeDefined();
      return `${l!.arrayIdx}, ${l!.elemIdx}`;
    };
    fs.writeFileSync(path.join(dir, "generated.hpp"), result.headerCode);
    fs.writeFileSync(path.join(dir, "generated.cpp"), result.cppCode);
    fs.writeFileSync(path.join(dir, "debug.cpp"), result.debugTableCpp!);
    fs.writeFileSync(
      path.join(dir, "main.cpp"),
      `#include "generated.hpp"
#include "debug_dispatch.hpp"
#include <cstdio>
#include <cstring>
using namespace strucpp;
Configuration_C g_config;
static float f(uint8_t a, uint16_t e) { uint8_t b[256]; float v; debug::handle_read(a, e, b); memcpy(&v, b, 4); return v; }
static int i(uint8_t a, uint16_t e) { uint8_t b[256]; int16_t v; debug::handle_read(a, e, b); memcpy(&v, b, 2); return v; }
static void s(uint8_t a, uint16_t e) { uint8_t b[256]; debug::handle_read(a, e, b); printf("%.*s ", b[0], (const char*)b + 1); }
int main() {
  g_config.I.run();
  printf("%g %d %g %d %d %g ", f(${leaf("I.T")}), i(${leaf("I.L")}), f(${leaf("I.W")}), i(${leaf("I.A[2]")}), i(${leaf("I.F.O")}), f(${leaf("I.V")}));
  printf("%g %d %g ", f(${leaf("I.R.T")}), i(${leaf("I.R.L")}), f(${leaf("GLOB")}));
  s(${leaf("I.G")}); s(${leaf("I.R.G")});
  puts("");
  const float nine = 9.0f;
  debug::handle_set(${leaf("I.T")}, true, (const uint8_t*)&nine, 4);
  g_config.I.run();
  printf("%g %d %g ", f(${leaf("I.T")}), i(${leaf("I.L")}), f(${leaf("GLOB")}));
  debug::handle_set(${leaf("I.T")}, false, nullptr, 0);
  printf("%g %d\\n", f(${leaf("I.T")}), i(${leaf("I.AFTER")}));
}
`,
    );
    const bin = path.join(dir, "main");
    execSync(
      `g++ -std=${CXX_STD} -w -I"${RUNTIME_INCLUDE_PATH}" -I"${dir}" -o "${bin}" ` +
        ["main.cpp", "generated.cpp", "debug.cpp"]
          .map((f) => `"${path.join(dir, f)}"`)
          .join(" "),
      { encoding: "utf-8", env: cxxEnv },
    );
    expect(
      execSync(`"${bin}"`, { encoding: "utf-8" }).trim().split("\n"),
    ).toEqual(["21.5 50 2.5 51 51 5 21.5 50 21.5 abcd ab ", "9 50 9 9 7"]);
  });
});
