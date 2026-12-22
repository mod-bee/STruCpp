// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/**
 * Move a program's VAR_GLOBAL sections (IEC 61131-3 Table 47, features 8a and
 * 8b) to the project's global variables.
 *
 * IEC 61131-3 lists VAR_GLOBAL and VAR_GLOBAL CONSTANT within a PROGRAM
 * (Table 47) but leaves them out of its grammar (Prog_Decl, Annex A). Such a
 * variable is the program's own, and the elements the program contains reach
 * it through VAR_EXTERNAL (6.5.2.2, Figure 8), so each instance of the program
 * has its own. CODESYS ("Variable: VAR_GLOBAL") declares global variables "in
 * global variable lists or in the declaration part of programming objects",
 * "recognized within the entire project": one variable.
 *
 * The two agree when the program is instantiated once, as a CODESYS program
 * always is: then it is one project-wide global, used in the program and
 * elsewhere as any other (directly, or through VAR_EXTERNAL). A program
 * instantiated more than once is refused, as a located variable in one is
 * (analyzer, Rule 1b): one variable for several instances would silently not
 * be what IEC 61131-3 has. A name the program declares in another section too
 * is refused, as any name declared twice in one POU.
 */

import type { CompilationUnit, VarBlock } from "./ast.js";
import type { CompileError, SourceSpan } from "../types.js";

export function lowerProgramGlobals(ast: CompilationUnit): CompileError[] {
  const errors: CompileError[] = [];
  const fail = (span: SourceSpan, message: string): void => {
    errors.push({
      message,
      line: span.startLine,
      column: span.startCol,
      severity: "error",
      ...(span.file ? { file: span.file } : {}),
    });
  };

  const instances = new Map<string, string[]>();
  for (const config of ast.configurations) {
    for (const resource of config.resources) {
      for (const instance of resource.programInstances) {
        const key = instance.programType.toUpperCase();
        instances.set(key, [
          ...(instances.get(key) ?? []),
          instance.instanceName,
        ]);
      }
    }
  }

  for (const program of ast.programs) {
    const globals = program.varBlocks.filter(
      (b) => b.blockType === "VAR_GLOBAL",
    );
    if (globals.length === 0) continue;
    program.varBlocks = program.varBlocks.filter(
      (b) => b.blockType !== "VAR_GLOBAL",
    );

    const names = instances.get(program.name.toUpperCase()) ?? [];
    if (names.length > 1) {
      for (const block of globals) {
        fail(
          block.sourceSpan,
          `VAR_GLOBAL in PROGRAM '${program.name}' is one variable for the whole project, as CODESYS has it, ` +
            `but the program runs as ${names.join(", ")} and IEC 61131-3 gives each instance its own (6.5.2.2). ` +
            `Declare it in a global variable list, or run '${program.name}' once.`,
        );
      }
      continue;
    }

    const own = new Set<string>();
    for (const block of program.varBlocks) {
      for (const decl of block.declarations) {
        for (const name of decl.names) own.add(name.toUpperCase());
      }
    }
    for (const block of globals) {
      for (const decl of block.declarations) {
        for (const name of decl.names) {
          if (own.has(name.toUpperCase())) {
            fail(
              decl.sourceSpan,
              `'${name}' is declared twice in PROGRAM '${program.name}': in VAR_GLOBAL and in another section`,
            );
          }
        }
      }
      // In the program's namespace, with its USING directives.
      const moved: VarBlock = { ...block, programGlobalOf: program.name };
      if (moved.namespace === undefined && program.namespace !== undefined) {
        moved.namespace = program.namespace;
      }
      if (moved.usings === undefined && program.usings !== undefined) {
        moved.usings = program.usings;
      }
      if (moved.internalTo === undefined && program.internalTo !== undefined) {
        moved.internalTo = program.internalTo;
      }
      ast.globalVarBlocks.push(moved);
    }
  }
  return errors;
}
