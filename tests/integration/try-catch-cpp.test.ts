// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
/**
 * __TRY, __CATCH, __FINALLY, __ENDTRY and __SYSTEM.ExceptionCode (CODESYS and TwinCAT help, "__TRY, __CATCH, __FINALLY,
 * __ENDTRY"): a fault ends the statements of __TRY, __CATCH gets its code, __FINALLY runs always but after a fault in
 * __CATCH, and the program goes on after __ENDTRY. In both outputs.
 */
import { describe, expect, it } from "vitest";
import { hasGpp } from "./test-helpers.js";
import { build, runIn } from "./two-writers.js";

const RUNS: [string, string, number][] = [
  [`a fault in a called function, RETURN through __FINALLY, CONTINUE and EXIT in __CATCH`, `FUNCTION Div : INT VAR_INPUT a, b : INT; END_VAR Div := a / b; END_FUNCTION
FUNCTION Safe : INT VAR_INPUT a, b : INT; END_VAR VAR exc : __SYSTEM.ExceptionCode; END_VAR
__TRY Safe := Div(a, b); RETURN; __CATCH(exc) Safe := -1; IF exc = __SYSTEM.ExceptionCode.RTSEXCPT_DIVIDEBYZERO THEN Safe := -2; END_IF __FINALLY Safe := Safe * 10; __ENDTRY
Safe := Safe + 1;
END_FUNCTION
PROGRAM Main VAR a : INT; exc : __SYSTEM.ExceptionCode; f : ARRAY[0..3] OF INT; i, n : INT; END_VAR
FOR i := 0 TO 9 DO __TRY f[i] := i; __CATCH(exc) IF i = 5 THEN CONTINUE; END_IF IF i = 7 THEN EXIT; END_IF n := n + 1; __ENDTRY; END_FOR
a := Safe(6, 3) * 100 + Safe(6, 0) + n * 10000 + i * 1000; 
END_PROGRAM`, 28981],
  [`a fault in __CATCH is the outer block's, its __FINALLY is not run; the codes`, `PROGRAM Main VAR a : INT; e1, e2 : __SYSTEM.ExceptionCode; f : ARRAY[0..3] OF INT; i : INT := 9; z : INT; p : POINTER TO INT; END_VAR
__TRY
  __TRY f[i] := 1; __CATCH(e1) a := a + 1; z := z / (z - z); a := 1000; __FINALLY a := a + 5000; __ENDTRY
  a := 2000;
__CATCH(e2) a := a + 10; __FINALLY a := a + 100; __ENDTRY
IF e1 = __SYSTEM.ExceptionCode.RTSEXCPT_ARRAYBOUNDS AND e2 = __SYSTEM.ExceptionCode.RTSEXCPT_DIVIDEBYZERO THEN a := a + 200; END_IF
__TRY z := p^; __CATCH(e1) IF e1 = 16#51 THEN a := a + 400; END_IF __ENDTRY
__TRY a := a + 0; __CATCH(e1) a := 0; __FINALLY a := a + 1000; __ENDTRY
END_PROGRAM`, 1711],
  [`EXIT and CONTINUE out of two blocks run both __FINALLY`, `PROGRAM Main VAR a, i, j : INT; e : __SYSTEM.ExceptionCode; END_VAR
FOR i := 1 TO 5 DO
  __TRY
    __TRY FOR j := 1 TO 5 DO IF j = 2 THEN EXIT; END_IF END_FOR IF i = 3 THEN EXIT; END_IF IF i = 2 THEN CONTINUE; END_IF a := a + 1; __CATCH a := 0; __FINALLY a := a + 10; __ENDTRY
    a := a + 2;
  __CATCH(e) a := 0; __FINALLY a := a + 100; __ENDTRY
  a := a + 1000;
END_FOR
a := a + i;
END_PROGRAM`, 1336],
  [`in a block and in a method, with their locals`, `FUNCTION_BLOCK FB1 VAR_INPUT d : INT; END_VAR VAR PUBLIC c : INT; END_VAR VAR e : __SYSTEM.ExceptionCode; END_VAR
METHOD PUBLIC M : INT VAR_INPUT k : INT; END_VAR VAR x : INT := 5; END_VAR __TRY x := 7; c := c + 1; M := k / d; __CATCH(THIS^.e) M := x; __ENDTRY END_METHOD
c := c + 10; __TRY c := c / d; RETURN; __CATCH(e) c := c + 100; __ENDTRY c := c + 1000;
END_FUNCTION_BLOCK
PROGRAM Main VAR a : INT; b : FB1; END_VAR b(d := 0); a := b.c + b.M(4) * 2000; END_PROGRAM`, 15110],
  [`the code in an element, a member and by a pointer`, `PROGRAM Main VAR a : INT; e : ARRAY[0..1] OF __SYSTEM.ExceptionCode; p : POINTER TO __SYSTEM.ExceptionCode; s : ST1; END_VAR p := ADR(e[1]); __TRY a := a / a; __CATCH(p^) a := 2; __ENDTRY __TRY a := a / (a - a); __CATCH(s.x) a := 2; __ENDTRY IF e[1] = s.x THEN a := 3; END_IF END_PROGRAM
TYPE ST1 : STRUCT x : __SYSTEM.ExceptionCode; END_STRUCT END_TYPE`, 3],
];
const REFUSED: [string, string, RegExp][] = [
  ["a variable of another type", "__TRY a := 1; __CATCH(a) a := 2; __ENDTRY", /__CATCH needs a variable of the type __SYSTEM\.ExceptionCode/],
  ["no __CATCH", "__TRY a := 1; __ENDTRY", /Expected `__CATCH`/],
  ["a constant written in it", "__TRY k := 1; __CATCH a := 2; __ENDTRY", /Cannot assign to CONSTANT variable 'K'/],
  ["an undeclared variable in __FINALLY", "__TRY a := 1; __CATCH a := 2; __FINALLY q := 1; __ENDTRY", /Undeclared variable 'Q'/],
];

describe.each(["modbee", "codegen"] as const)("__TRY in the output %s", (writer) => {
  it.skipIf(!hasGpp).each(RUNS)("%s", (_, src, a) => {
    expect(runIn(writer, src, ["a"])).toEqual([a]);
  });
  it.each(REFUSED)("refuses %s", (_, body, message) => {
    const r = build(`PROGRAM Main VAR a : INT; END_VAR VAR CONSTANT k : INT := 2; END_VAR ${body} END_PROGRAM`, writer);
    expect(r.errors.map((e) => e.message).join("\n")).toMatch(message);
  });
});

it("an own type named ExceptionCode beside __SYSTEM.ExceptionCode is refused", () => {
  const r = build("TYPE ExceptionCode : (a1, a2); END_TYPE PROGRAM Main VAR a : INT; e : __SYSTEM.ExceptionCode; END_VAR END_PROGRAM", "modbee");
  expect(r.errors.map((e) => e.message).join()).toMatch(/has the name of __SYSTEM\.ExceptionCode/);
});
