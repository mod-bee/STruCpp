// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/**
 * Methods and properties of a PROGRAM (CODESYS "Object: Method", "Object:
 * Property": "below a program or a function block"). They work on the program's
 * variables as a block's do on its instance's, so they are the members of a
 * function block of the program's name (`ofProgram`), which every check and
 * both outputs then treat as any block's. Its variables are copies of the
 * program's, there to be found: an error about one is the program's.
 */

import { walkAST } from "../ast-utils.js";
import type { CompileError } from "../types.js";
import type {
  CompilationUnit,
  FunctionCallExpression,
  ProgramDeclaration,
  VarBlock,
  VariableExpression,
} from "./ast.js";

/** The end of the file name of a copied declaration: its errors are reported at the program's own. */
const COPY = "\0";

export function lowerProgramMembers(ast: CompilationUnit): CompileError[] {
  const errors: CompileError[] = [];
  const instances = ast.configurations.flatMap((c) =>
    c.resources.flatMap((r) => r.programInstances),
  );
  for (const p of ast.programs) {
    const { methods = [], properties = [] } = p;
    if (methods.length === 0 && properties.length === 0) continue;
    const names = instances
      .filter((i) => i.programType.toUpperCase() === p.name.toUpperCase())
      .map((i) => i.instanceName);
    if (names.length > 1) {
      const at = (methods[0] ?? properties[0])!.sourceSpan;
      errors.push({
        message:
          `PROGRAM '${p.declaredName ?? p.name}' has methods or properties, which are called by the program's name, ` +
          `but it runs as ${names.join(", ")}: run it once, or make it a FUNCTION_BLOCK`,
        line: at.startLine,
        column: at.startCol,
        severity: "error",
        ...(at.file ? { file: at.file } : {}),
      });
    }
    delete p.methods;
    delete p.properties;
    const varBlocks: VarBlock[] = structuredClone(p.varBlocks);
    const mark = (n: unknown): void => {
      if (typeof n !== "object" || n === null) return;
      const { sourceSpan } = n as { sourceSpan?: { file?: string } };
      if (sourceSpan) sourceSpan.file = `${sourceSpan.file ?? ""}${COPY}`;
      for (const [k, v] of Object.entries(n)) if (k !== "sourceSpan") mark(v);
    };
    mark(varBlocks);
    qualifyOwnMembers(
      p,
      methods.map((m) => m.name),
      properties.map((q) => q.name),
    );
    ast.functionBlocks.push({
      kind: "FunctionBlockDeclaration",
      sourceSpan: p.sourceSpan,
      name: p.name,
      ...(p.declaredName !== undefined && { declaredName: p.declaredName }),
      ofProgram: true,
      isAbstract: false,
      isFinal: true,
      varBlocks,
      methods,
      properties,
      body: [],
    });
  }
  return errors;
}

/** In the program's body its own `M(x)` and `P` are `Prg.M(x)` and `Prg.P`, as anywhere else. */
function qualifyOwnMembers(
  p: ProgramDeclaration,
  methods: string[],
  properties: string[],
): void {
  const isIn = (names: string[], n: string): boolean =>
    names.some((x) => x.toUpperCase() === n.toUpperCase());
  for (const s of p.body)
    walkAST(s, (n) => {
      if (n.kind === "FunctionCallExpression") {
        const c = n as FunctionCallExpression;
        if (c.instance !== undefined || !isIn(methods, c.functionName)) return;
        c.functionName = `${p.name}.${c.functionName}`;
      } else if (n.kind === "VariableExpression") {
        const v = n as VariableExpression;
        if (!isIn(properties, v.name)) return;
        v.accessChain = [
          { kind: "field", name: v.name },
          ...(v.accessChain ??
            v.fieldAccess.map((name) => ({ kind: "field" as const, name }))),
        ];
        v.fieldAccess = [v.name, ...v.fieldAccess];
        v.name = p.name;
      }
    });
}

/** Whether a declaration is the copy of a program's. */
export const isCopy = (n: { sourceSpan: { file?: string } }): boolean =>
  n.sourceSpan.file?.endsWith(COPY) === true;

/** Without the messages about a program's copied declarations. */
export function withoutCopies<T extends { file?: string }>(errors: T[]): T[] {
  return errors.filter((e) => e.file?.endsWith(COPY) !== true);
}
