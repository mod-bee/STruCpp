/**
 * An array's element, and a structure's member, may be a pointer or a
 * reference (CODESYS): an address is assigned to it, and `^` reaches what it
 * points to.
 */

import { describe, it, expect } from "vitest";
import { compile } from "../../src/index.js";

const PROGRAM = `
TYPE S : STRUCT id : UDINT; next : POINTER TO S; END_STRUCT END_TYPE
TYPE PA : ARRAY[0..2] OF POINTER TO S; END_TYPE
TYPE T : STRUCT q : ARRAY[0..1] OF POINTER TO S; END_STRUCT END_TYPE
PROGRAM Main
VAR a : S; p : ARRAY[0..3] OF POINTER TO S; r : ARRAY[0..1] OF REF_TO INT; x : PA; t1 : T; n : UDINT; i : INT; END_VAR
p[1] := ADR(a); a.next := ADR(a); x[1] := p[1]; t1.q[0] := x[1]; r[0] := REF(i); n := p[1]^.next^.id;
END_PROGRAM
CONFIGURATION C RESOURCE R ON PLC TASK T0(INTERVAL := T#10ms, PRIORITY := 0); PROGRAM M WITH T0 : Main; END_RESOURCE END_CONFIGURATION
`;

describe("arrays and members of pointers", () => {
  it("take addresses and other pointers", () => {
    const r = compile(PROGRAM, { codesys: true });
    expect(r.errors.map((e) => e.message)).toEqual([]);
  });

  it("are pointers in the modbee writer's structures", () => {
    const r = compile(PROGRAM, { codesys: true, target: "modbee" });
    expect(r.errors.map((e) => e.message)).toEqual([]);
    const header = (r as unknown as { modbee: { header: string } }).modbee
      .header;
    expect(header).toContain("::S (*P[4]);");
    expect(header).toContain("int16_t (*R[2]);");
    expect(header).toContain("::S (*X[3]);");
    expect(header).toContain("::S (*Q[2]);");
  });

  it("a structure's own value is not an address", () => {
    const r = compile(PROGRAM.replace("p[1] := ADR(a);", "p[1]^ := ADR(a);"), {
      codesys: true,
      target: "modbee",
    });
    expect(r.errors.length).toBeGreaterThan(0);
  });
});
