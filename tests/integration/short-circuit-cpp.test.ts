/**
 * AND_THEN and OR_ELSE (CODESYS, extensions of IEC 61131-3): the right side is evaluated only when the left does not
 * decide. BOOL only; AND_THEN binds as AND, OR_ELSE as OR. AND and OR go on evaluating both sides.
 */
import { describe, expect, it } from "vitest";
import { compile } from "../../src/index.js";
import { hasGpp } from "./test-helpers.js";
import { errorsOf, runIn, WRITERS } from "./two-writers.js";

const COUNTER = `FUNCTION_BLOCK Counter
VAR_OUTPUT n : DINT; END_VAR
METHOD Hit : BOOL VAR_INPUT v : BOOL; END_VAR n := n + 1; Hit := v; END_METHOD
PROPERTY P : BOOL GET n := n + 100; P := TRUE; END_GET END_PROPERTY
END_FUNCTION_BLOCK
FUNCTION Out : BOOL VAR_INPUT v : BOOL; END_VAR VAR_IN_OUT c : DINT; END_VAR VAR_OUTPUT q : DINT; END_VAR c := c + 1; q := 7; Out := v; END_FUNCTION
`;
const main = (vars: string, body: string, before = "") =>
  `${before}PROGRAM Main\nVAR ${vars} END_VAR\n${body}\nEND_PROGRAM`;
const vars = (n: number, name = "r") =>
  Array.from({ length: n }, (_, i) => `${name}${i + 1}`);

describe.skipIf(!hasGpp).each(WRITERS)("AND_THEN and OR_ELSE (%s)", (w) => {
  it("give the results of AND and OR", () => {
    const names = vars(8);
    expect(
      runIn(
        w,
        main(
          `f : BOOL; t : BOOL := TRUE; ${names.join(", ")} : BOOL;`,
          `r1 := f AND_THEN f; r2 := f AND_THEN t; r3 := t AND_THEN f; r4 := t AND_THEN t;
r5 := f OR_ELSE f; r6 := f OR_ELSE t; r7 := t or_else f; r8 := t Or_Else t;`,
        ),
        names,
      ),
    ).toEqual([0, 0, 0, 1, 0, 1, 1, 1]);
  });

  it("evaluate the right side only when the left does not decide, AND and OR always", () => {
    expect(
      runIn(
        w,
        main(
          `f : BOOL; t : BOOL := TRUE; a, b, c, d, e, g : Counter; x : BOOL; ${vars(6).join(", ")} : DINT;`,
          `x := f AND_THEN a.Hit(v := TRUE); x := t AND_THEN b.Hit(v := TRUE);
x := t OR_ELSE c.Hit(v := TRUE); x := f OR_ELSE d.Hit(v := TRUE);
x := f AND e.Hit(v := TRUE); x := t OR g.Hit(v := TRUE);
r1 := a.n; r2 := b.n; r3 := c.n; r4 := d.n; r5 := e.n; r6 := g.n;`,
          COUNTER,
        ),
        vars(6),
      ),
    ).toEqual([0, 1, 0, 1, 1, 1]);
  });

  it("skip calls with outputs, VAR_IN_OUT and properties on the right side", () => {
    expect(
      runIn(
        w,
        main(
          `f : BOOL; t : BOOL := TRUE; c : Counter; x : BOOL; k, q, n : DINT; m : DINT; ${vars(3).join(", ")} : DINT;`,
          `x := f AND_THEN Out(v := t, c := k, q => q); x := t OR_ELSE (Out(v := t, c := k, q => q) AND c.P);
r1 := k; r2 := q; r3 := c.n;
IF t AND_THEN Out(v := t, c := k, q => q) AND_THEN c.P THEN m := 1; END_IF;
n := c.n;`,
          COUNTER,
        ),
        ["r1", "r2", "r3", "k", "q", "n", "m"],
      ),
    ).toEqual([0, 0, 0, 1, 7, 100, 1]);
  });

  it("guard a null pointer, an index and a division (CODESYS's use of them)", () => {
    expect(
      runIn(
        w,
        main(
          `p : POINTER TO INT; v : INT := 99; a : ARRAY[0..3] OF INT := [1, 2, 3, 4]; i : INT; z : INT; ${vars(4).join(", ")} : BOOL;`,
          `r1 := p <> 0 AND_THEN p^ = 99; p := ADR(v); r2 := p <> 0 AND_THEN p^ = 99;
i := 9; r3 := i > 3 OR_ELSE a[i] = 1; r4 := z = 0 OR_ELSE 10 / z > 1;
i := 0; WHILE i <= 3 AND_THEN a[i] < 3 DO i := i + 1; END_WHILE;`,
        ),
        [...vars(4), "i"],
      ),
    ).toEqual([0, 1, 1, 1, 2]);
  });

  it("take the bits of a BYTE or a WORD, also as what is written", () => {
    expect(
      runIn(
        w,
        `TYPE S : STRUCT w : WORD; b : ARRAY[0..1] OF BYTE; END_STRUCT END_TYPE
PROGRAM Main VAR x : BYTE := 16#05; s1 : S; p : POINTER TO WORD; a, b, c, d, e : INT; END_VAR
IF x.0 AND_THEN x.2 THEN a := 1; END_IF
IF x.1 OR_ELSE x.%X2 THEN b := 1; END_IF
s1.w.3 := x.0 AND_THEN NOT x.1; c := WORD_TO_INT(s1.w);
s1.b[1].7 := x.1 OR_ELSE x.0; d := BYTE_TO_INT(s1.b[1]);
IF p <> 0 AND_THEN p^.0 THEN e := 1; END_IF END_PROGRAM`,
        ["a", "b", "c", "d", "e"],
      ),
    ).toEqual([1, 1, 8, 128, 0]);
  });

  it("bind as AND and OR do, and chain from left to right", () => {
    expect(
      runIn(
        w,
        main(
          `f : BOOL; t : BOOL := TRUE; a, b : Counter; ${vars(6).join(", ")} : BOOL; na, nb : DINT;`,
          `r1 := t OR_ELSE f AND_THEN f; r2 := (t OR_ELSE f) AND_THEN f; r3 := t XOR t AND_THEN f; r4 := t OR t AND_THEN f;
r5 := NOT f AND_THEN NOT(f OR_ELSE f); r6 := f AND t OR_ELSE t AND 1 < 2;
r1 := r1 AND (f AND_THEN a.Hit(v := t) AND_THEN b.Hit(v := t) OR_ELSE t);
na := a.n; nb := b.n;`,
          COUNTER,
        ),
        [...vars(6), "na", "nb"],
      ),
    ).toEqual([1, 0, 1, 1, 1, 1, 0, 0]);
  });
});

describe("AND_THEN under a shared global's lock (codegen)", () => {
  it("goes before the lock whole when its right side does, else stays in it", () => {
    const r = compile(
      `${COUNTER}PROGRAM Main VAR c : Counter; f : BOOL; END_VAR VAR_EXTERNAL G : WORD; H : BOOL; END_VAR
G.3 := f AND_THEN c.Hit(v := H); G.4 := G.5 AND_THEN f; END_PROGRAM
CONFIGURATION C VAR_GLOBAL G : WORD; H : BOOL; END_VAR RESOURCE R ON PLC
TASK T(INTERVAL := T#10ms, PRIORITY := 1); PROGRAM P WITH T : Main; END_RESOURCE END_CONFIGURATION`,
      { codesys: true },
    );
    expect(r.errors).toEqual([]);
    expect(r.cppCode).toMatch(
      /auto (__gwv_\d+) = \(static_cast<bool>\(F\) && static_cast<bool>\(C\.HIT\(H->read\(\)\)\)\);\s*G->with_lock\(.*\1/,
    );
    expect(r.cppCode).toMatch(
      /G->with_lock\(.*\(\*__glk\).*&& static_cast<bool>\(F\)/,
    );
  });
});

describe("AND_THEN and OR_ELSE: what is refused", () => {
  it.each(WRITERS)("takes BOOL only (%s)", (w) => {
    expect(
      errorsOf(
        main("a, b : WORD; c : BOOL;", "a := a AND_THEN b; c := c OR_ELSE a;"),
        w,
      ),
    ).toEqual([
      "operator AND_THEN needs BOOL on both sides, not WORD: AND takes bit strings",
      "operator OR_ELSE needs BOOL on both sides, not WORD: OR takes bit strings",
    ]);
  });
  // CODESYS's BIT, packed into bytes, is no type here: the declaration says so, and only it
  it.each(WRITERS)("BIT is refused where it is declared (%s)", (w) => {
    const e = errorsOf(
      `TYPE S : STRUCT p : BIT; END_STRUCT END_TYPE
PROGRAM Main VAR s1 : S; t : BOOL; END_VAR t := s1.p AND_THEN t; END_PROGRAM`,
      w,
    );
    expect(new Set(e)).toEqual(
      new Set([
        "Undefined type 'BIT' in STRUCT 'S': CODESYS's BIT, one bit of a byte, is not supported; use BOOL, or the bits of a BYTE (b.0)",
      ]),
    );
  });

  it.each(WRITERS)("are keywords, as in CODESYS (%s)", (w) => {
    expect(
      errorsOf(main("AND_THEN : BOOL;", "AND_THEN := TRUE;"), w).length,
    ).toBeGreaterThan(0);
    // a longer name is a name
    expect(
      errorsOf(
        main("AND_THEN2, OR_ELSEX : BOOL;", "AND_THEN2 := OR_ELSEX;"),
        w,
      ),
    ).toEqual([]);
  });
});
