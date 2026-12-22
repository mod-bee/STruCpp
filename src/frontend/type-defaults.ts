// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ Type Default Propagation
 *
 * IEC 61131-3 Annex B.1.3.3 lets a TYPE declaration carry its own default
 * value — `initialized_simple_type_declaration`, `initialized_structure` and
 * `initialized_array_type_declaration`:
 *
 *   TYPE
 *     Setpoint : REAL := 25.0;
 *     Origin   : Point := (x := 0.0, y := 0.0);
 *     Light    : (RED, GREEN) := GREEN;
 *   END_TYPE
 *
 * Every declaration of such a type that does not supply its own initialiser
 * starts from the type's default. An enumerated type or a data type with
 * named values without one starts from the first element of its list
 * (6.4.4.2.2, 6.4.4.3.2); that matters when the first element has an explicit
 * value, since the C++ enumeration otherwise starts at zero. An array whose
 * element type has a default starts with every element at it, whether the
 * array is written inline (`ARRAY[1..3] OF E`) or is a TYPE of its own. Rather than teaching each of the many
 * declaration paths (globals, PROGRAM/FB/FUNCTION locals, struct fields …) about
 * type defaults, this single pass copies the default onto those declarations
 * right after the AST is built, so every downstream consumer — semantic
 * analysis, the project model, codegen — sees an ordinary initialiser.
 */

import type {
  ArrayDefinition,
  ArrayLiteralExpression,
  CompilationUnit,
  EnumDefinition,
  Expression,
  NamespaceScoped,
  TypeDeclaration,
  TypeReference,
  VarBlock,
  VarDeclaration,
  VariableExpression,
} from "./ast.js";
import { walkAST } from "../ast-utils.js";

/**
 * A declaration in a namespace, or with USING directives, before the
 * namespaces are lowered: its names are not resolved yet, and a TYPE of the
 * same name may sit in several namespaces (IEC 61131-3 6.9).
 */
function unresolved(node: NamespaceScoped): boolean {
  return (node.namespace?.length ?? 0) > 0 || (node.usings?.length ?? 0) > 0;
}

/** Guard against a cyclic alias chain (`TYPE A : B; B : A; END_TYPE`). */
const MAX_ALIAS_DEPTH = 32;

/**
 * Largest array filled with its element default, the same bound as an array
 * repetition `[N(value)]` (the initialiser is spelled out element by element).
 */
const MAX_FILLED_ELEMENTS = 65536;

/** The qualified enumerated value `type#member` (6.4.4.3: unambiguous). */
export function qualifiedEnumValue(
  typeName: string,
  member: string,
  sourceSpan: VariableExpression["sourceSpan"],
): VariableExpression {
  return {
    kind: "VariableExpression",
    sourceSpan,
    name: typeName,
    subscripts: [],
    fieldAccess: [member],
    accessChain: [{ kind: "field", name: member }],
    isDereference: false,
    typedLiteral: true,
  };
}

/**
 * The implicit default of an enumeration whose first element has an explicit
 * value: that element (IEC 61131-3 6.4.4.2.2, 6.4.4.3.2). Without an explicit
 * value the first element is the C++ enumeration's zero already.
 */
function firstElementDefault(td: TypeDeclaration): Expression | undefined {
  const def = td.definition as EnumDefinition;
  if (def.kind !== "EnumDefinition") return undefined;
  const first = def.members[0];
  if (first?.value === undefined) return undefined;
  // Implied, not written: no position, so nothing reads the member's own
  // declaration (`A := 5`) as the default's text.
  return qualifiedEnumValue(td.name, first.name, {
    ...first.sourceSpan,
    startLine: 0,
    endLine: 0,
  });
}

/** Element count of fixed numeric bounds, or undefined. */
function elementCount(
  dims: ReadonlyArray<{ start: number; end: number }>,
): number | undefined {
  let count = 1;
  for (const { start, end } of dims) {
    if (!Number.isInteger(start) || !Number.isInteger(end) || end < start) {
      return undefined;
    }
    count *= end - start + 1;
  }
  return count > 0 && count <= MAX_FILLED_ELEMENTS ? count : undefined;
}

/** Numeric bounds of a TYPE's array dimensions, when they are literals. */
function definitionBounds(
  def: ArrayDefinition,
): Array<{ start: number; end: number }> | undefined {
  const value = (e: Expression | undefined): number | undefined => {
    if (e?.kind === "LiteralExpression" && typeof e.value === "number") {
      return e.value;
    }
    if (
      e?.kind === "UnaryExpression" &&
      e.operator === "-" &&
      e.operand.kind === "LiteralExpression" &&
      typeof e.operand.value === "number"
    ) {
      return -e.operand.value;
    }
    return undefined;
  };
  const out: Array<{ start: number; end: number }> = [];
  for (const d of def.dimensions) {
    const start = value(d.start);
    const end = value(d.end);
    if (d.isVariableLength || start === undefined || end === undefined) {
      return undefined;
    }
    out.push({ start, end });
  }
  return out;
}

/** `count` copies of `element` as an array initialiser. */
function filled(element: Expression, count: number): ArrayLiteralExpression {
  return {
    kind: "ArrayLiteralExpression",
    sourceSpan: element.sourceSpan,
    elements: Array.from({ length: count }, () => element),
  };
}

/**
 * An enumeration's own default as a typed value (`E_State#Idle`), so it means
 * that type's member wherever it is copied: another enumeration may have a
 * member of the same name (`E_Bridge.Idle`), and a bare `Idle` is then
 * ambiguous. Any other default is returned as written.
 */
function qualifiedEnumDefault(td: TypeDeclaration): Expression | undefined {
  const value = td.defaultValue;
  if (
    td.definition.kind !== "EnumDefinition" ||
    value?.kind !== "VariableExpression" ||
    value.typedLiteral === true ||
    (value.accessChain?.length ?? 0) > 0 ||
    value.fieldAccess.length > 0
  ) {
    return value;
  }
  const member = td.definition.members.find(
    (m) => m.name.toUpperCase() === value.name.toUpperCase(),
  );
  if (member === undefined) return value;
  return {
    kind: "VariableExpression",
    sourceSpan: value.sourceSpan,
    name: td.name,
    subscripts: [],
    fieldAccess: [member.name],
    isDereference: false,
    accessChain: [{ kind: "field", name: member.name }],
    typedLiteral: true,
  };
}

/**
 * Copy TYPE-level default values onto every declaration of those types that
 * lacks its own initialiser. Mutates `unit` in place.
 *
 * `external` adds the defaults of types declared elsewhere — a library's,
 * from its manifest — by upper-case type name.
 *
 * Idempotent: a declaration that already has an initialiser is never touched,
 * so running the pass again (for instance on a merged multi-file unit) is safe.
 *
 * A subrange type without its own default starts at its lower limit.
 */
export function applyTypeDefaults(
  unit: CompilationUnit,
  external?: ReadonlyMap<string, Expression>,
): void {
  const defaults = new Map<string, Expression>(external ?? []);
  /** Alias target of each type, for chains like `Celsius : Setpoint;`. */
  const aliasTargets = new Map<string, string>();
  const arrayTypes: Array<[string, ArrayDefinition]> = [];

  for (const td of unit.types) {
    if (unresolved(td)) continue;
    const key = td.name.toUpperCase();
    const own = qualifiedEnumDefault(td) ?? firstElementDefault(td);
    if (own) defaults.set(key, own);
    // A subrange without its own default starts at its lower limit.
    else if (td.definition.kind === "SubrangeDefinition") {
      defaults.set(key, td.definition.lowerBound);
    }
    if (td.definition.kind === "TypeReference") {
      aliasTargets.set(key, td.definition.name.toUpperCase());
    } else if (td.definition.kind === "ArrayDefinition" && !own) {
      arrayTypes.push([key, td.definition]);
    }
  }
  // A derived structure type's own default leaves the members it does not
  // name at the type it is derived from (IEC 61131-3 6.4.4.9.2: "The default
  // initial value is the initial value of the data type the new data type is
  // derived from"), that type's own default included.
  const merged = new Set<string>();
  const mergeBase = (key: string, depth: number): void => {
    if (merged.has(key) || depth > MAX_ALIAS_DEPTH) return;
    merged.add(key);
    const target = aliasTargets.get(key);
    const own = defaults.get(key);
    if (target === undefined || own?.kind !== "StructInitializerExpression")
      return;
    mergeBase(target, depth + 1);
    const base = resolveDefault(target, defaults, aliasTargets);
    if (base && base !== own) mergeStructDefault(own, base);
  };
  for (const key of aliasTargets.keys()) mergeBase(key, 0);
  // An array TYPE without a default of its own: every element at the
  // element type's default. Repeated so an array of such an array resolves.
  for (let changed = true; changed; ) {
    changed = false;
    for (const [key, def] of arrayTypes) {
      if (defaults.has(key)) continue;
      const element = resolveDefault(
        def.elementType.name,
        defaults,
        aliasTargets,
      );
      const bounds = definitionBounds(def);
      const count = bounds && elementCount(bounds);
      if (element && count) {
        defaults.set(key, filled(element, count));
        changed = true;
      }
    }
  }
  if (defaults.size === 0) return;

  // An array's own initializer leaves its other elements, and those of an
  // empty repetition `n()`, at the element type's initial value (IEC 61131-3
  // 6.4.4.5.2), which may be a default of its own.
  const arrayDefs = new Map<string, ArrayDefinition>();
  for (const td of unit.types) {
    if (unresolved(td)) continue;
    if (td.definition.kind === "ArrayDefinition") {
      arrayDefs.set(td.name.toUpperCase(), td.definition);
    }
  }
  const complete = (
    value: Expression | undefined,
    elementType: string,
    count: number | undefined,
  ): void => {
    if (value?.kind !== "ArrayLiteralExpression") return;
    const element = resolveDefault(elementType, defaults, aliasTargets);
    if (!element) return;
    const els = value.elements;
    if (els.some((e) => e.kind === "ArrayLiteralExpression")) return;
    for (let i = 0; i < els.length; i++) {
      if (els[i]!.kind === "DefaultValueExpression") els[i] = element;
      else mergeStructDefault(els[i]!, element);
    }
    if (count !== undefined && els.length < count)
      value.sourceCount ??= els.length;
    while (count !== undefined && els.length < count) els.push(element);
  };
  for (const td of unit.types) {
    if (unresolved(td)) continue;
    if (td.definition.kind === "ArrayDefinition") {
      const bounds = definitionBounds(td.definition);
      complete(
        td.defaultValue,
        td.definition.elementType.name,
        bounds && elementCount(bounds),
      );
    }
  }

  walkAST(unit, (node): boolean => {
    // What sits in a namespace, or sees one through USING, waits for the pass
    // after the namespaces are lowered, when its type names are qualified.
    if (unresolved(node as NamespaceScoped)) return false;
    // VAR_EXTERNAL names a global declared elsewhere and VAR_IN_OUT is bound by
    // the caller; neither owns storage to initialise.
    if (node.kind === "VarBlock") {
      const block = node as VarBlock;
      return (
        block.blockType !== "VAR_EXTERNAL" && block.blockType !== "VAR_IN_OUT"
      );
    }
    if (node.kind !== "VarDeclaration") return true;

    const decl = node as VarDeclaration;
    if (
      decl.initialValue?.kind === "StructInitializerExpression" &&
      (!decl.type.referenceKind || decl.type.referenceKind === "none")
    ) {
      const own = resolveDefault(decl.type.name, defaults, aliasTargets);
      if (own) mergeStructDefault(decl.initialValue, own);
    }
    if (decl.initialValue?.kind === "ArrayLiteralExpression") {
      const { arrayDimensions, elementTypeName } = decl.type;
      const named = arrayDefs.get(decl.type.name.toUpperCase());
      if (
        arrayDimensions &&
        elementTypeName &&
        !decl.type.elementReferenceChain
      ) {
        complete(
          decl.initialValue,
          elementTypeName,
          elementCount(arrayDimensions),
        );
      } else if (
        named &&
        (!decl.type.referenceKind || decl.type.referenceKind === "none")
      ) {
        const bounds = definitionBounds(named);
        complete(
          decl.initialValue,
          named.elementType.name,
          bounds && elementCount(bounds),
        );
      }
    }
    // An ARRAY [*]: its element type's default, for the elements of the
    // caller's array it is given (no size here to spell an initializer out).
    const view = /^__VLA_\d+D_(.+)$/i.exec(decl.type.name);
    if (view && !decl.type.elementReferenceChain) {
      const element = resolveDefault(view[1]!, defaults, aliasTargets);
      if (element) decl.elementInitialValue = element;
    }
    // A reference binds to existing storage — it has no value of its own.
    if (
      decl.initialValue === undefined &&
      (!decl.type.referenceKind || decl.type.referenceKind === "none")
    ) {
      const defaultValue =
        resolveDefault(decl.type.name, defaults, aliasTargets) ??
        inlineArrayDefault(decl, defaults, aliasTargets);
      if (defaultValue) decl.initialValue = defaultValue;
    }
    return true;
  });
}

/**
 * A structure initializer of a variable whose type is derived with initial
 * values of its own (`TYPE P2 : P := (y := 4)`): the elements it leaves out
 * take the type's (IEC 61131-3 6.5.1.3: the variable's values over the type's,
 * the type's over the elementary defaults). Mutates `value`.
 */
function mergeStructDefault(value: Expression, typeDefault: Expression): void {
  if (
    value.kind !== "StructInitializerExpression" ||
    typeDefault.kind !== "StructInitializerExpression"
  ) {
    return;
  }
  const named = new Set(value.elements.map((e) => e.name.toUpperCase()));
  for (const e of typeDefault.elements) {
    if (!named.has(e.name.toUpperCase())) value.elements.push(e);
  }
}

/** `ARRAY[..] OF T` written inline, T having a default: T's default throughout. */
function inlineArrayDefault(
  decl: VarDeclaration,
  defaults: Map<string, Expression>,
  aliasTargets: Map<string, string>,
): Expression | undefined {
  const { arrayDimensions, elementTypeName, elementReferenceChain } = decl.type;
  if (!arrayDimensions || !elementTypeName || elementReferenceChain) {
    return undefined;
  }
  const element = resolveDefault(elementTypeName, defaults, aliasTargets);
  const count = element && elementCount(arrayDimensions);
  return element && count ? filled(element, count) : undefined;
}

/**
 * Find the default for `typeName`, following alias chains until one is found.
 */
function resolveDefault(
  typeName: string,
  defaults: Map<string, Expression>,
  aliasTargets: Map<string, string>,
): Expression | undefined {
  let current = typeName.toUpperCase();
  for (let depth = 0; depth < MAX_ALIAS_DEPTH; depth++) {
    const own = defaults.get(current);
    if (own !== undefined) return own;
    const target = aliasTargets.get(current);
    if (target === undefined || target === current) return undefined;
    current = target;
  }
  return undefined;
}

/**
 * Replace every use of a TYPE declared as `STRING[n]` / `STRING(n)` (or WSTRING) with the sized string type, so
 * semantic analysis and codegen see an ordinary sized string. Mutates `unit` in place; idempotent.
 */
export function expandStringAliases(unit: CompilationUnit): void {
  const sized = new Map<string, { name: string; maxLength: number | string }>();
  for (const td of unit.types) {
    const def = td.definition;
    if (
      def.kind === "TypeReference" &&
      def.maxLength !== undefined &&
      !def.arrayDimensions &&
      (!def.referenceKind || def.referenceKind === "none") &&
      ["STRING", "WSTRING"].includes(def.name.toUpperCase()) &&
      // An out-of-range length is reported once, at the TYPE.
      !(
        typeof def.maxLength === "number" &&
        (def.maxLength < 1 || def.maxLength > 65535)
      )
    ) {
      sized.set(td.name.toUpperCase(), {
        name: def.name.toUpperCase(),
        maxLength: def.maxLength,
      });
    }
  }
  if (sized.size === 0) return;

  walkAST(unit, (node): boolean => {
    if (node.kind !== "TypeReference") return true;
    const ref = node as TypeReference;
    const target = sized.get(ref.name.toUpperCase());
    if (target && ref.maxLength === undefined && !ref.arrayDimensions) {
      ref.name = target.name;
      ref.maxLength = target.maxLength;
    }
    return true;
  });
}
