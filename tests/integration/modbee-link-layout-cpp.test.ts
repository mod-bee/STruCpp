/**
 * The `modbee` target's units, link table and layout table (ModBee lean runtime design 4.3, 6.1, 6.3):
 * - one unit per POU, then CONFIG (image_init, the tasks) and LAYOUT;
 * - a call to another unit goes through `ctx.link[slot]`, one inside a unit is direct;
 * - a method of the instance's own type through `ctx.link[ctx.vt[type] + method]`, through an interface as through a
 *   reference to a base block;
 * - per type, each member's offset and size as the compiler laid them out, in the section .modbee_layout.
 */
import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { execSync } from "child_process";
import { compile } from "../../src/index.js";
import { hasGpp } from "./test-helpers.js";

const RUNTIME = path.resolve(__dirname, "../../src/runtime/modbee");

const SOURCE = `
TYPE S : STRUCT a : BOOL; b : DINT; c : INT; END_STRUCT END_TYPE
INTERFACE I METHOD Get : INT END_METHOD END_INTERFACE
FUNCTION_BLOCK B IMPLEMENTS I
VAR_INPUT x : INT; END_VAR
METHOD Get : INT Get := x; END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK D EXTENDS B
VAR_INPUT y : INT; END_VAR
METHOD Get : INT Get := x + y; END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK Plain VAR_INPUT z : INT; END_VAR END_FUNCTION_BLOCK
FUNCTION Twice : INT VAR_INPUT v : INT; END_VAR Twice := v * 2; END_FUNCTION
FUNCTION Four : INT VAR_INPUT v : INT; END_VAR Four := Twice(Twice(v)); END_FUNCTION
PROGRAM Main
VAR b : B; d : D; p : Plain; i : I; r : REF_TO B; s : S; viaI, viaRef, f : INT; END_VAR
  b.x := 1; d.x := 2; d.y := 3;
  i := d; viaI := i.Get();
  r := REF(d); viaRef := r^.Get();
  f := Four(5);
END_PROGRAM
CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1); PROGRAM P WITH T : Main; END_RESOURCE END_CONFIGURATION
`;

function build() {
  const r = compile(SOURCE, { target: "modbee", codesys: true, iecIdentifiers: true, locatedAreas: { I: 64, Q: 64, M: 128 } });
  expect(r.errors).toEqual([]);
  return r.modbee!;
}

describe("modbee target: units, link table, layout table", () => {
  it("tells constants apart in the layout table: an online change takes the new program's value", () => {
    const r = compile(`TYPE S : STRUCT a : INT; END_STRUCT END_TYPE
VAR_GLOBAL CONSTANT K : INT := 5; T1 : ARRAY[0..2] OF S := [(a := 1)]; NM : STRING(20) := 'x'; END_VAR
VAR_GLOBAL G : INT; END_VAR
FUNCTION_BLOCK FB VAR CONSTANT KB : LREAL := 1.5; END_VAR VAR_INPUT CONSTANT kin : INT := 2; END_VAR VAR v : S; END_VAR END_FUNCTION_BLOCK
PROGRAM Main VAR CONSTANT KP : BOOL := TRUE; END_VAR VAR f : FB; p : POINTER TO S; END_VAR END_PROGRAM
CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 0); PROGRAM P WITH T : Main; END_RESOURCE END_CONFIGURATION`, { target: "modbee" });
    expect(r.errors.map((e) => e.message)).toEqual([]);
    const names = r.modbee!.layoutNames, unit = r.modbee!.units.map((u) => u.source).join("\n");
    const rows = [...unit.matchAll(/^ {4}\{ (\d+), (\d+), .*, (\d+) \},$/gm)].map((m) => m.slice(1).map((i) => names[Number(i)]!));
    const constants = rows.filter(([, , of]) => of!.startsWith("const ")).map(([t, m, of]) => `${t}.${m} ${of}`);
    expect(constants.sort()).toEqual(["FB.KB const double", "Image.K const int16_t", "Image.NM const char[21]", "Image.T1 const ::S[3]", "MAIN.KP const uint8_t"]);
  });

  it("writes one unit per POU, then CONFIG and LAYOUT; the link table starts with plc_no_method", () => {
    const out = build();
    expect(out.units.map((u) => u.name)).toEqual(["TWICE", "FOUR", "B", "D", "PLAIN", "MAIN", "CONFIG", "LAYOUT"]);
    expect(out.link[0]).toBe("plc_no_method");
    // Twice calls inside FOUR's unit go through the slot; MAIN calls FOUR through its slot
    const four = out.units.find((u) => u.name === "FOUR")!.source;
    expect(four).toContain("plc::far<decltype(&TWICE)>(ctx, TWICE__SLOT)");
    const main = out.units.find((u) => u.name === "MAIN")!.source;
    expect(main).toContain("plc::far<decltype(&FOUR)>(ctx, FOUR__SLOT)");
    expect(main).toContain("plc::Method<");
    // two type numbers (B, D): vt[0] = 3, a row each, after the entry points
    expect(out.vt.length).toBe(4);
    expect(out.vt[0]).toBe(3);
    expect(out.link.slice(out.vt[1], out.vt[2])).toContain("B__GET");
    expect(out.link.slice(out.vt[2], out.vt[3])).toContain("D__GET");
  });

  it.skipIf(!hasGpp)("runs through the link table, and the layout table holds the compiler's offsets", () => {
    const out = build();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modbee-link-"));
    try {
      fs.writeFileSync(path.join(dir, "program.h"), out.header);
      const files = [...out.units.map((u) => [`u_${u.name}.cpp`, u.source]), ["link.cpp", out.linkSource]];
      for (const [f, text] of files) fs.writeFileSync(path.join(dir, f!), text!);
      fs.writeFileSync(path.join(dir, "main.cpp"), `#include "program.h"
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
  task_T(ctx);
  printf("%d %d %d\\n", IMG.P.VIAI, IMG.P.VIAREF, IMG.P.F);
}
`);
      const flags = `-std=gnu++17 -Os -fno-exceptions -fno-rtti -w -I${RUNTIME}`;
      for (const [f] of files) execSync(`g++ ${flags} -c ${f} -o ${f!.replace(/\.cpp$/, ".o")}`, { cwd: dir });
      execSync(`g++ ${flags} main.cpp *.o -o run`, { cwd: dir });
      expect(execSync("./run", { cwd: dir }).toString().trim()).toBe("5 5 20");

      // the section, read back from the object file
      execSync("objcopy -O binary --only-section=.modbee_layout u_LAYOUT.o layout.bin", { cwd: dir });
      const b = fs.readFileSync(path.join(dir, "layout.bin"));
      const recs: { type: string; member: string; offset: number; size: number; of: string }[] = [];
      for (let o = 0; o + 20 <= b.length; o += 20)
        recs.push({
          type: out.layoutNames[b.readUInt32LE(o)]!,
          member: out.layoutNames[b.readUInt32LE(o + 4)]!,
          offset: b.readUInt32LE(o + 8),
          size: b.readUInt32LE(o + 12),
          of: out.layoutNames[b.readUInt32LE(o + 16)]!,
        });
      const at = (t: string, m: string) => recs.find((x) => x.type === t && x.member === m);
      expect(at("S", "")).toMatchObject({ offset: 0, size: 12 });
      expect(at("S", "A")).toMatchObject({ offset: 0, size: 1 });
      expect(at("S", "")?.of).toBe("::S");
      // which blocks carry a type number: B and D (an interface, inheritance), not Plain; S is a structure
      expect([...out.typed].sort()).toEqual(["B", "D"]);
      expect(out.layoutNames).toContain("PLAIN");
      expect(at("S", "B")).toMatchObject({ offset: 4, size: 4 });
      expect(at("S", "C")).toMatchObject({ offset: 8, size: 2 });
      expect(at("B", "TYPE__")).toMatchObject({ offset: 0, size: 2 });
      expect(at("D", "(base)")).toMatchObject({ offset: 0 });
      expect(at("D", "Y")?.offset).toBeGreaterThanOrEqual(at("B", "")!.size - 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
