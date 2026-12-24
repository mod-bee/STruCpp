/**
 * Functions, methods and properties that give a pointer, a reference or an interface (IEC 61131-3 6.4.4.10; CODESYS
 * "Data Type: POINTER TO"), in both C++ outputs.
 */
import { describe, expect, it } from "vitest";
import { WRITERS, build, runIn } from "./two-writers.js";

const SRC = `
TYPE S : STRUCT a : INT; END_STRUCT END_TYPE
TYPE Row : ARRAY[0..2] OF INT; END_TYPE
FUNCTION_BLOCK Part VAR_INPUT n : INT; END_VAR METHOD PUBLIC Twice : INT Twice := 2 * n; END_METHOD END_FUNCTION_BLOCK
FUNCTION F : POINTER TO S VAR_INPUT p : POINTER TO S; END_VAR F := p; END_FUNCTION
FUNCTION Fi : POINTER TO INT VAR_INPUT p : POINTER TO S; END_VAR Fi := ADR(p^.a); END_FUNCTION
FUNCTION Ft : POINTER TO STRING(10) VAR_INPUT p : POINTER TO STRING(10); END_VAR Ft := p; END_FUNCTION
FUNCTION Fa : POINTER TO Row VAR_INPUT p : POINTER TO Row; END_VAR Fa := p; END_FUNCTION
FUNCTION Fb : POINTER TO Part VAR_INPUT p : POINTER TO Part; END_VAR Fb := p; END_FUNCTION
FUNCTION Fr : REF_TO S VAR_INPUT p : REF_TO S; END_VAR Fr := p; END_FUNCTION
INTERFACE I_B METHOD M : POINTER TO S END_METHOD METHOD T : POINTER TO STRING(10) END_METHOD END_INTERFACE
FUNCTION_BLOCK B IMPLEMENTS I_B
VAR s : S := (a := 21); k : INT := 4; txt : STRING(10) := 'hello'; END_VAR
METHOD PUBLIC M : POINTER TO S M := ADR(s); END_METHOD
METHOD PUBLIC N : POINTER TO INT N := ADR(k); END_METHOD
METHOD PUBLIC T : POINTER TO STRING(10) T := ADR(txt); END_METHOD
PROPERTY PUBLIC P : POINTER TO S GET P := ADR(s); END_GET END_PROPERTY
PROPERTY PUBLIC Q : POINTER TO STRING(10) GET Q := ADR(txt); END_GET SET txt := Q^; END_SET END_PROPERTY
END_FUNCTION_BLOCK`;
const main = (body: string) => `${SRC}
PROGRAM Main VAR x, y, z : INT; b : B; i : I_B; s : S := (a := 5); r : Row := [1, 2, 3]; u : STRING(10) := 'four'; q : Part;
ps : POINTER TO S; pi : POINTER TO INT; pt : POINTER TO STRING(10); pr : POINTER TO Row; pq : POINTER TO Part; rs : REF_TO S; END_VAR
${body} END_PROGRAM`;

describe("a pointer as a result", () => {
  it.each([
    [
      "of a function, to a structure",
      "ps := F(ADR(s)); x := ps^.a; ps^.a := 6; y := s.a;",
      [5, 6],
    ],
    [
      "of a function, to an integer",
      "pi := Fi(ADR(s)); x := pi^; pi^ := 9; y := s.a;",
      [5, 9],
    ],
    [
      "of a function, to a text",
      "pt := Ft(ADR(u)); x := LEN(pt^); pt^ := 'sevenxx'; y := LEN(u);",
      [4, 7],
    ],
    [
      "of a function, to an array",
      "pr := Fa(ADR(r)); x := pr^[2]; pr^[2] := 8; y := r[2];",
      [3, 8],
    ],
    [
      "of a function, to a block",
      "q.n := 4; pq := Fb(ADR(q)); x := pq^.n; y := pq^.Twice();",
      [4, 8],
    ],
    ["of a function, REF_TO", "rs := Fr(REF(s)); x := rs^.a;", [5]],
    [
      "of a method",
      "ps := b.M(); pi := b.N(); pt := b.T(); x := ps^.a; y := pi^; z := LEN(pt^);",
      [21, 4, 5],
    ],
    [
      "of a method, through an interface",
      "i := b; ps := i.M(); pt := i.T(); x := ps^.a; y := LEN(pt^);",
      [21, 5],
    ],
    [
      "of a property",
      "ps := b.P; x := ps^.a; b.Q := ADR(u); pt := b.Q; y := LEN(pt^);",
      [21, 4],
    ],
  ] as [string, string, number[]][])(
    "%s",
    (_, body, want) => {
      for (const w of WRITERS)
        expect(
          runIn(w, main(body), ["x", "y", "z"].slice(0, want.length)),
        ).toEqual(want);
    },
    60000,
  );

  // modbee-plc puts a library's C++ in the place of a function it finds as `TYPE NAME(`
  it("is written as one word before the function's name", () => {
    const all = build(main(""), "modbee")
      .modbee!.units.map((u) => u.source)
      .join("\n");
    expect(all).toMatch(/^::S\* F\(plc::Ctx& ctx/m);
    expect(all).toMatch(/^int16_t\* B__N\(plc::Ctx& ctx/m);
    for (const f of [
      "F",
      "FI",
      "FT",
      "FA",
      "FB",
      "FR",
      "B__M",
      "B__N",
      "B__T",
      "B__P__GET",
      "B__Q__GET",
    ])
      expect(all).toMatch(
        new RegExp(`^[\\w:]+[&*]? ${f}\\(plc::Ctx& ctx.*\\) \\{$`, "m"),
      );
  });
});
