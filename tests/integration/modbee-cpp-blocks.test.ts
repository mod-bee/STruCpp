/**
 * The `modbee` target's C++ blocks of libraries (modbeeCppBlocks): a block written in C++ (OpenPLC's form: its ST
 * declaration, then setup(), loop() and its methods as `R Name() {`) is compiled with the program's own layout.
 * - its body and methods are registered in unit CB_<LIBRARY> (empty there: the simulator's), its __init in its own unit;
 * - cppBlocks gives the binding: views of the block on the writer's data, checked against the layout the CPU's compiler
 *   made of the program (modbee_layout.h: MBL__TYPE, MBL__TYPE__MEMBER), and the writer's entry points;
 * - setup() runs once, at the first call of the body or of a method; loop() at each call of the body.
 */
import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { execSync } from "child_process";
import { compile } from "../../src/index.js";
import { hasGpp } from "./test-helpers.js";

const RUNTIME = path.resolve(__dirname, "../../src/runtime/modbee");

const DECLARATION = `FUNCTION_BLOCK Doubler
VAR_INPUT nIn : INT; END_VAR
VAR_OUTPUT nOut : INT; nCalls : DINT; nSetups : DINT; END_VAR
METHOD Reset : BOOL
VAR_INPUT nTo : DINT; END_VAR
END_METHOD
END_FUNCTION_BLOCK`;

const CODE = `void setup() { nSetups = nSetups + 1; }
void loop() { nOut = (int16_t)(nIn * 2); nCalls = nCalls + 1; }
bool Reset() { nCalls = nTo; return true; }
`;

const PROGRAM = `${DECLARATION}
PROGRAM Main
VAR d : Doubler; x : INT := 21; r : BOOL; END_VAR
  d(nIn := x);
  IF d.nCalls = 3 THEN r := d.Reset(nTo := 100); END_IF;
END_PROGRAM
CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1); PROGRAM P WITH T : Main; END_RESOURCE END_CONFIGURATION
`;

function build(code = CODE) {
  const r = compile(PROGRAM, {
    target: "modbee",
    codesys: true,
    iecIdentifiers: true,
    modbeeCppBlocks: [
      { library: "demo-lib", blocks: [{ name: "Doubler", code, codeLine: 8, file: "Doubler.cpp", declaration: DECLARATION }] },
    ],
  });
  return r;
}

/** modbee_layout.h as the IDE writes it: from the section .modbee_layout of the compiled LAYOUT unit. */
function layoutHeader(bin: Buffer, names: string[], types: string[]): string {
  const lines = ["#pragma once"];
  for (let o = 0; o + 20 <= bin.length; o += 20) {
    const t = names[bin.readUInt32LE(o)]!,
      m = names[bin.readUInt32LE(o + 4)]!;
    if (!types.includes(t)) continue;
    lines.push(m ? `#define MBL__${t}__${m} ${bin.readUInt32LE(o + 8)}u` : `#define MBL__${t} ${bin.readUInt32LE(o + 12)}u`);
  }
  return `${lines.join("\n")}\n`;
}

describe("modbee target: C++ blocks of libraries", () => {
  it("registers the block's body and methods in CB_<LIBRARY> and gives its binding", () => {
    const r = build();
    expect(r.errors).toEqual([]);
    const out = r.modbee!;
    expect(out.units.map((u) => u.name)).toEqual(["DOUBLER", "CB_DEMO_LIB", "MAIN", "CONFIG", "LAYOUT"]);
    const cb = out.units.find((u) => u.name === "CB_DEMO_LIB")!.source;
    expect(cb).toContain("void DOUBLER__body(plc::Ctx& ctx, void* self_)");
    expect(cb).toContain("uint8_t DOUBLER__RESET(plc::Ctx& ctx, void* self_, int32_t NTO)");
    expect(out.units.find((u) => u.name === "DOUBLER")!.source).toContain("DOUBLER__init");
    expect(out.cppBlocks).toHaveLength(1);
    const b = out.cppBlocks[0]!;
    expect(b).toMatchObject({ library: "demo-lib", unit: "CB_DEMO_LIB", entries: ["DOUBLER__body", "DOUBLER__RESET"], types: ["DOUBLER"] });
    // its names as written in the declaration, its code where the library file has it
    expect(b.source).toContain("#define nCalls (self_->NCALLS)");
    expect(b.source).toContain('#line 8 "Doubler.cpp"');
    expect(b.source).toContain("static_assert(offsetof(strucpp::DOUBLER, NCALLS) == MBL__DOUBLER__NCALLS");
  });

  it("refuses a method the C++ does not define", () => {
    const r = build(CODE.replace(/bool Reset\(\)[^\n]*\n/, ""));
    expect(r.errors.map((e) => e.message).join("\n")).toContain("DOUBLER.RESET has no C++ definition");
  });

  it.skipIf(!hasGpp)("runs: setup() once, loop() each call, a method with its parameter; a wrong layout does not compile", () => {
    const r = build();
    expect(r.errors).toEqual([]);
    const out = r.modbee!;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modbee-cppblocks-"));
    try {
      fs.writeFileSync(path.join(dir, "program.h"), out.header);
      // the program's units without CB_DEMO_LIB: the binding has the real body and method
      const files: [string, string][] = [
        ...out.units.filter((u) => u.name !== "CB_DEMO_LIB").map((u): [string, string] => [`u_${u.name}.cpp`, u.source]),
        ["link.cpp", out.linkSource],
      ];
      for (const [f, text] of files) fs.writeFileSync(path.join(dir, f), text);
      const flags = `-std=gnu++17 -Os -fno-exceptions -fno-rtti -w -I${RUNTIME} -I.`;
      for (const [f] of files) execSync(`g++ ${flags} -c ${f} -o ${f.replace(/\.cpp$/, ".o")}`, { cwd: dir });
      execSync("objcopy -O binary --only-section=.modbee_layout u_LAYOUT.o layout.bin", { cwd: dir });
      const header = layoutHeader(fs.readFileSync(path.join(dir, "layout.bin")), out.layoutNames, out.cppBlocks[0]!.types);
      expect(header).toContain("#define MBL__DOUBLER__NCALLS ");
      fs.writeFileSync(path.join(dir, "modbee_layout.h"), header);
      fs.writeFileSync(path.join(dir, "blocks.cpp"), out.cppBlocks[0]!.source);
      execSync(`g++ ${flags} -c blocks.cpp -o blocks.o`, { cwd: dir });
      fs.writeFileSync(
        path.join(dir, "main.cpp"),
        `#include "program.h"
#include <stdio.h>
#include <stdlib.h>
[[noreturn]] static void svc_fault(plc::Ctx&, uint32_t site) { printf("fault %u\\n", site >> 24); exit(1); }
static void svc_loop_point(plc::Ctx& c) { c.budget = 1000000; }
static int64_t svc_mono_ns() { return 0; }
static const plc::Services svc = { 1, 0, sizeof(plc::Services), svc_fault, svc_loop_point, svc_mono_ns };
alignas(16) static uint8_t ram[sizeof(Image)];
static const volatile uint32_t waiting = 0;
int main() {
  plc::Ctx ctx{ &svc, plc_link, plc_vt, ram, &waiting, 0, 1000000, 1 };
  image_init(ctx);
  for (int i = 0; i < 5; i++) task_T(ctx);
  printf("%d %d %d %d\\n", IMG.P.D.NOUT, IMG.P.D.NCALLS, IMG.P.D.NSETUPS, IMG.P.R);
}
`,
      );
      execSync(`g++ ${flags} main.cpp *.o -o run`, { cwd: dir });
      // 3 calls, then Reset(100) in the third cycle, then 2 more calls
      expect(execSync("./run", { cwd: dir }).toString().trim()).toBe("42 102 1 1");

      // a block view whose member is not where the program has it: the compiler says so
      fs.writeFileSync(path.join(dir, "modbee_layout.h"), header.replace(/(#define MBL__DOUBLER__NCALLS )\d+u/, "$1999u"));
      let said = "";
      try {
        execSync(`g++ ${flags} -c blocks.cpp -o wrong.o`, { cwd: dir, stdio: "pipe" });
      } catch (e) {
        said = String((e as { stderr?: Buffer }).stderr ?? "");
      }
      expect(said).toContain("DOUBLER.NCALLS: its place is not the program's");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
