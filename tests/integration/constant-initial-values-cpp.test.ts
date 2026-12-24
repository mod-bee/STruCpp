// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * Initial values of arrays and structures as constant data and a copy (modbee writer, const-init.ts), where that is
 * smaller than the statements that set them.
 */

import { describe, expect, it } from "vitest";
import { splitConst } from "../../src/backend/modbee/const-init.js";
import { WRITERS, build, runIn } from "./two-writers.js";

const list = (n: number, f: (i: number) => string) =>
  Array.from({ length: n }, (_, i) => f(i)).join(", ");
const constants = (source: string) =>
  (build(source, "modbee").cppCode.match(/static constexpr K\d+/g) ?? [])
    .length;
const main = (vars: string, body: string) =>
  `PROGRAM Main VAR ${vars} bad, i, j : DINT; END_VAR ${body} END_PROGRAM`;

// [what, program, how many of its variables are constant data, false: not for the C++ classes (a UNION, a TYPE's ADR)]
const RUNS: [string, string, number, false?][] = [
  [
    "a table of LREAL in two dimensions, a row given short",
    main(
      `t : ARRAY[1..8, 0..3] OF LREAL := [${list(7, (r) => `[${list(4, (c) => `${r * 10 + c}.125`)}]`)}, [70.125, 71.125]];`,
      `FOR i := 1 TO 8 DO FOR j := 0 TO 3 DO
         IF t[i, j] <> SEL(i = 8 AND j > 1, DINT_TO_LREAL((i - 1) * 10 + j) + 0.125, 0.0) THEN bad := bad + 1; END_IF
       END_FOR END_FOR`,
    ),
    1,
  ],
  [
    "each elementary type, a negative number, a large one, a value an enumeration names",
    `TYPE TC : (RED, GREEN := 5, BLUE); TD : INT (0..10) := 3; END_TYPE
     TYPE TP : STRUCT x : LREAL; y : REAL := 1.5; n : INT; l : LINT; u : ULINT; w : WORD := 16#ABCD; s : STRING(12) := 'a longer one'; ws : WSTRING(4) := "ab"; c : TC; b : BOOL; t : TIME := T#5s; dt1 : DT; d : TD; END_STRUCT END_TYPE
     VAR_GLOBAL CONSTANT k : INT := 7; f : LREAL := 0.5; END_VAR
     ${main(
       `p : ARRAY[1..4] OF TP := [${list(4, (i) => `(x := ${i}.0 / 8.0, y := -${i}.25, n := k * ${i} - 9, l := -9223372036854775807, u := 18446744073709551615, s := 'x$N$$${i}', c := TC.BLUE, b := TRUE, dt1 := DT#2024-02-29-12:00:00)`)}]; q : TP := (d := 9);`,
       `FOR i := 1 TO 4 DO
          IF p[i].x <> DINT_TO_LREAL(i - 1) / 8.0 OR p[i].y <> -DINT_TO_REAL(i - 1) - 0.25 OR p[i].n <> k * (i - 1) - 9 THEN bad := bad + 1; END_IF
          IF p[i].l <> -9223372036854775807 OR p[i].u <> 18446744073709551615 OR p[i].w <> 16#ABCD THEN bad := bad + 10; END_IF
          IF p[i].s <> CONCAT('x$N$$', DINT_TO_STRING(i - 1)) OR LEN(p[i].s) <> 4 OR p[i].ws <> "ab" THEN bad := bad + 100; END_IF
          IF p[i].c <> TC.BLUE OR NOT p[i].b OR p[i].t <> T#5s OR p[i].dt1 <> DT#2024-02-29-12:00:00 OR p[i].d <> 3 THEN bad := bad + 1000; END_IF
        END_FOR
        IF q.d <> 9 OR q.s <> 'a longer one' OR q.c <> TC.RED THEN bad := bad + 10000; END_IF`,
     )}`,
    1,
  ],
  [
    "an address among them, over a constant and under one",
    `VAR_GLOBAL g : INT := 3; h : INT := 4; END_VAR
     TYPE TR : STRUCT p : POINTER TO INT := ADR(g); v : ARRAY[0..3] OF DINT := [100001, 200002, 300003, 400004]; END_STRUCT END_TYPE
     ${main(
       `r : ARRAY[0..9] OF TR := [(p := 0), (p := ADR(h)), (v := [500005, 600006]), 2((v := [4(700007)])), 5((v := [${list(4, (i) => `${i * 100019}`)}]))];
        s : ARRAY[0..1, 0..1] OF TR := [${list(4, (r) => `(${r === 1 ? "p := ADR(h), " : r === 2 ? "p := 0, " : ""}v := [${list(4, (i) => `${(r * 4 + i) * 100019}`)}])`)}];`,
       `IF r[0].p <> 0 OR r[1].p^ <> 4 OR r[2].p^ <> 3 OR r[4].p^ <> 3 OR r[9].p^ <> 3 THEN bad := bad + 1; END_IF
        IF r[0].v[3] <> 400004 OR r[1].v[0] <> 100001 OR r[2].v[1] <> 600006 OR r[3].v[2] <> 700007 OR r[4].v[3] <> 700007 OR r[9].v[3] <> 300057 THEN bad := bad + 10; END_IF
        IF s[0, 0].p^ <> 3 OR s[0, 1].p^ <> 4 OR s[1, 0].p <> 0 OR s[1, 1].p^ <> 3 THEN bad := bad + 100; END_IF
        FOR i := 0 TO 15 DO IF s[i / 8, (i / 4) MOD 2].v[i MOD 4] <> i * 100019 THEN bad := bad + 1000; END_IF END_FOR`,
     )}`,
    1,
    false,
  ],
  [
    "in a function and a method each call anew, in a block, a global and an output",
    `VAR_GLOBAL CONSTANT GT : ARRAY[0..15] OF DINT := [${list(16, (i) => `${i * 100003}`)}]; END_VAR
     FUNCTION F : DINT VAR t : ARRAY[0..15] OF DINT := [${list(16, (i) => `${i * 100003}`)}]; END_VAR F := t[15] - GT[15]; t[15] := 0; END_FUNCTION
     FUNCTION O : BOOL VAR_OUTPUT o : ARRAY[0..15] OF DINT := [${list(16, (i) => `${i * 100003}`)}]; END_VAR END_FUNCTION
     FUNCTION_BLOCK B VAR PUBLIC t : ARRAY[0..15] OF DINT := [${list(16, (i) => `${i * 100003}`)}]; END_VAR
       METHOD PUBLIC M : DINT VAR u : ARRAY[0..15] OF DINT := [${list(16, (i) => `${i * 100003}`)}]; END_VAR M := u[7] - t[7]; u[7] := 1; END_METHOD
     END_FUNCTION_BLOCK
     ${main(
       "b : ARRAY[0..1] OF B; x : ARRAY[0..15] OF DINT; ok : BOOL;",
       `O(o => x);
        FOR i := 1 TO 3 DO IF F() <> 0 OR b[1].M() <> 0 THEN bad := bad + 1; END_IF END_FOR
        FOR i := 0 TO 15 DO IF b[0].t[i] <> i * 100003 OR b[1].t[i] <> GT[i] OR x[i] <> GT[i] THEN bad := bad + 10; END_IF END_FOR`,
     )}`,
    5,
  ],
  [
    "what is smaller as statements stays so: mostly defaults, few values, a UNION, a relative location",
    `TYPE U : UNION a : DINT; b : REAL; END_UNION END_TYPE
     TYPE V : STRUCT u : U; t : ARRAY[0..15] OF DINT := [${list(16, (i) => `${i * 100003}`)}]; END_STRUCT END_TYPE
     ${main(
       `a : ARRAY[1..1000] OF INT := [1, 2, 3]; s : ARRAY[0..9] OF STRING := ['one', 'two']; f : ARRAY[0..3] OF REAL := [1.5, 2.5]; v : V := (u := (a := 77));`,
       "IF a[3] <> 3 OR a[4] <> 0 OR s[1] <> 'two' OR s[2] <> '' OR f[1] <> 2.5 OR v.u.a <> 77 OR v.t[15] <> 1500045 THEN bad := 1; END_IF",
     )}`,
    0,
    false,
  ],
];

describe("initial values as constant data", () => {
  it.each(RUNS)("%s", (_, source, count, classes) => {
    for (const w of classes === false ? ["modbee" as const] : WRITERS)
      expect([w, ...runIn(w, source, ["bad"])]).toEqual([w, 0]);
    expect(constants(source)).toBe(count);
  });

  it("a constant set over an address follows the copy too; an unknown statement holds back all after it", () => {
    const s = splitConst(
      [
        "    x.P = &(IMG.G);",
        "    x.P = (int16_t*)(0LL);",
        "    x.N = (int16_t)(3LL);",
        "    call(x);",
        "    x.M = (int16_t)(4LL);",
      ],
      "x",
    );
    expect(s.known).toEqual(["    k.v.N = (int16_t)(3LL);"]);
    expect(s.rest).toHaveLength(4);
  });

  it("an expression that may overflow, or divide by 0, is left to the program", () => {
    const known = (v: string) => splitConst([`x[0] = ${v};`], "x").known.length;
    expect(known("(int32_t)((int32_t)(7LL) * (int32_t)(1000LL))")).toBe(1);
    expect(known("(int32_t)((int32_t)(70000LL) * (int32_t)(70000LL))")).toBe(0);
    expect(known("(double)((double)(1.0) / (double)(3.0))")).toBe(1);
    expect(known("(double)((double)(1.0) / (double)(0.0))")).toBe(0);
    expect(known("(int16_t)(IMG.K)")).toBe(0);
  });
});
