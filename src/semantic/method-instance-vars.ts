// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/**
 * VAR_INST of a method (CODESYS "Variable: VAR_INST"): "not saved in a method
 * stack, but in the stack of the function block instance ... it functions like
 * other variables of the function block instance, and is not reinitialized each
 * time the method is called". So it is made one, `__METHOD__NAME`, once the
 * checks are done: its initial value, a block instance in it, RETAIN and an
 * online change are then those of any variable of the block.
 */

import { walkAST } from "../ast-utils.js";
import type {
  CompilationUnit,
  Expression,
  ForStatement,
  FunctionBlockDeclaration,
  FunctionCallExpression,
  MethodDeclaration,
  VarBlock,
  VariableExpression,
} from "../frontend/ast.js";
import {
  toProjectVarDeclaration,
  type ProjectModel,
} from "../project-model.js";
import { fbLineage } from "./fb-lifecycle.js";

/**
 * An initial value moved out of the POU it stands in: the constants of
 * `blocks` it names, by their own initial values.
 */
export function withConstants(
  value: Expression,
  blocks: readonly VarBlock[],
): Expression {
  const constants = new Map<string, Expression>();
  for (const b of blocks)
    if (b.isConstant)
      for (const d of b.declarations)
        if (d.initialValue)
          for (const n of d.names)
            if (!constants.has(n.toUpperCase()))
              constants.set(n.toUpperCase(), d.initialValue);
  if (constants.size === 0) return value;
  const replaced = (n: unknown): unknown => {
    if (Array.isArray(n)) return n.map(replaced);
    if (typeof n !== "object" || n === null) return n;
    const v = n as VariableExpression;
    if (
      v.kind === "VariableExpression" &&
      v.subscripts.length === 0 &&
      v.fieldAccess.length === 0 &&
      !v.isDereference
    ) {
      const c = constants.get(v.name.toUpperCase());
      if (c)
        return { ...(replaced(c) as Expression), sourceSpan: v.sourceSpan };
    }
    return Object.fromEntries(
      Object.entries(n).map(([k, x]) => [
        k,
        k === "sourceSpan" || k === "resolvedType" ? x : replaced(x),
      ]),
    );
  };
  return replaced(value) as Expression;
}

/** The names a method declares under VAR_INST. */
function instNames(m: MethodDeclaration): string[] {
  return m.varBlocks
    .filter((b) => b.blockType === "VAR_INST")
    .flatMap((b) => b.declarations.flatMap((d) => d.names));
}

export function lowerMethodInstanceVars(
  ast: CompilationUnit,
  model?: ProjectModel,
): void {
  // the names first: a derived block's method may have a variable the base's method of that name has too
  const named = new Map<MethodDeclaration, Map<string, string>>();
  for (const fb of ast.functionBlocks) {
    const bases = fbLineage(ast, fb.name).slice(1);
    for (const m of fb.methods) {
      const names = instNames(m);
      if (names.length === 0) continue;
      const hides = (name: string): boolean =>
        bases.some((b) =>
          b.methods.some(
            (q) =>
              q.name.toUpperCase() === m.name.toUpperCase() &&
              instNames(q).some((n) => n.toUpperCase() === name.toUpperCase()),
          ),
        );
      named.set(
        m,
        new Map(
          names.map((n) => [
            n.toUpperCase(),
            `${hides(n) ? `__${fb.name}` : ""}__${m.name}__${n}`,
          ]),
        ),
      );
    }
  }
  for (const fb of ast.functionBlocks)
    for (const m of fb.methods) {
      const names = named.get(m);
      if (!names) continue;
      const moved = hoist(fb, m, names);
      if (!fb.ofProgram) continue;
      // a program's: its own variables, which both outputs take from it
      const name = fb.name.toUpperCase();
      ast.programs
        .find((p) => p.name.toUpperCase() === name)
        ?.varBlocks.push(...moved);
      const vars = model?.programs.get(name)?.varDeclarations;
      for (const b of moved)
        for (const d of b.declarations)
          for (const n of d.names) vars?.push(toProjectVarDeclaration(n, d, b));
    }
}

function hoist(
  fb: FunctionBlockDeclaration,
  m: MethodDeclaration,
  names: Map<string, string>,
): VarBlock[] {
  const moved: VarBlock[] = [];
  for (const block of m.varBlocks) {
    if (block.blockType !== "VAR_INST") continue;
    moved.push({
      ...block,
      blockType: "VAR",
      access: "PRIVATE",
      declarations: block.declarations.flatMap((d) =>
        d.names.map((n, i) => {
          const name = names.get(n.toUpperCase())!;
          const shown = `${m.declaredName ?? m.name}.${d.declaredNames?.[i] ?? n}`;
          return {
            ...d,
            names: [name],
            declaredNames: [
              name.startsWith(`__${m.name}__`)
                ? shown
                : `${fb.declaredName ?? fb.name}.${shown}`,
            ],
            ...(d.initialValue && {
              initialValue: withConstants(d.initialValue, m.varBlocks),
            }),
            ofMethod: true as const,
          };
        }),
      ),
    });
  }
  m.varBlocks = m.varBlocks.filter((b) => b.blockType !== "VAR_INST");
  fb.varBlocks.push(...moved);

  const to = (name: string): string => names.get(name.toUpperCase()) ?? name;
  for (const root of [...m.varBlocks, ...m.body])
    walkAST(root, (n) => {
      if (n.kind === "VariableExpression") {
        const v = n as VariableExpression;
        v.name = to(v.name);
      } else if (n.kind === "FunctionCallExpression") {
        const c = n as FunctionCallExpression;
        c.functionName = to(c.functionName);
      } else if (n.kind === "ForStatement") {
        const f = n as ForStatement;
        f.controlVariable = to(f.controlVariable);
      }
    });
  return moved;
}
