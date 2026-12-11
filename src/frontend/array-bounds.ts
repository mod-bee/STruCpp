// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * Array bounds are integer constants (IEC 61131-3 6.4.4.5.1). The AST builder
 * replaces the constants they name by their values; what is left is reported.
 */

import type {
  ASTNode,
  CompilationUnit,
  Expression,
  TypeReference,
  VarBlock,
} from "./ast.js";
import type { CompileError } from "../types.js";

function isConstant(bound: Expression | undefined): boolean {
  if (bound === undefined) return false;
  switch (bound.kind) {
    case "LiteralExpression":
      return true;
    case "ParenthesizedExpression":
      return isConstant(bound.expression);
    case "UnaryExpression":
      return isConstant(bound.operand);
    case "BinaryExpression":
      return isConstant(bound.left) && isConstant(bound.right);
    default:
      return false;
  }
}

/** Report every array whose bounds have no constant integer value. */
export function checkArrayBounds(ast: CompilationUnit): CompileError[] {
  const errors: CompileError[] = [];
  const report = (node: ASTNode): void => {
    const { startLine, startCol, file } = node.sourceSpan;
    errors.push({
      message: "An array bound must be an integer constant",
      line: startLine,
      column: startCol,
      severity: "error",
      ...(file ? { file } : {}),
    });
  };
  const checkReference = (type: TypeReference): void => {
    if (type.name.startsWith("__INLINE_ARRAY_") && !type.arrayDimensions) {
      report(type);
    }
  };
  const checkBlocks = (blocks: VarBlock[]): void => {
    for (const block of blocks) {
      for (const decl of block.declarations) checkReference(decl.type);
    }
  };

  for (const { definition } of ast.types) {
    if (definition.kind === "TypeReference") checkReference(definition);
    if (definition.kind === "StructDefinition") {
      for (const field of definition.fields) checkReference(field.type);
    }
    if (definition.kind === "ArrayDefinition") {
      for (const dim of definition.dimensions) {
        if (dim.isVariableLength) continue;
        if (!isConstant(dim.start) || !isConstant(dim.end)) report(dim);
      }
    }
  }
  checkBlocks(ast.globalVarBlocks);
  for (const config of ast.configurations) checkBlocks(config.varBlocks);
  for (const pou of [...ast.programs, ...ast.functions]) {
    checkBlocks(pou.varBlocks);
  }
  for (const fb of ast.functionBlocks) {
    checkBlocks(fb.varBlocks);
    for (const method of fb.methods) checkBlocks(method.varBlocks);
  }
  return errors;
}
