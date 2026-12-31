// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Autonomy / OpenPLC Project
/**
 * A block's own method called by its bare name inside the block: `M(...)` in
 * its body, its methods and its accessors. A method is declared within the
 * scope of its block (IEC 61131-3 Ed.3 6.6.5.4.1 rule 1, 6.6.7.2.3 rule 1), so
 * its name is nearer than that of a program, a type or a global variable, which
 * are elements of the global namespace (6.9.1); CODESYS finds "local methods"
 * before those too ("Shadowing Rules"). A function of that name is what `M()`
 * calls: 6.6.5.4.4 gives that spelling to it, and `THIS.M()` to the method.
 * The call is rewritten to `THIS.M(...)` here, or to `Prg.M(...)` in a method of
 * the program Prg, so the checks and the code generation treat both spellings
 * alike.
 */

import type {
  ASTNode,
  CompilationUnit,
  FunctionCallExpression,
  Statement,
} from "../frontend/ast.js";
import { walkAST } from "../ast-utils.js";
import { chainOf, varNames } from "./own-property-access.js";

function rewrite(
  roots: Statement[],
  methods: ReadonlySet<string>,
  shadowed: ReadonlySet<string>,
  owner: string,
): void {
  for (const root of roots) {
    walkAST(root as ASTNode, (node) => {
      if (node.kind !== "FunctionCallExpression") return;
      const call = node as FunctionCallExpression;
      if (call.instance !== undefined) return;
      const upper = call.functionName.toUpperCase();
      if (!methods.has(upper) || shadowed.has(upper)) return;
      call.functionName = `${owner}.${call.functionName}`;
    });
  }
}

/**
 * @param isFunction - Whether a function of this upper-case name can be called
 * here: one of the unit, of a library or of the standard.
 */
export function bindOwnMethodCalls(
  ast: CompilationUnit,
  isFunction: (upperName: string) => boolean,
): void {
  for (const fb of ast.functionBlocks) {
    const methods = new Set<string>();
    const members = new Set<string>();
    for (const block of chainOf(ast, fb)) {
      for (const m of block.methods) {
        const upper = m.name.toUpperCase();
        if (!isFunction(upper)) methods.add(upper);
      }
      varNames(block.varBlocks, members);
      for (const name of block.libraryVariables ?? []) members.add(name);
    }
    if (methods.size === 0) continue;

    // A program's members are called by its name: it has no THIS.
    const owner = fb.ofProgram ? fb.name : "THIS";
    rewrite(fb.body, methods, members, owner);
    for (const method of fb.methods) {
      const shadowed = new Set(members);
      varNames(method.varBlocks, shadowed);
      // Its own name is its result there: it calls itself through THIS.
      shadowed.add(method.name.toUpperCase());
      rewrite(method.body, methods, shadowed, owner);
    }
    for (const prop of fb.properties) {
      rewrite(prop.getter ?? [], methods, members, owner);
      rewrite(prop.setter ?? [], methods, members, owner);
    }
  }
}
