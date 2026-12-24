// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * __NEW and __DELETE run in both outputs: CODESYS online help "Operator: __NEW", "Operator: __DELETE", "Attribute:
 * enable_dynamic_creation"; Beckhoff infosys TC3 "__NEW" (tc3_plc_intro/45035998802876043).
 */

import { execFileSync } from "child_process";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";
import { describe, expect, it } from "vitest";
import { compile } from "../../src/index.js";
import { WRITERS, build, errorsOf, runIn, warningsOf } from "./two-writers.js";

const LOGGED = `
VAR_GLOBAL log : DINT; END_VAR
{attribute 'enable_dynamic_creation'}
FUNCTION_BLOCK Bas VAR PUBLIC n : INT := 4; END_VAR
  METHOD PUBLIC FB_Init : BOOL VAR_INPUT bInitRetains, bInCopyCode : BOOL; END_VAR log := log * 10 + 1; END_METHOD
  METHOD PUBLIC FB_Exit : BOOL VAR_INPUT bInCopyCode : BOOL; END_VAR log := log * 10 + 2; END_METHOD
  METHOD PUBLIC M : INT M := 1; END_METHOD
END_FUNCTION_BLOCK
{attribute 'enable_dynamic_creation'}
FUNCTION_BLOCK Der EXTENDS Bas VAR q : POINTER TO DWORD; END_VAR
  METHOD PUBLIC FB_Init : BOOL VAR_INPUT bInitRetains, bInCopyCode : BOOL; END_VAR log := log * 10 + 3; q := __NEW(DWORD, 16); END_METHOD
  METHOD PUBLIC FB_Exit : BOOL VAR_INPUT bInCopyCode : BOOL; END_VAR log := log * 10 + 4; __DELETE(q); END_METHOD
  METHOD PUBLIC OVERRIDE M : INT M := 2; END_METHOD
END_FUNCTION_BLOCK`;

/** Title, the program, the variables of Main and their values. */
const RUNS: [string, string, Record<string, number>][] = [
  [
    "scalars, arrays and structures, at their initial values",
    `
{attribute 'enable_dynamic_creation'}
TYPE P1 : STRUCT x : INT := 7; y : INT; END_STRUCT END_TYPE
PROGRAM Main
VAR a, b, c, d, i : INT; pi, pa : POINTER TO INT; pp, z : POINTER TO P1; END_VAR
  pi := __NEW(INT); a := pi^; pi^ := 5;
  pa := __NEW(INT, 10);
  FOR i := 0 TO 9 DO pa[i] := i; END_FOR
  a := a + pi^ + pa[9];
  pp := __NEW(P1); b := pp^.x * 10 + pp^.y; pp^.y := 3;
  z := __NEW(P1, 2); c := z[1].x + z[0].x;
  __DELETE(pi); __DELETE(pa); __DELETE(pp); __DELETE(z);
  IF pi = 0 AND pa = 0 AND pp = 0 AND z = 0 THEN d := 1; END_IF
  __DELETE(pi);
END_PROGRAM`,
    { a: 14, b: 70, c: 14, d: 1 },
  ],
  [
    "a block: FB_Init, its methods, FB_Exit of the new block through a pointer to its base",
    `${LOGGED}
PROGRAM Main
VAR a, b, c : INT; made, gone : DINT; p : POINTER TO Bas; END_VAR
  p := __NEW(Der); made := log;
  a := p^.M(); b := p^.n;
  log := 0; __DELETE(p); gone := log;
  IF p = 0 THEN c := 1; END_IF
END_PROGRAM`,
    { made: 13, a: 2, b: 4, gone: 42, c: 1 },
  ],
  [
    "several blocks and a structure of blocks: FB_Exit of each, the last first",
    `
VAR_GLOBAL log, no : DINT; END_VAR
{attribute 'enable_dynamic_creation'}
FUNCTION_BLOCK N VAR PUBLIC id : DINT; END_VAR
  METHOD PUBLIC FB_Init : BOOL VAR_INPUT bInitRetains, bInCopyCode : BOOL; END_VAR no := no + 1; id := no; END_METHOD
  METHOD PUBLIC FB_Exit : BOOL VAR_INPUT bInCopyCode : BOOL; END_VAR log := log * 10 + id; END_METHOD
END_FUNCTION_BLOCK
{attribute 'enable_dynamic_creation'}
TYPE Pair : STRUCT a : N; k : INT := 3; b : ARRAY[0..1] OF N; END_STRUCT END_TYPE
PROGRAM Main
VAR p : POINTER TO N; q : POINTER TO Pair; r : POINTER TO BYTE; three, two, bytes, k : DINT; END_VAR
  p := __NEW(N, 3); __DELETE(p); three := log;
  log := 0; q := __NEW(Pair); k := q^.k; __DELETE(q); two := log;
  log := 0; r := __NEW(N); __DELETE(r); bytes := log;
END_PROGRAM`,
    { three: 321, two: 654, k: 3, bytes: 7 },
  ],
  [
    "a list whose nodes are made and freed one by one",
    `
{attribute 'enable_dynamic_creation'}
TYPE Node : STRUCT v : INT; next : POINTER TO Node; END_STRUCT END_TYPE
PROGRAM Main
VAR first, nx : POINTER TO Node; i, sum, round : INT; END_VAR
  FOR round := 1 TO 50 DO
    FOR i := 1 TO 20 DO nx := __NEW(Node); nx^.v := i; nx^.next := first; first := nx; END_FOR
    sum := 0;
    WHILE first <> 0 DO sum := sum + first^.v; nx := first^.next; __DELETE(first); first := nx; END_WHILE
  END_FOR
END_PROGRAM`,
    { sum: 210 },
  ],
  [
    "0 for no elements, fewer than none and too many",
    `
PROGRAM Main VAR a, b, c : BOOL; p : POINTER TO LREAL; n : DINT := -1; END_VAR
  p := __NEW(LREAL, n); a := p = 0;
  p := __NEW(LREAL, 0); b := p = 0;
  p := __NEW(LREAL, 16#7FFFFFFFFFFFFFFF); c := p = 0;
END_PROGRAM`,
    { a: 1, b: 1, c: 1 },
  ],
  [
    "__DELETE of an address __NEW did not give, or freed before, is a fault",
    `
PROGRAM Main VAR a, b, k : INT; p, q : POINTER TO INT; e : __SYSTEM.ExceptionCode; END_VAR
  p := ADR(k);
  __TRY __DELETE(p); a := 1; __CATCH(e) a := 2; __ENDTRY
  p := __NEW(INT); q := p; __DELETE(p);
  __TRY __DELETE(q); b := 1; __CATCH(e) b := 2; __ENDTRY
END_PROGRAM`,
    { a: 2, b: 2 },
  ],
  [
    "a text in bytes (Beckhoff's example) and in a STRING",
    `
PROGRAM Main VAR a, b : INT; p : POINTER TO STRING(30); s : POINTER TO STRING(20); END_VAR
  p := __NEW(BYTE, 31); p^ := 'abcd'; a := LEN(p^);
  s := __NEW(STRING(20)); s^ := 'xy'; b := LEN(s^);
  __DELETE(p); __DELETE(s);
END_PROGRAM`,
    { a: 4, b: 2 },
  ],
  [
    "members of blocks and structures, elements of arrays, and a method's variables as the pointer",
    `
{attribute 'enable_dynamic_creation'}
TYPE S : STRUCT v : INT := 5; END_STRUCT END_TYPE
FUNCTION_BLOCK Owner VAR PUBLIC p : POINTER TO S; a : ARRAY[0..2] OF POINTER TO INT; END_VAR
  METHOD PUBLIC Make : INT VAR k : INT; t : POINTER TO S; END_VAR
    p := __NEW(S);
    FOR k := 0 TO 2 DO a[k] := __NEW(INT); a[k]^ := k + 1; END_FOR
    t := __NEW(S); Make := t^.v + p^.v + a[0]^ + a[1]^ + a[2]^;
    __DELETE(t); __DELETE(THIS^.p);
    FOR k := 0 TO 2 DO __DELETE(a[k]); END_FOR
  END_METHOD
END_FUNCTION_BLOCK
PROGRAM Main VAR o : Owner; a : INT; b : BOOL; END_VAR
  a := o.Make(); b := o.p = 0 AND o.a[2] = 0;
END_PROGRAM`,
    { a: 16, b: 1 },
  ],
];

const TYPES = `
INTERFACE I1 END_INTERFACE
FUNCTION_BLOCK Plain VAR n : INT; END_VAR END_FUNCTION_BLOCK
TYPE PlainS : STRUCT n : INT; END_STRUCT END_TYPE
{attribute 'enable_dynamic_creation'}
FUNCTION_BLOCK A1 VAR n : INT; END_VAR END_FUNCTION_BLOCK
{attribute 'enable_dynamic_creation'}
FUNCTION_BLOCK ABSTRACT A2 VAR n : INT; END_VAR END_FUNCTION_BLOCK
{attribute 'enable_dynamic_creation'}
FUNCTION_BLOCK A3 VAR n : INT; END_VAR END_FUNCTION_BLOCK`;
const main = (vars: string, body: string): string =>
  `${TYPES}\nPROGRAM Main VAR ${vars} END_VAR ${body} END_PROGRAM`;

const REFUSED: [string, string, RegExp][] = [
  [
    "a block without the attribute",
    main("p : POINTER TO Plain;", "p := __NEW(Plain);"),
    /^__NEW\(PLAIN\): PLAIN needs \{attribute 'enable_dynamic_creation'\} before its declaration$/,
  ],
  [
    "a structure without the attribute",
    main("p : POINTER TO PlainS;", "p := __NEW(PlainS);"),
    /PLAINS needs \{attribute/,
  ],
  [
    "in an expression",
    main("k : INT;", "IF __NEW(INT) <> 0 THEN k := 1; END_IF"),
    /^__NEW stands only on the right side of an assignment/,
  ],
  [
    "into a variable that is no pointer",
    main("k : INT;", "k := __NEW(INT);"),
    /^__NEW gives a pointer/,
  ],
  [
    "__DELETE of a variable that is no pointer",
    main("k : INT;", "__DELETE(k);"),
    /^__DELETE takes a pointer/,
  ],
  [
    "another block",
    main("p : POINTER TO A1;", "p := __NEW(A3);"),
    /^Cannot assign POINTER TO A3 to POINTER TO A1$/,
  ],
  [
    "an ABSTRACT block",
    main("p : POINTER TO A2;", "p := __NEW(A2);"),
    /A2 is ABSTRACT/,
  ],
  [
    "an interface",
    main("p : POINTER TO BYTE;", "p := __NEW(I1);"),
    /I1 is an interface/,
  ],
  [
    "a number of elements that is no integer",
    main("p : POINTER TO INT; r : REAL;", "p := __NEW(INT, r);"),
    /^The number of elements of __NEW is an integer$/,
  ],
];

describe("__NEW and __DELETE", () => {
  for (const w of WRITERS) {
    for (const [title, source, wanted] of RUNS)
      it(`${title} (${w})`, () => {
        expect(runIn(w, source, Object.keys(wanted))).toEqual(
          Object.values(wanted),
        );
      });
    for (const [title, source, error] of REFUSED)
      it(`refused: ${title} (${w})`, () => {
        const errors = errorsOf(source, w);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatch(error);
      });
  }

  it("a library's block needs no attribute", () => {
    const options = {
      fileName: "main.st",
      additionalSources: [
        {
          fileName: "lib.st",
          source:
            "FUNCTION_BLOCK L VAR n : INT; END_VAR END_FUNCTION_BLOCK",
        },
      ],
    };
    const text =
      "PROGRAM Main VAR p : POINTER TO L; END_VAR p := __NEW(L); END_PROGRAM";
    expect(compile(text, options).errors).toHaveLength(1);
    expect(
      compile(text, { ...options, librarySources: ["lib.st"] }).errors,
    ).toEqual([]);
  });

  it("a __DELETE in FB_Exit is no recursion", () => {
    expect(
      warningsOf(
        `${LOGGED}\nPROGRAM Main VAR p : POINTER TO Bas; END_VAR p := __NEW(Der); __DELETE(p); END_PROGRAM`,
        "modbee",
      ),
    ).toEqual([]);
  });
});

describe("the memory of __NEW on a controller (target modbee)", () => {
  const FILL = `
PROGRAM Main
VAR p, last : POINTER TO DWORD; many : INT; again : BOOL; a, b, c : POINTER TO BYTE; joined, spoilt : BOOL; END_VAR
  p := __NEW(DWORD, 6);
  WHILE p <> 0 DO many := many + 1; last := p; p := __NEW(DWORD, 6); END_WHILE
  __DELETE(last); last := __NEW(DWORD, 6); again := last <> 0;
END_PROGRAM`;
  it("is as large as it is set, 8192 bytes when it is not, and gives 0 when it is full", () => {
    // 24 bytes and a head of 8 each; 8 bytes and a bit for each 8 of the memory for itself
    expect(runIn("modbee", FILL, ["many", "again"])).toEqual([251, 1]);
    const set = compile(FILL, {
      target: "modbee",
      modbeeLimits: { dynamicBytes: 100 },
    });
    expect(set.modbee!.dynamic).toEqual({ bytes: 104, types: [] });
  });

  it("is not there in a program without them", () => {
    const r = build("PROGRAM Main VAR a : INT; END_VAR a := 1; END_PROGRAM", "modbee");
    expect(r.modbee!.dynamic).toBeUndefined();
    expect(r.modbee!.header).not.toContain("HEAP__");
  });

  it("names the types that may be made in it, with their type numbers", () => {
    const r = build(
      `${LOGGED}\n{attribute 'enable_dynamic_creation'} TYPE S : STRUCT n : INT; END_STRUCT END_TYPE\nPROGRAM Main VAR p : POINTER TO Bas; END_VAR p := __NEW(Der); END_PROGRAM`,
      "modbee",
    );
    expect(r.modbee!.dynamic!.types).toEqual(["BAS", "DER", "S"]);
    expect(r.modbee!.typeNumbers).toEqual({ BAS: 1, DER: 2 });
  });

  it("joins free places and survives a program that writes past its own", () => {
    expect(
      runIn(
        "modbee",
        `
PROGRAM Main
VAR a, b, c, d : POINTER TO DWORD; k, many : INT; joined, none : BOOL; END_VAR
  a := __NEW(DWORD, 1000); b := __NEW(DWORD, 1000);
  __DELETE(a); __DELETE(b);
  c := __NEW(DWORD, 2000); joined := c <> 0; __DELETE(c);
  a := __NEW(DWORD, 2); b := __NEW(DWORD, 2);
  FOR k := 0 TO 3 DO a[k] := 16#FFFFFFFF; END_FOR
  REPEAT d := __NEW(DWORD, 2); many := many + 1; UNTIL d = 0 END_REPEAT
  none := many > 100;
END_PROGRAM`,
        ["joined", "none"],
      ),
    ).toEqual([1, 1]);
  });

  it("places never overlap, are zeroed, and are found again only by their own address (random)", () => {
    const dir = mkdtempSync(join(tmpdir(), "strucpp-pool-"));
    const runtime = resolve(__dirname, "../../src/runtime/modbee");
    writeFileSync(
      join(dir, "t.cpp"),
      `#include "${runtime}/modbee_helpers.cpp"
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <map>
int main() {
    for (uint32_t size : {64u, 104u, 1000u, 8192u, 40000u}) {
        size = (size + 7) / 8 * 8;
        uint8_t* pool = static_cast<uint8_t*>(aligned_alloc(8, size));
        memset(pool, 0, size);
        std::map<uint8_t*, std::pair<uint32_t, uint32_t>> has;
        srand(size);
        for (int i = 0; i < 200000; i++) {
            if (rand() % 2) {
                const uint32_t each = 1 + rand() % 24, n = 1 + rand() % (rand() % 10 ? 8 : 60), no = 1 + rand() % 60000;
                uint8_t* p = static_cast<uint8_t*>(plc_m_new(pool, size, n, each, no));
                if (!p) { if (has.empty() && n * each + 32 + size / 64 < size) return printf("no room in an empty one\\n"), 1; continue; }
                if (p < pool || p + n * each > pool + size || (p - pool) % 8) return printf("outside\\n"), 1;
                auto after = has.lower_bound(p);
                if (after != has.end() && p + n * each > after->first - 8) return printf("over the next\\n"), 1;
                if (after != has.begin()) { auto b = std::prev(after); if (b->first + b->second.first > p - 8) return printf("over the last\\n"), 1; }
                for (uint32_t k = 0; k < n * each; k++) if (p[k]) return printf("not zeroed\\n"), 1;
                memset(p, 0xa5, n * each);
                has[p] = {n * each, no};
            } else if (!has.empty()) {
                auto it = std::next(has.begin(), rand() % has.size());
                uint32_t bytes = 0;
                for (uint8_t* q = it->first - 8; q < it->first + it->second.first; q++)
                    if (q != it->first && plc_m_drop(pool, size, q, &bytes)) return printf("another address\\n"), 1;
                if (plc_m_drop(pool, size, it->first, &bytes) != it->second.second || bytes != it->second.first) return printf("lost\\n"), 1;
                if (plc_m_drop(pool, size, it->first, &bytes)) return printf("twice\\n"), 1;
                plc_m_free(pool, it->first);
                if (plc_m_drop(pool, size, it->first, &bytes)) return printf("freed\\n"), 1;
                has.erase(it);
            }
        }
        free(pool);
    }
    puts("ok");
}
`,
    );
    try {
      execFileSync("g++", [
        "-std=c++17",
        "-O1",
        "-fsanitize=address,undefined",
        "-o",
        join(dir, "t"),
        join(dir, "t.cpp"),
      ]);
      expect(
        execFileSync(join(dir, "t"), { encoding: "utf8" }).trim(),
      ).toBe("ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60000);
});
