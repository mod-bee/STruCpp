// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ Type Checker
 *
 * Performs type checking and type inference on the AST.
 * Validates IEC 61131-3 type rules and resolves types for expressions.
 *
 * Sub-Phase B: Walks all POUs and resolves every expression's type (sets resolvedType on AST nodes).
 * Sub-Phase C: Validates type rules (assignment compatibility, conditions, FOR vars, function args).
 */

import type {
  AccessStep,
  Expression,
  BinaryExpression,
  BinaryOperator,
  AssignmentAttemptStatement,
  UnaryExpression,
  LiteralExpression,
  VariableExpression,
  FunctionCallExpression,
  IfStatement,
  MethodCallExpression,
  IECType,
  ElementaryType,
  ArrayType,
  EnumType,
  ReferenceType,
  StructType,
  CompilationUnit,
  FunctionBlockDeclaration,
  FunctionDeclaration,
  RefExpression,
  AssignmentStatement,
  RefAssignStatement,
  NewExpression,
  Statement,
  VarBlock,
  MethodDeclaration,
  VarDeclaration,
  TypeReference,
  TypeDefinition,
  ASTNode,
} from "../frontend/ast.js";
import { hasAttribute } from "../frontend/ast.js";
import type {
  FunctionBlockSymbol,
  SymbolTables,
  Scope,
  VariableSymbol,
} from "./symbol-table.js";
import type {
  StdFunctionDescriptor,
  StdFunctionRegistry,
} from "./std-function-registry.js";
import type { CompileError } from "../types.js";
import {
  ELEMENTARY_TYPES,
  isTypeInCategory as _isTypeInCategory,
  isAssignable as _isAssignable,
  isNarrowingConversion,
  matchesConstraint,
  getCommonType,
  resolveFieldType,
  resolveArrayElementType,
  resolveArrayShape,
  resolveArrayShapeByName,
  MAX_TYPE_ALIAS_DEPTH,
  type ArrayShape,
  typeName as typeNameUtil,
  isGenericGroupType,
  parsePartialAccess,
  canonicalElementaryName,
  dereferenced,
  elementOf,
  referenceLevels,
  resolveAccessType,
  resolveArrayElementAccessType,
  resolveFieldDeclaration,
  isSameEnum,
  checkedNamedValuesBase,
  namedValuesBase,
  type AccessLookup,
  type AccessType,
  parseConversionName,
  shownTypeName,
} from "./type-utils.js";
import { stripEnEno, walkAST } from "../ast-utils.js";
import {
  exactIntegerLiteralValue,
  IEC_INTEGER_MAX,
  IEC_INTEGER_MIN,
} from "../literal-utils.js";

import {
  fbInterfaces,
  findFunctionBlock,
  findInterface,
  interfaceClosure,
  implementsInterface,
  interfacePrototypes,
} from "./interface-utils.js";

/** A parameter of a called function or FB, as an argument binds to it. */
interface CallParameter {
  name: string;
  type: string;
  direction: "in" | "inout" | "out";
}

// Re-export from type-utils for backward compatibility
export { ELEMENTARY_TYPES, TYPE_CATEGORIES } from "./type-utils.js";
export type { TypeCategory } from "./type-utils.js";

// =============================================================================
// IEC 61131-3 date/time arithmetic helpers
// =============================================================================

/** Characters of a quoted string literal: 'A', '$41', '$'', '''', "$0041". */
export function characterCount(quoted: string): number {
  const wide = quoted.startsWith('"');
  const body = quoted.slice(1, -1);
  let n = 0;
  for (let i = 0; i < body.length; n++) {
    if (body[i] === "$")
      i += /[0-9A-Fa-f]/.test(body[i + 1] ?? "") ? (wide ? 5 : 3) : 2;
    else if (!wide && body[i] === "'" && body[i + 1] === "'") i += 2;
    else i += body.codePointAt(i)! > 0xffff ? 2 : 1;
  }
  return n;
}

/** Typed-literal prefixes that cannot carry a negative value. */
const UNSIGNED_LITERAL_TYPES: ReadonlySet<string> = new Set([
  "USINT",
  "UINT",
  "UDINT",
  "ULINT",
  "BYTE",
  "WORD",
  "DWORD",
  "LWORD",
]);

/** True when the operand type is one of the absolute-time types. */
function isInstantType(t: IECType): boolean {
  if (t.typeKind !== "elementary") return false;
  // a literal's type keeps its long name (TOD#… is a TIME_OF_DAY)
  const name = canonicalElementaryName((t as ElementaryType).name);
  return ["DT", "DATE", "TOD", "LDT", "LDATE", "LTOD"].includes(name);
}

/** True when the operand type is the duration type (TIME). */
function isDurationType(t: IECType): boolean {
  if (t.typeKind !== "elementary") return false;
  const name = canonicalElementaryName((t as ElementaryType).name);
  return name === "TIME" || name === "LTIME";
}

/** Standard functions that are overloaded for durations and dates, and their operators. */
const TEMPORAL_OPERATORS: ReadonlyMap<string, BinaryOperator> = new Map([
  ["ADD", "+"],
  ["SUB", "-"],
  ["MUL", "*"],
  ["DIV", "/"],
]);

/** True when the operand pair maps to a recognised date/time arithmetic
 *  rule from IEC 61131-3 §6.6.2.2 — instant minus instant, or instant
 *  ± duration. Anything else (DT * 2, TIME / DT, …) falls through to
 *  the normal arithmetic path so we don't widen the rule beyond what
 *  the standard sanctions. */
function isDateTimeArithmetic(
  left: IECType,
  right: IECType,
  op: string,
): boolean {
  const leftIsInstant = isInstantType(left);
  const rightIsInstant = isInstantType(right);
  const leftIsTime = isDurationType(left);
  const rightIsTime = isDurationType(right);

  // instant - instant → TIME (duration). Both must be the same instant
  // type per the standard (DT - TOD is meaningless).
  if (op === "-" && leftIsInstant && rightIsInstant) {
    return (
      canonicalElementaryName((left as ElementaryType).name) ===
      canonicalElementaryName((right as ElementaryType).name)
    );
  }
  // instant ± duration → instant (offset)
  if (leftIsInstant && rightIsTime) return true;
  // duration + instant → instant (commutative addition only)
  if (op === "+" && leftIsTime && rightIsInstant) return true;
  return false;
}

/** Resolves the result type for a recognised date/time arithmetic pair.
 *  Pre-condition: isDateTimeArithmetic returned true for the same args. */
function resolveDateTimeArithmetic(
  left: IECType,
  right: IECType,
  op: string,
): IECType | undefined {
  const leftIsInstant = isInstantType(left);
  const rightIsInstant = isInstantType(right);

  if (op === "-" && leftIsInstant && rightIsInstant) {
    const long = canonicalElementaryName(
      (left as ElementaryType).name,
    ).startsWith("L");
    return ELEMENTARY_TYPES[long ? "LTIME" : "TIME"];
  }
  // instant ± duration: result keeps the instant type.
  if (leftIsInstant) return left;
  // duration + instant (commutative): result is the instant type.
  if (rightIsInstant) return right;
  return undefined;
}

// =============================================================================
// Type Checker
// =============================================================================

const REFERENCE_LEVEL_TEXT: Record<string, string> = {
  ref_to: "REF_TO",
  reference_to: "REFERENCE TO",
  pointer_to: "POINTER TO",
};

/** `REF_TO REF_TO INT` for a declared reference shape. */
function describeReferenceShape(shape: {
  chain: string[];
  base: string;
}): string {
  return [...shape.chain.map((k) => REFERENCE_LEVEL_TEXT[k] ?? k), shape.base]
    .join(" ")
    .toUpperCase();
}

/**
 * Type checker for IEC 61131-3 programs.
 */
/** `NULL` or `0`: the only initializers a pointer or reference keeps (it starts null anyway). */
function isNullInitializer(expr: Expression): boolean {
  return (
    expr.kind === "LiteralExpression" &&
    (expr.literalType === "NULL" || expr.value === 0)
  );
}

/** The standard functions that take an enumerated type itself (IEC 61131-3 Table 38). */
const ENUM_TYPE_FUNCTIONS = new Set(["SEL", "MUX", "EQ", "NE"]);

/** Standard-function parameter constraints that admit elementary types only. */
const ELEMENTARY_ONLY = new Set<string>([
  "ANY_ELEMENTARY",
  "ANY_MAGNITUDE",
  "ANY_NUM",
  "ANY_INT",
  "ANY_REAL",
  "ANY_BIT",
  "ANY_STRING",
]);

/** Operators whose operands share one type (6.6.1.7.2): arithmetic and bitwise. */
const LITERAL_TYPED_OPERATORS = new Set([
  "+",
  "-",
  "*",
  "/",
  "MOD",
  "AND",
  "OR",
  "XOR",
]);

/** The value range of each integer and bit-string type, for untyped literals. */
const INTEGER_RANGES: Record<string, readonly [bigint, bigint]> = {
  SINT: [-128n, 127n],
  INT: [-32768n, 32767n],
  DINT: [-2147483648n, 2147483647n],
  LINT: [-9223372036854775808n, 9223372036854775807n],
  USINT: [0n, 255n],
  BYTE: [0n, 255n],
  UINT: [0n, 65535n],
  WORD: [0n, 65535n],
  UDINT: [0n, 4294967295n],
  DWORD: [0n, 4294967295n],
  ULINT: [0n, 18446744073709551615n],
  LWORD: [0n, 18446744073709551615n],
};

/** Whether `expr` is an integer literal without a type prefix whose value `type` holds. */
function untypedIntegerFits(expr: Expression, type: ElementaryType): boolean {
  if (expr.kind !== "LiteralExpression" || expr.typePrefix !== undefined) {
    return false;
  }
  if (expr.literalType !== "INT") return false;
  // 0 and 1 are also BOOL literals (IEC 61131-3 Table 5, 7): SEL(G := 0, ...) (Table 32 EXAMPLE 1)
  const range =
    type.name.toUpperCase() === "BOOL"
      ? ([0n, 1n] as const)
      : INTEGER_RANGES[type.name.toUpperCase()];
  if (range === undefined) return false;
  let value: bigint;
  try {
    value =
      typeof expr.value === "number"
        ? BigInt(expr.value)
        : BigInt(String(expr.value));
  } catch {
    return false;
  }
  return value >= range[0] && value <= range[1];
}

/** The reference levels and target type of a declared type; undefined for an array. */
function referenceShapeOf(
  type: AccessType,
): { chain: string[]; base: string } | undefined {
  if (type.arrayDimensions) return undefined;
  const chain =
    type.referenceChain ??
    (type.referenceKind !== undefined && type.referenceKind !== "none"
      ? [type.referenceKind]
      : []);
  return { chain, base: type.name };
}

/** The elementary types with conversions among them only (IEC 61131-3 Figure 11), undefined for any other name. */
function familyOf(name: string): string | undefined {
  const upper = canonicalElementaryName(name.toUpperCase());
  if (/^(STRING|CHAR)$/.test(upper)) return "STRING";
  if (/^(WSTRING|WCHAR)$/.test(upper)) return "WSTRING";
  if (/^L?TIME$/.test(upper)) return "time";
  const type = ELEMENTARY_TYPES[upper];
  if (type === undefined || isGenericGroupType(type)) return undefined;
  return _isTypeInCategory(type, "ANY_NUM") ||
    _isTypeInCategory(type, "ANY_BIT")
    ? "number"
    : /^L?(DATE|TOD|DT|TIME_OF_DAY|DATE_AND_TIME)/.test(upper)
      ? "date"
      : undefined;
}

/** Rules of the analysis beyond IEC 61131-3's (CompileOptions `codesys`, `externalCodegen`). */
export interface AnalyzerRules {
  codesys?: boolean;
  externalCodegen?: boolean;
  /**
   * The back end has a flat image of located variables, as the bytecode and the `modbee` C++ have: any type at an
   * address, relative locations of structure members and partly specified locations.
   */
  flatImage?: boolean;
  /** A program is reached by its name (`Prg.out`, CODESYS, TwinCAT), with a block's access rules for its variables. */
  programsByName?: boolean;
  incompleteCalls?: boolean;
  /** IEC 61131-3 6.1.2's identifier form (CompileOptions.iecIdentifiers). */
  iecIdentifiers?: boolean;
  /** The sizes of a flat located-variable image (CompileOptions.locatedAreas). */
  locatedAreas?: { I: number; Q: number; M: number };
  /** The sources that are libraries' (CompileOptions.librarySources). */
  librarySources?: ReadonlySet<string>;
  /** The sources whose code no access specifier stops (CompileOptions.seesInside). */
  seesInside?: ReadonlySet<string>;
}

/**
 * The type of a call whose result is the type of its first input: that of the
 * first input given of the same kind, as an input a formal call leaves out
 * takes the type the others give it (IEC 61131-3 6.6.1.4.2).
 */
function firstGivenType(
  expr: FunctionCallExpression,
  desc: StdFunctionDescriptor,
): IECType | undefined {
  const userArgs = stripEnEno(expr.arguments);
  const first = desc.params[0];
  for (let i = 0; i < userArgs.length; i++) {
    const arg = userArgs[i]!;
    if (arg.defaulted === true) continue;
    const param = desc.params[Math.min(i, desc.params.length - 1)];
    if (i > 0 && param?.constraint !== first?.constraint) continue;
    if (arg.value.resolvedType) return arg.value.resolvedType;
  }
  return undefined;
}

/**
 * A block whose variables are temporary (IEC 61131-3 6.4.4.10.3): VAR_TEMP
 * anywhere, and in a function or method (`transient`) its own variables,
 * inputs and outputs, though not an in-out (the caller's variable), an
 * external (a global) or CODESYS's static VAR_STAT and VAR_INST.
 */
function isTemporaryBlock(block: VarBlock, transient: boolean): boolean {
  if (block.blockType === "VAR_TEMP") return true;
  return (
    transient &&
    (block.blockType === "VAR" ||
      block.blockType === "VAR_INPUT" ||
      block.blockType === "VAR_OUTPUT")
  );
}

export class TypeChecker {
  /** The call of the FunctionCallStatement being checked: a call that is a statement, not a value. */
  private statementCall: Expression | undefined;
  private errors: CompileError[] = [];
  private warnings: CompileError[] = [];
  private ast: CompilationUnit | undefined;

  /**
   * The function block whose body or method is being checked, if any.
   *
   * A method may call another method of its own type by bare name, without
   * `THIS^.`, so an unresolved call name has to be offered to the enclosing
   * type before it is reported as unknown.
   */
  private currentFb: FunctionBlockDeclaration | undefined;

  constructor(
    private symbolTables: SymbolTables,
    private stdRegistry?: StdFunctionRegistry,
    private rules: AnalyzerRules = {},
  ) {}

  /**
   * Check types for a complete compilation unit.
   * Walks all POUs, resolves expression types, and validates type rules.
   */
  check(ast: CompilationUnit): {
    errors: CompileError[];
    warnings: CompileError[];
  } {
    this.errors = [];
    this.warnings = [];
    this.ast = ast;
    this.constantDecls = new WeakSet();
    walkAST(ast, (node) => {
      if (node.kind === "VarBlock" && (node as VarBlock).isConstant) {
        for (const d of (node as VarBlock).declarations) {
          this.constantDecls.add(d);
        }
      }
    });

    this.checkNewPlaces(ast);

    // Global variables, of the unit and of a configuration
    const { globalScope } = this.symbolTables;
    this.checkVarBlocks(ast.globalVarBlocks, globalScope);
    for (const c of ast.configurations)
      this.checkVarBlocks(c.varBlocks, globalScope);

    // Walk all programs
    for (const prog of ast.programs) {
      const scope = this.symbolTables.getProgramScope(prog.name);
      if (scope) {
        this.checkVarBlocks(prog.varBlocks, scope);
        this.checkStatements(prog.body, scope);
        this.checkRefOfTemporaries(prog.body, prog.varBlocks, false);
      }
    }

    // Walk all functions
    for (const func of ast.functions) {
      const scope = this.symbolTables.getFunctionScope(func.name);
      if (scope) {
        this.checkVarBlocks(func.varBlocks, scope, true);
        this.result = { name: func.name, type: func.returnType };
        this.checkStatements(func.body, scope);
        this.result = undefined;
        this.checkRefOfTemporaries(func.body, func.varBlocks, true, func.name);
      }
    }

    // Walk all function blocks
    for (const fb of ast.functionBlocks) {
      const scope = this.symbolTables.getFBScope(fb.name);
      this.currentFb = fb;
      if (scope) {
        // FB body
        this.checkVarBlocks(fb.varBlocks, scope);
        this.checkStatements(fb.body, scope);
        this.checkRefOfTemporaries(fb.body, fb.varBlocks, false);

        // Method bodies (use method scope for local variable resolution)
        for (const method of fb.methods) {
          const methodScope = this.symbolTables.getMethodScope(
            fb.name,
            method.name,
          );
          this.checkVarBlocks(method.varBlocks, methodScope ?? scope, true);
          this.result = { name: method.name, type: method.returnType };
          this.checkStatements(method.body, methodScope ?? scope);
          this.result = undefined;
          this.checkRefOfTemporaries(
            method.body,
            method.varBlocks,
            true,
            method.name,
          );
        }

        // Property getter/setter bodies
        for (const prop of fb.properties) {
          const own =
            this.symbolTables.getPropertyScope(fb.name, prop.name) ?? scope;
          this.result = prop;
          if (prop.getter) this.checkStatements(prop.getter, own);
          if (prop.setter) this.checkStatements(prop.setter, own);
          this.result = undefined;
        }
      }
      this.currentFb = undefined;
    }

    return {
      errors: this.errors,
      warnings: this.warnings,
    };
  }

  /**
   * A method called on a function block that has none of the name, own or
   * inherited, nor a property or variable of it: refused here, at the ST line, rather
   * than by the C++ compiler (`'ELEM' has no method 'NOPE'`).
   */
  private reportUnknownBlockMethod(
    fbName: string,
    methodName: string,
    at: Expression,
  ): void {
    if (!this.ast) return;
    const fb = findFunctionBlock(this.ast, fbName);
    if (fb === undefined) return;
    const upper = methodName.toUpperCase();
    for (
      let cur: FunctionBlockDeclaration | undefined = fb, depth = 0;
      cur !== undefined && depth < 32;
      depth++
    ) {
      if (cur.properties.some((p) => p.name.toUpperCase() === upper)) return;
      // a member that is an instance itself: called, not a method
      if (
        cur.varBlocks.some((b) =>
          b.declarations.some((d) =>
            d.names.some((n) => n.toUpperCase() === upper),
          ),
        )
      )
        return;
      cur =
        cur.extends === undefined
          ? undefined
          : findFunctionBlock(this.ast, cur.extends);
    }
    this.addError(
      `'${fb.name.toUpperCase()}' has no method '${upper}'`,
      at.sourceSpan.startLine,
      at.sourceSpan.startCol,
      at.sourceSpan.file,
    );
  }

  /** The result type of a conversion to or from an enumeration, or undefined. */
  enumConversionType(nameUpper: string): IECType | undefined {
    const conv = parseConversionName(nameUpper);
    if (conv === undefined) return undefined;
    const enumOf = (name: string): IECType | undefined => {
      const t = this.symbolTables.lookupType(name)?.resolvedType;
      return t?.typeKind === "enum" ? t : undefined;
    };
    const target = enumOf(conv.target);
    if (target !== undefined) return target;
    if (conv.source !== undefined && enumOf(conv.source) !== undefined) {
      return ELEMENTARY_TYPES[conv.target];
    }
    return undefined;
  }

  /**
   * A formal call (named arguments, or none) of a method or function may omit
   * an input, which then takes its declared default (IEC 61131-3 Ed.3
   * 6.6.1.4.2), but not an in-out, which must be bound to a variable, nor an
   * input whose default reads a variable rather than a constant: the call
   * cannot evaluate it. A positional call is checked elsewhere.
   */
  checkOmittedArguments(
    callee: { name: string; varBlocks: VarBlock[] },
    args: ReadonlyArray<{ name?: string }>,
    at: Expression,
  ): void {
    if (args.length > 0 && args.some((a) => a.name === undefined)) return;
    const given = new Set(
      args
        .map((a) => a.name?.toUpperCase())
        .filter((n): n is string => n !== undefined),
    );
    const name = callee.name.toUpperCase();
    for (const block of callee.varBlocks) {
      for (const decl of block.declarations) {
        for (const param of decl.names) {
          const upper = param.toUpperCase();
          if (given.has(upper)) continue;
          if (block.blockType === "VAR_IN_OUT") {
            this.addError(
              `'${name}' is missing its in-out argument '${upper}'`,
              at.sourceSpan.startLine,
              at.sourceSpan.startCol,
              at.sourceSpan.file,
            );
          } else if (
            block.blockType === "VAR_INPUT" &&
            decl.defaultNotConstant === true
          ) {
            this.addError(
              `'${name}' is missing input '${upper}': its default is not constant`,
              at.sourceSpan.startLine,
              at.sourceSpan.startCol,
              at.sourceSpan.file,
            );
          }
        }
      }
    }
  }

  /**
   * Find a method by name on a function block or anything it EXTENDS. Walks
   * base-last, so an override is found before what it overrides. `seen` breaks
   * a cycle in a malformed EXTENDS chain, which the analyzer reports.
   */
  private findMethodInChain(
    fbName: string | undefined,
    methodName: string,
  ): MethodDeclaration | undefined {
    if (!fbName || !this.ast) return undefined;
    const wanted = methodName.toUpperCase();
    const seen = new Set<string>();
    let current: string | undefined = fbName;

    while (current && !seen.has(current.toUpperCase())) {
      seen.add(current.toUpperCase());
      const currentName: string = current;
      const fb = findFunctionBlock(this.ast, currentName);
      if (!fb) {
        // A prototype of an interface or one it EXTENDS (6.6.6.6.1).
        return interfacePrototypes(this.ast, currentName).find(
          (p) => p.method.name.toUpperCase() === wanted,
        )?.method;
      }
      const method = fb.methods.find((m) => m.name.toUpperCase() === wanted);
      if (method) return method;
      current = fb.extends;
    }
    return undefined;
  }

  /**
   * Assignment attempt `target ?= source` (IEC 61131-3 6.6.6.7, Table 52).
   * Feature 1: the target is an interface variable; the source an interface
   * variable, a block instance, a REF_TO a block or NULL. Feature 2: the
   * target is a REF_TO a block (a downcast from a reference to a base, or a
   * safe cast from an interface); the source a REF_TO a block, an interface
   * variable or NULL. The result is NULL when the instance is not of the type.
   */
  private checkAssignmentAttempt(
    stmt: AssignmentAttemptStatement,
    scope: Scope,
  ): void {
    const targetType = this.resolveExprType(stmt.target, scope);
    const sourceType = this.resolveExprType(stmt.source, scope);
    const source = stmt.source;
    const isNull =
      source.kind === "LiteralExpression" && source.literalType === "NULL";
    stmt.targetRefTo = this.refToBlock(stmt.target, scope);
    stmt.sourceRefTo = this.refToBlock(source, scope);
    if (stmt.targetRefTo !== undefined) {
      if (
        isNull ||
        (source.kind === "VariableExpression" &&
          (stmt.sourceRefTo !== undefined ||
            this.interfaceOf(sourceType) !== undefined))
      ) {
        return;
      }
      this.addError(
        `The source of an assignment attempt ?= to a reference must be a REF_TO a function block, an interface variable or NULL (IEC 61131-3 6.6.6.7)`,
        source.sourceSpan.startLine,
        source.sourceSpan.startCol,
        source.sourceSpan.file,
      );
      return;
    }
    if (this.interfaceOf(targetType) === undefined) {
      this.addError(
        `The target of an assignment attempt ?= must be an interface variable or a REF_TO a function block (IEC 61131-3 6.6.6.7, Table 52)`,
        stmt.target.sourceSpan.startLine,
        stmt.target.sourceSpan.startCol,
        stmt.target.sourceSpan.file,
      );
      return;
    }
    if (isNull) return;
    if (stmt.sourceRefTo !== undefined) return;
    const sourceName = sourceType ? typeNameUtil(sourceType) : undefined;
    const isInstance =
      sourceName !== undefined &&
      this.ast?.functionBlocks.some(
        (f) => f.name.toUpperCase() === sourceName.toUpperCase(),
      );
    if (isInstance === true && this.isSharedGlobal(source, scope)) {
      this.addError(
        `A global instance cannot be the source of an assignment attempt ?=: a global is accessed under its own lock, ` +
          `which a reference would bypass. Use a local instance`,
        source.sourceSpan.startLine,
        source.sourceSpan.startCol,
        source.sourceSpan.file,
      );
      return;
    }
    if (
      source.kind === "VariableExpression" &&
      (this.interfaceOf(sourceType) !== undefined || isInstance === true)
    ) {
      return;
    }
    this.addError(
      `The source of an assignment attempt ?= must be an interface variable, a function block instance, a REF_TO a function block or NULL (IEC 61131-3 6.6.6.7)`,
      source.sourceSpan.startLine,
      source.sourceSpan.startCol,
      source.sourceSpan.file,
    );
  }

  /** The block a REF_TO (one level) refers to, when `expr` is one; else undefined. */
  private refToBlock(expr: Expression, scope: Scope): string | undefined {
    if (expr.kind !== "VariableExpression") return undefined;
    const shape = this.declaredReferenceShape(expr, scope);
    if (shape?.chain.length !== 1 || shape.chain[0] !== "ref_to") {
      return undefined;
    }
    return this.symbolTables.lookupFunctionBlock(shape.base)?.name;
  }

  /** The interface a type is, by its declared name; else undefined. */
  private interfaceOf(type: IECType | undefined): string | undefined {
    if (!type || !this.ast) return undefined;
    if (type.typeKind !== "elementary" && type.typeKind !== "functionBlock") {
      return undefined;
    }
    return findInterface(this.ast, typeNameUtil(type))?.name;
  }

  /**
   * Assignment to or from an interface variable (IEC 61131-3 6.6.6.5.1): it
   * takes an instance of a block implementing the interface (or derived from
   * one), a variable of the same or a derived interface, or NULL. Anything
   * else into it, and an interface into anything but an interface, is an
   * error. Returns whether the assignment involved an interface.
   */
  private validateInterfaceAssignment(
    targetType: IECType | undefined,
    valueType: IECType | undefined,
    value: Expression,
    scope?: Scope,
    receiver?: string,
  ): boolean {
    const targetIface = this.interfaceOf(targetType);
    const valueIface = this.interfaceOf(valueType);
    if (targetIface === undefined && valueIface === undefined) return false;
    const isNull =
      value.kind === "LiteralExpression" &&
      (value.literalType === "NULL" ||
        // `itf := 0`, CODESYS's way to clear an interface reference.
        (value.literalType === "INT" &&
          !value.typePrefix &&
          Number(value.value) === 0));
    if (targetIface !== undefined && isNull) return true;
    if (
      targetIface !== undefined &&
      this.isSharedGlobal(value, scope, receiver)
    ) {
      this.addError(
        `A global instance used by more than one task cannot be assigned to interface ${targetIface}: a global is accessed under its own lock, ` +
          `which a reference would bypass. Use it from one task only, or pass a local instance`,
        value.sourceSpan.startLine,
        value.sourceSpan.startCol,
        value.sourceSpan.file,
      );
      return true;
    }
    if (targetIface !== undefined && valueType !== undefined && this.ast) {
      const valueName = typeNameUtil(valueType);
      const isBlockOrInterface =
        valueIface !== undefined ||
        findFunctionBlock(this.ast, valueName) !== undefined;
      if (
        isBlockOrInterface &&
        implementsInterface(this.ast, valueName, targetIface)
      ) {
        return true;
      }
      this.addError(
        `Cannot assign ${valueName} to interface ${targetIface}: it takes an instance of a block implementing it, ` +
          `a variable of the same or a derived interface, or NULL (IEC 61131-3 6.6.6.5.1)`,
        value.sourceSpan.startLine,
        value.sourceSpan.startCol,
        value.sourceSpan.file,
      );
      return true;
    }
    if (targetIface === undefined && targetType !== undefined) {
      this.addError(
        `Cannot assign interface ${valueIface ?? ""} to ${typeNameUtil(targetType)}: ` +
          `only an interface variable holds one; use the assignment attempt ?= (IEC 61131-3 6.6.6.7)`,
        value.sourceSpan.startLine,
        value.sourceSpan.startCol,
        value.sourceSpan.file,
      );
    }
    return true;
  }

  /** Whether `expr` reads a shared global (VAR_EXTERNAL, or a global by name). */
  private isSharedGlobal(
    expr: Expression,
    scope: Scope | undefined,
    receiver?: string,
  ): boolean {
    if (expr.kind !== "VariableExpression" || scope === undefined) return false;
    const sym = scope.lookup(expr.name);
    if (!(sym?.kind === "variable" && (sym.isExternal || sym.isGlobal))) {
      return false;
    }
    // A reference to a global instance bypasses that global's lock. That is
    // only safe when no other thread can reach the instance: every program
    // that uses it, and the block that receives the reference (when that
    // block is a global too), run in one and the same task.
    const tasks = this.tasksUsing(expr.name);
    if (tasks === "any" || tasks.size > 1) return true;
    if (receiver !== undefined) {
      const rsym = scope.lookup(receiver);
      if (rsym?.kind === "variable" && (rsym.isExternal || rsym.isGlobal)) {
        const rtasks = this.tasksUsing(receiver);
        if (rtasks === "any") return true;
        for (const t of rtasks) if (!tasks.has(t)) return true;
      }
    }
    return false;
  }

  private globalTaskMap: Map<string, Set<string> | "any"> | undefined;

  /**
   * The tasks whose programs use a configuration global (by VAR_EXTERNAL),
   * as "resource.task"; "any" when a function block or function declares it
   * (it may be called from any task). A program instance without a task is
   * its own task.
   */
  private tasksUsing(name: string): Set<string> | "any" {
    if (this.globalTaskMap === undefined) {
      const map = new Map<string, Set<string> | "any">();
      const add = (n: string, task: string): void => {
        const key = n.toUpperCase();
        const cur = map.get(key);
        if (task === "any" || cur === "any") {
          map.set(key, "any");
          return;
        }
        const set = cur ?? new Set<string>();
        set.add(task);
        map.set(key, set);
      };
      const externals = (blocks: ReadonlyArray<VarBlock>): string[] =>
        blocks
          .filter((b) => b.blockType === "VAR_EXTERNAL")
          .flatMap((b) => b.declarations.flatMap((d) => d.names));
      const ast = this.ast;
      if (ast) {
        for (const cfg of ast.configurations) {
          for (const res of cfg.resources) {
            for (const pi of res.programInstances) {
              const prog = ast.programs.find(
                (p) => p.name.toUpperCase() === pi.programType.toUpperCase(),
              );
              if (!prog) continue;
              const task = `${res.name}.${pi.taskName ?? "#" + pi.instanceName}`;
              for (const n of externals(prog.varBlocks)) add(n, task);
            }
          }
        }
        for (const fb of ast.functionBlocks) {
          for (const n of externals(fb.varBlocks)) add(n, "any");
        }
        for (const fn of ast.functions) {
          for (const n of externals(fn.varBlocks)) add(n, "any");
        }
      }
      this.globalTaskMap = map;
    }
    return this.globalTaskMap.get(name.toUpperCase()) ?? new Set<string>();
  }

  /**
   * Comparison of interface variables (6.6.6.5.1): `=` and `<>` only, with
   * a variable of the same interface or NULL (or 0, CODESYS), either side.
   */
  private validateInterfaceComparison(
    expr: BinaryExpression,
    leftType: IECType | undefined,
    rightType: IECType | undefined,
  ): void {
    const left = this.interfaceOf(leftType);
    const right = this.interfaceOf(rightType);
    if (left === undefined && right === undefined) return;
    // NULL, or 0 as CODESYS writes the check ("Interface": `itf <> 0`).
    const isNull = (e: Expression): boolean =>
      e.kind === "LiteralExpression" &&
      (e.literalType === "NULL" ||
        (e.literalType === "INT" && !e.typePrefix && Number(e.value) === 0));
    // The same interface, or one that EXTENDS the other: both name an
    // instance, compared by identity (CODESYS compares interface references).
    const related = (a: string, b: string): boolean =>
      this.ast !== undefined &&
      (interfaceClosure(this.ast, [a]).some(
        (n) => n.toUpperCase() === b.toUpperCase(),
      ) ||
        interfaceClosure(this.ast, [b]).some(
          (n) => n.toUpperCase() === a.toUpperCase(),
        ));
    const ok =
      (expr.operator === "=" || expr.operator === "<>") &&
      ((left !== undefined && right !== undefined && related(left, right)) ||
        (left !== undefined && isNull(expr.right)) ||
        (right !== undefined && isNull(expr.left)));
    if (ok) return;
    this.addError(
      `An interface variable compares only for equality (= or <>) with a variable of the same interface or with NULL (IEC 61131-3 6.6.6.5.1)`,
      expr.sourceSpan.startLine,
      expr.sourceSpan.startCol,
      expr.sourceSpan.file,
    );
  }

  /**
   * Arguments passed to an interface-typed input of a block, function or
   * method follow the assignment rules (6.6.6.5.3: the call passes an
   * instance to the interface input).
   */
  private validateInterfaceArguments(
    args: ReadonlyArray<{
      name?: string;
      isOutput: boolean;
      value: Expression;
    }>,
    inputs: ReadonlyArray<VarBlock> | undefined,
    scope: Scope,
    receiver?: string,
  ): void {
    if (!inputs || !this.ast) return;
    const formals: Array<{
      name: string;
      type: string;
      isArray: boolean;
      declared: TypeReference;
    }> = [];
    for (const block of inputs) {
      if (block.blockType !== "VAR_INPUT") continue;
      for (const decl of block.declarations) {
        for (const name of decl.names) {
          formals.push({
            name: name.toUpperCase(),
            type: decl.type.name,
            isArray: decl.type.arrayDimensions !== undefined,
            declared: decl.type,
          });
        }
      }
    }
    let position = 0;
    for (const arg of args) {
      if (arg.isOutput) continue;
      const formal =
        arg.name !== undefined
          ? formals.find((f) => f.name === arg.name!.toUpperCase())
          : formals[position++];
      if (!formal) continue;
      this.thisAsPointer(formal.declared, arg.value, scope);
      if (formal.isArray) continue;
      const iface = findInterface(this.ast, formal.type);
      if (!iface) continue;
      this.validateInterfaceAssignment(
        {
          typeKind: "elementary",
          name: iface.name,
          sizeBits: 0,
        } as ElementaryType,
        arg.value.resolvedType,
        arg.value,
        scope,
        receiver,
      );
    }
  }

  /**
   * The VAR blocks of what a call invokes: a user function, a block
   * instance (with the blocks it EXTENDS) or a method `inst.M`.
   */
  private calleeInputBlocks(
    expr: FunctionCallExpression,
    scope: Scope,
  ): VarBlock[] | undefined {
    if (!this.ast) return undefined;
    const name = expr.functionName;
    const dot = name.lastIndexOf(".");
    if (dot > 0) {
      const objUpper = name.slice(0, dot).toUpperCase();
      const objSymbol = scope.lookup(name.slice(0, dot));
      const owner =
        objUpper === "THIS"
          ? this.currentFb?.name
          : objUpper === "SUPER"
            ? this.currentFb?.extends
            : objSymbol?.kind === "variable"
              ? objSymbol.declaration?.type?.name
              : undefined;
      return this.findMethodInChain(owner, name.slice(dot + 1))?.varBlocks;
    }
    const upper = name.toUpperCase();
    const fn = this.ast.functions.find((f) => f.name.toUpperCase() === upper);
    if (fn) return fn.varBlocks;
    return this.instanceInputBlocks(name, scope);
  }

  /** The VAR blocks of the block an instance named `name` is, with those it EXTENDS. */
  private instanceInputBlocks(
    name: string,
    scope: Scope,
  ): VarBlock[] | undefined {
    if (!this.ast) return undefined;
    const sym = scope.lookup(name);
    if (sym?.kind !== "variable") return undefined;
    const blocks: VarBlock[] = [];
    const seen = new Set<string>();
    let current: string | undefined = sym.declaration?.type?.name;
    while (current !== undefined && !seen.has(current.toUpperCase())) {
      const upper: string = current.toUpperCase();
      seen.add(upper);
      const fb = this.ast.functionBlocks.find(
        (f) => f.name.toUpperCase() === upper,
      );
      if (!fb) break;
      blocks.push(...fb.varBlocks);
      current = fb.extends;
    }
    if (blocks.length > 0) return blocks;
    // A library block: its inputs, inherited ones included, from the manifest.
    const typeName = sym.declaration?.type?.name;
    const library =
      typeName !== undefined
        ? this.symbolTables.lookupFunctionBlock(typeName)
        : undefined;
    if (library?.libraryName === undefined || library.inputs.length === 0) {
      return undefined;
    }
    return [
      {
        kind: "VarBlock",
        sourceSpan: library.declaration.sourceSpan,
        blockType: "VAR_INPUT",
        isConstant: false,
        isRetain: false,
        isNonRetain: false,
        declarations: library.inputs.map((v) => v.declaration),
      } as VarBlock,
    ];
  }

  /**
   * The IEC type a method returns, or undefined for a method with no result.
   */
  private methodReturnType(method: MethodDeclaration): IECType | undefined {
    return method.returnType && this.resultType(method.returnType);
  }

  private resultType(type: TypeReference): IECType {
    return (
      ELEMENTARY_TYPES[type.name.toUpperCase()] ??
      // A user type (enum, struct): its real type, so the result compares
      // and assigns as that type does.
      this.symbolTables.lookupType(type.name)?.resolvedType ??
      ({
        typeKind: "elementary",
        name: type.name,
        sizeBits: 0,
      } as ElementaryType)
    );
  }

  /** `F := x` in function F, `P := x` in the GET of property P: the type of the result (a method's name is typed). */
  private ownResultType(target: Expression, scope: Scope): IECType | undefined {
    if (target.kind !== "VariableExpression" || this.hasMemberAccess(target))
      return undefined;
    const type = this.resultTypeRef(target, scope);
    return type?.referenceKind === "none" ? this.resultType(type) : undefined;
  }

  // ===========================================================================
  // Expression Type Resolution (Sub-Phase B)
  // ===========================================================================

  /**
   * Resolve the type of an expression, setting resolvedType on the AST node.
   * Public so codegen can call it for standalone expressions.
   */
  resolveExprType(expr: Expression, scope: Scope): IECType | undefined {
    const type = this.inferType(expr, scope);
    if (type) {
      expr.resolvedType = type;
    }
    return type;
  }

  /**
   * Resolve a struct/FB/program field's declared type name, consulting the local
   * compilation unit first and then the dependency libraries' symbol entries.
   *
   * The members of an FB whose type is defined in an imported `.stlib` (e.g.
   * `rmp : _RMP_NEXT` where `_RMP_NEXT` lives in oscat-basic) are not in the local
   * AST, so the AST-only `resolveFieldType` returns undefined for `rmp.DN`. That
   * left the member access untyped, which only surfaced as a hard error when an
   * overloaded bitwise std-function (e.g. `NOT`/`OR` from the IEC functions library)
   * propagated the missing type as the generic `ANY_BIT` into a condition. Falling
   * back to the FB symbol's registered inputs/outputs/inouts/locals fixes the root
   * cause: `rmp.DN` now resolves to its real `BOOL` type.
   */
  private resolveFieldTypeAnywhere(
    typeName: string,
    fieldName: string,
  ): string | undefined {
    if (this.ast) {
      const local = resolveFieldType(typeName, fieldName, this.ast);
      if (local) return local;
      // A property reads and writes as a variable of its type (CODESYS
      // "Object: Property").
      const property = this.propertyType(typeName, fieldName);
      if (property) return property;
    }
    const fb = this.symbolTables.lookupFunctionBlock(typeName);
    if (fb) {
      const fu = fieldName.toUpperCase();
      for (const m of [
        ...fb.inputs,
        ...fb.outputs,
        ...fb.inouts,
        ...fb.locals,
      ]) {
        if (m.name.toUpperCase() === fu) return m.declaration?.type?.name;
      }
    }
    // Dependency struct types: their member types are carried on the registered
    // StructType (e.g. CONSTANTS_MATH.PI), so `MATH.PI` resolves to REAL.
    const ty = this.symbolTables.lookupType(typeName);
    if (ty?.resolvedType?.typeKind === "struct") {
      const fu = fieldName.toUpperCase();
      for (const [fname, ftype] of (ty.resolvedType as StructType).fields) {
        if (fname.toUpperCase() === fu) {
          return (ftype as { name?: string }).name;
        }
      }
    }
    return undefined;
  }

  /**
   * Resolve a type *name* to its IECType: an elementary type, else a registered
   * type (struct/FB/enum from the local AST or a dependency library), else a
   * minimal elementary placeholder. Using the registered type (rather than always
   * wrapping the name in a placeholder elementary) keeps member/array-element
   * access consistent with how a variable's declared type resolves — otherwise
   * `event := prog[pos]` where both are a library struct would compare a real
   * StructType against a placeholder elementary and be wrongly rejected.
   */
  private resolveNamedType(name: string): IECType {
    return (
      ELEMENTARY_TYPES[name.toUpperCase()] ??
      this.symbolTables.lookupType(name)?.resolvedType ??
      ({ typeKind: "elementary", name, sizeBits: 0 } as ElementaryType)
    );
  }

  /**
   * Infer the type of an expression.
   */
  inferType(expr: Expression, scope: Scope): IECType | undefined {
    switch (expr.kind) {
      case "LiteralExpression":
        return this.inferLiteralType(expr);
      case "VariableExpression":
        return this.inferVariableType(expr, scope);
      case "BinaryExpression":
        return this.inferBinaryType(expr, scope);
      case "UnaryExpression":
        return this.inferUnaryType(expr, scope);
      case "FunctionCallExpression":
        return this.inferFunctionCallType(expr, scope);
      case "MethodCallExpression":
        return this.inferMethodCallType(expr, scope);
      case "ParenthesizedExpression": {
        const inner = this.inferType(expr.expression, scope);
        if (inner) expr.resolvedType = inner;
        return inner;
      }
      case "RefExpression": {
        const operandType = this.resolveExprType(expr.operand, scope);
        if (operandType) {
          const refType: ReferenceType = {
            typeKind: "reference",
            referencedType: operandType,
            isImplicitDeref: false,
          };
          expr.resolvedType = refType;
          return refType;
        }
        return undefined;
      }
      case "DrefExpression": {
        const operandType = this.resolveExprType(expr.operand, scope);
        if (operandType?.typeKind === "reference") {
          const derefType = (operandType as ReferenceType).referencedType;
          expr.resolvedType = derefType;
          return derefType;
        }
        return undefined;
      }
      case "NewExpression": {
        const allocType =
          ELEMENTARY_TYPES[expr.allocationType.name.toUpperCase()];
        if (allocType) {
          const refType: ReferenceType = {
            typeKind: "reference",
            referencedType: allocType,
            isImplicitDeref: false,
          };
          expr.resolvedType = refType;
          return refType;
        }
        return undefined;
      }
      case "ArrayLiteralExpression": {
        // Array literals don't have an inherent type — they get their type from the assignment target
        return undefined;
      }
      default:
        return undefined;
    }
  }

  /**
   * Infer type of a literal expression.
   */
  private inferLiteralType(expr: LiteralExpression): IECType | undefined {
    if (expr.typePrefix) {
      const prefixType = ELEMENTARY_TYPES[expr.typePrefix.toUpperCase()];
      const payload = expr.rawValue.substring(expr.rawValue.indexOf("#") + 1);
      if (
        payload.startsWith("-") &&
        UNSIGNED_LITERAL_TYPES.has(expr.typePrefix.toUpperCase())
      ) {
        this.addError(
          `Constant '${expr.rawValue}' is out of range for type ${expr.typePrefix.toUpperCase()}`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
      }
      if (prefixType) {
        expr.resolvedType = prefixType;
        return prefixType;
      }
    }
    let type: IECType | undefined;
    switch (expr.literalType) {
      case "BOOL":
        type = ELEMENTARY_TYPES["BOOL"];
        break;
      case "INT":
        type = ELEMENTARY_TYPES["INT"];
        break;
      case "REAL":
        type = ELEMENTARY_TYPES["REAL"];
        break;
      case "STRING":
        type = ELEMENTARY_TYPES["STRING"];
        break;
      case "WSTRING":
        type = ELEMENTARY_TYPES["WSTRING"];
        break;
      case "TIME":
        type = ELEMENTARY_TYPES["TIME"];
        break;
      case "DATE":
        type = ELEMENTARY_TYPES["DATE"];
        break;
      case "TIME_OF_DAY":
        type = ELEMENTARY_TYPES["TIME_OF_DAY"];
        break;
      case "DATE_AND_TIME":
        type = ELEMENTARY_TYPES["DATE_AND_TIME"];
        break;
      case "NULL":
        return undefined;
      default:
        return undefined;
    }
    if (type) expr.resolvedType = type;
    return type;
  }

  /** The element type's name of a row, an inline array or a named array type. */
  private arrayElementName(t: IECType): string | undefined {
    if (t.typeKind === "array") {
      const e = (t as ArrayType).elementType;
      return "name" in e
        ? String((e as { name: string }).name).toUpperCase()
        : undefined;
    }
    if (t.typeKind !== "elementary" || !this.ast) return undefined;
    const name = (t as ElementaryType).name;
    const inline = /^__INLINE_ARRAY_(.+)$/i.exec(name);
    if (inline) return inline[1]!.toUpperCase();
    return resolveArrayShapeByName(
      name,
      this.ast,
    )?.elementTypeName.toUpperCase();
  }

  /**
   * Infer type of a variable expression, including access chain resolution. An instance path or a global of an
   * `instance_paths` POU starts at its root variable's declared type.
   */
  private inferVariableType(
    expr: VariableExpression,
    scope: Scope,
  ): IECType | undefined {
    let currentType: IECType | undefined;
    let currentTypeName: string | undefined;
    let steps = expr.accessChain;
    let ofProgram = false;
    const path = expr.instancePath;
    let rootDeclaration: Parameters<typeof resolveArrayShape>[0] | undefined;
    if (path !== undefined) {
      currentTypeName = path.rootType.name;
      currentType = this.resolveNamedType(path.rootType.name);
      steps = (expr.accessChain ?? []).slice(path.consumed);
    } else {
      let symbol = scope.lookup(expr.name);
      if (symbol?.kind === "program") {
        ofProgram = true;
        // `Prg.x`: the program's variable is where the path starts
        const chain =
          steps ??
          (expr.subscripts.length === 0
            ? expr.fieldAccess.map((name) => ({ kind: "field" as const, name }))
            : []);
        const first = chain[0];
        // `Prg.P`: a property of the program, as of the instance it is
        const property =
          first?.kind === "field"
            ? this.symbolTables
                .lookupFunctionBlock(expr.name)
                ?.declaration.properties.find(
                  (q) => q.name.toUpperCase() === first.name.toUpperCase(),
                )
            : undefined;
        if (property !== undefined && chain.length === 1)
          return this.resolveNamedType(property.type.name);
        symbol =
          first?.kind === "field"
            ? this.symbolTables
                .getProgramScope(symbol.declaration.name)
                ?.lookupLocal(first.name)
            : undefined;
        steps = chain.slice(1);
      }
      if (symbol === undefined) {
        // Don't report error here — Pass 3 undeclared-variable check handles this
        return undefined;
      }

      if (symbol.kind === "enumValue") {
        return this.enumMemberType(expr, symbol.enumType);
      }

      // `Light#RED` (and `Light.RED`): a value of that enumerated type.
      if (
        symbol.kind === "type" &&
        symbol.resolvedType?.typeKind === "enum" &&
        expr.fieldAccess.length === 1 &&
        expr.subscripts.length === 0 &&
        (symbol.resolvedType as EnumType).values.some(
          (v) => v.toUpperCase() === expr.fieldAccess[0]?.toUpperCase(),
        )
      ) {
        expr.resolvedType = symbol.resolvedType;
        return symbol.resolvedType;
      }

      if (symbol.kind !== "variable" && symbol.kind !== "constant") {
        // a function's result (`F[i] := v`): its type is judged where it is
        // assigned, its indexes here
        for (const step of steps ?? [])
          if (step.kind === "subscript")
            for (const idx of step.indices) this.checkIndex(idx, scope);
        return undefined;
      }

      currentType = symbol.type;
      rootDeclaration = symbol.declaration?.type;

      if (currentType?.typeKind === "elementary") {
        currentTypeName = (currentType as ElementaryType).name;
      } else if (currentType) {
        // For non-elementary types, use the declaration type name
        currentTypeName = symbol.declaration?.type?.name;
      }
    }

    // Resolve access chain (accessChain is the preferred path)
    if (steps && (steps.length > 0 || path !== undefined) && this.ast) {
      let bitMember = false;
      // the array's shape along the path, for a row (fewer subscripts than
      // dimensions, IEC 61131-3 6.5.3 Example 2: `A2[2]`)
      let shape: ArrayShape | undefined =
        path !== undefined
          ? resolveArrayShapeByName(path.rootType.name, this.ast)
          : rootDeclaration
            ? resolveArrayShape(rootDeclaration, this.ast)
            : undefined;
      const root =
        path !== undefined
          ? path.rootType
          : (rootDeclaration as AccessType | undefined);
      for (const [i, step] of steps.entries()) {
        // p[i] is what the pointer names, i of them on (CODESYS "Index access to pointers"): the type stays
        if (
          step.kind === "subscript" &&
          root &&
          resolveAccessType(
            root,
            { ...expr, accessChain: steps.slice(0, i) },
            this.accessLookup,
          )?.referenceKind === "pointer_to"
        ) {
          for (const idx of step.indices) this.checkIndex(idx, scope);
          if (step.indices.length > 1)
            this.addError(
              `A POINTER TO takes one index, p[i]; '${expr.name}' has ${step.indices.length} here`,
              expr.sourceSpan.startLine,
              expr.sourceSpan.startCol,
              expr.sourceSpan.file,
            );
          continue;
        }
        if (step.kind === "subscript" && shape) {
          for (const idx of step.indices) this.checkIndex(idx, scope);
          if (step.indices.length < shape.dims.length) {
            shape = {
              dims: shape.dims.slice(step.indices.length),
              elementTypeName: shape.elementTypeName,
            };
            const element = this.resolveNamedType(shape.elementTypeName);
            currentType =
              element &&
              ({
                typeKind: "array",
                elementType: element,
                dimensions: shape.dims.map((d) => d ?? { start: 0, end: -1 }),
              } as ArrayType);
            currentTypeName = undefined;
            continue;
          }
          currentTypeName = shape.elementTypeName;
          currentType = this.resolveNamedType(shape.elementTypeName);
          shape = resolveArrayShapeByName(shape.elementTypeName, this.ast);
          bitMember = false;
          continue;
        }
        if (!currentTypeName) {
          // a member or dereference of a row: the analyzer says what is wrong
          if (currentType?.typeKind === "array") currentType = undefined;
          for (const rest of steps.slice(i))
            if (rest.kind === "subscript")
              for (const idx of rest.indices) this.checkIndex(idx, scope);
          break;
        }
        bitMember = false;

        if (step.kind === "field") {
          // A BOOL member that is one bit of a byte (AT %Xn.b, IEC 61131-3
          // 6.4.4.7): like a bit of a variable, it has no address of its own.
          const def =
            this.symbolTables.lookupType(currentTypeName)?.declaration
              ?.definition;
          if (def?.kind === "StructDefinition") {
            const key = step.name.toUpperCase();
            const member = def.fields.find((f) =>
              f.names.some((n) => n.toUpperCase() === key),
            );
            bitMember =
              member?.addressKind === "relative" &&
              /^%X/i.test(member.address ?? "");
          }
          // Resolve struct/FB field (local AST + dependency-library FB members)
          const fieldType = this.resolveFieldTypeAnywhere(
            currentTypeName,
            step.name,
          );
          shape = fieldType
            ? resolveArrayShapeByName(fieldType, this.ast)
            : undefined;
          if (fieldType) {
            currentTypeName = fieldType;
            currentType = this.resolveNamedType(fieldType);
          } else {
            // Partial access: a bare bit index like `var.0`, or a sized part
            // like `var.%B1`, which yields BYTE rather than BOOL.
            const part = parsePartialAccess(step.name);
            if (part) {
              currentType = ELEMENTARY_TYPES[part.resultType];
              currentTypeName = part.resultType;
            } else {
              currentType = undefined;
              currentTypeName = undefined;
            }
          }
        } else if (step.kind === "subscript") {
          // Resolve array element type
          const elemType = resolveArrayElementType(currentTypeName, this.ast);
          if (elemType) {
            currentTypeName = elemType;
            currentType = this.resolveNamedType(elemType);
          } else {
            currentType = undefined;
            currentTypeName = undefined;
          }
          // Also resolve the index expressions
          for (const idx of step.indices) this.checkIndex(idx, scope);
        } else if (step.kind === "dereference") {
          shape = undefined;
          if (currentType?.typeKind === "reference") {
            currentType = (currentType as ReferenceType).referencedType;
            if (currentType.typeKind === "elementary") {
              currentTypeName = (currentType as ElementaryType).name;
            }
          } else {
            currentType = undefined;
            currentTypeName = undefined;
          }
        }
      }
      if (bitMember) expr.bitMember = true;
      else delete expr.bitMember;
    } else if (this.ast && !ofProgram) {
      // Fallback: use legacy fieldAccess + subscripts
      // Resolve subscripts (array indexing on the base variable)
      if (expr.subscripts.length > 0 && currentTypeName) {
        for (const sub of expr.subscripts) this.checkIndex(sub, scope);
        const elemType = resolveArrayElementType(currentTypeName, this.ast);
        if (elemType) {
          currentTypeName = elemType;
          currentType = this.resolveNamedType(elemType);
        }
      }

      // Resolve field access chain
      if (expr.fieldAccess.length > 0 && currentTypeName) {
        for (const field of expr.fieldAccess) {
          if (!currentTypeName) break;

          const part = parsePartialAccess(field);
          if (part) {
            // Partial access — BOOL for a bit, BYTE/WORD/DWORD for a sized part.
            currentType = ELEMENTARY_TYPES[part.resultType];
            currentTypeName = part.resultType;
          } else {
            const fieldType = this.resolveFieldTypeAnywhere(
              currentTypeName,
              field,
            );
            if (fieldType) {
              currentTypeName = fieldType;
              currentType = this.resolveNamedType(fieldType);
            } else {
              currentType = undefined;
              currentTypeName = undefined;
            }
          }
        }
      }

      // Handle dereference
      if (expr.isDereference && currentType?.typeKind === "reference") {
        currentType = (currentType as ReferenceType).referencedType;
      }
    }

    if (currentType) {
      expr.resolvedType = currentType;
    }
    return currentType;
  }

  /**
   * Rules of standard functions that ModBee's code generator enforces and
   * STruC++'s C++ output would otherwise compile, so both outputs refuse the
   * same programs (the external code generator checks them itself):
   * NE takes 2 inputs (IEC 61131-3 Table 33, 6); a negative literal N of a
   * shift or rotation is an error (Table 30 a); a string function does not
   * mix STRING or CHAR with WSTRING or WCHAR (6.6.2.5.11); LOWER_BOUND and
   * UPPER_BOUND name a dimension the array has (6.5.3).
   */
  /**
   * The dimensions of an array expression, the element arrays' included
   * (`ARRAY [1..2] OF ARRAY [1..3] OF INT` is [1..2], [1..3]), with its
   * innermost element type's name; `null` for a dimension of `ARRAY [*]`.
   * An inline array is typed `__INLINE_ARRAY_<T>`, so its bounds are read
   * from the declaration. Undefined when it is no array or is not known here.
   */
  private arrayShapeOf(
    e: Expression,
    scope: Scope,
  ):
    | { dims: Array<{ start: number; end: number } | null>; element: string }
    | undefined {
    if (!this.ast) return undefined;
    let shape: ArrayShape | undefined;
    if (
      e.kind === "VariableExpression" &&
      e.instancePath === undefined &&
      (e.accessChain ?? []).length === 0 &&
      e.subscripts.length === 0 &&
      e.fieldAccess.length === 0
    ) {
      const sym = scope.lookup(e.name);
      const decl =
        sym?.kind === "variable" || sym?.kind === "constant"
          ? sym.declaration?.type
          : undefined;
      if (decl) shape = resolveArrayShape(decl, this.ast);
    } else if (e.resolvedType?.typeKind === "array") {
      const at = e.resolvedType as ArrayType;
      shape = {
        dims: at.dimensions.map((d) =>
          Number.isFinite(d.start) && d.end >= d.start ? d : null,
        ),
        elementTypeName:
          "name" in at.elementType
            ? String((at.elementType as { name: string }).name)
            : "",
      };
    }
    if (!shape) return undefined;
    const dims = [...shape.dims];
    let element = shape.elementTypeName;
    for (let depth = 0; depth < MAX_TYPE_ALIAS_DEPTH; depth++) {
      const inner = resolveArrayShapeByName(element, this.ast);
      if (!inner) break;
      dims.push(...inner.dims);
      element = inner.elementTypeName;
    }
    return { dims, element: element.toUpperCase() };
  }

  private checkStandardCallRules(
    expr: FunctionCallExpression,
    nameUpper: string,
    scope: Scope,
  ): void {
    if (this.rules.externalCodegen === true) return;
    if (
      this.ast?.functions.some((f) => f.name.toUpperCase() === nameUpper) ===
      true
    )
      return;
    const args = stripEnEno(expr.arguments).filter((a) => !a.isOutput);
    const span = expr.sourceSpan;
    const report = (message: string): void =>
      this.addError(message, span.startLine, span.startCol, span.file);
    const named = (name: string, i: number): Expression | undefined =>
      (
        args.find((a) => a.name?.toUpperCase() === name) ??
        (args[i]?.name === undefined ? args[i] : undefined)
      )?.value;
    const intLiteral = (e: Expression | undefined): number | undefined => {
      if (e?.kind === "LiteralExpression" && typeof e.value === "number")
        return e.value;
      if (
        e?.kind === "UnaryExpression" &&
        e.operator === "-" &&
        e.operand.kind === "LiteralExpression" &&
        typeof e.operand.value === "number"
      )
        return -e.operand.value;
      return undefined;
    };
    if (nameUpper === "NE" && args.length > 2) {
      report(
        "NE takes 2 inputs: it is not extensible (IEC 61131-3 Table 33, 6)",
      );
    }
    if (["SHL", "SHR", "ROL", "ROR"].includes(nameUpper)) {
      const n = intLiteral(named("N", 1));
      if (n !== undefined && n < 0)
        report(
          `${nameUpper} shifts by a negative N: it is an error (IEC 61131-3 Table 30 a)`,
        );
    }
    if (
      [
        "CONCAT",
        "INSERT",
        "DELETE",
        "REPLACE",
        "FIND",
        "LEFT",
        "RIGHT",
        "MID",
      ].includes(nameUpper)
    ) {
      // a literal takes the width of the variables beside it; literals alone
      // are mixed when their quotes are
      const width = (e: Expression): boolean | undefined => {
        const t = e.resolvedType;
        const n =
          t?.typeKind === "elementary"
            ? (t as ElementaryType).name.toUpperCase()
            : "";
        if (n === "STRING" || n === "CHAR") return false;
        if (n === "WSTRING" || n === "WCHAR") return true;
        return undefined;
      };
      const xs = args.map((a) => a.value).filter((e) => width(e) !== undefined);
      const fixed = new Set(
        xs.filter((e) => e.kind !== "LiteralExpression").map(width),
      );
      const all = new Set(xs.map(width));
      if (fixed.size > 1 || (fixed.size === 0 && all.size > 1))
        report(
          `${nameUpper} mixes STRING or CHAR with WSTRING or WCHAR (IEC 61131-3 6.6.2.5.11); convert one, e.g. STRING_TO_WSTRING`,
        );
    }
    if (nameUpper === "LOWER_BOUND" || nameUpper === "UPPER_BOUND") {
      const dim = intLiteral(named("DIM", 1));
      const arr = named("ARR", 0);
      const shape = arr && this.arrayShapeOf(arr, scope);
      // an ARRAY [*] has its bounds only when the program runs (ModBee
      // checks a fixed array's DIM only)
      if (dim === undefined || !shape || shape.dims.includes(null)) return;
      const dims = shape.dims.length;
      if (dim < 1 || dim > dims)
        report(`${nameUpper}: the array has no dimension ${dim}`);
    }
  }

  /**
   * Infer type of a binary expression.
   */
  private inferBinaryType(
    expr: BinaryExpression,
    scope: Scope,
  ): IECType | undefined {
    // `p = THIS`
    if (expr.operator === "=" || expr.operator === "<>") {
      this.thisAsPointer(
        this.accessedTypeOf(expr.left, scope),
        expr.right,
        scope,
      );
      this.thisAsPointer(
        this.accessedTypeOf(expr.right, scope),
        expr.left,
        scope,
      );
    }
    const resolvedLeft = this.resolveExprType(expr.left, scope);
    const resolvedRight = this.resolveExprType(expr.right, scope);
    const enumMisuse = this.validateEnumOperands(
      expr,
      resolvedLeft,
      resolvedRight,
    );
    // A named value is a value of its base type (6.4.4.3), so it computes as one.
    const leftType =
      this.namedOperandBase(resolvedLeft, resolvedRight) ?? resolvedLeft;
    const rightType =
      this.namedOperandBase(resolvedRight, resolvedLeft) ?? resolvedRight;

    // A comparison is BOOL whatever its operands are, so it is typed even
    // when an operand is not (a bare enumeration value, for one). Leaving it
    // untyped let NOT's generic ANY_BIT result through to an IF condition.
    if (["=", "<>", "<", ">", "<=", ">="].includes(expr.operator)) {
      this.validateInterfaceComparison(expr, resolvedLeft, resolvedRight);
      this.checkAggregateComparison(expr, resolvedLeft, resolvedRight, scope);
      const bool = ELEMENTARY_TYPES["BOOL"];
      if (bool) expr.resolvedType = bool;
      return bool;
    }

    if (expr.operator === "AND_THEN" || expr.operator === "OR_ELSE") {
      if (
        !enumMisuse &&
        this.checkShortCircuitOperand(expr, expr.left, leftType)
      )
        this.checkShortCircuitOperand(expr, expr.right, rightType);
      const bool = ELEMENTARY_TYPES["BOOL"];
      if (bool) expr.resolvedType = bool;
      return bool;
    }

    if (leftType === undefined || rightType === undefined || enumMisuse) {
      return undefined;
    }

    let type: IECType | undefined;

    // AND/OR/XOR are bitwise on ANY_BIT (IEC 61131-3 Table 31): BOOL with
    // BOOL is BOOL, BYTE XOR BYTE is BYTE, and mixed widths take the wider.
    if (["AND", "OR", "XOR"].includes(expr.operator)) {
      const leftOk = this.checkBitOperand(expr.operator, expr.left, leftType);
      const rightOk = this.checkBitOperand(
        expr.operator,
        expr.right,
        rightType,
      );
      if (!leftOk || !rightOk) return undefined;
      type = getCommonType(leftType, rightType) ?? leftType;
    }
    // IEC 61131-3 date/time arithmetic (table 30 of the standard).
    // Date types are int64_t aliases at the C++ level so the operator-
    // overload returns IECVar<int64_t>, but the *semantic* result type
    // depends on the operands:
    //   DT/DATE/TOD - DT/DATE/TOD = TIME   (duration between two instants)
    //   DT/DATE/TOD ± TIME       = DT/DATE/TOD (instant offset)
    // Without these rules the type checker collapses DT - DT to DT,
    // which then refuses assignment to a TIME variable (the natural use
    // of the difference). This breaks RTC-style code that captures an
    // offset between two datetimes — including the Additional Function
    // Blocks library's RTC FB and any user code doing date arithmetic.
    else if (
      ["+", "-"].includes(expr.operator) &&
      isDateTimeArithmetic(leftType, rightType, expr.operator)
    ) {
      type = resolveDateTimeArithmetic(leftType, rightType, expr.operator);
    }
    // Arithmetic operators return the "wider" type
    else if (["+", "-", "*", "/", "MOD", "**"].includes(expr.operator)) {
      type = getCommonType(leftType, rightType) ?? leftType;
      // MOD is of integers (IEC 61131-3 Table 29: ANY_INT), as ModBee's code
      // generator has it; it checks this itself for its own output
      if (
        expr.operator === "MOD" &&
        this.rules.externalCodegen !== true &&
        type.typeKind === "elementary" &&
        _isTypeInCategory(type, "ANY_REAL")
      )
        this.addError(
          `operator MOD is not defined for ${(type as ElementaryType).name}`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
    } else {
      type = leftType;
    }

    if (type) expr.resolvedType = type;
    return type;
  }

  /**
   * = and <> of two structures or arrays compare them element by element, and
   * "the data types of A and B shall be the same" (IEC 61131-3 7.3.3.2.2), as
   * ModBee's code generator checks for its own output.
   */
  private checkAggregateComparison(
    expr: BinaryExpression,
    left: IECType | undefined,
    right: IECType | undefined,
    scope: Scope,
  ): void {
    if (this.rules.externalCodegen === true || !left || !right) return;
    const ls = this.arrayShapeOf(expr.left, scope);
    const rs = this.arrayShapeOf(expr.right, scope);
    // both shapes known: a side read through a member or an instance path
    // is left alone here
    if (ls && rs) {
      const text = (x: NonNullable<typeof ls>): string =>
        `ARRAY[${x.dims.map((d) => (d ? `${d.start}..${d.end}` : "*")).join(", ")}] OF ${x.element}`;
      const fits =
        // a STRING's length does not count (ModBee: assignment truncates)
        ls.element.replace(/\s*[[(].*$/, "") ===
          rs.element.replace(/\s*[[(].*$/, "") &&
        ls.dims.length === rs.dims.length &&
        ls.dims.every((d, i) => {
          const o = rs.dims[i];
          return d === null || !o || (d.start === o.start && d.end === o.end);
        });
      if (!fits)
        this.addError(
          `cannot compare ${text(ls)} with ${text(rs)}: the two sides must have the same type (IEC 61131-3 7.3.3.2.2)`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
      return;
    }
    // an inline array read through a member is typed by its element's name
    // alone: its shape is not known here
    const unknownShape = (t: IECType): boolean =>
      t.typeKind === "elementary" &&
      /^__(INLINE_ARRAY|VLA)_/i.test((t as ElementaryType).name);
    if (ls || rs || unknownShape(left) || unknownShape(right)) return;
    const aggregate = (t: IECType): boolean =>
      t.typeKind === "array" || t.typeKind === "struct";
    if (!aggregate(left) && !aggregate(right)) return;
    const same = (a: IECType, b: IECType): boolean => {
      if (a.typeKind !== b.typeKind) return false;
      if (a.typeKind === "array") {
        const x = a as ArrayType;
        const y = b as ArrayType;
        return (
          x.dimensions.length === y.dimensions.length &&
          x.dimensions.every(
            (d, i) =>
              d.start === y.dimensions[i]!.start &&
              d.end === y.dimensions[i]!.end,
          ) &&
          same(x.elementType, y.elementType)
        );
      }
      return typeNameUtil(a).toUpperCase() === typeNameUtil(b).toUpperCase();
    };
    if (!same(left, right))
      this.addError(
        `cannot compare ${typeNameUtil(left)} with ${typeNameUtil(right)}: the two sides must have the same type (IEC 61131-3 7.3.3.2.2)`,
        expr.sourceSpan.startLine,
        expr.sourceSpan.startCol,
        expr.sourceSpan.file,
      );
  }

  /**
   * The type of a bare enumerated value (`GREEN`): its enumeration, when only
   * one declares it. A name two enumerations share is left untyped; the
   * analyzer reports it as ambiguous.
   */
  private enumMemberType(
    expr: VariableExpression,
    enumType: string,
  ): IECType | undefined {
    if (this.hasMemberAccess(expr)) return undefined;
    if (this.sharedEnumMembers === undefined) {
      const seen = new Map<string, number>();
      for (const sym of this.symbolTables.globalScope.getAllSymbols()) {
        if (sym.kind !== "type" || sym.resolvedType?.typeKind !== "enum") {
          continue;
        }
        for (const v of (sym.resolvedType as EnumType).values) {
          const key = v.toUpperCase();
          seen.set(key, (seen.get(key) ?? 0) + 1);
        }
      }
      this.sharedEnumMembers = new Set(
        [...seen].filter(([, n]) => n > 1).map(([k]) => k),
      );
    }
    if (this.sharedEnumMembers.has(expr.name.toUpperCase())) return undefined;
    const type = this.symbolTables.lookupType(enumType)?.resolvedType;
    if (type?.typeKind !== "enum") return undefined;
    expr.resolvedType = type;
    return type;
  }

  /** Enumerated value names more than one global enumeration declares. */
  private sharedEnumMembers: Set<string> | undefined;

  /**
   * The base type of a named-values operand whose partner is not of its own
   * type; undefined otherwise, so `a = b` of one type stays that type.
   */
  private namedOperandBase(
    operand: IECType | undefined,
    other: IECType | undefined,
  ): IECType | undefined {
    if (operand === undefined) return undefined;
    if (other !== undefined && isSameEnum(operand, other)) return undefined;
    return namedValuesBase(operand);
  }

  /**
   * An enumerated value (IEC 61131-3 Ed.3 6.4.4.2) is compared only with one
   * of its own type, and takes no arithmetic: Table 38 admits SEL, MUX, EQ and
   * NE. A data type with named values (6.4.4.3) computes as its base type, so
   * `x = 27` and `Amber + 1` are allowed for one.
   */
  private validateEnumOperands(
    expr: BinaryExpression,
    left: IECType | undefined,
    right: IECType | undefined,
  ): boolean {
    if (left === undefined || right === undefined) return false;
    if (left.typeKind !== "enum" && right.typeKind !== "enum") return false;
    if (isGenericGroupType(left) || isGenericGroupType(right)) return false;
    const comparison = ["=", "<>", "<", ">", "<=", ">="].includes(
      expr.operator,
    );
    if (comparison && isSameEnum(left, right)) return false;
    // `{attribute 'strict'}` (CODESYS) forbids arithmetic, not comparison.
    const baseOf = comparison ? namedValuesBase : checkedNamedValuesBase;
    const asNumber = (t: IECType): boolean =>
      t.typeKind === "enum"
        ? baseOf(t) !== undefined
        : t.typeKind === "elementary" &&
          (_isTypeInCategory(t, "ANY_NUM") || _isTypeInCategory(t, "ANY_BIT"));
    if (asNumber(left) && asNumber(right)) return false;

    const plain = [left, right].find(
      (t) => t.typeKind === "enum" && baseOf(t) === undefined,
    );
    const shown = `${typeNameUtil(left)} ${expr.operator} ${typeNameUtil(right)}`;
    this.addError(
      plain === undefined
        ? `Operator '${expr.operator}' cannot combine ${shown}`
        : comparison
          ? `Cannot compare ${shown}: an enumerated value compares only with a value of its own type (IEC 61131-3 Table 38)`
          : `Operator '${expr.operator}' is not defined for the enumeration ${typeNameUtil(plain)}: IEC 61131-3 Table 38 admits only SEL, MUX, EQ and NE`,
      expr.sourceSpan.startLine,
      expr.sourceSpan.startCol,
      expr.sourceSpan.file,
    );
    return true;
  }

  /**
   * Whether an operand of AND, OR, XOR or NOT is a bit string: IEC 61131-3
   * Table 31 defines the bitwise Boolean functions (and Table 71 their ST
   * operators) for ANY_BIT only, so an integer, real or time operand is an
   * error. An integer literal without a type prefix is a bit-string literal
   * there (6.3.2, Table 5). Reports the error and returns false.
   */
  private checkBitOperand(
    operator: string,
    operand: Expression,
    type: IECType,
  ): boolean {
    if (type.typeKind !== "elementary" || isGenericGroupType(type)) {
      return true;
    }
    if (_isTypeInCategory(type, "ANY_BIT")) return true;
    // `byte + 1`: the untyped literal takes the type of the operand it is
    // combined with, so the sum is a BYTE (see typeWithLiteralOperands).
    const withLiterals = this.typeWithLiteralOperands(operand);
    if (withLiterals && _isTypeInCategory(withLiterals, "ANY_BIT")) {
      return true;
    }
    if (
      operand.kind === "LiteralExpression" &&
      operand.typePrefix === undefined &&
      operand.literalType === "INT"
    ) {
      return true;
    }
    this.addError(
      `Operator '${operator}' is defined for ANY_BIT operands only (BOOL, BYTE, WORD, DWORD, LWORD), not for ${typeNameUtil(type)}: IEC 61131-3 Table 31`,
      operand.sourceSpan.startLine,
      operand.sourceSpan.startCol,
      operand.sourceSpan.file,
    );
    return false;
  }

  /** AND_THEN and OR_ELSE combine BOOL only (CODESYS "Operator: AND_THEN"). */
  private checkShortCircuitOperand(
    expr: BinaryExpression,
    operand: Expression,
    type: IECType | undefined,
  ): boolean {
    if (type === undefined || isGenericGroupType(type)) return true;
    const bool = ELEMENTARY_TYPES["BOOL"];
    if (type.typeKind === "elementary") {
      // (BIT, which CODESYS takes here too, is refused where it is declared)
      const name = (type as ElementaryType).name.toUpperCase();
      if (name === "BOOL" || name === "BIT") return true;
      if (bool && untypedIntegerFits(operand, bool)) return true;
    }
    const plain = expr.operator === "AND_THEN" ? "AND" : "OR";
    this.addError(
      `operator ${expr.operator} needs BOOL on both sides, not ${typeNameUtil(type)}${_isTypeInCategory(type, "ANY_BIT") ? `: ${plain} takes bit strings` : ""}`,
      operand.sourceSpan.startLine,
      operand.sourceSpan.startCol,
      operand.sourceSpan.file,
    );
    return false;
  }

  /**
   * Infer type of a unary expression.
   */
  private inferUnaryType(
    expr: UnaryExpression,
    scope: Scope,
  ): IECType | undefined {
    const operandType = this.resolveExprType(expr.operand, scope);

    if (operandType === undefined) {
      return undefined;
    }

    let type: IECType | undefined;
    if (expr.operator === "NOT") {
      if (!this.checkBitOperand("NOT", expr.operand, operandType)) {
        return undefined;
      }
      // NOT preserves the operand type for bit types (NOT BYTE returns BYTE)
      type = operandType;
    } else {
      // Unary + and - preserve the operand type
      type = operandType;
    }

    if (type) expr.resolvedType = type;
    return type;
  }

  /**
   * Infer type of a function call expression.
   */
  /**
   * A call in an expression that has no value there: of a block instance, whose outputs are read after a call by a
   * statement (IEC 61131-3 7.3.3.2.4), of a block's type, of a program; or whose result is taken apart where it is
   * called (`F(x).a`). True when it was refused.
   */
  private checkCallHasValue(
    expr: FunctionCallExpression | MethodCallExpression,
    scope: Scope,
  ): boolean {
    if (this.statementCall === expr) return false;
    const fail = (message: string): true => {
      this.addError(
        message,
        expr.sourceSpan.startLine,
        expr.sourceSpan.startCol,
        expr.sourceSpan.file,
      );
      return true;
    };
    const path = expr.resultPath;
    if (expr.kind === "FunctionCallExpression") {
      const at = expr.instance;
      const written =
        at?.kind === "VariableExpression"
          ? `${at.name}${(at.accessChain ?? [])
              .map((s) =>
                s.kind === "field"
                  ? `.${s.name}`
                  : s.kind === "subscript"
                    ? "[...]"
                    : "^",
              )
              .join("")}`
          : expr.functionName;
      const [head, ...rest] = expr.functionName.split(".");
      const named: Expression = at ?? {
        kind: "VariableExpression",
        sourceSpan: expr.sourceSpan,
        name: head!,
        subscripts: [],
        fieldAccess: rest,
        isDereference: false,
      };
      // a function is called by its name also where a variable has that name
      const called =
        !at && this.symbolTables.lookupFunction(expr.functionName)
          ? undefined
          : this.accessedTypeOf(named, scope);
      const type =
        called !== undefined &&
        called.arrayDimensions === undefined &&
        (called.referenceKind === "none" ||
          called.referenceKind === "reference_to")
          ? this.symbolTables.lookupFunctionBlock(called.name)
          : undefined;
      if (type) {
        const output =
          path ??
          (type.declaration.varBlocks
            .filter((b) => b.blockType === "VAR_OUTPUT")
            .flatMap((b) => b.declarations.flatMap((d) => d.names))
            .concat(type.outputs.map((o) => o.name))
            .map((n) => `.${n}`)[0] ||
            undefined);
        return fail(
          `'${written}' is an instance of function block '${type.name}': call it as a statement, ${written}(...);` +
            `${output ? ` and read its output after it, ${written}${output}` : " it has no value"} (IEC 61131-3 7.3.3.2.4)`,
        );
      }
      if (at)
        return fail(
          `'${written}' is no instance of a function block: only a function, a method or a block instance can be called`,
        );
      const own = scope.lookup(expr.functionName);
      if (own?.kind === "functionBlock")
        return fail(
          `'${written}' is a function block, not an instance of one: declare an instance, call it as a statement and read its output after it (IEC 61131-3 7.3.3.2.4)`,
        );
      if (own?.kind === "program")
        return fail(
          `'${written}' is a program: call it as a statement, ${written}(...); it has no value`,
        );
      if (path)
        return fail(
          `'${written}(...)${path}': assign the result of the call to a variable first, and read '${path}' of that`,
        );
    } else if (path)
      return fail(
        `'${expr.methodName}(...)${path}': assign the result of the call to a variable first, and read '${path}' of that`,
      );
    return false;
  }

  private inferFunctionCallType(
    expr: FunctionCallExpression,
    scope: Scope,
  ): IECType | undefined {
    // Resolve argument expressions; an input a formal call leaves out has no
    // expression of its own: it takes the type the call gives it
    for (const arg of expr.arguments) {
      if (arg.defaulted === true) continue;
      this.resolveExprType(arg.value, scope);
    }
    this.validateReferenceArguments(expr, scope);
    this.validateEnumArguments(expr, scope);
    this.validateInterfaceArguments(
      expr.arguments,
      this.calleeInputBlocks(expr, scope),
      scope,
      expr.functionName,
    );

    if (this.checkCallHasValue(expr, scope)) return undefined;
    const nameUpper = expr.functionName.toUpperCase();
    // An instance named like a function is the block: a variable is nearer
    // than the functions (IEC 61131-3 6.9.1). Its call has no value.
    const near = scope.lookup(expr.functionName);
    if (
      near?.kind === "variable" &&
      this.symbolTables.lookupFunctionBlock(
        near.declaration?.type?.name ?? "",
      ) !== undefined
    ) {
      return undefined;
    }
    this.checkStandardCallRules(expr, nameUpper, scope);

    if (
      nameUpper === "__ISVALIDREF" ||
      nameUpper === "__QUERYINTERFACE" ||
      nameUpper === "__QUERYPOINTER"
    ) {
      this.checkCodesysReferenceOperator(nameUpper, expr, scope);
      const bool = ELEMENTARY_TYPES["BOOL"];
      if (bool) expr.resolvedType = bool;
      return bool;
    }

    // Check user-defined functions in symbol tables

    const funcSymbol = this.symbolTables.lookupFunction(expr.functionName);
    if (funcSymbol !== undefined) {
      // A function of this unit: an omitted in-out is refused, as for a
      // method (a library function's declaration is a placeholder).
      // a function without function result (IEC 61131-3 Table 20 3) is
      // called as a statement: it has no value
      if (
        funcSymbol.declaration?.returnType.name.toUpperCase() === "VOID" &&
        this.statementCall !== expr
      ) {
        this.addError(
          `'${nameUpper}' has no result: call it as a statement and read its outputs with '=>'`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
      }
      if (
        funcSymbol.declaration !== undefined &&
        this.ast?.functions.includes(funcSymbol.declaration) === true
      ) {
        this.checkOmittedArguments(
          funcSymbol.declaration,
          stripEnEno(expr.arguments),
          expr,
        );
      }
      let returnType = funcSymbol.returnType;
      // Overloaded standard functions are published in the builtin stdlib
      // manifest with their generic return *constraint* (e.g. NOT -> ANY_BIT,
      // ADD -> ANY_NUM). When the IEC signature says the result type matches
      // the first argument, refine that generic to the concrete operand type
      // so downstream checks see a real type — e.g. NOT(BOOL) -> BOOL, which
      // the EN-input check (and bit/num operand rules) require.
      if (returnType && isGenericGroupType(returnType) && this.stdRegistry) {
        const desc = this.stdRegistry.lookup(nameUpper);
        if (desc?.returnMatchesFirstParam) {
          const firstArgType = firstGivenType(expr, desc);
          if (firstArgType) returnType = firstArgType;
        }
      }
      if (returnType && isGenericGroupType(returnType)) {
        returnType =
          this.derivedGenericResult(expr, funcSymbol.parameters, returnType) ??
          returnType;
      }
      expr.resolvedType = returnType;
      return returnType;
    }

    // Validate standard function argument types (after resolving args)
    const operation = this.temporalOperation(expr, scope);
    if (operation !== undefined) return operation;

    this.validateFunctionCallArgs(expr, scope);

    // Check standard function registry for return type
    if (this.stdRegistry) {
      // Check conversion functions (e.g., INT_TO_REAL → REAL)
      const conv = this.stdRegistry.resolveConversion(nameUpper);
      if (conv) {
        const value = expr.arguments[0]?.value;
        if (value && !this.judged.has(value)) {
          this.judged.add(value);
          this.isOtherKind(
            { name: conv.fromType, referenceKind: "none" },
            value,
            scope,
          );
        }
        const retType = ELEMENTARY_TYPES[conv.toType.toUpperCase()];
        if (retType) {
          expr.resolvedType = retType;
          return retType;
        }
      }

      // Check standard functions
      const desc = this.stdRegistry.lookup(nameUpper);
      if (desc) {
        // Specific return type
        if (desc.specificReturnType) {
          const retType =
            ELEMENTARY_TYPES[desc.specificReturnType.toUpperCase()];
          if (retType) {
            expr.resolvedType = retType;
            return retType;
          }
        }
        // Return matches first parameter (skipping EN/ENO — they're not part
        // of the declared signature).
        if (desc.returnMatchesFirstParam) {
          const firstArgType = firstGivenType(expr, desc);
          if (firstArgType) {
            expr.resolvedType = firstArgType;
            return firstArgType;
          }
        }
      }
    }

    // Could be a function block invocation (treated as statement, no return)
    const fbInstance = scope.lookup(expr.functionName);
    if (fbInstance?.kind === "variable") {
      const type = fbInstance.declaration?.type as AccessType | undefined;
      const kind = type && this.kindOf(this.storedType(type));
      if (
        expr.instance === undefined &&
        (kind === "elementary" || kind === "enum" || kind === "struct") &&
        // a standard function or a method of the name is what is called
        !this.stdRegistry?.lookup(nameUpper) &&
        !this.stdRegistry?.resolveConversion(nameUpper) &&
        !this.findMethodInChain(this.currentFb?.name, expr.functionName)
      ) {
        this.addError(
          `'${expr.functionName}' is ${this.typeText(type!)}, no instance of a function block: only a function, a method or a block instance can be called`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
      }
      return undefined;
    }

    // Check if it's a standard function even without the registry
    // (the function might be known via the symbol table from library loading)
    const globalSymbol = this.symbolTables.globalScope.lookup(
      expr.functionName,
    );
    if (globalSymbol?.kind === "functionBlock") {
      return undefined; // FB invocation, no direct return type
    }
    // A program called by name (CODESYS, TwinCAT: `Prg(in := 1, out => x)`):
    // the one set of values the program has; its arguments are checked as a
    // block's. Only with the codesys option (or an external code generator).
    if (
      globalSymbol?.kind === "program" &&
      (this.rules.codesys || this.rules.externalCodegen)
    ) {
      return undefined;
    }

    // `inst.M()` reaches here as one FunctionCallExpression named "INST.M"
    // rather than as a MethodCallExpression, so the dotted form is resolved
    // here too: find the instance's declared type, then the method on it or on
    // anything that type extends.
    const dot = expr.functionName.lastIndexOf(".");
    if (dot > 0) {
      const objName = expr.functionName.slice(0, dot);
      const objSymbol = scope.lookup(objName);
      const objUpper = objName.toUpperCase();
      // THIS resolves to the enclosing type, SUPER to the type it extends —
      // the ast-builder spells `SUPER^.M()` as one name, "SUPER.M".
      const fbTypeName =
        objUpper === "THIS"
          ? this.currentFb?.name
          : objUpper === "SUPER"
            ? this.currentFb?.extends
            : objSymbol?.kind === "variable"
              ? objSymbol.declaration?.type?.name
              : undefined;
      const dotted = this.findMethodInChain(
        fbTypeName,
        expr.functionName.slice(dot + 1),
      );
      if (dotted) {
        this.checkMethodInExpression(dotted, expr);
        this.checkOmittedArguments(dotted, expr.arguments, expr);
        this.checkMethodArguments(dotted, expr.arguments);
        const retType = this.methodReturnType(dotted);
        if (retType) expr.resolvedType = retType;
        return retType;
      }
      if (fbTypeName !== undefined && this.ast) {
        const iface = findInterface(this.ast, fbTypeName);
        if (iface) {
          this.addError(
            `INTERFACE '${iface.name}' has no method '${expr.functionName.slice(dot + 1)}'`,
            expr.sourceSpan.startLine,
            expr.sourceSpan.startCol,
            expr.sourceSpan.file,
          );
        }
      }
      // A deeper access or a namespaced library name is left alone rather than
      // reported as undeclared on a guess.
      return undefined;
    }

    // `SUPER^()` — the parent body call — reaches here as a bare name, since
    // the ast-builder gives it no method to qualify it with. It runs the base
    // type's body and yields no value.
    if (nameUpper === "SUPER") return undefined;

    // A method of the enclosing type, called by bare name. Resolved here
    // rather than left to C++ this-> lookup, which accepts it either way — so
    // a misspelling would be reported against generated code.
    const ownMethod = this.findMethodInChain(
      this.currentFb?.name,
      expr.functionName,
    );
    if (ownMethod) {
      this.checkMethodInExpression(ownMethod, expr);
      this.checkOmittedArguments(ownMethod, expr.arguments, expr);
      this.checkMethodArguments(ownMethod, expr.arguments);
      const retType = this.methodReturnType(ownMethod);
      if (retType) expr.resolvedType = retType;
      return retType;
    }

    // A conversion to or from an enumeration (CODESYS): `TO_<E>(x)` and
    // `<T>_TO_<E>(x)` give the member whose integer value is x; `<E>_TO_<T>(e)`
    // the member's integer value.
    const enumConversion = this.enumConversionType(nameUpper);
    if (enumConversion !== undefined) {
      for (const arg of expr.arguments) this.resolveExprType(arg.value, scope);
      expr.resolvedType = enumConversion;
      return enumConversion;
    }

    // A registry entry proves the function exists even when the checks above
    // could not narrow its result. SEL and LIMIT take theirs from a later
    // parameter, so they arrive unresolved and are not undeclared names.
    if (
      this.stdRegistry?.lookup(nameUpper) ??
      this.stdRegistry?.resolveConversion(nameUpper)
    ) {
      return undefined;
    }

    // Nothing resolved the name. Left alone it would be emitted verbatim and
    // fail in the C++ compiler with no ST source location — or be rescued by
    // C++ name lookup and never fail at all.
    this.addError(
      `Unknown function '${expr.functionName}'`,
      expr.sourceSpan.startLine,
      expr.sourceSpan.startCol,
      expr.sourceSpan.file,
    );
    return undefined;
  }

  /**
   * The result of a generic function whose parameters of the result's generic
   * type all receive one derived type (SEL or MUX of an enumeration): that
   * type. Elementary operands keep the generic result.
   */
  private derivedGenericResult(
    expr: FunctionCallExpression,
    params: VariableSymbol[],
    returnType: IECType,
  ): IECType | undefined {
    const generic = typeNameUtil(returnType).toUpperCase();
    const userArgs = stripEnEno(expr.arguments);
    let found: IECType | undefined;
    let position = 0;
    for (const arg of userArgs) {
      const param =
        arg.name !== undefined
          ? params.find((p) => p.name.toUpperCase() === arg.name!.toUpperCase())
          : params[position++];
      if (param?.type === undefined) continue;
      if (typeNameUtil(param.type).toUpperCase() !== generic) continue;
      const argType = arg.value.resolvedType;
      if (argType === undefined || isGenericGroupType(argType)) continue;
      if (argType.typeKind === "elementary") return undefined;
      if (found === undefined) found = argType;
      else if (
        typeNameUtil(found).toUpperCase() !==
        typeNameUtil(argType).toUpperCase()
      ) {
        return undefined;
      }
    }
    return found;
  }

  /**
   * Infer type of a method call expression (e.g., fb.method(args)).
   */
  /**
   * IEC 61131-3 6.6.5.4.5: "A method without result shall not be called
   * inside an expression."
   */
  private checkMethodInExpression(
    method: MethodDeclaration,
    expr: FunctionCallExpression | MethodCallExpression,
  ): void {
    if (
      method.returnType !== undefined &&
      method.returnType.name.toUpperCase() !== "VOID"
    ) {
      return;
    }
    if (this.statementCall === expr) return;
    this.addError(
      `Method '${method.name}' has no result: call it as a statement and read its outputs with '=>' (IEC 61131-3 6.6.5.4.5)`,
      expr.sourceSpan.startLine,
      expr.sourceSpan.startCol,
      expr.sourceSpan.file,
    );
  }

  private inferMethodCallType(
    expr: MethodCallExpression,
    scope: Scope,
  ): IECType | undefined {
    // Resolve the object expression
    const objType = this.resolveExprType(expr.object, scope);

    // Resolve argument expressions
    for (const arg of expr.arguments) {
      this.resolveExprType(arg.value, scope);
    }

    if (this.checkCallHasValue(expr, scope)) return undefined;
    if (!objType || !this.ast) return undefined;

    // Get the type name for the object
    let objTypeName: string | undefined;
    if (objType.typeKind === "elementary") {
      objTypeName = (objType as ElementaryType).name;
    } else if (expr.object.kind === "VariableExpression") {
      const sym = scope.lookup(expr.object.name);
      if (sym?.kind === "variable") {
        objTypeName = sym.declaration?.type?.name;
      }
    }

    if (!objTypeName) return undefined;
    if (ELEMENTARY_TYPES[objTypeName.toUpperCase()]) {
      this.addError(
        `'${expr.methodName}': ${objTypeName.toUpperCase()} is not a block or an interface, so it has no methods`,
        expr.sourceSpan.startLine,
        expr.sourceSpan.startCol,
        expr.sourceSpan.file,
      );
      return undefined;
    }

    // The method may be declared on the object's own type or inherited from
    // anything it EXTENDS, so this walks the chain rather than one level.
    const method = this.findMethodInChain(objTypeName, expr.methodName);
    if (!method) {
      const iface = findInterface(this.ast, objTypeName);
      if (iface) {
        this.addError(
          `INTERFACE '${iface.name}' has no method '${expr.methodName}'`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
      } else {
        this.reportUnknownBlockMethod(objTypeName, expr.methodName, expr);
      }
    }
    if (method) {
      this.checkMethodInExpression(method, expr);
      this.checkOmittedArguments(method, expr.arguments, expr);
      this.checkMethodArguments(method, expr.arguments);
      this.validateInterfaceArguments(
        expr.arguments,
        method.varBlocks,
        scope,
        expr.object.kind === "VariableExpression"
          ? expr.object.name
          : undefined,
      );
      const retType = this.methodReturnType(method);
      if (retType) {
        expr.resolvedType = retType;
        return retType;
      }
    }

    return undefined;
  }

  // ===========================================================================
  // Statement Type Validation (Sub-Phase C)
  // ===========================================================================

  /**
   * The initial value of a POINTER TO or REF_TO variable: the address of a
   * variable that lives at least as long as the pointer. `ADR(v)` for a
   * POINTER TO (CODESYS "Operator: ADR", "Data Type: POINTER TO": ADR may
   * initialise a pointer in its declaration), `REF(v)` for a REF_TO (IEC
   * 61131-3 Ed.3 6.4.4.10.2: "the address of an already declared variable").
   * `v` is a global or a variable of the same POU: not an in-out (bound per
   * call), and not a VAR_TEMP unless the pointer is one too. REF() of a
   * VAR_TEMP or a function's variable is refused (6.4.4.10.3).
   */
  private checkAddressInitializer(
    init: Expression,
    outerKind: "ref_to" | "pointer_to",
    block: VarBlock,
    blocks: VarBlock[],
    scope: Scope,
    transient: boolean,
    declType?: TypeReference,
  ): void {
    const fail = (message: string): void =>
      this.addError(
        message,
        init.sourceSpan.startLine,
        init.sourceSpan.startCol,
        init.sourceSpan.file,
      );
    const op = outerKind === "ref_to" ? "REF" : "ADR";
    const kindText = outerKind === "ref_to" ? "REF_TO" : "POINTER TO";
    let operand: Expression | undefined;
    if (outerKind === "ref_to" && init.kind === "RefExpression") {
      operand = init.operand;
    } else if (
      outerKind === "pointer_to" &&
      init.kind === "FunctionCallExpression" &&
      init.functionName.toUpperCase() === "ADR" &&
      init.arguments.length === 1
    ) {
      operand = init.arguments[0]!.value;
    }
    if (operand === undefined || operand.kind !== "VariableExpression") {
      fail(
        `A ${kindText} variable is initialised with ${op}(variable) or NULL`,
      );
      return;
    }
    this.resolveExprType(init, scope);
    // `ADR(THIS^)` in a block's own declaration
    if (isOwnInstance(operand) && this.currentFb && outerKind === "pointer_to")
      return;
    const indices = [
      ...operand.subscripts,
      ...(operand.accessChain ?? []).flatMap((s) =>
        s.kind === "subscript" ? s.indices : [],
      ),
    ];
    const free = indices.find(
      (i) => this.constantInteger(i, scope) === undefined,
    );
    if (free) {
      this.addError(
        `An index of ${op}() in an initial value is a constant`,
        free.sourceSpan.startLine,
        free.sourceSpan.startCol,
        free.sourceSpan.file,
      );
      return;
    }
    if (outerKind === "ref_to" && declType !== undefined) {
      // A REF_TO holds only a reference to its declared type (6.4.4.10.3).
      this.validateReferenceValue(
        {
          chain: declType.referenceChain ?? ["ref_to"],
          base: declType.name,
        },
        init,
        scope,
      );
    }
    const rootUpper = operand.name.toUpperCase();
    const owner = blocks.find((b) =>
      b.declarations.some((d) =>
        d.names.some((n) => n.toUpperCase() === rootUpper),
      ),
    );
    if (owner === undefined) {
      // Not a variable of this POU: a global (as VAR_EXTERNAL elsewhere, or a
      // file-level global), else the general check reports it.
      const sym = scope.lookup(operand.name);
      const constant =
        sym?.kind === "constant" &&
        this.symbolTables.globalScope.lookup(operand.name) === sym;
      if (!constant && (sym?.kind !== "variable" || sym.isGlobal !== true)) {
        fail(
          `${op}() in an initial value takes a global or a variable of the same POU; '${operand.name}' is neither`,
        );
      }
      return;
    }
    if (owner.blockType === "VAR_IN_OUT") {
      fail(
        `${op}() in an initial value cannot take the in-out '${operand.name}': it is bound anew at every call`,
      );
      return;
    }
    const temp = (b: VarBlock): boolean => b.blockType === "VAR_TEMP";
    if (
      outerKind === "ref_to" &&
      !this.rules.codesys &&
      isTemporaryBlock(owner, transient)
    ) {
      fail(
        `REF() cannot take the temporary variable '${operand.name}' (IEC 61131-3 6.4.4.10.3)`,
      );
      return;
    }
    if (temp(owner) && !temp(block)) {
      fail(
        `${op}() in an initial value cannot take the VAR_TEMP '${operand.name}': it would outlive it`,
      );
    }
  }

  /**
   * IEC 61131-3 6.4.4.10.3: "Applying the REF() operator to a temporary
   * variable (e.g. variables of any VAR_TEMP section and any variables inside
   * functions) is not permitted." A method's variables and result are
   * temporary "like the variables of a function" (6.6.5.3, rule 9). Nor may
   * it take EN or ENO (6.6.1.5, rule 8). The initial values of declarations
   * are checked in checkAddressInitializer.
   *
   * CODESYS compiles REF= and ADR() of a function's or method's variable;
   * its static analysis flags only the address carried out of the call, to a
   * variable that outlives it (SA0021, "Transporting the address of a
   * temporary variable"). With the `codesys` rule that is a warning, and the
   * address kept in another temporary is accepted.
   */
  private checkRefOfTemporaries(
    body: readonly Statement[],
    blocks: readonly VarBlock[],
    transient: boolean,
    resultName?: string,
  ): void {
    const temporaries = new Set<string>();
    const own = new Set<string>();
    for (const block of blocks) {
      for (const decl of block.declarations) {
        for (const n of decl.names) {
          own.add(n.toUpperCase());
          if (isTemporaryBlock(block, transient))
            temporaries.add(n.toUpperCase());
        }
      }
    }
    if (transient && resultName !== undefined) {
      const upper = resultName.toUpperCase();
      if (!own.has(upper)) temporaries.add(upper);
    }
    if (this.rules.codesys) {
      this.checkTemporaryAddressEscapes(body, blocks, transient, temporaries);
    }
    for (const stmt of body) {
      walkAST(stmt, (node) => {
        if (node.kind !== "RefExpression") return;
        const operand = (node as RefExpression).operand;
        if (operand.kind !== "VariableExpression" || operand.isDereference)
          return;
        if ((operand.accessChain ?? []).some((s) => s.kind === "dereference"))
          return;
        const upper = operand.name.toUpperCase();
        const bare =
          operand.fieldAccess.length === 0 &&
          (operand.accessChain ?? []).length === 0;
        if (bare && (upper === "EN" || upper === "ENO")) {
          this.addError(
            `REF() cannot take '${operand.name}' (IEC 61131-3 6.6.1.5, rule 8)`,
            node.sourceSpan.startLine,
            node.sourceSpan.startCol,
            node.sourceSpan.file,
          );
          return;
        }
        if (!temporaries.has(upper) || this.rules.codesys) return;
        this.addError(
          `REF() cannot take the temporary variable '${operand.name}' (IEC 61131-3 6.4.4.10.3)`,
          node.sourceSpan.startLine,
          node.sourceSpan.startCol,
          node.sourceSpan.file,
        );
      });
    }
  }

  /**
   * CODESYS SA0021: the address of a temporary variable, `REF(t)` or
   * `ADR(t)`, assigned with `:=` or `REF=` to a variable that outlives the
   * call (a global, an in-out, an output, the result, an instance's
   * variable): after the call it points at memory another call reuses.
   */
  private checkTemporaryAddressEscapes(
    body: readonly Statement[],
    blocks: readonly VarBlock[],
    transient: boolean,
    temporaries: ReadonlySet<string>,
  ): void {
    // Variables the address may be kept in: those that end with the call.
    const shortLived = new Set<string>();
    for (const block of blocks) {
      const lives =
        block.blockType === "VAR_TEMP" ||
        (transient &&
          (block.blockType === "VAR" || block.blockType === "VAR_INPUT"));
      if (!lives) continue;
      for (const decl of block.declarations) {
        for (const n of decl.names) shortLived.add(n.toUpperCase());
      }
    }
    const addressOf = (e: Expression): VariableExpression | undefined => {
      let operand: Expression | undefined;
      if (e.kind === "RefExpression") operand = e.operand;
      else if (
        e.kind === "FunctionCallExpression" &&
        e.functionName.toUpperCase() === "ADR" &&
        e.arguments.length === 1
      ) {
        operand = e.arguments[0]!.value;
      }
      if (operand?.kind !== "VariableExpression" || operand.isDereference)
        return undefined;
      if ((operand.accessChain ?? []).some((s) => s.kind === "dereference"))
        return undefined;
      return temporaries.has(operand.name.toUpperCase()) ? operand : undefined;
    };
    for (const stmt of body) {
      walkAST(stmt, (node) => {
        let target: Expression;
        let value: Expression;
        if (node.kind === "AssignmentStatement") {
          ({ target, value } = node as AssignmentStatement);
        } else if (node.kind === "RefAssignStatement") {
          const r = node as RefAssignStatement;
          target = r.target;
          value = r.source;
        } else return;
        const operand = addressOf(value);
        if (operand === undefined || target.kind !== "VariableExpression")
          return;
        if (
          shortLived.has(target.name.toUpperCase()) &&
          !target.isDereference &&
          !(target.accessChain ?? []).some((s) => s.kind === "dereference")
        )
          return;
        this.addWarning(
          `The address of the temporary variable '${operand.name}' is kept in '${target.name}', which outlives the call (CODESYS SA0021; IEC 61131-3 6.4.4.10.3 does not permit REF() of a temporary)`,
          value.sourceSpan.startLine,
          value.sourceSpan.startCol,
          value.sourceSpan.file,
        );
      });
    }
  }

  /**
   * Walk variable declarations and validate every initialiser against the
   * declared type. Without this pass, nonsense like `WSTRING := 'foo'`
   * (STRING literal into a WSTRING variable) reaches codegen unchecked,
   * surfacing as a confusing C++ "no matching function for call to
   * IECWStringVar(const char[N])" instead of a proper IEC type error
   * pointing at the declaration.
   *
   * The check delegates to the same `validateAssignment` used for
   * assignment statements — no separate compatibility rules — so anything
   * the standard considers an implicit assignment also passes here.
   */
  private checkVarBlocks(
    blocks: VarBlock[],
    scope: Scope,
    transient = false,
  ): void {
    for (const block of blocks) {
      for (const decl of block.declarations) {
        if (decl.initArguments) this.checkInitArguments(decl, scope);
        if (!decl.initialValue) continue;
        const outerKind = decl.type.referenceKind;
        if (decl.refInitialized && outerKind !== "reference_to") {
          this.addError(
            `REF= gives a REFERENCE TO what it refers to; '${(decl.declaredNames ?? decl.names)[0]}' is not one, so its initial value is written with :=`,
            decl.initialValue.sourceSpan.startLine,
            decl.initialValue.sourceSpan.startCol,
            decl.initialValue.sourceSpan.file,
          );
          continue;
        }
        if (this.thisAsPointer(decl.type, decl.initialValue, scope)) continue;

        if (
          (outerKind === "ref_to" || outerKind === "pointer_to") &&
          !isNullInitializer(decl.initialValue)
        ) {
          this.checkAddressInitializer(
            decl.initialValue,
            outerKind,
            block,
            blocks,
            scope,
            transient,
            decl.type,
          );
          continue;
        }
        if (
          outerKind === "reference_to" &&
          (decl.refInitialized || this.accessedTypeOf(decl.initialValue, scope))
        ) {
          this.resolveExprType(decl.initialValue, scope);
          this.checkBinding(decl.type, decl.initialValue, scope);
          continue;
        }
        // An interface variable starts as NULL, an instance or another
        // interface variable (Interface_Spec_Init, 6.6.6.5.1).
        const iface =
          this.ast && decl.type.arrayDimensions === undefined
            ? findInterface(this.ast, decl.type.name)
            : undefined;
        if (iface) {
          this.validateInterfaceAssignment(
            {
              typeKind: "elementary",
              name: iface.name,
              sizeBits: 0,
            } as ElementaryType,
            this.resolveExprType(decl.initialValue, scope),
            decl.initialValue,
            scope,
          );
          continue;
        }
        const targetType = ELEMENTARY_TYPES[decl.type.name.toUpperCase()];
        // An elementary one is checked as an assignment (below); any other
        // element by element (checkInitializerValues).
        if (!targetType || decl.type.arrayDimensions !== undefined) {
          this.checkInitializerValues(decl.type, decl.initialValue, scope, 0, {
            block,
            blocks,
            transient,
          });
          continue;
        }
        const valueType = this.resolveExprType(decl.initialValue, scope);
        if (!valueType) continue;
        this.validateAssignment(
          targetType,
          valueType,
          // Synthetic VariableExpression for the diagnostic anchor: gives
          // validateAssignment a target.name to mention in the error.
          {
            kind: "VariableExpression",
            sourceSpan: decl.sourceSpan,
            name: decl.names[0] ?? "<unnamed>",
            fieldAccess: [],
            subscripts: [],
            isDereference: false,
          },
          decl.initialValue,
        );
      }
    }
  }

  /**
   * The type of property `name` of a block (own or inherited) or of an
   * interface (own or inherited), or undefined.
   */
  private propertyType(typeName: string, name: string): string | undefined {
    return this.propertyRef(typeName, name)?.name;
  }
  private propertyRef(
    typeName: string,
    name: string,
  ): TypeReference | undefined {
    if (!this.ast) return undefined;
    const wanted = name.toUpperCase();
    const seen = new Set<string>();
    let fb = findFunctionBlock(this.ast, typeName);
    while (fb !== undefined && !seen.has(fb.name.toUpperCase())) {
      seen.add(fb.name.toUpperCase());
      const own = fb.properties.find((p) => p.name.toUpperCase() === wanted);
      if (own) return own.type;
      fb =
        fb.extends !== undefined
          ? findFunctionBlock(this.ast, fb.extends)
          : undefined;
    }
    if (findInterface(this.ast, typeName) === undefined) return undefined;
    for (const owner of interfaceClosure(this.ast, [typeName])) {
      const prop = findInterface(this.ast, owner)?.properties?.find(
        (p) => p.name.toUpperCase() === wanted,
      );
      if (prop) return prop.type;
    }
    return undefined;
  }

  /**
   * Structure `derived` EXTENDS `base`, directly or through other structures
   * (CODESYS "Data Structure: STRUCT"): a reference to the base may refer to
   * it, as one to a base block may refer to a derived instance (IEC 61131-3
   * 6.4.4.10.1).
   */
  private structExtends(derived: string, base: string): boolean {
    const wanted = base.toUpperCase();
    const seen = new Set<string>();
    let current: string | undefined = derived;
    while (current !== undefined && !seen.has(current.toUpperCase())) {
      seen.add(current.toUpperCase());
      const def: TypeDefinition | undefined =
        this.symbolTables.lookupType(current)?.declaration?.definition;
      if (def?.kind !== "StructDefinition") return false;
      current = def.extends;
      if (current?.toUpperCase() === wanted) return true;
    }
    return false;
  }

  /** Whether the function block `derived` EXTENDS `base`, through library blocks too. */
  private blockExtends(derived: string, base: string): boolean {
    return this.blockLineage(derived, base) !== undefined;
  }

  /**
   * The blocks from `derived` up to, not including, `base`, nearest first;
   * undefined when `derived` does not EXTEND `base`.
   */
  private blockLineage(
    derived: string,
    base: string,
  ): FunctionBlockSymbol[] | undefined {
    const wanted = base.toUpperCase();
    const lineage: FunctionBlockSymbol[] = [];
    let current = this.symbolTables.lookupFunctionBlock(derived);
    while (current && !lineage.includes(current)) {
      lineage.push(current);
      const parent: string | undefined =
        current.declaration.extends ?? current.libraryExtends;
      if (parent === undefined || parent === "") return undefined;
      if (parent.toUpperCase() === wanted) return lineage;
      current = this.symbolTables.lookupFunctionBlock(parent);
    }
    return undefined;
  }

  /** The first in-out a block derived from `base` adds over it, if any. */
  private addedInOut(derived: string, base: string): string | undefined {
    for (const block of this.blockLineage(derived, base) ?? []) {
      const blocks = block.declaration.varBlocks;
      if (blocks.length > 0) {
        const own = blocks.find((b) => b.blockType === "VAR_IN_OUT");
        if (own?.declarations[0]) return own.declarations[0].names[0];
        continue;
      }
      // A library block lists its inherited in-outs with its own.
      const parent = block.libraryExtends
        ? this.symbolTables.lookupFunctionBlock(block.libraryExtends)
        : undefined;
      const inherited = new Set(
        (parent?.inouts ?? []).map((v) => v.name.toUpperCase()),
      );
      const own = block.inouts.find(
        (v) => !inherited.has(v.name.toUpperCase()),
      );
      if (own) return own.name;
    }
    return undefined;
  }

  /**
   * The declared type of a variable named directly or through structure /
   * block members (`r`, `fb.r`), or undefined for anything else.
   */
  private declaredTypeRefOf(
    expr: Expression,
    scope: Scope,
  ): TypeReference | undefined {
    if (expr.kind !== "VariableExpression" || !this.ast) return undefined;
    if (expr.isDereference || expr.subscripts.length > 0) return undefined;
    const steps =
      expr.accessChain ??
      expr.fieldAccess.map((name) => ({ kind: "field" as const, name }));
    const sym = scope.lookup(expr.name);
    let type = sym?.kind === "variable" ? sym.declaration?.type : undefined;
    for (const step of steps) {
      if (type === undefined || step.kind !== "field") return undefined;
      type = resolveFieldDeclaration(type.name, step.name, this.ast)?.type;
    }
    return type;
  }

  /** {@link declaredTypeRefOf}, also through array elements (`a[i]`, `m[i, j].r`) and `p^`; not an array or a row. */
  private accessedTypeOf(
    expr: Expression,
    scope: Scope,
  ): AccessType | undefined {
    if (expr.kind !== "VariableExpression") return undefined;
    const plain = this.declaredTypeRefOf(expr, scope);
    if (plain) return plain;
    const sym = scope.lookup(expr.name);
    const base = sym?.kind === "variable" ? sym.declaration?.type : undefined;
    if (!base || expr.resolvedType?.typeKind === "array") return undefined;
    // a row of an ARRAY[*, *]: fewer indexes than it has dimensions
    const rank = Number(/^__VLA_(\d+)D_/.exec(base.name)?.[1] ?? 0);
    let given = expr.accessChain ? 0 : expr.subscripts.length;
    for (const step of expr.accessChain ?? []) {
      if (step.kind !== "subscript") break;
      given += step.indices.length;
    }
    if (given > 0 && given < rank) return undefined;
    return resolveAccessType(base, expr, this.accessLookup);
  }

  /** __NEW is the right side of an assignment and nothing else (CODESYS "Operator: __NEW"). */
  private checkNewPlaces(ast: CompilationUnit): void {
    const assigned = new Set<ASTNode>();
    walkAST(ast, (node) => {
      if (node.kind === "AssignmentStatement")
        assigned.add((node as AssignmentStatement).value);
      if (node.kind === "NewExpression" && !assigned.has(node))
        this.addError(
          "__NEW stands only on the right side of an assignment (p := __NEW(T);)",
          node.sourceSpan.startLine,
          node.sourceSpan.startCol,
          node.sourceSpan.file,
        );
    });
  }

  /** What the pointer given to __DELETE, or the one __NEW is assigned to, points to; an error when it is none. */
  private dynamicTarget(
    operator: string,
    pointer: Expression,
    scope: Scope,
  ): AccessType | undefined {
    const type = this.accessedTypeOf(pointer, scope);
    const stored = type && this.storedType(type);
    // (a REF_TO refers to a declared variable, IEC 61131-3 Ed.3 6.4.4.10.2)
    if (stored && referenceLevels(stored)[0] === "pointer_to")
      return dereferenced(stored);
    if (stored || pointer.kind !== "VariableExpression")
      this.addError(
        operator === "__NEW"
          ? "__NEW gives a pointer: the variable it is assigned to is a POINTER TO"
          : "__DELETE takes a pointer that __NEW gave",
        pointer.sourceSpan.startLine,
        pointer.sourceSpan.startCol,
        pointer.sourceSpan.file,
      );
    return undefined;
  }

  /**
   * `p := __NEW(T)` and `p := __NEW(T, n)` (CODESYS "Operator: __NEW"): T is an elementary type, a function block or a
   * type of the user; those of the program say with {attribute 'enable_dynamic_creation'} that they may be made so.
   */
  private checkNew(
    target: Expression,
    value: NewExpression,
    scope: Scope,
  ): void {
    const { allocationType: type, arraySize } = value;
    const fail = (message: string, at: ASTNode = type): void =>
      this.addError(
        message,
        at.sourceSpan.startLine,
        at.sourceSpan.startCol,
        at.sourceSpan.file,
      );
    const pointee = this.dynamicTarget("__NEW", target, scope);
    if (arraySize) {
      const n = this.resolveExprType(arraySize, scope);
      if (n && !_isTypeInCategory(n, "ANY_INT"))
        fail("The number of elements of __NEW is an integer", arraySize);
    }
    const name = type.name.toUpperCase();
    if (type.arrayDimensions || referenceLevels(type).length > 0) {
      fail(
        "__NEW takes a type by its name; an array is __NEW(T, n), n elements of T",
      );
      return;
    }
    const kind = this.kindOf(type);
    if (
      pointee &&
      referenceLevels(pointee).length === 0 &&
      /^W?STRING$/i.test(pointee.name) &&
      !/^W?STRING$/.test(name)
    )
      value.asText = true;
    if (kind === "elementary") return;
    const fb = this.ast && findFunctionBlock(this.ast, type.name);
    const declared = this.symbolTables.lookupType(type.name)?.declaration;
    if (this.ast && findInterface(this.ast, type.name)) {
      fail(`__NEW(${name}): ${name} is an interface, not a block`);
      return;
    }
    if (fb?.isAbstract) {
      fail(`__NEW(${name}): ${name} is ABSTRACT, there is no instance of it`);
      return;
    }
    const own = fb ?? declared;
    if (
      own &&
      !hasAttribute(own, "enable_dynamic_creation") &&
      !("library" in own && own.library !== undefined) &&
      !this.ast?.libraryFunctionBlocks?.includes(
        own as FunctionBlockDeclaration,
      ) &&
      !this.rules.librarySources?.has(own.sourceSpan.file)
    )
      fail(
        `__NEW(${name}): ${name} needs {attribute 'enable_dynamic_creation'} before its declaration`,
      );
    // a pointer to another block or structure than the new one or its bases
    if (!pointee || !own || referenceLevels(pointee).length > 0) return;
    const wanted = pointee.name.toUpperCase();
    const other = this.kindOf(pointee);
    if (other !== "fb" && other !== "struct") return;
    const seen = new Set<string>();
    let at: string | undefined = name;
    while (at !== undefined && at !== wanted && !seen.has(at)) {
      seen.add(at);
      const block: FunctionBlockDeclaration | undefined =
        this.ast && findFunctionBlock(this.ast, at);
      const def: TypeDefinition | undefined =
        this.symbolTables.lookupType(at)?.declaration?.definition;
      at = (
        block?.extends ??
        this.symbolTables.lookupType(at)?.declaration?.extends ??
        (def?.kind === "TypeReference" ? def.name : undefined)
      )?.toUpperCase();
    }
    if (at !== wanted)
      fail(`Cannot assign POINTER TO ${name} to POINTER TO ${wanted}`, target);
  }

  /** `type` through the names given to it: an alias or a subrange is stored as its base type (IEC 61131-3 6.4.4.9). */
  private storedType(type: AccessType): AccessType {
    for (let i = 0; i < MAX_TYPE_ALIAS_DEPTH; i++) {
      if (referenceLevels(type).length > 0 || type.arrayDimensions) break;
      const def = this.symbolTables.lookupType(type.name)?.declaration
        ?.definition;
      if (def?.kind === "TypeReference") type = def;
      else if (def?.kind === "SubrangeDefinition") type = def.baseType;
      else break;
    }
    return type;
  }

  /** What a stored type is, undefined for a name that is not known here. */
  private kindOf(
    type: AccessType,
  ): "pointer" | "array" | "elementary" | "enum" | "struct" | "fb" | undefined {
    if (referenceLevels(type).length > 0) return "pointer";
    if (type.arrayDimensions || /^__(VLA|INLINE_ARRAY)_/i.test(type.name))
      return "array";
    if (/^ANY(_\w+)?$/i.test(type.name)) return undefined;
    if (ELEMENTARY_TYPES[canonicalElementaryName(type.name.toUpperCase())])
      return "elementary";
    if (this.symbolTables.lookupFunctionBlock(type.name)) return "fb";
    const def = this.symbolTables.lookupType(type.name)?.declaration
      ?.definition;
    if (def?.kind === "ArrayDefinition") return "array";
    if (def?.kind === "StructDefinition") return "struct";
    return def?.kind === "EnumDefinition" ? "enum" : undefined;
  }

  /** `POINTER TO INT`, `ARRAY[0..3] OF INT`, `STRING(20)`: a declared type in a message. */
  private typeText(type: AccessType): string {
    const levels = referenceLevels(type).map(
      (k) => `${REFERENCE_LEVEL_TEXT[k] ?? k} `,
    );
    const shape = this.ast && resolveArrayShape(type, this.ast);
    const element = elementOf(type, this.accessLookup);
    if (shape && element) {
      const dims = shape.dims.map((d) => (d ? `${d.start}..${d.end}` : "*"));
      return `${levels.join("")}ARRAY[${dims.join(", ")}] OF ${this.typeText(element)}`;
    }
    if (element)
      return `${levels.join("")}ARRAY[*] OF ${this.typeText(element)}`;
    const length = type.maxLength === undefined ? "" : `(${type.maxLength})`;
    const name = shownTypeName(type.name).replace(
      /^__INLINE_ARRAY_/i,
      "ARRAY OF ",
    );
    return `${levels.join("")}${name}${length}`;
  }

  /**
   * Whether a reference to a `to` can refer to a variable of type `of`: the same type, "a directly derived data type is
   * treated like its base data type", or a block or structure derived from it (IEC 61131-3 6.4.4.10.3). True where a
   * type is not known here.
   */
  private canReferTo(to: AccessType, of: AccessType, outer = true): boolean {
    const a = this.storedType(to),
      b = this.storedType(of);
    const kinds = [this.kindOf(a), this.kindOf(b)];
    if (kinds.includes(undefined)) return true;
    // an enumeration without a base type is an INT (CODESYS)
    if (kinds.includes("enum") && kinds.includes("elementary")) {
      const [e, x] = kinds[0] === "enum" ? [a, b] : [b, a];
      const type = this.resolveNamedType(e.name) as EnumType;
      return (type.baseType ?? "INT") === x.name.toUpperCase();
    }
    if (kinds[0] !== kinds[1]) return false;
    if (kinds[0] === "pointer")
      return (
        referenceLevels(a)[0] === referenceLevels(b)[0] &&
        this.canReferTo(dereferenced(a), dereferenced(b), false)
      );
    if (kinds[0] === "array") {
      const x = this.ast && resolveArrayShape(a, this.ast),
        y = this.ast && resolveArrayShape(b, this.ast);
      if (!x || !y) return true;
      const of = elementOf(a, this.accessLookup),
        is = elementOf(b, this.accessLookup);
      return (
        x.dims.length === y.dims.length &&
        x.dims.every((d, i) => {
          const o = y.dims[i];
          return !d || !o || (d.start === o.start && d.end === o.end);
        }) &&
        (!of || !is || this.canReferTo(of, is, false))
      );
    }
    const [x, y] = [a, b].map((t) =>
      canonicalElementaryName(t.name.toUpperCase()),
    ) as [string, string];
    if (x === y) {
      // the characters a string has room for are part of its type
      if (kinds[0] !== "elementary" || !/^W?STRING$/.test(x)) return true;
      const [m, n] = [a.maxLength, b.maxLength];
      return typeof m === "string" || typeof n === "string" || m === n;
    }
    return outer && (this.structExtends(y, x) || this.blockExtends(y, x));
  }

  /** `r REF= v`, and `r : REFERENCE TO T := v`: r, declared `target`, refers only to a variable of its own type. */
  private checkBinding(
    target: AccessType,
    source: Expression,
    scope: Scope,
  ): void {
    let of = isOwnInstance(source)
      ? this.ownInstance()
      : this.accessedTypeOf(source, scope);
    const fail = (message: string): void =>
      this.addError(
        message,
        source.sourceSpan.startLine,
        source.sourceSpan.startCol,
        source.sourceSpan.file,
      );
    if (
      source.kind === "FunctionCallExpression" ||
      source.kind === "MethodCallExpression"
    ) {
      const result = this.callResult(source, scope);
      if (!result) return;
      if (referenceLevels(result)[0] !== "reference_to") {
        fail(
          `A reference refers to a variable, or to what a call that returns a REFERENCE TO gives; this call returns ${this.typeText(result)}`,
        );
        return;
      }
      of = result;
    } else if (source.kind !== "VariableExpression") {
      fail("A reference refers to a variable; this is a value");
      return;
    }
    if (!of) return;
    if (referenceLevels(of)[0] === "reference_to") of = dereferenced(of);
    const to = dereferenced(target);
    if (this.canReferTo(to, of)) return;
    this.addError(
      `A ${this.typeText(target)} cannot refer to a variable of type ${this.typeText(of)} (IEC 61131-3 6.4.4.10.3)`,
      source.sourceSpan.startLine,
      source.sourceSpan.startCol,
      source.sourceSpan.file,
    );
  }

  /** The own block's type, as THIS^ has it. */
  private ownInstance(): TypeReference | undefined {
    const fb = this.currentFb;
    return (
      fb && {
        kind: "TypeReference",
        sourceSpan: fb.sourceSpan,
        name: fb.name,
        isReference: false,
        referenceKind: "none",
      }
    );
  }

  /** The declared type a call returns: a function's, a method's, or a standard function's by its value. */
  private callResult(
    call: FunctionCallExpression | MethodCallExpression,
    scope: Scope,
  ): AccessType | undefined {
    let declared: AccessType | undefined;
    if (call.kind === "MethodCallExpression") {
      const of = call.object.resolvedType;
      declared =
        of?.typeKind === "elementary"
          ? this.findMethodInChain((of as ElementaryType).name, call.methodName)
              ?.returnType
          : undefined;
    } else {
      const name = call.functionName,
        dot = name.lastIndexOf(".");
      if (dot > 0) {
        const root = name.slice(0, dot),
          sym = scope.lookup(root);
        const owner =
          root.toUpperCase() === "THIS"
            ? this.currentFb?.name
            : root.toUpperCase() === "SUPER"
              ? this.currentFb?.extends
              : sym?.kind === "variable"
                ? sym.declaration?.type?.name
                : undefined;
        declared = this.findMethodInChain(
          owner,
          name.slice(dot + 1),
        )?.returnType;
      } else
        declared =
          this.findUserFunction(name)?.returnType ??
          this.symbolTables.lookupFunction(name)?.declaration?.returnType;
    }
    if (declared) return declared;
    const value = call.resolvedType;
    return value?.typeKind === "elementary" &&
      ELEMENTARY_TYPES[(value as ElementaryType).name.toUpperCase()]
      ? { name: (value as ElementaryType).name, referenceKind: "none" }
      : undefined;
  }

  /**
   * THIS where a POINTER TO is wanted is the address of the own instance
   * (CODESYS "THIS": a pointer to the function block instance): `p := THIS`
   * becomes `p := ADR(THIS^)`. Whether `value` was such a THIS.
   */
  private thisAsPointer(
    target: AccessType | undefined,
    value: Expression,
    scope: Scope,
  ): boolean {
    if (
      value.kind !== "VariableExpression" ||
      !value.bareThis ||
      !this.currentFb ||
      !this.ast ||
      !target ||
      referenceLevels(target)[0] !== "pointer_to"
    )
      return false;
    const to = dereferenced(target);
    const wanted = to.name.toUpperCase();
    const single =
      referenceLevels(to)[0] === undefined && to.arrayDimensions === undefined;
    let of: FunctionBlockDeclaration | undefined = this.currentFb;
    for (let depth = 0; of && depth < 32; depth++) {
      if (single && of.name.toUpperCase() === wanted) break;
      of = of.extends ? findFunctionBlock(this.ast, of.extends) : undefined;
    }
    if (!of) {
      this.addError(
        `THIS is a POINTER TO ${this.currentFb.name.toUpperCase()}, not ${this.typeText(target)}`,
        value.sourceSpan.startLine,
        value.sourceSpan.startCol,
        value.sourceSpan.file,
      );
      return true;
    }
    const own: VariableExpression = { ...value };
    delete own.bareThis;
    const call = value as unknown as Record<string, unknown>;
    for (const key of Object.keys(call)) delete call[key];
    Object.assign(call, {
      kind: "FunctionCallExpression",
      sourceSpan: own.sourceSpan,
      functionName: "ADR",
      arguments: [
        {
          kind: "Argument",
          value: own,
          isOutput: false,
          sourceSpan: own.sourceSpan,
        },
      ],
    });
    this.resolveExprType(value, scope);
    return true;
  }

  /** The declared type of a variable, of a function's result, or of the result being assigned; a REFERENCE TO is what it refers to. */
  private valueTypeOf(expr: Expression, scope: Scope): AccessType | undefined {
    if (expr.kind === "ParenthesizedExpression")
      return this.valueTypeOf(expr.expression, scope);
    if (expr.kind === "FunctionCallExpression" && expr.resultPath)
      return undefined; // refused as it is
    const type =
      expr.kind === "FunctionCallExpression"
        ? this.findUserFunction(expr.functionName)?.returnType
        : (this.accessedTypeOf(expr, scope) ?? this.resultTypeRef(expr, scope));
    if (!type) return undefined;
    return this.storedType(
      referenceLevels(type)[0] === "reference_to" ? dereferenced(type) : type,
    );
  }

  /** An array, structure or block assigned to a variable of another kind, or a single value to one of them: an error. */
  private isOtherKind(
    to: AccessType | undefined,
    value: Expression,
    scope: Scope,
  ): boolean {
    if (!to) return false;
    let of = this.valueTypeOf(value, scope);
    if (
      !of &&
      value.kind !== "VariableExpression" &&
      value.resolvedType?.typeKind === "elementary"
    )
      of = this.storedType({
        name: (value.resolvedType as ElementaryType).name,
        referenceKind: "none",
      });
    if (!of) return false;
    const kinds = [this.kindOf(to), this.kindOf(of)];
    if (kinds.includes(undefined) || kinds.includes("pointer")) return false;
    const [x, y] = kinds.map((k) => (k === "enum" ? "elementary" : k));
    if (x === y) return false;
    this.addError(
      `Cannot assign ${this.typeText(of)} to ${this.typeText(to)}`,
      value.sourceSpan.startLine,
      value.sourceSpan.startCol,
      value.sourceSpan.file,
    );
    return true;
  }

  /** Indexes and arguments already reported: an expression may be resolved more than once. */
  private readonly judged = new WeakSet<Expression>();

  /**
   * "a subscript shall be an expression yielding a value corresponding to one of the sub-types of generic type ANY_INT"
   * (IEC 61131-3 6.4.4.5.1); a bit string and an enumerated value are read as an integer (CODESYS).
   */
  private checkIndex(index: Expression, scope: Scope): void {
    const type = this.resolveExprType(index, scope);
    if (this.judged.has(index)) return;
    this.judged.add(index);
    let of = this.valueTypeOf(index, scope);
    if (!of && type?.typeKind === "elementary" && !isGenericGroupType(type))
      of = this.storedType({
        name: (type as ElementaryType).name,
        referenceKind: "none",
      });
    const kind = of && this.kindOf(of);
    if (!of || kind === undefined || kind === "enum") return;
    const name = of.name.toUpperCase(),
      stored = ELEMENTARY_TYPES[name];
    if (
      kind === "elementary" &&
      name !== "BOOL" &&
      (name.startsWith("__") ||
        !stored ||
        _isTypeInCategory(stored, "ANY_INT") ||
        _isTypeInCategory(stored, "ANY_BIT"))
    )
      return;
    this.addError(
      `An index is an integer, not ${this.typeText(of)} (IEC 61131-3 6.4.4.5.1)`,
      index.sourceSpan.startLine,
      index.sourceSpan.startCol,
      index.sourceSpan.file,
    );
  }

  /**
   * `p := ADR(o)` with p a POINTER TO block or interface A and o a block that
   * is neither A, derived from it, nor implementing it: a method called
   * through p would run on the wrong object (CODESYS lets it compile).
   */
  private warnUnrelatedBlockAddress(
    target: Expression,
    value: Expression,
    scope: Scope,
  ): void {
    if (
      !this.ast ||
      value.kind !== "FunctionCallExpression" ||
      value.functionName.toUpperCase() !== "ADR"
    ) {
      return;
    }
    const pointee = this.declaredTypeRefOf(target, scope)?.name;
    const operand = value.arguments[0]?.value;
    const source =
      operand !== undefined
        ? this.declaredTypeRefOf(operand, scope)
        : undefined;
    if (pointee === undefined || source === undefined) return;
    if (source.referenceKind !== undefined && source.referenceKind !== "none") {
      return;
    }
    const sourceFb = findFunctionBlock(this.ast, source.name);
    if (sourceFb === undefined) return;
    const wanted = pointee.toUpperCase();
    const pointeeIsBlock = findFunctionBlock(this.ast, pointee) !== undefined;
    const pointeeIsInterface = findInterface(this.ast, pointee) !== undefined;
    if (!pointeeIsBlock && !pointeeIsInterface) return;
    const implemented: string[] = [];
    for (
      let cur: FunctionBlockDeclaration | undefined = sourceFb, depth = 0;
      cur !== undefined && depth < 32;
      depth++
    ) {
      if (cur.name.toUpperCase() === wanted) return;
      implemented.push(...(cur.implements ?? []));
      cur =
        cur.extends === undefined
          ? undefined
          : findFunctionBlock(this.ast, cur.extends);
    }
    if (
      pointeeIsInterface &&
      interfaceClosure(this.ast, implemented).some(
        (n) => n.toUpperCase() === wanted,
      )
    ) {
      return;
    }
    this.addWarning(
      `ADR of an instance of ${sourceFb.name.toUpperCase()} assigned to POINTER TO ${wanted}: ${sourceFb.name.toUpperCase()} is not derived from ${wanted}, so a method call through the pointer is undefined`,
      value.sourceSpan.startLine,
      value.sourceSpan.startCol,
      value.sourceSpan.file,
    );
  }

  /**
   * The elementary type a directly derived or subrange type comes from
   * (`TYPE MYINT : INT`, `TYPE AD : INT(-10..10)`, through any number of
   * them); the type itself when it is elementary or something else.
   */
  private derivedBase(type: IECType): IECType {
    let shown = type;
    for (let i = 0; i < 16 && shown.typeKind === "elementary"; i++) {
      const name = (shown as ElementaryType).name.toUpperCase();
      if (ELEMENTARY_TYPES[name]) break;
      const def = this.symbolTables.lookupType(name)?.declaration?.definition;
      const ref =
        def?.kind === "SubrangeDefinition"
          ? def.baseType
          : def?.kind === "TypeReference" && def.referenceKind === "none"
            ? def
            : undefined;
      if (!ref) break;
      const base: IECType | undefined =
        ELEMENTARY_TYPES[ref.name.toUpperCase()] ??
        this.symbolTables.lookupType(ref.name)?.resolvedType;
      if (!base) break;
      shown = base;
    }
    return shown;
  }

  /** Whether `value` is a POINTER TO variable (or member) and `targetType` __XWORD, perhaps through aliases. */
  private isPointerIntoAddress(
    value: Expression,
    targetType: IECType | undefined,
    scope: Scope,
  ): boolean {
    if (targetType?.typeKind !== "elementary") return false;
    let name = (targetType as ElementaryType).name.toUpperCase();
    for (let i = 0; i < 8 && name !== "__XWORD"; i++) {
      const def = this.symbolTables.lookupType(name)?.declaration?.definition;
      if (def?.kind !== "TypeReference" || def.referenceKind !== "none") break;
      name = def.name.toUpperCase();
    }
    return (
      name === "__XWORD" &&
      this.declaredTypeRefOf(value, scope)?.referenceKind === "pointer_to"
    );
  }

  /**
   * Whether `target` is a POINTER TO variable (or member) and `valueType` an
   * address (__XWORD, what ADR gives) or an integer (an address and an offset). The checker types a pointer variable as
   * its target type, so the address was checked against the target type and
   * passed only where that is an integer.
   */
  private isAddressIntoPointer(
    target: Expression,
    valueType: IECType | undefined,
    scope: Scope,
  ): boolean {
    // an address, or an address with an offset added (CODESYS pointer
    // arithmetic: `p := ADR(a) + i * SIZEOF(T)`), which types as an integer
    if (valueType?.typeKind !== "elementary") return false;
    // through aliases (`TYPE HANDLE : __XWORD; END_TYPE`, as CAA.HANDLE)
    // (an alias's resolved type is itself: its base is the name it is declared as)
    let shown: IECType = valueType;
    for (let i = 0; i < 8; i++) {
      const def = this.symbolTables.lookupType((shown as ElementaryType).name)
        ?.declaration?.definition;
      if (def?.kind !== "TypeReference" || def.referenceKind !== "none") break;
      const base: IECType | undefined =
        ELEMENTARY_TYPES[def.name.toUpperCase()] ??
        this.symbolTables.lookupType(def.name)?.resolvedType;
      if (base?.typeKind !== "elementary") break;
      shown = base;
    }
    const valueName = (shown as ElementaryType).name.toUpperCase();
    if (
      valueName !== "__XWORD" &&
      (valueName === "BOOL" ||
        !(
          _isTypeInCategory(shown, "ANY_INT") ||
          _isTypeInCategory(shown, "ANY_BIT")
        ))
    ) {
      return false;
    }
    return (
      (
        this.declaredTypeRefOf(target, scope) ??
        this.resultTypeRef(target, scope)
      )?.referenceKind === "pointer_to"
    );
  }

  /** The declared type of the result of the POU or property being checked, or of a property of an instance. */
  private resultTypeRef(
    target: Expression,
    scope: Scope,
  ): TypeReference | undefined {
    if (target.kind !== "VariableExpression" || target.isDereference)
      return undefined;
    const steps: AccessStep[] =
      target.accessChain ??
      target.fieldAccess.map((name) => ({ kind: "field", name }));
    const last = steps[steps.length - 1];
    if (!last)
      return target.name.toUpperCase() === this.result?.name.toUpperCase()
        ? this.result?.type
        : undefined;
    if (last.kind !== "field") return undefined;
    const root = target.name.toUpperCase(),
      before = steps.slice(0, -1);
    if (root === "THIS" && before[0]?.kind === "dereference") before.shift();
    const owner =
      root === "THIS" && before.length === 0
        ? this.currentFb?.name
        : this.accessedTypeOf(
            {
              ...target,
              accessChain: before,
              fieldAccess: before.flatMap((x) =>
                x.kind === "field" ? [x.name] : [],
              ),
              subscripts: before.flatMap((x) =>
                x.kind === "subscript" ? x.indices : [],
              ),
              isDereference: before.some((x) => x.kind === "dereference"),
            },
            scope,
          )?.name;
    return owner === undefined ? undefined : this.propertyRef(owner, last.name);
  }
  private result:
    | { name: string; type?: TypeReference | undefined }
    | undefined;

  /**
   * CODESYS operators on references (online help "Operator: __ISVALIDREF",
   * "__QUERYINTERFACE", "__QUERYPOINTER"): `__ISVALIDREF(r)` takes a
   * REFERENCE TO variable; the query operators take an interface variable or
   * a block instance, then an interface variable (a pointer variable).
   */
  private checkCodesysReferenceOperator(
    nameUpper: string,
    expr: FunctionCallExpression,
    scope: Scope,
  ): void {
    const fail = (message: string): void => {
      this.addError(
        message,
        expr.sourceSpan.startLine,
        expr.sourceSpan.startCol,
        expr.sourceSpan.file,
      );
    };
    const args = stripEnEno(expr.arguments);
    const shown = expr.functionName;
    const wanted = nameUpper === "__ISVALIDREF" ? 1 : 2;
    if (args.length !== wanted || args.some((a) => a.isOutput)) {
      fail(`${shown} takes ${wanted === 1 ? "one argument" : "two arguments"}`);
      return;
    }
    const first = this.accessedTypeOf(args[0]!.value, scope);
    if (nameUpper === "__ISVALIDREF") {
      // TwinCAT: an in-out read in a method, which may run before a call of
      // the block has given it its variable
      const arg = args[0]!.value;
      const sym =
        arg.kind === "VariableExpression" && !arg.accessChain?.length
          ? scope.lookup(arg.name)
          : undefined;
      const inOut =
        sym?.kind === "variable" &&
        sym.isInOut &&
        !/^__VLA_/i.test(sym.declaration.type.name);
      if (!inOut && first?.referenceKind !== "reference_to") {
        fail(
          `${shown} takes a variable declared REFERENCE TO, or a VAR_IN_OUT of the block; compare a REF_TO or POINTER with NULL or 0 instead`,
        );
      }
      return;
    }
    if (!this.ast) return;
    const source =
      first !== undefined &&
      first.referenceKind === "none" &&
      first.arrayDimensions === undefined
        ? first.name
        : undefined;
    const sourceOk =
      source !== undefined &&
      (findInterface(this.ast, source) !== undefined ||
        (findFunctionBlock(this.ast, source) !== undefined &&
          fbInterfaces(this.ast, source).length > 0));
    if (!sourceOk) {
      fail(
        `${shown}: the first argument is an interface variable or an instance of a block implementing an interface`,
      );
    }
    const dest = this.accessedTypeOf(args[1]!.value, scope);
    if (nameUpper === "__QUERYINTERFACE") {
      const ok =
        dest !== undefined &&
        dest.referenceKind === "none" &&
        dest.arrayDimensions === undefined &&
        findInterface(this.ast, dest.name) !== undefined;
      if (!ok) fail(`${shown}: the second argument is an interface variable`);
    } else if (dest?.referenceKind !== "pointer_to") {
      fail(`${shown}: the second argument is a POINTER variable`);
    }
  }

  /**
   * The FB_Init arguments of an instance declaration (`fb : T(p := v)`)

   * against the FB_Init inputs, as the arguments of a method call. Names
   * and counts are checked in fb-lifecycle.ts.
   */
  private checkInitArguments(decl: VarDeclaration, scope: Scope): void {
    const init = this.findMethodInChain(decl.type.name, "FB_INIT");
    const args = decl.initArguments ?? [];
    for (const arg of args) this.resolveExprType(arg.value, scope);
    if (!init) return;
    this.validateInterfaceArguments(args, init.varBlocks, scope);
    for (const arg of args) {
      if (arg.name === undefined || arg.isOutput) continue;
      const formal = init.varBlocks
        .filter((b) => b.blockType === "VAR_INPUT")
        .flatMap((b) => b.declarations)
        .find((d) =>
          d.names.some((n) => n.toUpperCase() === arg.name!.toUpperCase()),
        );
      if (!formal || formal.type.referenceKind !== "none") continue;
      if (formal.type.arrayDimensions !== undefined) continue;
      const targetType = ELEMENTARY_TYPES[formal.type.name.toUpperCase()];
      const valueType = arg.value.resolvedType;
      if (!targetType || !valueType) continue;
      this.validateAssignment(
        targetType,
        valueType,
        {
          kind: "VariableExpression",
          sourceSpan: arg.sourceSpan,
          name: arg.name,
          fieldAccess: [],
          subscripts: [],
          isDereference: false,
        },
        arg.value,
      );
    }
  }

  /**
   * Walk statements, resolve all sub-expressions, and validate type rules.
   */
  /** Number of FOR, WHILE and REPEAT bodies enclosing the statement being checked. */
  private loopDepth = 0;

  private checkLoopBody(stmts: Statement[], scope: Scope): void {
    this.loopDepth++;
    try {
      this.checkStatements(stmts, scope);
    } finally {
      this.loopDepth--;
    }
  }

  private checkStatements(stmts: Statement[], scope: Scope): void {
    for (const stmt of stmts) {
      this.checkStatement(stmt, scope);
    }
  }

  private checkStatement(stmt: Statement, scope: Scope): void {
    switch (stmt.kind) {
      case "AssignmentStatement": {
        const targetType =
          this.resolveExprType(stmt.target, scope) ??
          this.ownResultType(stmt.target, scope);
        this.thisAsPointer(
          this.accessedTypeOf(stmt.target, scope) ??
            this.resultTypeRef(stmt.target, scope),
          stmt.value,
          scope,
        );
        const valueType = this.resolveExprType(stmt.value, scope);
        if (stmt.value.kind === "NewExpression") {
          this.checkNew(stmt.target, stmt.value, scope);
          break;
        }
        // A POINTER TO variable holds an address, ADR's, whatever its target
        // type (CODESYS "Operator: ADR", "Data Type: POINTER TO"; IEC
        // 61131-3 Ed.3 has REF_TO and REF() only, 6.4.4.10), as it did for
        // an integer target type.
        if (this.isAddressIntoPointer(stmt.target, valueType, scope)) {
          this.warnUnrelatedBlockAddress(stmt.target, stmt.value, scope);
          break;
        }
        // and the other way: a POINTER TO variable's address into an address
        // variable (__XWORD, or an alias of it such as CAA.HANDLE), whatever
        // it points to; the checker typed the pointer as its target type
        if (this.isPointerIntoAddress(stmt.value, targetType, scope)) break;
        if (
          this.isOtherKind(
            this.valueTypeOf(stmt.target, scope),
            stmt.value,
            scope,
          )
        )
          break;
        const errorsBefore = this.errors.length;
        this.validateAssignment(
          targetType,
          valueType,
          stmt.target,
          stmt.value,
          scope,
        );
        // One error per mistake: the REF_TO check only adds what the general one missed.
        if (this.errors.length === errorsBefore) {
          this.validateReferenceAssignment(stmt.target, stmt.value, scope);
        }
        break;
      }

      case "RefAssignStatement": {
        this.resolveExprType(stmt.target, scope);
        this.resolveExprType(stmt.source, scope);
        // REF= rebinds a reference, so the target must be declared
        // REF_TO / REFERENCE TO. Catch `plainVar REF= x` here with a clear
        // message rather than letting it fall through to a confusing C++
        // error (e.g. `IEC_INT` has no member `bind`).
        if (stmt.target.kind === "VariableExpression") {
          const sym = scope.lookup(stmt.target.name);
          // A member or element target is checked by its own declaration; one
          // that cannot be resolved falls back to the variable holding it.
          const base =
            sym?.kind === "variable"
              ? (sym.declaration as VarDeclaration | undefined)?.type
              : undefined;
          const declared =
            base === undefined
              ? this.resultTypeRef(stmt.target, scope)
              : !this.hasMemberAccess(stmt.target)
                ? base
                : (resolveAccessType(base, stmt.target, this.accessLookup) ??
                  base);
          if (declared) {
            const refKind = declared.referenceKind;
            if (refKind !== "ref_to" && refKind !== "reference_to") {
              this.addError(
                `REF= requires a REF_TO or REFERENCE TO target; '${[stmt.target.name, ...stmt.target.fieldAccess].join(".")}' is not a reference`,
                stmt.target.sourceSpan.startLine,
                stmt.target.sourceSpan.startCol,
                stmt.target.sourceSpan.file,
              );
            } else this.checkBinding(declared, stmt.source, scope);
          }
        }
        break;
      }

      case "IfStatement": {
        const condType = this.resolveExprType(stmt.condition, scope);
        if (stmt.setReset) this.checkSetReset(stmt, condType, scope);
        else this.validateCondition(condType, stmt.condition);
        this.checkStatements(stmt.thenStatements, scope);
        for (const clause of stmt.elsifClauses) {
          const clauseCondType = this.resolveExprType(clause.condition, scope);
          this.validateCondition(clauseCondType, clause.condition);
          this.checkStatements(clause.statements, scope);
        }
        this.checkStatements(stmt.elseStatements, scope);
        break;
      }

      case "TryStatement": {
        this.checkStatements(stmt.body, scope);
        if (stmt.exception) {
          const t = this.resolveExprType(stmt.exception, scope);
          const name = (
            t as { name?: string } | undefined
          )?.name?.toUpperCase();
          if (
            stmt.exception.kind !== "VariableExpression" ||
            (name && name !== "EXCEPTIONCODE")
          )
            this.addError(
              "__CATCH needs a variable of the type __SYSTEM.ExceptionCode",
              stmt.exception.sourceSpan.startLine,
              stmt.exception.sourceSpan.startCol,
              stmt.exception.sourceSpan.file,
            );
        }
        this.checkStatements(stmt.handler, scope);
        this.checkStatements(stmt.finalizer, scope);
        break;
      }

      case "CaseStatement": {
        const selectorType = this.resolveExprType(stmt.selector, scope);
        if (selectorType) {
          this.validateCaseSelector(selectorType, stmt.selector);
        }
        for (const c of stmt.cases) {
          for (const label of c.labels) {
            this.resolveExprType(label.start, scope);
            if (label.end) this.resolveExprType(label.end, scope);
          }
          this.checkStatements(c.statements, scope);
        }
        this.checkStatements(stmt.elseStatements, scope);
        break;
      }

      case "ForStatement": {
        const startType = this.resolveExprType(stmt.start, scope);
        const endType = this.resolveExprType(stmt.end, scope);
        if (stmt.step) this.resolveExprType(stmt.step, scope);

        // Validate control variable type
        const controlSym = scope.lookup(stmt.controlVariable);
        if (
          controlSym?.kind === "variable" ||
          controlSym?.kind === "constant"
        ) {
          const ctrlType = controlSym.type;
          const control = controlSym.declaration?.type;
          const ofValue = control && this.storedType(control);
          const other = [stmt.start, stmt.end, stmt.step].filter(
            (e) => e !== undefined && this.isOtherKind(ofValue, e, scope),
          );
          if (other.length > 0) {
            this.checkLoopBody(stmt.body, scope);
            break;
          }
          if (ctrlType && !_isTypeInCategory(ctrlType, "ANY_INT")) {
            this.addError(
              `FOR control variable '${stmt.controlVariable}' must be an integer type, got ${typeNameUtil(ctrlType)}`,
              stmt.sourceSpan.startLine,
              stmt.sourceSpan.startCol,
              stmt.sourceSpan.file,
            );
          }
          // IEC 61131-3 7.3.3.4.2: the final value has the control variable's
          // type. A constant one that is not a value of it would leave the loop
          // to wrap round forever (s : SINT; FOR s := 120 TO 200), so it is an
          // error, as in ModBee's bytecode compiler.
          if (ctrlType) this.constantOutOfRange(ctrlType, stmt.end, scope);
          // Validate start/end compatibility with control variable
          // Use warnings instead of errors — CODESYS is lenient with FOR bounds
          if (
            ctrlType &&
            startType &&
            !this.isUntypedNumericLiteral(stmt.start)
          ) {
            if (
              ctrlType.typeKind === "elementary" &&
              startType.typeKind === "elementary" &&
              !_isAssignable(ctrlType, startType)
            ) {
              this.addWarning(
                `FOR start value type ${typeNameUtil(startType)} is not compatible with control variable type ${typeNameUtil(ctrlType)}`,
                stmt.start.sourceSpan.startLine,
                stmt.start.sourceSpan.startCol,
                stmt.start.sourceSpan.file,
              );
            }
          }
          if (ctrlType && endType && !this.isUntypedNumericLiteral(stmt.end)) {
            if (
              ctrlType.typeKind === "elementary" &&
              endType.typeKind === "elementary" &&
              !_isAssignable(ctrlType, endType)
            ) {
              this.addWarning(
                `FOR end value type ${typeNameUtil(endType)} is not compatible with control variable type ${typeNameUtil(ctrlType)}`,
                stmt.end.sourceSpan.startLine,
                stmt.end.sourceSpan.startCol,
                stmt.end.sourceSpan.file,
              );
            }
          }
        }
        this.checkLoopBody(stmt.body, scope);
        break;
      }

      case "WhileStatement": {
        const condType = this.resolveExprType(stmt.condition, scope);
        this.validateCondition(condType, stmt.condition);
        this.checkLoopBody(stmt.body, scope);
        break;
      }

      case "RepeatStatement": {
        this.checkLoopBody(stmt.body, scope);
        const condType = this.resolveExprType(stmt.condition, scope);
        this.validateCondition(condType, stmt.condition);
        break;
      }

      case "AssignmentAttemptStatement":
        this.checkAssignmentAttempt(stmt, scope);
        break;

      case "FunctionCallStatement": {
        // resolveExprType already validates function call args
        this.statementCall = stmt.call;
        this.resolveExprType(stmt.call, scope);
        this.statementCall = undefined;
        break;
      }

      case "ContinueStatement":
        if (this.loopDepth === 0) {
          this.addError(
            "CONTINUE is only allowed inside a FOR, WHILE or REPEAT loop",
            stmt.sourceSpan.startLine,
            stmt.sourceSpan.startCol,
            stmt.sourceSpan.file,
          );
        }
        break;

      case "ExitStatement":
        if (this.loopDepth === 0) {
          this.addError(
            "EXIT outside a loop",
            stmt.sourceSpan.startLine,
            stmt.sourceSpan.startCol,
            stmt.sourceSpan.file,
          );
        }
        break;

      case "ReturnStatement":
      case "ExternalCodePragma":
        // No expressions to validate
        break;

      case "DeleteStatement": {
        this.resolveExprType(stmt.pointer, scope);
        this.dynamicTarget("__DELETE", stmt.pointer, scope);
        break;
      }

      case "AssertCall": {
        // Assert calls may have conditions
        break;
      }
    }
  }

  // ===========================================================================
  // Validation Helpers
  // ===========================================================================

  /** The declarations of CONSTANT variables, whose initial values a constant expression may read. */
  private constantDecls = new WeakSet<VarDeclaration>();

  /**
   * The value of a constant integer expression: integer literals, CONSTANT
   * variables, unary minus and + - * / MOD of them; undefined for anything
   * else, or a division by zero.
   */
  private constantInteger(
    e: Expression,
    scope: Scope | undefined,
    depth = 0,
  ): bigint | undefined {
    if (depth > 32) return undefined;
    switch (e.kind) {
      case "LiteralExpression":
        // a typed literal (SINT#16#FF) is its type's value, not checked here
        if (e.literalType !== "INT" || e.typePrefix !== undefined) {
          return undefined;
        }
        return exactIntegerLiteralValue(e.rawValue);
      case "ParenthesizedExpression":
        return this.constantInteger(e.expression, scope, depth + 1);
      case "UnaryExpression": {
        const v = this.constantInteger(e.operand, scope, depth + 1);
        if (v === undefined) return undefined;
        return e.operator === "-" ? -v : e.operator === "+" ? v : undefined;
      }
      case "BinaryExpression": {
        const l = this.constantInteger(e.left, scope, depth + 1);
        const r = this.constantInteger(e.right, scope, depth + 1);
        if (l === undefined || r === undefined) return undefined;
        switch (e.operator) {
          case "+":
            return l + r;
          case "-":
            return l - r;
          case "*":
            return l * r;
          case "/":
            return r === 0n ? undefined : l / r;
          case "MOD":
            return r === 0n ? undefined : l % r;
          default:
            return undefined;
        }
      }
      case "VariableExpression": {
        if (
          e.fieldAccess.length > 0 ||
          e.subscripts.length > 0 ||
          e.isDereference
        ) {
          return undefined;
        }
        // a CONSTANT (not a VAR_INPUT CONSTANT parameter, whose value the call gives)
        const sym = scope?.lookup(e.name);
        const decl =
          sym?.kind === "constant" && !sym.parameter
            ? sym.declaration
            : sym?.kind === "variable" &&
                this.constantDecls.has(sym.declaration)
              ? sym.declaration
              : undefined;
        if (!decl?.initialValue) return undefined;
        return this.constantInteger(decl.initialValue, scope, depth + 1);
      }
      default:
        return undefined;
    }
  }

  /**
   * The range of values of an integer or bit string type, of a subrange type
   * (its limits) or of a type derived from one; undefined for other types.
   */
  private integerRange(
    type: IECType,
  ): { lo: bigint; hi: bigint; shown: string } | undefined {
    const shown = typeNameUtil(type);
    let current: IECType = namedValuesBase(type) ?? type;
    for (let i = 0; i < 16 && current.typeKind === "elementary"; i++) {
      const name = (current as ElementaryType).name.toUpperCase();
      const own = INTEGER_RANGES[name];
      if (own) return { lo: own[0], hi: own[1], shown };
      const def = this.symbolTables.lookupType(name)?.declaration?.definition;
      if (def?.kind === "SubrangeDefinition") {
        const lo = this.constantInteger(def.lowerBound, undefined);
        const hi = this.constantInteger(def.upperBound, undefined);
        if (lo === undefined || hi === undefined) return undefined;
        // one written in place, a : INT(0..10), shows as it is written
        const inline = /^__(INLINE_)?SUBRANGE_/i.test(name);
        return {
          lo,
          hi,
          shown: inline ? `${def.baseType.name}(${lo}..${hi})` : shown,
        };
      }
      const ref =
        def?.kind === "TypeReference" && def.referenceKind === "none"
          ? def
          : undefined;
      if (!ref) return undefined;
      const base: IECType | undefined =
        ELEMENTARY_TYPES[ref.name.toUpperCase()] ??
        this.symbolTables.lookupType(ref.name)?.resolvedType;
      if (!base) return undefined;
      current = base;
    }
    return undefined;
  }

  /**
   * A constant integer outside the range of the type it is assigned to is an
   * error: IEC 61131-3 6.6.1.6 ("It is an error if the value of a subrange
   * type falls outside the specified range of values"), Table 71's operator
   * errors ("The result of a numerical operation exceeds the range of values
   * for its data type"). Reports it and returns true.
   */
  private constantOutOfRange(
    targetType: IECType,
    value: Expression,
    scope: Scope | undefined,
  ): boolean {
    const range = this.integerRange(targetType);
    if (!range) return false;
    const v = this.constantInteger(value, scope);
    if (v === undefined || (v >= range.lo && v <= range.hi)) return false;
    // Outside every integer type: the analyzer reports the literal itself.
    if (v > IEC_INTEGER_MAX || v < IEC_INTEGER_MIN) return true;
    const limits = range.shown.endsWith(")")
      ? ""
      : ` (${range.lo}..${range.hi})`;
    this.addError(
      `${v} is outside the range of ${range.shown}${limits}`,
      value.sourceSpan.startLine,
      value.sourceSpan.startCol,
      value.sourceSpan.file,
    );
    return true;
  }

  /**
   * An initial value against the type it initialises: each element of an
   * array initializer, each member of a structure or block initializer, the
   * value of anything else. A constant must be in the type's range; a value of
   * an enumerated type must be one an assignment could give it.
   */
  private checkInitializerValues(
    type: TypeReference,
    init: Expression,
    scope: Scope | undefined,
    depth = 0,
    where?: { block: VarBlock; blocks: VarBlock[]; transient: boolean },
  ): void {
    if (depth > 16) return;
    const kind = type.referenceKind ?? "none";
    if (kind !== "none") {
      // the address of a variable, as a member's or an element's value
      const of = scope ?? this.symbolTables.globalScope;
      if (!where || this.thisAsPointer(type, init, of)) return;
      if (
        (kind === "pointer_to" || kind === "ref_to") &&
        (init.kind === "RefExpression" ||
          (init.kind === "FunctionCallExpression" &&
            init.functionName.toUpperCase() === "ADR"))
      )
        this.checkAddressInitializer(
          init,
          kind,
          where.block,
          where.blocks,
          of,
          where.transient,
          type,
        );
      return;
    }
    if (type.arrayDimensions !== undefined) {
      if (init.kind !== "ArrayLiteralExpression") return;
      // an inline ARRAY[..] OF T is named __INLINE_ARRAY_T, its elements' type T
      const element: TypeReference = {
        ...type,
        name: type.elementTypeName ?? type.name,
      };
      delete element.arrayDimensions;
      const levels = type.elementReferenceChain;
      if (levels?.[0]) {
        element.referenceKind = levels[0];
        element.referenceChain = levels;
      }
      for (const e of init.elements) {
        this.checkInitializerValues(element, e, scope, depth + 1, where);
      }
      return;
    }
    const def = ELEMENTARY_TYPES[type.name.toUpperCase()]
      ? undefined
      : this.symbolTables.lookupType(type.name)?.declaration?.definition;
    if (def?.kind === "ArrayDefinition") {
      if (init.kind !== "ArrayLiteralExpression") return;
      for (const e of init.elements) {
        this.checkInitializerValues(
          def.elementType,
          e,
          scope,
          depth + 1,
          where,
        );
      }
      return;
    }
    if (init.kind === "StructInitializerExpression") {
      const fields: VarDeclaration[] =
        def?.kind === "StructDefinition"
          ? def.fields
          : this.ast
            ? (findFunctionBlock(this.ast, type.name)?.varBlocks.flatMap(
                (b) => b.declarations,
              ) ?? [])
            : [];
      for (const element of init.elements) {
        const field = fields.find((f) =>
          f.names.some((n) => n.toUpperCase() === element.name.toUpperCase()),
        );
        if (field) {
          this.checkInitializerValues(
            field.type,
            element.value,
            scope,
            depth + 1,
            where,
          );
        }
      }
      return;
    }
    if (init.kind === "ArrayLiteralExpression") return;
    const named = {
      typeKind: "elementary",
      name: type.name,
      sizeBits: 0,
    } as ElementaryType;
    const resolved = this.symbolTables.lookupType(type.name)?.resolvedType;
    if (resolved?.typeKind === "enum") {
      // An element of an enumerated type "can only take one of the values
      // given in the associated list" (IEC 61131-3 6.4.4.2.1); an initial
      // value is held to what an assignment of it would be.
      this.validateAssignment(
        resolved,
        this.resolveExprType(init, scope ?? this.symbolTables.globalScope),
        {
          kind: "VariableExpression",
          sourceSpan: init.sourceSpan,
          name: type.name,
          fieldAccess: [],
          subscripts: [],
          isDereference: false,
        },
        init,
        scope,
      );
      return;
    }
    this.constantOutOfRange(
      this.integerRange(named) || !resolved ? named : resolved,
      init,
      scope,
    );
  }

  private validateAssignment(
    targetType: IECType | undefined,
    valueType: IECType | undefined,
    target: Expression,
    value: Expression,
    scope?: Scope,
  ): void {
    if (
      this.validateInterfaceAssignment(
        targetType,
        valueType,
        value,
        scope,
        target.kind === "VariableExpression" ? target.name : undefined,
      )
    ) {
      return;
    }
    if (!targetType || !valueType) return;
    // An element or member that is a pointer (`p[1]` of an ARRAY OF POINTER TO S, `s.next`) is typed here by the name
    // of what it points to: its declaration says that it is a pointer, whose values are checked as references are.
    if (
      scope &&
      target.kind === "VariableExpression" &&
      this.hasMemberAccess(target) &&
      /^(pointer_to|ref_to)$/.test(
        this.declaredReferenceShape(target, scope)?.chain[0] ?? "",
      )
    ) {
      return;
    }
    if (this.constantOutOfRange(targetType, value, scope)) return;

    // A data type with named values is checked as its base type (IEC 61131-3
    // Ed.3 6.4.4.3), the messages naming the declared types.
    // `{attribute 'strict'}` (CODESYS): only the enumeration's own values
    // are assigned to it; its value still reads as its base type.
    const targetBase = checkedNamedValuesBase(targetType);
    // CODESYS: an enumeration without a base type has the base INT, and its value reads as one
    const valueBase =
      namedValuesBase(valueType) ??
      (this.rules.codesys && valueType.typeKind === "enum"
        ? ELEMENTARY_TYPES["INT"]
        : undefined);
    if (
      (targetBase || valueBase) &&
      !(targetType.typeKind === "enum" && valueType.typeKind === "enum")
    ) {
      this.validateElementaryAssignment(
        targetBase ?? targetType,
        valueBase ?? valueType,
        target,
        value,
        typeNameUtil(targetType),
        typeNameUtil(valueType),
      );
      return;
    }
    this.validateElementaryAssignment(targetType, valueType, target, value);
  }

  private validateElementaryAssignment(
    targetType: IECType,
    valueType: IECType,
    target: Expression,
    value: Expression,
    targetShown = typeNameUtil(targetType),
    valueShown = typeNameUtil(valueType),
  ): void {
    // Integer/real/bool literals without explicit type prefix are polymorphic:
    // they can be assigned to any compatible numeric or bit type.
    if (this.isUntypedNumericLiteral(value)) {
      if (targetType.typeKind === "elementary") {
        // INT/REAL literals → any numeric or bit type
        if (
          _isTypeInCategory(targetType, "ANY_NUM") ||
          _isTypeInCategory(targetType, "ANY_BIT")
        ) {
          return;
        }
      }
    }

    // A one-character string literal is a CHAR ('A') or a WCHAR ("A"), IEC 61131-3 Table 6 1b-1e, 2b-2e
    if (
      targetType.typeKind === "elementary" &&
      value.kind === "LiteralExpression" &&
      !value.typePrefix &&
      ((targetType as ElementaryType).name === "CHAR"
        ? value.literalType === "STRING"
        : (targetType as ElementaryType).name === "WCHAR" &&
          value.literalType === "WSTRING") &&
      characterCount(String(value.rawValue)) === 1
    ) {
      return;
    }

    // A row of a multi-dimensional array (6.5.3): its element type has to be
    // the other array's; the bounds are the code generator's to check, as for
    // any inline array (whose type here names its element type only)
    if (
      (targetType.typeKind === "array" || valueType.typeKind === "array") &&
      this.arrayElementName(targetType) !== undefined &&
      this.arrayElementName(targetType) === this.arrayElementName(valueType)
    ) {
      return;
    }

    // Check assignment compatibility
    if (!_isAssignable(targetType, valueType)) {
      // Check if it's a function name assignment (return value)
      if (target.kind === "VariableExpression") {
        // (its own result, `F := x` in F, has its declared type)
        const funcSym = this.symbolTables.lookupFunction(target.name);
        if (
          funcSym &&
          target.name.toUpperCase() !== this.result?.name.toUpperCase()
        )
          return;
      }

      // Allow reference/pointer assignments to non-reference types (CODESYS pattern)
      if (
        valueType.typeKind === "reference" ||
        targetType.typeKind === "reference"
      ) {
        return;
      }

      // For elementary types, check if this is narrowing (warning) vs truly incompatible (error)
      if (
        targetType.typeKind === "elementary" &&
        valueType.typeKind === "elementary"
      ) {
        const tName = (targetType as ElementaryType).name;
        const vName = (valueType as ElementaryType).name;

        // If either side is a FB or struct type, it's definitely incompatible
        // with a scalar type — fall through to the error report.
        // Otherwise, skip validation for user-defined type aliases we can't
        // fully resolve (e.g. MyInt := INT where MyInt is an alias for INT).
        const tIsFbOrStruct = this.isKnownCompositeType(tName);
        const vIsFbOrStruct = this.isKnownCompositeType(vName);
        if (!tIsFbOrStruct && !vIsFbOrStruct) {
          if (!ELEMENTARY_TYPES[tName] || !ELEMENTARY_TYPES[vName]) {
            return;
          }
        }

        // Narrowing conversions are warnings, not errors. An untyped integer
        // literal operand computes in its partner's type (6.6.1.6 rule 8 leaves
        // literals to the implementer), so `u := u + 1` is USINT throughout.
        if (isNarrowingConversion(tName, vName)) {
          const literalTyped = this.typeWithLiteralOperands(value);
          if (
            literalTyped !== undefined &&
            !isNarrowingConversion(tName, literalTyped.name) &&
            _isAssignable(targetType, literalTyped)
          ) {
            return;
          }
          this.addWarning(
            `Implicit narrowing conversion from ${valueShown} to ${targetShown}`,
            value.sourceSpan.startLine,
            value.sourceSpan.startCol,
            value.sourceSpan.file,
          );
          return;
        }
      }

      this.addError(
        `Cannot assign ${valueShown} to ${targetShown}`,
        value.sourceSpan.startLine,
        value.sourceSpan.startCol,
        value.sourceSpan.file,
      );
      return;
    }
  }

  /**
   * Check if an expression is an untyped numeric literal (no explicit type prefix).
   * These are polymorphic and can be assigned to any compatible numeric type.
   */
  /**
   * The type of an arithmetic or bitwise expression when each untyped integer
   * literal operand takes the type of the operand it is combined with, as it
   * does in `usint + 1` — IEC 61131-3 6.6.1.6 rule 8 leaves non-typed literals
   * to the implementer, and 6.6.1.7.2 has the operands of one operation share
   * a type. A literal that does not fit that type keeps its own. Used only to
   * judge an assignment's narrowing: the expression's type is unchanged.
   */
  private typeWithLiteralOperands(
    expr: Expression,
  ): ElementaryType | undefined {
    if (expr.kind === "ParenthesizedExpression") {
      return this.typeWithLiteralOperands(expr.expression);
    }
    if (
      expr.kind === "BinaryExpression" &&
      LITERAL_TYPED_OPERATORS.has(expr.operator)
    ) {
      const left = this.typeWithLiteralOperands(expr.left);
      const right = this.typeWithLiteralOperands(expr.right);
      if (right !== undefined && untypedIntegerFits(expr.left, right)) {
        return right;
      }
      if (left !== undefined && untypedIntegerFits(expr.right, left)) {
        return left;
      }
      if (left === undefined || right === undefined) return undefined;
      const common = getCommonType(left, right);
      return common?.typeKind === "elementary"
        ? (common as ElementaryType)
        : undefined;
    }
    return expr.resolvedType?.typeKind === "elementary"
      ? (expr.resolvedType as ElementaryType)
      : undefined;
  }

  private isUntypedNumericLiteral(expr: Expression): boolean {
    if (expr.kind !== "LiteralExpression") return false;
    // If there's an explicit type prefix (e.g., DINT#42), it's not polymorphic
    if (expr.typePrefix) return false;
    return (
      expr.literalType === "INT" ||
      expr.literalType === "REAL" ||
      expr.literalType === "BOOL"
    );
  }

  /**
   * A REF_TO T holds only a reference to a T (IEC 61131-3), so the declared
   * reference levels and target type must match exactly.
   *
   * Only a REF_TO target is checked, and only when both sides are fully known:
   * POINTER TO keeps its CODESYS cross-type assignment, REFERENCE TO assigns
   * through the reference, and an alias or unknown type is left to the
   * general check.
   */
  private validateReferenceAssignment(
    target: Expression,
    value: Expression,
    scope: Scope,
  ): void {
    const t = this.declaredReferenceShape(target, scope);
    if (t) this.validateReferenceValue(t, value, scope);
  }

  /** Report `value` when it cannot be held by a target of shape `t`. */
  private validateReferenceValue(
    t: { chain: string[]; base: string },
    value: Expression,
    scope: Scope,
  ): void {
    if (t.chain[0] !== "ref_to") return;
    const v = this.declaredReferenceShape(value, scope);
    if (!v || v.chain.length === 0) return;
    if (!this.isExactlyKnownType(t.base) || !this.isExactlyKnownType(v.base)) {
      return;
    }
    const sameLevels =
      t.chain.length === v.chain.length &&
      t.chain.every((kind, i) => kind === v.chain[i]);
    // A derived type stands for its base at the first level only: through a
    // REF_TO REF_TO Base a REF_TO Base could be written into a REF_TO Derived.
    const derived =
      t.chain.length === 1 &&
      (this.structExtends(v.base, t.base) || this.blockExtends(v.base, t.base));
    const sameBase =
      canonicalElementaryName(t.base.toUpperCase()) ===
        canonicalElementaryName(v.base.toUpperCase()) || derived;
    if (sameLevels && sameBase) {
      // 6.6.8.4: "if the derived function block type has no additional in-out
      // variables"; additional inputs and outputs are Implementer specific,
      // and are allowed (as for an in-out, 6.6.8.3).
      const added = derived ? this.addedInOut(v.base, t.base) : undefined;
      if (added !== undefined) {
        this.addError(
          `Cannot assign ${describeReferenceShape(v)} to ${describeReferenceShape(t)}: ${v.base} has the in-out '${added}', ` +
            `which ${t.base} does not have (IEC 61131-3 6.6.8.4)`,
          value.sourceSpan.startLine,
          value.sourceSpan.startCol,
          value.sourceSpan.file,
        );
      }
      return;
    }
    this.addError(
      `Cannot assign ${describeReferenceShape(v)} to ${describeReferenceShape(t)}: a REF_TO can only hold a reference to its declared type`,
      value.sourceSpan.startLine,
      value.sourceSpan.startCol,
      value.sourceSpan.file,
    );
  }

  /**
   * The declared reference levels and target type of a plain variable, or of
   * `REF(variable)`, which adds a REF_TO level. Undefined for anything else.
   */
  private declaredReferenceShape(
    expr: Expression,
    scope: Scope,
  ): { chain: string[]; base: string } | undefined {
    if (expr.kind === "RefExpression") {
      const inner = this.declaredReferenceShape(expr.operand, scope);
      return inner
        ? { chain: ["ref_to", ...inner.chain], base: inner.base }
        : undefined;
    }
    if (expr.kind === "FunctionCallExpression") {
      const fn = this.findUserFunction(expr.functionName);
      return fn ? referenceShapeOf(fn.returnType) : undefined;
    }
    if (expr.kind !== "VariableExpression") return undefined;
    const own = this.ownInstance();
    if (own && /^(this|super)$/i.test(expr.name)) {
      const [first, ...rest] = expr.accessChain ?? [];
      const type = resolveAccessType(
        own,
        first?.kind === "dereference" ? { ...expr, accessChain: rest } : expr,
        this.accessLookup,
      );
      return type ? referenceShapeOf(type) : undefined;
    }
    const sym = scope.lookup(expr.name);
    if (!sym || (sym.kind !== "variable" && sym.kind !== "constant")) {
      return undefined;
    }
    // A member (`s.r`) is shaped by its own declaration.
    // Some symbols (a method's return variable) carry no declaration.
    const declared = sym.declaration as VarDeclaration | undefined;
    if (!declared) return undefined;
    const type = this.hasMemberAccess(expr)
      ? resolveAccessType(declared.type, expr, this.accessLookup)
      : declared.type;
    return type ? referenceShapeOf(type) : undefined;
  }

  private findUserFunction(name: string): FunctionDeclaration | undefined {
    const upper = name.toUpperCase();
    return this.ast?.functions.find((f) => f.name.toUpperCase() === upper);
  }

  /**
   * The inputs of a user function or FB instance call, in declaration order,
   * with an FB's inherited inputs first, or its outputs. Undefined when the
   * callee is unknown.
   */
  private callInputs(
    expr: FunctionCallExpression,
    scope: Scope,
    outputs = false,
  ): Array<{ name: string; type: AccessType; inout: boolean }> | undefined {
    const fromBlocks = (
      blocks: readonly VarBlock[],
    ): Array<{ name: string; type: AccessType; inout: boolean }> =>
      blocks
        .filter((b) =>
          outputs
            ? b.blockType === "VAR_OUTPUT"
            : b.blockType === "VAR_INPUT" || b.blockType === "VAR_IN_OUT",
        )
        .flatMap((b) =>
          b.declarations.flatMap((d) =>
            d.names.map((name) => ({
              name,
              type: d.type,
              inout: b.blockType === "VAR_IN_OUT",
            })),
          ),
        );
    const fn = this.findUserFunction(expr.functionName);
    if (fn) return fromBlocks(fn.varBlocks);
    const sym = scope.lookup(expr.functionName);
    if (sym?.kind !== "variable" || expr.instance) return undefined;
    const declared = sym.declaration as VarDeclaration | undefined;
    if (!declared) return undefined;
    const typeName = declared.type.name.toUpperCase();
    const chain: FunctionBlockDeclaration[] = [];
    let current: string | undefined = typeName;
    while (current !== undefined && chain.length < 32) {
      const upper: string = current;
      const fb = this.ast?.functionBlocks.find(
        (f) => f.name.toUpperCase() === upper,
      );
      if (!fb) break;
      chain.unshift(fb);
      current = fb.extends?.toUpperCase();
    }
    if (chain.length > 0)
      return chain.flatMap((fb) => fromBlocks(fb.varBlocks));
    const libraryFb = this.symbolTables.lookupFunctionBlock(typeName);
    if (!libraryFb) return undefined;
    return (
      outputs ? libraryFb.outputs : [...libraryFb.inputs, ...libraryFb.inouts]
    ).map((m) => ({
      name: m.name,
      type: m.declaration.type,
      inout: libraryFb.inouts.includes(m),
    }));
  }

  /**
   * Every parameter of a user or library function, or of an FB instance, with
   * its direction; the inputs and in-outs first, in declaration order, as a
   * positional call binds them. Undefined for a standard function or an
   * unknown callee.
   */
  private callParameters(
    expr: FunctionCallExpression,
    scope: Scope,
  ): CallParameter[] | undefined {
    const direction = (
      blockType: string,
    ): "in" | "inout" | "out" | undefined =>
      blockType === "VAR_INPUT"
        ? "in"
        : blockType === "VAR_IN_OUT"
          ? "inout"
          : blockType === "VAR_OUTPUT"
            ? "out"
            : undefined;
    const fromBlocks = (blocks: readonly VarBlock[]): CallParameter[] => {
      const all = blocks.flatMap((b) => {
        const d = direction(b.blockType);
        return d === undefined
          ? []
          : b.declarations.flatMap((decl) =>
              decl.names.map((name) => ({
                name,
                type: decl.type.name,
                direction: d,
              })),
            );
      });
      return [
        ...all.filter((p) => p.direction !== "out"),
        ...all.filter((p) => p.direction === "out"),
      ];
    };
    const fromSymbols = (
      ins: readonly VariableSymbol[],
      inouts: readonly VariableSymbol[],
      outs: readonly VariableSymbol[],
    ): CallParameter[] => [
      ...ins.map((m) => ({
        name: m.name,
        type: m.declaration.type.name,
        direction: "in" as const,
      })),
      ...inouts.map((m) => ({
        name: m.name,
        type: m.declaration.type.name,
        direction: "inout" as const,
      })),
      ...outs.map((m) => ({
        name: m.name,
        type: m.declaration.type.name,
        direction: "out" as const,
      })),
    ];

    const fn = this.findUserFunction(expr.functionName);
    if (fn) return fromBlocks(fn.varBlocks);
    const upperName = expr.functionName.toUpperCase();
    if (
      this.stdRegistry?.lookup(upperName) ??
      this.stdRegistry?.resolveConversion(upperName)
    ) {
      return undefined;
    }
    const libraryFn = this.symbolTables.lookupFunction(expr.functionName);
    if (libraryFn) {
      const params = libraryFn.parameters;
      return fromSymbols(
        params.filter((p) => p.isInput),
        params.filter((p) => p.isInOut),
        params.filter((p) => p.isOutput),
      );
    }
    const sym = scope.lookup(expr.functionName);
    if (sym?.kind !== "variable" || expr.instance) return undefined;
    const declared = sym.declaration as VarDeclaration | undefined;
    if (!declared) return undefined;
    const typeName = declared.type.name.toUpperCase();
    const chain: FunctionBlockDeclaration[] = [];
    let current: string | undefined = typeName;
    while (current !== undefined && chain.length < 32) {
      const upper: string = current;
      const fb = this.ast?.functionBlocks.find(
        (f) => f.name.toUpperCase() === upper,
      );
      if (!fb) break;
      chain.unshift(fb);
      current = fb.extends?.toUpperCase();
    }
    if (chain.length > 0) {
      return fromBlocks(chain.flatMap((fb) => fb.varBlocks));
    }
    const libraryFb = this.symbolTables.lookupFunctionBlock(typeName);
    if (!libraryFb) return undefined;
    return fromSymbols(libraryFb.inputs, libraryFb.inouts, libraryFb.outputs);
  }

  /**
   * An argument where the parameter or the argument is enumerated. IEC
   * 61131-3 Ed.3 6.6.1.6 applies the conversion rules of Figure 11 to input
   * and output parameters (rules 4, 5), and those cover elementary types only:
   * an enumerated value is passed only to its own type. A data type with named
   * values converts as its base type (6.4.4.3). An in-out takes no conversion
   * at all (rule 6). Other arguments are left to the checks that own them.
   */
  private validateEnumArguments(
    expr: FunctionCallExpression,
    scope: Scope,
  ): void {
    const args = stripEnEno(expr.arguments);
    if (
      !args.some((a) => a.value.resolvedType?.typeKind === "enum") &&
      !this.mayTakeEnum(expr, scope)
    ) {
      return;
    }
    const params = this.callParameters(expr, scope);
    if (!params) return;
    const positional = params.filter((p) => p.direction !== "out");
    args.forEach((arg, i) => {
      const argName = arg.name?.toUpperCase();
      const param =
        argName === undefined
          ? positional[i]
          : params.find((p) => p.name.toUpperCase() === argName);
      const argType = arg.value.resolvedType;
      if (!param || !argType || isGenericGroupType(argType)) return;
      const paramType = this.resolveNamedType(param.type);
      if (isGenericGroupType(paramType)) return;
      if (argType.typeKind !== "enum" && paramType.typeKind !== "enum") return;

      const pin = `'${param.name}' of '${expr.functionName}'`;
      const at = arg.value.sourceSpan;
      if (param.direction === "inout") {
        if (!isSameEnum(paramType, argType)) {
          this.addError(
            `In-out ${pin} is ${typeNameUtil(paramType)} and cannot take ${typeNameUtil(argType)}: an in-out takes no type conversion (IEC 61131-3 6.6.1.6 rule 6)`,
            at.startLine,
            at.startCol,
            at.file,
          );
        }
        return;
      }
      const [target, source] =
        param.direction === "out" || arg.isOutput
          ? [argType, paramType]
          : [paramType, argType];
      if (_isAssignable(target, source)) return;
      const targetBase = checkedNamedValuesBase(target) ?? target;
      const sourceBase = namedValuesBase(source) ?? source;
      if (
        (targetBase !== target || sourceBase !== source) &&
        targetBase.typeKind === "elementary" &&
        sourceBase.typeKind === "elementary" &&
        isNarrowingConversion(
          (targetBase as ElementaryType).name,
          (sourceBase as ElementaryType).name,
        )
      ) {
        this.addWarning(
          `Implicit narrowing conversion from ${typeNameUtil(source)} to ${typeNameUtil(target)} at ${pin}`,
          at.startLine,
          at.startCol,
          at.file,
        );
        return;
      }
      if (
        this.isUntypedNumericLiteral(arg.value) &&
        checkedNamedValuesBase(target) !== undefined
      ) {
        return;
      }
      this.addError(
        `${param.direction === "out" || arg.isOutput ? "Output" : "Input"} ${pin} is ${typeNameUtil(paramType)} and cannot take ${typeNameUtil(argType)}: IEC 61131-3 defines no conversion of an enumerated value (6.6.1.6, Figure 11; Table 38)`,
        at.startLine,
        at.startCol,
        at.file,
      );
    });
  }

  /** The callee declares an enumerated parameter: a numeric argument for it is checked. */
  private mayTakeEnum(expr: FunctionCallExpression, scope: Scope): boolean {
    const params = this.callParameters(expr, scope);
    return (
      params?.some((p) => this.resolveNamedType(p.type).typeKind === "enum") ??
      false
    );
  }

  /** The REF_TO check for each argument passed to a REF_TO input. */
  private validateReferenceArguments(
    expr: FunctionCallExpression,
    scope: Scope,
  ): void {
    const inputs = this.callInputs(expr, scope);
    if (!inputs) return;
    const outputs = this.callInputs(expr, scope, true) ?? [];
    stripEnEno(expr.arguments).forEach((arg, i) => {
      const argName = arg.name?.toUpperCase();
      if (arg.isOutput) {
        const output = outputs.find((p) => p.name.toUpperCase() === argName);
        if (output)
          this.checkArgumentFamily(expr.functionName, output, arg.value, true);
        return;
      }
      const input =
        argName === undefined
          ? inputs[i]
          : inputs.find((p) => p.name.toUpperCase() === argName);
      if (!input) return;
      const { type } = input;
      if (
        referenceLevels(type)[0] !== "reference_to" &&
        !this.judged.has(arg.value) &&
        this.isOtherKind(this.storedType(type), arg.value, scope)
      ) {
        this.judged.add(arg.value);
        return;
      }
      if (
        !input.inout &&
        this.checkArgumentFamily(expr.functionName, input, arg.value, false)
      )
        return;
      const shape = referenceShapeOf(type);
      if (shape) this.validateReferenceValue(shape, arg.value, scope);
      if (shape?.chain.length === 1 && shape.chain[0] === "reference_to") {
        this.validateReferenceBinding(input.name, shape.base, arg.value, scope);
      }
    });
  }

  /** {@link checkArgumentFamily} for each argument of a method call. */
  private checkMethodArguments(
    method: MethodDeclaration,
    args: FunctionCallExpression["arguments"],
  ): void {
    const params = method.varBlocks.flatMap((b) =>
      /^VAR_(INPUT|IN_OUT|OUTPUT)$/.test(b.blockType)
        ? b.declarations.flatMap((d) =>
            d.names.map((name) => ({ name, type: d.type, of: b.blockType })),
          )
        : [],
    );
    const inputs = params.filter((p) => p.of !== "VAR_OUTPUT");
    stripEnEno(args).forEach((arg, i) => {
      const upper = arg.name?.toUpperCase();
      const param =
        upper === undefined
          ? inputs[i]
          : params.find((p) => p.name.toUpperCase() === upper);
      if (param && param.of !== "VAR_IN_OUT")
        this.checkArgumentFamily(
          method.name,
          param,
          arg.value,
          param.of === "VAR_OUTPUT",
        );
    });
  }

  /**
   * An elementary value of another family than its parameter (a STRING for an
   * INT, a TIME for a STRING): the conversions of IEC 61131-3 Figure 11, which
   * hold for inputs and outputs (6.6.1.6 rules 4, 5), have none from the one
   * to the other. An in-out is the analyzer's to judge.
   */
  private checkArgumentFamily(
    callee: string,
    param: { name: string; type: AccessType },
    value: Expression,
    isOutput: boolean,
  ): boolean {
    const type = value.resolvedType;
    if (type?.typeKind !== "elementary") return false;
    const to = this.storedType(param.type);
    if (referenceLevels(to).length > 0 || to.arrayDimensions) return false;
    const given = (type as ElementaryType).name;
    const [a, b] = [familyOf(to.name), familyOf(given)];
    if (a === undefined || b === undefined || a === b) return false;
    // 0 for a TIME: a literal without a type (6.6.1.6 rule 8)
    if (this.isUntypedNumericLiteral(value) && a === "time") return false;
    if (this.judged.has(value)) return true;
    this.judged.add(value);
    const shown = param.type.name.toUpperCase();
    this.addError(
      isOutput
        ? `Output '${param.name}' of '${callee}' is ${shown} and cannot be given to a variable of ${given}`
        : `Input '${param.name}' of '${callee}' is ${shown} and cannot take ${given}`,
      value.sourceSpan.startLine,
      value.sourceSpan.startCol,
      value.sourceSpan.file,
    );
    return true;
  }

  /**
   * A REFERENCE TO input is bound to the argument by the call (CODESYS "Data
   * Type: REFERENCE TO"): the argument is a variable of the referenced type,
   * or a REFERENCE TO one.
   */
  private validateReferenceBinding(
    inputName: string,
    base: string,
    value: Expression,
    scope: Scope,
  ): void {
    const declared = this.declaredTypeRefOf(value, scope);
    const isVariable =
      value.kind === "VariableExpression" &&
      (declared !== undefined || this.hasMemberAccess(value));
    const sameType =
      declared === undefined ||
      !this.isExactlyKnownType(base) ||
      !this.isExactlyKnownType(declared.name) ||
      canonicalElementaryName(declared.name.toUpperCase()) ===
        canonicalElementaryName(base.toUpperCase()) ||
      this.structExtends(declared.name, base) ||
      this.blockExtends(declared.name, base);
    if (
      isVariable &&
      sameType &&
      declared?.referenceKind !== "ref_to" &&
      declared?.referenceKind !== "pointer_to"
    ) {
      return;
    }
    this.addError(
      `Input '${inputName}' is REFERENCE TO ${base}: the call binds it, so pass a variable of type ${base}`,
      value.sourceSpan.startLine,
      value.sourceSpan.startCol,
      value.sourceSpan.file,
    );
  }

  /**
   * One member of a struct, FB or program: from this compile's AST, or from a
   * library function block, whose members the symbol tables carry.
   */
  private readonly accessLookup: AccessLookup = {
    field: (typeName, fieldName) => this.lookupMember(typeName, fieldName),
    arrayElement: (typeName) =>
      this.ast ? resolveArrayElementAccessType(typeName, this.ast) : undefined,
  };

  private readonly lookupMember = (
    typeName: string,
    fieldName: string,
  ): VarDeclaration | undefined => {
    const local = this.ast
      ? resolveFieldDeclaration(typeName, fieldName, this.ast)
      : undefined;
    if (local) return local;
    const fb = this.symbolTables.lookupFunctionBlock(typeName);
    if (!fb) return undefined;
    const upper = fieldName.toUpperCase();
    return [...fb.inputs, ...fb.outputs, ...fb.inouts, ...fb.locals].find(
      (m) => m.name.toUpperCase() === upper,
    )?.declaration;
  };

  /** The expression reaches into a member: `s.r`, `a[1]`, `p^`. */
  private hasMemberAccess(expr: VariableExpression): boolean {
    return (
      expr.subscripts.length > 0 ||
      expr.fieldAccess.length > 0 ||
      expr.isDereference ||
      (expr.accessChain !== undefined && expr.accessChain.length > 0)
    );
  }

  /** An elementary type, or a struct, FB or enum this compile declares. */
  private isExactlyKnownType(name: string): boolean {
    if (ELEMENTARY_TYPES[canonicalElementaryName(name.toUpperCase())]) {
      return true;
    }
    if (this.isKnownCompositeType(name)) return true;
    const upper = name.toUpperCase();
    return (
      this.ast?.types.some(
        (td) =>
          td.name.toUpperCase() === upper &&
          td.definition.kind === "EnumDefinition",
      ) ?? false
    );
  }

  /**
   * Check if a type name refers to a known function block or struct type.
   */
  private isKnownCompositeType(name: string): boolean {
    if (!this.ast) return false;
    const upper = name.toUpperCase();
    if (this.ast.functionBlocks.some((fb) => fb.name.toUpperCase() === upper)) {
      return true;
    }
    if (
      this.ast.types.some(
        (td) =>
          td.name.toUpperCase() === upper &&
          td.definition.kind === "StructDefinition",
      )
    ) {
      return true;
    }
    // Also check library FBs via symbol tables
    if (this.symbolTables.lookupFunctionBlock(name)) {
      return true;
    }
    return false;
  }

  /** "The variables and the operand have the data type BOOL" (CODESYS "ExST Assignment: S=", "R="). */
  private checkSetReset(
    stmt: IfStatement,
    operand: IECType | undefined,
    scope: Scope,
  ): void {
    const check = (type: IECType | undefined, e: Expression): void => {
      if (!type || typeNameUtil(type).toUpperCase() === "BOOL") return;
      this.addError(
        `S= and R= take BOOL variables and a BOOL operand, got ${typeNameUtil(type)}`,
        e.sourceSpan.startLine,
        e.sourceSpan.startCol,
        e.sourceSpan.file,
      );
    };
    check(operand, stmt.condition);
    for (const s of stmt.thenStatements)
      if (s.kind === "AssignmentStatement")
        check(this.resolveExprType(s.target, scope), s.target);
  }

  private validateCondition(
    condType: IECType | undefined,
    condExpr: Expression,
  ): void {
    if (!condType) return;
    // Boolean data may be written as the integer literal 0 or 1 (IEC
    // 61131-3 6.3.2), as in Table 73's unconditional jump "1---->>LABELA"
    let inner = condExpr;
    while (inner.kind === "ParenthesizedExpression") inner = inner.expression;
    if (
      inner.kind === "LiteralExpression" &&
      inner.literalType === "INT" &&
      inner.typePrefix === undefined &&
      /^[01]$/.test(inner.rawValue.replace(/_/g, ""))
    ) {
      return;
    }

    // Conditions must be ANY_BIT (BOOL, BYTE, WORD, etc.)
    if (!_isTypeInCategory(condType, "ANY_BIT")) {
      this.addError(
        `Condition must be a boolean or bit type, got ${typeNameUtil(condType)}`,
        condExpr.sourceSpan.startLine,
        condExpr.sourceSpan.startCol,
        condExpr.sourceSpan.file,
      );
    }
  }

  private validateCaseSelector(
    selectorType: IECType,
    selectorExpr: Expression,
  ): void {
    // CASE selector must be ANY_INT, ANY_BIT, or enum (IEC 61131-3: ordinal types)
    if (
      !_isTypeInCategory(selectorType, "ANY_INT") &&
      !_isTypeInCategory(selectorType, "ANY_BIT") &&
      !_isTypeInCategory(selectorType, "ANY_CHAR") &&
      selectorType.typeKind !== "enum"
    ) {
      this.addError(
        `CASE selector must be an integer, bit, or enum type, got ${typeNameUtil(selectorType)}`,
        selectorExpr.sourceSpan.startLine,
        selectorExpr.sourceSpan.startCol,
        selectorExpr.sourceSpan.file,
      );
    }
  }

  /**
   * ADD, SUB, MUL and DIV are overloaded for durations and dates (IEC 61131-3
   * Table 30) and mean what the operators mean. The call is typed and checked
   * as the operation it stands for.
   */
  private temporalOperation(
    expr: FunctionCallExpression,
    scope: Scope,
  ): IECType | undefined {
    const operator = TEMPORAL_OPERATORS.get(expr.functionName.toUpperCase());
    const args = stripEnEno(expr.arguments).map((arg) => arg.value);
    if (
      operator === undefined ||
      args.length < 2 ||
      !args.some(
        ({ resolvedType: type }) =>
          type !== undefined && (isDurationType(type) || isInstantType(type)),
      )
    ) {
      return undefined;
    }
    expr.operation = args.reduce(
      (left, right): Expression => ({
        kind: "BinaryExpression",
        operator,
        left,
        right,
        sourceSpan: expr.sourceSpan,
      }),
    );
    const type = this.inferType(expr.operation, scope);
    if (type) expr.resolvedType = type;
    return type;
  }

  private validateFunctionCallArgs(
    expr: FunctionCallExpression,
    _scope: Scope,
  ): void {
    if (!this.stdRegistry) return;

    const nameUpper = expr.functionName.toUpperCase();
    const desc = this.stdRegistry.lookup(nameUpper);
    if (!desc) return; // User-defined or unknown — skip constraint checking

    // Validate argument types against parameter constraints. Strip EN/ENO
    // first — they're handled by the codegen wrapper and don't map onto the
    // declared signature, so leaving them in would shift positional indices
    // and the param at slot 0 would be type-checked against EN's BOOL.
    const userArgs = stripEnEno(expr.arguments);
    for (let i = 0; i < userArgs.length && i < desc.params.length; i++) {
      const arg = userArgs[i]!;
      const param = desc.params[i]!;
      if (arg.defaulted === true) continue;
      let argType = arg.value.resolvedType;

      // An enumerated value takes only SEL, MUX, EQ and NE (Table 38); a value
      // of a data type with named values is a value of its base type (6.4.4.3)
      // and is checked as one.
      if (
        argType?.typeKind === "enum" &&
        ELEMENTARY_ONLY.has(param.constraint)
      ) {
        const base = checkedNamedValuesBase(argType);
        if (base === undefined) {
          if (!ENUM_TYPE_FUNCTIONS.has(nameUpper)) {
            this.addError(
              `Argument '${param.name}' of '${nameUpper}' is the enumerated type ${typeNameUtil(argType)}: IEC 61131-3 Table 38 admits an enumerated value only to SEL, MUX, EQ and NE`,
              arg.value.sourceSpan.startLine,
              arg.value.sourceSpan.startCol,
              arg.value.sourceSpan.file,
            );
          }
          continue;
        }
        argType = base;
      }

      // A directly derived type has the generic type of the elementary type it
      // derives from, a subrange type that of its base, ANY_INT (IEC 61131-3
      // 6.4.2, rules 1 and 2): MYINT with ABS, STR10 with LEN.
      if (argType?.typeKind === "elementary")
        argType = this.derivedBase(argType);

      if (!argType || argType.typeKind !== "elementary") continue;

      const argTypeName = (argType as ElementaryType).name;

      // Check specific type constraint
      if (param.constraint === "specific" && param.specificType) {
        const specUpper = param.specificType.toUpperCase();
        // an integer literal takes the type it is given to when its value fits
        // (USINT_TO_BCD_BYTE(25), INT_TO_BCD(49))
        const specElem = ELEMENTARY_TYPES[specUpper];
        if (specElem && untypedIntegerFits(arg.value, specElem)) continue;
        if (argTypeName.toUpperCase() !== specUpper) {
          const specType = ELEMENTARY_TYPES[specUpper];
          // Allow implicit widening to the specific type
          if (specType && !_isAssignable(specType, argType)) {
            // Check if it's a narrowing (warning) vs truly incompatible (error)
            if (specType && isNarrowingConversion(specUpper, argTypeName)) {
              this.addWarning(
                `Argument '${param.name}' of '${nameUpper}' expects ${param.specificType}, got ${argTypeName} (narrowing)`,
                arg.value.sourceSpan.startLine,
                arg.value.sourceSpan.startCol,
                arg.value.sourceSpan.file,
              );
            } else {
              this.addError(
                `Argument '${param.name}' of '${nameUpper}' expects ${param.specificType}, got ${argTypeName}`,
                arg.value.sourceSpan.startLine,
                arg.value.sourceSpan.startCol,
                arg.value.sourceSpan.file,
              );
            }
          }
        }
      } else if (
        param.constraint === "BOOL" &&
        untypedIntegerFits(arg.value, ELEMENTARY_TYPES["BOOL"]!)
      ) {
        continue;
      } else if (!matchesConstraint(argTypeName, param.constraint)) {
        // Allow implicit widening: INT→REAL for ANY_REAL constraints, etc.
        // Check if the argument type can be implicitly widened to a type in the constraint category
        const canWiden = this.canWidenToConstraint(
          argTypeName,
          param.constraint,
        );
        if (!canWiden) {
          this.addError(
            `Argument '${param.name}' of '${nameUpper}' expects ${param.constraint}, got ${argTypeName}`,
            arg.value.sourceSpan.startLine,
            arg.value.sourceSpan.startCol,
            arg.value.sourceSpan.file,
          );
        }
      }
    }
  }

  /**
   * Check if a type can be implicitly widened to match a constraint.
   * E.g., INT can match ANY_REAL because INT→REAL is a valid widening.
   */
  private canWidenToConstraint(
    typeName: string,
    constraint: import("./std-function-registry.js").TypeConstraint,
  ): boolean {
    const upper = typeName.toUpperCase();
    // ANY_STRING: a CHAR is a STRING of one character, a WCHAR a WSTRING (IEC 61131-3 Figure 11)
    if (constraint === "ANY_STRING" && (upper === "CHAR" || upper === "WCHAR"))
      return true;
    // ANY_REAL: integer types can be implicitly promoted to REAL
    if (constraint === "ANY_REAL") {
      const elemType: ElementaryType = ELEMENTARY_TYPES[upper] ?? {
        typeKind: "elementary" as const,
        name: upper,
        sizeBits: 0,
      };
      return _isTypeInCategory(elemType, "ANY_INT");
    }
    // ANY_NUM: bit types can be promoted to numeric
    if (constraint === "ANY_NUM") {
      const elemType: ElementaryType = ELEMENTARY_TYPES[upper] ?? {
        typeKind: "elementary" as const,
        name: upper,
        sizeBits: 0,
      };
      return _isTypeInCategory(elemType, "ANY_BIT");
    }
    // ANY_BIT: integer types can be used in bit operations (CODESYS compat)
    if (constraint === "ANY_BIT") {
      const elemType: ElementaryType = ELEMENTARY_TYPES[upper] ?? {
        typeKind: "elementary" as const,
        name: upper,
        sizeBits: 0,
      };
      return _isTypeInCategory(elemType, "ANY_INT");
    }
    return false;
  }

  // ===========================================================================
  // Public API (backward compatible)
  // ===========================================================================

  /**
   * Check if a type belongs to a category.
   * Delegates to type-utils.
   */
  isTypeInCategory(
    type: IECType,
    category: import("./type-utils.js").TypeCategory,
  ): boolean {
    return _isTypeInCategory(type, category);
  }

  /**
   * Check if two types are compatible for assignment.
   * Delegates to type-utils isAssignable.
   */
  areTypesCompatible(target: IECType, source: IECType): boolean {
    return _isAssignable(target, source);
  }

  // ===========================================================================
  // Error/Warning Helpers
  // ===========================================================================

  /**
   * Add an error message.
   */
  private addError(
    message: string,
    line: number,
    column: number,
    file?: string,
  ): void {
    this.errors.push({
      message,
      line,
      column,
      severity: "error",
      ...(file ? { file } : {}),
    });
  }

  /**
   * Add a warning message.
   */
  protected addWarning(
    message: string,
    line: number,
    column: number,
    file?: string,
  ): void {
    this.warnings.push({
      message,
      line,
      column,
      severity: "warning",
      ...(file ? { file } : {}),
    });
  }
}

/** THIS or THIS^ alone. */
function isOwnInstance(e: Expression): boolean {
  return (
    e.kind === "VariableExpression" &&
    e.name.toUpperCase() === "THIS" &&
    e.fieldAccess.length === 0 &&
    e.subscripts.length === 0 &&
    !e.accessChain?.length
  );
}
