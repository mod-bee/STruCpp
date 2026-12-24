// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * An argument of another family than its parameter: no conversion of IEC 61131-3 Figure 11 leads from one to the other
 * (6.6.1.6 rules 4, 5), and what is called has to be a function, a method or an instance of a block.
 */

import { describe, expect, it } from "vitest";
import { compile } from "../../src/index.js";

const BLOCK = `TYPE Name : STRING(20); Few : INT(0..10); END_TYPE
FUNCTION F : INT VAR_INPUT n : INT; END_VAR F := n; END_FUNCTION
FUNCTION_BLOCK C VAR_INPUT i : INT; t : TIME; s : Name; w : WSTRING; d : DATE; f : Few; c : CHAR; r : REAL; b : BOOL; END_VAR
  VAR_OUTPUT q : INT; o : Name; END_VAR
  METHOD M : INT VAR_INPUT s : STRING; n : INT; END_VAR VAR_OUTPUT q : INT; END_VAR M := n; END_METHOD
END_FUNCTION_BLOCK
`;
const errors = (body: string) =>
  compile(
    `${BLOCK}PROGRAM Main VAR a : INT; x : C; xs : ARRAY[0..1] OF C; str : STRING; n : REAL; END_VAR ${body} END_PROGRAM`,
    { codesys: true, incompleteCalls: true, target: "modbee" },
  ).errors.map((e) => e.message);

describe("arguments of another family", () => {
  it.each([
    ["x(i := str);", "Input 'I' of 'X' is INT and cannot take STRING"],
    ["x(i := 'abc');", "Input 'I' of 'X' is INT and cannot take STRING"],
    ["x(t := a);", "Input 'T' of 'X' is TIME and cannot take INT"],
    ["x(s := a);", "Input 'S' of 'X' is STRING and cannot take INT"],
    ["x(w := str);", "Input 'W' of 'X' is WSTRING and cannot take STRING"],
    ["x(d := T#1s);", "Input 'D' of 'X' is DATE and cannot take TIME"],
    ["x(f := str);", "Input 'F' of 'X' is FEW and cannot take STRING"],
    [
      "x(q => str);",
      "Output 'Q' of 'X' is INT and cannot be given to a variable of STRING",
    ],
    ["a := F(str);", "Input 'N' of 'F' is INT and cannot take STRING"],
    ["a := x.M(s := 3);", "Input 'S' of 'M' is STRING and cannot take INT"],
    [
      "a := xs[1].M('a', str);",
      "Input 'N' of 'M' is INT and cannot take STRING",
    ],
    [
      "x.M(s := str, q => str);",
      "Output 'Q' of 'M' is INT and cannot be given to a variable of STRING",
    ],
    [
      "a(1);",
      "'A' is INT, no instance of a function block: only a function, a method or a block instance can be called",
    ],
  ])("%s", (body, message) => expect(errors(body)).toEqual([message]));

  it("within a family, and literals without a type, as before", () => {
    expect(
      errors(
        `x(i := a, t := 0, s := 'abc', w := "abc", f := a, c := 'A', r := 3, b := 1, q => n, o => str);
         a := x.M(str, a, q => n) + F(3);`,
      ),
    ).toEqual([]);
  });
});
