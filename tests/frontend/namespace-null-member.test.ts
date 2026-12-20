/**
 * Two things CODESYS's JSON Utilities library needs: an enumeration member named NULL (JSON.JSONType.NULL), and an
 * inline array of a structure declared in the same NAMESPACE (`ARRAY[..] OF S` inside NAMESPACE N is an array of N.S).
 */

import { describe, expect, it } from "vitest";
import { analyze, parse } from "../../src/index.js";

describe("an enumeration member named NULL", () => {
  it("parses as a member and is used qualified; NULL alone is still the literal", () => {
    const source = `
TYPE T : (KEY, NULL, NONE := 8); END_TYPE
PROGRAM P
VAR t : T := T.NULL; b : BOOL; p : POINTER TO INT; END_VAR
b := t = T.NULL;
p := NULL;
END_PROGRAM`;
    const { ast, errors } = parse(source);
    expect(errors).toEqual([]);
    const d = ast?.types[0]?.definition;
    if (d?.kind !== "EnumDefinition") throw new Error("not an enumeration");
    expect(d.members.map((m) => m.name)).toEqual(["KEY", "NULL", "NONE"]);
    expect(analyze(source).errors).toEqual([]);
  });
});

describe("an inline array inside a NAMESPACE", () => {
  it("is an array of the namespace's own structure", () => {
    const source = `
NAMESPACE N
TYPE S : STRUCT a : INT; END_STRUCT END_TYPE
FUNCTION_BLOCK FB
VAR data : ARRAY[0..3] OF S; one : S; END_VAR
data[1] := one;
one := data[2];
data[0].a := 5;
END_FUNCTION_BLOCK
END_NAMESPACE
PROGRAM P
VAR f : N.FB; END_VAR
f();
END_PROGRAM`;
    expect(analyze(source).errors).toEqual([]);
  });
});
