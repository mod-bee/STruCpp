// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * Directly represented variables in bodies (IEC 61131-3 6.5.5, Table 16):
 * "The use of directly represented variables is permitted in the body of
 * functions, function blocks, programs, methods" (deprecated, but standard).
 * `%QX0.0 := %IX0.1;` reads and writes the location itself.
 *
 * Each address written in a body becomes a reference to a located global of
 * the type its size gives (Table 16: X or none BOOL, B BYTE, W WORD, D DWORD,
 * L LWORD), so the analysis and both back ends treat it as the declared
 * located variable it stands for: one hidden `VAR_GLOBAL __DIRECT_QX0_0 AT
 * %QX0.0 : BOOL;` per address. A located variable declared at the same
 * address with a type of that size (a global, or one of the POU itself) is the
 * same memory and is used instead, so no second variable claims it.
 *
 * STruC++'s own C++ back end binds located variables of a CONFIGURATION's
 * VAR_GLOBAL and of POUs to the host's I/O, not top-level ones; with a
 * configuration and no external code generator the hidden globals go into the
 * configuration, and each POU that uses one (or a configuration global it
 * stands for) gets the VAR_EXTERNAL IEC 61131-3 requires for it.
 */

import type {
  CompilationUnit,
  VarBlock,
  VarDeclaration,
  VariableExpression,
} from "./ast.js";
import { createDefaultSourceSpan } from "./ast.js";
import { walkAST } from "../ast-utils.js";
import type { CompileError } from "../types.js";
import { directAddressName, normaliseDirectAddress } from "./direct-address.js";

const SIZE_TYPE: Record<string, string> = {
  X: "BOOL",
  B: "BYTE",
  W: "WORD",
  D: "DWORD",
  L: "LWORD",
};

/** Types that occupy exactly a size's width, for reusing a declared located variable. */
const SAME_WIDTH: Record<string, string[]> = {
  X: ["BOOL"],
  B: ["BYTE", "SINT", "USINT", "CHAR"],
  W: ["WORD", "INT", "UINT", "WCHAR"],
  D: ["DWORD", "DINT", "UDINT", "REAL"],
  L: ["LWORD", "LINT", "ULINT", "LREAL"],
};

const normalise = normaliseDirectAddress;
const hiddenName = directAddressName;

export function lowerDirectAddresses(
  ast: CompilationUnit,
  externalCodegen: boolean,
): CompileError[] {
  const errors: CompileError[] = [];
  const inConfiguration = !externalCodegen && ast.configurations.length > 0;
  // Declared located variables that a direct address may stand for.
  const declaredAt = (blocks: VarBlock[]): Map<string, VarDeclaration> => {
    const found = new Map<string, VarDeclaration>();
    for (const block of blocks)
      for (const d of block.declarations) {
        if (d.addressKind !== "direct" || !d.address) continue;
        const loc = normalise(d.address);
        const typeName = d.type.name.toUpperCase();
        if (loc && d.anonymousAt) {
          found.set(loc.text, d);
          continue;
        }
        if (
          !loc ||
          d.type.arrayDimensions ||
          d.type.referenceKind !== "none" ||
          !SAME_WIDTH[loc.size]!.includes(typeName)
        )
          continue;
        if (!found.has(loc.text)) found.set(loc.text, d);
      }
    return found;
  };
  // IEC 61131-3 grammar: a global has a name (Global_Var_Spec); a located
  // declaration without one is a program's VAR (Loc_Var_Decl).
  for (const block of [
    ...ast.globalVarBlocks,
    ...ast.configurations.flatMap((c) => c.varBlocks),
  ])
    for (const d of block.declarations)
      if (d.anonymousAt)
        errors.push({
          message: `A global needs a name: 'AT ${d.address} : ${d.type.name};' without one declares a variable of a program's VAR (IEC 61131-3 Global_Var_Spec, Loc_Var_Decl)`,
          line: d.sourceSpan.startLine,
          column: d.sourceSpan.startCol,
          severity: "error",
          ...(d.sourceSpan.file ? { file: d.sourceSpan.file } : {}),
        } as CompileError);
  const topLevel = declaredAt(ast.globalVarBlocks);
  const configured = declaredAt(ast.configurations.flatMap((c) => c.varBlocks));
  const hidden = new Map<string, VarDeclaration>();

  /** Returns the configuration globals the bodies name, for their VAR_EXTERNAL. */
  const lower = (
    blocks: VarBlock[],
    roots: object[],
  ): Map<string, VarDeclaration> => {
    const locals = declaredAt(blocks);
    const external = new Map<string, VarDeclaration>();
    for (const root of roots)
      walkAST(root as never, (node) => {
        if (node.kind !== "VariableExpression") return;
        const expr = node as VariableExpression;
        if (!expr.name.startsWith("%")) return;
        const loc = normalise(expr.name);
        if (loc && expr.fieldAccess.length > 0) {
          errors.push({
            message: `Partial access shall not be used with a direct variable (IEC 61131-3 6.6.1.3): ${expr.name}.${expr.fieldAccess.join(".")}; declare a variable AT ${expr.name} and take the part of it`,
            line: expr.sourceSpan.startLine,
            column: expr.sourceSpan.startCol,
            severity: "error",
            ...(expr.sourceSpan.file ? { file: expr.sourceSpan.file } : {}),
          } as CompileError);
          // and named as the variable it is, so no second error says it is undeclared
        }
        if (!loc) {
          errors.push({
            message: expr.name.endsWith("*")
              ? `${expr.name} is a partly specified location (IEC 61131-3 6.5.5.4): it names no place until VAR_CONFIG gives a variable declared AT ${expr.name} one; use that variable`
              : `${expr.name} is not a direct address: %I, %Q or %M, a size X, B, W, D or L, and a number (IEC 61131-3 Table 16)`,
            line: expr.sourceSpan.startLine,
            column: expr.sourceSpan.startCol,
            severity: "error",
            ...(expr.sourceSpan.file ? { file: expr.sourceSpan.file } : {}),
          } as CompileError);
          return;
        }
        const local = locals.get(loc.text) ?? topLevel.get(loc.text);
        if (local) {
          expr.name = local.names[0]!;
          return;
        }
        let decl = configured.get(loc.text);
        if (!decl) {
          const name = hiddenName(loc.text);
          if (!hidden.has(name))
            hidden.set(name, {
              kind: "VarDeclaration",
              // where it is first written, so a message about the address points there
              sourceSpan: expr.sourceSpan,
              names: [name],
              type: {
                kind: "TypeReference",
                sourceSpan: createDefaultSourceSpan(),
                name: SIZE_TYPE[loc.size]!,
                isReference: false,
                referenceKind: "none",
              },
              address: loc.text,
              addressKind: "direct",
            });
          decl = hidden.get(name)!;
          if (!inConfiguration) {
            expr.name = name;
            return;
          }
        }
        expr.name = decl.names[0]!;
        external.set(expr.name, decl);
      });
    return external;
  };
  /** The VAR_EXTERNAL a POU needs for the configuration globals its bodies name. */
  const declareExternal = (
    blocks: VarBlock[],
    used: Map<string, VarDeclaration>,
  ): void => {
    const declared = new Set(
      blocks.flatMap((b) =>
        b.declarations.flatMap((d) => d.names.map((n) => n.toUpperCase())),
      ),
    );
    const missing = [...used.entries()].filter(
      ([n]) => !declared.has(n.toUpperCase()),
    );
    if (missing.length === 0) return;
    blocks.push({
      kind: "VarBlock",
      sourceSpan: createDefaultSourceSpan(),
      blockType: "VAR_EXTERNAL",
      isConstant: false,
      isRetain: false,
      isNonRetain: false,
      declarations: missing.map(([n, d]) => ({
        kind: "VarDeclaration",
        sourceSpan: createDefaultSourceSpan(),
        names: [n],
        type: d.type,
      })),
    } as VarBlock);
  };
  for (const prog of ast.programs)
    declareExternal(prog.varBlocks, lower(prog.varBlocks, prog.body));
  for (const func of ast.functions)
    declareExternal(func.varBlocks, lower(func.varBlocks, func.body));
  for (const fb of ast.functionBlocks) {
    const used = lower(fb.varBlocks, fb.body);
    for (const m of fb.methods)
      for (const [n, d] of lower([...fb.varBlocks, ...m.varBlocks], m.body))
        used.set(n, d);
    for (const p of fb.properties)
      for (const [n, d] of lower(fb.varBlocks, [
        ...(p.getter ?? []),
        ...(p.setter ?? []),
      ]))
        used.set(n, d);
    declareExternal(fb.varBlocks, used);
  }
  // a program instance's connection to a direct address (Table 62 8a, 9a):
  // the configuration reaches its globals itself
  if (inConfiguration)
    for (const c of ast.configurations)
      for (const r of c.resources)
        for (const i of r.programInstances)
          if (i.connections)
            lower(
              [],
              i.connections.map((x) => x.value),
            );
  // a task's SINGLE and INTERVAL: a Data_Source, which may be a direct
  // variable (IEC 61131-3 Annex A: Data_Source : Constant | Global_Var_Access
  // | Prog_Output_Access | Direct_Variable)
  for (const c of ast.configurations)
    for (const r of c.resources)
      for (const t of r.tasks)
        lower(
          [],
          [...t.properties.values()].filter(
            (x) => x.kind === "VariableExpression",
          ),
        );
  const block = (): VarBlock =>
    ({
      kind: "VarBlock",
      sourceSpan: createDefaultSourceSpan(),
      blockType: "VAR_GLOBAL",
      isConstant: false,
      isRetain: false,
      isNonRetain: false,
      declarations: [...hidden.values()],
    }) as VarBlock;
  if (hidden.size > 0 && inConfiguration)
    for (const c of ast.configurations) c.varBlocks.push(block());
  else if (hidden.size > 0)
    ast.globalVarBlocks.push({
      kind: "VarBlock",
      sourceSpan: createDefaultSourceSpan(),
      blockType: "VAR_GLOBAL",
      isConstant: false,
      isRetain: false,
      isNonRetain: false,
      declarations: [...hidden.values()],
    } as VarBlock);
  return errors;
}
