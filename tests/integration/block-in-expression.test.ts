/**
 * A function block instance called inside an expression (`IF ton1(IN := x).Q THEN`). IEC 61131-3 7.3.3.2.4: "Function
 * blocks shall be called by a statement consisting of the name of the function block instance followed by a
 * parenthesized list of parameters"; its outputs are read after it. The error says so, once, at the call.
 */
import { describe, expect, it } from "vitest";
import { WRITERS, build, runIn } from "./two-writers.js";

const main = (
  body: string,
) => `FUNCTION_BLOCK Wait VAR_INPUT IN : BOOL; PT : TIME; END_VAR VAR_OUTPUT Q : BOOL; END_VAR Q := IN; END_FUNCTION_BLOCK
TYPE Box : STRUCT t : Wait; END_STRUCT END_TYPE
FUNCTION_BLOCK Counter VAR_INPUT up : BOOL; END_VAR VAR_OUTPUT n : INT; full : BOOL; END_VAR IF up THEN n := n + 1; END_IF; END_FUNCTION_BLOCK
FUNCTION_BLOCK Quiet VAR_INPUT up : BOOL; END_VAR END_FUNCTION_BLOCK
FUNCTION Give : Box VAR_INPUT a : INT; END_VAR END_FUNCTION
PROGRAM Sub VAR_INPUT IN1 : INT; END_VAR END_PROGRAM
PROGRAM Main VAR ton1 : Wait; ts : ARRAY[0..1] OF Wait; b : Box; c : Counter; p : POINTER TO Wait; k : Quiet; x, y : BOOL; i : INT; END_VAR
${body}
END_PROGRAM`;

describe("a block called inside an expression", () => {
  it.each([
    [
      "IF ton1(IN := x).Q THEN y := TRUE; END_IF;",
      "'ton1' is an instance of function block 'Wait': call it as a statement, ton1(...); and read its output after it, ton1.Q",
    ],
    [
      "y := x AND ton1(IN := x, PT := T#1s).Q;",
      "'ton1' is an instance of function block 'Wait': call it as a statement, ton1(...); and read its output after it, ton1.Q",
    ],
    [
      "y := NOT (ton1(IN := x).Q);",
      "ton1(...); and read its output after it, ton1.Q",
    ],
    [
      "IF ton1(IN := x) THEN y := TRUE; END_IF;",
      "ton1(...); and read its output after it, ton1.Q",
    ],
    [
      "i := c(up := x);",
      "'c' is an instance of function block 'COUNTER': call it as a statement, c(...); and read its output after it, c.n",
    ],
    ["i := c().n + 1;", "c(...); and read its output after it, c.n"],
    [
      "y := ts[1](IN := x).Q;",
      "'ts[...]' is an instance of function block 'Wait': call it as a statement, ts[...](...); and read its output after it, ts[...].Q",
    ],
    [
      "y := ts[1](IN := x);",
      "ts[...](...); and read its output after it, ts[...].Q",
    ],
    ["y := b.t(IN := x).Q;", "'b.t' is an instance of function block 'Wait'"],
    ["y := p^(IN := x).Q;", "'p^' is an instance of function block 'Wait'"],
    [
      "c(up := ton1(IN := x).Q);",
      "ton1(...); and read its output after it, ton1.Q",
    ],
    [
      "y := k(up := x);",
      "'k' is an instance of function block 'QUIET': call it as a statement, k(...);",
    ],
    [
      "y := Counter(up := x).full;",
      "'Counter' is a function block, not an instance of one: declare an instance, call it as a statement and read its output after it",
    ],
    [
      "i := Sub(IN1 := 3);",
      "'Sub' is a program: call it as a statement, Sub(...);",
    ],
    [
      "i := Give(3).t;",
      "'Give(...).t': assign the result of the call to a variable first, and read '.t' of that",
    ],
  ])("%s", (body, message) => {
    for (const w of WRITERS) {
      const errors = build(main(body), w).errors;
      expect(errors.map((e) => e.message)).toEqual([
        expect.stringMatching(
          new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i"),
        ),
      ]);
      expect(errors[0]!.line).toBe(8);
    }
  });

  it("as a statement, with its output read after it, it runs", () => {
    for (const w of WRITERS)
      expect(
        runIn(
          w,
          main(
            "c(up := TRUE); ts[1](IN := x); b.t(IN := x); IF NOT ts[1].Q AND NOT b.t.Q THEN i := c.n; END_IF;",
          ),
          ["i"],
          3,
        ),
      ).toEqual([3]);
  }, 60000);
});
