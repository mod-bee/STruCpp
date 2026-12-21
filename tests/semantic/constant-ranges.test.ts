/**
 * A constant outside the range of the type it goes to is an error (IEC
 * 61131-3 6.6.1.6: "It is an error if the value of a subrange type falls
 * outside the specified range of values"; Table 71: "The result of a
 * numerical operation exceeds the range of values for its data type";
 * Table 10 notes c and d give the integer ranges).
 */
import { describe, it, expect } from "vitest";
import { compile } from "../../src/index.js";

const C =
  "CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 0); PROGRAM I WITH T : Main; END_RESOURCE END_CONFIGURATION";
const errorsOf = (vars: string, body = "", before = ""): string[] =>
  compile(
    `${before}\nPROGRAM Main VAR ${vars} END_VAR ${body} END_PROGRAM ${C}`,
  ).errors.map((e) => e.message);
const ANALOG = "TYPE ANALOG_DATA: INT(-4095 .. 4095):= 0; END_TYPE";

describe("constants outside their type's range", () => {
  it("takes every integer type's limits (Table 10 notes c, d)", () => {
    expect(
      errorsOf(
        "a : SINT := -128; b : SINT := 127; c : INT := -32768; d : INT := 32767; e : DINT := -2147483648; f : DINT := 2147483647; g : LINT := -9223372036854775808; h : LINT := 9223372036854775807; i : USINT := 255; j : UINT := 65535; k : UDINT := 4294967295; l : ULINT := 18446744073709551615; m : BYTE := 16#FF; n : WORD := 16#FFFF;",
      ),
    ).toEqual([]);
  });

  it("refuses an initial value or an assigned constant beyond them", () => {
    expect(errorsOf("a : SINT := 128;")).toEqual([
      "128 is outside the range of SINT (-128..127)",
    ]);
    expect(errorsOf("a : USINT := -1;")).toEqual([
      "-1 is outside the range of USINT (0..255)",
    ]);
    expect(errorsOf("a : INT := 40000;")).toEqual([
      "40000 is outside the range of INT (-32768..32767)",
    ]);
    expect(errorsOf("a : BYTE := 256;")).toEqual([
      "256 is outside the range of BYTE (0..255)",
    ]);
    expect(errorsOf("a : SINT;", "a := 128;")).toEqual([
      "128 is outside the range of SINT (-128..127)",
    ]);
  });

  it("works out constant expressions and CONSTANT variables", () => {
    expect(errorsOf("a : SINT;", "a := 100 + 28;")).toEqual([
      "128 is outside the range of SINT (-128..127)",
    ]);
    expect(
      errorsOf(
        "a : SINT;",
        "a := K;",
        "VAR_GLOBAL CONSTANT K : INT := 300; END_VAR",
      ),
    ).toEqual(["300 is outside the range of SINT (-128..127)"]);
    expect(
      errorsOf(
        "a : SINT;",
        "a := K;",
        "VAR_GLOBAL CONSTANT K : INT := 100; END_VAR",
      ),
    ).toEqual([]);
  });

  it("refuses a value outside a subrange (6.4.4.4)", () => {
    expect(errorsOf("a : ANALOG_DATA := 5000;", "", ANALOG)).toEqual([
      "5000 is outside the range of ANALOG_DATA (-4095..4095)",
    ]);
    expect(errorsOf("a : ANALOG_DATA;", "a := -4096;", ANALOG)).toEqual([
      "-4096 is outside the range of ANALOG_DATA (-4095..4095)",
    ]);
    expect(errorsOf("a : ANALOG_DATA;", "a := -4095;", ANALOG)).toEqual([]);
    expect(errorsOf("a : INT(0..10) := 11;")).toEqual([
      "11 is outside the range of INT(0..10)",
    ]);
    expect(errorsOf("a : INT(0..10);", "a := 11;")).toEqual([
      "11 is outside the range of INT(0..10)",
    ]);
  });

  it("checks each element of an array and each member of a structure initializer", () => {
    expect(errorsOf("a : ARRAY[1..2] OF SINT := [1, 200];")).toEqual([
      "200 is outside the range of SINT (-128..127)",
    ]);
    expect(
      errorsOf(
        "s : S := (x := 300);",
        "",
        "TYPE S : STRUCT x : SINT; END_STRUCT; END_TYPE",
      ),
    ).toEqual(["300 is outside the range of SINT (-128..127)"]);
    expect(
      errorsOf(
        "a : AD16 := [8(-4095), 8(4096)];",
        "",
        `${ANALOG} TYPE AD16 : ARRAY[1..16] OF ANALOG_DATA; END_TYPE`,
      ).length,
    ).toBeGreaterThan(0);
  });

  it("refuses a constant FOR final value outside the control variable's type (7.3.3.4.2)", () => {
    expect(
      errorsOf("s : SINT; c : INT;", "FOR s := 120 TO 200 DO c := c + 1; END_FOR;"),
    ).toEqual(["200 is outside the range of SINT (-128..127)"]);
    expect(
      errorsOf(
        "u : USINT; c : INT;",
        "FOR u := 3 TO LAST BY -1 DO c := c + 1; END_FOR;",
        "VAR_GLOBAL CONSTANT LAST : INT := -1; END_VAR",
      ),
    ).toEqual(["-1 is outside the range of USINT (0..255)"]);
    // the type's own ends, and a final value held in a variable, compile
    expect(
      errorsOf(
        "s : SINT; u : USINT; e : INT := 200; c : INT;",
        "FOR s := 120 TO 127 DO c := c + 1; END_FOR; FOR u := 250 TO 255 DO c := c + 1; END_FOR; FOR s := 0 TO e DO c := c + 1; END_FOR;",
      ),
    ).toEqual([]);
  });
});
