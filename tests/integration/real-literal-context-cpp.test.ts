// SPDX-License-Identifier: GPL-3.0-or-later WITH STruCpp-runtime-exception
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * An untyped real literal is ANY_REAL and takes the type the whole expression needs (IEC 61131-3 Ed.3 6.3.2, 6.6.1.7);
 * where nothing decides it, it is an LREAL (CODESYS). An integer variable beside it does not make it a REAL.
 */

import { describe, expect, it } from "vitest";
import { WRITERS, runIn } from "./two-writers.js";

const SOURCE = `
FUNCTION Half : LREAL VAR_INPUT v : LREAL; END_VAR Half := v / LREAL#2.0; END_FUNCTION
PROGRAM Main
VAR
  turn, sum, prod, whole, more, power, arg, sine, conv, single, singled, mixed : BOOL;
  x : LREAL := 1000.0; way : LREAL; r : REAL := 3.0; r2 : REAL;
  d : DINT := 7; i : INT := 3; t : DINT := 1;
END_VAR
  way := x - LREAL_TO_DINT(x / (360.0 * 3 / 7)) * (360.0 * 3 / 7);
  turn := ABS(way - (x - LREAL#6.0 * (LREAL#1080.0 / LREAL#7.0))) < LREAL#1.0E-9;
  way := x + d * 0.1;
  sum := ABS(way - LREAL#1000.7) < LREAL#1.0E-9;
  way := d * 0.1;
  prod := ABS(way - LREAL#0.7) < LREAL#1.0E-12;
  way := (0.1 + i) * d;
  whole := ABS(way - LREAL#21.7) < LREAL#1.0E-12;
  more := i * 0.1 > LREAL#0.3 - LREAL#1.0E-12 AND i * 0.1 < 0.3000000001;
  way := i ** 0.5;
  power := ABS(way * way - LREAL#3.0) < LREAL#1.0E-12;
  way := Half(i * 0.1);
  arg := ABS(way - LREAL#0.15) < LREAL#1.0E-12;
  way := SIN(t * 0.1);
  sine := ABS(way - SIN(LREAL#0.1)) < LREAL#1.0E-12;
  conv := DINT_TO_LREAL(d) * 0.1 = LREAL#7.0 * LREAL#0.1;
  // beside a REAL, and where a REAL is wanted, it stays a REAL
  way := r * 0.1;
  single := way = REAL_TO_LREAL(r * REAL#0.1) AND way <> LREAL#3.0 * LREAL#0.1;
  r2 := r - i * 0.1;
  singled := r2 = r - DINT_TO_REAL(3) * REAL#0.1;
  way := x + r * 0.1;
  mixed := way = x + REAL_TO_LREAL(r * REAL#0.1);
END_PROGRAM`;

const NAMES =
  "turn sum prod whole more power arg sine conv single singled mixed".split(
    " ",
  );

describe("the type of an untyped real literal", () => {
  for (const w of WRITERS)
    it(`is what the expression needs (${w})`, () => {
      const got = runIn(w, SOURCE, NAMES);
      expect(NAMES.filter((_, k) => got[k] !== 1)).toEqual([]);
    });
});
