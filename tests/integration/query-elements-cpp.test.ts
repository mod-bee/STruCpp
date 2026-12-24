/**
 * __QUERYINTERFACE and __QUERYPOINTER (CODESYS) with an array element, a member of one or a dereferenced pointer as the
 * instance asked and as the variable set.
 */
import { describe, expect, it } from "vitest";
import { hasGpp } from "./test-helpers.js";
import { errorsOf, runIn, WRITERS } from "./two-writers.js";

const BLOCKS = `INTERFACE I_A METHOD A : INT END_METHOD END_INTERFACE
INTERFACE I_B METHOD B : INT END_METHOD END_INTERFACE
FUNCTION_BLOCK Both IMPLEMENTS I_A, I_B VAR_INPUT n : INT; END_VAR
METHOD A : INT A := n; END_METHOD METHOD B : INT B := 10 * n; END_METHOD END_FUNCTION_BLOCK
FUNCTION_BLOCK OnlyA IMPLEMENTS I_A METHOD A : INT A := 7; END_METHOD END_FUNCTION_BLOCK
TYPE Slot : STRUCT r : I_A; END_STRUCT; END_TYPE
TYPE Slots : ARRAY[1..2] OF Slot; END_TYPE
`;
const main = (vars: string, body: string) =>
  `${BLOCKS}PROGRAM Main\nVAR ${vars} END_VAR\n${body}\nEND_PROGRAM`;

describe.skipIf(!hasGpp).each(WRITERS)("query of array elements (%s)", (w) => {
  it("asks interfaces in arrays, of one and two dimensions, in structures", () => {
    expect(
      runIn(
        w,
        main(
          `x : Both := (n := 4); y : OnlyA; kin : ARRAY[0..2] OF I_A; m : ARRAY[0..1, 0..1] OF I_A; s : Slots;
k : I_B; i : INT; r1, r2, r3 : BOOL; q1, q2, q3 : BOOL; n1, n2 : INT;`,
          `kin[0] := x; kin[1] := y; m[1, 0] := x; s[2].r := x;
i := 0; r1 := __QUERYINTERFACE(kin[i], k); IF r1 THEN n1 := k.B(); END_IF;
r2 := __QUERYINTERFACE(kin[i + 1], k); r3 := __QUERYINTERFACE(kin[2], k);
q1 := __QUERYINTERFACE(m[1, 0], k); q2 := __QUERYINTERFACE(m[1][0], k); q3 := __QUERYINTERFACE(s[2].r, k);
IF q3 THEN n2 := k.B(); END_IF;`,
        ),
        ["r1", "r2", "r3", "q1", "q2", "q3", "n1", "n2"],
      ),
    ).toEqual([1, 0, 0, 1, 1, 1, 40, 40]);
  });

  it("asks blocks in arrays and through a pointer, and sets elements", () => {
    expect(
      runIn(
        w,
        main(
          `b : ARRAY[1..2] OF Both; p : POINTER TO Both; ks : ARRAY[1..3] OF I_B; ps : ARRAY[0..1] OF POINTER TO Both;
kin : ARRAY[0..1] OF I_A; r1, r2, r3, r4 : BOOL; n1, n2, n3, n4 : INT;`,
          `b[1].n := 3; b[2].n := 5; p := ADR(b[1]); kin[1] := b[1];
r1 := __QUERYINTERFACE(b[2], ks[3]); n1 := ks[3].B();
r2 := __QUERYINTERFACE(p^, ks[1]); n2 := ks[1].B();
r3 := __QUERYPOINTER(kin[1], ps[1]); n3 := ps[1]^.n;
r4 := __QUERYPOINTER(b[2], ps[0]); n4 := ps[0]^.n;`,
        ),
        ["r1", "r2", "r3", "r4", "n1", "n2", "n3", "n4"],
      ),
    ).toEqual([1, 1, 1, 1, 50, 30, 3, 5]);
  });

  it("asks the elements of an ARRAY[*] and of an array input of a function", () => {
    expect(
      runIn(
        w,
        `${BLOCKS}FUNCTION Count : INT VAR_IN_OUT a : ARRAY[*] OF I_A; END_VAR VAR i : DINT; k : I_B; END_VAR
FOR i := LOWER_BOUND(a, 1) TO UPPER_BOUND(a, 1) DO IF __QUERYINTERFACE(a[i], k) THEN Count := Count + k.B(); END_IF; END_FOR; END_FUNCTION
PROGRAM Main VAR x : Both := (n := 2); y : OnlyA; a : ARRAY[1..3] OF I_A; n : INT; END_VAR
a[1] := x; a[2] := y; a[3] := x; n := Count(a := a); END_PROGRAM`,
        ["n"],
      ),
    ).toEqual([40]);
  });
});

describe.each(WRITERS)("query: what is refused (%s)", (w) => {
  it("an element that is no interface or block, a whole array, a row", () => {
    const first =
      "__QUERYINTERFACE: the first argument is an interface variable or an instance of a block implementing an interface";
    const refused = (vars: string, body: string) =>
      errorsOf(main(`k : I_B; r : BOOL; ${vars}`, body), w);
    for (const e of ["n[0]", "kin", "m[1]", "p"])
      expect(
        refused(
          "n : ARRAY[0..1] OF INT; kin : ARRAY[0..1] OF I_A; m : ARRAY[0..1, 0..1] OF I_A; p : POINTER TO Both;",
          `r := __QUERYINTERFACE(${e}, k);`,
        ),
        e,
      ).toContain(first);
    expect(
      refused(
        "a : I_A; n : ARRAY[0..1] OF INT;",
        "r := __QUERYINTERFACE(a, n[0]);",
      ),
    ).toContain(
      "__QUERYINTERFACE: the second argument is an interface variable",
    );
    expect(
      refused(
        "a : I_A; n : ARRAY[0..1] OF INT;",
        "r := __QUERYPOINTER(a, n[0]);",
      ),
    ).toContain("__QUERYPOINTER: the second argument is a POINTER variable");
  });
});
