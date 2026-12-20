/**
 * CLASS ... END_CLASS (IEC 61131-3 6.6.5, Tables 48 to 53) and the rules the
 * standard's text gives for classes and methods.
 *
 * Where CODESYS and the standard differ, CODESYS wins as it says (see the
 * ModBee IEC tests t48-53 for the sources): methods are PUBLIC by default,
 * a method's local may shadow a variable of its block, an ABSTRACT block may
 * have no abstract method.
 */
import { describe, it, expect } from "vitest";
import { compile } from "../../src/index.js";

const errorsOf = (source: string): string[] =>
  compile(source).errors.map((e) => e.message);

const PROGRAM = "\nPROGRAM P VAR c : C; END_VAR END_PROGRAM";

describe("CLASS declaration (IEC 61131-3 6.6.5.2)", () => {
  it("accepts a class with variables and methods, ending in END_CLASS", () => {
    expect(
      errorsOf(
        "CLASS C VAR n : INT; END_VAR METHOD PUBLIC Up n := n + 1; END_METHOD END_CLASS" +
          PROGRAM,
      ),
    ).toEqual([]);
  });

  it("names the END_ keyword a class or a function block is missing", () => {
    expect(errorsOf("CLASS C VAR n : INT; END_VAR").join("\n")).toMatch(
      /END_CLASS/,
    );
    expect(
      errorsOf("FUNCTION_BLOCK F VAR n : INT; END_VAR n := 1;").join("\n"),
    ).toMatch(/END_FUNCTION_BLOCK/);
    expect(
      errorsOf("CLASS C VAR n : INT; END_VAR END_FUNCTION_BLOCK").join("\n"),
    ).toMatch(/END_CLASS/);
  });

  it("refuses CLASS as a name: it is a keyword", () => {
    expect(
      errorsOf("PROGRAM P VAR class : INT; END_VAR END_PROGRAM").length,
    ).toBeGreaterThan(0);
  });

  it("refuses sections other than VAR and VAR_EXTERNAL", () => {
    expect(
      errorsOf("CLASS C VAR_INPUT i : INT; END_VAR END_CLASS" + PROGRAM),
    ).toEqual([
      "CLASS 'C' declares variables in VAR and VAR_EXTERNAL sections only, not in VAR_INPUT (IEC 61131-3 6.6.5.2)",
    ]);
  });

  it("refuses a body and properties", () => {
    expect(
      errorsOf("CLASS C VAR n : INT; END_VAR n := 1; END_CLASS" + PROGRAM),
    ).toEqual([
      "CLASS 'C' has no body: a class defines only methods (IEC 61131-3 6.6.5.2)",
    ]);
    expect(
      errorsOf(
        "CLASS C PROPERTY PUBLIC V : INT GET V := 1; END_GET END_PROPERTY END_CLASS" +
          PROGRAM,
      ),
    ).toEqual([
      "CLASS 'C' defines only methods, not the property 'V' (IEC 61131-3 6.6.5.2)",
    ]);
  });

  it("refuses a call of a class instance; its methods are called", () => {
    expect(
      errorsOf(
        "CLASS C METHOD PUBLIC M END_METHOD END_CLASS\nPROGRAM P VAR c : C; END_VAR c.M(); c(); END_PROGRAM",
      ),
    ).toEqual([
      "'C' is an instance of CLASS 'C': a class instance is not called, only its methods are (IEC 61131-3 6.6.5.2)",
    ]);
  });

  it("lets a class extend a class only, and a function block extend a class", () => {
    expect(
      errorsOf(
        "FUNCTION_BLOCK F END_FUNCTION_BLOCK\nCLASS C EXTENDS F END_CLASS" +
          PROGRAM,
      ),
    ).toEqual([
      "CLASS 'C' extends a class only, not the FUNCTION_BLOCK 'F' (IEC 61131-3 Table 48 6)",
    ]);
    expect(
      errorsOf(
        "CLASS C VAR PUBLIC n : INT; END_VAR END_CLASS\nFUNCTION_BLOCK F EXTENDS C n := n + 1; END_FUNCTION_BLOCK\nPROGRAM P VAR f : F; END_VAR f(); END_PROGRAM",
      ),
    ).toEqual([]);
  });

  it("refuses a class that is its own base", () => {
    expect(
      errorsOf("CLASS A EXTENDS B END_CLASS\nCLASS B EXTENDS A END_CLASS"),
    ).toContain(
      "CLASS 'A' is its own base, directly or indirectly: recursion is not permitted (IEC 61131-3 6.6.5.5.5 rule 3)",
    );
  });

  it("calls a method named Get or Set (only a property's accessors are GET and SET)", () => {
    expect(
      errorsOf(
        "CLASS C VAR n : INT := 4; END_VAR METHOD PUBLIC Get : INT Get := n; END_METHOD METHOD PUBLIC Set n := 0; END_METHOD END_CLASS\nPROGRAM P VAR c : C; x : INT; END_VAR x := c.Get(); c.Set(); END_PROGRAM",
      ),
    ).toEqual([]);
  });
});

describe("methods (IEC 61131-3 6.6.5.4)", () => {
  const C =
    "CLASS C VAR n : INT; END_VAR METHOD PUBLIC Up n := n + 1; END_METHOD METHOD PUBLIC Get : INT Get := n; END_METHOD END_CLASS\n";

  it("refuses a method used without a call (6.6.5.4.7)", () => {
    expect(
      errorsOf(
        C + "PROGRAM P VAR c : C; v : INT; END_VAR v := c.Get; END_PROGRAM",
      ),
    ).toEqual([
      "'GET' is a method of class type C: it is called, GET(...); a method keeps no result or outputs between calls (IEC 61131-3 6.6.5.4.7)",
    ]);
  });

  it("refuses a method without a result inside an expression (6.6.5.4.5)", () => {
    expect(
      errorsOf(
        C + "PROGRAM P VAR c : C; v : INT; END_VAR v := c.Up(); END_PROGRAM",
      ),
    ).toEqual([
      "Method 'UP' has no result: call it as a statement and read its outputs with '=>' (IEC 61131-3 6.6.5.4.5)",
    ]);
  });
});

describe("instance initialization (IEC 61131-3 6.6.3.3, 6.6.5.3)", () => {
  it("gives initial values to public variables only", () => {
    const C =
      "CLASS C VAR PUBLIC a : INT; END_VAR VAR b : INT; END_VAR END_CLASS\n";
    expect(
      errorsOf(C + "PROGRAM P VAR c : C := (a := 1); END_VAR END_PROGRAM"),
    ).toEqual([]);
    expect(
      errorsOf(C + "PROGRAM P VAR c : C := (b := 1); END_VAR END_PROGRAM"),
    ).toEqual([
      "'B' is a PROTECTED (the default) variable of CLASS 'C': an instance's initialization list gives initial values to its inputs, outputs and public variables only (IEC 61131-3 6.6.3.3, 6.6.5.3)",
    ]);
  });
});

describe("INTERNAL (IEC 61131-3 6.6.5.9)", () => {
  it("is reached within its namespace and refused outside it", () => {
    const N =
      "NAMESPACE N CLASS C METHOD INTERNAL M END_METHOD END_CLASS PROGRAM Q VAR c : C; END_VAR c.M(); END_PROGRAM END_NAMESPACE\n";
    expect(errorsOf(N)).toEqual([]);
    expect(
      errorsOf(N + "PROGRAM P VAR c : N.C; END_VAR c.M(); END_PROGRAM"),
    ).toEqual([
      "Cannot call INTERNAL method 'M' of 'N.C' from outside its namespace (IEC 61131-3 6.6.5.9).",
    ]);
  });
});
