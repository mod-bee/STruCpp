/**
 * The `modbee` target's C++ POUs of a project (modbeeCppBlocks, whatever `library` they are given): a PROGRAM written in
 * C++, which its task calls, and the global variables a C++ program or block names in VAR_EXTERNAL. The program's own
 * unit hands the code their addresses at each call; one at a direct address is a copy, written back when changed.
 */
import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { execSync } from "child_process";
import { compile } from "../../src/index.js";
import { hasGpp } from "./test-helpers.js";

const RUNTIME = path.resolve(__dirname, "../../src/runtime/modbee");

const GLOBALS = `VAR_GLOBAL Total : DINT := 100; Name : STRING[20] := 'pump'; Level : ARRAY[1..3] OF REAL;
Start AT %IX0.3 : BOOL; Speed AT %IW2 : INT; Run AT %QX1.0 : BOOL; Out AT %QW4 : INT; END_VAR
VAR_GLOBAL CONSTANT Step : INT := 7; END_VAR
`;
const FAST = {
  declaration: `PROGRAM Fast
VAR_EXTERNAL Total : DINT; Name : STRING[20]; Level : ARRAY[1..3] OF REAL; Start : BOOL; Speed : INT; Run : BOOL; Out : INT; END_VAR
VAR nCalls : DINT; nSetups : INT; rMean : REAL; END_VAR
END_PROGRAM`,
  code: `static float mean(float a, float b, float c) { return (a + b + c) / 3; }
void setup() { nSetups++; Level[2] = 3.0f; }
void loop() {
  nCalls++;
  Total += 5;
  Level[1] = Level[1] + 1;
  rMean = mean(Level[1], Level[2], Level[3]);
  if (Start) { Run = true; Out = Speed * 2; }
  if (nCalls == 2) Name = "valve";
}
`,
};
const ADDER = {
  declaration: `FUNCTION_BLOCK Adder
VAR_INPUT nBy : DINT; END_VAR
VAR_EXTERNAL Total : DINT; END_VAR
VAR_OUTPUT nSeen : DINT; END_VAR
END_FUNCTION_BLOCK`,
  code: `void loop() { Total = Total + nBy; nSeen = Total; }
void setup() {}
`,
};
const MAIN = `PROGRAM Main
VAR_EXTERNAL Total : DINT; END_VAR
VAR a : Adder; END_VAR
  a(nBy := 1000);
END_PROGRAM
`;
const CONFIG = `CONFIGURATION C ${GLOBALS} RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1); PROGRAM F WITH T : Fast; PROGRAM P WITH T : Main; END_RESOURCE END_CONFIGURATION
`;

type Pou = { declaration: string; code: string };
const nameOf = (p: Pou) =>
  /^(?:PROGRAM|FUNCTION_BLOCK) (\w+)/.exec(p.declaration)![1]!;
function build(pous: Pou[], rest = MAIN + CONFIG) {
  return compile(`${pous.map((p) => p.declaration).join("\n")}\n${rest}`, {
    target: "modbee",
    codesys: true,
    iecIdentifiers: true,
    modbeeCppBlocks: [
      {
        library: "project",
        blocks: pous.map((p) => ({
          name: nameOf(p),
          code: p.code,
          codeLine: 1,
          file: `${nameOf(p)}.cpp`,
          declaration: p.declaration,
        })),
      },
    ],
  });
}

function layoutHeader(bin: Buffer, names: string[], types: string[]): string {
  const lines = ["#pragma once"];
  for (let o = 0; o + 20 <= bin.length; o += 20) {
    const t = names[bin.readUInt32LE(o)]!,
      m = names[bin.readUInt32LE(o + 4)]!;
    if (!types.includes(t)) continue;
    lines.push(
      m
        ? `#define MBL__${t}__${m} ${bin.readUInt32LE(o + 8)}u`
        : `#define MBL__${t} ${bin.readUInt32LE(o + 12)}u`,
    );
  }
  return `${lines.join("\n")}\n`;
}

/** Runs `body` of a main() with the program's image, its C++ in place of the empty unit. */
function run(r: ReturnType<typeof build>, body: string): string {
  expect(r.errors).toEqual([]);
  const out = r.modbee!;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modbee-cppprogram-"));
  try {
    fs.writeFileSync(path.join(dir, "program.h"), out.header);
    const files: [string, string][] = [
      ...out.units
        .filter((u) => u.name !== "CB_PROJECT")
        .map((u): [string, string] => [`u_${u.name}.cpp`, u.source]),
      ["link.cpp", out.linkSource],
      [
        "helpers.cpp",
        fs.readFileSync(path.join(RUNTIME, "modbee_helpers.cpp"), "utf8"),
      ],
      [
        "main.cpp",
        `#include "program.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
[[noreturn]] static void svc_fault(plc::Ctx&, uint32_t site) { printf("fault %u\\n", site >> 24); exit(1); }
static void svc_loop_point(plc::Ctx& c) { c.budget = 1000000; }
static int64_t svc_mono_ns() { return 0; }
static const plc::Services svc = { 1, 0, sizeof(plc::Services), svc_fault, svc_loop_point, svc_mono_ns };
alignas(16) static uint8_t ram[sizeof(Image)];
static const volatile uint32_t waiting = 0;
int main() {
  plc::Ctx ctx{ &svc, plc_link, plc_vt, ram, &waiting, 0, 1000000, 1 };
  image_init(ctx);
${body}
}
`,
      ],
    ];
    const flags = `-std=gnu++17 -Os -fno-exceptions -fno-rtti -w -I${RUNTIME} -I.`;
    for (const [f, text] of files) {
      fs.writeFileSync(path.join(dir, f), text);
      execSync(`g++ ${flags} -c ${f} -o ${f.replace(/\.cpp$/, ".o")}`, {
        cwd: dir,
      });
    }
    execSync(
      "objcopy -O binary --only-section=.modbee_layout u_LAYOUT.o layout.bin",
      { cwd: dir },
    );
    fs.writeFileSync(
      path.join(dir, "modbee_layout.h"),
      layoutHeader(
        fs.readFileSync(path.join(dir, "layout.bin")),
        out.layoutNames,
        out.cppBlocks[0]!.types,
      ),
    );
    fs.writeFileSync(path.join(dir, "blocks.cpp"), out.cppBlocks[0]!.source);
    execSync(`g++ ${flags} -c blocks.cpp -o blocks.o`, { cwd: dir });
    execSync(`g++ ${flags} *.o -o run`, { cwd: dir });
    return execSync("./run", { cwd: dir }).toString().trim();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("modbee target: C++ programs and VAR_EXTERNAL", () => {
  it("puts a C++ program's code into CB_<LIBRARY>, its body and its variables into the program", () => {
    const r = build([FAST, ADDER]);
    expect(r.errors).toEqual([]);
    const out = r.modbee!;
    expect(out.cppBlocks[0]).toMatchObject({
      library: "project",
      unit: "CB_PROJECT",
      entries: ["ADDER__cpp", "FAST__cpp"],
    });
    expect(out.link).toEqual(
      expect.arrayContaining([
        "FAST__body",
        "FAST__cpp",
        "ADDER__body",
        "ADDER__cpp",
      ]),
    );
    expect(
      out.leaves
        .map((l) => l.path)
        .filter((p) => /^F\./i.test(p) || /FAST/i.test(p)).length,
    ).toBeGreaterThan(0);
    // the pointers to the globals are no variables of the program
    expect(out.leaves.some((l) => /__EXT|SETUP__/.test(l.path))).toBe(false);
  });

  it.skipIf(!hasGpp)(
    "runs in its task: setup() once, its variables, globals, inputs and outputs",
    () => {
      const said = run(
        build([FAST, ADDER]),
        `  ram[0] = 0; task_T(ctx);
  printf("%d %d %g %d %s %d|", IMG.F.NCALLS, IMG.F.NSETUPS, IMG.F.RMEAN, IMG.TOTAL, IMG.NAME, ram[65] & 1);
  // %IX0.3 and %IW2 set: %QX1.0 and %QW4 follow, the bits beside %QX1.0 stay
  ram[0] = 8; const int16_t v = 21; memcpy(ram + 2, &v, 2); ram[65] = 0x80;
  task_T(ctx);
  int16_t q; memcpy(&q, ram + 68, 2);
  printf("%d %d %g %d %s %x %d %d", IMG.F.NCALLS, IMG.F.NSETUPS, IMG.F.RMEAN, IMG.TOTAL, IMG.NAME, ram[65], q, IMG.P.A.NSEEN);`,
      );
      expect(said).toBe(
        "1 1 1.33333 1105 pump 0|2 1 1.66667 2110 valve 81 42 2110",
      );
    },
  );

  it("says what a C++ POU cannot have", () => {
    const errors = (p: Pou, rest = MAIN + CONFIG) =>
      build(
        [FAST, ADDER].map((x) => (nameOf(x) === nameOf(p) ? p : x)),
        rest,
      )
        .errors.map((e) => e.message)
        .join("\n");
    expect(
      errors({
        ...ADDER,
        declaration: ADDER.declaration.replace(
          "END_FUNCTION_BLOCK",
          "METHOD Clear : BOOL END_METHOD\nEND_FUNCTION_BLOCK",
        ),
        code: `${ADDER.code}bool Clear() { return true; }\n`,
      }),
    ).toContain("a C++ block with methods has no VAR_EXTERNAL");
    expect(
      errors({
        ...FAST,
        declaration: FAST.declaration.replace(
          "END_PROGRAM",
          "VAR_TEMP t : INT; END_VAR\nEND_PROGRAM",
        ),
      }),
    ).toContain("VAR_TEMP");
    expect(
      errors({
        ...FAST,
        declaration: FAST.declaration.replace(
          "END_PROGRAM",
          "VAR x AT %IX5.0 : BOOL; END_VAR\nEND_PROGRAM",
        ),
      }),
    ).toContain("name it in VAR_EXTERNAL");
  });
});
