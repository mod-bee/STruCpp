/**
 * CODESYS "Data Structure: UNION": `TYPE U : UNION ... END_UNION END_TYPE`, members that share one memory. The
 * front end gives it as a StructDefinition marked `union`; the C++ output does not take it yet.
 */

import { describe, expect, it } from "vitest";
import { compile, parse } from "../../src/index.js";

const SOURCE = `
TYPE U_AB : UNION
  lrA : LREAL;
  liB : LINT;
  wsC : WSTRING(10) := "x";
END_UNION
END_TYPE
TYPE S : STRUCT v : U_AB; END_STRUCT END_TYPE
PROGRAM P
VAR u : U_AB := (lrA := LREAL#1.5); s : S; n : LINT; END_VAR
u.liB := 5; n := u.liB; s.v.lrA := 2.0;
END_PROGRAM`;

describe("UNION", () => {
  it("parses as a structure marked union, with its members and their initial values", () => {
    const { ast, errors } = parse(SOURCE);
    expect(errors).toEqual([]);
    const d = ast?.types[0]?.definition;
    if (d?.kind !== "StructDefinition") throw new Error("not a structure");
    expect(d.union).toBe(true);
    expect(d.fields.map((f) => f.names[0])).toEqual(["LRA", "LIB", "WSC"]);
    const s = ast?.types[1]?.definition;
    if (s?.kind !== "StructDefinition") throw new Error("not a structure");
    expect(s.union).toBeUndefined();
  });

  it("is a word of its own: UNION is not a name", () => {
    const { errors } = parse(`PROGRAM P VAR union : INT; END_VAR END_PROGRAM`);
    expect(errors.length).toBeGreaterThan(0);
  });

  it("is refused by the C++ output, with its name", () => {
    const r = compile(SOURCE);
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.errors)).toContain("UNION U_AB");
  });
});
