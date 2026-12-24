/**
 * What cannot be stored is an error at its line, in both C++ outputs: a reference to a variable of another type (IEC
 * 61131-3 6.4.4.10.3), an array, structure or block where a single value is and the other way round, and an index that
 * is no integer (6.4.4.5.1). Before, they reached the C++ compiler.
 */
import { describe, expect, it } from "vitest";
import { build, runIn, WRITERS } from "../integration/two-writers.js";

const TYPES = `TYPE S : STRUCT x : INT; a : ARRAY[0..3] OF INT; END_STRUCT; S2 : STRUCT x : INT; a : ARRAY[0..3] OF INT; END_STRUCT; END_TYPE
TYPE T EXTENDS S : STRUCT z : INT; END_STRUCT; E : (Off, On); Low : INT(0..3); Other : INT; Arr : ARRAY[0..3] OF INT; END_TYPE
FUNCTION_BLOCK B VAR_INPUT i : INT; END_VAR END_FUNCTION_BLOCK
FUNCTION_BLOCK D EXTENDS B VAR j : INT; END_VAR END_FUNCTION_BLOCK
FUNCTION_BLOCK O VAR k : INT; END_VAR END_FUNCTION_BLOCK
FUNCTION F : INT VAR_INPUT q : INT; END_VAR F := q; END_FUNCTION
`;
const VARS = `VAR i, k : INT; di : DINT; u : UINT; w : WORD; bo : BOOL; r : REAL; st : STRING; st20 : STRING(20); t1 : TIME; e1 : E; low1 : Low; oth : Other;
a : ARRAY[0..3] OF INT; a2 : ARRAY[0..1, 0..1] OF INT; ad : ARRAY[0..3] OF DINT; a5 : ARRAY[1..4] OF INT; ar : Arr; s1 : S; s2 : S2; t : T; ss : ARRAY[0..1] OF S; b1 : B; d1 : D; o1 : O;
ri : REFERENCE TO INT; rs : REFERENCE TO S; rb : REFERENCE TO B; ra : REFERENCE TO Arr; rst : REFERENCE TO STRING; re : REFERENCE TO E;
pi : POINTER TO INT := ADR(k); ps : POINTER TO S := ADR(s1); pa : POINTER TO ARRAY[0..3] OF INT := ADR(a); END_VAR`;
const program = (line: string) => [
  { name: "types.st", text: TYPES },
  { name: "main.st", text: `PROGRAM Main\n${VARS}\n\n${line}\nEND_PROGRAM` },
];
const LINE = VARS.split("\n").length + 3;

const REFUSED: [string, string][] = [
  // a reference refers to a variable of its own type
  ...(
    [
      ["ri", "INT", "di", "DINT"],
      ["ri", "INT", "u", "UINT"],
      ["ri", "INT", "r", "REAL"],
      ["ri", "INT", "s1", "S"],
      ["ri", "INT", "a", "ARRAY[0..3] OF INT"],
      ["ri", "INT", "pi", "POINTER TO INT"],
      ["ri", "INT", "ps^", "S"],
      ["ri", "INT", "rs", "S"],
      ["rs", "S", "s2", "S2"],
      ["rs", "S", "ss", "ARRAY[0..1] OF S"],
      ["rb", "B", "o1", "O"],
      ["rb", "B", "i", "INT"],
      ["ra", "Arr", "a5", "ARRAY[1..4] OF INT"],
      ["ra", "Arr", "ad", "ARRAY[0..3] OF DINT"],
      ["rst", "STRING", "st20", "STRING(20)"],
    ] as const
  ).map(([r, to, v, of]): [string, string] => [
    `${r} REF= ${v};`,
    `A REFERENCE TO ${to === "Arr" ? "ARRAY[0..3] OF INT" : to} cannot refer to a variable of type ${of} (IEC 61131-3 6.4.4.10.3)`,
  ]),
  // an array, a structure and a block are no single value
  ["i := a;", "Cannot assign ARRAY[0..3] OF INT to INT"],
  ["i := ar;", "Cannot assign ARRAY[0..3] OF INT to INT"],
  ["i := a2;", "Cannot assign ARRAY[0..1, 0..1] OF INT to INT"],
  ["i := s1.a;", "Cannot assign ARRAY[0..3] OF INT to INT"],
  ["i := pa^;", "Cannot assign ARRAY[0..3] OF INT to INT"],
  ["pi^ := a;", "Cannot assign ARRAY[0..3] OF INT to INT"],
  ["pi^ := s1;", "Cannot assign S to INT"],
  ["s1.x := a;", "Cannot assign ARRAY[0..3] OF INT to INT"],
  ["st := a;", "Cannot assign ARRAY[0..3] OF INT to STRING"],
  ["ri := a;", "Cannot assign ARRAY[0..3] OF INT to INT"],
  ["a := i;", "Cannot assign INT to ARRAY[0..3] OF INT"],
  ["a := 5;", "Cannot assign INT to ARRAY[0..3] OF INT"],
  ["b1(i := a);", "Cannot assign ARRAY[0..3] OF INT to INT"],
  ["i := F(s1);", "Cannot assign S to INT"],
  ["i := WORD_TO_INT(a);", "Cannot assign ARRAY[0..3] OF INT to WORD"],
  [
    "FOR i := a TO 3 DO k := 1; END_FOR;",
    "Cannot assign ARRAY[0..3] OF INT to INT",
  ],
  // an index is an integer
  ...(
    [
      ["i := a[TRUE];", "BOOL"],
      ["i := a[1.5];", "REAL"],
      ["i := a[r];", "REAL"],
      ["i := a[i / 2.0];", "REAL"],
      ["i := a[i = 1];", "BOOL"],
      ["i := a[st];", "STRING"],
      ["i := a[t1];", "TIME"],
      ["i := a[s1];", "S"],
      ["i := a[a];", "ARRAY[0..3] OF INT"],
      ["i := a[pi];", "POINTER TO INT"],
      ["i := a2[1, bo];", "BOOL"],
      ["i := ss[1].a[r];", "REAL"],
      ["i := ss[r].x;", "REAL"],
      ["i := pa^[bo];", "BOOL"],
      ["i := ps^.a[r];", "REAL"],
      ["i := pi[bo];", "BOOL"],
      ["i := pi[1.5];", "REAL"],
      ["a[bo] := 1;", "BOOL"],
    ] as const
  ).map(([line, type]): [string, string] => [
    line,
    `An index is an integer, not ${type} (IEC 61131-3 6.4.4.5.1)`,
  ]),
];

describe.each(WRITERS)("what cannot be stored (%s)", (writer) => {
  it.each(REFUSED)("%s", (line, message) => {
    const errors = build(program(line), writer).errors;
    expect(errors.map((e) => [e.message, e.file, e.line])).toEqual([
      [message, "main.st", LINE],
    ]);
  });

  it("a reference's initial value is a variable of its type", () => {
    const text = (type: string) =>
      `PROGRAM Main\nVAR v : ${type};\nr : REFERENCE TO INT := v; END_VAR\nEND_PROGRAM`;
    expect(build(text("INT"), writer).errors).toEqual([]);
    expect(
      build(text("DINT"), writer).errors.map((e) => [e.message, e.line]),
    ).toEqual([
      [
        "A REFERENCE TO INT cannot refer to a variable of type DINT (IEC 61131-3 6.4.4.10.3)",
        3,
      ],
    ]);
  });

  it("the same type under another name, one derived from it, and every integer as an index", () => {
    const line = `ri REF= oth; ri := 1; ri REF= low1; ri := 2; ri REF= a[2]; ri := 3; ri REF= ps^.a[1]; ri := 5;
rs REF= t; rs.x := 6; rs REF= ss[1]; rs.x := 7; rb REF= d1; rb.i := 8; ra REF= a; ra[0] := 9; ra REF= ar; ra[3] := 10; rst REF= st;
u := 1; w := 2; di := 1; i := a[u] + a[w] + a[di] + a[oth] + a[low1] + a[BYTE#1] + a[REAL_TO_INT(2.0)] + pi[0] + a[SEL(bo, 1, 2)];`;
    expect(runIn(writer, program(line), ["oth", "low1"])).toEqual([1, 2]);
    // to p^ and to an enumerated variable, and an enumerated index: the modbee output only
    if (writer === "modbee")
      expect(
        runIn(
          writer,
          program(
            "ri REF= pi^; ri := 4; re REF= e1; re := On; i := a[e1]; ri REF= e1;",
          ),
          ["k", "e1"],
        ),
      ).toEqual([4, 1]);
  });
});
