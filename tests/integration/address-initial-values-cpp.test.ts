// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * ADR(v) and REF(v) as initial values (CODESYS "Operator: ADR", "Display Generated Code" of a cam; IEC 61131-3 Ed.3
 * 6.4.4.10.2), alone and as members and elements, of variables declared before or after.
 */

import { describe, expect, it } from "vitest";
import { WRITERS, errorsOf, runIn } from "./two-writers.js";

const TYPES = `
TYPE Point : STRUCT dX, dY : LREAL; END_STRUCT END_TYPE
TYPE CamRef : STRUCT nElements : INT; byType : BYTE; pce : POINTER TO BYTE; ok : BOOL; END_STRUCT END_TYPE
TYPE Refs : STRUCT n : INT; pi : POINTER TO INT; r : REF_TO INT; END_STRUCT END_TYPE
TYPE Part : STRUCT n : INT := 100; a : ARRAY[0..1] OF INT := [0, 1000]; END_STRUCT END_TYPE`;

const SOURCE = `${TYPES}
FUNCTION_BLOCK Reads VAR_INPUT p : POINTER TO INT; r : REF_TO INT; END_VAR VAR_OUTPUT o : INT; END_VAR
  o := p^ + r^;
END_FUNCTION_BLOCK
FUNCTION_BLOCK Own
VAR PUBLIC
  c : Refs := (pi := ADR(x[1]));
  q : ARRAY[0..1] OF Refs := [(pi := ADR(x)), (pi := ADR(x[2]))];
  one : POINTER TO INT := ADR(x[2]);
  x : ARRAY[0..2] OF INT := [1, 2, 3];
END_VAR
END_FUNCTION_BLOCK
FUNCTION Local : INT
VAR x : INT := 5; c : Refs := (pi := ADR(x)); END_VAR
  Local := c.pi^;
END_FUNCTION
VAR_GLOBAL CONSTANT K : INT := 1; END_VAR
VAR_GLOBAL
  camA : CamRef := (nElements := 2, byType := 3, pce := ADR(pointsA), ok := TRUE);
  pointsA : ARRAY[0..1] OF Point := [(dX := 0, dY := 0), (dX := 2, dY := 5)];
  camB : CamRef := (nElements := 2, pce := ADR(pointsA));
  alone : POINTER TO INT := ADR(nums[K + 1]);
  aref : REF_TO INT := REF(nums[1]);
  many : ARRAY[0..1] OF POINTER TO INT := [ADR(nums), ADR(gx)];
  nums : ARRAY[0..2] OF INT := [10, 20, 30];
  gb : Reads := (p := ADR(gx), r := REF(gx));
  gx : INT := 6;
END_VAR
PROGRAM Main
VAR
  cam, member, block, inst, alones, elements, local1 : INT;
  p : POINTER TO Point;
  c : Refs := (n := 1, pi := ADR(x[2]), r := REF(y));
  pn : POINTER TO INT := ADR(s.n);
  pa : POINTER TO INT := ADR(s.a[1]);
  b : ARRAY[1..2] OF Own;
  r : Reads := (p := ADR(y), r := REF(x[0]));
  s : Part;
  x : ARRAY[0..2] OF INT := [1, 2, 3];
  y : INT := 40;
END_VAR
  p := camA.pce; cam := LREAL_TO_INT(p[1].dY);
  p := camB.pce; cam := cam * 10 + LREAL_TO_INT(p[1].dX);
  member := c.pi^ + c.r^ + pn^ + pa^;
  b[1].x[1] := 9; b[2].x[1] := 7;
  block := b[2].c.pi^ * 100 + b[2].q[1].pi^ * 10 + b[1].q[0].pi^;
  r(); gb(); inst := r.o * 100 + gb.o;
  alones := alone^ + aref^;
  elements := many[0]^ + many[1]^;
  local1 := Local();
END_PROGRAM`;

const WANTED = {
  cam: 52,
  member: 1143,
  block: 731,
  inst: 4112,
  alones: 50,
  elements: 16,
  local1: 5,
};

const REFUSED: [string, string, RegExp][] = [
  [
    "an index that is not constant",
    "PROGRAM Main VAR i : INT; x : ARRAY[0..2] OF INT; c : Refs := (pi := ADR(x[i])); END_VAR END_PROGRAM",
    /^An index of ADR\(\) in an initial value is a constant$/,
  ],
  [
    "a reference to another type",
    "PROGRAM Main VAR x : DINT; c : Refs := (r := REF(x)); END_VAR END_PROGRAM",
    /^Cannot assign REF_TO DINT to REF_TO INT/,
  ],
  [
    "a variable that is not declared",
    "PROGRAM Main VAR c : Refs := (pi := ADR(nope)); END_VAR END_PROGRAM",
    /'NOPE' is neither/,
  ],
  [
    "an in-out",
    "FUNCTION_BLOCK F VAR_IN_OUT x : INT; END_VAR VAR c : Refs := (pi := ADR(x)); END_VAR END_FUNCTION_BLOCK PROGRAM Main VAR x : INT; f1 : F; END_VAR f1(x := x); END_PROGRAM",
    /cannot take the in-out/,
  ],
];

describe("an address as an initial value", () => {
  for (const w of WRITERS) {
    it(`alone, as a member and as an element (${w})`, () => {
      expect(runIn(w, SOURCE, Object.keys(WANTED))).toEqual(
        Object.values(WANTED),
      );
    });
    for (const [title, source, error] of REFUSED)
      it(`refused: ${title} (${w})`, () => {
        const errors = errorsOf(`${TYPES}\n${source}`, w);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatch(error);
      });
  }
});
