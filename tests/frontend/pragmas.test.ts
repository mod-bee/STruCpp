/**
 * Pragmas (IEC 61131-3 6.2, Table 4): text in curly brackets whose syntax and
 * meaning are Implementer specific. As in CODESYS ("Using Pragmas", "Message
 * Pragmas", "Conditional Pragmas"): one the compiler does not know is passed
 * over as a comment, a message pragma is a message, and a conditional pragma
 * is refused until it is supported.
 */
import { describe, it, expect } from "vitest";
import { compile } from "../../src/index.js";

const CONFIG =
  "CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 0); PROGRAM I WITH T : Main; END_RESOURCE END_CONFIGURATION";
const compileBody = (body: string, vars = "x : INT;") =>
  compile(`PROGRAM Main VAR ${vars} END_VAR\n${body}\nEND_PROGRAM\n${CONFIG}`);

describe("pragmas (IEC 61131-3 6.2, Table 4)", () => {
  it("takes the standard's examples and leaves the program as it is", () => {
    const r = compileBody(
      "{VERSION 2.0}\n{AUTHOR JHC}\n{x:= 256, y:= 384}\nx := 1;",
    );
    expect(r.errors.map((e) => e.message)).toEqual([]);
    expect(r.warnings.map((e) => e.message)).toEqual([]);
    expect(r.cppCode).toContain("X = 1");
  });

  it("takes a pragma over several lines, with braces in quotes, in a declaration and before a POU", () => {
    const r = compile(
      `{my_tool 'a } and { in quotes'}\nPROGRAM Main VAR {note\n spans two lines} x : INT; END_VAR\nx := 1; {after a statement}\nEND_PROGRAM\n${CONFIG}`,
    );
    expect(r.errors.map((e) => e.message)).toEqual([]);
  });

  it("gives a message pragma's text as a message of its kind, where it is written", () => {
    const r = compileBody(
      "x := 1;\n{text 'Part xy has been compiled completely'}\n{info 'TODO: should get another name'}\n{warning 'This is a warning'}",
    );
    const own = r.warnings.filter((w) =>
      /Part xy|TODO|This is/.test(w.message),
    );
    expect(own.map((w) => [w.message, w.severity, w.line])).toEqual([
      ["Part xy has been compiled completely", "info", 3],
      ["TODO: should get another name", "info", 4],
      ["This is a warning", "warning", 5],
    ]);
    expect(r.errors).toEqual([]);
  });

  it("fails on {error 'text'}", () => {
    const r = compileBody("{error 'not for this target'}\nx := 1;");
    expect(r.errors.map((e) => [e.message, e.line])).toEqual([
      ["not for this target", 2],
    ]);
  });

  it("refuses a conditional pragma, which it does not support yet", () => {
    const r = compileBody(
      "{IF defined(abc)}\nx := 1;\n{ELSE}\nx := 2;\n{END_IF}",
    );
    expect(r.errors.map((e) => e.message)).toEqual([
      "The conditional pragma {IF} is not supported yet; remove it and the code it leaves out.",
      "The conditional pragma {ELSE} is not supported yet; remove it and the code it leaves out.",
      "The conditional pragma {END_IF} is not supported yet; remove it and the code it leaves out.",
    ]);
  });

  it("still reads {attribute ...} pragmas as attributes", () => {
    const r = compile(
      `{attribute 'qualified_only'}\nVAR_GLOBAL G : INT; END_VAR\nPROGRAM Main VAR x : INT; END_VAR x := 1; END_PROGRAM\n${CONFIG}`,
    );
    expect(r.errors.map((e) => e.message)).toEqual([]);
    expect(
      r.warnings.map((e) => e.message).filter((m) => /pragma/i.test(m)),
    ).toEqual([]);
  });
});
