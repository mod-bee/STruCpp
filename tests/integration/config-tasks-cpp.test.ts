/**
 * Configurations as ModBee runs them (IEC 61131-3 6.8, Tables 62 and 63),
 * compiled with g++ and run task by task: program connections set before and
 * copied after a run (8a to 9b), a block WITH a task of its own (6b, 6.8.2 e
 * and g), the freewheeling task of a program without WITH (6.8.2 d), the
 * task kind and SINGLE tables, and a program called by name (CODESYS).
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { compile } from "../../src/index.js";
import { hasGpp, CXX_STD } from "./test-helpers.js";

const describeIfGpp = hasGpp ? describe : describe.skip;

/** Builds the configuration with a main that runs `script` (task names) and
 *  prints the given expressions after each run. */
function run(
  dir: string,
  source: string,
  script: string[],
  show: string[],
): string[] {
  // codesys: a program called or read by its name (CODESYS, TwinCAT) needs it
  const result = compile(source, { headerFileName: "generated.hpp", codesys: true });
  expect(result.errors.map((e) => e.message)).toEqual([]);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "generated.hpp"), result.headerCode);
  const units = result.cppFiles.map((f) => {
    const file = path.join(dir, f.name);
    fs.writeFileSync(file, f.content);
    return `"${file}"`;
  });
  const main = path.join(dir, "main.cpp");
  fs.writeFileSync(
    main,
    `#include "generated.hpp"
#include <cstdio>
#include <cstring>
#include <string>
using namespace strucpp;
Configuration_C g_config;
static void run(const char* name) {
  ResourceInstance* rs = g_config.get_resources();
  for (size_t r = 0; r < g_config.get_resource_count(); r++)
    for (size_t t = 0; t < rs[r].task_count; t++)
      if (std::strcmp(rs[r].tasks[t].name, name) == 0)
        for (size_t p = 0; p < rs[r].tasks[t].program_count; p++) rs[r].tasks[t].programs[p]->run();
}
int main() {
  const char* script[] = {${script.map((s) => `"${s}"`).join(", ")}};
  for (const char* s : script) {
    run(s);
    std::string line;
${show.map((e) => `    line += std::to_string(static_cast<long long>(${e})) + " ";`).join("\n")}
    std::printf("%s\\n", line.c_str());
  }
  return 0;
}
`,
  );
  const out = path.join(dir, "case.out");
  const runtimeInclude = path.resolve(__dirname, "../../src/runtime/include");
  execSync(
    `g++ -std=${CXX_STD} -I"${runtimeInclude}" -I"${dir}" ${units.join(" ")} "${main}" -o "${out}"`,
    { stdio: "pipe" },
  );
  return execSync(`"${out}"`, { encoding: "utf-8" })
    .trim()
    .split("\n")
    .map((l) => l.trim());
}

describeIfGpp("configurations and tasks with g++", () => {
  let tempDir: string;
  beforeAll(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-config-tasks-"));
  });
  afterAll(() => {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it("sets an instance's inputs before its run and copies its outputs after it (Table 62 8, 9)", () => {
    const lines = run(
      path.join(tempDir, "connections"),
      `PROGRAM M VAR_INPUT i : INT; END_VAR VAR_OUTPUT o : INT; END_VAR o := i; END_PROGRAM
VAR_GLOBAL go : INT; END_VAR
CONFIGURATION C
  VAR_GLOBAL cg : INT; END_VAR
  RESOURCE R ON PLC
    TASK T(INTERVAL := T#10ms, PRIORITY := 1);
    PROGRAM P WITH T : M(i := 7, o => go);
    PROGRAM P2 WITH T : M(i := P.o, o => cg);
  END_RESOURCE
END_CONFIGURATION`,
      ["T"],
      ["GO", "g_config.P2.I", "CG.read()"],
    );
    expect(lines).toEqual(["7 7 7"]);
  });

  it("runs a block WITH its task; the program's call passes the inputs only (6.8.2 e, g)", () => {
    // Figure 27 b)'s G and Figure 28's P2, with bodies that show what runs
    const lines = run(
      path.join(tempDir, "tasked"),
      `FUNCTION_BLOCK A VAR_OUTPUT y1 : UINT; y2 : BYTE; END_VAR
  y1 := y1 + 1; y2 := UINT_TO_BYTE(y1 * 2);
END_FUNCTION_BLOCK
FUNCTION_BLOCK B VAR_INPUT b1 : UINT; b2 : BYTE; END_VAR VAR_OUTPUT sum : UINT; END_VAR
  sum := b1 + b2;
END_FUNCTION_BLOCK
PROGRAM G
  VAR_OUTPUT out1 : UINT; END_VAR
  VAR FB1 : A; FB2 : B; END_VAR
  FB1();
  out1 := FB1.y1;
  FB2(b1 := FB1.y1, b2 := FB1.y2);
END_PROGRAM
VAR_GLOBAL w : UINT; END_VAR
CONFIGURATION C RESOURCE R ON PLC
  TASK SLOW_1(INTERVAL := t#20ms, PRIORITY := 2);
  TASK FAST_1(INTERVAL := t#10ms, PRIORITY := 1);
  PROGRAM P2 : G(OUT1 => w, FB1 WITH SLOW_1, FB2 WITH FAST_1);
END_RESOURCE END_CONFIGURATION`,
      [
        "FREEWHEELING",
        "SLOW_1",
        "FREEWHEELING",
        "SLOW_1",
        "SLOW_1",
        "FREEWHEELING",
        "FAST_1",
        "FREEWHEELING",
      ],
      ["g_config.P2.FB1.Y1", "g_config.P2.FB1.Y2", "W", "g_config.P2.FB2.B1", "g_config.P2.FB2.SUM"],
    );
    expect(lines).toEqual([
      "0 0 0 0 0", // P2's FB1() does not run it
      "0 0 0 0 0", // its run is the program's to see at its next run
      "1 2 1 1 0",
      "1 2 1 1 0",
      "1 2 1 1 0",
      "3 6 3 3 0", // one whole run's outputs
      "3 6 3 3 0",
      "3 6 3 3 9", // FAST_1 ran FB2 with the inputs P2 gave it
    ]);
  });

  it("calls a program by its name: the one instance a task runs", () => {
    const lines = run(
      path.join(tempDir, "byname"),
      `PROGRAM Counter VAR_INPUT step : INT; END_VAR VAR_OUTPUT n : INT; END_VAR n := n + step; END_PROGRAM
PROGRAM Main VAR v : INT; END_VAR Counter(step := 2); v := Counter.n; END_PROGRAM
CONFIGURATION C RESOURCE R ON PLC
  TASK T(INTERVAL := T#10ms, PRIORITY := 1);
  PROGRAM P WITH T : Main;
END_RESOURCE END_CONFIGURATION`,
      ["T", "T"],
      ["g_config.P.V", "g_config.COUNTER.N"],
    );
    expect(lines).toEqual(["2 2", "4 4"]);
  });

  it("FOR tests the next value before it is stored; integer division by -1 wraps", () => {
    const lines = run(
      path.join(tempDir, "for"),
      `PROGRAM Main
  VAR s : SINT; c : INT; e : INT := 381; s3 : SINT; d : DINT := -2147483648; q : DINT; m : DINT; END_VAR
  c := 0; FOR s := 120 TO 127 DO c := c + 1; END_FOR;
  FOR s3 := 120 TO e DO END_FOR;
  q := d / -1; m := d MOD -1;
END_PROGRAM
CONFIGURATION C RESOURCE R ON PLC
  TASK T(INTERVAL := T#10ms, PRIORITY := 1);
  PROGRAM P WITH T : Main;
END_RESOURCE END_CONFIGURATION`,
      ["T"],
      ["g_config.P.C", "g_config.P.S", "g_config.P.S3", "g_config.P.Q", "g_config.P.M"],
    );
    // 381 as a SINT is 125: 120..125, then 126 ends it
    expect(lines).toEqual(["8 -128 126 -2147483648 0"]);
  });

  it("throws DivisionByZeroException for an integer division by zero", () => {
    expect(() =>
      run(
        path.join(tempDir, "div0"),
        `PROGRAM Main VAR a : INT := 1; z : INT; END_VAR a := a / z; END_PROGRAM
CONFIGURATION C RESOURCE R ON PLC
  TASK T(INTERVAL := T#10ms, PRIORITY := 1);
  PROGRAM P WITH T : Main;
END_RESOURCE END_CONFIGURATION`,
        ["T"],
        ["g_config.P.A"],
      ),
    ).toThrow(/DivisionByZeroException|Integer division by zero/);
  });
});
