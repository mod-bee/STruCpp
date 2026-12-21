// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Autonomy / OpenPLC Project
/**
 * ST names that C++ keeps for itself, and the C++ names they are written as.
 *
 * IEC 61131-3 6.1.2 lets an identifier begin with one underscore (Table 2
 * feature 3: `_MAIN`, `_12V7`; CODESYS's step flags `S1._x` and `S1._t`), and
 * the C++ output writes every ST name upper case, so `_x` becomes `_X`: an
 * identifier that "begins with an underscore followed by an uppercase letter",
 * which C++ reserves "to the implementation for any use" ([lex.name]). The
 * implementations do use them: libstdc++'s `<new>` is guarded by the macro
 * `_NEW` (a member `_new : BOOL;` did not compile with g++), and newlib's and
 * picolibc's `<ctype.h>` (the ESP32 toolchains) define `_U`, `_N`, `_X`.
 *
 * Such a name is written `st_X`: no ST name is written with a lower-case
 * letter, so it cannot meet one, and the runtime has no name of that form.
 * The rename is made on the finished C++ text, token by token, so every
 * emitter (class definitions, bodies, the debug table, the test and REPL
 * mains, library chunks) agrees without each having to apply it. Only the
 * names the program and its libraries declare or use are renamed: an
 * `{external}` block's own C++ (`sysconf(_SC_PAGESIZE)`) keeps its names.
 * String and character literals, comments and preprocessor lines are left
 * as they are, so the debugger's paths and messages keep the ST names.
 * C++ written by hand against the generated header (a native block) names
 * such a member `st_X` as well.
 */

import type { CompilationUnit } from "../frontend/ast.js";
import { StdFunctionRegistry } from "../semantic/std-function-registry.js";
import { ELEMENTARY_TYPES } from "../semantic/type-utils.js";

/** An ST name or a dotted path of them, as AST and manifest strings hold them. */
const NAME_PATH = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;
/** An ST name C++ reserves once upper case: one underscore, then a letter. */
const RESERVED = /^_[A-Za-z]/;

/** The C++ name of a reserved ST name (upper case, as emitted). */
export const reservedNameCpp = (upperName: string): string => `st${upperName}`;

/**
 * The upper-case ST names among the strings of `roots` (an AST, symbol
 * tables, library manifests) that C++ reserves. Every string shaped like a
 * name or a dotted path counts; one that is not a name the output uses only
 * makes a rename that meets nothing.
 */
export function reservedStNames(...roots: unknown[]): Set<string> {
  const names = new Set<string>();
  const seen = new Set<object>();
  const visit = (v: unknown): void => {
    if (typeof v === "string") {
      if (v.length < 512 && v.includes("_") && NAME_PATH.test(v)) {
        for (const part of v.split(".")) {
          if (RESERVED.test(part)) names.add(part.toUpperCase());
        }
      }
      return;
    }
    if (v === null || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    if (v instanceof Map) {
      for (const [k, x] of v) {
        visit(k);
        visit(x);
      }
    } else if (v instanceof Set || Array.isArray(v)) {
      for (const x of v) visit(x);
    } else {
      for (const x of Object.values(v)) visit(x);
    }
  };
  for (const r of roots) visit(r);
  return names;
}

/**
 * The upper-case names of the globals the unit declares that are also the C++
 * name of a runtime function (`limit : INT` and LIMIT, `to_real` and TO_REAL,
 * `delete_str` and DELETE's DELETE_STR). IEC 61131-3 keeps variables and
 * functions apart; in C++ a global's storage shares the runtime's namespace,
 * where one name cannot be both. Such a global is written `st<NAME>`; the
 * calls of the function are written `strucpp::<NAME>` wherever a variable has
 * its name (CodeGenerator.runtimeFunction), and {@link renameReservedNames}
 * leaves those alone.
 */
export function globalsNamedAsRuntimeFunctions(
  ast: CompilationUnit | undefined,
): Set<string> {
  const names = new Set<string>();
  if (!ast) return names;
  const taken = new Set<string>(
    new StdFunctionRegistry().getAll().map((d) => d.cppName.toUpperCase()),
  );
  for (const type of Object.keys(ELEMENTARY_TYPES)) taken.add(`TO_${type}`);
  // (an AST built by hand, as some tests make, may leave the lists out)
  const blocks = [
    ...(ast.globalVarBlocks ?? []),
    ...(ast.configurations ?? []).flatMap((c) => c.varBlocks ?? []),
  ].filter((b) => b.blockType === "VAR_GLOBAL");
  for (const block of blocks) {
    for (const decl of block.declarations) {
      for (const name of decl.names) {
        if (taken.has(name.toUpperCase())) names.add(name.toUpperCase());
      }
    }
  }
  return names;
}

/**
 * C++ text with the tokens that are `names` written as {@link reservedNameCpp}.
 * The tokens that are `globals` ({@link globalsNamedAsRuntimeFunctions}) are
 * written the same way, except after `strucpp::`, where they are the function.
 * Comments, string and character literals (raw ones too) and preprocessor
 * lines are copied unchanged.
 */
export function renameReservedNames(
  cpp: string,
  names: ReadonlySet<string>,
  globals: ReadonlySet<string> = new Set(),
): string {
  if ((names.size === 0 && globals.size === 0) || cpp === "") return cpp;
  const TOKEN =
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|(?:u8|[uUL])?R"([^()\\\s"]{0,16})\([\s\S]*?\)\1"|(?:u8|[uUL])?"(?:[^"\\\n]|\\.)*"|(?:u8|[uUL])?'(?:[^'\\\n]|\\.)*'|^[ \t]*#(?:[^\n\\]|\\[\s\S])*|[A-Za-z_][A-Za-z0-9_]*|[0-9][A-Za-z0-9_.]*/gm;
  return cpp.replace(TOKEN, (token: string, _raw: unknown, at: number) =>
    names.has(token) ||
    (globals.has(token) && !cpp.startsWith("strucpp::", at - 9))
      ? reservedNameCpp(token)
      : token,
  );
}
