/**
 * Semantic validation of array declarations and accesses against the declared
 * shape:
 *
 *   - an initializer's nesting must match the array's rank
 *   - an initializer that supplies more values than the array (or a row) holds
 *     has the excess ignored, with a warning, and one that supplies fewer has
 *     a warning (IEC 61131-3 6.4.4.5.2)
 *   - a subscript must supply one index per dimension
 *
 * All three used to escape the compiler: a nesting or rank mistake surfaced as a
 * C++ error against generated code (`no matching constructor`, `no matching
 * member function for call to 'at'`), and an over-long initializer was silently
 * truncated by the runtime container's constructor — the array simply came out
 * with values missing and no diagnostic anywhere.
 *
 * The accepted cases matter as much as the rejected ones: every check is skipped
 * rather than guessed at when the shape isn't statically known, so this can only
 * add diagnostics for definite mistakes.
 */

import { describe, it, expect } from "vitest";
import { analyze, compile } from "../../src/index.js";

function errorsFor(source: string): string[] {
  return compile(source).errors.map((e) => e.message);
}

function warningsFor(source: string): string[] {
  const r = compile(source);
  expect(r.errors.map((e) => e.message)).toEqual([]);
  return r.warnings
    .map((w) => w.message)
    .filter((m) => /Initializer for/.test(m));
}

function expectClean(source: string): void {
  expect(errorsFor(source)).toEqual([]);
}

/** Wrap declarations + body in a PROGRAM. */
function prog(vars: string, body = "  dummy := 0;"): string {
  return `
PROGRAM Main
  VAR
${vars}
    dummy : INT;
  END_VAR
${body}
END_PROGRAM
`;
}

describe("array initializer: over-long (IEC 61131-3 6.4.4.5.2: excess ignored, with a warning)", () => {
  it("warns about and ignores more values than a 1D array holds", () => {
    const warnings = warningsFor(
      prog("    a : ARRAY[0..2] OF INT := [1,2,3,4,5,6];"),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("has 6 values but the array holds 3");
  });

  it("warns about and ignores a repetition group that expands past the array", () => {
    const warnings = warningsFor(
      prog("    a : ARRAY[0..2] OF INT := [10(7)];"),
    );
    expect(warnings[0]).toContain("has 10 values but the array holds 3");
  });

  it("warns about and ignores a flat list longer than a multi-dimensional array", () => {
    const warnings = warningsFor(
      prog("    m : ARRAY[0..1, 0..1] OF INT := [1,2,3,4,5];"),
    );
    expect(warnings[0]).toContain("has 5 values but the array holds 4");
  });

  it("warns about and ignores a row longer than its dimension", () => {
    // Silently truncated before: `3` and `6` were dropped.
    const warnings = warningsFor(
      prog("    m : ARRAY[0..1, 0..1] OF INT := [[1,2,3],[4,5,6]];"),
    );
    expect(warnings[0]).toContain(
      "has 3 values at nesting level 2 but the array holds 2",
    );
  });

  it("warns about and ignores more rows than the first dimension holds", () => {
    const warnings = warningsFor(
      prog("    m : ARRAY[0..1, 0..1] OF INT := [[1,2],[3,4],[5,6]];"),
    );
    expect(warnings[0]).toContain("has 3 entries");
    expect(warnings[0]).toContain("that dimension holds 2");
  });

  it("warns once per row that is too long", () => {
    const warnings = warningsFor(
      prog("    m : ARRAY[0..1, 0..1] OF INT := [[1,2,3],[4,5,6]];"),
    );
    expect(warnings).toHaveLength(2);
  });

  it("accepts fewer values than the array holds, with a warning", () => {
    // A partial initializer is legal — the remainder keeps its default; the
    // standard wants the user warned (6.4.4.5.2).
    const warnings = warningsFor(
      prog("    a : ARRAY[0..9] OF INT := [1,2,3];"),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      "the other 7 keep their type's initial value",
    );
  });

  it("accepts exactly as many values as the array holds", () => {
    expectClean(prog("    a : ARRAY[0..3] OF INT := [1,2,3,4];"));
  });
});

describe("array initializer: nesting", () => {
  it("rejects nesting on a 1D array of scalars", () => {
    const errors = errorsFor(
      prog("    a : ARRAY[0..3] OF INT := [[1,2],[3,4]];"),
    );
    expect(errors[0]).toContain("nested 2 levels deep");
    expect(errors[0]).toContain("has 1 dimension");
  });

  it("rejects nesting that stops short of the rank", () => {
    // Two levels into a 3D array: no container constructor matches, and it used
    // to reach g++ as "no matching constructor".
    const errors = errorsFor(
      prog("    c : ARRAY[0..1, 0..1, 0..2] OF INT := [[1,2,3],[4,5,6]];"),
    );
    expect(errors[0]).toContain("stops nesting at level 2");
    expect(errors[0]).toContain("2 dimensions remain");
  });

  it("rejects nesting deeper than the rank", () => {
    const errors = errorsFor(
      prog("    m : ARRAY[0..1, 0..1] OF INT := [[[1],[2]],[[3],[4]]];"),
    );
    expect(errors[0]).toContain("nested 3 levels deep");
  });

  it("rejects mixing nested and flat values", () => {
    const errors = errorsFor(
      prog("    m : ARRAY[0..1, 0..1] OF INT := [1, [2,3]];"),
    );
    expect(errors[0]).toContain("mixes nested and flat values");
  });

  it("accepts a flat list for a multi-dimensional array (row-major)", () => {
    expectClean(prog("    m : ARRAY[0..1, 0..2] OF INT := [1,2,3,4,5,6];"));
    expectClean(
      prog("    c : ARRAY[0..1, 0..1, 0..1] OF INT := [1,2,3,4,5,6,7,8];"),
    );
  });

  it("accepts nesting that matches the rank", () => {
    expectClean(prog("    m : ARRAY[0..1, 0..2] OF INT := [[1,2,3],[4,5,6]];"));
    expectClean(
      prog(
        "    c : ARRAY[0..1, 0..1, 0..1] OF INT := [[[1,2],[3,4]],[[5,6],[7,8]]];",
      ),
    );
  });

  it("accepts short rows — each keeps its own defaults", () => {
    expectClean(prog("    m : ARRAY[0..1, 0..2] OF INT := [[1],[4]];"));
  });

  it("accepts nesting into an array whose element type is itself an array", () => {
    expectClean(`
TYPE Row : ARRAY[0..2] OF INT; END_TYPE
PROGRAM Main
  VAR
    a : ARRAY[0..1] OF Row := [[1,2,3],[4,5,6]];
    dummy : INT;
  END_VAR
  dummy := 0;
END_PROGRAM
`);
  });

  it("accepts structure initializers as the elements of a nested array", () => {
    expectClean(`
TYPE Point : STRUCT x : INT; y : INT; END_STRUCT; END_TYPE
PROGRAM Main
  VAR
    g : ARRAY[0..1, 0..1] OF Point := [[(x:=1),(x:=2)],[(x:=3),(x:=4)]];
    dummy : INT;
  END_VAR
  dummy := 0;
END_PROGRAM
`);
  });
});

describe("array subscripts: index count", () => {
  it("takes too few indices for a row, which is not an element", () => {
    // IEC 61131-3 6.5.3: m[0] is a row of m, an ARRAY [0..1] OF INT
    const errors = errorsFor(
      prog("    m : ARRAY[0..1, 0..1] OF INT;", "  dummy := m[0];"),
    );
    expect(errors).toEqual(["Cannot assign ARRAY [0..1] OF INT to INT"]);
  });

  it("rejects too many indices", () => {
    const errors = errorsFor(
      prog("    a : ARRAY[0..3] OF INT;", "  dummy := a[0,1];"),
    );
    expect(errors[0]).toBe(
      "'A' has 1 dimension but is indexed with 2 indices.",
    );
  });

  it("rejects a wrong index count on a 3D array reached through a field", () => {
    // The reported case: widening the rank while leaving the accesses at two.
    const errors = errorsFor(`
TYPE Point : STRUCT x : REAL; y : REAL; END_STRUCT; END_TYPE
PROGRAM Main
  VAR
    p : ARRAY[0..1, 0..1, 0..2] OF Point;
    r : REAL;
  END_VAR
  r := p[0,0].x;
END_PROGRAM
`);
    expect(errors[0]).toContain("has 3 dimensions but is indexed with 2");
  });

  it("accepts the right index count at every rank", () => {
    expectClean(prog("    a : ARRAY[0..3] OF INT;", "  dummy := a[1];"));
    expectClean(
      prog("    m : ARRAY[0..1, 0..1] OF INT;", "  dummy := m[0,1];"),
    );
    expectClean(
      prog("    c : ARRAY[0..1, 0..1, 0..1] OF INT;", "  dummy := c[0,1,0];"),
    );
  });

  it("does not confuse a[0][1] with a[0,1]", () => {
    // An array of an array type is indexed one step at a time; the flat
    // `subscripts` list can't tell the two apart, so the check walks the
    // ordered access chain instead.
    expectClean(`
TYPE Row : ARRAY[0..2] OF INT; END_TYPE
PROGRAM Main
  VAR
    a : ARRAY[0..1] OF Row;
    dummy : INT;
  END_VAR
  dummy := a[0][1];
END_PROGRAM
`);
  });

  it("accepts a subscript on an array field of a struct", () => {
    expectClean(`
TYPE Buf : STRUCT data : ARRAY[0..1, 0..1] OF INT; END_STRUCT; END_TYPE
PROGRAM Main
  VAR
    b : Buf;
    dummy : INT;
  END_VAR
  dummy := b.data[0,1];
END_PROGRAM
`);
  });

  it("skips a variable-length array parameter, whose extent is unknown", () => {
    expectClean(`
FUNCTION F : INT
  VAR_INPUT v : ARRAY[*] OF INT; END_VAR
  F := v[0];
END_FUNCTION
`);
  });

  it("checks a global reached from a POU body", () => {
    const errors = errorsFor(`
VAR_GLOBAL
  g : ARRAY[0..1, 0..1] OF INT;
END_VAR
PROGRAM Main
  VAR dummy : INT; END_VAR
  dummy := g[0];
END_PROGRAM
`);
    expect(errors.join()).toContain("Cannot assign ARRAY [0..1] OF INT to INT");
  });

  it("checks a function block member and a method local", () => {
    // m[0] is a row of m, an ARRAY [0..1] OF INT (IEC 61131-3 6.5.3). The
    // type check stops the compile before the subscript check, so the method
    // local is checked in a program of its own.
    expect(
      errorsFor(`
FUNCTION_BLOCK FB
  VAR m : ARRAY[0..1, 0..1] OF INT; out : INT; END_VAR
  out := m[0];
END_FUNCTION_BLOCK
`),
    ).toEqual(["Cannot assign ARRAY [0..1] OF INT to INT"]);
    expect(
      errorsFor(`
FUNCTION_BLOCK FB
  VAR out : INT; END_VAR
  METHOD Mth : INT
    VAR n : ARRAY[0..2] OF INT; END_VAR
    Mth := n[0,1];
  END_METHOD
END_FUNCTION_BLOCK
`),
    ).toEqual(["'N' has 1 dimension but is indexed with 2 indices."]);
  });
});

describe("array shape validation: declarations everywhere", () => {
  it("checks a file-level VAR_GLOBAL initializer", () => {
    const warnings = warningsFor(`
VAR_GLOBAL
  g : ARRAY[0..1] OF INT := [1,2,3];
END_VAR
`);
    expect(warnings[0]).toContain("has 3 values but the array holds 2");
  });

  it("checks a CONFIGURATION VAR_GLOBAL initializer", () => {
    const warnings = warningsFor(`
PROGRAM Main
  VAR dummy : INT; END_VAR
  dummy := 0;
END_PROGRAM
CONFIGURATION Cfg
  VAR_GLOBAL
    g : ARRAY[0..1] OF INT := [1,2,3];
  END_VAR
  RESOURCE Res ON PLC
    TASK T(INTERVAL := T#20ms, PRIORITY := 0);
    PROGRAM P WITH T : Main;
  END_RESOURCE
END_CONFIGURATION
`);
    expect(warnings[0]).toContain("has 3 values but the array holds 2");
  });

  it("checks a STRUCT element default", () => {
    const warnings = warningsFor(`
TYPE
  Buf : STRUCT
    data : ARRAY[0..1] OF INT := [1,2,3];
  END_STRUCT;
END_TYPE
`);
    expect(warnings[0]).toContain("has 3 values but the array holds 2");
  });

  it("checks a FUNCTION_BLOCK member and a FUNCTION local", () => {
    const warnings = warningsFor(`
FUNCTION_BLOCK FB
  VAR a : ARRAY[0..1] OF INT := [1,2,3]; out : INT; END_VAR
  out := 0;
END_FUNCTION_BLOCK
FUNCTION F : INT
  VAR b : ARRAY[0..1] OF INT := [4,5,6]; END_VAR
  F := 0;
END_FUNCTION
`);
    expect(warnings).toHaveLength(2);
  });

  it("checks the arrays inside structure and block initial values", () => {
    const warnings = warningsFor(`
TYPE S : STRUCT arr : ARRAY[0..1] OF INT; END_STRUCT; END_TYPE
FUNCTION_BLOCK FB VAR_INPUT buf : ARRAY[0..2] OF INT; END_VAR END_FUNCTION_BLOCK
PROGRAM Main
  VAR
    s : S := (arr := [1, 2, 3]);
    f : FB := (buf := [1]);
    list : ARRAY[0..1] OF S := [(arr := [4, 5, 6]), (arr := [7, 8])];
  END_VAR
END_PROGRAM
`);
    expect(warnings).toHaveLength(3);
    expect(
      warnings.some((w) =>
        /'s\.arr' has 3 values .* the last 1 are ignored/i.test(w),
      ),
    ).toBe(true);
    expect(
      warnings.some((w) =>
        /'f\.buf' has 1 values .* the other 2 keep/i.test(w),
      ),
    ).toBe(true);
    expect(warnings.some((w) => /'list\.arr' has 3 values/i.test(w))).toBe(
      true,
    );
  });

  it("leaves a scalar initializer on an array alone", () => {
    // Meaningful for a STRUCT element (value-initialises), so rejecting it here
    // would flag working code.
    expectClean(`
TYPE
  Buf : STRUCT
    data : ARRAY[0..3] OF INT := 0;
  END_STRUCT;
END_TYPE
`);
  });
});

describe("a row of a multi-dimensional array (IEC 61131-3 6.5.3 Example 2)", () => {
  const src = (body: string) => `
FUNCTION SUM : INT
  VAR_IN_OUT A : ARRAY [*] OF INT; END_VAR
  SUM := A[LOWER_BOUND(A, 1)];
END_FUNCTION
PROGRAM Main
  VAR A2 : ARRAY [1..20, -2..2] OF INT; row : ARRAY [-2..2] OF INT; s : INT; r : ARRAY[-2..2] OF REAL; END_VAR
  ${body}
END_PROGRAM
`;
  const errors = (body: string) =>
    analyze(src(body), { externalCodegen: true }).errors.map((e) => e.message);

  it("passes A2[2] to ARRAY [*], assigns it and indexes it again", () => {
    expect(
      errors("s := SUM(A2[2]); row := A2[3]; A2[4] := row; s := A2[2][1];"),
    ).toEqual([]);
  });

  it("still refuses more subscripts than dimensions, and another element type", () => {
    expect(errors("s := A2[1, 2, 3];")[0]).toContain(
      "has 2 dimensions but is indexed with 3 indices",
    );
    expect(errors("r := A2[2];").join()).toMatch(/Cannot assign/);
  });

  it("is taken by the C++ code generator too (a view of the row, iec_array.hpp)", () => {
    expect(
      errorsFor(src("s := SUM(A2[2]); row := A2[3]; A2[4] := row; s := A2[2][1];")),
    ).toEqual([]);
  });
});
