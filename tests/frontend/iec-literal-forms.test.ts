/**
 * IEC 61131-3 literal and initializer forms, checked through the compiler:
 *
 * - Annex A: every digit sequence is an Unsigned_Int, Digit ( '_' ? Digit )*,
 *   in a real (Table 5: 3.14159_26) and in a date and time (Table 9:
 *   DT#1984-06-25-15:36:55.360_227_400); a trailing or doubled underscore is
 *   no Unsigned_Int.
 * - Power_Expr : Unary_Expr ( '**' Unary_Expr )*, applied left to right.
 * - 6.4.2: a directly derived type has the generic type of its base, a
 *   subrange type ANY_INT.
 * - 6.4.4.2: the prefix of E#v is a data type, whatever variable shares its
 *   name, under USING too.
 * - 6.4.4.5.2 and 6.5.1.3: the elements an array initializer leaves out, and
 *   those of an empty repetition, take the element type's initial value; a
 *   variable's structure initializer keeps the other values its derived type
 *   declares.
 */
import { describe, expect, it } from "vitest";
import { compile } from "../../src/index.js";
import { parse } from "../../src/frontend/parser.js";
import { buildAST } from "../../src/frontend/ast-builder.js";
import { uppercaseSource } from "../../src/frontend/lexer.js";
import { applyTypeDefaults } from "../../src/frontend/type-defaults.js";
import type {
  ArrayLiteralExpression,
  BinaryExpression,
  LiteralExpression,
  StructInitializerExpression,
} from "../../src/frontend/ast.js";

const errorsOf = (source: string): string[] =>
  compile(source, { programName: "Main" }).errors.map((e) => e.message);

const ast = (source: string) => {
  const { cst, errors } = parse(uppercaseSource(source));
  expect(errors.map((e) => e.message)).toEqual([]);
  return buildAST(cst!);
};

describe("IEC 61131-3 literal forms", () => {
  it("reads underscores in every part of a real", () => {
    const unit = ast(`
      PROGRAM Main
        VAR a : LREAL := 3.14159_26; b : LREAL := 1_000.5; c : LREAL := 1.5E1_0; END_VAR
      END_PROGRAM
    `);
    const values = unit.programs[0]!.varBlocks[0]!.declarations.map(
      (d) => (d.initialValue as LiteralExpression).value,
    );
    expect(values).toEqual([3.1415926, 1000.5, 1.5e10]);
  });

  it("reads underscores in the fraction of a date and time and of a time of day", () => {
    expect(
      errorsOf(`
      PROGRAM Main
        VAR d : DT := DT#1984-06-25-15:36:55.360_227_400; l : LDT := LDATE_AND_TIME#1984-06-25-15:36:55.360_227_400;
            t : TOD := TOD#15:36:55.36_0; END_VAR
      END_PROGRAM
    `),
    ).toEqual([]);
  });

  it("refuses a trailing or doubled underscore", () => {
    expect(
      errorsOf(`PROGRAM Main VAR a : DINT; END_VAR a := 12_; END_PROGRAM`)
        .length,
    ).toBeGreaterThan(0);
    expect(
      errorsOf(`PROGRAM Main VAR a : DINT; END_VAR a := 1__2; END_PROGRAM`)
        .length,
    ).toBeGreaterThan(0);
    expect(
      errorsOf(
        `PROGRAM Main VAR a : DWORD; END_VAR a := 16#FF__FF; END_PROGRAM`,
      ).length,
    ).toBeGreaterThan(0);
  });

  it("applies ** left to right", () => {
    const unit = ast(
      `PROGRAM Main VAR r : LREAL; END_VAR r := 2.0 ** 3.0 ** 2.0; END_PROGRAM`,
    );
    const stmt = unit.programs[0]!.body[0] as unknown as {
      value: BinaryExpression;
    };
    expect(stmt.value.operator).toBe("**");
    expect(stmt.value.left.kind).toBe("BinaryExpression");
    expect(stmt.value.right.kind).toBe("LiteralExpression");
  });
});

describe("IEC 61131-3 6.4.2: derived types in generic functions", () => {
  it("takes a directly derived and a subrange type where their base's generic type is wanted", () => {
    expect(
      errorsOf(`
      TYPE MYINT : INT; END_TYPE
      TYPE MY2 : MYINT; END_TYPE
      TYPE MYR : REAL; END_TYPE
      TYPE STR10 : STRING(10); END_TYPE
      TYPE AD : INT(-10..10); END_TYPE
      PROGRAM Main
        VAR a : MYINT; b : MY2; r : MYR; s : STR10; d : AD; x : INT; z : REAL; t : STRING; END_VAR
        x := ABS(a); x := MAX(a, b, d); z := SQRT(r); x := LEN(s); t := CONCAT(s, s); x := LIMIT(d, a, b);
      END_PROGRAM
    `),
    ).toEqual([]);
  });

  it("still refuses a derived type outside its base's generic type", () => {
    const errors = errorsOf(`
      TYPE MYR : REAL; END_TYPE
      PROGRAM Main VAR r : MYR; x : INT; END_VAR x := TO_INT(SHL(r, 1)); END_PROGRAM
    `);
    expect(errors.some((e) => e.includes("SHL"))).toBe(true);
  });
});

describe("IEC 61131-3 6.4.4.2: the prefix of a typed enumerated value", () => {
  it("is the type under USING, though a variable shares its name", () => {
    expect(
      errorsOf(`
      NAMESPACE Lib TYPE E : (A, B, C); END_TYPE END_NAMESPACE
      PROGRAM Main USING Lib; VAR e : E; END_VAR e := E#C; END_PROGRAM
    `),
    ).toEqual([]);
  });
});

describe("IEC 61131-3 6.4.4.5.2 and 6.5.1.3: values an initializer leaves out", () => {
  it("fills an array's other elements and empty repetitions from the element type's default", () => {
    const unit = ast(`
      TYPE AD : INT(-10..10) := 5; END_TYPE
      PROGRAM Main VAR a : ARRAY[0..4] OF AD := [1, 2(), 9]; END_VAR END_PROGRAM
    `);
    applyTypeDefaults(unit);
    const init = unit.programs[0]!.varBlocks[0]!.declarations[0]!
      .initialValue as ArrayLiteralExpression;
    expect(init.elements.map((e) => (e as LiteralExpression).rawValue)).toEqual(
      ["1", "5", "5", "9", "5"],
    );
  });

  it("keeps a derived structure type's values under a variable's own initializer", () => {
    const unit = ast(`
      TYPE P : STRUCT x : INT := 7; y : INT; END_STRUCT END_TYPE
      TYPE P2 : P := (y := 4); END_TYPE
      PROGRAM Main VAR q : P2 := (x := 1); END_VAR END_PROGRAM
    `);
    applyTypeDefaults(unit);
    const init = unit.programs[0]!.varBlocks[0]!.declarations[0]!
      .initialValue as StructInitializerExpression;
    expect(init.elements.map((e) => e.name.toUpperCase())).toEqual(["X", "Y"]);
  });

  it("gives a derived structure type its base type's own default for the members it leaves out (6.4.4.9.2)", () => {
    const unit = ast(`
      TYPE S : STRUCT a : INT; b : INT := 7; END_STRUCT := (a := 1); END_TYPE
      TYPE T : S := (b := 9); END_TYPE
      TYPE U : T; END_TYPE
      PROGRAM Main VAR t1 : T; u1 : U; END_VAR END_PROGRAM
    `);
    applyTypeDefaults(unit);
    const [t1, u1] = unit.programs[0]!.varBlocks[0]!.declarations.map(
      (d) => d.initialValue as StructInitializerExpression,
    );
    const values = (e: StructInitializerExpression) =>
      e.elements.map((x) => [x.name.toUpperCase(), (x.value as LiteralExpression).rawValue]);
    expect(values(t1!)).toEqual([["B", "9"], ["A", "1"]]);
    expect(values(u1!)).toEqual([["B", "9"], ["A", "1"]]);
  });
});
