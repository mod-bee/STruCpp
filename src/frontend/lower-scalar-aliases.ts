// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * A variable of `TYPE Temp : REAL := 21.5` or `TYPE Level : INT(0..100)` is a
 * variable of the base type (IEC 61131-3 6.4.4.3, 6.4.4.4). Run after the
 * analysis, which needs the declared names: every reference to such a type
 * becomes one to its base, so that storage, forcing and the debug table treat
 * the variable like any other REAL or INT.
 */

import type { CompilationUnit, TypeReference } from "./ast.js";
import type { ProjectModel } from "../project-model.js";
import { isElementaryType } from "../semantic/type-registry.js";

interface Scalar {
  name: string;
  maxLength?: number | string;
}

/** An alias a linked library declares. */
export interface ExternalAlias {
  name: string;
  baseType: string;
}

const isPlain = (t: TypeReference): boolean =>
  t.referenceKind === "none" && !t.arrayDimensions && !t.name.startsWith("__");

/** What the AST's and the project model's declarations have in common. */
type Shape = Pick<
  TypeReference,
  "name" | "maxLength" | "elementTypeName" | "elementMaxLength"
>;

/**
 * Replace references to scalar aliases and subranges by their base type, in
 * place, in the AST and in the declarations the project model copied from it.
 */
export function lowerScalarAliases(
  ast: CompilationUnit,
  external: ExternalAlias[] = [],
  model?: ProjectModel,
): void {
  const direct = new Map<string, Scalar>();
  for (const { name, baseType } of external) {
    direct.set(name.toUpperCase(), { name: baseType.toUpperCase() });
  }
  const enums = new Set<string>();
  for (const { name, definition } of ast.types) {
    const key = name.toUpperCase();
    if (definition.kind === "EnumDefinition") enums.add(key);
    const base =
      definition.kind === "SubrangeDefinition"
        ? definition.baseType
        : definition.kind === "TypeReference" && isPlain(definition)
          ? definition
          : undefined;
    if (!base) continue;
    direct.set(key, {
      name: base.name.toUpperCase(),
      ...(base.maxLength !== undefined ? { maxLength: base.maxLength } : {}),
    });
  }
  if (direct.size === 0) return;

  /** The elementary type or enumeration at the end of an alias chain. */
  const scalarOf = (name: string): Scalar | undefined => {
    let found = direct.get(name.toUpperCase());
    for (const seen = new Set<string>(); found !== undefined; ) {
      if (isElementaryType(found.name) || enums.has(found.name)) return found;
      if (seen.has(found.name)) return undefined;
      seen.add(found.name);
      found = direct.get(found.name);
    }
    return undefined;
  };

  const lower = (ref: Shape): void => {
    const own = scalarOf(ref.name);
    if (own) {
      ref.name = own.name;
      if (own.maxLength !== undefined) ref.maxLength = own.maxLength;
    }
    const element = ref.elementTypeName && scalarOf(ref.elementTypeName);
    if (element) {
      const { elementTypeName } = ref;
      if (ref.name.endsWith(`_${elementTypeName}`)) {
        ref.name = `${ref.name.slice(0, -elementTypeName!.length)}${element.name}`;
      }
      ref.elementTypeName = element.name;
      if (typeof element.maxLength === "number") {
        ref.elementMaxLength = element.maxLength;
      }
    }
    const view = /^(__VLA_\d+D_)(.+)$/.exec(ref.name);
    const viewed = view && scalarOf(view[2]!);
    if (viewed) ref.name = `${view[1]}${viewed.name}`;
  };

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (node === null || typeof node !== "object") return;
    if ((node as { kind?: unknown }).kind === "TypeReference") {
      lower(node as TypeReference);
    }
    for (const [key, value] of Object.entries(node)) {
      if (key !== "parent" && key !== "sourceSpan" && key !== "resolvedType") {
        visit(value);
      }
    }
  };
  // The alias declarations themselves keep their definition.
  for (const { definition } of ast.types) {
    if (definition.kind === "StructDefinition") visit(definition.fields);
    if (definition.kind === "ArrayDefinition") visit(definition.elementType);
  }
  visit([
    ast.programs,
    ast.functions,
    ast.functionBlocks,
    ast.interfaces,
    ast.configurations,
    ast.globalVarBlocks,
  ]);

  if (!model) return;
  const declarations = [
    ...[...model.programs.values()].flatMap((p) => [
      ...p.varDeclarations,
      ...p.varExternal,
    ]),
    ...model.configurations.flatMap((c) => c.globalVars),
    ...[...model.functions.values()].flatMap((f) => f.parameters),
    ...[...model.functionBlocks.values()].flatMap((fb) => [
      ...fb.inputs,
      ...fb.outputs,
      ...fb.inouts,
      ...fb.locals,
    ]),
  ];
  for (const decl of declarations) {
    const shape: Shape = { ...decl, name: decl.typeName };
    lower(shape);
    decl.typeName = shape.name;
    if (shape.maxLength !== undefined) decl.maxLength = shape.maxLength;
    if (shape.elementTypeName !== undefined) {
      decl.elementTypeName = shape.elementTypeName;
    }
    if (shape.elementMaxLength !== undefined) {
      decl.elementMaxLength = shape.elementMaxLength;
    }
  }
}
