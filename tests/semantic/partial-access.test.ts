// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Autonomy / OpenPLC Project
/**
 * Partial access: one part of a bit-field variable (IEC 61131-3 6.6.1.3,
 * Table 17; CODESYS "Partial variable access" and "Bit access in variables").
 *
 * `X`/`B`/`W`/`D`/`L` is the width and the index counts from the least
 * significant end, so `Do.%B3` is a DWORD's most significant byte. `%X` is
 * optional, so `Wo.3` and `Wo.%X3` are one access.
 *
 * A part may be as wide as the variable (CODESYS: `%B0` of a BYTE, `%L0` of an
 * LWORD), never wider. A bit numbered by a literal or a constant is CODESYS's
 * bit access, which it documents for the integer types too; a sized part of an
 * integer is accepted and warns — see BIT_ACCESSIBLE_TYPES. A single bit has
 * no address: it cannot be passed to a VAR_IN_OUT, ADR or REF.
 */

import { describe, expect, it } from "vitest";

import { compile } from "../../src/index.js";

const VARS = "bo : BOOL; b8 : BYTE; wo : WORD; dwo : DWORD; lo : LWORD;";

const build = (body: string, vars = VARS) =>
  compile(`PROGRAM main VAR ${vars} END_VAR ${body} END_PROGRAM`, {
    programName: "main",
  });

const errorText = (body: string, vars = VARS) =>
  build(body, vars)
    .errors.map((e) => e.message)
    .join("\n");

/** The first assignment the program body emits. */
const emitted = (body: string, vars = VARS): string => {
  const result = build(body, vars);
  const runBody = (result.cppCode ?? "").split("::run()")[1] ?? "";
  return (
    runBody
      .split("\n")
      .map((line) => line.trim())
      .find((line) => /=/.test(line)) ?? ""
  );
};

describe("the parts each type has", () => {
  it.each([
    ["1a", "bo := b8.%X7;"],
    ["1b", "bo := wo.%X15;"],
    ["1c", "bo := dwo.%X31;"],
    ["1d", "bo := lo.%X63;"],
    ["2a", "b8 := wo.%B1;"],
    ["2b", "b8 := dwo.%B3;"],
    ["2c", "b8 := lo.%B7;"],
    ["3a", "wo := dwo.%W1;"],
    ["3b", "wo := lo.%W3;"],
    ["4", "dwo := lo.%D1;"],
  ])("accepts feature %s: %s", (_feature, body) => {
    expect(build(body).errors).toEqual([]);
  });

  // A part as wide as the variable is the variable (CODESYS).
  it.each([
    ["wo.%W0", "wo := wo.%W0;"],
    ["b8.%B0", "b8 := b8.%B0;"],
    ["dwo.%D0", "dwo := dwo.%D0;"],
    ["lo.%L0", "lo := lo.%L0;"],
  ])("accepts %s, a part as wide as the variable", (_label, body) => {
    expect(build(body).errors).toEqual([]);
  });

  // A part wider than the variable does not exist, and a BOOL has no parts.
  it.each([
    ["a WORD has no dword", "dwo := wo.%D0;", "Dword access is not valid"],
    ["a BYTE has no word", "wo := b8.%W0;", "Word access is not valid"],
    ["a DWORD has no lword", "lo := dwo.%L0;", "Lword access is not valid"],
    [
      "an LWORD has one lword",
      "lo := lo.%L1;",
      "Lword index 1 is out of range",
    ],
    [
      "a BOOL has no bit",
      "bo := bo.%X0;",
      "Bit access is not valid on type BOOL",
    ],
  ])("refuses %s", (_label, body, expected) => {
    expect(errorText(body)).toContain(expected);
  });

  it.each([
    ["b8.%X8", "bo := b8.%X8;", "Bit index 8 is out of range"],
    ["wo.%X16", "bo := wo.%X16;", "Bit index 16 is out of range"],
    ["wo.%B2", "b8 := wo.%B2;", "Byte index 2 is out of range"],
    ["lo.%W4", "wo := lo.%W4;", "Word index 4 is out of range"],
    ["lo.%D2", "dwo := lo.%D2;", "Dword index 2 is out of range"],
  ])("refuses %s as out of range", (_label, body, expected) => {
    expect(errorText(body)).toContain(expected);
  });

  it.each([
    ["a bit", "bo := r.%X0;", "Bit access is not valid on type REAL"],
    ["a byte", "b8 := r.%B0;", "Byte access is not valid on type REAL"],
    ["a bare bit", "bo := r.3;", "Bit access is not valid on type REAL"],
  ])("refuses %s on a type that has no parts", (_label, body, expected) => {
    expect(errorText(body, "bo : BOOL; b8 : BYTE; r : REAL;")).toContain(
      expected,
    );
  });
});

describe("%X is optional for bits", () => {
  it("gives Wo.3 and Wo.%X3 the same lowering", () => {
    expect(emitted("bo := wo.3;")).toBe(emitted("bo := wo.%X3;"));
  });
});

describe("the emitted shift and mask", () => {
  // Index 0 is the least significant part, so the shift is index × width.
  it.each([
    ["b8.%X7", "bo := b8.%X7;", ">> 7", "& 1"],
    ["wo.%B1", "b8 := wo.%B1;", ">> 8", "0xFFULL"],
    ["dwo.%B3", "b8 := dwo.%B3;", ">> 24", "0xFFULL"],
    ["lo.%W3", "wo := lo.%W3;", ">> 48", "0xFFFFULL"],
    ["lo.%D1", "dwo := lo.%D1;", ">> 32", "0xFFFFFFFFULL"],
  ])("reads %s with the right shift and mask", (_l, body, shift, mask) => {
    const line = emitted(body);
    expect(line).toContain(shift);
    expect(line).toContain(mask);
  });

  // Everything is done in 64 bits, so a shift of 32 or more is well defined
  // rather than undefined behaviour.
  it("reads and writes in 64-bit arithmetic", () => {
    expect(emitted("bo := lo.%X63;")).toContain("uint64_t");
    expect(emitted("lo.%D1 := dwo;")).toContain("ULL");
  });
});

describe("writing a part", () => {
  it("writes a bit as a read-modify-write", () => {
    const line = emitted("wo.%X3 := TRUE;");
    expect(line).toContain("~(1ULL << 3)");
    expect(line).toContain("<< 3");
  });

  it("masks a wider part so it cannot corrupt its neighbours", () => {
    const line = emitted("wo.%B1 := b8;");
    expect(line).toContain("~(0xFFULL << 8)");
    expect(line).toContain("& 0xFFULL) << 8");
  });

  it("writes a dword of an LWORD", () => {
    expect(emitted("lo.%D1 := dwo;")).toContain("~(0xFFFFFFFFULL << 32)");
  });
});

describe("the part's type", () => {
  // Each part has a type: a bit is BOOL, a byte BYTE, a word WORD, a dword
  // DWORD. Assigning one to a narrower target warns, and the warning names the
  // part's type — which is what pins the resolution.
  const warningText = (body: string) =>
    build(body)
      .warnings.map((w) => w.message)
      .join("\n");

  it.each([
    ["a byte is BYTE", "bo := wo.%B1;", "narrowing conversion from BYTE"],
    ["a word is WORD", "b8 := dwo.%W1;", "narrowing conversion from WORD"],
    ["a dword is DWORD", "wo := lo.%D1;", "narrowing conversion from DWORD"],
  ])("%s", (_label, body, expected) => {
    expect(warningText(body)).toContain(expected);
  });

  // A bit is BOOL, and BOOL widens to BYTE, so this is clean.
  it("a bit is BOOL, which widens without complaint", () => {
    const result = build("b8 := wo.%X3;");
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  // A part assigned to its own type is exact, so nothing is reported.
  it.each([["b8 := wo.%B1;"], ["wo := dwo.%W1;"], ["dwo := lo.%D1;"]])(
    "reports nothing for an exact match: %s",
    (body) => {
      const result = build(body);
      expect(result.errors).toEqual([]);
      expect(result.warnings).toEqual([]);
    },
  );
});

describe("the integer extension, accepted and reported", () => {
  // CODESYS "Bit access in variables" documents `v.3` on every integer type.
  it.each(["SINT", "INT", "DINT", "LINT", "USINT", "UINT", "UDINT", "ULINT"])(
    "accepts a bit of %s, as CODESYS documents, without a warning",
    (type) => {
      const result = build("bo := v.3;", `bo : BOOL; v : ${type};`);
      expect(result.errors).toEqual([]);
      expect(result.warnings).toEqual([]);
    },
  );

  // A sized part of an integer is neither IEC nor CODESYS: it compiles and
  // warns, so an existing program keeps working and is told so.
  it.each(["SINT", "INT", "DINT", "LINT", "USINT", "UINT", "UDINT", "ULINT"])(
    "accepts %X0 of %s but warns",
    (type) => {
      const result = build("bo := v.%X0;", `bo : BOOL; v : ${type};`);
      expect(result.errors).toEqual([]);
      expect(result.warnings.map((w) => w.message).join("\n")).toContain(
        `Partial access on type ${type} is an extension`,
      );
    },
  );

  it.each(["BYTE", "WORD", "DWORD", "LWORD"])(
    "says nothing about %s, which the standard allows",
    (type) => {
      const result = build("bo := v.3;", `bo : BOOL; v : ${type};`);
      expect(result.errors).toEqual([]);
      expect(result.warnings).toEqual([]);
    },
  );

  // Five flagged sized parts in one program, and the bit numbers clean.
  it("flags every sized part of an integer and leaves bit numbers alone", () => {
    const result = compile(
      `PROGRAM main
VAR iTemp1 : INT; diTemp3 : DINT; uliTemp4 : ULINT; siTemp5 : SINT; usiTemp6 : USINT; byTemp2 : BYTE; END_VAR
iTemp1.%B1 := 0;
diTemp3.%W1 := 0;
uliTemp4.%D1 := 0;
siTemp5.%X2 := FALSE;
usiTemp6.%B0 := 3;
byTemp2.5 := FALSE;
iTemp1.3 := TRUE;
END_PROGRAM`,
      { programName: "main" },
    );
    expect(result.errors).toEqual([]);
    expect(result.warnings).toHaveLength(5);
  });

  // A malformed access gets one clear error, not an error plus an aside.
  it("does not add the extension warning to an out-of-range access", () => {
    const result = build("bo := v.9;", "bo : BOOL; v : SINT;");
    expect(result.success).toBe(false);
    expect(result.warnings).toEqual([]);
  });

  it("still refuses REAL, as the standard does", () => {
    expect(build("bo := v.3;", "bo : BOOL; v : REAL;").success).toBe(false);
  });
});

describe("direct variables", () => {
  // IEC 61131-3 6.6.1.3: "Partial access shall not be used with a direct
  // variable e.g. %IB10." A direct variable is an operand in a body (Table 16),
  // so the form is written and refused.
  it("refuses partial access of a direct variable", () => {
    const r = compile(
      `PROGRAM main VAR f : BOOL; END_VAR f := %IB10.%X0; END_PROGRAM`,
      { programName: "main" },
    );
    expect(r.success).toBe(false);
    expect(r.errors.map((e) => e.message).join("\n")).toMatch(
      /Partial access shall not be used with a direct variable \(IEC 61131-3 6\.6\.1\.3\): %IB10\.%X0/,
    );
  });

  // A symbolic variable declared AT an address is a located variable, not a
  // direct one, so partial access on it is permitted.
  it("allows partial access on a symbolic located variable", () => {
    expect(
      compile(
        `PROGRAM main VAR b AT %IB10 : BYTE; f : BOOL; END_VAR f := b.%X0; END_PROGRAM`,
        { programName: "main" },
      ).errors,
    ).toEqual([]);
  });
});

describe("a bit numbered by a constant (CODESYS)", () => {
  it("reads and writes the bit a global constant numbers", () => {
    const result = compile(
      `VAR_GLOBAL CONSTANT gc_usiENABLE : USINT := 2; END_VAR
PROGRAM main VAR iX : INT; bo : BOOL; END_VAR
iX.gc_usiENABLE := TRUE; bo := iX.gc_usiENABLE;
END_PROGRAM`,
      { programName: "main" },
    );
    expect(result.errors).toEqual([]);
    expect(result.cppCode).toContain("<< 2");
  });

  it("follows a local constant through another", () => {
    expect(
      build(
        "bo := wo.K;",
        "bo : BOOL; wo : WORD; END_VAR VAR CONSTANT A : INT := 1; K : INT := A + 2;",
      ).errors,
    ).toEqual([]);
  });

  it("checks the constant's range", () => {
    expect(
      errorText(
        "bo := wo.K;",
        "bo : BOOL; wo : WORD; END_VAR VAR CONSTANT K : INT := 16;",
      ),
    ).toContain("Bit index 16 is out of range");
  });

  it("does not take a variable hiding a constant as a bit number", () => {
    const result = compile(
      `VAR_GLOBAL CONSTANT K : INT := 2; END_VAR
PROGRAM main VAR K : INT := 1; wo : WORD; bo : BOOL; END_VAR
bo := wo.K;
END_PROGRAM`,
      { programName: "main" },
    );
    expect(result.errors.map((e) => e.message).join("\n")).toContain(
      "'K' is not a member of WORD",
    );
  });
});

describe("a part of a part", () => {
  it("takes a byte of a word of a DWORD", () => {
    expect(build("b8 := dwo.%W1.%B1; dwo.%W0.%B0 := 0;").errors).toEqual([]);
  });

  it("checks the inner part against the outer part's type", () => {
    expect(errorText("b8 := dwo.%W1.%B2;")).toContain(
      "Byte index 2 is out of range for type WORD",
    );
  });
});

describe("a single bit has no address", () => {
  const FN = `FUNCTION F : INT VAR_IN_OUT x : BOOL; END_VAR x := TRUE; END_FUNCTION
FUNCTION G : INT VAR_IN_OUT x : BYTE; END_VAR x := 1; END_FUNCTION
FUNCTION_BLOCK FB VAR_IN_OUT x : BOOL; END_VAR x := TRUE; END_FUNCTION_BLOCK
`;
  const errs = (body: string, vars: string) =>
    compile(`${FN}PROGRAM main VAR ${vars} END_VAR ${body} END_PROGRAM`, {
      programName: "main",
    }).errors.map((e) => e.message);

  it.each([
    [
      "a function's in-out",
      "F(x := wo.3);",
      "A bit access cannot be assigned to in-out 'X'",
    ],
    [
      "a block's in-out",
      "fb(x := wo.%X3);",
      "A bit access cannot be assigned to in-out 'X'",
    ],
    ["ADR", "p := ADR(wo.3);", "ADR() cannot take a single bit"],
    ["REF", "r := REF(wo.3);", "REF() cannot take a single bit"],
    ["REF=", "rr REF= wo.3;", "REF= cannot refer to a single bit"],
  ])("refuses a bit to %s", (_label, body, expected) => {
    expect(
      errs(
        body,
        "wo : WORD; fb : FB; p : POINTER TO BOOL; r : REF_TO BOOL; rr : REFERENCE TO BOOL;",
      ).join("\n"),
    ).toContain(expected);
  });

  it("passes a byte part to an in-out and to ADR", () => {
    expect(
      errs(
        "G(x := wo.%B1); pb := ADR(wo.%B1);",
        "wo : WORD; pb : POINTER TO BYTE;",
      ),
    ).toEqual([]);
  });
});
