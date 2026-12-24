/**
 * A method, property or body called through a REFERENCE TO a block is that of the instance it is bound to, a derived
 * block's own (CODESYS "Extending function blocks", "Data Type: REFERENCE TO"), in both C++ outputs.
 */
import { describe, expect, it } from "vitest";
import { WRITERS, errorsOf, runIn, warningsOf } from "./two-writers.js";

const SRC = `
FUNCTION_BLOCK Base VAR_INPUT x : INT := 1; END_VAR VAR_OUTPUT q : INT; END_VAR
METHOD M : INT VAR_INPUT k : INT; END_VAR M := x + k; END_METHOD
METHOD Twice : INT Twice := 2 * M(k := 0); END_METHOD
METHOD InOut VAR_IN_OUT v : INT; END_VAR v := 1; END_METHOD
METHOD Same : REFERENCE TO Base VAR_INPUT o : REFERENCE TO Base; END_VAR Same REF= o; END_METHOD
PROPERTY P : INT GET P := 5; END_GET SET x := P; END_SET END_PROPERTY
q := 100 + x;
END_FUNCTION_BLOCK
FUNCTION_BLOCK Derived EXTENDS Base
METHOD OVERRIDE M : INT VAR_INPUT k : INT; END_VAR M := 10 * x + k; END_METHOD
METHOD OVERRIDE InOut VAR_IN_OUT v : INT; END_VAR v := 2; END_METHOD
PROPERTY P : INT GET P := 6; END_GET SET x := 2 * P; END_SET END_PROPERTY
q := 200 + x;
END_FUNCTION_BLOCK
TYPE Holder : STRUCT r : REFERENCE TO Base; n : INT; END_STRUCT END_TYPE
TYPE Outer : STRUCT h : Holder; END_STRUCT END_TYPE
FUNCTION ByInput : INT VAR_INPUT r : REFERENCE TO Base; END_VAR ByInput := r.M(7); END_FUNCTION
FUNCTION ByInOut : INT VAR_IN_OUT b : Base; END_VAR VAR r : REFERENCE TO Base; END_VAR r REF= b; ByInOut := r.M(8); END_FUNCTION
FUNCTION_BLOCK User VAR_INPUT r : REFERENCE TO Base; END_VAR VAR_OUTPUT v : INT; END_VAR
METHOD G : INT VAR_INPUT rr : REFERENCE TO Base; END_VAR G := rr.M(100); END_METHOD
v := r.M(k := 20) + r.Twice();
END_FUNCTION_BLOCK
VAR_GLOBAL gr : REFERENCE TO Base; gd : Derived; gn : INT; END_VAR`;
const main = (body: string) => `${SRC}
PROGRAM Main VAR a, b, c : INT; d : Derived; o : Base; u : User; r, r2 : REFERENCE TO Base; h : Holder; w : Outer;
rh : REFERENCE TO Holder; rs : ARRAY[1..2] OF REFERENCE TO Base; END_VAR
${body} END_PROGRAM`;

describe("through a REFERENCE TO a base block, bound to a derived one", () => {
  it.each([
    ["a method", "r REF= d; a := r.M(3); r REF= o; b := r.M(3);", [13, 4]],
    ["a method as a statement", "r REF= d; r.InOut(a);", [2]],
    ["one the base calls itself", "r REF= d; a := r.Twice();", [20]],
    ["a property", "r REF= d; a := r.P; r.P := 4; b := d.x;", [6, 8]],
    ["the body", "r REF= d; r(x := 4); a := d.q; b := r.q;", [204, 204]],
    ["an input of a function", "a := ByInput(d); b := ByInput(o);", [17, 8]],
    ["bound to an in-out", "a := ByInOut(d); b := ByInOut(o);", [18, 9]],
    ["an input of a block", "u(r := d, v => a); b := u.G(d);", [50, 110]],
    [
      "a member of a structure",
      "h.r REF= d; a := h.r.M(1); h.r.P := 1; b := h.r.M(1); h.r(); c := h.r.q;",
      [11, 21, 202],
    ],
    [
      "a member reached through another reference",
      "h.r REF= d; rh REF= h; a := rh.r.M(1); w.h.r REF= rh.r; b := w.h.r.M(2); c := w.h.r.P;",
      [11, 12, 6],
    ],
    [
      "an element of an array",
      "rs[2] REF= d; a := rs[2].M(1); rs[2](x := 5); b := rs[2].q; rs[2].P := 3; c := d.x;",
      [11, 205, 6],
    ],
    ["a method's result", "a := o.Same(d).M(4);", [14]],
    [
      "a global reference",
      "gr REF= gd; a := gr.M(1); gr.InOut(gn); b := gn; gr.P := 4; gr(); c := gd.q;",
      [11, 2, 208],
    ],
    ["another reference", "r REF= d; r2 REF= r; a := r2.M(1);", [11]],
  ])("%s", (_, body, wanted) => {
    for (const w of WRITERS)
      expect(
        runIn(w, main(body), ["a", "b", "c"].slice(0, wanted.length)),
        w,
      ).toEqual(wanted);
  });

  it("a call by name stays that of the declared type", () => {
    for (const w of WRITERS)
      expect(
        runIn(w, main("a := o.M(1); b := d.M(1);"), ["a", "b"]),
        w,
      ).toEqual([2, 11]);
  });

  it("a block that does not extend it is no argument", () => {
    for (const w of WRITERS)
      expect(errorsOf(main("a := ByInput(u);"), w), w).toEqual([
        "Input 'R' is REFERENCE TO BASE: the call binds it, so pass a variable of type BASE",
      ]);
  });

  // the derived block given to an in-out of the base: its method may be the one that calls again
  it("a recursion through an in-out of the base is seen", () => {
    const src = `
FUNCTION_BLOCK Base VAR n : INT; END_VAR METHOD M : INT VAR_IN_OUT b : Base; END_VAR M := 1; END_METHOD END_FUNCTION_BLOCK
FUNCTION_BLOCK Derived EXTENDS Base
METHOD OVERRIDE M : INT VAR_IN_OUT b : Base; END_VAR n := n + 1; IF n < 4 THEN M := F(b) + 1; END_IF END_METHOD
END_FUNCTION_BLOCK
FUNCTION F : INT VAR_IN_OUT b : Base; END_VAR F := b.M(b); END_FUNCTION
PROGRAM Main VAR o : Base; d : Derived; a : INT; END_VAR a := F(o) + F(d); END_PROGRAM`;
    expect(warningsOf(src, "modbee").join("\n")).toMatch(
      /recursive calls, starting at 'DERIVED\.M'/i,
    );
    for (const w of WRITERS) expect(runIn(w, src, ["a"]), w).toEqual([4]);
    const other = src.replace("F(o) + F(d)", "F(o)");
    expect(warningsOf(other, "modbee").join("\n")).not.toMatch(/recursive/);
  });
});
