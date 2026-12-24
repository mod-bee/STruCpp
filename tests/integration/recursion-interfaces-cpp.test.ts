/**
 * Recursion through an interface or a reference. IEC 61131-3 6.6.1.1: "The recursive call of POUs and methods is
 * Implementer specific". CODESYS refuses a function that calls itself (C0224) and warns of a method that does (C0298).
 * A block that passes a call on to its part does not call itself: which blocks the part can be is worked out over the
 * whole program; a function that may be called again only that way is warned of, not refused.
 */
import { describe, expect, it } from "vitest";
import { WRITERS, build, errorsOf, runIn, warningsOf } from "./two-writers.js";

const C0298 =
  /^Calculation of stack usage incomplete because of recursive calls/;
const recursive = (source: string) =>
  build(source, "modbee").modbee!.recursion.bodies.sort();

/** A gantry, and a wrapper that adds to what its part gives: both have both interfaces. */
const KIN = `
INTERFACE I_Kin METHOD Id : DINT END_METHOD END_INTERFACE
INTERFACE I_Set METHOD Set : DINT VAR_INPUT v : DINT; END_VAR END_METHOD END_INTERFACE
FUNCTION_BLOCK Gantry IMPLEMENTS I_Kin, I_Set
VAR s : DINT; END_VAR
METHOD Id : DINT Id := 1; END_METHOD
METHOD Set : DINT VAR_INPUT v : DINT; END_VAR s := s + v; Set := s; END_METHOD
END_FUNCTION_BLOCK`;
const DIRECT = `${KIN}
FUNCTION_BLOCK Coupled IMPLEMENTS I_Kin, I_Set
VAR_INPUT part : I_Kin; END_VAR
METHOD Id : DINT Id := part.Id() + 10; END_METHOD
METHOD Set : DINT VAR_INPUT v : DINT; END_VAR VAR k : I_Set; END_VAR
IF __QUERYINTERFACE(part, k) THEN Set := k.Set(v := v) + 100; END_IF;
END_METHOD
END_FUNCTION_BLOCK`;
/** The same through a function that every wrapper and the program use. */
const THROUGH_F = `${KIN}
FUNCTION Apply : DINT VAR_INPUT kin : I_Kin; v : DINT; END_VAR VAR k : I_Set; END_VAR
IF __QUERYINTERFACE(kin, k) THEN Apply := k.Set(v := v); END_IF;
END_FUNCTION
FUNCTION_BLOCK Coupled IMPLEMENTS I_Kin, I_Set
VAR_INPUT part : I_Kin; END_VAR
METHOD Id : DINT Id := 11; END_METHOD
METHOD Set : DINT VAR_INPUT v : DINT; END_VAR Set := Apply(part, v) + 100; END_METHOD
END_FUNCTION_BLOCK`;

describe("recursion through an interface", () => {
  it.each(WRITERS)(
    "a block that passes a call to a part of another type does not call itself (%s)",
    (w) => {
      const src = `${DIRECT}
PROGRAM Main VAR g : Gantry; c : Coupled; top : I_Kin; s : I_Set; id, r : DINT; END_VAR
c.part := g; top := c; id := top.Id();
IF __QUERYINTERFACE(top, s) THEN r := s.Set(v := 7); END_IF;
END_PROGRAM`;
      expect(warningsOf(src, w).filter((x) => C0298.test(x))).toEqual([]);
      if (w === "modbee") expect(recursive(src)).toEqual([]);
      expect(runIn(w, src, ["id", "r"])).toEqual([11, 107]);
    },
    60000,
  );

  it.each(WRITERS)(
    "one whose part can be of its own type is warned of, and runs (%s)",
    (w) => {
      const src = `${DIRECT}
PROGRAM Main VAR g : Gantry; c, d : Coupled; id, r : DINT; END_VAR
c.part := g; d.part := c; id := d.Id(); r := d.Set(v := 7);
END_PROGRAM`;
      if (w === "modbee") {
        expect(warningsOf(src, w)).toEqual([
          expect.stringMatching(C0298),
          expect.stringMatching(C0298),
        ]);
        expect(recursive(src)).toEqual(["COUPLED__ID", "COUPLED__SET"]);
      }
      expect(runIn(w, src, ["id", "r"])).toEqual([21, 207]);
    },
    60000,
  );

  it.each(WRITERS)(
    "a function a block calls for its part is no error (%s)",
    (w) => {
      const src = `${THROUGH_F}
PROGRAM Main VAR g : Gantry; c, d : Coupled; r : DINT; END_VAR
c.part := g; d.part := c; r := Apply(d, 7);
END_PROGRAM`;
      expect(errorsOf(src, w)).toEqual([]);
      if (w === "modbee") {
        expect(warningsOf(src, w)).toEqual([
          expect.stringMatching(
            /\(a function may be called again through an interface or a reference: APPLY -> COUPLED\.SET -> APPLY\)$/i,
          ),
        ]);
        expect(recursive(src)).toEqual(["APPLY", "COUPLED__SET"]);
      }
      expect(runIn(w, src, ["r"])).toEqual([207]);
    },
    60000,
  );

  it("a function called with the part only is no recursion", () => {
    const src = `${THROUGH_F}
PROGRAM Main VAR g : Gantry; c : Coupled; r : DINT; END_VAR c.part := g; r := c.Set(v := 7); END_PROGRAM`;
    expect(warningsOf(src, "modbee")).toEqual([]);
    expect(recursive(src)).toEqual([]);
  });

  it("a function's {attribute 'estimated-stack-usage'} gives the room", () => {
    const src = `${THROUGH_F.replace("FUNCTION Apply", "{attribute 'estimated-stack-usage' := '400'}\nFUNCTION Apply")}
PROGRAM Main VAR g : Gantry; c, d : Coupled; r : DINT; END_VAR c.part := g; d.part := c; r := Apply(d, 7); END_PROGRAM`;
    expect(warningsOf(src, "modbee")).toEqual([]);
    expect(recursive(src)).toEqual(["APPLY", "COUPLED__SET"]);
    expect(runIn("modbee", src, ["r"])).toEqual([207]);
  }, 60000);

  // each way an instance can get to a variable: the recursion is found
  const NODE = `
INTERFACE I_N METHOD Sum : DINT END_METHOD END_INTERFACE
TYPE Link : STRUCT to_ : I_N; END_STRUCT END_TYPE
FUNCTION_BLOCK Leaf IMPLEMENTS I_N METHOD Sum : DINT Sum := 1; END_METHOD END_FUNCTION_BLOCK
FUNCTION Same : I_N VAR_INPUT x : I_N; END_VAR Same := x; END_FUNCTION
FUNCTION Give : BOOL VAR_INPUT x : I_N; END_VAR VAR_OUTPUT o : I_N; END_VAR VAR_IN_OUT io : ARRAY[0..1] OF I_N; END_VAR o := x; io[1] := x; END_FUNCTION
FUNCTION_BLOCK Node IMPLEMENTS I_N
VAR_INPUT n : I_N; l : Link; a : ARRAY[0..1] OF I_N; r : REFERENCE TO Node; p : POINTER TO Node; END_VAR
METHOD Sum : DINT Sum := 10; %CALL% END_METHOD
METHOD Take : DINT VAR_INPUT x : I_N; END_VAR n := x; END_METHOD
PROPERTY Next : I_N GET Next := n; END_GET SET n := Next; END_SET END_PROPERTY
END_FUNCTION_BLOCK
VAR_GLOBAL shared : Link; END_VAR
PROGRAM Main VAR i : I_N; two : ARRAY[0..1] OF I_N; leaf1 : Leaf; first, second : Node; b : BOOL; pi : POINTER TO I_N; res : DINT; END_VAR
%GIVE% res := first.Sum();
END_PROGRAM`;
  const ITF = "IF n <> 0 THEN Sum := Sum + n.Sum(); END_IF;";
  const WAYS: [string, string, string][] = [
    ["an input", ITF, "first(n := second);"],
    ["an input by position", ITF, "first(second);"],
    ["a member", ITF, "first.n := second;"],
    ["a variable between", ITF, "i := second; first.n := i;"],
    ["a function's result", ITF, "first.n := Same(second);"],
    [
      "a function's output",
      ITF,
      "b := Give(x := second, o => first.n, io := two);",
    ],
    [
      "a function's in-out",
      ITF,
      "b := Give(x := second, io := first.a); first.n := first.a[1];",
    ],
    ["a method's input", ITF, "first.Take(x := second);"],
    ["a property", ITF, "first.Next := second;"],
    [
      "a property read",
      "IF n <> 0 THEN Sum := Sum + THIS^.Next.Sum(); END_IF;",
      "first.n := second;",
    ],
    ["a global", ITF, "shared.to_ := second; first.n := shared.to_;"],
    ["?=", ITF, "i := second; first.n ?= i;"],
    ["SEL", ITF, "i := second; first.n := SEL(TRUE, first.n, i);"],
    [
      "a pointer to the variable",
      ITF,
      "pi := ADR(i); pi^ := second; first.n := i;",
    ],
    [
      "a structure",
      "IF l.to_ <> 0 THEN Sum := Sum + l.to_.Sum(); END_IF;",
      "first.l.to_ := second;",
    ],
    [
      "an array",
      "IF a[1] <> 0 THEN Sum := Sum + a[1].Sum(); END_IF;",
      "first.a[1] := second;",
    ],
    [
      "a reference",
      "IF __ISVALIDREF(r) THEN Sum := Sum + r.Sum(); END_IF;",
      "first.r REF= second;",
    ],
    [
      "a pointer",
      "IF p <> 0 THEN Sum := Sum + p^.Sum(); END_IF;",
      "first.p := ADR(second);",
    ],
  ];
  it.each(WAYS)(
    "finds a recursion that comes by %s",
    (way, call, give) => {
      const src = (g: string) =>
        NODE.replace("%CALL%", call).replace("%GIVE%", g);
      expect(errorsOf(src(give), "modbee")).toEqual([]);
      expect(recursive(src(give))).toEqual(["NODE__SUM"]);
      expect(runIn("modbee", src(give), ["res"])).toEqual([20]);
      // and none when nothing but a leaf gets there (a REFERENCE TO Node is called as a Node)
      if (way !== "a reference")
        expect(recursive(src("first.n := leaf1;"))).toEqual([]);
    },
    60000,
  );

  it("THIS given to another is an instance of the block, or of one that extends it", () => {
    const src = `INTERFACE I_N METHOD Sum : DINT END_METHOD END_INTERFACE
FUNCTION_BLOCK Asker VAR_INPUT of_ : I_N; END_VAR METHOD Ask : DINT Ask := of_.Sum(); END_METHOD END_FUNCTION_BLOCK
FUNCTION_BLOCK Base IMPLEMENTS I_N VAR q : Asker; END_VAR
METHOD Bind q.of_ := THIS^; END_METHOD
METHOD Sum : DINT Sum := 1; END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK Derived EXTENDS Base METHOD OVERRIDE Sum : DINT Sum := q.Ask(); END_METHOD END_FUNCTION_BLOCK
PROGRAM Main VAR d : Derived; END_VAR d.Bind(); END_PROGRAM`;
    expect(errorsOf(src, "modbee")).toEqual([]);
    expect(recursive(src)).toEqual(["ASKER__ASK", "DERIVED__SUM"]);
  });

  it("a function that surely calls itself is still an error", () => {
    const error = (s: string) => errorsOf(s, "modbee").join("\n");
    expect(
      error(`FUNCTION F : DINT VAR_INPUT n : DINT; END_VAR F := G(n); END_FUNCTION
FUNCTION G : DINT VAR_INPUT n : DINT; END_VAR IF n > 0 THEN G := F(n - 1); END_IF; END_FUNCTION
PROGRAM Main VAR x : DINT; END_VAR x := F(3); END_PROGRAM`),
    ).toMatch(/^Call Recursion: F -> G -> F /);
    // through the method of an instance, which calls another of its own
    expect(
      error(`FUNCTION_BLOCK B
METHOD M : DINT VAR_INPUT n : DINT; END_VAR M := THIS^.K(n); END_METHOD
METHOD K : DINT VAR_INPUT n : DINT; END_VAR IF n > 0 THEN K := F(n - 1); END_IF; END_METHOD
END_FUNCTION_BLOCK
FUNCTION F : DINT VAR_INPUT n : DINT; END_VAR VAR b : B; END_VAR F := b.M(n); END_FUNCTION
PROGRAM Main VAR x : DINT; END_VAR x := F(3); END_PROGRAM`),
    ).toMatch(/^Call Recursion: F -> B\.M -> B\.K -> F /);
  });

  it("an instance's method is its own type's, not that of a block that extends it", () => {
    const src = `FUNCTION_BLOCK Base METHOD M : DINT M := 1; END_METHOD END_FUNCTION_BLOCK
FUNCTION F : DINT VAR b : Base; END_VAR F := b.M(); END_FUNCTION
FUNCTION_BLOCK Derived EXTENDS Base METHOD OVERRIDE M : DINT M := F() + 1; END_METHOD END_FUNCTION_BLOCK
PROGRAM Main VAR d : Derived; r : DINT; END_VAR r := d.M(); END_PROGRAM`;
    for (const w of WRITERS) expect(runIn(w, src, ["r"])).toEqual([2]);
    expect(warningsOf(src, "modbee")).toEqual([]);
  }, 60000);
});
