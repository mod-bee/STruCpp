// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * Shared utility functions for C++ code generation.
 */

import { exactIntegerLiteralValue } from "../literal-utils.js";

/** Name of the configuration object the runtime defines, which the debug table and instance paths reach. */
export const CONFIG_GLOBAL_NAME = "g_config";

/**
 * Convert an IEC 61131-3 based numeric string to a C++ literal string.
 * Handles 16#FF → 0xFF, 8#77 → 077, 2#1010 → 0b1010, and plain decimals.
 * Strips IEC underscore separators.
 */
export function iecBaseToCppLiteral(raw: string): string {
  const upper = raw.toUpperCase().replace(/_/g, "");
  if (upper.startsWith("16#")) return "0x" + upper.slice(3);
  if (upper.startsWith("8#")) return "0" + upper.slice(2);
  if (upper.startsWith("2#")) return "0b" + upper.slice(2);
  return raw.replace(/_/g, "");
}

/** Largest value a C++ *decimal* literal can name without a suffix. */
const CPP_SIGNED_LITERAL_MAX = 9223372036854775807n;

/**
 * Lower an IEC 61131-3 integer literal to a C++ integer literal.
 *
 * Based literals (16#FF, 8#77, 2#1010) keep their notation. Plain decimals are
 * re-emitted from the *exact* value rather than from the parsed `number`, which
 * matters twice over:
 *
 *   - `number` rounds above 2^53, so a LINT/ULINT initializer such as
 *     `9007199254740993` would silently become ...992, and `ULINT` bounds would
 *     round past the type's range into a literal g++ rejects outright.
 *   - passing the raw digits straight through instead would make a leading zero
 *     an octal prefix in C++ (`0010` → 8, `008` → a compile error), so the
 *     digits are normalized rather than copied.
 *
 * A value above `CPP_SIGNED_LITERAL_MAX` gets a `ULL` suffix: a C++ decimal
 * literal is only ever given a *signed* type (C++17 [lex.icon]/3), so without
 * it `18446744073709551615` names no type at all.
 *
 * `value` is the pre-parsed fallback for a literal whose raw text is not a
 * plain integer (synthesized nodes, for one).
 */
export function formatIntegerLiteral(rawValue: string, value: number): string {
  const upper = rawValue.toUpperCase().replace(/_/g, "");
  if (
    upper.startsWith("16#") ||
    upper.startsWith("8#") ||
    upper.startsWith("2#")
  ) {
    return iecBaseToCppLiteral(rawValue);
  }
  const exact = exactIntegerLiteralValue(rawValue);
  if (exact === undefined) return String(value);
  return exact > CPP_SIGNED_LITERAL_MAX ? `${exact}ULL` : exact.toString();
}

/**
 * Format an array type string from element type and dimension bounds.
 *
 * - 1D → `Array1D<E, start, end>`
 * - 2D → `Array2D<E, s1, e1, s2, e2>`
 * - 3D → `Array3D<E, s1, e1, s2, e2, s3, e3>`
 * - 4+ → nested `Array1D<Array1D<..., s, e>, s, e>`
 */
export function formatArrayType(
  elemCpp: string,
  dimensions: Array<{ start: number; end: number }>,
): string {
  if (dimensions.length === 1) {
    const dim = dimensions[0]!;
    return `Array1D<${elemCpp}, ${dim.start}, ${dim.end}>`;
  }
  if (dimensions.length === 2) {
    const d1 = dimensions[0]!;
    const d2 = dimensions[1]!;
    return `Array2D<${elemCpp}, ${d1.start}, ${d1.end}, ${d2.start}, ${d2.end}>`;
  }
  if (dimensions.length === 3) {
    const d1 = dimensions[0]!;
    const d2 = dimensions[1]!;
    const d3 = dimensions[2]!;
    return `Array3D<${elemCpp}, ${d1.start}, ${d1.end}, ${d2.start}, ${d2.end}, ${d3.start}, ${d3.end}>`;
  }
  // 4+ dimensions: nested Array1D (outermost first)
  let result = elemCpp;
  for (let i = dimensions.length - 1; i >= 0; i--) {
    const dim = dimensions[i]!;
    result = `Array1D<${result}, ${dim.start}, ${dim.end}>`;
  }
  return result;
}

/**
 * Append an unchecked element access for one full set of array indices,
 * matching the container {@link formatArrayType} picked for that rank.
 *
 * `Array1D` subscripts with `operator[]`; `Array2D` / `Array3D` take all indices
 * at once through `operator()`; 4+ dimensions are nested `Array1D`, so they
 * subscript once per dimension. Getting this wrong doesn't just read the wrong
 * element — `arr[i][j]` on an `Array2D` has no matching operator and fails to
 * compile.
 *
 * Unchecked (rather than `.at()`) because these accessors are `constexpr`, which
 * is what lets `&arr[i]` be a constant expression — required for the debug
 * pointer table's PROGMEM placement on AVR.
 */
export function formatArrayElementAccess(
  base: string,
  indices: number[],
): string {
  if (indices.length === 2 || indices.length === 3) {
    return `${base}(${indices.join(", ")})`;
  }
  return base + indices.map((i) => `[${i}]`).join("");
}

/**
 * Translate IEC 61131-3 `$`-escape sequences in a string literal's body to C++
 * escape sequences, and escape what C++ needs escaped.
 *
 * Handles the combinations of IEC 61131-3:2013 6.3.3, Table 7 (`$$`, `$'`,
 * `$"`, `$L`, `$N`, `$P`, `$R`, `$T`, either case), the doubled single quote,
 * and Table 6: `$hh` (feature 1g) and, in a WSTRING, `$hhhh` (feature 2h).
 * Backslash and double quote are escaped so the result is safe inside `"…"`.
 *
 * A `$hh` byte is written as a three-digit octal escape, which ends by itself.
 * A `$hhhh` code unit is a `\x` escape, which C++ reads for as long as hex
 * digits follow, so a hex digit right after one is written in octal too.
 *
 * Shared by the expression emitter and the type generator: a STRING literal has
 * to lower identically whether it appears in a statement, a variable
 * initialiser, or a STRUCT element default.
 */
export function translateIECString(inner: string, wide = false): string {
  let result = "";
  let afterHex = false;
  const octal = (code: number): string =>
    "\\" + code.toString(8).padStart(3, "0");
  const put = (text: string): void => {
    result += text;
    afterHex = false;
  };
  const putChar = (ch: string): void => {
    const code = ch.charCodeAt(0);
    // a STRING holds Windows-1252: a character outside ASCII as its byte
    if (!wide && code >= 0x80) put(octal(cp1252Byte(code)));
    else put(afterHex && /^[0-9A-Fa-f]$/.test(ch) ? octal(code) : ch);
  };
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "$" && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      switch (next.toUpperCase()) {
        case "N":
        case "L":
          put("\\n");
          i++;
          break;
        case "R":
          put("\\r");
          i++;
          break;
        case "T":
          put("\\t");
          i++;
          break;
        case "P":
          put("\\f");
          i++;
          break;
        case "$":
          putChar("$");
          i++;
          break;
        case "'":
          putChar("'");
          i++;
          break;
        case '"':
          put('\\"');
          i++;
          break;
        default: {
          const hex4 = inner.substring(i + 1, i + 5);
          const hex2 = inner.substring(i + 1, i + 3);
          if (wide && /^[0-9A-Fa-f]{4}$/.test(hex4)) {
            put("\\x" + hex4);
            afterHex = true;
            i += 4;
          } else if (/^[0-9A-Fa-f]{2}$/.test(hex2)) {
            put(octal(parseInt(hex2, 16)));
            i += 2;
          } else {
            // Unknown $-escape, pass through
            put("\\\\$");
          }
          break;
        }
      }
    } else if (ch === "'" && i + 1 < inner.length && inner[i + 1] === "'") {
      // ST doubled-quote → single quote
      putChar("'");
      i++;
    } else if (ch === "\\") {
      put("\\\\");
    } else if (ch === '"') {
      put('\\"');
    } else {
      putChar(ch);
    }
  }
  return result;
}

/** Windows-1252's characters of the bytes 0x80..0x9F (0 for the five it leaves out). */
const CP1252_HIGH = [
  0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030,
  0x0160, 0x2039, 0x0152, 0, 0x017d, 0, 0, 0x2018, 0x2019, 0x201c, 0x201d,
  0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0, 0x017e,
  0x0178,
];

/** A character as a STRING's byte (Windows-1252); '?' for one it lacks. */
export function cp1252Byte(code: number): number {
  if (code < 0x80 || (code >= 0xa0 && code <= 0xff)) return code;
  if (code < 0xa0) return CP1252_HIGH[code - 0x80] === 0 ? code : 0x3f;
  const i = CP1252_HIGH.indexOf(code);
  return i >= 0 ? 0x80 + i : 0x3f;
}

/**
 * The codes of a quoted STRING or WSTRING literal's characters, its `$`
 * escapes and doubled quotes decoded: bytes of Windows-1252 for a STRING,
 * UTF-16 code units for a WSTRING (IEC 61131-3 6.3.3).
 */
export function iecStringLiteralCodes(
  literal: string,
  wide: boolean,
): number[] {
  const quote = literal[0];
  const inner =
    (quote === "'" || quote === '"') && literal.endsWith(quote)
      ? literal.slice(1, -1)
      : literal;
  const codes: number[] = [];
  const named: Record<string, number> = {
    N: 10,
    L: 10,
    R: 13,
    T: 9,
    P: 12,
    $: 0x24,
    "'": 0x27,
    '"': 0x22,
  };
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "$" && i + 1 < inner.length) {
      const digits = wide ? 4 : 2;
      const hex = inner.substring(i + 1, i + 1 + digits);
      if (hex.length === digits && /^[0-9A-Fa-f]+$/.test(hex)) {
        codes.push(parseInt(hex, 16));
        i += digits;
        continue;
      }
      const code = named[inner[i + 1]!.toUpperCase()];
      if (code !== undefined) {
        codes.push(code);
        i++;
        continue;
      }
    } else if (ch === quote && inner[i + 1] === quote) {
      i++;
    }
    const c = ch.charCodeAt(0);
    codes.push(wide ? c : cp1252Byte(c));
  }
  return codes;
}

/**
 * Characters a quoted STRING or WSTRING literal holds once its `$` escapes and
 * doubled quotes are decoded. `$XX` is one character in a STRING and `$XXXX`
 * one in a WSTRING (IEC 61131-3 6.3.3).
 */
export function iecStringLiteralLength(literal: string, wide: boolean): number {
  const quote = literal[0];
  const inner =
    (quote === "'" || quote === '"') && literal.endsWith(quote)
      ? literal.slice(1, -1)
      : literal;
  const hexDigits = wide ? 4 : 2;
  let count = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "$" && i + 1 < inner.length) {
      const hex = inner.substring(i + 1, i + 1 + hexDigits);
      i +=
        hex.length === hexDigits && /^[0-9A-Fa-f]+$/.test(hex) ? hexDigits : 1;
    } else if (ch === quote && inner[i + 1] === quote) {
      i++;
    }
    count++;
  }
  return count;
}

/**
 * C++ abstract class of an INTERFACE. The interface's own name is the type of
 * a variable of it — a reference, `IEC_IFACE_REF<NAME__IFACE>` (IEC 61131-3
 * 6.6.6.2 b). `__` cannot occur in an IEC identifier, so it never collides.
 */
export function interfaceClassName(name: string): string {
  return `${name}__IFACE`;
}

/**
 * Interfaces ordered so each follows the ones it EXTENDS (a C++ base must be
 * complete). Unknown bases and cycles (6.6.6.6.2) are reported by the semantic
 * pass; here they only keep their source order.
 */
export function sortInterfacesByExtends<
  T extends { name: string; extends?: string[] },
>(interfaces: readonly T[]): T[] {
  const byName = new Map(interfaces.map((i) => [i.name.toUpperCase(), i]));
  const done = new Set<string>();
  const visiting = new Set<string>();
  const out: T[] = [];
  const visit = (iface: T): void => {
    const key = iface.name.toUpperCase();
    if (done.has(key) || visiting.has(key)) return;
    visiting.add(key);
    for (const base of iface.extends ?? []) {
      const b = byName.get(base.toUpperCase());
      if (b) visit(b);
    }
    visiting.delete(key);
    done.add(key);
    out.push(iface);
  };
  for (const iface of interfaces) visit(iface);
  return out;
}
