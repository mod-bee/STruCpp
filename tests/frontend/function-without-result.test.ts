/**
 * IEC 61131-3 Table 20 3: a function without function result — `FUNCTION
 * myFun` with no type, its values given by VAR_OUTPUT, called as a statement
 * (`myFun(150, var)`). Its C++ is a void function; RETURN in it returns
 * nothing. Used as a value it is refused.
 */

import { describe, expect, it } from "vitest";

import { compile } from "../../src/index.js";

const MYFUN = `
FUNCTION myFun
  VAR_INPUT x : INT; END_VAR
  VAR_OUTPUT y : REAL; END_VAR
  IF x < 0 THEN RETURN; END_IF;
  y := INT_TO_REAL(x) / 2.0;
END_FUNCTION
`;

describe("a function without function result", () => {
  it("is parsed and called as a statement, formal and not", () => {
    const r = compile(`${MYFUN}
PROGRAM Main VAR v, w : REAL; END_VAR
  myFun(150, v);
  myFun(x := 4, y => w);
END_PROGRAM`);
    expect(r.errors.map((e) => e.message)).toEqual([]);
    expect(r.cppCode).toMatch(/void MYFUN\(/);
    expect(r.cppCode).not.toMatch(/MYFUN_result/);
    expect(r.cppCode).toMatch(/return;/);
  });

  it("has no value to use in an expression", () => {
    const r = compile(`${MYFUN}
PROGRAM Main VAR v : REAL; END_VAR
  v := myFun(x := 4);
END_PROGRAM`);
    expect(r.success).toBe(false);
  });
});
