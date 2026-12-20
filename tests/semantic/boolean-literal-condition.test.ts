/**
 * Boolean data may be written as the integer literal 0 or 1 (IEC 61131-3
 * 6.3.2), so a condition of 1 or 0 is a Boolean one: Table 73's unconditional
 * jump "1---->>LABELA" is IF (1) THEN in its textual form. Any other integer
 * is still refused.
 */

import { describe, expect, it } from "vitest";
import { analyze } from "../../src/index.js";

const errors = (body: string): string[] =>
  analyze(`PROGRAM P VAR a : INT; END_VAR ${body} END_PROGRAM`).errors.map(
    (e) => e.message,
  );

describe("0 and 1 as Boolean conditions", () => {
  it("takes 1 and 0, in parentheses too, in IF, WHILE and REPEAT", () => {
    expect(
      errors(
        "IF 1 THEN a := 1; END_IF; IF (0) THEN a := 2; END_IF; WHILE ((0)) DO a := 3; END_WHILE; REPEAT a := 4; UNTIL 1 END_REPEAT;",
      ),
    ).toEqual([]);
  });

  it("refuses any other integer literal, and a typed one", () => {
    expect(errors("IF 2 THEN a := 1; END_IF;")).toEqual([
      "Condition must be a boolean or bit type, got INT",
    ]);
    expect(errors("IF INT#1 THEN a := 1; END_IF;")).toEqual([
      "Condition must be a boolean or bit type, got INT",
    ]);
  });
});
