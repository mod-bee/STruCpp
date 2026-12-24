/**
 * FB_Init (CODESYS "Method: FB_Init, FB_Reinit, FB_Exit") gives the same values in both C++ outputs: after the initial
 * values of the variables, before the declaration's own, the base's first (fb-init-exit-cpp.test.ts has the rules).
 */
import { describe, expect, it } from "vitest";
import { WRITERS, build, runIn, warningsOf } from "./two-writers.js";

const SRC = `
FUNCTION_BLOCK FB_Base
  VAR_INPUT x : INT := 3; END_VAR VAR_OUTPUT nInit : INT; END_VAR
  VAR n : INT := 7; bRetains : BOOL; bCopy : BOOL := TRUE; END_VAR
  METHOD FB_Init : BOOL VAR_INPUT bInitRetains : BOOL; bInCopyCode : BOOL; nStart : INT := 11; END_VAR
    n := n * 100 + nStart; x := 1; nInit := nInit + 1; bRetains := bInitRetains; bCopy := bInCopyCode;
  END_METHOD
  METHOD GetN : INT GetN := n; END_METHOD
  METHOD Flags : INT Flags := BOOL_TO_INT(bRetains) * 10 + BOOL_TO_INT(bCopy); END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK FB_Derived EXTENDS FB_Base
  VAR_OUTPUT m : INT := 2; END_VAR
  METHOD FB_Init : BOOL VAR_INPUT bInitRetains : BOOL; bInCopyCode : BOOL; nStart : INT; k : INT; END_VAR
    m := m * 10 + k + GetN();
  END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK FB_Plain EXTENDS FB_Base END_FUNCTION_BLOCK
FUNCTION_BLOCK FB_Owner
  VAR PUBLIC z : INT := 3; inner : FB_Derived(nStart := 2, k := 3) := (x := 8); arr : ARRAY[0..1] OF FB_Plain; END_VAR
END_FUNCTION_BLOCK
FUNCTION F_Local : INT VAR f : FB_Derived(nStart := 4, k := 9); END_VAR F_Local := f.m; END_FUNCTION
INTERFACE I_Value METHOD V : INT END_METHOD END_INTERFACE
FUNCTION_BLOCK Src IMPLEMENTS I_Value VAR_INPUT k : INT := 7; END_VAR METHOD V : INT V := k; END_METHOD END_FUNCTION_BLOCK
FUNCTION_BLOCK Src2 EXTENDS Src METHOD OVERRIDE V : INT V := 2 * k; END_METHOD END_FUNCTION_BLOCK
FUNCTION_BLOCK Use
  VAR i : I_Value; r : REFERENCE TO Src; p : POINTER TO Src; t : STRING(10); END_VAR
  METHOD FB_Init : BOOL
    VAR_INPUT bInitRetains : BOOL; bInCopyCode : BOOL; src1 : I_Value; rr : REFERENCE TO Src; pp : POINTER TO Src; tt : STRING(10) := 'abc'; END_VAR
    i := src1; r REF= rr; p := pp; t := tt;
  END_METHOD
  METHOD G : INT G := i.V() + 100 * r.V() + 1000 * p^.V() + LEN(t); END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK Own IMPLEMENTS I_Value
  VAR s : Src2; me : Use(src1 := THIS^, rr := s, pp := ADR(s), tt := 'four'); END_VAR
  METHOD V : INT V := 9; END_METHOD
  METHOD G : INT G := me.G(); END_METHOD
END_FUNCTION_BLOCK
VAR_GLOBAL g : FB_Base(nStart := 8); END_VAR`;

describe("FB_Init", () => {
  it.each([
    ["with an argument", "f1 : FB_Base(nStart := 5);", "f1.GetN()", 705],
    ["without one", "f1 : FB_Base;", "f1.GetN()", 711],
    ["once", "f1 : FB_Base;", "f1.nInit", 1],
    ["after the initial values", "f1 : FB_Base;", "f1.x", 1],
    ["before the declaration's", "f1 : FB_Base := (x := 9);", "f1.x", 9],
    ["bInitRetains and bInCopyCode", "f1 : FB_Base;", "f1.Flags()", 10],
    ["of the base", "f1 : FB_Derived(nStart := 1, k := 4);", "f1.GetN()", 701],
    ["of the block", "f1 : FB_Derived(nStart := 1, k := 4);", "f1.m", 725],
    ["with nothing given to either", "f1 : FB_Derived;", "f1.m", 720],
    ["inherited", "f1 : FB_Plain(nStart := 6);", "f1.GetN()", 706],
    ["of a block's part", "f1 : FB_Owner;", "f1.inner.m + f1.inner.x", 733],
    ["of an array's elements", "f1 : FB_Owner;", "f1.arr[1].GetN()", 711],
    ["of a function's variable", "", "F_Local()", 733],
    ["of a global", "", "g.GetN()", 708],
    [
      "given an interface, a reference, a pointer and a text",
      "s : Src2; f1 : Use(src1 := s, rr := s, pp := ADR(s));",
      "f1.G()",
      15417,
    ],
    ["given the block it is in", "f1 : Own;", "f1.G()", 15413],
  ])("%s", (_, vars, value, wanted) => {
    const src = `${SRC}\nPROGRAM Main VAR a : INT; ${vars} END_VAR a := ${value}; END_PROGRAM`;
    for (const w of WRITERS) expect(runIn(w, src, ["a"]), w).toEqual([wanted]);
  });
});

const EXIT = `
VAR_GLOBAL trace : LINT; copies : INT; inits : INT; g : FB_P(k := 8); END_VAR
FUNCTION_BLOCK FB_P
  VAR PUBLIC id : INT; END_VAR
  METHOD FB_Init : BOOL VAR_INPUT bInitRetains : BOOL; bInCopyCode : BOOL; k : INT := 7; END_VAR
    id := k; inits := inits + SEL(bInitRetains, 0, 10) + SEL(bInCopyCode, 0, 100) + 1;
  END_METHOD
  METHOD FB_Exit : BOOL VAR_INPUT bInCopyCode : BOOL; END_VAR
    trace := trace * 10 + id; IF bInCopyCode THEN copies := copies + 1; END_IF
    IF id = 6 THEN id := id / (id - 6); END_IF
  END_METHOD
  METHOD FB_Reinit : BOOL trace := trace * 10 + id; END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK FB_D EXTENDS FB_P
  VAR pt : FB_P(k := 3); END_VAR
  METHOD FB_Exit : BOOL VAR_INPUT bInCopyCode : BOOL; END_VAR trace := trace * 10 + id + 1; END_METHOD
  METHOD FB_Reinit : BOOL trace := trace * 10 + 9; END_METHOD
END_FUNCTION_BLOCK
TYPE S : STRUCT n : INT; q : FB_P; END_STRUCT END_TYPE
FUNCTION F : INT VAR one : FB_P(k := 4); two : FB_D(k := 1); END_VAR IF copies = 0 THEN RETURN; END_IF F := 1; END_FUNCTION
PROGRAM Main
  VAR a : FB_D(k := 1); arr : ARRAY[0..1] OF FB_P; s1 : S; p : POINTER TO FB_P; r : REFERENCE TO FB_P; t : LINT; c : INT; n : INT; END_VAR
  arr[0].id := 5; p := ADR(a); r REF= a; t := trace; n := inits;
END_PROGRAM`;
const DONE = "IMG.P.T = IMG.TRACE; IMG.P.C = IMG.COPIES; IMG.P.N = IMG.INITS;";

describe("FB_Exit and FB_Reinit", () => {
  const run = (then: string) =>
    runIn("modbee", EXIT, ["t", "c", "n"], 1, `${then} ${DONE}`);
  it("FB_Exit: the last instance first; the block's own, its base's, then its parts'", () => {
    expect(run("image_exit(ctx);")).toEqual([7752138, 0, 66]);
    expect(run("ctx.starting = 1; image_exit(ctx);")).toEqual([7752138, 6, 66]);
  });
  it("FB_Reinit: the first instance first, a block's parts before it, the most derived one alone", () => {
    expect(run("image_reinit(ctx);")).toEqual([839577, 0, 66]);
  });
  it("a fault in one: called again, the runtime goes on with the next", () => {
    expect(
      run(`IMG.P.ARR[1].ID = 6; catching = true; volatile int n = 0;
        do { n = n + 1; if (!setjmp(caught)) { image_exit(ctx); break; } } while (n < 20); IMG.COPIES = n;`),
    ).toEqual([7652138, 2, 66]);
  });
  it("FB_Init is told an online change from a start, and is not called where only the outputs are asked for", () => {
    expect(run("ctx.starting = 1; image_init(ctx);")[2]).toBe(606);
    expect(run("ctx.starting = 2; image_init(ctx);")[2]).toBe(0);
  });
  it.each(WRITERS)(
    "a function's own instances at the end of its call (%s)",
    (w) => {
      const src = `${EXIT.slice(0, EXIT.indexOf("PROGRAM Main"))}
PROGRAM Main VAR t : LINT; c : INT; END_VAR c := F(); t := trace; END_PROGRAM`;
      expect(runIn(w, src, ["t", "c"])).toEqual([2134, 0]);
    },
  );
  it("a program without either has no such function, and nothing is warned of", () => {
    const src = `FUNCTION_BLOCK B VAR n : INT; END_VAR END_FUNCTION_BLOCK PROGRAM Main VAR b1 : B; END_VAR END_PROGRAM`;
    const r = build(src, "modbee");
    expect(r.modbee!.link.filter((l) => /exit|reinit/.test(l))).toEqual([]);
    expect(warningsOf(EXIT, "modbee")).toEqual([]);
    const link = build(EXIT, "modbee").modbee!.link;
    const at = link.indexOf("image_init");
    expect(link.slice(at + 1, at + 3)).toEqual(["image_exit", "image_reinit"]);
  });
});
