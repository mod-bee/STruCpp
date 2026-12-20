// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Autonomy / OpenPLC Project
/**
 * The form of an identifier, IEC 61131-3 6.1.2: "Multiple leading or multiple
 * embedded underlines are not allowed; for example, the character sequences
 * __LIM_SW5 and LIM__SW5 are not valid identifiers. Trailing underscores are
 * not allowed; for example, the character sequence LIM_SW5_ is not a valid
 * identifier." CODESYS agrees on the embedded ones ("Multiple consecutive
 * underscores are not permitted") and keeps names with two leading
 * underscores for itself ("The use of double underscores in the
 * implementation code is prevented automatically"): its operators and types
 * (__NEW, __ISVALIDREF, __SYSTEM, __XWORD), and their conversions
 * (DINT_TO___XWORD, __XWORD_TO_INT). So a name with two leading underscores is
 * a system name where it is used, and refused where it is declared
 * (declaration-names.ts); the embedded and trailing forms are refused
 * wherever they are written.
 */

import type { IToken } from "chevrotain";

/** CODESYS's pointer-sized types, which its conversion names embed after `_TO_`. */
const SYSTEM_TYPES = /(^|_TO_)__(XWORD|UXINT|XINT)(?=_TO_|$)/gi;

/** Why `image` is not an identifier's form, or undefined when it is. */
export function identifierFormError(image: string): string | undefined {
  const rest = image.replace(SYSTEM_TYPES, "$1X").replace(/^__/, "");
  if (rest.includes("__"))
    return `'${image}' is not an identifier: it has two underscores in a row (IEC 61131-3 6.1.2: "Multiple leading or multiple embedded underlines are not allowed"; CODESYS: "Multiple consecutive underscores are not permitted")`;
  if (image.length > 1 && image.endsWith("_"))
    return `'${image}' is not an identifier: it ends with an underscore (IEC 61131-3 6.1.2: "Trailing underscores are not allowed")`;
  return undefined;
}

/**
 * The names this front end gives what it generates: the variable of a direct
 * address (__DIRECT_QX0_0), hoisted inline types (__INLINE_ARRAY_INT,
 * __INLINE_SUBRANGE_MAIN_LEVEL), variable-length arrays (__VLA_1D_INT), the
 * accumulator of translated IL (__IL_ACC_BOOL, __IL_STATE).
 */
const FRONT_END_NAMES = /^__(DIRECT|INLINE|VLA|IL)_/i;

/** A name with two leading underscores that a program declares: the system's (6.1.2, CODESYS), not the program's. */
export function isSystemForm(image: string): boolean {
  return image.startsWith("__") && !FRONT_END_NAMES.test(image);
}

/** The identifiers of a source whose form IEC 61131-3 6.1.2 refuses, as parser errors (message and token). */
export function identifierErrors(
  tokens: readonly IToken[],
): { message: string; token: IToken }[] {
  const out: { message: string; token: IToken }[] = [];
  for (const t of tokens) {
    if (t.tokenType.name !== "Identifier") continue;
    const message = identifierFormError(t.image);
    if (message) out.push({ message, token: t });
  }
  return out;
}
