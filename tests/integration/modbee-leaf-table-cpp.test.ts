/**
 * The `modbee` target's leaf table (plc_leaves): an array is one row (its index ranges, its first element's offset, an
 * element's size, and how many rows follow), then its first element's rows once. Expanded in index order it gives the
 * writer's own per-element `leaves`, each at its place in the image.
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
TYPE S : STRUCT a : ARRAY[0..2] OF BOOL; b : REAL; s : STRING[5]; END_STRUCT; R : ARRAY[1..2] OF SINT; END_TYPE
PROGRAM Main
VAR RETAIN x : ARRAY[1..3] OF S; END_VAR
VAR m : ARRAY[-1..0, 2..4] OF DINT; n : ARRAY[1..2] OF R; one : ARRAY[1..1] OF R; big : ARRAY[1..1000] OF INT; z : INT; END_VAR
x[3].a[2] := TRUE; x[2].b := 1.5; m[0, 3] := 9; n[2][1] := 4; one[1][2] := 6; big[1000] := 77; z := 1;
END_PROGRAM
CONFIGURATION C RESOURCE R1 ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1); PROGRAM P WITH T : Main; END_RESOURCE END_CONFIGURATION
`;

function build() {
  const r = compile(SOURCE, { target: "modbee", codesys: true, iecIdentifiers: true, locatedAreas: { I: 64, Q: 64, M: 128 } });
  expect(r.errors).toEqual([]);
  return r.modbee!;
}

describe("modbee target: the leaf table", () => {
  it("writes an array once, with its first element's rows", () => {
    const out = build();
    const table = out.units.map((u) => u.source).join("\n") + out.linkSource;
    const rows = table.slice(table.indexOf("plc_leaves[] = {"), table.indexOf("};", table.indexOf("plc_leaves[] = {")));
    // 1,000 INTs: one row and one element row, not 1,000
    expect(rows).toContain('{"P.BIG", "[1..1000]"');
    expect(rows.split("\n").filter((l) => l.includes("{\"")).length).toBeLessThan(20);
    expect(out.leaves.length).toBe(15 + 6 + 4 + 2 + 1000 + 1);
  });

  it.skipIf(!hasGpp)("expands to the writer's leaves, each at its place", () => {
    const out = build();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modbee-leaves-"));
    try {
      fs.writeFileSync(path.join(dir, "program.h"), out.header);
      const files = [...out.units.map((u) => [`u_${u.name}.cpp`, u.source]), ["link.cpp", out.linkSource]];
      for (const [f, text] of files) fs.writeFileSync(path.join(dir, f!), text!);
      fs.writeFileSync(path.join(dir, "main.cpp"), `#include "program.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <string>
#include <vector>
[[noreturn]] static void svc_fault(plc::Ctx&, uint32_t site) { printf("fault %u\\n", site >> 24); exit(1); }
static void svc_loop_point(plc::Ctx& c) { c.budget = 1000000; }
static int64_t svc_mono_ns() { return 0; }
static const plc::Services svc = { 1, 0, sizeof(plc::Services), svc_fault, svc_loop_point, svc_mono_ns };
alignas(16) static uint8_t ram[sizeof(Image)];
static const volatile uint32_t waiting = 0;
static uint32_t one(uint32_t i, const std::string& prefix, uint32_t shift) {
  const plc_leaf& r = plc_leaves[i];
  if (r.type[0] != '[') {
    const uint8_t* p = ram + r.offset + shift;
    long v = r.bit >= 0 ? (*p >> r.bit) & 1 : !strcmp(r.type, "REAL") ? (long)(*(const float*)p * 10)
      : r.size == 1 ? (int8_t)*p : r.size == 2 ? *(const int16_t*)p : r.size == 4 ? *(const int32_t*)p : -1;
    printf("%s %s %d %ld\\n", (prefix + r.path).c_str(), r.type, r.retain, v);
    return i + 1;
  }
  std::vector<long> lo, hi;
  for (const char* p = r.type; *p == '['; ) { char* e; lo.push_back(strtol(p + 1, &e, 10)); hi.push_back(strtol(e + 2, &e, 10)); p = e + 1; }
  uint32_t end = i + 1 + (uint32_t)r.bit, k = 0;
  std::vector<long> at(lo);
  for (;;) {
    std::string p = prefix + r.path;
    for (long x : at) p += "[" + std::to_string(x) + "]";
    for (uint32_t j = i + 1; j < end; ) j = one(j, p, shift + k * r.size);
    k++;
    size_t d = at.size();
    while (d > 0 && ++at[d - 1] > hi[d - 1]) { at[d - 1] = lo[d - 1]; d--; }
    if (d == 0) break;
  }
  return end;
}
int main() {
  plc::Ctx ctx{ &svc, plc_link, plc_vt, ram, &waiting, 0, 1000000, 1 };
  image_init(ctx);
  task_T(ctx);
  for (uint32_t i = 0; i < plc_leaf_count; ) i = one(i, "", 0);
}
`);
      const flags = `-std=gnu++17 -Os -fno-exceptions -fno-rtti -w -I${RUNTIME}`;
      for (const [f] of files) execSync(`g++ ${flags} -c ${f} -o ${f!.replace(/\.cpp$/, ".o")}`, { cwd: dir });
      execSync(`g++ ${flags} main.cpp *.o -o run`, { cwd: dir });
      const lines = execSync("./run", { cwd: dir }).toString().trim().split("\n").map((l) => l.split(" "));
      expect(lines.map((l) => l[0])).toEqual(out.leaves.map((l) => l.path));
      const v = new Map(lines.map((l) => [l[0], Number(l[3])]));
      expect(v.get("P.X[3].A[2]")).toBe(1);
      expect(v.get("P.X[3].A[1]")).toBe(0);
      expect(v.get("P.X[2].B")).toBe(15);
      expect(v.get("P.M[0][3]")).toBe(9);
      expect(v.get("P.M[-1][3]")).toBe(0);
      expect(v.get("P.N[2][1]")).toBe(4);
      expect(v.get("P.ONE[1][2]")).toBe(6);
      expect(v.get("P.BIG[1000]")).toBe(77);
      expect(v.get("P.BIG[999]")).toBe(0);
      expect(v.get("P.Z")).toBe(1);
      // RETAIN carried in the element's rows
      expect(lines.find((l) => l[0] === "P.X[2].S")?.[2]).toBe("1");
      expect(lines.find((l) => l[0] === "P.Z")?.[2]).toBe("0");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
