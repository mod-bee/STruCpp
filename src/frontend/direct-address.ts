// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * Directly represented variables (IEC 61131-3 6.5.5, Table 16), as the
 * front end names them.
 */

/**
 * The location with its size letter written out: `%I1.0` and `%IX1.0` are the
 * same bit (Table 16, 4a/4b). A bit written with one level, `%IX9` or `%I9`
 * (Table 16, 9: simple addressing), is that bit of the area counted from its
 * first byte, so the byte and the bit within it: `%IX1.1`. Undefined for
 * anything that is not one.
 */
export function normaliseDirectAddress(
  address: string,
): { text: string; size: string } | undefined {
  const m = /^%([IQM])([XBWDL]?)(\d+(?:\.\d+)*)$/i.exec(address);
  if (!m) return undefined;
  const size = (m[2] || "X").toUpperCase();
  let place = m[3]!;
  if (size === "X" && !place.includes(".")) {
    const bit = BigInt(place);
    place = `${bit / 8n}.${bit % 8n}`;
  }
  return { text: `%${m[1]!.toUpperCase()}${size}${place}`, size };
}

/**
 * The name of the variable a direct variable stands for: `__DIRECT_QX0_0` for
 * `%QX0.0`, the name a body's `%QX0.0` and an `AT %QX0.0 : ...` declaration
 * without a name share.
 */
export function directAddressName(normalised: string): string {
  return `__DIRECT_${normalised.slice(1).replace(/\./g, "_")}`;
}
