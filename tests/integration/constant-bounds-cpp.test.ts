/**
 * Array bounds as constant expressions (IEC 61131-3 6.4.4.5.1, 6.6.1.2.4): of global constants, with parentheses, a
 * sign, * / MOD, wherever an array is declared, also in an interface's method in a source file of its own.
 */
import { describe, expect, it } from "vitest";
import { hasGpp } from "./test-helpers.js";
import { errorsOf, runIn, WRITERS } from "./two-writers.js";

const N = "VAR_GLOBAL CONSTANT N : INT := 6; END_VAR\n";
const BOUND = "An array bound must be an integer constant";

describe.skipIf(!hasGpp).each(WRITERS)("array bounds (%s)", (w) => {
  it.each([
    ["0..(N - 1)", 0, 5],
    ["0..N - 1", 0, 5],
    ["-N..-(N - 4)", -6, -2],
    ["-(1)..+(N)", -1, 6],
    ["0..N * 2 - 1", 0, 11],
    ["1..(N + 1) * 2", 1, 14],
    ["0..N MOD 4", 0, 2],
    ["-N MOD 4..(N / 4)", -2, 1],
    ["0..((N - 1))", 0, 5],
  ])(
    "ARRAY[%s] is %d..%d as VAR, VAR_IN_OUT, in a structure and a type",
    (bound, lo, hi) => {
      const src = `${N}TYPE A : ARRAY[${bound}] OF INT; END_TYPE
TYPE S : STRUCT m : ARRAY[${bound}] OF INT; END_STRUCT; END_TYPE
FUNCTION F : DINT VAR_IN_OUT a : ARRAY[${bound}] OF INT; END_VAR F := LOWER_BOUND(a, 1) * 1000 + UPPER_BOUND(a, 1); a[${hi}] := 7; END_FUNCTION
PROGRAM Main VAR v : ARRAY[${bound}] OF INT; t : A; s : S; r1, r2, r3 : DINT; END_VAR
r1 := F(a := v); r2 := F(a := t); r3 := F(a := s.m); r1 := r1 + v[${hi}] - 7; END_PROGRAM`;
      const want = lo * 1000 + hi;
      expect(runIn(w, src, ["r1", "r2", "r3"])).toEqual([want, want, want]);
    },
  );

  it("takes a method's own constants, over its block's and the global ones", () => {
    const src = `${N}FUNCTION_BLOCK B VAR CONSTANT K, L : INT := 2; END_VAR
METHOD M : DINT VAR CONSTANT L : INT := 3; END_VAR VAR a : ARRAY[K..(L * N)] OF INT; END_VAR M := LOWER_BOUND(a, 1) * 1000 + UPPER_BOUND(a, 1); END_METHOD
METHOD O : DINT VAR a : ARRAY[K..L] OF INT; END_VAR O := UPPER_BOUND(a, 1); END_METHOD
END_FUNCTION_BLOCK
PROGRAM Main VAR b : B; r1, r2 : DINT; END_VAR r1 := b.M(); r2 := b.O(); END_PROGRAM`;
    expect(runIn(w, src, ["r1", "r2"])).toEqual([2018, 2]);
  });

  it.each([
    ["the interface alone", "N - 1", "5"],
    ["the block and the function", "5", "N - 1"],
    ["all of them", "(N - 1)", "N - 1"],
  ])(
    "takes the constant in the bound of %s, each in its own file",
    (_, i, other) => {
      const files = [
        {
          name: "main.st",
          text: "PROGRAM Main\nVAR m : ARRAY[0..5] OF S; b1 : B; r : INT; END_VAR\nF(k := b1, m := m); r := m[0].x + m[5].x;\nEND_PROGRAM",
        },
        {
          name: "b.st",
          text: `FUNCTION_BLOCK B IMPLEMENTS I\nMETHOD PUBLIC M\nVAR_IN_OUT a : ARRAY[0..${other}] OF S; END_VAR\na[0].x := 1; a[5].x := 2;\nEND_METHOD\nEND_FUNCTION_BLOCK`,
        },
        {
          name: "f.st",
          text: `FUNCTION F : INT\nVAR_INPUT k : I; END_VAR\nVAR_IN_OUT m : ARRAY[0..${other}] OF S; END_VAR\nk.M(a := m);\nEND_FUNCTION`,
        },
        {
          name: "i.st",
          text: `INTERFACE I\nMETHOD M\nVAR_IN_OUT a : ARRAY[0..${i}] OF S; END_VAR\nEND_METHOD\nEND_INTERFACE`,
        },
        {
          name: "s.st",
          text: `TYPE S : STRUCT x : INT; END_STRUCT; END_TYPE\n${N}`,
        },
      ];
      expect(runIn(w, files, ["r"])).toEqual([3]);
    },
  );
});

describe.each(WRITERS)("array bounds that are not constant (%s)", (w) => {
  it.each(["0..x", "0..(N - x)", "0..N / 0", "0..1.5"])("refuses %s", (b) => {
    for (const src of [
      `${N}PROGRAM Main VAR x : INT; a : ARRAY[${b}] OF INT; END_VAR END_PROGRAM`,
      `${N}TYPE A : ARRAY[${b}] OF INT; END_TYPE PROGRAM Main VAR x : INT; END_VAR END_PROGRAM`,
      `${N}PROGRAM Main VAR x : INT; a : POINTER TO ARRAY[${b}] OF INT; END_VAR END_PROGRAM`,
      `${N}TYPE A : POINTER TO ARRAY[${b}] OF INT; END_TYPE PROGRAM Main VAR x : INT; END_VAR END_PROGRAM`,
      `${N}TYPE A : POINTER TO ARRAY[0..1, ${b}] OF INT; END_TYPE PROGRAM Main VAR x : INT; END_VAR END_PROGRAM`,
      `${N}INTERFACE I METHOD M VAR_IN_OUT a : ARRAY[${b}] OF INT; END_VAR END_METHOD END_INTERFACE PROGRAM Main VAR x : INT; END_VAR END_PROGRAM`,
    ])
      expect(errorsOf(src, w), src).toContain(BOUND);
  });

  it("does not take a constant of the block above for an interface's", () => {
    expect(
      errorsOf(
        `FUNCTION_BLOCK B VAR CONSTANT K : INT := 3; END_VAR END_FUNCTION_BLOCK
INTERFACE I METHOD M VAR_IN_OUT a : ARRAY[0..K] OF INT; END_VAR END_METHOD END_INTERFACE
PROGRAM Main VAR x : INT; END_VAR END_PROGRAM`,
        w,
      ),
    ).toEqual([BOUND]);
  });
});
