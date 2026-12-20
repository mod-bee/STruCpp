/**
 * A bare enumerated value in an initial value is read against the declared
 * type (IEC 61131-3 6.4.4.2.1 and 6.4.4.3.1, both examples): accepted there
 * although it is a value of two types, refused in a comparison.
 */
import { describe, expect, it } from "vitest";
import { compile } from "../../src/index.js";

// 6.4.4.2.1's example, with structure, array and instance initializers
const TYPES = `
TYPE
  Traffic_light:   (Red, Amber, Green);
  Painting_colors: (Red, Yellow, Green, Blue) := Blue;
  Lamp : STRUCT colour : Traffic_light := Red; END_STRUCT;
  Lamps : ARRAY [1..3] OF Traffic_light := [Red, Amber, Green];
END_TYPE
FUNCTION_BLOCK Signal
VAR_INPUT start : Traffic_light; END_VAR
END_FUNCTION_BLOCK
`;

// 6.4.4.3.1's example: the same values, as named values of INT
const NAMED = `
TYPE
  Traffic_light:   INT (Red:= 1, Amber := 2, Green:= 3):= Green;
  Painting_colors: INT (Red:= 1, Yellow:= 2, Green:= 3, Blue:= 4):= Blue;
END_TYPE
`;

function run(
  vars: string,
  body = "",
  types = TYPES,
): ReturnType<typeof compile> {
  return compile(
    `${types}
PROGRAM Main
VAR
${vars}
END_VAR
${body}
END_PROGRAM`,
  );
}

const messages = (r: ReturnType<typeof compile>): string =>
  r.errors.map((e) => e.message).join("\\n");

describe("enumerated values in initial values (6.4.4.2.1)", () => {
  it("accepts the standard's own declaration", () => {
    const r = run("My_Traffic_light : Traffic_light := Red;");
    expect(messages(r)).toBe("");
    expect(r.success).toBe(true);
  });

  it("reads each value against its own type", () => {
    const r = run(
      `a : Traffic_light := Green;
       b : Painting_colors := Red;
       d : ARRAY [0..2] OF Traffic_light := [Red, Green, Amber];
       e : Lamp := (colour := Green);
       f : Lamps;
       g : Signal := (start := Red);`,
    );
    expect(messages(r)).toBe("");
    expect(r.success).toBe(true);
  });

  it("still refuses an ambiguous value in a comparison (the standard's ERROR line)", () => {
    const r = run(
      "My_Traffic_light : Traffic_light := Red;",
      "IF My_Traffic_light = Red THEN My_Traffic_light := Amber; END_IF",
    );
    expect(r.success).toBe(false);
    expect(messages(r)).toMatch(/Ambiguous enum member 'Red'/i);
  });

  it("accepts the unique value in a comparison (the standard's OK line)", () => {
    const r = run(
      "My_Traffic_light : Traffic_light := Red;",
      "IF My_Traffic_light = Amber THEN My_Traffic_light := Traffic_light#Red; END_IF",
    );
    expect(messages(r)).toBe("");
  });

  it("refuses a value of another type, as an assignment of it would be", () => {
    const r = run("x : Traffic_light := Blue;");
    expect(r.success).toBe(false);
    expect(messages(r)).toMatch(/PAINTING_COLORS/);
    const q = run(
      "x : ARRAY [0..1] OF Traffic_light := [Red, Painting_colors#Yellow];",
    );
    expect(q.success).toBe(false);
  });

  it("does the same for named values (6.4.4.3.1)", () => {
    const ok = run(
      "My_Traffic_light : Traffic_light := Red;",
      "My_Traffic_light := 27; My_Traffic_light := Amber + 1; My_Traffic_light := Traffic_light#Red + 1;\nIF My_Traffic_light = Amber THEN My_Traffic_light := 123; END_IF",
      NAMED,
    );
    expect(messages(ok)).toBe("");
    const bad = run(
      "My_Traffic_light : Traffic_light;",
      "IF My_Traffic_light = Red THEN My_Traffic_light := 1; END_IF",
      NAMED,
    );
    expect(bad.success).toBe(false);
    expect(messages(bad)).toMatch(/Ambiguous enum member 'Red'/i);
  });

  it("leaves a variable of the same name to name the variable", () => {
    const r = run("Red : INT := 1; n : INT := Red;");
    expect(messages(r)).toBe("");
  });
});
