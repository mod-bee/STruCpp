// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ Semantic Analyzer
 *
 * Coordinates semantic analysis passes over the AST.
 * Builds symbol tables, performs type checking, and validates IEC semantics.
 */

import type {
  AccessStep,
  ASTNode,
  Argument,
  AssignmentStatement,
  ArrayLiteralExpression,
  AssertCall,
  CompilationUnit,
  ElementaryType,
  EnumDefinition,
  EnumType,
  Expression,
  FunctionBlockDeclaration,
  RefExpression,
  FunctionCallExpression,
  MethodCallExpression,
  LiteralExpression,
  MethodDeclaration,
  MockFunctionStatement,
  TypeDeclaration,
  TypeDefinition,
  TypeReference,
  VarBlock,
  VarDeclaration,
  VariableExpression,
  Statement,
  TestFile,
  TestStatement,
} from "../frontend/ast.js";
import { hasAttribute } from "../frontend/ast.js";
import type { CompileError, SourceSpan } from "../types.js";
import { isCopy } from "../frontend/lower-program-members.js";
import { describeInlineType } from "../frontend/lower-inline-types.js";
import { isQualifiedOnly } from "../frontend/attributes.js";
import { StdFunctionRegistry } from "./std-function-registry.js";
import { Scope, SymbolTables } from "./symbol-table.js";
import type {
  AnySymbol,
  FunctionBlockSymbol,
  FunctionSymbol,
  VariableSymbol,
} from "./symbol-table.js";
import { TypeChecker, type AnalyzerRules } from "./type-checker.js";
import { constantScopes, evalConstantInteger } from "./string-lengths.js";
import {
  interfaceClosure,
  interfaceExtendsItself,
  interfacePrototypes,
  findInterface,
} from "./interface-utils.js";
import {
  resolveInstancePaths,
  type InstancePathEntry,
} from "./instance-paths.js";
import {
  arrayDimSize,
  arrayElementTypeName,
  arrayTotalSize,
  buildEnumMemberMap,
  isEnumType,
  describeType,
  ELEMENTARY_TYPES,
  enumTypeOf,
  evalIntConst,
  NAMED_VALUES_BASE_TYPES,
  getBitAccessWidth,
  isAnyDescriptorType,
  isVarInfoType,
  isDeclarableGenericType,
  isStandardPartialAccessType,
  MAX_TYPE_ALIAS_DEPTH,
  parsePartialAccess,
  resolveArrayElementType,
  resolveArrayShape,
  resolveArrayShapeByName,
  resolveFieldType,
  type ArrayShape,
  type EnumMemberEntry,
  TYPE_CATEGORIES,
  TYPE_CLASS_MEMBERS,
  systemTypeClassMember,
  shownTypeName,
} from "./type-utils.js";
import {
  bareVariableNames,
  blockKeyword,
  isEnArgument,
  isEnEnoArgument,
  isEnoArgument,
  stripEnEno,
  walkAST,
} from "../ast-utils.js";
import {
  exactIntegerLiteralValue,
  IEC_INTEGER_MAX,
  IEC_INTEGER_MIN,
} from "../literal-utils.js";
import {
  describeStdParams,
  stdParamIndex,
  stdParamNameAt,
  type StdSignature,
} from "./std-function-registry.js";
import { checkFunctionBlockRules } from "./fb-rules.js";
import { checkFbLifecycleRules, fbLineage } from "./fb-lifecycle.js";
import { checkStructLayouts } from "./struct-layout.js";
import { checkPartlyLocated } from "./partly-located.js";

import { checkDeclarationNames, isIecKeyword } from "./declaration-names.js";
import { bindOwnMethodCalls } from "./own-method-calls.js";
import { bindOwnPropertyAccess } from "./own-property-access.js";

// =============================================================================
// Located Variable Address Parsing
// =============================================================================

/**
 * Parsed components of a located variable address.
 */
interface ParsedAddress {
  area: "I" | "Q" | "M"; // Input, Output, Memory
  size: "X" | "B" | "W" | "D" | "L"; // Bit, Byte, Word, DWord, LWord
  byteIndex: number;
  bitIndex: number;
}

/** Bytes of an elementary type at a located address in a flat image (CompileOptions.locatedAreas). */
const LOCATED_WIDTH: Readonly<Record<string, number>> = {
  BOOL: 1,
  SINT: 1,
  USINT: 1,
  BYTE: 1,
  CHAR: 1,
  INT: 2,
  UINT: 2,
  WORD: 2,
  WCHAR: 2,
  DINT: 4,
  UDINT: 4,
  DWORD: 4,
  REAL: 4,
  LINT: 8,
  ULINT: 8,
  LWORD: 8,
  LREAL: 8,
  TIME: 8,
  LTIME: 8,
  DATE: 8,
  LDATE: 8,
  TOD: 8,
  TIME_OF_DAY: 8,
  LTOD: 8,
  DT: 8,
  DATE_AND_TIME: 8,
  LDT: 8,
};

/**
 * Parse a located variable address string.
 * @param address Address string like "%IX0.0" or "%QW10"
 * @returns Parsed address components or null if invalid
 */
function parseAddress(address: string): ParsedAddress | null {
  // Pattern: %<area><size><byte_index>.<bit_index>
  // Examples: %IX0.0, %QX2.3, %IW10, %QW5, %MW100, %MD50
  const match = address.match(/^%([IQM])([XBWDL]?)(\d+)(?:\.(\d+))?$/i);
  if (!match) {
    return null;
  }

  const area = match[1]!.toUpperCase() as "I" | "Q" | "M";
  let size = match[2]?.toUpperCase() as "X" | "B" | "W" | "D" | "L" | undefined;
  const byteIndex = parseInt(match[3]!, 10);
  const bitIndex = match[4] ? parseInt(match[4], 10) : 0;

  // Default size to X (bit) if not specified and bit index is present
  if (!size) {
    size = "X";
  }

  return { area, size, byteIndex, bitIndex };
}

/**
 * Variable-block kinds that may carry a physical location ("AT %...").
 *
 * IEC 61131-3 allows located declarations in VAR and VAR_GLOBAL only — interface
 * sections describe a call contract, not hardware. The editor enforces the same
 * set at edit and load time (DISALLOWED_LOCATION_CLASSES, GitHub issue #904), so
 * enforcing it here keeps hand-written and editor-authored ST consistent.
 *
 * VAR_EXTERNAL is the sharpest case: it references storage a CONFIGURATION
 * VAR_GLOBAL owns, codegen emits it as `GlobalVar<T>*` and collects located
 * variables from local declarations only, so an address written there is silently
 * dropped while also duplicating the address the global legitimately claims.
 */
const LOCATABLE_BLOCK_TYPES: ReadonlySet<string> = new Set([
  "VAR",
  "VAR_GLOBAL",
]);

/**
 * The bank a located address lives in: its area and its size class.
 *
 * Two addresses can only collide within one bank. The image is not flat memory
 * -- each size class has its own array in the runtime (bool_memory[][],
 * int_memory[], dint_memory[], lint_memory[]) and the index selects an element
 * of THAT array -- so %MW0 and %MD0 name unrelated storage rather than
 * overlapping bytes.
 */
function bankKey(parsed: ParsedAddress): string {
  return `${parsed.area}${parsed.size}`;
}

/**
 * The first slot a located address names, as a linear index into its bank.
 *
 * Bit addresses linearise as `byte*8 + bit` so that consecutive bits are
 * consecutive slots across a byte boundary (%IX0.7 and %IX1.0 are slots 7 and
 * 8). Every other size class indexes its array directly.
 */
function firstSlot(parsed: ParsedAddress): number {
  return parsed.size === "X"
    ? parsed.byteIndex * 8 + parsed.bitIndex
    : parsed.byteIndex;
}

/**
 * Elementary types that may sit at an address of the given size.
 *
 * For an array, this is checked against the ELEMENT type: `ARRAY [0..66] OF
 * WORD AT %MW60` occupies 67 consecutive WORD slots, so what has to fit the
 * `W` size class is WORD, not the array as a whole.
 */
function getCompatibleTypes(size: "X" | "B" | "W" | "D" | "L"): string[] {
  switch (size) {
    case "X":
      return ["BOOL"];
    case "B":
      return ["BYTE", "USINT", "SINT"];
    case "W":
      return ["WORD", "INT", "UINT"];
    case "D":
      return ["DWORD", "DINT", "UDINT", "REAL"];
    case "L":
      return ["LWORD", "LINT", "ULINT", "LREAL"];
  }
}

/**
 * What a located declaration actually occupies in the process image.
 *
 * A plain variable takes one slot and must itself fit the size class. An array
 * takes one slot PER ELEMENT, laid out consecutively from the declared address,
 * and it is the element type that must fit -- `HR AT %MW60 : ARRAY [0..66] OF
 * WORD` means %MW60 through %MW126, each a WORD (openplc-editor#565).
 *
 * Arrays are supported here because nothing in the descriptor table stands in
 * the way: it is flat, one `{area, size, index, pointer}` row per slot, so an
 * array is N rows rather than a new mechanism. (The pre-strucpp toolchain
 * refused these because MatIEC could not express them at all; that constraint
 * left with MatIEC.)
 *
 * Returns a `reason` instead of a shape for the array forms that have no
 * meaningful linear layout. Each is rejected with its own sentence rather than
 * falling through to the type-compatibility error, which would otherwise
 * report the compiler's internal `__INLINE_ARRAY_<T>` spelling at the user.
 */
type LocatedShape =
  | { elementTypeName: string; slotCount: number; reason?: undefined }
  | {
      reason: string;
      /** A reason of the C++ back end's slot binding only: a flat image lays the array out row by row. */
      slotBoundOnly?: true;
      elementTypeName?: undefined;
      slotCount?: undefined;
    };

function resolveLocatedShape(
  type: TypeReference,
  ast: CompilationUnit,
): LocatedShape {
  // A variable-length array carries no bounds anywhere — the AST builder
  // records only its rank, in the synthetic `__VLA_<rank>_<T>` name — so
  // `resolveArrayShape` cannot see it and it would otherwise fall through to
  // the scalar branch and be reported as an incompatible type named
  // `__VLA_1D_WORD`. Catch it here so the message says what is actually wrong.
  if (type.name.toUpperCase().startsWith("__VLA_")) {
    return {
      reason: `its length is not known at compile time. A located array needs constant bounds, because each element is bound to a fixed address before the program runs`,
    };
  }

  const shape: ArrayShape | undefined = resolveArrayShape(type, ast);
  if (!shape) {
    // Not an array: the declaration is the slot, and its own type is what
    // has to fit the size class.
    return { elementTypeName: type.name, slotCount: 1 };
  }

  if (shape.dims.length !== 1) {
    return {
      reason: `a ${shape.dims.length}-dimensional array has no single linear run of addresses to occupy. Declare it unlocated, or use a one-dimensional array`,
      slotBoundOnly: true,
    };
  }

  const dim = shape.dims[0];
  if (!dim) {
    // `ARRAY [*]` or a bound that isn't a compile-time constant. The runtime
    // binds each element to a fixed address, so the count has to be known
    // when the descriptor table is emitted -- not when the program runs.
    return {
      reason: `its length is not known at compile time. A located array needs constant bounds, because each element is bound to a fixed address before the program runs`,
    };
  }

  const slotCount = arrayDimSize(dim);
  if (slotCount === undefined || slotCount <= 0) {
    return { reason: `its declared bounds are empty` };
  }

  return { elementTypeName: shape.elementTypeName, slotCount };
}

// =============================================================================
// Analysis Result
// =============================================================================

/**
 * Result of semantic analysis.
 */
export interface SemanticAnalysisResult {
  /** Whether analysis was successful (no errors) */
  success: boolean;

  /** Symbol tables built during analysis */
  symbolTables: SymbolTables;

  /** Errors found during analysis */
  errors: CompileError[];

  /** Warnings found during analysis */
  warnings: CompileError[];

  /** Distinct instance paths and globals reached from `instance_paths` POUs; filled with `externalInstancePaths`. */
  instancePaths: InstancePathEntry[];
}

/** Options of {@link SemanticAnalyzer.analyze}. */
export interface SemanticAnalysisOptions {
  /** Compile instance paths and globals of `instance_paths` POUs as host calls. */
  externalInstancePaths?: boolean;
  /** Source files whose programs, configurations and top-level globals the host owns (all when undefined). */
  externalSources?: readonly string[];
}

// =============================================================================
// Semantic Analyzer
// =============================================================================

/**
 * Semantic analyzer for IEC 61131-3 programs.
 *
 * Performs the following passes:
 * 1. Symbol table building - Index all declarations
 * 2. Type checking - Verify type correctness
 * 3. Semantic validation - Check IEC semantic rules
 */
/**
 * Why an `AT` operand cannot be compiled, in the words the user needs.
 *
 * Every place that reads an `AT` operand — POU-local `VAR`, top-level
 * `VAR_GLOBAL`, `CONFIGURATION VAR_GLOBAL` — reaches the same two dead ends, so
 * the wording lives here rather than three times over. An alias reported as an
 * "invalid address format" sends the user looking for a typo in something that
 * is spelled correctly, and that is exactly what happened in the CONFIGURATION
 * path while the POU path had already been taught better.
 */
export function unusableAddressMessage(decl: VarDeclaration): string {
  if (decl.addressKind === "partly") {
    return (
      `${decl.address} is a partly specified location (IEC 61131-3 6.5.5.4): a variable of a PROGRAM's or ` +
      `FUNCTION_BLOCK's VAR, or a structure component, takes it, and VAR_CONFIG gives each instance its address; ` +
      `here the variable needs its full address, such as ${decl.address?.slice(0, 2)}X0.0`
    );
  }
  if (decl.addressKind === "relative") {
    return (
      `${decl.address} is a relative location, the place of a member in its structure (IEC 61131-3 6.4.4.7); ` +
      `a variable takes a direct address such as %M${decl.address?.slice(1)}`
    );
  }
  if (decl.addressKind === "alias") {
    // The parser accepts `AT Motor_Start` so the OpenPLC Editor can read its own
    // declarations with this parser. A compile is a different matter: an alias
    // names an I/O channel the editor knows about and the compiler does not, so
    // it has to have been resolved to a real address before we get here.
    return (
      `'${decl.address}' is an I/O alias, not an address, and it was not resolved before compiling. ` +
      `Check that '${decl.address}' still names a channel in the device configuration; ` +
      `a variable bound to an alias that no longer exists is left unlocated.`
    );
  }
  // IEC 61131-3 6.5.5.2: the levels of a hierarchical address are implementer
  // specific; this compiler has one level and, for a bit, the bit number.
  if (/^%[IQM][XBWDL]?\d+(\.\d+){2,}$/i.test(decl.address ?? "")) {
    return (
      `${decl.address}: addresses here have one level and a bit (%IX7.5, %QW4); ` +
      `deeper hierarchical addresses are Implementer specific (IEC 61131-3 6.5.5.2) and not used here`
    );
  }
  return `Invalid address format: ${decl.address}`;
}

/**
 * Information about a located variable for validation.
 */
interface LocatedVarInfo {
  name: string;
  address: string;
  parsed: ParsedAddress;
  typeName: string;
  /** "configuration" covers CONFIGURATION VAR_GLOBAL ... AT. Those live in
   *  ast.configurations[].varBlocks rather than ast.globalVarBlocks, so they are
   *  gathered during validation (collectConfigurationLocatedVars) instead of
   *  during symbol building. */
  scopeType: "program" | "function" | "functionBlock" | "configuration";
  scopeName: string;
  declaration: VarDeclaration;
}

/**
 * Context for undeclared variable checking within a POU scope.
 */
interface UndeclaredVarContext {
  functionName?: string;
  fbName?: string;
  methodName?: string;
  propertyName?: string;
}

/** One parameter of a callee, in the order it was declared. */
interface InOutSlot {
  name: string;
  kind: "input" | "inout" | "output";
  type: string;
  /** The declared type, with its STRING length. */
  declared?: TypeReference;
  /** A `VAR_IN_OUT CONSTANT` (CODESYS): read, never written, by the callee. */
  constant?: boolean;
}

/** What a call invokes, as a diagnostic names it, and its parameters. */
interface Callee {
  what: string;
  slots: InOutSlot[];
  /** The function block type, when the call is an instance's. */
  fbType?: string;
}

/**
 * The other names of the standard blocks' inputs, to their names here: IEC 61131-3 Table 43 gives SR and RS
 * a long form (SET1, RESET; SET, RESET1), the only one CODESYS and TwinCAT have; their counters name R and LD
 * RESET and LOAD.
 */
const STD_FB_INPUT_NAMES: ReadonlyArray<[RegExp, Record<string, string>]> = [
  [/^SR$/, { SET1: "S1", RESET: "R" }],
  [/^RS$/, { SET: "S", RESET1: "R1" }],
  [/^CTU(_\w+)?$/, { RESET: "R" }],
  [/^CTD(_\w+)?$/, { LOAD: "LD" }],
  [/^CTUD(_\w+)?$/, { RESET: "R", LOAD: "LD" }],
];

/** The name of a standard block's input a call gives by its other name, or undefined. */
export function stdFbInputName(
  fbType: string,
  name: string,
): string | undefined {
  const t = fbType.toUpperCase();
  for (const [re, map] of STD_FB_INPUT_NAMES)
    if (re.test(t)) return map[name.toUpperCase()];
  return undefined;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function slot(
  name: string,
  kind: InOutSlot["kind"],
  declared: TypeReference,
  constant = false,
): InOutSlot {
  return {
    name: name.toUpperCase(),
    kind,
    type: declared.name.toUpperCase(),
    declared,
    ...(constant ? { constant: true } : {}),
  };
}

/** A STRING / WSTRING declared without a length (STruC++ and its C++ runtime). */
const DEFAULT_STRING_LENGTH = 254;

/** How a partial access reads in a diagnostic: "Bit", "Byte", "Word", "Dword". */
function partLabel(part: { resultType: string }): string {
  return part.resultType === "BOOL"
    ? "Bit"
    : part.resultType.charAt(0) + part.resultType.slice(1).toLowerCase();
}

/** IEC operators CODESYS refuses as method names; type conversions are checked through the registry. */
const OPERATOR_NAMES: ReadonlySet<string> = new Set([
  ...["ADD", "SUB", "MUL", "DIV", "MOD", "EXPT", "MOVE"],
  ...["SEL", "MAX", "MIN", "LIMIT", "MUX"],
  ...["GT", "GE", "EQ", "LE", "LT", "NE", "AND", "OR", "XOR", "NOT"],
  ...["SHL", "SHR", "ROL", "ROR", "ABS", "SQRT", "LN", "LOG", "EXP"],
  ...["SIN", "COS", "TAN", "ASIN", "ACOS", "ATAN", "TRUNC", "TRUNC_INT"],
  ...["ADR", "BITADR", "SIZEOF", "INDEXOF", "LOWER_BOUND", "UPPER_BOUND"],
]);

/** Value range of each named-values base type, where a JS number holds it. */
const NAMED_VALUES_RANGE: Record<string, [number, number]> = {
  SINT: [-128, 127],
  INT: [-32768, 32767],
  DINT: [-2147483648, 2147483647],
  LINT: [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER],
  USINT: [0, 255],
  UINT: [0, 65535],
  UDINT: [0, 4294967295],
  ULINT: [0, Number.MAX_SAFE_INTEGER],
  BYTE: [0, 255],
  WORD: [0, 65535],
  DWORD: [0, 4294967295],
  LWORD: [0, Number.MAX_SAFE_INTEGER],
};

/** What a bare enumerated value in an initial value is read against. */
type IECContext =
  | { kind: "enum"; name: string; values: ReadonlySet<string> }
  | { kind: "array"; element: IECContext }
  | { kind: "members"; fields: ReadonlyMap<string, TypeReference> };

export class SemanticAnalyzer {
  private symbolTables: SymbolTables;
  private typeChecker: TypeChecker;
  private stdRegistry: StdFunctionRegistry;
  private enumMemberMap: Map<string, EnumMemberEntry> = new Map();
  /** Values of enumerations declared {attribute 'qualified_only'} → type. */
  private qualifiedOnlyMembers = new Map<string, string>();
  /** Uppercase names of the TYPEs hoisted from the test file being analyzed. */
  private testTypeNames = new Set<string>();
  private errors: CompileError[] = [];
  private warnings: CompileError[] = [];

  /** Track all located variables for duplicate detection */
  private locatedVars: LocatedVarInfo[] = [];

  private readonly rules: AnalyzerRules;

  constructor(rules: AnalyzerRules = {}) {
    this.rules = rules;
    this.stdRegistry = new StdFunctionRegistry();
    this.symbolTables = new SymbolTables();
    this.typeChecker = new TypeChecker(
      this.symbolTables,
      this.stdRegistry,
      rules,
    );
  }

  /**
   * Analyze a compilation unit.
   * @param ast The compilation unit to analyze
   * @param existingSymbolTables Optional pre-populated symbol tables (e.g., with library symbols)
   */
  analyze(
    ast: CompilationUnit,
    existingSymbolTables?: SymbolTables,
    options: SemanticAnalysisOptions = {},
  ): SemanticAnalysisResult {
    this.errors = [];
    this.warnings = [];
    this.locatedVars = [];

    // Use provided symbol tables (with library symbols pre-registered) or create new ones
    if (existingSymbolTables) {
      this.symbolTables = existingSymbolTables;
      this.typeChecker = new TypeChecker(
        this.symbolTables,
        this.stdRegistry,
        this.rules,
      );
    }

    // Pass 1: Build symbol tables
    this.buildSymbolTables(ast);
    this.programInstances = this.nameProgramInstances(ast);

    // A block's own method called bare is THIS^.<method>(...).
    bindOwnMethodCalls(
      ast,
      (name) =>
        this.symbolTables.lookupFunction(name) !== undefined ||
        this.stdRegistry.lookup(name) !== undefined ||
        this.stdRegistry.resolveConversion(name) !== undefined,
    );

    // Standard calls are read by position from here on.
    this.bindStdFunctionArguments([ast]);

    // A block's own property named bare reads and writes as THIS^.<property>.
    bindOwnPropertyAccess(ast);

    // Initial values hold constants' values, not references to them.
    this.foldConstantInitializers(ast);

    // `w.K`, a bit of w numbered by the constant K (CODESYS), is `w.<value of K>` from here on.
    this.bindConstantBitIndices(ast);

    // BOOL#<n> is 0 or 1 (IEC 61131-3 §6.3.2).
    walkAST(ast, (node) => {
      if (node.kind !== "LiteralExpression") return;
      const lit = node as LiteralExpression;
      if (lit.typePrefix !== "BOOL" || lit.value === 0 || lit.value === 1) {
        return;
      }
      this.addError(
        `'${lit.rawValue}' is not a BOOL: write BOOL#0, BOOL#1, BOOL#TRUE or BOOL#FALSE`,
        lit.sourceSpan.startLine,
        lit.sourceSpan.startCol,
        lit.sourceSpan.file,
      );
    });

    // Reported before the gates below so a type error in any merged source cannot hide
    // an undefined type — and excluded from them, so the reverse cannot happen either.
    const errorsBeforeTypeReferences = this.errors.length;
    this.validateTypeReferences(ast);
    const typeReferenceErrors = this.errors.length - errorsBeforeTypeReferences;

    // Method defaults that read variables, flagged before the calls are
    // checked against them.
    for (const fb of ast.functionBlocks) {
      for (const method of fb.methods) {
        this.validateMethodDefaults(fb, method, ast);
      }
    }

    const paths = resolveInstancePaths(ast, this.symbolTables, {
      external: options.externalInstancePaths === true,
      ...(options.externalSources !== undefined
        ? { externalSources: options.externalSources }
        : {}),
    });
    this.errors.push(...paths.errors);

    // Pass 2: Type checking
    if (this.errors.length - typeReferenceErrors === 0) {
      const typeResult = this.typeChecker.check(ast);
      this.errors.push(...typeResult.errors);
      this.warnings.push(...typeResult.warnings);
    }

    // Pass 3: Semantic validation
    if (this.errors.length - typeReferenceErrors === 0) {
      this.validateSemantics(ast);
    }

    return {
      success: this.errors.length === 0,
      symbolTables: this.symbolTables,
      errors: this.errors,
      warnings: this.warnings,
      instancePaths: paths.entries,
    };
  }

  /**
   * Resolve a type name to its registered type (preserves enum typeKind)
   * or fall back to a generic elementary type for unknown/user-defined types.
   */
  private resolveVarType(typeName: string): EnumType | ElementaryType {
    const typeSymbol = this.symbolTables.globalScope.lookup(typeName);
    return typeSymbol?.kind === "type" && typeSymbol.resolvedType
      ? (typeSymbol.resolvedType as EnumType | ElementaryType)
      : { typeKind: "elementary" as const, name: typeName, sizeBits: 0 };
  }

  /**
   * Which generic families an argument's type may be passed to. An array takes
   * its element's families, so `ARRAY OF DINT` reaches an `ANY_INT` pin and
   * `ARRAY OF REAL` does not. Undefined when a generic accepts it at all.
   */
  private genericCategoriesFor(
    typeName: string,
  ): readonly string[] | undefined {
    const upper = typeName.toUpperCase();
    const direct = TYPE_CATEGORIES[upper];
    if (direct) return direct;

    const element = arrayElementTypeName(upper);
    if (element) {
      const inner = TYPE_CATEGORIES[element];
      return inner
        ? [...inner, "ANY_DERIVED"]
        : this.isKnownType(element)
          ? ["ANY", "ANY_DERIVED"]
          : undefined;
    }

    // A declared structure or enumeration.
    return this.isKnownType(upper) ? ["ANY", "ANY_DERIVED"] : undefined;
  }

  /**
   * Data types, functions, function blocks, programs and interfaces share one name space: "Namespaces and types that
   * have no enclosing namespace are members of the global namespace" (IEC 61131-3 6.9.1), one name, one element of it;
   * CODESYS looks "POU or type names" up as one step ("Shadowing Rules"). Two of one kind are reported elsewhere.
   */
  private checkOneNameOneElement(ast: CompilationUnit): void {
    type Named = { name: string; sourceSpan: SourceSpan };
    const first = new Map<string, { what: string; at: Named }>();
    const add = (what: string, list: readonly Named[]): void => {
      for (const at of list) {
        const key = at.name.toUpperCase();
        const other = first.get(key);
        if (!other) {
          first.set(key, { what, at });
          continue;
        }
        if (other.what === what && what !== "an interface") continue;
        const a = other.at.sourceSpan,
          b = at.sourceSpan;
        // the later of the two is the one in error, when one file has both
        const [old, late] =
          a.file === b.file && a.startLine > b.startLine
            ? [{ what, at }, other]
            : [other, { what, at }];
        const o = old.at.sourceSpan;
        this.addError(
          `'${late.at.name}' is declared as ${late.what}, but the name is already that of ${old.what} (${o.file ? `${o.file}:${o.startLine}` : `line ${o.startLine}`}): ` +
            `data types, functions, function blocks, programs and interfaces share one name space (IEC 61131-3 6.9.1); rename one of them`,
          late.at.sourceSpan.startLine,
          late.at.sourceSpan.startCol,
          late.at.sourceSpan.file,
        );
      }
    };
    add(
      "a data type",
      ast.types.filter((t) => t.inline === undefined),
    );
    add("a function", ast.functions);
    add(
      "a function block",
      ast.functionBlocks.filter((fb) => !fb.ofProgram),
    );
    add("an interface", ast.interfaces);
    add("a program", ast.programs);
  }

  /**
   * Build symbol tables from the AST.
   */
  /** See {@link nameProgramInstances}. */
  private programInstances: ReadonlyMap<string, string> = new Map();

  /**
   * With `seesInside`: the instances of the CONFIGURATION by their names (`PROGRAM P1 WITH T : Pump`, `P1.n`), unless
   * something else has the name. Each name upper case, with its program's.
   */
  private nameProgramInstances(ast: CompilationUnit): Map<string, string> {
    const names = new Map<string, string>();
    if (this.rules.seesInside === undefined) return names;
    const scope = this.symbolTables.globalScope;
    for (const c of ast.configurations) {
      const globals = new Set(
        [...c.varBlocks, ...c.resources.flatMap((r) => r.varBlocks)]
          .flatMap((b) => b.declarations.flatMap((d) => d.names))
          .map((n) => n.toUpperCase()),
      );
      for (const pi of c.resources.flatMap((r) => r.programInstances)) {
        const name = pi.instanceName.toUpperCase();
        const program = scope.lookup(pi.programType);
        if (
          program?.kind !== "program" ||
          scope.lookup(name) !== undefined ||
          globals.has(name)
        )
          continue;
        scope.define({ ...program, name: pi.instanceName });
        names.set(name, program.name.toUpperCase());
      }
    }
    return names;
  }

  private buildSymbolTables(ast: CompilationUnit): void {
    // One name, one data type: a second TYPE of a name already declared in
    // this compilation (another file included) is an error, never a silent
    // replacement of the first. IEC 61131-3 6.4.4.1.1 (a type declaration
    // gives the type its name) and 6.9.1 (one name, one language element per
    // namespace; this compilation is the global namespace). A hoisted inline
    // type carries a generated name and is not checked here.
    const firstType = new Map<string, TypeDeclaration>();
    for (const typeDecl of ast.types) {
      if (typeDecl.inline !== undefined) continue;
      const key = typeDecl.name.toUpperCase();
      const first = firstType.get(key);
      if (first === undefined) {
        firstType.set(key, typeDecl);
        continue;
      }
      const where = first.sourceSpan.file
        ? `${first.sourceSpan.file}:${first.sourceSpan.startLine}`
        : `line ${first.sourceSpan.startLine}`;
      this.addError(
        `Data type '${typeDecl.name}' is already declared (${where}): one name, ` +
          `one declaration (IEC 61131-3 6.4.4.1.1, 6.9.1)`,
        typeDecl.sourceSpan.startLine,
        typeDecl.sourceSpan.startCol,
        typeDecl.sourceSpan.file,
      );
    }
    this.checkOneNameOneElement(ast);
    // Register type declarations
    for (const typeDecl of ast.types) {
      try {
        // Use enum typeKind for EnumDefinition so CASE and type checks work correctly
        const resolvedType: EnumType | ElementaryType =
          typeDecl.definition.kind === "EnumDefinition"
            ? enumTypeOf(
                typeDecl.name,
                typeDecl.definition,
                hasAttribute(typeDecl, "strict"),
              )
            : {
                typeKind: "elementary" as const,
                name: typeDecl.name,
                sizeBits: 0,
              };
        this.symbolTables.globalScope.defineOrReplace({
          name: typeDecl.name,
          kind: "type",
          declaration: typeDecl,
          resolvedType,
        });

        // Surface each enum member as a separate `EnumValueSymbol`
        // in the global scope.  Type-checking uses the
        // `enumMemberMap` built below for resolution, but
        // autocomplete walks `scope.getAllSymbols()` — without
        // these entries, bare enum values (`Stopped`, `Running`, …)
        // never appear in the suggestion list even though the
        // language accepts them.  Skip names already claimed by a
        // real symbol (e.g. a global variable with the same
        // identifier) to avoid silently shadowing them.
        // An inline enumeration's members belong to its POU, not the global scope.
        if (
          typeDecl.definition.kind === "EnumDefinition" &&
          typeDecl.inline?.owner === undefined &&
          !isQualifiedOnly(typeDecl.attributes)
        ) {
          typeDecl.definition.members.forEach((member, index) => {
            const existing = this.symbolTables.globalScope.lookupLocal(
              member.name,
            );
            // A linked library's member of the same name gives way.
            if (
              existing !== undefined &&
              !(existing.kind === "enumValue" && existing.fromLibrary === true)
            ) {
              return;
            }
            this.symbolTables.globalScope.defineOrReplace({
              name: member.name,
              kind: "enumValue",
              enumType: typeDecl.name,
              // Ordinal default; explicit values (`MEMBER := 5`) are
              // resolved by the analyzer's expression pass elsewhere
              // and not consumed by autocomplete.
              value: index,
            });
          });
        }
      } catch (err) {
        if (err instanceof Error) {
          this.addError(
            err.message,
            typeDecl.sourceSpan.startLine,
            typeDecl.sourceSpan.startCol,
            typeDecl.sourceSpan.file,
          );
        }
      }
    }

    // Reverse lookup: enum member name → owning enum type.
    //
    // A library's enums count too — a program that imports one may name its
    // members directly. Listed after the project's, so a clash is reported as
    // ambiguous rather than resolving silently to the library.
    const ownTypes = new Set(ast.types.map((t) => t.name.toUpperCase()));
    const enumDescriptors: Array<{
      name: string;
      members: string[];
      library?: boolean;
    }> = ast.types
      .filter(
        (t) =>
          t.definition.kind === "EnumDefinition" &&
          t.inline?.owner === undefined &&
          !hasAttribute(t, "qualified_only"),
      )
      .map((t) => ({
        name: t.name,
        members:
          t.definition.kind === "EnumDefinition"
            ? t.definition.members.map((m) => m.name)
            : [],
      }));
    for (const sym of this.symbolTables.globalScope.getAllSymbols()) {
      if (sym.kind !== "type" || sym.resolvedType?.typeKind !== "enum")
        continue;
      // An inline enumeration's members belong to its POU, not the global
      // member table.
      if (
        (sym.declaration as TypeDeclaration | undefined)?.inline?.owner !==
        undefined
      )
        continue;
      const enumType = sym.resolvedType as EnumType;
      if (enumType.values.length === 0) continue;
      // `{attribute 'qualified_only'}` (CODESYS): its values are written
      // `E.value` only, so they are no bare names.
      if (hasAttribute(sym.declaration, "qualified_only")) {
        for (const v of enumType.values) {
          this.qualifiedOnlyMembers.set(v.toUpperCase(), enumType.name);
        }
        continue;
      }
      enumDescriptors.push({
        name: enumType.name,
        members: enumType.values,
        library: !ownTypes.has(enumType.name.toUpperCase()),
      });
    }
    this.enumMemberMap = buildEnumMemberMap(enumDescriptors);
    this.qualifyInitialEnumValues(ast);

    // Register function declarations
    for (const funcDecl of ast.functions) {
      try {
        const returnType = this.resolveVarType(
          funcDecl.returnType.name.toUpperCase(),
        );
        this.symbolTables.globalScope.defineOrReplace({
          name: funcDecl.name,
          kind: "function",
          declaration: funcDecl,
          returnType,
          parameters: [],
        });

        // Create local scope for function
        const scope = this.symbolTables.createFunctionScope(funcDecl.name);
        this.buildVarBlockSymbols(
          funcDecl.varBlocks,
          scope,
          "function",
          funcDecl.name,
          false,
        );
      } catch (err) {
        if (err instanceof Error) {
          this.addError(
            err.message,
            funcDecl.sourceSpan.startLine,
            funcDecl.sourceSpan.startCol,
            funcDecl.sourceSpan.file,
          );
        }
      }
    }

    // Register function block declarations
    for (const fbDecl of ast.functionBlocks) {
      try {
        const symbol: FunctionBlockSymbol = {
          name: fbDecl.name,
          kind: "functionBlock",
          declaration: fbDecl,
          inputs: [],
          outputs: [],
          inouts: [],
          locals: [],
        };
        if (fbDecl.ofProgram) this.symbolTables.defineProgramMembers(symbol);
        else this.symbolTables.globalScope.defineOrReplace(symbol);

        // Create local scope for function block
        const scope = this.symbolTables.createFBScope(fbDecl.name);
        this.buildVarBlockSymbols(
          fbDecl.varBlocks,
          scope,
          "functionBlock",
          fbDecl.name,
          true,
        );

        // Create method scopes (parent = FB scope for correct lookup chain)
        for (const method of fbDecl.methods) {
          try {
            const methodScope = this.symbolTables.createMethodScope(
              fbDecl.name,
              method.name,
            );
            this.buildVarBlockSymbols(
              method.varBlocks,
              methodScope,
              "functionBlock",
              fbDecl.name,
              false,
            );
            // Register method return variable (MethodName := value)
            if (method.returnType) {
              methodScope.define(
                this.resultVariable(
                  method.name,
                  method.returnType,
                  method.sourceSpan,
                ),
              );
            }
          } catch (methodErr) {
            if (methodErr instanceof Error) {
              this.addError(
                methodErr.message,
                method.sourceSpan.startLine,
                method.sourceSpan.startCol,
                method.sourceSpan.file,
              );
            }
          }
        }
        for (const prop of fbDecl.properties)
          this.symbolTables.createPropertyScope(
            fbDecl.name,
            this.resultVariable(prop.name, prop.type, prop.sourceSpan),
          );
      } catch (err) {
        if (err instanceof Error) {
          this.addError(
            err.message,
            fbDecl.sourceSpan.startLine,
            fbDecl.sourceSpan.startCol,
            fbDecl.sourceSpan.file,
          );
        }
      }
    }

    // Register interface declarations as types (so they can be used in IMPLEMENTS and var types)
    for (const ifaceDecl of ast.interfaces) {
      try {
        const resolvedType: ElementaryType = {
          typeKind: "elementary",
          name: ifaceDecl.name,
          sizeBits: 0,
        };
        this.symbolTables.globalScope.defineOrReplace({
          name: ifaceDecl.name,
          kind: "type",
          declaration:
            undefined as unknown as import("../frontend/ast.js").TypeDeclaration,
          resolvedType,
        });
      } catch (err) {
        if (err instanceof Error) {
          this.addError(
            err.message,
            ifaceDecl.sourceSpan.startLine,
            ifaceDecl.sourceSpan.startCol,
            ifaceDecl.sourceSpan.file,
          );
        }
      }
    }

    // Register program declarations
    for (const progDecl of ast.programs) {
      try {
        this.symbolTables.globalScope.defineOrReplace({
          name: progDecl.name,
          kind: "program",
          declaration: progDecl,
          variables: [],
        });

        // Create local scope for program
        const scope = this.symbolTables.createProgramScope(progDecl.name);
        this.buildVarBlockSymbols(
          progDecl.varBlocks,
          scope,
          "program",
          progDecl.name,
          true,
        );
      } catch (err) {
        if (err instanceof Error) {
          this.addError(
            err.message,
            progDecl.sourceSpan.startLine,
            progDecl.sourceSpan.startCol,
            progDecl.sourceSpan.file,
          );
        }
      }
    }

    // Register global variable declarations
    for (const block of ast.globalVarBlocks) {
      for (const decl of block.declarations) {
        // An `AT` operand on a TOP-LEVEL global is checked here, per
        // declaration, because nothing downstream looks at it: codegen emits
        // these as plain `inline` storage and only CONFIGURATION VAR_GLOBALs
        // reach `locatedVars[]` / `locatedGlobals[]`.
        //
        // The two cases part company on whether the source can be compiled at
        // all. An unresolved alias cannot: no address exists for it, so it is
        // an error, exactly as it is in a POU — left unchecked it compiled
        // clean and produced an unlocated variable, the silent failure the
        // alias diagnostic exists to prevent, newly reachable because this
        // grammar now accepts an identifier wherever it accepts an address. A
        // well-formed `%` address is a compilable program whose address this
        // compiler cannot bind, so it warns and carries on: the variable is
        // built, unlocated, and the user is told where to move it rather than
        // having a build refused over something that used to pass.
        if (decl.address) {
          if (parseAddress(decl.address)) {
            this.addWarning(
              `Located variable '${decl.names[0] ?? ""}' at ${decl.address} is declared in a top-level VAR_GLOBAL, ` +
                `where the compiler cannot bind it, so the address is ignored. ` +
                `Move it to CONFIGURATION VAR_GLOBAL to have it located.`,
              decl.sourceSpan.startLine,
              decl.sourceSpan.startCol,
              decl.sourceSpan.file,
            );
          } else {
            this.addError(
              unusableAddressMessage(decl),
              decl.sourceSpan.startLine,
              decl.sourceSpan.startCol,
              decl.sourceSpan.file,
            );
          }
        }
        for (const name of decl.names) {
          try {
            const varType = this.resolveVarType(decl.type.name);
            // A global variable wins over an enumeration value of its name
            // (see buildVarBlockSymbols).
            if (
              this.symbolTables.globalScope.lookupLocal(name)?.kind ===
              "enumValue"
            ) {
              this.symbolTables.globalScope.remove(name);
            }
            if (this.globalNameTaken(name, decl, ast)) continue;
            if (block.isConstant) {
              this.symbolTables.globalScope.define({
                name,
                kind: "constant",
                declaration: decl,
                type: varType,
              });
            } else {
              this.symbolTables.globalScope.define({
                name,
                kind: "variable",
                declaration: decl,
                type: varType,
                isInput: false,
                isOutput: false,
                isInOut: false,
                isExternal: false,
                isGlobal: true,
                isRetain: block.isRetain,
                address: decl.address,
              });
            }
          } catch (err) {
            if (err instanceof Error) {
              this.addError(
                err.message,
                decl.sourceSpan.startLine,
                decl.sourceSpan.startCol,
                decl.sourceSpan.file,
              );
            }
          }
        }
      }
    }
  }

  /**
   * A global variable named like another global, a data type or a POU, which
   * share the global name space (IEC 61131-3 6.9.1): an error with both places.
   */
  private globalNameTaken(
    name: string,
    decl: VarDeclaration,
    ast: CompilationUnit,
  ): boolean {
    const other = this.symbolTables.globalScope.lookupLocal(name);
    if (!other) return false;
    // (an interface is registered as a type without its declaration)
    const iface = ast.interfaces.find(
      (x) => x.name.toUpperCase() === name.toUpperCase(),
    );
    const what: Partial<Record<AnySymbol["kind"], string>> = {
      variable: "a global variable",
      constant: "a global constant",
      type: "a data type",
      function: "a function",
      functionBlock: "a function block",
      program: "a program",
    };
    const at = iface
      ? iface.sourceSpan
      : "declaration" in other
        ? (other.declaration as ASTNode | undefined)?.sourceSpan
        : undefined;
    const i = decl.names.indexOf(name);
    const written = decl.declaredNames?.[i] ?? name;
    const place = !at?.startLine
      ? ""
      : at.file
        ? ` (${at.file}:${at.startLine})`
        : ` (line ${at.startLine})`;
    this.addError(
      // the name of an elementary type
      isIecKeyword(name)
        ? `'${written}' is a keyword and cannot be used as a variable name (IEC 61131-3 6.1.3, Table 10)`
        : `The global variable '${written}' has the name of ${iface ? "an interface" : (what[other.kind] ?? "another global name")}${place}: ` +
            `one name stands for one thing in the global name space (IEC 61131-3 6.9.1); rename one of them`,
      decl.sourceSpan.startLine,
      decl.sourceSpan.startCol,
      decl.sourceSpan.file,
    );
    return true;
  }

  /**
   * Build symbols from variable blocks.
   */
  private buildVarBlockSymbols(
    varBlocks: CompilationUnit["programs"][0]["varBlocks"],
    scope: ReturnType<typeof this.symbolTables.createProgramScope>,
    scopeType: "program" | "function" | "functionBlock",
    scopeName: string,
    /**
     * Whether declarations here belong to something with instance storage.
     *
     * False for a FUNCTION and for a METHOD: neither has an instance, their
     * locals are stack temporaries, and RETAIN over a stack slot is
     * meaningless. `scopeType` cannot answer this — a method reports
     * "functionBlock" so its located variables are rejected the same way an
     * FB's are, and overloading it would change that unrelated rule.
     */
    hasInstanceState: boolean,
  ): void {
    for (const block of varBlocks) {
      this.validateVarModifiers(block, hasInstanceState);

      for (const decl of block.declarations) {
        for (const name of decl.names) {
          try {
            const varType = this.resolveVarType(decl.type.name);
            // A variable wins over an enumeration value of its name (IEC
            // 61131-3 6.4.4.2: the value is qualified, `E#v`, where a name is
            // not unique); the global enumValue entry exists for completion.
            if (scope.lookupLocal(name)?.kind === "enumValue") {
              scope.remove(name);
            }
            if (block.isConstant) {
              scope.define({
                name,
                kind: "constant",
                declaration: decl,
                type: varType,
                ...(block.blockType === "VAR_INPUT" ||
                block.blockType === "VAR_IN_OUT"
                  ? { parameter: true as const }
                  : {}),
              });
            } else {
              scope.define({
                name,
                kind: "variable",
                declaration: decl,
                type: varType,
                isInput: block.blockType === "VAR_INPUT",
                isOutput: block.blockType === "VAR_OUTPUT",
                isInOut: block.blockType === "VAR_IN_OUT",
                isExternal: block.blockType === "VAR_EXTERNAL",
                isGlobal: block.blockType === "VAR_GLOBAL",
                isRetain: block.isRetain,
                address: decl.address,
              });

              // Track located variables for validation.
              //
              // Only VAR and VAR_GLOBAL may own an address (see
              // LOCATABLE_BLOCK_TYPES). Report and do NOT record the declaration,
              // so a located VAR_EXTERNAL cannot also collide with the global that
              // legitimately claims the address.
              if (
                decl.address &&
                decl.addressKind !== "partly" &&
                !LOCATABLE_BLOCK_TYPES.has(block.blockType)
              ) {
                this.addError(
                  `Variable '${name}' in ${block.blockType} cannot have a location ('AT ${decl.address}'). Only VAR and VAR_GLOBAL declarations may be located.` +
                    (block.blockType === "VAR_EXTERNAL"
                      ? ` A VAR_EXTERNAL references storage owned by a CONFIGURATION VAR_GLOBAL — declare the address on that VAR_GLOBAL and drop it here.`
                      : ` Move '${name}' to a VAR block, or to CONFIGURATION VAR_GLOBAL if other POUs need it.`),
                  decl.sourceSpan.startLine,
                  decl.sourceSpan.startCol,
                  decl.sourceSpan.file,
                );
              } else if (decl.address && decl.addressKind === "partly") {
                // its place comes from VAR_CONFIG (checkPartlyLocated)
              } else if (decl.address && !isCopy(decl)) {
                const parsed = parseAddress(decl.address);
                if (parsed) {
                  this.locatedVars.push({
                    name,
                    address: decl.address,
                    parsed,
                    typeName: decl.type.name,
                    scopeType,
                    scopeName,
                    declaration: decl,
                  });
                } else {
                  this.addError(
                    unusableAddressMessage(decl),
                    decl.sourceSpan.startLine,
                    decl.sourceSpan.startCol,
                    decl.sourceSpan.file,
                  );
                }
              }
            }
          } catch (err) {
            if (err instanceof Error) {
              this.addError(
                err.message,
                decl.sourceSpan.startLine,
                decl.sourceSpan.startCol,
                decl.sourceSpan.file,
              );
            }
          }
        }
      }
    }
  }

  /**
   * Validate IEC 61131-3 semantic rules.
   */
  /** The unit validateSemantics checks. */
  private validatedAst: CompilationUnit | undefined;

  private validateSemantics(ast: CompilationUnit): void {
    this.validatedAst = ast;
    // Validate undeclared variable usage
    this.validateUndeclaredVariables(ast);

    // Validate located variables
    this.validateLocatedVariables(ast);

    // Validate CONSTANT assignment restrictions
    this.validateConstantAssignments(ast);
    this.validateExternals(ast);

    // Validate in-out mapping at calls, and in-out access outside a block
    this.validateInOutUsage(ast);

    // Validate OOP property/member name collisions
    this.validatePropertyNameCollisions(ast);

    // Keywords as names, case-insensitive duplicates, a variable named like a
    // method of its block (IEC 61131-3 6.1.2, 6.1.3, 6.6.5.5.5)
    for (const e of checkDeclarationNames(
      ast,
      this.rules.iecIdentifiers === true,
    )) {
      const { startLine, startCol, file } = e.span;
      this.addError(e.message, startLine, startCol, file);
    }

    // Validate interface declarations and their use (IEC 61131-3 6.6.6)
    this.validateInterfaceRules(ast);

    // Validate OOP modifier contradictions
    this.validateOOPModifiers(ast);

    // Validate abstract FB instantiation
    this.validateAbstractInstantiation(ast);

    // Validate property write access (read-only check)
    this.validatePropertyAccess(ast);

    // Function block rules: inheritance, access specifiers, edge inputs and
    // temporaries (IEC 61131-3 6.5.2.1, 6.6.3.2, 6.6.5.5-6.6.5.10, 6.6.7.2)
    const isFbType = (name: string): boolean =>
      this.symbolTables.lookupFunctionBlock(name) !== undefined;
    for (const e of checkFunctionBlockRules(
      ast,
      isFbType,
      this.rules.programsByName === true,
      this.rules.seesInside,
      this.programInstances,
      this.rules.codesys === true,
    )) {
      const { startLine, startCol, file } = e.span;
      if (e.warning) this.addWarning(e.message, startLine, startCol, file);
      else this.addError(e.message, startLine, startCol, file);
    }

    // VAR_STAT (CODESYS "Variable: VAR_STAT")
    this.validateStaticSections(ast);

    // ARRAY [*] only where IEC 61131-3 6.5.3 allows it
    this.validateVariableLengthArrays(ast);

    // FB_Init / FB_Exit / FB_Reinit (CODESYS "Method: FB_Init, FB_Reinit,
    // FB_Exit") and the FB_Init arguments of instance declarations
    for (const e of checkFbLifecycleRules(ast)) {
      const { startLine, startCol, file } = e.span;
      this.addError(e.message, startLine, startCol, file);
    }

    // Validate bit access bounds and ADR l-value targets
    this.validateExpressions(ast);

    // Validate array initializer shape/size and subscript counts
    this.validateArrayShapes(ast);

    // Relative locations of structure members and STRUCT OVERLAP (6.4.4.7)
    for (const e of checkStructLayouts(
      ast,
      (name) => this.symbolTables.lookupType(name)?.declaration,
      this.rules.flatImage === true,
    )) {
      const { startLine, startCol, file } = e.span;
      this.addError(e.message, startLine, startCol, file);
    }

    // Partly specified locations (%I*) and VAR_CONFIG (6.5.5.4, 6.4.4.8, 6.8.1)
    for (const e of checkPartlyLocated(
      ast,
      (name) => this.symbolTables.lookupType(name)?.declaration,
      this.rules.flatImage === true,
    )) {
      const { startLine, startCol, file } = e.span;
      this.addError(e.message, startLine, startCol, file);
    }

    // Validate that structure initializers only appear where IEC allows them
    this.validateStructInitializerPlacement(ast);

    // Validate that every element a structure initializer names exists
    this.validateStructInitializerMembers(ast);

    // Validate that integer literals fit an IEC integer type
    this.validateIntegerLiteralRange(ast);

    // TODO: Implement additional semantic validation
    // - Check CASE statement coverage
    // - Validate reference operations
    // - Check for unreachable code
  }

  /**
   * Each property an interface declares (CODESYS "Object: Property"), own or
   * inherited, is implemented by the block or a block it EXTENDS: same type,
   * with every accessor the interface declares, PUBLIC. An ABSTRACT block may
   * leave one to a derived block.
   */
  private checkInterfaceProperties(
    ast: CompilationUnit,
    fb: FunctionBlockDeclaration,
    ifaceName: string,
    fbMap: Map<string, FunctionBlockDeclaration>,
  ): void {
    const lineage: FunctionBlockDeclaration[] = [];
    const seen = new Set<string>();
    let cursor: FunctionBlockDeclaration | undefined = fb;
    while (cursor !== undefined && !seen.has(cursor.name.toUpperCase())) {
      seen.add(cursor.name.toUpperCase());
      lineage.push(cursor);
      cursor =
        cursor.extends !== undefined
          ? fbMap.get(cursor.extends.toUpperCase())
          : undefined;
    }
    const at = fb.sourceSpan;
    const fail = (message: string): void =>
      this.addError(message, at.startLine, at.startCol, at.file);
    for (const owner of interfaceClosure(ast, [ifaceName])) {
      for (const proto of findInterface(ast, owner)?.properties ?? []) {
        const key = proto.name.toUpperCase();
        const impl = lineage
          .map((f) => f.properties.find((p) => p.name.toUpperCase() === key))
          .find((p) => p !== undefined);
        if (impl === undefined) {
          if (!fb.isAbstract) {
            fail(
              `${blockKeyword(fb)} '${fb.name}' does not implement property '${proto.name}' of INTERFACE '${owner}'`,
            );
          }
          continue;
        }
        if (impl.type.name.toUpperCase() !== proto.type.name.toUpperCase()) {
          fail(
            `Property '${impl.name}' of '${fb.name}' is ${impl.type.name}, but INTERFACE '${owner}' declares it ${proto.type.name}`,
          );
        }
        if (proto.getter !== undefined && impl.getter === undefined) {
          fail(
            `Property '${impl.name}' of '${fb.name}' needs GET: INTERFACE '${owner}' declares it`,
          );
        }
        if (proto.setter !== undefined && impl.setter === undefined) {
          fail(
            `Property '${impl.name}' of '${fb.name}' needs SET: INTERFACE '${owner}' declares it`,
          );
        }
        if (impl.visibility !== "PUBLIC" && impl.visibility !== "INTERNAL") {
          fail(
            `Property '${impl.name}' of '${fb.name}' implements INTERFACE '${owner}' and must be PUBLIC or INTERNAL`,
          );
        }
      }
    }
  }

  /**
   * VAR_STAT belongs to a program, function, function block or method. Its
   * RETAIN / PERSISTENT forms are not implemented: retained values live in
   * the instances, and a static variable is in none.
   */
  private validateStaticSections(ast: CompilationUnit): void {
    const check = (blocks: readonly VarBlock[], inPou: boolean): void => {
      for (const block of blocks) {
        if (block.blockType !== "VAR_STAT") continue;
        const at = block.sourceSpan;
        if (!inPou) {
          this.addError(
            "VAR_STAT is declared in a program, function, function block or method",
            at.startLine,
            at.startCol,
            at.file,
          );
        } else if (block.isRetain) {
          this.addError(
            "VAR_STAT RETAIN / PERSISTENT is not supported: a static variable is not retained",
            at.startLine,
            at.startCol,
            at.file,
          );
        }
      }
    };
    for (const c of ast.configurations) check(c.varBlocks, false);
    check(ast.globalVarBlocks, false);
    for (const p of ast.programs) {
      check(p.varBlocks, true);
      this.validateKeptInitialValues(p.varBlocks, []);
    }
    for (const f of ast.functions) {
      check(f.varBlocks, true);
      this.validateKeptInitialValues(f.varBlocks, []);
    }
    for (const fb of ast.functionBlocks) {
      const lineage = fbLineage(ast, fb.name).flatMap((q) => q.varBlocks);
      check(fb.varBlocks, true);
      this.validateKeptInitialValues(fb.varBlocks, lineage);
      for (const m of fb.methods) {
        check(m.varBlocks, true);
        this.validateKeptInitialValues(m.varBlocks, lineage);
      }
    }
  }

  /**
   * A VAR_INST is set with its instance and a VAR_STAT once, when the program
   * is loaded (CODESYS): no call has begun then, so an initial value cannot
   * name what a call gives a value, nor a VAR_STAT's a variable of one
   * instance. TwinCAT ("Instance Variables - VAR_INST"): "initialization with
   * other instance variables or with input variables of the method is not
   * possible". Constants may be named.
   */
  private validateKeptInitialValues(
    blocks: readonly VarBlock[],
    outer: readonly VarBlock[],
  ): void {
    const varying = (from: readonly VarBlock[]): Set<string> =>
      new Set(
        from
          .filter((b) => !b.isConstant && b.blockType !== "VAR_EXTERNAL")
          .flatMap((b) => b.declarations.flatMap((d) => d.names))
          .map((n) => n.toUpperCase()),
      );
    const own = varying(blocks);
    const all = new Set([...own, ...varying(outer)]);
    for (const block of blocks) {
      const kind = block.blockType;
      if (kind !== "VAR_INST" && kind !== "VAR_STAT") continue;
      const names = kind === "VAR_INST" ? own : all;
      for (const decl of block.declarations) {
        if (decl.initialValue === undefined) continue;
        for (const name of bareVariableNames(decl.initialValue)) {
          if (!names.has(name)) continue;
          const at = decl.initialValue.sourceSpan;
          this.addError(
            `The initial value of ${kind} '${decl.declaredNames?.[0] ?? decl.names[0]}' names the variable '${name}': ` +
              `it is set ${kind === "VAR_INST" ? "with the instance, not by a call of the method" : "once, when the program is loaded"}, so only constants can stand there`,
            at.startLine,
            at.startCol,
            at.file,
          );
        }
      }
    }
  }

  /**
   * IEC 61131-3 6.5.3: "Variable-length arrays can only be used as input,
   * output or in-out variables of functions and methods, as in-out variables
   * of function blocks" (6.6.2.2 rule 7: a function's VAR_INPUT, VAR_OUTPUT
   * and VAR_IN_OUT). Anywhere else, a program's or block's own variables, a
   * global, a structure member, an array's element, a function block's input
   * or output, nothing gives it its bounds.
   */
  private validateVariableLengthArrays(ast: CompilationUnit): void {
    const isVla = (t: TypeReference | undefined): boolean =>
      t !== undefined && /^__VLA_\d+D_/i.test(t.name);
    const report = (decl: VarDeclaration, where: string): void => {
      const at = decl.type.sourceSpan ?? decl.sourceSpan;
      this.addError(
        `ARRAY [*] ${where}: a variable-length array can only be an input, output or in-out variable of a function or method, or an in-out variable of a function block (IEC 61131-3 6.5.3)`,
        at.startLine,
        at.startCol,
        at.file,
      );
    };
    const check = (
      blocks: readonly VarBlock[],
      allowed: ReadonlySet<string>,
      owner: string,
    ): void => {
      for (const block of blocks) {
        for (const decl of block.declarations) {
          if (!isVla(decl.type)) {
            const element = /^__VLA_\d+D_/i.test(
              decl.type.elementTypeName ?? "",
            );
            if (element) report(decl, `as an array element in ${owner}`);
            continue;
          }
          if (!allowed.has(block.blockType)) {
            report(decl, `in ${block.blockType} of ${owner}`);
          } else if (decl.initialValue !== undefined) {
            const at = decl.initialValue.sourceSpan ?? decl.sourceSpan;
            this.addError(
              `ARRAY [*] in ${owner} has no initial value: it is the caller's array, whose size and values the call gives`,
              at.startLine,
              at.startCol,
              at.file,
            );
          }
        }
      }
    };
    const none = new Set<string>();
    const parameters = new Set(["VAR_INPUT", "VAR_OUTPUT", "VAR_IN_OUT"]);
    const inOut = new Set(["VAR_IN_OUT"]);
    for (const c of ast.configurations)
      check(c.varBlocks, none, "a configuration");
    check(ast.globalVarBlocks, none, "a global declaration");
    for (const p of ast.programs) check(p.varBlocks, none, `program ${p.name}`);
    for (const f of ast.functions)
      check(f.varBlocks, parameters, `function ${f.name}`);
    for (const fb of ast.functionBlocks) {
      check(fb.varBlocks, inOut, `function block ${fb.name}`);
      for (const m of fb.methods) {
        check(m.varBlocks, parameters, `method ${fb.name}.${m.name}`);
      }
    }
    for (const i of ast.interfaces) {
      for (const m of i.methods) {
        check(m.varBlocks, parameters, `method ${i.name}.${m.name}`);
      }
    }
    for (const t of ast.types) {
      if (t.definition.kind !== "StructDefinition") continue;
      for (const field of t.definition.fields) {
        if (isVla(field.type))
          report(field, `as a member of structure ${t.name}`);
      }
    }
  }

  /**
   * Validate array declarations and array accesses against the declared shape:
   *
   *   - an initializer's nesting must match the array's rank
   *   - an initializer must not supply more values than the array (or a row) holds
   *   - a subscript must supply one index per dimension
   *
   * All three were previously invisible here: a nesting or rank mistake surfaced
   * as a C++ error against generated code, and an over-long initializer was
   * silently truncated by the runtime container's constructor.
   *
   * Every check is skipped rather than guessed at when the shape isn't statically
   * known (variable-length `ARRAY[*]`, non-constant bounds, a type that doesn't
   * resolve), so this can only ever add diagnostics for definite mistakes.
   */
  private validateArrayShapes(ast: CompilationUnit): void {
    // Globals are visible to every POU, and are the fallback when a name isn't
    // one of the POU's own variables.
    const globals = new Map<string, TypeReference>();
    const addDecls = (
      blocks: VarBlock[],
      into: Map<string, TypeReference>,
    ): void => {
      for (const block of blocks) {
        for (const decl of block.declarations) {
          for (const name of decl.names)
            into.set(name.toUpperCase(), decl.type);
        }
      }
    };
    addDecls(ast.globalVarBlocks, globals);
    for (const config of ast.configurations)
      addDecls(config.varBlocks, globals);

    // Declaration initializers, everywhere a declaration can appear.
    for (const block of ast.globalVarBlocks) {
      this.checkVarBlockInitializers(block, ast);
    }
    for (const config of ast.configurations) {
      for (const block of config.varBlocks) {
        this.checkVarBlockInitializers(block, ast);
      }
    }
    for (const typeDecl of ast.types) {
      if (typeDecl.definition.kind !== "StructDefinition") continue;
      for (const field of typeDecl.definition.fields) {
        this.checkDeclarationInitializer(field, ast);
      }
    }
    // VAR_CONFIG's instance-specific initial values (6.8.1)
    for (const block of [
      ...(ast.varConfigBlocks ?? []),
      ...ast.configurations.flatMap((c) => c.varConfigBlocks ?? []),
    ]) {
      for (const entry of block.entries) {
        if (entry.declaration.initialValue)
          this.checkInitializerValue(
            entry.declaration.initialValue,
            entry.declaration.type,
            entry.path
              .map((st) => ("name" in st ? st.declaredName : "[...]"))
              .join("."),
            ast,
            0,
          );
      }
    }

    // Per-POU: initializers plus the subscript counts in its body.
    const checkPou = (blocks: VarBlock[], bodies: Statement[][]): void => {
      const scope = new Map(globals);
      addDecls(blocks, scope);
      for (const block of blocks) this.checkVarBlockInitializers(block, ast);
      for (const body of bodies) this.checkSubscriptCounts(body, scope, ast);
    };

    for (const prog of ast.programs) checkPou(prog.varBlocks, [prog.body]);
    for (const func of ast.functions) checkPou(func.varBlocks, [func.body]);
    for (const fb of ast.functionBlocks) {
      checkPou(fb.varBlocks, [fb.body]);
      for (const method of fb.methods) {
        // A method sees its own locals plus the FB's members.
        checkPou([...fb.varBlocks, ...method.varBlocks], [method.body]);
      }
    }
  }

  /** Check every declaration in a VAR block. */
  private checkVarBlockInitializers(
    block: VarBlock,
    ast: CompilationUnit,
  ): void {
    for (const decl of block.declarations) {
      this.checkDeclarationInitializer(decl, ast);
    }
  }

  /**
   * Check one declaration's initializer against its declared array shape.
   *
   * Only array literals are examined. A scalar initializer on an array is left
   * alone: it is meaningful for a STRUCT element (`data : ARRAY[…] OF INT := 0`
   * value-initialises), so rejecting it here would flag working code.
   */
  private checkDeclarationInitializer(
    decl: VarDeclaration,
    ast: CompilationUnit,
  ): void {
    if (!decl.initialValue) return;
    this.checkInitializerValue(
      decl.initialValue,
      decl.type,
      decl.names.join(", "),
      ast,
      0,
    );
  }

  /**
   * Check an initial value against its type, the array literals inside a
   * structure or function block initializer (`s : S := (arr := [1, 2, 3])`) and
   * the structures inside an array (`[2((arr := [1]))]`) included.
   */
  private checkInitializerValue(
    init: Expression,
    type: {
      name: string;
      arrayDimensions?: Array<{ start: number; end: number }>;
      elementTypeName?: string;
    },
    label: string,
    ast: CompilationUnit,
    depth: number,
  ): void {
    if (depth > MAX_TYPE_ALIAS_DEPTH) return;
    if (init.kind === "ArrayLiteralExpression") {
      const shape = resolveArrayShape(type, ast);
      if (!shape) return;
      if (this.checkArrayLiteralShape(init, shape, label, ast, 0)) return;
      // the structures among its elements, at whatever nesting the list has
      const leaves = (e: Expression): Expression[] =>
        e.kind === "ArrayLiteralExpression" ? e.elements.flatMap(leaves) : [e];
      for (const leaf of init.elements.flatMap(leaves)) {
        if (leaf.kind === "StructInitializerExpression")
          this.checkInitializerValue(
            leaf,
            { name: shape.elementTypeName },
            label,
            ast,
            depth + 1,
          );
      }
      return;
    }
    if (init.kind !== "StructInitializerExpression") return;
    const fields = this.memberDeclarations(type.name, ast);
    for (const el of init.elements) {
      const field = fields.get(el.name.toUpperCase());
      if (field)
        this.checkInitializerValue(
          el.value,
          field,
          `${label}.${el.name}`,
          ast,
          depth + 1,
        );
    }
  }

  /** The members of a structure type (through aliases) or of a function block (with its bases). */
  private memberDeclarations(
    typeName: string,
    ast: CompilationUnit,
  ): Map<string, TypeReference> {
    const out = new Map<string, TypeReference>();
    let name = typeName.toUpperCase();
    for (let hop = 0; hop < MAX_TYPE_ALIAS_DEPTH && name; hop++) {
      const td = ast.types.find((t) => t.name.toUpperCase() === name);
      if (td) {
        const def = td.definition;
        if (def.kind === "StructDefinition") {
          for (const f of def.fields)
            for (const n of f.names) out.set(n.toUpperCase(), f.type);
          return out;
        }
        if (def.kind === "TypeReference") {
          name = def.name.toUpperCase();
          continue;
        }
        return out;
      }
      const fb = ast.functionBlocks.find((f) => f.name.toUpperCase() === name);
      if (!fb) return out;
      for (const block of fb.varBlocks)
        for (const d of block.declarations)
          for (const n of d.names)
            if (!out.has(n.toUpperCase())) out.set(n.toUpperCase(), d.type);
      name = fb.extends?.toUpperCase() ?? "";
    }
    return out;
  }

  /**
   * Recursively check an array literal against the dimensions it initialises.
   *
   * `depth` counts nesting levels already consumed. Returns true once something
   * has been reported, so one mistaken declaration yields one diagnostic rather
   * than one per row.
   */
  /**
   * IEC 61131-3 6.4.4.5.2: "If the number of initial values given in the
   * initialization list exceeds the number of array entries, the excess
   * (rightmost) initial values shall be ignored. If the number of initial values
   * is less than the number of array entries, the remaining array entries shall
   * be filled with the default initial values for the corresponding data type.
   * In either case, the user shall be warned of this condition during
   * preparation of the program for execution." The excess values are dropped
   * here, so every back end sees the list the standard means.
   */
  private fitArrayLiteral(
    literal: ArrayLiteralExpression,
    size: number | undefined,
    declName: string,
    what: string,
    holds: string,
    where: string,
  ): void {
    // the count the source gave, before type defaults filled the rest
    const n = literal.sourceCount ?? literal.elements.length;
    if (size === undefined || n === size) return;
    const span = literal.sourceSpan;
    this.addWarning(
      n > size
        ? `Initializer for '${declName}' has ${n} ${what}${where} but ${holds} ${size}: ` +
            `the last ${n - size} are ignored (IEC 61131-3 6.4.4.5.2)`
        : `Initializer for '${declName}' has ${n} ${what}${where} but ${holds} ${size}: ` +
            `the other ${size - n} keep their type's initial value (IEC 61131-3 6.4.4.5.2)`,
      span.startLine,
      span.startCol,
      span.file,
    );
    if (n > size) literal.elements.length = size;
  }

  private checkArrayLiteralShape(
    literal: ArrayLiteralExpression,
    shape: ArrayShape,
    declName: string,
    ast: CompilationUnit,
    depth: number,
  ): boolean {
    const span = literal.sourceSpan;
    const where = depth === 0 ? "" : ` at nesting level ${depth + 1}`;
    const nestedCount = literal.elements.filter(
      (e) => e.kind === "ArrayLiteralExpression",
    ).length;

    if (nestedCount > 0 && nestedCount !== literal.elements.length) {
      this.addError(
        `Initializer for '${declName}' mixes nested and flat values${where}. ` +
          `Either give every element its own list, or write the whole array flat.`,
        span.startLine,
        span.startCol,
        span.file,
      );
      return true;
    }

    if (nestedCount === 0) {
      // A flat list at the outermost level fills the whole array row-major,
      // which IEC allows for any rank. Once nesting has started, though, each
      // level descends exactly one dimension — a flat list part-way down leaves
      // dimensions unaccounted for and no container constructor matches it.
      if (depth > 0 && shape.dims.length > 1) {
        this.addError(
          `Initializer for '${declName}' stops nesting at level ${depth + 1}, ` +
            `but ${shape.dims.length} dimensions remain. Nest one level per ` +
            `dimension, or write the whole array as a single flat list.`,
          span.startLine,
          span.startCol,
          span.file,
        );
        return true;
      }
      const total = arrayTotalSize(shape.dims);
      this.fitArrayLiteral(
        literal,
        total,
        declName,
        "values",
        "the array holds",
        where,
      );
      return false;
    }

    // Nested list — the outer level fills the first dimension. When only one
    // dimension remains, the nesting can only be meant for an element type that
    // is itself an array.
    const outerSize = arrayDimSize(shape.dims[0] ?? null);
    this.fitArrayLiteral(
      literal,
      outerSize,
      declName,
      "entries",
      "that dimension holds",
      where,
    );

    let innerShape: ArrayShape;
    if (shape.dims.length > 1) {
      innerShape = {
        dims: shape.dims.slice(1),
        elementTypeName: shape.elementTypeName,
      };
    } else {
      const elementShape = resolveArrayShapeByName(shape.elementTypeName, ast);
      if (!elementShape) {
        this.addError(
          `Initializer for '${declName}' is nested ${depth + 2} levels deep, but ` +
            `the array has ${depth + 1} dimension${depth === 0 ? "" : "s"} and its ` +
            `elements are not arrays. Write the values at one level per dimension.`,
          span.startLine,
          span.startCol,
          span.file,
        );
        return true;
      }
      innerShape = elementShape;
    }

    for (const element of literal.elements) {
      if (
        this.checkArrayLiteralShape(
          element as ArrayLiteralExpression,
          innerShape,
          declName,
          ast,
          depth + 1,
        )
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Walk statements and check that every array subscript supplies one index per
   * dimension. `arr[i, j]` on a 1-dimensional array and `arr[i]` on a
   * 2-dimensional one are both static mistakes that used to reach g++ as
   * "no matching member function for call to 'at'".
   */
  private checkSubscriptCounts(
    statements: Statement[],
    scope: Map<string, TypeReference>,
    ast: CompilationUnit,
  ): void {
    const seen = new Set<Expression>();
    for (const stmt of statements) {
      walkAST(stmt, (node) => {
        if (node.kind !== "VariableExpression") return;
        const expr = node as VariableExpression;
        if (seen.has(expr)) return;
        seen.add(expr);
        this.checkVariableSubscripts(expr, scope, ast);
      });
    }
  }

  /**
   * Check one variable reference's subscripts, walking its access chain so that
   * `a[0][1]` (two single-index steps into an array of arrays) is not confused
   * with `a[0, 1]` (one two-index step into a 2D array).
   */
  private checkVariableSubscripts(
    expr: VariableExpression,
    scope: Map<string, TypeReference>,
    ast: CompilationUnit,
  ): void {
    const declared = scope.get(expr.name.toUpperCase());
    if (!declared) return;

    // Only the ordered chain distinguishes the two spellings above; without it
    // the flat `subscripts` list is ambiguous, so there is nothing safe to check.
    const chain = expr.accessChain;
    if (!chain || chain.length === 0) return;

    let currentTypeName: string | undefined = declared.name;
    let currentShape = resolveArrayShape(declared, ast);
    // after a row (fewer subscripts than dimensions): how many it had and got
    let row: { dims: number; given: number } | undefined;

    for (const step of chain) {
      if (step.kind !== "subscript" && row) {
        // a row is an array: it has no members and is not a reference
        this.addError(
          `'${expr.name}' has ${row.dims} dimensions but is indexed with ${row.given} ` +
            `${row.given === 1 ? "index" : "indices"}: that is a row of it, an array, ` +
            `which has no ${step.kind === "field" ? `member '${step.name}'` : "dereference"}`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
        return;
      }
      if (step.kind === "subscript") {
        if (!currentShape) return; // not a known array — nothing to check
        // Fewer subscripts name a row (an array of the remaining dimensions):
        // IEC 61131-3 6.5.3 Example 2 passes `A2[2]` of an
        // `ARRAY [1..20, -2..2]` to `ARRAY [*]`.
        // The C++ output writes it `.at(i)`, a view of the row (iec_array.hpp).
        if (step.indices.length < currentShape.dims.length) {
          row = { dims: currentShape.dims.length, given: step.indices.length };
          currentShape = {
            dims: currentShape.dims.slice(step.indices.length),
            elementTypeName: currentShape.elementTypeName,
          };
          currentTypeName = undefined;
          continue;
        }
        row = undefined;
        if (step.indices.length !== currentShape.dims.length) {
          this.addError(
            `'${expr.name}' has ${currentShape.dims.length} dimension` +
              `${currentShape.dims.length === 1 ? "" : "s"} but is indexed with ` +
              `${step.indices.length} ` +
              `${step.indices.length === 1 ? "index" : "indices"}.`,
            expr.sourceSpan.startLine,
            expr.sourceSpan.startCol,
            expr.sourceSpan.file,
          );
          return;
        }
        currentTypeName = currentShape.elementTypeName;
        currentShape = currentTypeName
          ? resolveArrayShapeByName(currentTypeName, ast)
          : undefined;
      } else if (step.kind === "field") {
        if (!currentTypeName) return;
        const fieldType = resolveFieldType(currentTypeName, step.name, ast);
        if (!fieldType) return;
        currentTypeName = fieldType;
        currentShape = resolveArrayShapeByName(fieldType, ast);
      } else {
        // Dereference — pointer semantics are out of scope for this check.
        return;
      }
    }
  }

  /**
   * Reject a structure initializer written anywhere but a declaration's initial
   * value.
   *
   * `structure_initialization` (Annex B.1.4.3) belongs to `var_init_decl`; it is
   * not an expression, so IEC has no position for it inside a statement. The
   * lowering needs the target's C++ type, which only a declaration supplies —
   * reaching codegen without one used to value-initialise silently, so
   *
   *     arr := [(x := 1.0), (x := 2.0)];   ->  ARR = {{}, {}};
   *     f(P := (x := 3.0));                ->  F.P = {};
   *
   * compiled clean and ran with every written element discarded, the members
   * left at their declared defaults. Reported here instead, against the source.
   *
   * The walk prunes at every initial value a declaration can carry — a variable
   * or STRUCT element's (`VarDeclaration.initialValue`) and a type-level default's
   * (`TypeDeclaration.defaultValue`, Annex B.1.3.3) — so the legal forms, including
   * a structure initializer nested inside an array literal, are never visited.
   */
  private validateStructInitializerPlacement(ast: CompilationUnit): void {
    // Identity set rather than a node-kind test: only the initializer's own root
    // is legal, and pruning there covers everything beneath it.
    const declarationInitializers = new Set<Expression>();
    walkAST(ast, (node) => {
      if (node.kind === "VarDeclaration") {
        const decl = node as VarDeclaration;
        if (decl.initialValue) declarationInitializers.add(decl.initialValue);
      } else if (node.kind === "TypeDeclaration") {
        const type = node as TypeDeclaration;
        if (type.defaultValue) declarationInitializers.add(type.defaultValue);
      }
    });

    walkAST(ast, (node) => {
      if (declarationInitializers.has(node as Expression)) return false;
      if (node.kind !== "StructInitializerExpression") return;
      const span = node.sourceSpan;
      this.addError(
        "A structure initializer '(NAME := value, ...)' is only valid as a " +
          "variable's initial value in a declaration, not inside a statement. " +
          "Assign the elements individually instead.",
        span.startLine,
        span.startCol,
        span.file,
      );
      // One diagnostic per initializer, not one per nesting level.
      return false;
    });
  }

  /**
   * Reject a structure initializer element the structure does not have.
   *
   * IEC 61131-3 6.4.4.6.2 (and Annex B.1.4.3 `structure_element_initialization`):
   * each element of a structure initializer names an element of the
   * structured type. `d : RATE_DATA := (unit := ...)` where `unit` is a member
   * of the nested `set` names nothing; reported here against the source rather
   * than left for the C++ compiler to call "has no member". Followed through
   * nested initializers, array literals and type aliases; a type whose elements
   * are not known here (a function block's initial inputs, an opaque library
   * type) is not checked.
   */
  private validateStructInitializerMembers(ast: CompilationUnit): void {
    type Shape =
      | { kind: "struct"; name: string; fields: Map<string, TypeReference> }
      | { kind: "array"; element: TypeReference }
      | undefined;
    const shapeOf = (ref: TypeReference, depth = 0): Shape => {
      if (depth > 16) return undefined;
      if (ref.referenceKind !== undefined && ref.referenceKind !== "none") {
        return undefined;
      }
      if (ref.arrayDimensions && ref.elementTypeName) {
        return {
          kind: "array",
          element: {
            kind: "TypeReference",
            sourceSpan: ref.sourceSpan,
            name: ref.elementTypeName,
            isReference: false,
            referenceKind: "none",
          } as TypeReference,
        };
      }
      const def = this.symbolTables.lookupType(ref.name)?.declaration
        ?.definition;
      if (!def) return undefined;
      if (def.kind === "StructDefinition") {
        const fields = new Map<string, TypeReference>();
        for (const f of def.fields) {
          for (const n of f.names) fields.set(n.toUpperCase(), f.type);
        }
        return { kind: "struct", name: ref.name, fields };
      }
      if (def.kind === "ArrayDefinition") {
        return { kind: "array", element: def.elementType };
      }
      if (
        def.kind === "TypeReference" &&
        def.name.toUpperCase() !== ref.name.toUpperCase()
      ) {
        return shapeOf(def, depth + 1);
      }
      return undefined;
    };
    const check = (init: Expression, ref: TypeReference, depth = 0): void => {
      if (depth > 16) return;
      if (init.kind === "ArrayLiteralExpression") {
        const shape = shapeOf(ref);
        if (shape?.kind !== "array") return;
        for (const e of init.elements) {
          check(e, shape.element, depth + 1);
        }
        return;
      }
      if (init.kind !== "StructInitializerExpression") return;
      const shape = shapeOf(ref);
      if (shape?.kind !== "struct") return;
      for (const el of init.elements) {
        const field = shape.fields.get(el.name.toUpperCase());
        if (field === undefined) {
          const span = el.sourceSpan;
          this.addError(
            `Structure '${shape.name}' has no element '${el.name}' ` +
              `(its elements: ${[...shape.fields.keys()].join(", ")}). ` +
              `A nested element is initialized inside its own structure: ` +
              `(outer := (inner := value)). IEC 61131-3 6.4.4.6.2`,
            span.startLine,
            span.startCol,
            span.file,
          );
          continue;
        }
        check(el.value, field, depth + 1);
      }
    };
    walkAST(ast, (node) => {
      if (node.kind === "VarDeclaration") {
        const decl = node as VarDeclaration;
        if (decl.initialValue) check(decl.initialValue, decl.type);
      } else if (node.kind === "TypeDeclaration") {
        const type = node as TypeDeclaration;
        if (type.defaultValue) {
          check(type.defaultValue, {
            kind: "TypeReference",
            sourceSpan: type.sourceSpan,
            name: type.name,
            isReference: false,
            referenceKind: "none",
          } as TypeReference);
        }
      }
    });
  }

  /**
   * Reject an integer literal that no IEC 61131-3 integer type can hold.
   *
   * The widest are LINT (signed 64-bit) and ULINT (unsigned 64-bit), so a value
   * outside `[LINT_MIN, ULINT_MAX]` is a mistake against *every* declared type
   * and can be reported without knowing which one it initialises — the same
   * conservative rule the array-shape checks follow. In range but wrong for the
   * specific type (`INT := 70000`) is left to the type checker.
   *
   * Checked on the exact value rather than the parsed `number`, which rounds
   * above 2^53; codegen lowers from the same exact value (see
   * `formatIntegerLiteral`), so the two agree on what is representable.
   */
  private validateIntegerLiteralRange(ast: CompilationUnit): void {
    walkAST(ast, (node) => {
      if (node.kind !== "LiteralExpression") return;
      const literal = node as LiteralExpression;
      if (literal.literalType !== "INT") return;
      const exact = exactIntegerLiteralValue(literal.rawValue);
      if (exact === undefined) return;
      // A negative literal parses as unary minus over a positive one, so the
      // magnitude LINT_MIN needs the unsigned bound to stay accepted here.
      if (exact <= IEC_INTEGER_MAX && exact >= IEC_INTEGER_MIN) return;
      const span = literal.sourceSpan;
      this.addError(
        `Integer literal '${literal.rawValue}' is outside the range of every ` +
          `IEC 61131-3 integer type (LINT holds ${IEC_INTEGER_MIN} to ` +
          `${-IEC_INTEGER_MIN - 1n}, ULINT holds 0 to ${IEC_INTEGER_MAX}).`,
        span.startLine,
        span.startCol,
        span.file,
      );
    });
  }

  /**
   * A VAR_EXTERNAL against the VAR_GLOBAL it names (IEC 61131-3 6.5.2.2):
   * "The type of a variable declared in a VAR_EXTERNAL block shall agree with
   * the type declared in the VAR_GLOBAL block", and it is an error if a
   * VAR_GLOBAL CONSTANT "is used in a VAR_EXTERNAL declaration (without the
   * CONSTANT qualifier)" (Figure 8). A global of a library, not in this
   * source, is checked where the library is compiled.
   */
  private validateExternals(ast: CompilationUnit): void {
    const globals = new Map<
      string,
      { decl: VarDeclaration; block: VarBlock }
    >();
    for (const block of [
      ...ast.globalVarBlocks,
      ...ast.configurations.flatMap((c) => c.varBlocks),
      // VAR_GLOBAL within a PROGRAM (Table 47, 8a 8b)
      ...ast.programs.flatMap((p) => p.varBlocks),
    ]) {
      if (block.blockType !== "VAR_GLOBAL") continue;
      for (const decl of block.declarations) {
        for (const n of decl.names) {
          if (!globals.has(n.toUpperCase()))
            globals.set(n.toUpperCase(), { decl, block });
        }
      }
    }
    const shown = (t: TypeReference): string => {
      const chain =
        t.referenceChain ??
        (t.referenceKind && t.referenceKind !== "none"
          ? [t.referenceKind]
          : []);
      const prefix = chain
        .map((k) =>
          k === "pointer_to"
            ? "POINTER TO "
            : k === "reference_to"
              ? "REFERENCE TO "
              : "REF_TO ",
        )
        .join("");
      const dims = t.arrayDimensions
        ? `ARRAY[${t.arrayDimensions.map((d) => `${d.start}..${d.end}`).join(",")}] OF `
        : "";
      const base = (
        t.arrayDimensions ? (t.elementTypeName ?? t.name) : t.name
      ).toUpperCase();
      const isString = base === "STRING" || base === "WSTRING";
      const length = isString
        ? `(${t.arrayDimensions ? (t.elementMaxLength ?? DEFAULT_STRING_LENGTH) : (t.maxLength ?? DEFAULT_STRING_LENGTH)})`
        : "";
      return `${prefix}${dims}${base}${length}`;
    };
    const check = (blocks: readonly VarBlock[]): void => {
      for (const block of blocks) {
        if (block.blockType !== "VAR_EXTERNAL") continue;
        for (const decl of block.declarations) {
          for (const [i, upper] of decl.names.entries()) {
            const global = globals.get(upper.toUpperCase());
            if (global === undefined) continue;
            const n = decl.declaredNames?.[i] ?? upper;
            const span = decl.sourceSpan;
            if (global.block.isConstant && !block.isConstant) {
              this.addError(
                `'${n}' is a VAR_GLOBAL CONSTANT: declare it VAR_EXTERNAL CONSTANT (IEC 61131-3 6.5.2.2, Figure 8)`,
                span.startLine,
                span.startCol,
                span.file,
              );
            }
            const mine = shown(decl.type);
            const theirs = shown(global.decl.type);
            if (mine !== theirs) {
              this.addError(
                `The VAR_EXTERNAL '${n}' is declared ${mine}, its VAR_GLOBAL ${theirs}: the types shall agree (IEC 61131-3 6.5.2.2)`,
                span.startLine,
                span.startCol,
                span.file,
              );
            }
          }
        }
      }
    };
    for (const prog of ast.programs) check(prog.varBlocks);
    for (const func of ast.functions) check(func.varBlocks);
    // a resource's VAR_EXTERNAL (Table 62 13a 13b) names a global of its
    // configuration (lowerConfigurations moved the resources' own there)
    for (const config of ast.configurations) {
      for (const resource of config.resources) {
        check(resource.varBlocks);
        for (const block of resource.varBlocks) {
          for (const decl of block.declarations) {
            for (const [i, upper] of decl.names.entries()) {
              if (globals.has(upper.toUpperCase())) continue;
              this.addError(
                `The VAR_EXTERNAL '${decl.declaredNames?.[i] ?? upper}' of RESOURCE '${resource.name}' names no VAR_GLOBAL of CONFIGURATION '${config.name}' (IEC 61131-3 6.5.2.2)`,
                decl.sourceSpan.startLine,
                decl.sourceSpan.startCol,
                decl.sourceSpan.file,
              );
            }
          }
        }
      }
    }
    for (const fb of ast.functionBlocks) {
      check(fb.varBlocks);
      for (const method of fb.methods) check(method.varBlocks);
    }
  }

  /**
   * Validate that no assignments target CONSTANT variables.
   */
  private validateConstantAssignments(ast: CompilationUnit): void {
    for (const prog of ast.programs) {
      const scope = this.symbolTables.getProgramScope(prog.name);
      if (scope) {
        this.validateStatementsForConstantAssignment(prog.body, scope);
        this.checkOwnInputWrites(prog.body, scope);
        this.checkConstantOutputs(prog.body, scope);
        this.checkPropertyPlaces(prog.body, scope);
        this.checkProgramLocals(prog.body, scope, prog.name);
      }
    }
    for (const func of ast.functions) {
      const scope = this.symbolTables.getFunctionScope(func.name);
      if (scope) {
        this.validateStatementsForConstantAssignment(func.body, scope);
        this.checkVariableLengthInputWrites(func.body, scope);
        this.checkOwnInputWrites(func.body, scope);
        this.checkConstantOutputs(func.body, scope);
        this.checkPropertyPlaces(func.body, scope);
        this.checkProgramLocals(func.body, scope);
      }
    }
    for (const fb of ast.functionBlocks) {
      const scope = this.symbolTables.getFBScope(fb.name);
      if (scope) {
        this.validateStatementsForConstantAssignment(fb.body, scope);
        this.checkOwnInputWrites(fb.body, scope);
        this.checkConstantOutputs(fb.body, scope);
        this.checkPropertyPlaces(fb.body, scope, fb);
        this.checkProgramLocals(fb.body, scope, fb.name);
        for (const { getter, setter } of fb.properties)
          for (const body of [getter, setter])
            if (body) {
              this.validateStatementsForConstantAssignment(body, scope);
              this.checkConstantOutputs(body, scope);
              this.checkPropertyPlaces(body, scope, fb);
              this.checkProgramLocals(body, scope, fb.name);
            }
      }
      // A method writes its block's variables too (a CONSTANT one is refused).
      for (const method of fb.methods) {
        const methodScope = this.symbolTables.getMethodScope(
          fb.name,
          method.name,
        );
        if (methodScope) {
          this.validateStatementsForConstantAssignment(
            method.body,
            methodScope,
          );
          this.checkVariableLengthInputWrites(method.body, methodScope);
          this.checkOwnInputWrites(method.body, methodScope);
          this.checkConstantOutputs(method.body, methodScope);
          this.checkPropertyPlaces(method.body, methodScope, fb);
          this.checkProgramLocals(method.body, methodScope, fb.name);
        }
      }
    }
  }

  /**
   * IEC 61131-3 6.5.2.2: "It shall be an error if any program organization
   * unit attempts to modify the value of a variable that has been declared
   * ... in a VAR_INPUT section". CODESYS compiles it (its optional static
   * analysis flags it, SA0037 "Write access to input variable"), so under the
   * `codesys` rule it is accepted. An ARRAY [*] input is refused under both
   * (checkVariableLengthInputWrites).
   */
  private checkOwnInputWrites(
    body: Statement[],
    scope: ReturnType<typeof this.symbolTables.createProgramScope>,
  ): void {
    if (this.rules.codesys === true) return;
    const check = (target: Expression | undefined, how: string): void => {
      if (target?.kind !== "VariableExpression" || target.isDereference) return;
      if ((target.accessChain ?? []).some((s) => s.kind === "dereference"))
        return;
      const sym = scope.lookup(target.name);
      if (
        sym?.kind !== "variable" ||
        !sym.isInput ||
        target.name.toUpperCase() === "EN" ||
        /^__VLA_\d+D_/i.test(sym.declaration?.type.name ?? "") ||
        // an input that is a reference is written through, not reassigned
        (sym.declaration?.type.referenceKind ?? "none") !== "none"
      ) {
        return;
      }
      this.addError(
        `Cannot ${how} '${target.name}': it is a VAR_INPUT (IEC 61131-3 6.5.2.2)`,
        target.sourceSpan.startLine,
        target.sourceSpan.startCol,
        target.sourceSpan.file,
      );
    };
    for (const stmt of body) {
      walkAST(stmt, (node) => {
        if (node.kind === "AssignmentStatement") {
          check((node as AssignmentStatement).target, "assign to");
        } else if (
          node.kind === "FunctionCallExpression" ||
          node.kind === "MethodCallExpression"
        ) {
          const call = node as FunctionCallExpression | MethodCallExpression;
          for (const arg of call.arguments) {
            if (arg.isOutput) check(arg.value, "write an output into");
          }
        }
      });
    }
  }

  /**
   * An output (`=>`) written into a CONSTANT, or an element or member of one (6.5.2.2: no POU modifies a constant).
   */
  private checkConstantOutputs(
    body: Statement[],
    scope: ReturnType<typeof this.symbolTables.createProgramScope>,
  ): void {
    for (const stmt of body) {
      walkAST(stmt, (node) => {
        if (
          node.kind !== "FunctionCallExpression" &&
          node.kind !== "MethodCallExpression"
        )
          return;
        for (const arg of (
          node as FunctionCallExpression | MethodCallExpression
        ).arguments) {
          const v = arg.value;
          if (!arg.isOutput || v?.kind !== "VariableExpression") continue;
          if (scope.lookup(v.name)?.kind !== "constant") continue;
          this.addError(
            `Cannot write an output into CONSTANT variable '${v.name}'`,
            v.sourceSpan.startLine,
            v.sourceSpan.startCol,
            v.sourceSpan.file,
          );
        }
      });
    }
  }

  /**
   * A property is no variable: its GET gives a copy, its SET takes a whole value (CODESYS "Object: Property"). So a
   * member of one is not written (CODESYS C0018 "... is no valid assignment target"), and a property or a part of it
   * has no address for ADR, REF, REF= or an in-out: each would act on the copy, and be lost.
   */
  private checkPropertyPlaces(
    body: Statement[],
    scope: ReturnType<typeof this.symbolTables.createProgramScope>,
    fb?: FunctionBlockDeclaration,
  ): void {
    const report = (e: Expression, message: string): void =>
      this.addError(
        message,
        e.sourceSpan.startLine,
        e.sourceSpan.startCol,
        e.sourceSpan.file,
      );
    const written = (e: Expression): void => {
      const p = this.propertyOnPath(e, scope, fb);
      if (p && !p.last)
        report(
          e,
          `'${p.path}' is no valid assignment target: property '${p.name}' gives a copy of its value; change the copy in a variable and assign the whole property`,
        );
    };
    const addressed = (e: Expression, how: string): void => {
      const p = this.propertyOnPath(e, scope, fb);
      if (p)
        report(
          e,
          `'${p.path}' cannot be ${how}: '${p.name}' is a property, which has no address; copy it to a variable first`,
        );
    };
    for (const stmt of body)
      walkAST(stmt, (node) => {
        const n = node as Statement | Expression;
        if (
          n.kind === "AssignmentStatement" ||
          n.kind === "AssignmentAttemptStatement"
        )
          written(n.target);
        else if (n.kind === "RefAssignStatement")
          addressed(n.source, "bound to a reference");
        else if (n.kind === "RefExpression")
          addressed(n.operand, "the operand of REF");
        else if (
          n.kind === "FunctionCallExpression" ||
          n.kind === "MethodCallExpression"
        ) {
          const name =
            n.kind === "FunctionCallExpression"
              ? n.functionName.toUpperCase()
              : "";
          if ((name === "ADR" || name === "REF") && n.arguments[0])
            addressed(n.arguments[0].value, `the operand of ${name}`);
          const callee =
            n.kind === "FunctionCallExpression"
              ? this.resolveCallee(n, scope)
              : undefined;
          const given = callee?.slots.filter((s) => s.kind !== "output") ?? [];
          let next = 0;
          for (const a of stripEnEno(n.arguments)) {
            const pin = a.name?.toUpperCase();
            const s =
              pin === undefined
                ? given[next++]
                : callee?.slots.find((x) => x.name === pin);
            if (s?.kind === "inout")
              addressed(a.value, `assigned to in-out '${s.name}'`);
            if (!a.isOutput) continue;
            written(a.value);
            // a block's output is stored after the call; a function or method writes it itself
            const p = this.propertyOnPath(a.value, scope, fb);
            if (p?.last && callee?.fbType === undefined)
              addressed(a.value, `given to output '${pin}'`);
          }
        }
      });
  }

  /**
   * Another program's local variables, by its name: read only (CODESYS "Variable: VAR": "You have read-only access to
   * local variables (externally via the instance path)"), and an instance among them is called by that program only
   * ("Object: Function Block"). `own`: the POU the body is in.
   */
  private checkProgramLocals(
    body: Statement[],
    scope: ReturnType<typeof this.symbolTables.createProgramScope>,
    own?: string,
  ): void {
    if (this.rules.codesys !== true) return;
    const check = (e: Expression | undefined, how: string): void => {
      if (
        e?.kind !== "VariableExpression" ||
        this.rules.seesInside?.has(e.sourceSpan.file) === true
      )
        return;
      const sym = scope.lookup(e.name);
      const name = e.fieldAccess[0]?.toUpperCase();
      if (
        sym?.kind !== "program" ||
        name === undefined ||
        sym.name.toUpperCase() === own?.toUpperCase()
      )
        return;
      const block = sym.declaration.varBlocks.find((b) =>
        b.declarations.some((d) =>
          d.names.some((n) => n.toUpperCase() === name),
        ),
      );
      if (block?.blockType !== "VAR" || block.isConstant || block.access)
        return;
      this.addError(
        `Cannot ${how} '${e.name}.${e.fieldAccess[0]!}': it is a local variable of PROGRAM '${sym.name}', which other POUs only read ` +
          `(CODESYS "Variable: VAR"); make it a VAR_INPUT, or do it in '${sym.name}'`,
        e.sourceSpan.startLine,
        e.sourceSpan.startCol,
        e.sourceSpan.file,
      );
    };
    for (const stmt of body)
      walkAST(stmt, (node) => {
        const n = node as Statement | Expression;
        if (
          n.kind === "AssignmentStatement" ||
          n.kind === "AssignmentAttemptStatement"
        )
          check(n.target, "assign to");
        else if (n.kind === "RefAssignStatement") {
          check(n.target, "assign to");
          check(n.source, "bind a reference to");
        } else if (n.kind === "MethodCallExpression")
          check(n.object, "call a method of");
        else if (n.kind === "FunctionCallExpression") {
          check(n.instance, "call");
          // `Prg.f1(...)`, `Prg.f1.M(...)`: one name; `Prg.M(...)` is the program's method
          const [name, ...fieldAccess] = n.functionName.split(".");
          if (n.instance === undefined && fieldAccess.length > 0)
            check(
              {
                kind: "VariableExpression",
                sourceSpan: n.sourceSpan,
                name: name!,
                subscripts: [],
                fieldAccess,
                isDereference: false,
              },
              fieldAccess.length > 1 ? "call a method of" : "call",
            );
        }
        if (
          n.kind !== "FunctionCallExpression" &&
          n.kind !== "MethodCallExpression"
        )
          return;
        const slots =
          (n.kind === "FunctionCallExpression"
            ? this.resolveCallee(n, scope)
            : undefined
          )?.slots ?? [];
        const given = slots.filter((s) => s.kind !== "output");
        let next = 0;
        for (const a of stripEnEno(n.arguments)) {
          const pin = a.name?.toUpperCase();
          const slot =
            pin === undefined
              ? given[next++]
              : slots.find((x) => x.name === pin);
          if (a.isOutput) check(a.value, "write an output into");
          else if (slot?.kind === "inout")
            check(a.value, `give in-out '${slot.name}'`);
        }
      });
  }

  /** The property an access path goes through, if any (`last`: it ends there); a pointer followed after one is none. */
  private propertyOnPath(
    e: Expression,
    scope: Scope,
    fb: FunctionBlockDeclaration | undefined,
  ): { name: string; path: string; last: boolean } | undefined {
    if (e.kind !== "VariableExpression" || !this.validatedAst) return undefined;
    const ast = this.validatedAst;
    const root = e.name.toUpperCase();
    const sym = scope.lookup(e.name);
    let type =
      root === "THIS"
        ? fb?.name
        : root === "SUPER"
          ? fb?.extends
          : sym?.kind === "variable"
            ? sym.declaration?.type.name
            : fb?.extends !== undefined
              ? this.memberTypeOf(fb.extends, e.name)
              : undefined;
    const steps: AccessStep[] = e.accessChain ?? [
      ...(e.subscripts.length > 0
        ? [{ kind: "subscript" as const, indices: e.subscripts }]
        : []),
      ...e.fieldAccess.map((name) => ({ kind: "field" as const, name })),
    ];
    let path = e.name;
    let found: { name: string; last: boolean } | undefined;
    for (const [i, step] of steps.entries()) {
      if (step.kind === "dereference") {
        path += "^";
        found = undefined;
      } else if (step.kind === "subscript") {
        path += "[...]";
        type = type === undefined ? undefined : this.elementTypeOf(type);
        if (found) found.last = false;
      } else {
        path += `.${step.name}`;
        const wanted = step.name.toUpperCase();
        if (found) found.last = false;
        if (type === undefined) continue;
        const owner = type;
        const block = this.symbolTables.lookupFunctionBlock(owner);
        const prop = (
          block
            ? this.fbLineage(block).map((b) => b.declaration)
            : interfaceClosure(ast, [owner]).map((i2) => findInterface(ast, i2))
        )
          .flatMap((o) => o?.properties ?? [])
          .find((p) => p.name.toUpperCase() === wanted);
        const own = block && this.memberTypeOf(owner, step.name);
        if (prop && own === undefined) {
          found = { name: prop.name, last: i === steps.length - 1 };
          type = prop.type.name;
        } else type = own ?? this.memberTypeOf(owner, step.name);
      }
    }
    return found && { ...found, path };
  }

  /**
   * A VAR_INPUT ARRAY [*] is the caller's array itself. IEC passes an input
   * by value, but an array whose size the function does not know cannot be
   * copied into it, so the function may only read it: an assignment to it or
   * to an element or member of it, an output (`=>`) into it, are refused.
   * VAR_IN_OUT is how a function changes an array of variable length.
   */
  private checkVariableLengthInputWrites(
    body: Statement[],
    scope: ReturnType<typeof this.symbolTables.createProgramScope>,
  ): void {
    const check = (target: Expression | undefined, how: string): void => {
      if (target?.kind !== "VariableExpression") return;
      const sym = scope.lookup(target.name);
      if (
        sym?.kind !== "variable" ||
        !sym.isInput ||
        !/^__VLA_\d+D_/i.test(sym.declaration?.type.name ?? "")
      ) {
        return;
      }
      this.addError(
        `Cannot ${how} '${target.name}': a VAR_INPUT ARRAY [*] is the caller's array, which the function only reads (declare it VAR_IN_OUT to change it)`,
        target.sourceSpan.startLine,
        target.sourceSpan.startCol,
        target.sourceSpan.file,
      );
    };
    for (const stmt of body) {
      walkAST(stmt, (node) => {
        if (node.kind === "AssignmentStatement") {
          check((node as AssignmentStatement).target, "assign to");
        } else if (
          node.kind === "FunctionCallExpression" ||
          node.kind === "MethodCallExpression"
        ) {
          const call = node as FunctionCallExpression | MethodCallExpression;
          for (const arg of call.arguments) {
            if (arg.isOutput) check(arg.value, "write an output into");
          }
        }
      });
    }
  }

  /**
   * Walk statements and check for assignments to CONSTANT variables.
   */
  private validateStatementsForConstantAssignment(
    stmts: Statement[],
    scope: ReturnType<typeof this.symbolTables.createProgramScope>,
  ): void {
    for (const stmt of stmts) {
      if (stmt.kind === "AssignmentStatement") {
        if (stmt.target.kind === "VariableExpression") {
          const varName = stmt.target.name;
          const symbol = scope.lookup(varName);
          if (symbol && symbol.kind === "constant") {
            this.addError(
              `Cannot assign to CONSTANT variable '${varName}'`,
              stmt.sourceSpan.startLine,
              stmt.sourceSpan.startCol,
              stmt.sourceSpan.file,
            );
          } else if (symbol?.kind === "variable") {
            this.checkConstantMemberWrite(
              stmt.target,
              symbol.declaration?.type.name,
            );
          } else if (
            symbol?.kind === "program" &&
            (this.rules.codesys || this.rules.externalCodegen)
          ) {
            // a program's variables by its name (CODESYS, TwinCAT; with the codesys option)
            this.checkConstantMemberWrite(stmt.target, symbol.name);
          }
        }
      }
      // Recurse into control flow statements
      if (stmt.kind === "IfStatement") {
        const ifStmt = stmt as {
          thenStatements: Statement[];
          elsifClauses: Array<{ statements: Statement[] }>;
          elseStatements: Statement[];
        };
        this.validateStatementsForConstantAssignment(
          ifStmt.thenStatements,
          scope,
        );
        for (const clause of ifStmt.elsifClauses) {
          this.validateStatementsForConstantAssignment(
            clause.statements,
            scope,
          );
        }
        this.validateStatementsForConstantAssignment(
          ifStmt.elseStatements,
          scope,
        );
      }
      if (stmt.kind === "ForStatement") {
        const forStmt = stmt as { body: Statement[] };
        this.validateStatementsForConstantAssignment(forStmt.body, scope);
      }
      if (stmt.kind === "WhileStatement") {
        const whileStmt = stmt as { body: Statement[] };
        this.validateStatementsForConstantAssignment(whileStmt.body, scope);
      }
      if (stmt.kind === "TryStatement")
        for (const list of [stmt.body, stmt.handler, stmt.finalizer])
          this.validateStatementsForConstantAssignment(list, scope);
      if (stmt.kind === "RepeatStatement") {
        const repeatStmt = stmt as { body: Statement[] };
        this.validateStatementsForConstantAssignment(repeatStmt.body, scope);
      }
      if (stmt.kind === "CaseStatement") {
        const caseStmt = stmt as {
          cases: Array<{ statements: Statement[] }>;
          elseStatements: Statement[];
        };
        for (const c of caseStmt.cases) {
          this.validateStatementsForConstantAssignment(c.statements, scope);
        }
        this.validateStatementsForConstantAssignment(
          caseStmt.elseStatements,
          scope,
        );
      }
    }
  }

  /**
   * `inst.k := v` where `k` is in a CONSTANT section of the block (`VAR_INPUT
   * CONSTANT`, `VAR CONSTANT`): read-only through the instance path too
   * (CODESYS "Variable: CONSTANT"). Where `k` is an output of the block: an
   * output is read-only outside it, a part of it too (IEC 61131-3 6.6.7.2.6,
   * "Output variables are implicitly read-only"); the block writes it by its
   * own name, a call takes it with `=>`.
   */
  private checkConstantMemberWrite(
    target: VariableExpression,
    rootType: string | undefined,
  ): void {
    const steps =
      target.accessChain ??
      target.fieldAccess.map((name) => ({ kind: "field" as const, name }));
    let typeName = rootType;
    let path = target.name;
    for (const step of steps) {
      if (typeName === undefined || step.kind !== "field") return;
      path = `${path}.${step.name}`;
      const fieldUpper = step.name.toUpperCase();
      let member: { block: VarBlock; decl: VarDeclaration } | undefined;
      const seen = new Set<string>();
      let fb =
        this.symbolTables.lookupFunctionBlock(typeName)?.declaration ??
        (this.symbolTables.lookupProgram(typeName)?.declaration as unknown as
          | FunctionBlockDeclaration
          | undefined);
      while (
        fb !== undefined &&
        member === undefined &&
        !seen.has(fb.name.toUpperCase())
      ) {
        seen.add(fb.name.toUpperCase());
        for (const block of fb.varBlocks) {
          const decl = block.declarations.find((d) =>
            d.names.some((n) => n.toUpperCase() === fieldUpper),
          );
          if (decl) member = { block, decl };
        }
        fb =
          fb.extends !== undefined
            ? this.symbolTables.lookupFunctionBlock(fb.extends)?.declaration
            : undefined;
      }
      if (member?.block.isConstant === true) {
        this.addError(
          `Cannot assign to '${path}': it is declared ${member.block.blockType} CONSTANT, read-only through the instance too`,
          target.sourceSpan.startLine,
          target.sourceSpan.startCol,
          target.sourceSpan.file,
        );
        return;
      }
      if (member?.block.blockType === "VAR_OUTPUT") {
        this.addError(
          `Cannot assign to '${path}': '${step.name}' is an output of '${typeName}', read-only outside the block (IEC 61131-3 6.6.7.2.6)`,
          target.sourceSpan.startLine,
          target.sourceSpan.startCol,
          target.sourceSpan.file,
        );
        return;
      }
      typeName = member?.decl.type.name;
    }
  }

  /**
   * Replace every reference to a constant in an initial value with the
   * constant's own initial value: `x : INT := K` becomes `x : INT := 7`.
   *
   * An initial value is set when the instance is constructed, and a reference
   * there read whatever K was at that moment. For a VAR_EXTERNAL that was the
   * pointer member, not yet bound, so the C++ did not compile in a program
   * (`X(K)` from a `GlobalVar*`) and in a function block it read the global
   * during static initialisation, before the global's own definition — in
   * another translation unit — need have run. A constant's value is known
   * here, so it is written in. Covers the POU's own VAR CONSTANT, a
   * VAR_EXTERNAL [CONSTANT] whose global is a CONFIGURATION or top-level
   * VAR_GLOBAL CONSTANT, and a top-level VAR_GLOBAL CONSTANT named directly,
   * including inside structure and array initialisers. An initial value that
   * reads a global variable that is not CONSTANT is an error: IEC 61131-3
   * requires a constant there, and nothing would make the read well defined.
   */
  private foldConstantInitializers(ast: CompilationUnit): void {
    const scopes = constantScopes(ast);
    // The globals' own initial values may name other global constants.
    this.foldInitializersIn(
      scopes.globalBlocks,
      scopes.globalConstants,
      new Set(),
    );
    for (const { own, constants, externalVariables } of scopes.pous) {
      this.foldInitializersIn(own, constants, externalVariables);
    }
  }

  private foldInitializersIn(
    blocks: VarBlock[],
    constants: ReadonlyMap<string, Expression>,
    externalVariables: ReadonlySet<string>,
  ): void {
    for (const block of blocks) {
      if (block.blockType === "VAR_EXTERNAL") continue;
      for (const decl of block.declarations) {
        if (decl.initialValue === undefined) continue;
        // A pointer's or reference's initial value is an address (ADR(v),
        // REF(v)), not a value: it names a variable, checked by the type
        // checker (checkAddressInitializer).
        const ref = decl.type.referenceKind;
        if (ref === "pointer_to" || ref === "ref_to") continue;
        this.foldConstants(
          decl.initialValue,
          constants,
          externalVariables,
          new Set(decl.names.map((n) => n.toUpperCase())),
        );
      }
    }
  }

  /** Fold the constants in one expression tree, in place. */
  private foldConstants(
    root: Expression,
    constants: ReadonlyMap<string, Expression>,
    externalVariables: ReadonlySet<string>,
    folding: ReadonlySet<string>,
  ): void {
    // what these name is the variable itself, not its value
    const named = new Set<ASTNode>();
    walkAST(root, (node) => {
      if (node.kind === "RefExpression")
        named.add((node as RefExpression).operand);
      if (
        node.kind === "FunctionCallExpression" &&
        /^(ADR|BITADR|X?SIZEOF|(LOWER|UPPER)_BOUND)$/i.test(
          (node as FunctionCallExpression).functionName,
        )
      ) {
        const first = (node as FunctionCallExpression).arguments[0];
        if (first) named.add(first.value);
      }
      if (node.kind !== "VariableExpression" || named.has(node)) return;
      const ref = node as VariableExpression;
      const upper = ref.name.toUpperCase();
      const plain =
        ref.subscripts.length === 0 &&
        ref.fieldAccess.length === 0 &&
        !ref.isDereference;
      if (externalVariables.has(upper)) {
        this.addError(
          `An initial value must be a constant: '${ref.name}' is a global variable, not CONSTANT`,
          ref.sourceSpan.startLine,
          ref.sourceSpan.startCol,
          ref.sourceSpan.file,
        );
        return false;
      }
      const value = constants.get(upper);
      if (value === undefined || !plain || folding.has(upper)) return;
      const span = ref.sourceSpan;
      const copy = structuredClone(value);
      this.foldConstants(
        copy,
        constants,
        externalVariables,
        new Set([...folding, upper]),
      );
      // In place, so every holder of this node — the project model included —
      // sees the value.
      for (const key of Object.keys(ref)) {
        delete (ref as unknown as Record<string, unknown>)[key];
      }
      Object.assign(ref, copy, { sourceSpan: span });
      return false;
    });
  }

  /**
   * Bind the named arguments of every standard-function call to the
   * function's formal parameters (IEC 61131-3), and leave them in formal
   * order. Everything after this — type checking, the argument checks and
   * code generation — reads a standard call's arguments by position, so
   * `LIMIT(IN := x, MN := 0, MX := 10)` would otherwise hand x to MN.
   */
  private bindStdFunctionArguments(roots: ASTNode[]): void {
    // A block instance named like a standard function is the block being
    // called. Any other variable of that name leaves the call standard.
    const instances = new Set<string>();
    for (const root of roots) {
      walkAST(root, (node) => {
        if (node.kind !== "VarDeclaration") return;
        const decl = node as VarDeclaration;
        const typeName = arrayElementTypeName(decl.type.name) ?? decl.type.name;
        if (!this.symbolTables.lookupFunctionBlock(typeName)) return;
        for (const n of decl.names) instances.add(n.toUpperCase());
      });
    }
    for (const root of roots) {
      walkAST(root, (node) => {
        if (node.kind !== "FunctionCallExpression") return;
        const call = node as FunctionCallExpression;
        if (call.instance !== undefined || call.functionName.includes(".")) {
          return;
        }
        if (instances.has(call.functionName.toUpperCase())) return;
        const sig = this.stdRegistry.signature(call.functionName);
        if (sig) this.bindStdCall(call, sig);
      });
    }
  }

  private bindStdCall(call: FunctionCallExpression, sig: StdSignature): void {
    const callee = call.functionName.toUpperCase();
    const bound = new Map<number, Argument>();
    let named = false;
    let positional = 0;
    let ok = true;
    const report = (
      node: ASTNode & { sourceSpan: SourceSpan },
      message: string,
    ): void => {
      ok = false;
      const span = node.sourceSpan;
      this.addError(message, span.startLine, span.startCol, span.file);
    };

    for (const arg of call.arguments) {
      if (isEnEnoArgument(arg)) continue;
      if (arg.name === undefined) {
        if (named) {
          report(
            arg,
            `'${callee}' has an argument without a name after a named one: name every argument, or give them all in order`,
          );
        } else {
          bound.set(positional++, arg);
        }
        continue;
      }
      named = true;
      const formal = arg.name.toUpperCase();
      if (formal === "EN" || formal === "ENO") {
        report(
          arg,
          formal === "EN"
            ? `'EN' is the implicit input of function '${callee}': assign it with ':='`
            : `'ENO' is the implicit output of function '${callee}': read it with '=>'`,
        );
        continue;
      }
      const index = stdParamIndex(sig, formal);
      if (index === undefined) {
        report(
          arg,
          arg.isOutput
            ? `Function '${callee}' has no output '${formal}' (it has no outputs)`
            : `Function '${callee}' has no input '${formal}' (its inputs are ${describeStdParams(sig)})`,
        );
      } else if (arg.isOutput !== (sig.params[index]?.isOutput ?? false)) {
        report(
          arg,
          arg.isOutput
            ? `'${formal}' is an input of function '${callee}': assign it with ':=', not '=>'`
            : `'${formal}' is an output of function '${callee}': read it with '=>', not ':='`,
        );
      } else if (bound.has(index)) {
        report(
          arg,
          index < positional
            ? `Function '${callee}' is given input '${formal}' twice: by position and by name`
            : `Function '${callee}' is given input '${formal}' twice`,
        );
      } else {
        bound.set(index, arg);
      }
    }
    if (!ok || !named) return;

    // An input left out takes its default (below, with the incompleteCalls
    // option; without it the call is an error). An extensible function —
    // ADD, AND, MAX, CONCAT, GT, … — may instead skip one of its numbered
    // inputs: the rest close up in order, as a ladder block with an unwired pin
    // compiles, and the argument count is checked later. MUX may not: its
    // inputs are chosen by number, so closing up would select the wrong one.
    const closesUp = sig.isVariadic && callee !== "MUX";
    const last = Math.max(sig.params.length - 1, ...bound.keys());
    // Without the incompleteCalls option every input must be given; an output
    // may still be left unconnected.
    if (!this.rules.incompleteCalls && !closesUp) {
      const missing: string[] = [];
      for (let i = 0; i <= last; i++) {
        if (!bound.has(i) && sig.params[i]?.isOutput !== true) {
          missing.push(stdParamNameAt(sig, i) ?? `#${i + 1}`);
        }
      }
      if (missing.length > 0) {
        report(
          call,
          `Function '${callee}' is missing input${missing.length > 1 ? "s" : ""} ${missing.join(", ")}`,
        );
        return;
      }
    }
    for (let i = 0; i <= last && !closesUp; i++) {
      if (bound.has(i)) continue;
      // IEC 61131-3 6.6.1.4.2: a formal call may be incomplete; an input left
      // out has the default value of its data type (Table 20 1b,
      // `A := LIMIT(IN := B, MX := 5)`: MN is 0), an output left out is
      // connected to nothing.
      const param = sig.params[i];
      const output = param?.isOutput === true;
      bound.set(i, {
        kind: "Argument",
        sourceSpan: call.sourceSpan,
        name: stdParamNameAt(sig, i) ?? `#${i + 1}`,
        isOutput: output,
        ...(output
          ? { blank: true }
          : {
              defaulted: true,
              defaultType:
                (param?.constraint === "specific"
                  ? param.specificType
                  : param?.constraint) ?? "ANY",
            }),
        value: {
          kind: "LiteralExpression",
          sourceSpan: call.sourceSpan,
          literalType: "INT",
          value: 0,
          rawValue: "0",
        },
      });
    }

    const ordered = [...bound.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, arg]) => arg);
    call.arguments.splice(
      0,
      call.arguments.length,
      ...call.arguments.filter(isEnArgument),
      ...ordered,
      ...call.arguments.filter(isEnoArgument),
    );
  }

  /**
   * How a call must map an in-out, and where an in-out may be used.
   */
  private validateInOutUsage(ast: CompilationUnit): void {
    for (const prog of ast.programs) {
      const scope = this.symbolTables.getProgramScope(prog.name);
      if (scope) this.checkInOutsIn(prog.body, scope);
    }
    for (const func of ast.functions) {
      const scope = this.symbolTables.getFunctionScope(func.name);
      if (scope) this.checkInOutsIn(func.body, scope);
    }
    for (const fb of ast.functionBlocks) {
      const fbScope = this.symbolTables.getFBScope(fb.name);
      if (fbScope) this.checkInOutsIn(fb.body, fbScope);
      for (const method of fb.methods ?? []) {
        const scope = this.symbolTables.getMethodScope(fb.name, method.name);
        if (!scope) continue;
        this.checkInOutsIn(method.body, scope);
        if (fbScope)
          this.checkMethodInOutAccess(
            fb,
            method.accessorOf
              ? `the ${method.accessorOf}`
              : `METHOD '${method.name}'`,
            method.body,
            (name) => scope.lookupLocal(name) !== undefined,
            fbScope,
          );
      }
      for (const prop of fb.properties)
        for (const which of ["GET", "SET"] as const)
          if (fbScope)
            this.checkMethodInOutAccess(
              fb,
              `the ${which} of PROPERTY '${prop.name}'`,
              (which === "GET" ? prop.getter : prop.setter) ?? [],
              (name) => name.toUpperCase() === prop.name.toUpperCase(),
              fbScope,
            );
    }
  }

  private checkInOutsIn(stmts: Statement[], scope: Scope): void {
    for (const stmt of stmts) {
      walkAST(stmt, (node) => {
        if (node.kind === "FunctionCallExpression") {
          const call = node as FunctionCallExpression;
          this.checkCallParameterNames(call, scope);
          this.checkCallInOuts(call, scope);
          this.checkPassedInstanceCall(call, scope);
        } else if (node.kind === "MethodCallExpression") {
          // a method on a longer path, `units[i].M(...)`: its parameters by name
          const call = node as MethodCallExpression;
          if (call.object.kind !== "VariableExpression") return;
          const { object } = call;
          this.checkCallParameterNames(
            {
              ...call,
              kind: "FunctionCallExpression",
              functionName: call.methodName,
              instance: {
                ...object,
                accessChain: [
                  ...(object.accessChain ?? [
                    ...(object.subscripts.length > 0
                      ? [
                          {
                            kind: "subscript" as const,
                            indices: object.subscripts,
                          },
                        ]
                      : []),
                    ...object.fieldAccess.map((name) => ({
                      kind: "field" as const,
                      name,
                    })),
                  ]),
                  { kind: "field", name: call.methodName },
                ],
              },
            },
            scope,
          );
        } else if (node.kind === "VariableExpression") {
          this.checkRemoteInOutAccess(node as VariableExpression, scope);
        } else if (node.kind === "AssignmentStatement") {
          this.checkPassedInstanceWrite(
            (node as AssignmentStatement).target,
            scope,
          );
        }
      });
    }
  }

  /** The instance a name refers to, when it was passed into this POU. */
  private passedInstance(
    name: string,
    scope: Scope,
  ): { fb: FunctionBlockSymbol; isInput: boolean } | undefined {
    const sym = scope.lookup(name);
    if (sym?.kind !== "variable") return undefined;
    if (!sym.isInput && !sym.isInOut && !sym.isExternal) return undefined;
    // a POINTER TO / REFERENCE TO / REF_TO a block is not a block instance
    if ((sym.declaration.type.referenceKind ?? "none") !== "none")
      return undefined;
    const fb = this.symbolTables.lookupFunctionBlock(sym.declaration.type.name);
    return fb ? { fb, isInput: sym.isInput } : undefined;
  }

  /**
   * A block handed in as an input is read-only, and the outputs of any block
   * handed in belong to it.
   */
  private checkPassedInstanceWrite(target: Expression, scope: Scope): void {
    if (target.kind !== "VariableExpression") return;
    const field = target.fieldAccess[0];
    if (field === undefined) return;
    const passed = this.passedInstance(target.name, scope);
    if (!passed) return;

    const span = target.sourceSpan;
    if (passed.isInput) {
      this.addError(
        `'${target.name}' is an input of type '${passed.fb.name}' and can only be read`,
        span.startLine,
        span.startCol,
        span.file,
      );
      return;
    }
    const wanted = field.toUpperCase();
    if (
      this.fbSlots(passed.fb).some(
        (s) => s.kind === "output" && s.name === wanted,
      )
    ) {
      this.addError(
        `'${target.name}.${field}' is an output of '${passed.fb.name}' and can be read but not written`,
        span.startLine,
        span.startCol,
        span.file,
      );
    }
  }

  /** A block handed in as an input cannot be run. */
  private checkPassedInstanceCall(
    expr: FunctionCallExpression,
    scope: Scope,
  ): void {
    if (expr.functionName.includes(".")) return;
    const passed = this.passedInstance(expr.functionName, scope);
    if (passed?.isInput !== true) return;
    this.addError(
      `'${expr.functionName}' is an input of type '${passed.fb.name}' and cannot be called`,
      expr.sourceSpan.startLine,
      expr.sourceSpan.startCol,
      expr.sourceSpan.file,
    );
  }

  /** The function block a name is an instance of, if it is one. */
  private fbTypeOf(
    name: string,
    scope: Scope,
  ): FunctionBlockSymbol | undefined {
    const sym = scope.lookup(name);
    if (!sym || sym.kind !== "variable") return undefined;
    // A method's or function's result variable has no declaration.
    const typeName = sym.declaration?.type?.name;
    if (typeName === undefined) return undefined;
    return this.symbolTables.lookupFunctionBlock(typeName);
  }

  /**
   * A block's parameters in declaration order, its parents' first. A library
   * block carries its interface as three lists instead of a declaration, so
   * both shapes are read.
   */
  private fbSlots(fb: FunctionBlockSymbol): InOutSlot[] {
    const slots: InOutSlot[] = [];
    for (const block of this.fbLineage(fb).reverse()) {
      if (block.declaration.varBlocks.length > 0) {
        slots.push(...this.slotsFromVarBlocks(block.declaration.varBlocks));
        continue;
      }
      const flat = (
        vars: VariableSymbol[],
        kind: InOutSlot["kind"],
      ): InOutSlot[] =>
        vars.map((v) =>
          slot(
            v.name,
            kind,
            v.declaration.type,
            kind === "inout" && v.isConstant === true,
          ),
        );
      slots.push(
        ...flat(block.inputs, "input"),
        ...flat(block.inouts, "inout"),
        ...flat(block.outputs, "output"),
      );
    }
    return slots;
  }

  /** A block followed by the blocks it EXTENDS, nearest first. */
  /**
   * The block and every block it EXTENDS, library ones included: a library
   * block's manifest lists its own methods and properties (its bases have
   * theirs), and its pins and VAR members with the inherited ones.
   */
  private fbChain(fb: FunctionBlockSymbol): FunctionBlockSymbol[] {
    const chain: FunctionBlockSymbol[] = [];
    let block: FunctionBlockSymbol | undefined = fb;
    while (block && !chain.includes(block)) {
      chain.push(block);
      const parent: string | undefined = block.declaration.extends;
      block =
        parent !== undefined && parent !== ""
          ? this.symbolTables.lookupFunctionBlock(parent)
          : undefined;
    }
    return chain;
  }

  private fbLineage(fb: FunctionBlockSymbol): FunctionBlockSymbol[] {
    const lineage: FunctionBlockSymbol[] = [];
    let block: FunctionBlockSymbol | undefined = fb;
    while (block && !lineage.includes(block)) {
      lineage.push(block);
      // A library block already lists what it inherits — its pins and its
      // public methods, base first — so its bases add nothing but repeats.
      if (block.libraryName !== undefined) break;
      const parent: string | undefined = block.declaration.extends;
      block =
        parent !== undefined && parent !== ""
          ? this.symbolTables.lookupFunctionBlock(parent)
          : undefined;
    }
    return lineage;
  }

  private slotsFromVarBlocks(blocks: VarBlock[]): InOutSlot[] {
    const slots: InOutSlot[] = [];
    for (const block of blocks) {
      const kind =
        block.blockType === "VAR_INPUT"
          ? "input"
          : block.blockType === "VAR_IN_OUT"
            ? "inout"
            : block.blockType === "VAR_OUTPUT"
              ? "output"
              : undefined;
      if (!kind) continue;
      const constant = kind === "inout" && block.isConstant;
      for (const decl of block.declarations) {
        for (const name of decl.names)
          slots.push(slot(name, kind, decl.type, constant));
      }
    }
    return slots;
  }

  /**
   * What a call names and its parameters, or undefined when it names nothing
   * whose interface is known here. The callee may be an instance reached
   * through fields and elements — `pumps[2](...)`, `cell.timer(...)` — a
   * method of one, or a function. A standard function is left out: its
   * named arguments are bound by bindStdFunctionArguments.
   */
  private resolveCallee(
    expr: FunctionCallExpression,
    scope: Scope,
  ): Callee | undefined {
    let base: string;
    let path: AccessStep[];
    if (expr.instance?.kind === "VariableExpression") {
      base = expr.instance.name;
      path = expr.instance.accessChain ?? [];
    } else if (expr.instance) {
      return undefined;
    } else {
      const [head, ...fields] = expr.functionName.split(".");
      base = head!;
      path = fields.map((name) => ({ kind: "field", name }));
    }

    const own = this.ownBlock(base, scope);
    const sym = own === undefined ? scope.lookup(base) : undefined;
    if (sym?.kind === "function" && path.length === 0) {
      const name = expr.functionName.toUpperCase();
      if (
        this.stdRegistry.lookup(name) ||
        this.stdRegistry.resolveConversion(name)
      ) {
        return undefined;
      }
      const slots =
        sym.declaration.varBlocks.length > 0
          ? this.slotsFromVarBlocks(sym.declaration.varBlocks)
          : sym.parameters.map((p) =>
              slot(
                p.name,
                p.isInOut ? "inout" : p.isOutput ? "output" : "input",
                p.declaration.type,
                p.isInOut && p.isConstant === true,
              ),
            );
      return { what: `function '${sym.name}'`, slots };
    }
    // A method's or function's own name is its result variable (no declaration).
    const from =
      own ??
      (sym?.kind === "variable" ? sym.declaration?.type.name : undefined);
    if (from === undefined) return undefined;

    // A trailing field may name a method of the instance before it.
    const last = path[path.length - 1];
    if (last?.kind === "field") {
      const owner = this.typeAlongPath(from, path.slice(0, -1));
      const fb =
        owner === undefined
          ? undefined
          : this.symbolTables.lookupFunctionBlock(owner);
      const wanted = last.name.toUpperCase();
      for (const block of fb === undefined ? [] : this.fbLineage(fb)) {
        const method = block.declaration.methods.find(
          (m) => m.name.toUpperCase() === wanted,
        );
        if (method) {
          return {
            what: `method '${block.name}.${method.name}'`,
            slots: this.slotsFromVarBlocks(method.varBlocks),
          };
        }
      }
    }

    // THIS^() and SUPER^() are the body calls fb-rules.ts judges.
    if (own !== undefined && path.length === 0) return undefined;
    const typeName = this.typeAlongPath(from, path);
    const fb =
      typeName === undefined
        ? undefined
        : this.symbolTables.lookupFunctionBlock(typeName);
    if (fb === undefined) return undefined;
    return {
      what: `function block '${fb.name}'`,
      slots: this.fbSlots(fb),
      fbType: fb.name,
    };
  }

  /** The variable a method's or a property's own name is in its code: its result. */
  private resultVariable(
    name: string,
    type: TypeReference,
    sourceSpan: SourceSpan,
  ): VariableSymbol {
    return {
      name,
      kind: "variable",
      type: this.resolveVarType(type.name),
      declaration: { kind: "VarDeclaration", sourceSpan, names: [name], type },
      isInput: false,
      isOutput: false,
      isInOut: false,
      isExternal: false,
      isGlobal: false,
      isRetain: false,
    };
  }

  /** The block THIS or SUPER is in this scope: the enclosing one, or the one it extends. */
  private ownBlock(name: string, scope: Scope): string | undefined {
    const upper = name.toUpperCase();
    if (upper !== "THIS" && upper !== "SUPER") return undefined;
    for (let s: Scope | undefined = scope; s?.parent; s = s.parent) {
      const fb = this.symbolTables.lookupFunctionBlock(s.name.split(".")[0]!);
      if (fb) return upper === "THIS" ? fb.name : fb.declaration.extends;
    }
    return undefined;
  }

  /** The parameters of whatever a call names, or undefined if it names none. */
  private calleeSlots(
    expr: FunctionCallExpression,
    scope: Scope,
  ): InOutSlot[] | undefined {
    return this.resolveCallee(expr, scope)?.slots;
  }

  /**
   * The type reached from a declared type by following fields and elements,
   * or undefined once a step leads somewhere this cannot see.
   */
  private typeAlongPath(
    typeName: string,
    path: readonly AccessStep[],
  ): string | undefined {
    let current: string | undefined = typeName;
    for (const step of path) {
      if (current === undefined) return undefined;
      if (step.kind === "dereference") continue;
      current =
        step.kind === "subscript"
          ? this.elementTypeOf(current)
          : this.memberTypeOf(current, step.name);
    }
    return current;
  }

  /** A type with its aliases followed to the definition behind them. */
  private typeDefinitionOf(typeName: string): {
    name: string;
    definition: TypeDefinition | undefined;
  } {
    let name = typeName;
    for (let depth = 0; depth < 32; depth++) {
      const definition =
        // A built-in system type (`__SYSTEM.AnyType`) registers no declaration.
        this.symbolTables.lookupType(name)?.declaration?.definition;
      if (
        definition?.kind !== "TypeReference" ||
        definition.name.toUpperCase() === name.toUpperCase()
      ) {
        return { name, definition };
      }
      name = definition.name;
    }
    return { name, definition: undefined };
  }

  /**
   * The STRING / WSTRING a declared type is, with its length (254 when none
   * is given), following aliases; undefined for any other type.
   */
  private declaredText(
    ref: TypeReference | undefined,
  ): { wide: boolean; length: number } | undefined {
    let current: TypeReference | undefined = ref;
    for (let depth = 0; depth < 32 && current !== undefined; depth++) {
      if (current.arrayDimensions !== undefined) return undefined;
      if (
        current.referenceKind !== undefined &&
        current.referenceKind !== "none"
      ) {
        return undefined;
      }
      const name = current.name.toUpperCase();
      if (name === "STRING" || name === "WSTRING") {
        return {
          wide: name === "WSTRING",
          length:
            typeof current.maxLength === "number"
              ? current.maxLength
              : DEFAULT_STRING_LENGTH,
        };
      }
      const definition = this.symbolTables.lookupType(current.name)?.declaration
        ?.definition;
      current =
        definition?.kind === "TypeReference" &&
        definition.name.toUpperCase() !== name
          ? definition
          : undefined;
    }
    return undefined;
  }

  /**
   * The declared type reached from a declaration's type by its fields and
   * elements, with the lengths it was declared with, or undefined once a step
   * leads somewhere this cannot see.
   */
  private typeRefAlongPath(
    ref: TypeReference,
    path: readonly AccessStep[],
  ): TypeReference | undefined {
    let current: TypeReference | undefined = ref;
    for (const step of path) {
      if (current === undefined || step.kind === "dereference")
        return undefined;
      if (step.kind === "subscript") {
        if (current.arrayDimensions !== undefined) {
          if (current.elementTypeName === undefined) return undefined;
          current = {
            kind: "TypeReference",
            sourceSpan: current.sourceSpan,
            name: current.elementTypeName,
            isReference: false,
            referenceKind: "none",
            ...(current.elementMaxLength !== undefined
              ? { maxLength: current.elementMaxLength }
              : {}),
          };
          continue;
        }
        const { definition } = this.typeDefinitionOf(current.name);
        current =
          definition?.kind === "ArrayDefinition"
            ? definition.elementType
            : undefined;
        continue;
      }
      const wanted = step.name.toUpperCase();
      const { name, definition } = this.typeDefinitionOf(current.name);
      if (definition?.kind === "StructDefinition") {
        current = definition.fields.find((f) =>
          f.names.some((n) => n.toUpperCase() === wanted),
        )?.type;
        continue;
      }
      const fb = this.symbolTables.lookupFunctionBlock(name);
      let found: TypeReference | undefined;
      for (const block of fb === undefined ? [] : this.fbLineage(fb)) {
        for (const varBlock of block.declaration.varBlocks) {
          found ??= varBlock.declarations.find((d) =>
            d.names.some((n) => n.toUpperCase() === wanted),
          )?.type;
        }
        found ??= [
          ...block.inputs,
          ...block.outputs,
          ...block.inouts,
          ...block.locals,
        ].find((v) => v.name.toUpperCase() === wanted)?.declaration.type;
        if (found) break;
      }
      current = found;
    }
    return current;
  }

  private elementTypeOf(typeName: string): string | undefined {
    const synthetic = arrayElementTypeName(typeName);
    if (synthetic !== undefined) return synthetic;
    const { definition } = this.typeDefinitionOf(typeName);
    return definition?.kind === "ArrayDefinition"
      ? definition.elementType.name
      : undefined;
  }

  private memberTypeOf(typeName: string, member: string): string | undefined {
    const wanted = member.toUpperCase();
    const { name, definition } = this.typeDefinitionOf(typeName);
    if (definition?.kind === "StructDefinition") {
      const field = definition.fields.find((f) =>
        f.names.some((n) => n.toUpperCase() === wanted),
      );
      return field?.type.name;
    }
    const fb = this.symbolTables.lookupFunctionBlock(name);
    for (const block of fb === undefined ? [] : this.fbLineage(fb)) {
      for (const varBlock of block.declaration.varBlocks) {
        const decl = varBlock.declarations.find((d) =>
          d.names.some((n) => n.toUpperCase() === wanted),
        );
        if (decl) return decl.type.name;
      }
      const flat = [
        ...block.inputs,
        ...block.outputs,
        ...block.inouts,
        ...block.locals,
      ].find((v) => v.name.toUpperCase() === wanted);
      if (flat) return flat.declaration.type.name;
    }
    return undefined;
  }

  /**
   * Every named argument of a call names a parameter of the callee, on the
   * side it travels: an input or in-out is assigned with `:=`, an output is
   * read with `=>`. EN and ENO are every POU's implicit input and output
   * (IEC 61131-3), so they need no declaration. Without this a misspelt pin
   * passes the check and reaches C++ as a member the block does not have.
   */
  private checkCallParameterNames(
    expr: FunctionCallExpression,
    scope: Scope,
  ): void {
    const callee = this.resolveCallee(expr, scope);
    if (!callee) return;
    const byName = new Map(callee.slots.map((s) => [s.name, s]));

    // A call is formal or non-formal (IEC 61131-3 6.6.1.4.2): once an
    // argument is named, every later one is too.
    let named = false;
    const seen = new Set<string>();
    for (const arg of [...expr.arguments, ...(expr.omitted ?? [])]) {
      if (arg.name === undefined) {
        if (named && !isEnEnoArgument(arg)) {
          const span = arg.sourceSpan ?? expr.sourceSpan;
          this.addError(
            `${capitalize(callee.what)} has an argument without a name after a named one: name every argument, or give them all in order`,
            span.startLine,
            span.startCol,
            span.file,
          );
        }
        continue;
      }
      named = true;
      if (callee.fbType !== undefined && !byName.has(arg.name.toUpperCase())) {
        const other = stdFbInputName(callee.fbType, arg.name); // SR(SET1 := ..), CTU(RESET := ..): the name here from now on
        if (other !== undefined && byName.has(other)) arg.name = other;
      }
      const name = arg.name.toUpperCase();
      const target = byName.get(name);
      const span = arg.sourceSpan ?? expr.sourceSpan;
      const report = (message: string): void =>
        this.addError(message, span.startLine, span.startCol, span.file);
      if (seen.has(name)) {
        report(`'${name}' is given twice in the call to ${callee.what}`);
        continue;
      }
      seen.add(name);

      if (!target) {
        if (name === "EN") {
          if (arg.isOutput) {
            report(
              `'EN' is the implicit input of ${callee.what}: assign it with ':='`,
            );
          }
        } else if (name === "ENO") {
          if (!arg.isOutput) {
            report(
              `'ENO' is the implicit output of ${callee.what}: read it with '=>'`,
            );
          }
        } else {
          const side = arg.isOutput ? "output" : "input";
          const offered = callee.slots
            .filter((s) =>
              arg.isOutput ? s.kind === "output" : s.kind !== "output",
            )
            .map((s) => s.name);
          report(
            `${capitalize(callee.what)} has no ${side} '${name}'` +
              (offered.length > 0
                ? ` (its ${side}s are ${offered.join(", ")})`
                : ` (it has no ${side}s)`),
          );
        }
        continue;
      }
      if (
        arg.negated === true &&
        target.kind === "output" &&
        target.type.toUpperCase() !== "BOOL"
      ) {
        report(
          `'NOT ${name} =>': ${name} is ${target.type}, and only a BOOL output is negated (IEC 61131-3 6.6.1.4.3 rule 9: negation of Boolean signals)`,
        );
      }
      if (target.kind === "input" && arg.isOutput) {
        report(
          `'${name}' is an input of ${callee.what}: assign it with ':=', not '=>'`,
        );
      } else if (target.kind === "output" && !arg.isOutput) {
        report(
          `'${name}' is an output of ${callee.what}: read it with '=>', not ':='`,
        );
      }
      // An in-out captured with '=>' is reported by checkCallInOuts.
    }
  }

  /**
   * Every in-out of a call must be assigned, and assigned something the callee
   * can write back to.
   */
  private checkCallInOuts(expr: FunctionCallExpression, scope: Scope): void {
    const slots = this.calleeSlots(expr, scope);
    const isVla = (s: InOutSlot): boolean => /^__VLA_\d+D_/i.test(s.type);
    if (!slots || !slots.some((s) => s.kind === "inout" || isVla(s))) return;

    const byName = new Map<string, Argument>();
    const captured = new Set<string>();
    const outputs = new Map<string, Argument>();
    const positional: Argument[] = [];
    for (const arg of stripEnEno(expr.arguments)) {
      if (arg.name === undefined) positional.push(arg);
      else if (arg.isOutput) {
        captured.add(arg.name.toUpperCase());
        outputs.set(arg.name.toUpperCase(), arg);
      } else byName.set(arg.name.toUpperCase(), arg);
    }
    // A parameter list without names fills the slots it has not already
    // claimed, in order.
    let next = 0;
    for (const s of slots) {
      if (next >= positional.length) break;
      if (byName.has(s.name) || captured.has(s.name)) continue;
      byName.set(s.name, positional[next]!);
      next++;
    }

    const callee = expr.functionName.toUpperCase();
    const span = expr.sourceSpan;
    for (const s of slots) {
      if (s.kind !== "inout") continue;
      if (captured.has(s.name)) {
        this.addError(
          `'${callee}' captures in-out '${s.name}' with '=>' — an in-out is assigned with ':='`,
          span.startLine,
          span.startCol,
          span.file,
        );
        continue;
      }
      const arg = byName.get(s.name);
      if (!arg) {
        this.addError(
          `'${callee}' leaves in-out '${s.name}' unassigned — every in-out must be assigned in the call`,
          span.startLine,
          span.startCol,
          span.file,
        );
        continue;
      }
      this.checkInOutActual(callee, s, arg, scope);
    }

    // IEC 61131-3 6.5.3: the actual array has as many dimensions as the
    // ARRAY [*, ...] it is given to (ModBee refuses the others; STruC++'s C++
    // output would take its first dimension's view)
    if (this.rules.externalCodegen !== true && this.validatedAst) {
      for (const s of slots) {
        const vla = /^__VLA_(\d+)D_(.+)$/i.exec(s.type);
        if (!vla) continue;
        const arg =
          s.kind === "output"
            ? (outputs.get(s.name) ?? byName.get(s.name))
            : byName.get(s.name);
        const v = arg?.value;
        if (
          v?.kind !== "VariableExpression" ||
          v.subscripts.length > 0 ||
          v.fieldAccess.length > 0 ||
          v.isDereference
        )
          continue;
        const sym = scope.lookup(v.name);
        const declared =
          sym?.kind === "variable" ? sym.declaration?.type : undefined;
        if (!declared || /^__VLA_/i.test(declared.name)) continue;
        const shape = resolveArrayShape(declared, this.validatedAst);
        const rank = Number(vla[1]);
        if (!shape) continue;
        const nested = resolveArrayShapeByName(
          shape.elementTypeName,
          this.validatedAst,
        );
        if (
          shape.dims.length > rank ||
          (shape.dims.length < rank && nested === undefined)
        )
          this.addError(
            `ARRAY [${shape.dims.map((d) => (d ? `${d.start}..${d.end}` : "*")).join(", ")}] OF ${shape.elementTypeName} does not fit ARRAY [${Array(rank).fill("*").join(", ")}] OF ${vla[2]} (IEC 61131-3 6.5.3: as many dimensions)`,
            span.startLine,
            span.startCol,
            span.file,
          );
      }
    }

    // IEC 61131-3 6.6.2.3: "If a variable-length array is used as a
    // parameter, the parameter shall be connected to the static variable" —
    // an input or output ARRAY [*] too (an in-out is checked above): nothing
    // else gives it its bounds and its elements.
    for (const s of slots) {
      if (!isVla(s) || s.kind === "inout") continue;
      const arg =
        s.kind === "output"
          ? (outputs.get(s.name) ?? byName.get(s.name))
          : byName.get(s.name);
      if (!arg || arg.blank === true || arg.defaulted === true) {
        this.addError(
          `'${callee}' leaves ARRAY [*] ${s.kind} '${s.name}' unconnected — a variable-length array parameter shall be connected to a variable (IEC 61131-3 6.6.2.3)`,
          span.startLine,
          span.startCol,
          span.file,
        );
      } else if (arg.value.kind !== "VariableExpression") {
        this.addError(
          `'${callee}' connects ARRAY [*] ${s.kind} '${s.name}' to an expression — a variable-length array parameter shall be connected to a variable (IEC 61131-3 6.6.2.3)`,
          span.startLine,
          span.startCol,
          span.file,
        );
      }
    }
  }

  /** What a call may assign to an in-out. */
  private checkInOutActual(
    callee: string,
    target: InOutSlot,
    arg: Argument,
    scope: Scope,
  ): void {
    const slotName = target.name;
    let value = arg.value;
    while (value.kind === "ParenthesizedExpression") value = value.expression;
    const span = value.sourceSpan;

    if (this.isBitPart(value)) {
      this.addError(
        `A bit access cannot be assigned to in-out '${slotName}' of '${callee}': a single bit has no address to refer to (CODESYS "Partial variable access"); pass a BOOL variable`,
        span.startLine,
        span.startCol,
        span.file,
      );
      return;
    }

    if (target.constant === true) {
      this.checkConstantInOutActual(callee, target, value, scope);
      return;
    }

    if (value.kind !== "VariableExpression") {
      this.addError(
        `Only a variable may be assigned to in-out '${slotName}' of '${callee}' — a literal or the result of an expression has nowhere to write back to`,
        span.startLine,
        span.startCol,
        span.file,
      );
      return;
    }

    // An element or field of a variable is still that variable, so the root of
    // the chain is what has to be writable.
    const sym = scope.lookup(value.name);
    if (!sym) return;
    if (sym.kind === "constant") {
      this.addError(
        `'${value.name}' is CONSTANT and cannot be assigned to in-out '${slotName}' of '${callee}'`,
        span.startLine,
        span.startCol,
        span.file,
      );
      return;
    }
    if (sym.kind !== "variable") return;
    // A REFERENCE TO / REF_TO input names the variable it refers to: that
    // variable, its members and elements are writable (CODESYS "REFERENCE TO").
    const refKind = sym.declaration?.type?.referenceKind;
    const viaReference = refKind !== undefined && refKind !== "none";
    if (sym.isInput && !viaReference) {
      this.addError(
        `'${value.name}' is a VAR_INPUT and cannot be assigned to in-out '${slotName}' of '${callee}' — the callee may write to it`,
        span.startLine,
        span.startCol,
        span.file,
      );
      return;
    }

    // A STRING(n) / WSTRING(n) in-out writes up to n characters into the
    // caller's own storage: a shorter actual would be overrun, so it is
    // refused (TwinCAT "String variable ... too short for VAR_IN_OUT
    // parameter"; CODESYS: "should have the same length"). A longer one is
    // read whole and written at most n characters.
    const formalText = this.declaredText(target.declared);
    if (formalText !== undefined) {
      const actualRef = this.typeRefAlongPath(
        sym.declaration.type,
        value.accessChain ?? [],
      );
      const actualText =
        actualRef === undefined ? undefined : this.declaredText(actualRef);
      if (
        actualText !== undefined &&
        actualText.wide === formalText.wide &&
        actualText.length < formalText.length
      ) {
        const kind = formalText.wide ? "WSTRING" : "STRING";
        this.addError(
          `'${value.name}${(value.accessChain ?? []).map((st) => (st.kind === "field" ? `.${st.name}` : st.kind === "subscript" ? "[...]" : "^")).join("")}' is ${kind}(${actualText.length}), too short for in-out '${slotName}' of '${callee}', a ${kind}(${formalText.length}) — the callee may write ${formalText.length} characters into it`,
          span.startLine,
          span.startCol,
          span.file,
        );
        return;
      }
    }

    // The callee writes back through the caller's own storage, so both sides
    // must be the same type — nothing is widened either way. Only a whole
    // elementary variable is compared; an element or field would need its type
    // resolved through the chain first.
    if (
      value.subscripts.length > 0 ||
      value.fieldAccess.length > 0 ||
      value.isDereference
    ) {
      return;
    }
    const actual = sym.declaration.type.name.toUpperCase();
    if (actual !== target.type) {
      const wanted = this.symbolTables.lookupFunctionBlock(target.type);
      const given = this.symbolTables.lookupFunctionBlock(actual);
      if (wanted && given) {
        this.checkDerivedInOutActual(
          callee,
          slotName,
          value.name,
          given,
          wanted,
          span,
        );
        return;
      }
    }
    if (
      actual === target.type ||
      ELEMENTARY_TYPES[actual] === undefined ||
      ELEMENTARY_TYPES[target.type] === undefined
    ) {
      return;
    }
    this.addError(
      `'${value.name}' is ${actual} but in-out '${slotName}' of '${callee}' is ${target.type} — an in-out is not converted`,
      span.startLine,
      span.startCol,
      span.file,
    );
  }

  /**
   * What a `VAR_IN_OUT CONSTANT` takes (CODESYS and TwinCAT, "VAR_IN_OUT
   * CONSTANT"): it is passed by reference and only read.
   *
   * - STRING / WSTRING: a variable, a constant variable or a literal, of any
   *   length ("The string length of the constants can be any size"; "the
   *   length does not depend on the string length of the VAR_IN_OUT CONSTANT
   *   variable").
   * - Any other type: a variable. A constant of an elementary type is
   *   replaced by its value where it is used (CODESYS "Replace constants",
   *   on by default; with it, passing one is a compiler error), so it has no
   *   storage to refer to. A constant structure or array keeps its storage.
   *
   * Neither page allows an expression or a function's result.
   */
  private checkConstantInOutActual(
    callee: string,
    target: InOutSlot,
    value: Expression,
    scope: Scope,
  ): void {
    const slotName = target.name;
    const span = value.sourceSpan;
    const formal = this.typeDefinitionOf(target.type).name.toUpperCase();
    const wide = formal === "WSTRING";
    const text = wide || formal === "STRING";
    const where = `VAR_IN_OUT CONSTANT '${slotName}' of '${callee}'`;
    const fail = (message: string): void =>
      this.addError(message, span.startLine, span.startCol, span.file);

    if (value.kind === "LiteralExpression") {
      if (!text) {
        fail(
          `A literal can be passed to ${where} only when it is a STRING or WSTRING — of type ${target.type} it takes a variable (CODESYS "VAR_IN_OUT CONSTANT")`,
        );
      } else if (value.literalType !== (wide ? "WSTRING" : "STRING")) {
        fail(
          `${where} is ${formal}: it takes a ${wide ? '"..." WSTRING' : "'...' STRING"} literal`,
        );
      }
      return;
    }
    if (value.kind !== "VariableExpression") {
      fail(
        `Only a variable${text ? ", a constant or a literal" : ""} may be passed to ${where} — it refers to what it is given, and the result of an expression is nothing it can refer to`,
      );
      return;
    }
    const sym = scope.lookup(value.name);
    if (!sym || (sym.kind !== "variable" && sym.kind !== "constant")) return;

    const path = value.accessChain ?? [];
    const actualName = this.typeAlongPath(sym.declaration.type.name, path);
    if (actualName === undefined) return;
    const actual = this.typeDefinitionOf(actualName).name.toUpperCase();

    if (text) {
      if (actual !== "STRING" && actual !== "WSTRING") {
        if (ELEMENTARY_TYPES[actual] !== undefined) {
          fail(
            `'${value.name}' is ${actual} but ${where} is ${formal} — an in-out is not converted`,
          );
        }
        return;
      }
      if (actual !== formal) {
        fail(
          `'${value.name}' is ${actual} but ${where} is ${formal} — an in-out is not converted`,
        );
      }
      return;
    }
    if (
      sym.kind === "constant" &&
      sym.parameter !== true &&
      ELEMENTARY_TYPES[actual] !== undefined
    ) {
      fail(
        `'${value.name}' is a constant ${actual}, which is replaced by its value where it is used, and cannot be passed to ${where} — pass a variable (CODESYS "VAR_IN_OUT CONSTANT", "Replace constants")`,
      );
      return;
    }
    if (actual === formal) return;
    const wanted = this.symbolTables.lookupFunctionBlock(formal);
    const given = this.symbolTables.lookupFunctionBlock(actual);
    if (wanted && given) {
      this.checkDerivedInOutActual(
        callee,
        slotName,
        value.name,
        given,
        wanted,
        span,
      );
      return;
    }
    if (
      ELEMENTARY_TYPES[actual] !== undefined &&
      ELEMENTARY_TYPES[formal] !== undefined
    ) {
      fail(
        `'${value.name}' is ${actual} but ${where} is ${formal} — an in-out is not converted`,
      );
    }
  }

  /**
   * A function block in-out takes an instance of its type or of a type derived
   * from it, when the derived type adds no in-out (IEC 61131-3 6.6.8.3).
   */
  private checkDerivedInOutActual(
    callee: string,
    slotName: string,
    argName: string,
    given: FunctionBlockSymbol,
    wanted: FunctionBlockSymbol,
    span: SourceSpan,
  ): void {
    if (!this.derivesFrom(given, wanted)) {
      this.addError(
        `'${argName}' is ${given.name}, which is not ${wanted.name} or derived from it, and cannot be assigned to in-out '${slotName}' of '${callee}' (IEC 61131-3 6.6.8.3)`,
        span.startLine,
        span.startCol,
        span.file,
      );
      return;
    }
    const inouts = (fb: FunctionBlockSymbol): number =>
      this.fbSlots(fb).filter((s) => s.kind === "inout").length;
    if (inouts(given) > inouts(wanted)) {
      this.addError(
        `'${argName}' is ${given.name}, which has an additional in-out over ${wanted.name}, and cannot be assigned to in-out '${slotName}' of '${callee}' (IEC 61131-3 6.6.8.3)`,
        span.startLine,
        span.startCol,
        span.file,
      );
    }
  }

  /** Whether `fb` is `base` or EXTENDS it, through library blocks too. */
  private derivesFrom(
    fb: FunctionBlockSymbol,
    base: FunctionBlockSymbol,
  ): boolean {
    const seen = new Set<FunctionBlockSymbol>();
    let current: FunctionBlockSymbol | undefined = fb;
    while (current && !seen.has(current)) {
      if (current === base) return true;
      seen.add(current);
      const parent: string | undefined =
        current.declaration.extends ?? current.libraryExtends;
      current =
        parent !== undefined && parent !== ""
          ? this.symbolTables.lookupFunctionBlock(parent)
          : undefined;
    }
    return false;
  }

  /** An in-out belongs to the block's own body and to the call, nowhere else. */
  private checkRemoteInOutAccess(expr: VariableExpression, scope: Scope): void {
    const field = expr.fieldAccess[0];
    if (field === undefined) return;
    const fb = this.fbTypeOf(expr.name, scope);
    if (!fb) return;
    const wanted = field.toUpperCase();
    if (
      !this.fbSlots(fb).some((s) => s.kind === "inout" && s.name === wanted)
    ) {
      return;
    }
    this.addError(
      `'${expr.name}.${field}' reaches an in-out of '${fb.name}' from outside it — an in-out is available only in the block's own body and in the call`,
      expr.sourceSpan.startLine,
      expr.sourceSpan.startCol,
      expr.sourceSpan.file,
    );
  }

  /**
   * "A method has no access to the temporary FB variables VAR_TEMP and the
   * VAR_IN_OUT variables" (IEC 61131-3 6.6.7.2.3 rule 4). CODESYS compiles it
   * with warning C0371: the in-out is then the variable the last call of the
   * block gave it, and none before the first. No warning where the code looks
   * first (`IF __ISVALIDREF(io)`, as TwinCAT advises).
   */
  private checkMethodInOutAccess(
    fb: FunctionBlockDeclaration,
    where: string,
    body: Statement[],
    isOwn: (name: string) => boolean,
    fbScope: Scope,
  ): void {
    const used = new Map<string, SourceSpan>();
    const tested = new Set<string>();
    const use = (path: string, span: SourceSpan, ofThis = false): void => {
      const name = path.split(".")[0]!;
      if (!ofThis && isOwn(name)) return;
      const outer = fbScope.lookup(name);
      if (outer?.kind !== "variable" || !outer.isInOut) return;
      const key = name.toUpperCase();
      if (!used.has(key)) used.set(key, span);
    };
    for (const stmt of body)
      walkAST(stmt, (node) => {
        if (node.kind === "VariableExpression") {
          const v = node as VariableExpression;
          if (v.name.toUpperCase() !== "THIS") use(v.name, v.sourceSpan);
          else if (v.fieldAccess[0] !== undefined)
            use(v.fieldAccess[0], v.sourceSpan, true);
        } else if (node.kind === "FunctionCallExpression") {
          const call = node as FunctionCallExpression;
          const arg = call.arguments[0]?.value;
          if (
            call.functionName.toUpperCase() === "__ISVALIDREF" &&
            arg?.kind === "VariableExpression"
          )
            tested.add(arg.name.toUpperCase());
          else
            use(
              call.functionName.replace(/^THIS\./i, ""),
              node.sourceSpan,
              /^THIS\./i.test(call.functionName),
            );
        }
      });
    for (const [name, span] of used) {
      const at = [span.startLine, span.startCol, span.file] as const;
      const what = `'${name}' is a VAR_IN_OUT of ${blockKeyword(fb)} '${fb.name}', which ${where}`;
      if (this.rules.codesys !== true)
        this.addError(
          `${what} cannot use (IEC 61131-3 6.6.7.2.3 rule 4)`,
          ...at,
        );
      else if (!tested.has(name))
        this.addWarning(
          `${what} uses: it is the variable the last call of '${fb.name}' was given, and before the first call there is none, ` +
            `which stops the program. Test it with __ISVALIDREF(${name})${where.startsWith("METHOD") ? ", or give the method an in-out of its own" : ""}`,
          ...at,
        );
    }
  }

  /**
   * Collect located CONFIGURATION VAR_GLOBALs.
   *
   * These are NOT gathered by buildVarBlockSymbols: that runs per POU scope
   * (program / function / functionBlock) over ast.programs et al, while
   * configuration globals live in ast.configurations[].varBlocks. Without this
   * they escaped every located-variable rule, so a POU-local `VAR ... AT %MX0.0`
   * and a `VAR_GLOBAL ... AT %MX0.0` could both claim the same image slot — and
   * they are serviced by different paths (the owning task vs. the dispatcher at
   * the quiescent frame boundary), which makes the outcome nondeterministic.
   *
   * Globals sharing a name across configurations are one canonical global (codegen
   * emits a single file-scope singleton, deduping by name), so dedupe here too —
   * otherwise a project declaring the same global in two configurations would
   * report a spurious duplicate-address error against itself.
   */
  private collectConfigurationLocatedVars(
    ast: CompilationUnit,
  ): LocatedVarInfo[] {
    const collected: LocatedVarInfo[] = [];
    const seen = new Set<string>();

    for (const config of ast.configurations) {
      for (const block of config.varBlocks) {
        if (block.blockType !== "VAR_GLOBAL") continue;
        for (const decl of block.declarations) {
          if (!decl.address) continue;
          for (const name of decl.names) {
            const key = name.toUpperCase();
            if (seen.has(key)) continue;
            seen.add(key);

            const parsed = parseAddress(decl.address);
            if (!parsed) {
              this.addError(
                unusableAddressMessage(decl),
                decl.sourceSpan.startLine,
                decl.sourceSpan.startCol,
                decl.sourceSpan.file,
              );
              continue;
            }
            collected.push({
              name,
              address: decl.address,
              parsed,
              typeName: decl.type.name,
              scopeType: "configuration",
              scopeName: config.name,
              declaration: decl,
            });
          }
        }
      }
    }
    return collected;
  }

  /**
   * How many times each PROGRAM type is instantiated across all configurations.
   * Keyed by upper-cased program type name.
   */
  private countProgramInstantiations(
    ast: CompilationUnit,
  ): Map<string, number> {
    const counts = new Map<string, number>();
    for (const config of ast.configurations) {
      for (const resource of config.resources) {
        for (const instance of resource.programInstances) {
          const key = instance.programType.toUpperCase();
          counts.set(key, (counts.get(key) ?? 0) + 1);
        }
      }
    }
    return counts;
  }

  /**
   * Validate located variables for IEC 61131-3 compliance.
   * Checks:
   * - Located variables not allowed in function blocks
   * - Located variables not allowed in a PROGRAM instantiated more than once
   * - No duplicate addresses (POU-local and configuration globals together)
   * - Type must be compatible with address size
   * - Bit index must be 0-7 for bit addresses
   */
  private validateLocatedVariables(ast: CompilationUnit): void {
    /** Slot ranges already claimed, keyed by bank (`area + size`). */
    const claimedSlots = new Map<
      string,
      Array<{ start: number; end: number; owner: LocatedVarInfo }>
    >();
    const instanceCounts = this.countProgramInstantiations(ast);

    // Configuration globals participate in every rule below, above all in the
    // duplicate-address check they were previously invisible to.
    const allLocatedVars = [
      ...this.locatedVars,
      ...this.collectConfigurationLocatedVars(ast),
    ];

    for (const locVar of allLocatedVars) {
      const decl = locVar.declaration;

      // Rule 1: Located variables not allowed in function blocks (CODESYS: allowed, shared by the instances)
      if (locVar.scopeType === "functionBlock" && !this.rules.codesys) {
        this.addError(
          `Located variable '${locVar.name}' at ${locVar.address} not allowed in FUNCTION_BLOCK '${locVar.scopeName}'. Located variables can only be declared in PROGRAM or VAR_GLOBAL scope.`,
          decl.sourceSpan.startLine,
          decl.sourceSpan.startCol,
          decl.sourceSpan.file,
        );
        continue;
      }

      // Rule 1b: a fully specified address cannot live in a PROGRAM that is
      // instantiated more than once. Same reasoning as Rule 1 for function
      // blocks: a physical address belongs to exactly one point of hardware, so
      // several instances of one POU type cannot each own it. IEC 61131-3 permits
      // multiple program instances, and its answer for per-instance addressing is
      // a partly specified location (`AT %I*`) resolved by VAR_CONFIG — which is
      // not supported here, so the fully specified form must be rejected.
      //
      // Left unchecked this fails silently rather than loudly: codegen allocates
      // one locatedVars[] slot per *declaration*, and each instance's constructor
      // overwrites its pointer, so the last instance constructed wins and the
      // other instances' copies of the variable are never serviced at all.
      // Rules 1b, 2 and 4 are the C++ back end's: it binds each declaration
      // to typed slots of the host's image (one per size, one owner each).
      // IEC 61131-3 6.5.5.3 allows any type at an address, "empty memory or
      // overlapping is permitted"; a back end with a flat image (external
      // code generation) takes them as the standard does.
      const slotBound = this.rules.flatImage !== true;
      if (locVar.scopeType === "program" && slotBound) {
        const instances =
          instanceCounts.get(locVar.scopeName.toUpperCase()) ?? 0;
        if (instances > 1) {
          this.addError(
            `Located variable '${locVar.name}' at ${locVar.address} not allowed in PROGRAM '${locVar.scopeName}': the program is instantiated ${instances} times, and a physical address cannot be shared by several instances. Declare the variable in CONFIGURATION VAR_GLOBAL and access it with VAR_EXTERNAL, or instantiate '${locVar.scopeName}' only once.`,
            decl.sourceSpan.startLine,
            decl.sourceSpan.startCol,
            decl.sourceSpan.file,
          );
          continue;
        }
      }

      // Rule 2: the type must fit the address size, and (for an array) the
      // array must have a linear run of addresses to occupy at all.
      const shape = resolveLocatedShape(decl.type, ast);
      if (shape.reason !== undefined && shape.slotBoundOnly && !slotBound) {
        // Laid out row by row in a flat image; the slot rules below are the
        // C++ back end's, so nothing further applies.
        continue;
      } else if (shape.reason !== undefined) {
        this.addError(
          `Located variable '${locVar.name}' at ${locVar.address} cannot be placed: ${shape.reason}.`,
          decl.sourceSpan.startLine,
          decl.sourceSpan.startCol,
          decl.sourceSpan.file,
        );
        continue;
      }

      const compatibleTypes = getCompatibleTypes(locVar.parsed.size);
      // A derived type is its base type here: `TYPE Lamp : BOOL := TRUE;` at
      // %QX0.2 is a BOOL with an initial value of its own (IEC 61131-3 6.4.4.1).
      let elementType = shape.elementTypeName.toUpperCase();
      for (let depth = 0; depth < 32; depth++) {
        const def =
          this.symbolTables.lookupType(elementType)?.declaration?.definition;
        if (
          def?.kind !== "TypeReference" ||
          (def.referenceKind !== undefined && def.referenceKind !== "none") ||
          def.arrayDimensions !== undefined
        )
          break;
        elementType = def.name.toUpperCase();
      }
      // A bit holds a BOOL whatever the back end (Table 16, 4a/4b).
      if (
        (slotBound || locVar.parsed.size === "X") &&
        !compatibleTypes.includes(elementType)
      ) {
        // For an array the mismatch is in the ELEMENT type, so say so —
        // "Type 'ARRAY [0..66] OF STRING'" would point at the wrong half of
        // the declaration.
        const subject =
          shape.slotCount > 1
            ? `Array element type '${shape.elementTypeName}'`
            : `Type '${shape.elementTypeName}'`;
        this.addError(
          `${subject} is not compatible with address size '${locVar.parsed.size}' in '${locVar.address}'. Expected one of: ${compatibleTypes.join(", ")}`,
          decl.sourceSpan.startLine,
          decl.sourceSpan.startCol,
          decl.sourceSpan.file,
        );
      }

      // Rule 2b (CompileOptions.locatedAreas): in a flat image of fixed size,
      // every byte of the variable lies inside its area.
      const areas = this.rules.locatedAreas;
      if (areas) {
        const p = locVar.parsed;
        const limit = areas[p.area];
        const bit = p.size === "X";
        // one level (Table 16, 9: %IX9) counts the bits from the area's first byte
        const first =
          bit && !locVar.address.includes(".")
            ? Math.floor(p.byteIndex / 8)
            : p.byteIndex;
        const width = bit
          ? 1
          : (LOCATED_WIDTH[elementType] ?? 1) * shape.slotCount;
        if (first + width > limit) {
          this.addError(
            bit || width === 1
              ? `${locVar.address} out of range: the %${p.area} area is ${limit} bytes`
              : `${locVar.address} out of range: ${shape.slotCount > 1 ? `${shape.slotCount} x ${shape.elementTypeName}` : shape.elementTypeName} takes ${width} bytes, the %${p.area} area ${limit}`,
            decl.sourceSpan.startLine,
            decl.sourceSpan.startCol,
            decl.sourceSpan.file,
          );
        }
      }

      // Rule 3: Validate bit index is 0-7 for bit addresses
      if (
        locVar.parsed.size === "X" &&
        (locVar.parsed.bitIndex < 0 || locVar.parsed.bitIndex > 7)
      ) {
        this.addError(
          `Bit index ${locVar.parsed.bitIndex} out of range (0-7) in address '${locVar.address}'`,
          decl.sourceSpan.startLine,
          decl.sourceSpan.startCol,
          decl.sourceSpan.file,
        );
      }

      // Rule 4: no two declarations may claim the same slot.
      //
      // Overlap, not equality: an array occupies `slotCount` consecutive
      // slots, so `x AT %MW60 : ARRAY [0..66] OF WORD` collides with a plain
      // `y AT %MW61 : WORD` even though the two addresses differ. Comparing
      // addresses for equality (which is all that was needed while every
      // declaration took exactly one slot) would let the second variable
      // silently share storage with an element of the first.
      const bank = bankKey(locVar.parsed);
      const start = firstSlot(locVar.parsed);
      const end = start + shape.slotCount - 1;

      const claimsInBank = claimedSlots.get(bank) ?? [];
      const clash = claimsInBank.find((c) => start <= c.end && c.start <= end);
      if (clash && slotBound) {
        this.addError(
          `Duplicate address ${locVar.address}: variable '${locVar.name}' conflicts with '${clash.owner.name}'${
            clash.end > clash.start || end > start
              ? ` (${clash.owner.name} occupies ${clash.owner.address} onwards)`
              : ""
          }`,
          decl.sourceSpan.startLine,
          decl.sourceSpan.startCol,
          decl.sourceSpan.file,
        );
      } else {
        claimsInBank.push({ start, end, owner: locVar });
        claimedSlots.set(bank, claimsInBank);
      }
    }
  }

  /**
   * Validate variable block modifiers (CONSTANT, RETAIN).
   * Checks:
   * - RETAIN + CONSTANT mutual exclusion
   * - CONSTANT requires initializer
   * - Block type restrictions for CONSTANT
   * - Block type restrictions for RETAIN
   */
  /**
   * Validate variable block modifiers (CONSTANT, RETAIN, NON_RETAIN,
   * PERSISTENT).
   *
   * PERSISTENT has already folded into `isRetain` by the time it gets here (see
   * `VarBlock.isRetain`), so there is nothing PERSISTENT-specific to check.
   * NON_RETAIN is the default spelled out, so it is accepted wherever a plain
   * `VAR` would be — including on `VAR_TEMP`, where it is redundant but true,
   * and rejecting a correct statement would fail a CODESYS import for no gain.
   */
  private validateVarModifiers(
    block: VarBlock,
    hasInstanceState: boolean,
  ): void {
    const blockType = block.blockType;

    // ---- Contradictions, checked first: once two qualifiers disagree there is
    // no single intent left to validate the rest against. ------------------
    if (block.isRetain && block.isConstant) {
      this.addError(
        "Variable cannot be both RETAIN and CONSTANT",
        block.sourceSpan.startLine,
        block.sourceSpan.startCol,
        block.sourceSpan.file,
      );
      return;
    }

    if (block.isNonRetain && block.isRetain) {
      this.addError(
        "Variable cannot be both RETAIN and NON_RETAIN",
        block.sourceSpan.startLine,
        block.sourceSpan.startCol,
        block.sourceSpan.file,
      );
      return;
    }

    if (block.isNonRetain && block.isConstant) {
      this.addError(
        "Variable cannot be both CONSTANT and NON_RETAIN",
        block.sourceSpan.startLine,
        block.sourceSpan.startCol,
        block.sourceSpan.file,
      );
      return;
    }

    // ---- CONSTANT ---------------------------------------------------------
    if (block.isConstant) {
      // CONSTANT requires initializer (except VAR_INPUT — caller provides value
      // — and VAR_EXTERNAL, whose value is the global's)
      // A VAR_IN_OUT CONSTANT names the caller's variable or constant
      // (CODESYS "VAR_IN_OUT CONSTANT": declared without an initialization
      // value).
      if (
        blockType !== "VAR_INPUT" &&
        blockType !== "VAR_EXTERNAL" &&
        blockType !== "VAR_IN_OUT"
      ) {
        for (const decl of block.declarations) {
          if (!decl.initialValue) {
            const names = decl.names.join(", ");
            this.addError(
              `CONSTANT variable '${names}' must have an initializer`,
              decl.sourceSpan.startLine,
              decl.sourceSpan.startCol,
              decl.sourceSpan.file,
            );
          }
        }
      }

      if (blockType === "VAR_OUTPUT") {
        this.addError(
          "VAR_OUTPUT cannot be CONSTANT",
          block.sourceSpan.startLine,
          block.sourceSpan.startCol,
          block.sourceSpan.file,
        );
      } else if (blockType === "VAR_IN_OUT" && !this.rules.codesys) {
        // IEC 61131-3 has no CONSTANT on In_Out_Decls (Annex A); CODESYS and
        // TwinCAT do (VAR_IN_OUT CONSTANT).
        this.addError(
          "VAR_IN_OUT cannot be CONSTANT (IEC 61131-3; VAR_IN_OUT CONSTANT is a CODESYS extension)",
          block.sourceSpan.startLine,
          block.sourceSpan.startCol,
          block.sourceSpan.file,
        );
      }
    }

    // ---- RETAIN -----------------------------------------------------------
    if (block.isRetain) {
      // No instance, no state to retain. A FUNCTION is re-entered from scratch
      // on every call and a METHOD's locals live on the stack, so RETAIN there
      // is not a restriction we are imposing — it has nothing to describe.
      // Previously accepted in silence, which is the worst outcome: the user
      // believes a value survives a power cycle and it never did.
      if (!hasInstanceState && blockType !== "VAR_INST") {
        this.addError(
          // Deliberately unnamed: the only scope name in reach here is the
          // owning FB's, and a method-level RETAIN reported against the FB
          // name reads as a lie — RETAIN on the FB's own VAR is legal. The
          // source span points at the offending block.
          "RETAIN is not allowed in a FUNCTION or METHOD: there is no instance, so the variables have nothing to retain",
          block.sourceSpan.startLine,
          block.sourceSpan.startCol,
          block.sourceSpan.file,
        );
        return;
      }

      // VAR_INPUT and VAR_OUTPUT are deliberately absent: IEC 61131-3 permits
      // RETAIN on VAR, VAR_INPUT, VAR_OUTPUT and VAR_GLOBAL, and CODESYS
      // accepts all four. Refusing the first two rejected function blocks that
      // are valid everywhere else.
      //
      // The three below have no retainable storage of their own:
      //   VAR_IN_OUT   — a reference; the retention belongs to whatever it
      //                  points at.
      //   VAR_TEMP     — transient by definition, re-initialised every
      //                  invocation.
      //   VAR_EXTERNAL — a view onto a VAR_GLOBAL; that declaration is where
      //                  RETAIN belongs, and putting it here would suggest two
      //                  independent answers for one storage location.
      const invalidRetainTypes = ["VAR_IN_OUT", "VAR_TEMP", "VAR_EXTERNAL"];

      if (invalidRetainTypes.includes(blockType)) {
        this.addError(
          `${blockType} cannot be RETAIN`,
          block.sourceSpan.startLine,
          block.sourceSpan.startCol,
          block.sourceSpan.file,
        );
      }
    }

    // ---- VAR_IN_OUT declaration shape -------------------------------------
    if (blockType === "VAR_IN_OUT") {
      for (const decl of block.declarations) {
        // The caller supplies the variable, so there is nothing to initialise.
        if (decl.initialValue) {
          this.addError(
            `VAR_IN_OUT '${decl.names.join(", ")}' cannot have an initial value — the caller supplies the variable`,
            decl.sourceSpan.startLine,
            decl.sourceSpan.startCol,
            decl.sourceSpan.file,
          );
        }
        // An in-out already refers to the caller's variable.
        if (decl.type.referenceKind !== "none") {
          this.addError(
            `VAR_IN_OUT '${decl.names.join(", ")}' cannot be a reference type`,
            decl.sourceSpan.startLine,
            decl.sourceSpan.startCol,
            decl.sourceSpan.file,
          );
        }
      }
    }
  }

  /**
   * Add an error message.
   */
  private addError(
    message: string,
    line: number,
    column: number,
    file?: string,
    endColumn?: number,
  ): void {
    this.errors.push({
      message,
      line,
      column,
      ...(endColumn !== undefined ? { endLine: line, endColumn } : {}),
      severity: "error",
      ...(file ? { file } : {}),
    });
  }

  /**
   * Validate that property names don't collide with member variable names
   * within the same function block. A collision causes the setter parameter
   * to silently shadow the member variable.
   */
  private validatePropertyNameCollisions(ast: CompilationUnit): void {
    for (const fb of ast.functionBlocks) {
      if (fb.properties.length === 0) continue;

      // Collect all declared member variable names (case-insensitive)
      const memberNames = new Set<string>();
      for (const block of fb.varBlocks) {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            memberNames.add(name.toUpperCase());
          }
        }
      }

      // Check each property name against member names
      for (const prop of fb.properties) {
        if (memberNames.has(prop.name.toUpperCase())) {
          this.addWarning(
            `Property '${prop.name}' in ${blockKeyword(fb)} '${fb.name}' has the same name as a member variable. ` +
              `The setter parameter will shadow the member variable.`,
            prop.sourceSpan.startLine,
            prop.sourceSpan.startCol,
            prop.sourceSpan.file,
          );
        }
      }
    }
  }

  /**
   * Validate OOP modifier contradictions on function blocks and methods.
   */
  /**
   * A method may not take the name of an IEC operator or a type conversion
   * (`ADD`, `MAX`, `SIN`, `INT_TO_REAL`...): CODESYS reserves them as
   * keywords (Online Help, "Keywords": "keywords that for example denote
   * scopes, data types, or operators ... cannot be used as variable names",
   * e.g. `BOOL_TO_INT`, `MUL`). Standard functions that are not operators
   * (`LEN`, `ROUND`, `MEMCPY`...) remain valid method names.
   */
  private validateMethodName(method: MethodDeclaration, owner: string): void {
    const upper = method.name.toUpperCase();
    if (
      !OPERATOR_NAMES.has(upper) &&
      this.stdRegistry.lookup(upper)?.category !== "conversion" &&
      this.stdRegistry.resolveConversion(upper) === undefined
    ) {
      return;
    }
    this.addError(
      `Method '${method.name}' in '${owner}' is named like the operator ${upper}; rename it.`,
      method.sourceSpan.startLine,
      method.sourceSpan.startCol,
      method.sourceSpan.file,
    );
  }

  /**
   * An input default that reads a variable of the block (or of the method)
   * rather than only constants cannot be evaluated by a call that omits the
   * input: warned here, and such a call is refused (checkOmittedArguments),
   * as CODESYS does.
   */
  private validateMethodDefaults(
    fb: FunctionBlockDeclaration,
    method: MethodDeclaration,
    ast: CompilationUnit,
  ): void {
    const variables = new Set<string>();
    const lineage: FunctionBlockDeclaration[] = [];
    for (
      let cur: FunctionBlockDeclaration | undefined = fb;
      cur !== undefined && !lineage.includes(cur);
      cur =
        cur.extends === undefined
          ? undefined
          : ast.functionBlocks.find(
              (f) => f.name.toUpperCase() === cur.extends!.toUpperCase(),
            )
    ) {
      lineage.push(cur);
    }
    for (const owner of [...lineage, method]) {
      for (const block of owner.varBlocks) {
        if (block.isConstant) continue;
        for (const decl of block.declarations) {
          for (const n of decl.names) variables.add(n.toUpperCase());
        }
      }
    }
    for (const block of method.varBlocks) {
      if (block.blockType !== "VAR_INPUT") continue;
      for (const decl of block.declarations) {
        if (decl.initialValue === undefined) continue;
        let read: string | undefined;
        walkAST(decl.initialValue, (node) => {
          if (read !== undefined || node.kind !== "VariableExpression") return;
          const upper = (node as VariableExpression).name.toUpperCase();
          if (variables.has(upper)) read = upper;
        });
        if (read === undefined) continue;
        decl.defaultNotConstant = true;
        for (const name of decl.names) {
          this.addWarning(
            `The default of '${name.toUpperCase()}' in method '${method.name.toUpperCase()}' reads ${read}, which is not constant; callers must pass it.`,
            decl.sourceSpan.startLine,
            decl.sourceSpan.startCol,
            decl.sourceSpan.file,
          );
        }
      }
    }
  }

  private validateOOPModifiers(ast: CompilationUnit): void {
    for (const iface of ast.interfaces) {
      for (const method of iface.methods) {
        this.validateMethodName(method, iface.name);
      }
    }
    for (const fb of ast.functionBlocks) {
      for (const method of fb.methods) {
        this.validateMethodName(method, fb.name);
      }
    }
    // Build FB lookup map for OVERRIDE and IMPLEMENTS validation
    const fbMap = new Map<string, FunctionBlockDeclaration>();
    for (const fb of ast.functionBlocks) {
      fbMap.set(fb.name.toUpperCase(), fb);
    }
    // A linked library's blocks, as bases: their methods (every visibility)
    // and FINAL / ABSTRACT, from the manifest.
    for (const fb of ast.libraryFunctionBlocks ?? []) {
      if (!fbMap.has(fb.name.toUpperCase())) {
        fbMap.set(fb.name.toUpperCase(), fb);
      }
    }

    // Build interface lookup map: each interface's own prototypes and those
    // it inherits through EXTENDS (6.6.6.6.1 rules 1 and 4).
    const ifaceMap = new Map<string, Set<string>>();
    for (const iface of ast.interfaces) {
      const methodNames = new Set<string>();
      for (const m of interfacePrototypes(ast, iface.name)) {
        methodNames.add(m.method.name.toUpperCase());
      }
      ifaceMap.set(iface.name.toUpperCase(), methodNames);
    }

    for (const fb of ast.functionBlocks) {
      // ABSTRACT + FINAL on same FB is contradictory
      if (fb.isAbstract && fb.isFinal) {
        this.addError(
          `${blockKeyword(fb)} '${fb.name}' cannot be both ABSTRACT and FINAL.`,
          fb.sourceSpan.startLine,
          fb.sourceSpan.startCol,
          fb.sourceSpan.file,
        );
      }

      // Collect parent methods for OVERRIDE / FINAL validation
      const parentMethods = this.collectParentMethods(fb, fbMap);

      // Cannot extend a FINAL FB
      if (fb.extends) {
        const parentFB = fbMap.get(fb.extends.toUpperCase());
        if (parentFB && parentFB.isFinal) {
          this.addError(
            `Cannot extend FINAL ${blockKeyword(parentFB)} '${fb.extends}'.`,
            fb.sourceSpan.startLine,
            fb.sourceSpan.startCol,
            fb.sourceSpan.file,
          );
        }
      }

      // ABSTRACT method in non-abstract FB is an error
      for (const method of fb.methods) {
        if (method.isAbstract && !fb.isAbstract) {
          this.addError(
            `Method '${method.name}' is ABSTRACT but ${blockKeyword(fb)} '${fb.name}' is not ABSTRACT. ` +
              `ABSTRACT methods can only appear in ABSTRACT function blocks and classes.`,
            method.sourceSpan.startLine,
            method.sourceSpan.startCol,
            method.sourceSpan.file,
          );
        }

        // ABSTRACT + FINAL on same method is contradictory
        if (method.isAbstract && method.isFinal) {
          this.addError(
            `Method '${method.name}' in '${fb.name}' cannot be both ABSTRACT and FINAL.`,
            method.sourceSpan.startLine,
            method.sourceSpan.startCol,
            method.sourceSpan.file,
          );
        }

        // OVERRIDE validation
        if (method.isOverride) {
          if (!fb.extends) {
            this.addError(
              `Method '${method.name}' in '${fb.name}' is marked OVERRIDE but '${fb.name}' does not extend any function block.`,
              method.sourceSpan.startLine,
              method.sourceSpan.startCol,
              method.sourceSpan.file,
            );
          } else {
            const parentMethod = parentMethods.get(method.name.toUpperCase());
            if (!parentMethod) {
              this.addError(
                `Method '${method.name}' in '${fb.name}' is marked OVERRIDE but no method '${method.name}' exists in parent '${fb.extends}'.`,
                method.sourceSpan.startLine,
                method.sourceSpan.startCol,
                method.sourceSpan.file,
              );
            } else {
              // Cannot override a FINAL method
              if (parentMethod.isFinal) {
                this.addError(
                  `Cannot override FINAL method '${method.name}' from '${fb.extends}'.`,
                  method.sourceSpan.startLine,
                  method.sourceSpan.startCol,
                  method.sourceSpan.file,
                );
              }
              // Signature must match parent
              this.validateOverrideSignature(
                method,
                parentMethod,
                fb.name,
                fb.extends,
              );
            }
          }
        }
      }

      // IMPLEMENTS contract validation: check all interface methods are provided
      if (fb.implements && !fb.isAbstract) {
        const fbMethodNames = new Set<string>();
        for (const m of fb.methods) {
          fbMethodNames.add(m.name.toUpperCase());
        }
        // Include inherited methods
        for (const name of parentMethods.keys()) {
          fbMethodNames.add(name);
        }

        for (const ifaceName of fb.implements) {
          const requiredMethods = ifaceMap.get(ifaceName.toUpperCase());
          if (requiredMethods) {
            for (const reqMethod of requiredMethods) {
              if (!fbMethodNames.has(reqMethod)) {
                this.addError(
                  `${blockKeyword(fb)} '${fb.name}' implements '${ifaceName}' but does not provide method '${reqMethod}'.`,
                  fb.sourceSpan.startLine,
                  fb.sourceSpan.startCol,
                  fb.sourceSpan.file,
                );
              }
            }
          }
        }
      }
    }
  }

  /**
   * IEC 61131-3 6.6.6 rules for interfaces:
   * - EXTENDS names interfaces only, without recursion, and adds no prototype
   *   a base already has (6.6.6.6.2).
   * - IMPLEMENTS names interfaces only; each implementing method matches its
   *   prototype and is PUBLIC or INTERNAL (6.6.6.4.2 items 2 and 3).
   * - An interface is not an in-out variable (6.6.6.2 b).
   */
  private validateInterfaceRules(ast: CompilationUnit): void {
    // A property prototype of an interface (CODESYS "Object: Property"): no
    // access specifier (an interface's members are PUBLIC, 6.6.6.4.2), GET,
    // SET or both, and no body.
    for (const iface of ast.interfaces) {
      for (const prop of iface.properties) {
        const name = prop.name.toUpperCase();
        const owner = iface.name.toUpperCase();
        const at = prop.sourceSpan;
        if (prop.visibility !== "PUBLIC") {
          this.addError(
            `PROPERTY '${name}' of INTERFACE '${owner}' cannot have an access modifier.`,
            at.startLine,
            at.startCol,
            at.file,
          );
        }
        if (prop.getter === undefined && prop.setter === undefined) {
          this.addError(
            `PROPERTY '${name}' of INTERFACE '${owner}' must declare GET, SET or both.`,
            at.startLine,
            at.startCol,
            at.file,
          );
        }
        if ((prop.getter?.length ?? 0) > 0 || (prop.setter?.length ?? 0) > 0) {
          this.addError(
            `PROPERTY '${name}' of INTERFACE '${owner}' cannot have a body.`,
            at.startLine,
            at.startCol,
            at.file,
          );
        }
      }
    }
    // The unit's own interfaces and those of the libraries it is compiled
    // against: a block may IMPLEMENT or EXTEND a library interface (6.6.6).
    const ifaces = new Map(
      [...(ast.libraryInterfaces ?? []), ...ast.interfaces].map((i) => [
        i.name.toUpperCase(),
        i,
      ]),
    );

    for (const iface of ast.interfaces) {
      const at = iface.sourceSpan;
      for (const base of iface.extends ?? []) {
        if (!ifaces.has(base.toUpperCase()) && this.isKnownType(base)) {
          this.addError(
            `INTERFACE '${iface.name}' can only EXTEND interfaces; '${base}' is not an interface (IEC 61131-3 6.6.6.6)`,
            at.startLine,
            at.startCol,
            at.file,
          );
        }
      }
      if (interfaceExtendsItself(ast, iface.name)) {
        this.addError(
          `INTERFACE '${iface.name}' is its own base interface; recursion is not permitted (IEC 61131-3 6.6.6.6.2)`,
          at.startLine,
          at.startCol,
          at.file,
        );
        continue;
      }
      // 6.6.6.3: a prototype holds inputs, outputs, in-outs and a result only.
      for (const m of iface.methods) {
        for (const block of m.varBlocks) {
          if (
            block.blockType === "VAR_INPUT" ||
            block.blockType === "VAR_OUTPUT" ||
            block.blockType === "VAR_IN_OUT"
          ) {
            continue;
          }
          this.addError(
            `Method prototype '${m.name}' of INTERFACE '${iface.name}' cannot declare ${block.blockType}: ` +
              `a prototype has only VAR_INPUT, VAR_OUTPUT and VAR_IN_OUT (IEC 61131-3 6.6.6.3)`,
            block.sourceSpan.startLine,
            block.sourceSpan.startCol,
            block.sourceSpan.file,
          );
        }
      }
      const inherited = new Map<string, string>();
      for (const base of iface.extends ?? []) {
        for (const p of interfacePrototypes(ast, base)) {
          inherited.set(p.method.name.toUpperCase(), p.owner);
        }
      }
      for (const m of iface.methods) {
        const owner = inherited.get(m.name.toUpperCase());
        if (owner !== undefined) {
          this.addError(
            `INTERFACE '${iface.name}' declares method '${m.name}', already a prototype of its base interface '${owner}' (IEC 61131-3 6.6.6.6.2)`,
            m.sourceSpan.startLine,
            m.sourceSpan.startCol,
            m.sourceSpan.file,
          );
        }
      }
    }

    const fbMap = new Map(
      ast.functionBlocks.map((f) => [f.name.toUpperCase(), f]),
    );
    for (const fb of ast.functionBlocks) {
      for (const name of fb.implements ?? []) {
        if (!ifaces.has(name.toUpperCase())) {
          if (this.isKnownType(name)) {
            this.addError(
              `${blockKeyword(fb)} '${fb.name}' can only IMPLEMENT interfaces; '${name}' is not an interface (IEC 61131-3 6.6.6.4)`,
              fb.sourceSpan.startLine,
              fb.sourceSpan.startCol,
              fb.sourceSpan.file,
            );
          }
          continue;
        }
        const parentMethods = this.collectParentMethods(fb, fbMap);
        for (const proto of interfacePrototypes(ast, name)) {
          const key = proto.method.name.toUpperCase();
          const impl =
            fb.methods.find((m) => m.name.toUpperCase() === key) ??
            parentMethods.get(key);
          if (!impl) continue; // a missing method is reported with IMPLEMENTS
          if (methodSignature(impl) !== methodSignature(proto.method)) {
            this.addError(
              `Method '${impl.name}' of '${fb.name}' does not match its prototype in INTERFACE '${proto.owner}': ` +
                `expected ${methodSignature(proto.method)}, got ${methodSignature(impl)} (IEC 61131-3 6.6.6.4.2)`,
              impl.sourceSpan.startLine,
              impl.sourceSpan.startCol,
              impl.sourceSpan.file,
            );
          }
          if (
            impl.visibility === "PRIVATE" ||
            impl.visibility === "PROTECTED"
          ) {
            this.addError(
              `Method '${impl.name}' of '${fb.name}' implements INTERFACE '${proto.owner}' and must be PUBLIC or INTERNAL (IEC 61131-3 6.6.6.4.2)`,
              impl.sourceSpan.startLine,
              impl.sourceSpan.startCol,
              impl.sourceSpan.file,
            );
          }
        }
        this.checkInterfaceProperties(ast, fb, name, fbMap);
      }
    }

    // 6.6.6.2 b: "Interfaces shall not be used as in-out variables." An array
    // of interface references is an array variable, which the in-out grammar
    // admits (In_Out_Var_Decl: Array_Var_Decl, Array_Conform_Decl).
    const checkInOut = (blocks: VarBlock[]): void => {
      for (const block of blocks) {
        if (block.blockType !== "VAR_IN_OUT") continue;
        for (const decl of block.declarations) {
          if (decl.type.arrayDimensions) continue;
          if (!ifaces.has(decl.type.name.toUpperCase())) continue;
          this.addError(
            `VAR_IN_OUT '${decl.names.join(", ")}' cannot be of interface type '${decl.type.name}': interfaces shall not be used as in-out variables (IEC 61131-3 6.6.6.2); declare it VAR_INPUT`,
            decl.sourceSpan.startLine,
            decl.sourceSpan.startCol,
            decl.sourceSpan.file,
          );
        }
      }
    };
    // Annex A: Global_Var_Decl and External_Decl admit no interface type, so
    // a global holds instances, not references to them.
    const checkGlobal = (blocks: VarBlock[]): void => {
      for (const block of blocks) {
        if (
          block.blockType !== "VAR_GLOBAL" &&
          block.blockType !== "VAR_EXTERNAL"
        ) {
          continue;
        }
        for (const decl of block.declarations) {
          const element = decl.type.arrayDimensions
            ? decl.type.elementTypeName
            : decl.type.name;
          if (element === undefined || !ifaces.has(element.toUpperCase())) {
            continue;
          }
          this.addError(
            `${block.blockType} '${decl.names.join(", ")}' cannot be of interface type '${element}': ` +
              `a global variable holds instances, not interface references (IEC 61131-3 Annex A, Global_Var_Decl)`,
            decl.sourceSpan.startLine,
            decl.sourceSpan.startCol,
            decl.sourceSpan.file,
          );
        }
      }
    };
    checkGlobal(ast.globalVarBlocks);
    for (const config of ast.configurations) checkGlobal(config.varBlocks);
    for (const pou of [
      ...ast.programs,
      ...ast.functions,
      ...ast.functionBlocks,
    ]) {
      checkGlobal(pou.varBlocks);
    }

    for (const pou of [...ast.programs, ...ast.functions]) {
      checkInOut(pou.varBlocks);
    }
    for (const fb of ast.functionBlocks) {
      checkInOut(fb.varBlocks);
      for (const m of fb.methods) checkInOut(m.varBlocks);
    }
    for (const iface of ast.interfaces) {
      for (const m of iface.methods) checkInOut(m.varBlocks);
    }
  }

  /**
   * Collect all methods from the parent chain of a function block.
   * Returns a map of uppercase method name → nearest parent MethodDeclaration.
   */
  private collectParentMethods(
    fb: FunctionBlockDeclaration,
    fbMap: Map<string, FunctionBlockDeclaration>,
  ): Map<string, MethodDeclaration> {
    const methods = new Map<string, MethodDeclaration>();
    let current = fb.extends;
    const visited = new Set<string>(); // prevent infinite loops on circular extends
    while (current) {
      const upper = current.toUpperCase();
      if (visited.has(upper)) break;
      visited.add(upper);
      const parent = fbMap.get(upper);
      if (!parent) break;
      for (const m of parent.methods) {
        const key = m.name.toUpperCase();
        // Only store the nearest parent's version (first encountered wins)
        if (!methods.has(key)) {
          methods.set(key, m);
        }
      }
      current = parent.extends;
    }
    return methods;
  }

  /**
   * Validate that an OVERRIDE method has the same signature as the parent method.
   */
  private validateOverrideSignature(
    method: MethodDeclaration,
    parentMethod: MethodDeclaration,
    fbName: string,
    parentFBName: string,
  ): void {
    // Extract VAR_INPUT parameters from both methods
    const childParams = this.extractMethodParams(method);
    const parentParams = this.extractMethodParams(parentMethod);

    // Compare parameter count and types
    const childSig = childParams.map((p) => p.type).join(", ") || "void";
    const parentSig = parentParams.map((p) => p.type).join(", ") || "void";

    let mismatch = false;
    if (childParams.length !== parentParams.length) {
      mismatch = true;
    } else {
      for (let i = 0; i < childParams.length; i++) {
        if (
          childParams[i]!.type.toUpperCase() !==
          parentParams[i]!.type.toUpperCase()
        ) {
          mismatch = true;
          break;
        }
      }
    }

    // Compare return types
    const childReturn = method.returnType?.name?.toUpperCase() ?? "";
    const parentReturn = parentMethod.returnType?.name?.toUpperCase() ?? "";
    if (childReturn !== parentReturn) {
      mismatch = true;
    }

    if (mismatch) {
      const childRetStr = shownTypeName(method.returnType?.name ?? "void");
      const parentRetStr = shownTypeName(
        parentMethod.returnType?.name ?? "void",
      );
      this.addError(
        `Method '${method.name}' in '${fbName}' has different signature than parent method in '${parentFBName}'. ` +
          `Expected: (${parentSig}) : ${parentRetStr}, got: (${childSig}) : ${childRetStr}.`,
        method.sourceSpan.startLine,
        method.sourceSpan.startCol,
        method.sourceSpan.file,
      );
    }
  }

  /**
   * Extract VAR_INPUT parameter names and types from a method declaration.
   */
  private extractMethodParams(
    method: MethodDeclaration,
  ): Array<{ name: string; type: string }> {
    const params: Array<{ name: string; type: string }> = [];
    for (const block of method.varBlocks) {
      if (block.blockType === "VAR_INPUT") {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            params.push({ name, type: shownTypeName(decl.type.name) });
          }
        }
      }
    }
    return params;
  }

  /**
   * Validate that abstract function blocks are not instantiated directly.
   */
  private validateAbstractInstantiation(ast: CompilationUnit): void {
    // Build set of abstract FB names: the program's and the libraries'
    const abstractFBs = new Map<string, string>();
    for (const fb of ast.functionBlocks) {
      if (fb.isAbstract) {
        abstractFBs.set(fb.name.toUpperCase(), blockKeyword(fb));
      }
    }
    for (const sym of this.symbolTables.globalScope.getAllSymbols()) {
      if (sym.kind === "functionBlock" && sym.declaration.isAbstract) {
        abstractFBs.set(sym.name.toUpperCase(), blockKeyword(sym.declaration));
      }
    }
    if (abstractFBs.size === 0) return;

    // Check variable declarations in programs
    for (const prog of ast.programs) {
      this.checkVarBlocksForAbstractInstantiation(prog.varBlocks, abstractFBs);
    }

    // Check variable declarations in function blocks
    for (const fb of ast.functionBlocks) {
      this.checkVarBlocksForAbstractInstantiation(fb.varBlocks, abstractFBs);
    }

    // Check variable declarations in functions
    for (const func of ast.functions) {
      this.checkVarBlocksForAbstractInstantiation(func.varBlocks, abstractFBs);
    }
  }

  /**
   * Check var blocks for instantiation of abstract FBs.
   */
  private checkVarBlocksForAbstractInstantiation(
    varBlocks: VarBlock[],
    abstractFBs: Map<string, string>,
  ): void {
    for (const block of varBlocks) {
      // An abstract type may be the type of an in-out (IEC 61131-3 6.6.5.8.2):
      // it names the caller's instance of a derived block.
      if (block.blockType === "VAR_IN_OUT") continue;
      for (const decl of block.declarations) {
        // A POINTER TO / REF_TO / REFERENCE TO an abstract block names an
        // instance of a derived one; only an instance is refused.
        const ref = decl.type.referenceKind;
        if (ref !== undefined && ref !== "none") continue;
        const keyword = abstractFBs.get(decl.type.name.toUpperCase());
        if (keyword !== undefined) {
          this.addError(
            `Cannot instantiate ABSTRACT ${keyword} '${decl.type.name}'.`,
            decl.sourceSpan.startLine,
            decl.sourceSpan.startCol,
            decl.sourceSpan.file,
          );
        }
      }
    }
  }

  /**
   * Validate that properties without setters are not written to.
   * Best-effort check for direct `x.Property := value;` assignments.
   */
  private validatePropertyAccess(ast: CompilationUnit): void {
    // Build property info map: "FBNAME.PROPNAME" → { hasSetter }
    const propertyInfo = new Map<string, { hasSetter: boolean }>();
    for (const fb of ast.functionBlocks) {
      for (const prop of fb.properties) {
        const key = `${fb.name.toUpperCase()}.${prop.name.toUpperCase()}`;
        propertyInfo.set(key, { hasSetter: prop.setter !== undefined });
      }
    }
    // A property of an interface, own or inherited, through an interface
    // variable: written only when the interface declares SET.
    for (const iface of [...ast.interfaces, ...(ast.libraryInterfaces ?? [])]) {
      for (const name of interfaceClosure(ast, [iface.name])) {
        for (const prop of findInterface(ast, name)?.properties ?? []) {
          const key = `${iface.name.toUpperCase()}.${prop.name.toUpperCase()}`;
          propertyInfo.set(key, { hasSetter: prop.setter !== undefined });
        }
      }
    }
    if (propertyInfo.size === 0) return;

    // Build a map of variable name (uppercase) → FB type name (uppercase) for each scope
    const checkStatementsInScope = (
      stmts: Statement[],
      varTypeMap: Map<string, string>,
    ) => {
      this.walkStatementsForPropertyWrites(stmts, varTypeMap, propertyInfo);
    };

    // Check programs
    for (const prog of ast.programs) {
      const varTypeMap = this.buildVarTypeMap(prog.varBlocks);
      checkStatementsInScope(prog.body, varTypeMap);
    }

    // Check function blocks (body and method bodies)
    for (const fb of ast.functionBlocks) {
      const varTypeMap = this.blockVarTypeMap(fb, ast);
      checkStatementsInScope(fb.body, varTypeMap);
      for (const method of fb.methods) {
        const methodVarMap = new Map(varTypeMap);
        // Add method-local vars
        for (const [k, v] of this.buildVarTypeMap(method.varBlocks)) {
          methodVarMap.set(k, v);
        }
        checkStatementsInScope(method.body, methodVarMap);
      }
    }

    // Check functions
    for (const func of ast.functions) {
      const varTypeMap = this.buildVarTypeMap(func.varBlocks);
      checkStatementsInScope(func.body, varTypeMap);
    }
  }

  /**
   * Build a map of variable name (uppercase) → type name (uppercase) from var blocks.
   */
  private buildVarTypeMap(varBlocks: VarBlock[]): Map<string, string> {
    const map = new Map<string, string>();
    for (const block of varBlocks) {
      for (const decl of block.declarations) {
        for (const name of decl.names) {
          map.set(name.toUpperCase(), decl.type.name.toUpperCase());
        }
      }
    }
    return map;
  }

  /** The same of a block, with the variables it inherits (IEC 61131-3 6.6.5.5.2 rule 2). */
  private blockVarTypeMap(
    fb: FunctionBlockDeclaration,
    ast: CompilationUnit,
  ): Map<string, string> {
    const map = this.buildVarTypeMap(fb.varBlocks);
    const sym = this.symbolTables.lookupFunctionBlock(fb.name);
    for (const block of sym ? this.fbLineage(sym).slice(1) : []) {
      const own = ast.functionBlocks.includes(block.declaration)
        ? this.buildVarTypeMap(block.declaration.varBlocks)
        : // a library block has its variables in lists, inherited ones included
          [
            block.inputs,
            block.outputs,
            block.inouts,
            block.locals ?? [],
          ].flatMap((list) =>
            list.map((v): [string, string] => [
              v.name.toUpperCase(),
              v.declaration.type.name.toUpperCase(),
            ]),
          );
      for (const [name, type] of own) if (!map.has(name)) map.set(name, type);
    }
    return map;
  }

  /**
   * Walk statements looking for assignments to read-only properties.
   */
  private walkStatementsForPropertyWrites(
    stmts: Statement[],
    varTypeMap: Map<string, string>,
    propertyInfo: Map<string, { hasSetter: boolean }>,
  ): void {
    for (const stmt of stmts) {
      if (stmt.kind === "AssignmentStatement") {
        const target = stmt.target;
        // Check for x.Property := value pattern
        if (
          target.kind === "VariableExpression" &&
          target.fieldAccess.length === 1
        ) {
          const varType = varTypeMap.get(target.name.toUpperCase());
          if (varType) {
            const fieldName = target.fieldAccess[0]!;
            const propKey = `${varType}.${fieldName.toUpperCase()}`;
            const info = propertyInfo.get(propKey);
            if (info && !info.hasSetter) {
              this.addError(
                `Property '${fieldName}' of '${varType}' is read-only (no SET accessor).`,
                stmt.sourceSpan.startLine,
                stmt.sourceSpan.startCol,
                stmt.sourceSpan.file,
              );
            }
          }
        }
      }
      // Recurse into control flow
      this.recurseStatementsForPropertyWrites(stmt, varTypeMap, propertyInfo);
    }
  }

  /**
   * Recurse into control flow statements for property write checks.
   */
  private recurseStatementsForPropertyWrites(
    stmt: Statement,
    varTypeMap: Map<string, string>,
    propertyInfo: Map<string, { hasSetter: boolean }>,
  ): void {
    if (stmt.kind === "IfStatement") {
      const s = stmt as unknown as {
        thenStatements: Statement[];
        elsifClauses: Array<{ statements: Statement[] }>;
        elseStatements: Statement[];
      };
      this.walkStatementsForPropertyWrites(
        s.thenStatements,
        varTypeMap,
        propertyInfo,
      );
      for (const clause of s.elsifClauses) {
        this.walkStatementsForPropertyWrites(
          clause.statements,
          varTypeMap,
          propertyInfo,
        );
      }
      this.walkStatementsForPropertyWrites(
        s.elseStatements,
        varTypeMap,
        propertyInfo,
      );
    } else if (stmt.kind === "ForStatement") {
      const s = stmt as unknown as { body: Statement[] };
      this.walkStatementsForPropertyWrites(s.body, varTypeMap, propertyInfo);
    } else if (stmt.kind === "WhileStatement") {
      const s = stmt as unknown as { body: Statement[] };
      this.walkStatementsForPropertyWrites(s.body, varTypeMap, propertyInfo);
    } else if (stmt.kind === "TryStatement") {
      for (const list of [stmt.body, stmt.handler, stmt.finalizer])
        this.walkStatementsForPropertyWrites(list, varTypeMap, propertyInfo);
    } else if (stmt.kind === "RepeatStatement") {
      const s = stmt as unknown as { body: Statement[] };
      this.walkStatementsForPropertyWrites(s.body, varTypeMap, propertyInfo);
    } else if (stmt.kind === "CaseStatement") {
      const s = stmt as unknown as {
        cases: Array<{ statements: Statement[] }>;
        elseStatements: Statement[];
      };
      for (const c of s.cases) {
        this.walkStatementsForPropertyWrites(
          c.statements,
          varTypeMap,
          propertyInfo,
        );
      }
      this.walkStatementsForPropertyWrites(
        s.elseStatements,
        varTypeMap,
        propertyInfo,
      );
    }
  }

  // =============================================================================
  // Bit Access & ADR Expression Validation
  // =============================================================================

  // IEC_TYPE_BITS removed — use getTypeBits() from type-utils.ts

  /**
   * Validate expressions across all programs, functions, and FBs.
   * Checks std function argument counts, bit access bounds, and ADR l-value targets.
   */
  private validateExpressions(ast: CompilationUnit): void {
    for (const prog of ast.programs) {
      const varTypeMap = this.buildVarTypeMap(prog.varBlocks);
      this.walkStatementsForExpressionValidation(prog.body, varTypeMap, ast);
    }
    for (const func of ast.functions) {
      const varTypeMap = this.buildVarTypeMap(func.varBlocks);
      this.walkStatementsForExpressionValidation(func.body, varTypeMap, ast);
    }
    for (const fb of ast.functionBlocks) {
      const varTypeMap = this.blockVarTypeMap(fb, ast);
      // Inside a block, a bare call of one of its methods (own or inherited)
      // is that method, before a standard function of the name (CODESYS:
      // `Len()` in a block with a method Len).
      this.ownMethodNames = new Set();
      for (
        let cur: FunctionBlockDeclaration | undefined = fb, depth = 0;
        cur !== undefined && depth < 32;
        depth++
      ) {
        for (const m of cur.methods)
          this.ownMethodNames.add(m.name.toUpperCase());
        const base: string | undefined = cur.extends?.toUpperCase();
        cur =
          base === undefined
            ? undefined
            : (ast.functionBlocks.find((f) => f.name.toUpperCase() === base) ??
              ast.libraryFunctionBlocks?.find(
                (f) => f.name.toUpperCase() === base,
              ));
      }
      this.walkStatementsForExpressionValidation(fb.body, varTypeMap, ast);
      for (const method of fb.methods) {
        const methodVarTypeMap = this.buildVarTypeMap(method.varBlocks);
        // Merge FB vars into method scope (method can access FB members)
        for (const [k, v] of varTypeMap) {
          if (!methodVarTypeMap.has(k)) methodVarTypeMap.set(k, v);
        }
        this.walkStatementsForExpressionValidation(
          method.body,
          methodVarTypeMap,
          ast,
        );
      }
      for (const p of fb.properties)
        this.walkStatementsForExpressionValidation(
          [...(p.getter ?? []), ...(p.setter ?? [])],
          varTypeMap,
          ast,
        );
      this.ownMethodNames = undefined;
    }
  }

  /** The method names of the block whose bodies are being validated. */
  private ownMethodNames: Set<string> | undefined;

  /**
   * Walk statements checking expressions for bit access bounds and ADR l-value issues.
   */
  private walkStatementsForExpressionValidation(
    stmts: Statement[],
    varTypeMap: Map<string, string>,
    ast: CompilationUnit,
  ): void {
    for (const stmt of stmts) {
      // Check expressions in assignments
      if (stmt.kind === "AssignmentStatement") {
        this.validateExpression(stmt.target, varTypeMap, ast);
        this.validateExpression(stmt.value, varTypeMap, ast);
      } else if (
        stmt.kind === "RefAssignStatement" ||
        stmt.kind === "AssignmentAttemptStatement"
      ) {
        if (stmt.kind === "RefAssignStatement" && this.isBitPart(stmt.source)) {
          this.addError(
            `REF= cannot refer to a single bit: a bit has no address (CODESYS "Partial variable access")`,
            stmt.source.sourceSpan.startLine,
            stmt.source.sourceSpan.startCol,
            stmt.source.sourceSpan.file,
          );
        }
        this.validateExpression(stmt.target, varTypeMap, ast);
        this.validateExpression(stmt.source, varTypeMap, ast);
      } else if (stmt.kind === "FunctionCallStatement") {
        this.validateExpression(stmt.call, varTypeMap, ast);
      }
      // Recurse into control flow
      this.recurseStatementsForExpressionValidation(stmt, varTypeMap, ast);
    }
  }

  /**
   * Recurse into control flow statements for expression validation.
   */
  private recurseStatementsForExpressionValidation(
    stmt: Statement,
    varTypeMap: Map<string, string>,
    ast: CompilationUnit,
  ): void {
    if (stmt.kind === "IfStatement") {
      this.validateExpression(stmt.condition, varTypeMap, ast);
      this.walkStatementsForExpressionValidation(
        stmt.thenStatements,
        varTypeMap,
        ast,
      );
      for (const clause of stmt.elsifClauses) {
        this.validateExpression(clause.condition, varTypeMap, ast);
        this.walkStatementsForExpressionValidation(
          clause.statements,
          varTypeMap,
          ast,
        );
      }
      this.walkStatementsForExpressionValidation(
        stmt.elseStatements,
        varTypeMap,
        ast,
      );
    } else if (stmt.kind === "ForStatement") {
      this.validateExpression(stmt.start, varTypeMap, ast);
      this.validateExpression(stmt.end, varTypeMap, ast);
      if (stmt.step) this.validateExpression(stmt.step, varTypeMap, ast);
      this.walkStatementsForExpressionValidation(stmt.body, varTypeMap, ast);
    } else if (stmt.kind === "WhileStatement") {
      this.validateExpression(stmt.condition, varTypeMap, ast);
      this.walkStatementsForExpressionValidation(stmt.body, varTypeMap, ast);
    } else if (stmt.kind === "TryStatement") {
      for (const list of [stmt.body, stmt.handler, stmt.finalizer])
        this.walkStatementsForExpressionValidation(list, varTypeMap, ast);
    } else if (stmt.kind === "RepeatStatement") {
      this.walkStatementsForExpressionValidation(stmt.body, varTypeMap, ast);
      this.validateExpression(stmt.condition, varTypeMap, ast);
    } else if (stmt.kind === "CaseStatement") {
      this.validateExpression(stmt.selector, varTypeMap, ast);
      for (const c of stmt.cases) {
        this.walkStatementsForExpressionValidation(
          c.statements,
          varTypeMap,
          ast,
        );
      }
      this.walkStatementsForExpressionValidation(
        stmt.elseStatements,
        varTypeMap,
        ast,
      );
    }
  }

  /**
   * Validate a single expression recursively for std function args, bit access, and ADR issues.
   */
  private validateExpression(
    expr: Expression,
    varTypeMap: Map<string, string>,
    ast: CompilationUnit,
  ): void {
    // Check bit access bounds on variable expressions
    if (expr.kind === "VariableExpression") {
      this.checkBitAccess(expr, varTypeMap, ast, expr.subscripts.length > 0);
      this.checkMemberAccess(expr, varTypeMap);
    }
    if (expr.kind === "FunctionCallExpression") {
      this.checkCalleeMemberAccess(expr, varTypeMap);
    }

    // Validate arguments bound to a generic parameter
    if (expr.kind === "FunctionCallExpression") {
      this.checkGenericArgs(expr, varTypeMap, ast);
    }

    // Validate standard function argument counts and ADR l-value requirement
    if (
      expr.kind === "FunctionCallExpression" &&
      !expr.functionName.includes(".") &&
      this.ownMethodNames?.has(expr.functionName.toUpperCase()) !== true &&
      // an instance named like a standard function is the block
      this.symbolTables.lookupFunctionBlock(
        varTypeMap.get(expr.functionName.toUpperCase()) ?? "",
      ) === undefined
    ) {
      this.checkStdFunctionArgs(expr);
      this.checkVarInfoArg(expr, varTypeMap);
    }

    // Recurse into sub-expressions
    if (expr.kind === "BinaryExpression") {
      this.validateExpression(expr.left, varTypeMap, ast);
      this.validateExpression(expr.right, varTypeMap, ast);
    } else if (expr.kind === "UnaryExpression") {
      this.validateExpression(expr.operand, varTypeMap, ast);
    } else if (expr.kind === "FunctionCallExpression") {
      for (const arg of expr.arguments) {
        this.validateExpression(arg.value, varTypeMap, ast);
      }
    } else if (expr.kind === "MethodCallExpression") {
      this.validateExpression(expr.object, varTypeMap, ast);
      for (const arg of expr.arguments) {
        this.validateExpression(arg.value, varTypeMap, ast);
      }
    } else if (expr.kind === "ParenthesizedExpression") {
      this.validateExpression(expr.expression, varTypeMap, ast);
    } else if (expr.kind === "RefExpression") {
      if (this.isBitPart(expr.operand)) {
        this.addError(
          `REF() cannot take a single bit: a bit has no address (CODESYS "Partial variable access")`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
      }
      this.validateExpression(expr.operand, varTypeMap, ast);
    }
  }

  /** A single bit of a variable (`w.3`, `w.%X3`), which has no address of its own. */
  private isBitPart(expr: Expression): boolean {
    while (expr.kind === "ParenthesizedExpression") expr = expr.expression;
    if (expr.kind !== "VariableExpression") return false;
    if (expr.bitMember) return true; // AT %Xn.b in its structure
    const chain = expr.accessChain;
    const last =
      chain === undefined || chain.length === 0
        ? expr.fieldAccess[expr.fieldAccess.length - 1]
        : chain[chain.length - 1]!.kind === "field"
          ? (chain[chain.length - 1] as { name: string }).name
          : undefined;
    return last !== undefined && parsePartialAccess(last)?.widthBits === 1;
  }

  /**
   * Check if an expression is a valid l-value (can have its address taken).
   */
  private isLValue(expr: Expression): boolean {
    return (
      expr.kind === "VariableExpression" ||
      (expr.kind === "ParenthesizedExpression" &&
        this.isLValue(expr.expression))
    );
  }

  /**
   * Validate standard function argument counts and special constraints (e.g., ADR l-value).
   * Covers all registered std functions and *_TO_* conversion functions.
   *
   * EN and ENO are implicit IEC 61131-3 pins — they gate execution and signal
   * success around the call site, but they are not part of any function's
   * declared signature. Strip them before counting against the registry.
   */
  /**
   * Check arguments passed to a generic parameter. Two rules, both CODESYS's:
   * the argument must be a variable, since the parameter is an address; and
   * its type must be one the declared generic accepts. Concrete parameters are
   * left to C++, but a REAL handed to an ANY_INT still produces valid C++ —
   * a descriptor stamped TYPE_REAL — so this check is the only guard.
   */
  private checkGenericArgs(
    expr: FunctionCallExpression,
    varTypeMap: Map<string, string>,
    ast: CompilationUnit,
  ): void {
    // The callee is an FB instance; its declared type names the FB.
    const instanceType = varTypeMap.get(expr.functionName.toUpperCase());
    if (!instanceType) return;

    const fb = ast.functionBlocks.find(
      (candidate) =>
        candidate.name.toUpperCase() === instanceType.toUpperCase(),
    );
    if (!fb) return;

    // Which of its VAR_INPUTs are generic, and with which family.
    const generics = new Map<string, string>();
    for (const block of fb.varBlocks) {
      if (block.blockType !== "VAR_INPUT") continue;
      for (const decl of block.declarations) {
        if (!isDeclarableGenericType(decl.type.name)) continue;
        for (const name of decl.names) {
          generics.set(name.toUpperCase(), decl.type.name.toUpperCase());
        }
      }
    }
    if (generics.size === 0) return;

    for (const arg of expr.arguments) {
      if (!arg.name) continue;
      const generic = generics.get(arg.name.toUpperCase());
      if (!generic) continue;

      const where = `argument '${arg.name}' of '${fb.name}'`;

      if (arg.value.kind !== "VariableExpression") {
        this.addError(
          `Only a variable may be passed to the generic parameter '${arg.name}' of '${fb.name}' — ` +
            "a literal, a constant or the result of an expression has no address to pass",
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
        continue;
      }

      // The type of the ARGUMENT, not of the variable it starts from:
      // `aTemps[i]` is a VariableExpression carrying subscripts, so a lookup
      // keyed on the name reports the array and refuses the element, which
      // CODESYS admits. The type checker has already walked the chain, so
      // prefer its answer; the map is the fallback for a plain variable.
      const resolved = arg.value.resolvedType;
      const argType =
        resolved?.typeKind === "elementary"
          ? (resolved as ElementaryType).name
          : varTypeMap.get(arg.value.name.toUpperCase());
      if (!argType) continue;

      // A composite is accepted, and the class names the composite: an array
      // arrives as TYPE_ARRAY, a structure TYPE_USERDEF, an enumeration
      // TYPE_ENUM.
      const categories = this.genericCategoriesFor(argType);
      if (!categories) {
        this.addError(
          `Type '${argType}' cannot be passed as ${where}: a generic parameter takes an elementary type, an array, a structure or an enumeration`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
        continue;
      }

      if (!categories.includes(generic)) {
        this.addError(
          `Type '${argType}' cannot be passed as ${where}, declared '${generic}'`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
      }
    }
  }

  /**
   * `__VARINFO(x)` describes a VARIABLE, so the argument has to be one.
   *
   * Checked here, not left to codegen: an argument codegen cannot describe
   * used to reach the generated C++ as a call to a nonexistent function.
   */
  private checkVarInfoArg(
    expr: FunctionCallExpression,
    varTypeMap: Map<string, string>,
  ): void {
    if (expr.functionName.toUpperCase() !== "__VARINFO") return;
    const arg = stripEnEno(expr.arguments)[0]?.value;
    if (!arg) return;

    if (arg.kind !== "VariableExpression") {
      this.addError(
        "Only a variable may be passed to __VARINFO — it describes where a " +
          "variable lives, and a literal or an expression has no storage to describe",
        expr.sourceSpan.startLine,
        expr.sourceSpan.startCol,
        expr.sourceSpan.file,
      );
      return;
    }

    // A descriptor describes another variable; describing the descriptor
    // itself is almost certainly a mistake, and nothing downstream can render
    // one as a TYPE_CLASS.
    const typeName = varTypeMap.get(arg.name.toUpperCase());
    if (typeName === undefined) return;
    if (isAnyDescriptorType(typeName) || isVarInfoType(typeName)) {
      this.addError(
        `'${typeName}' cannot be passed to __VARINFO: it already describes a ` +
          "variable rather than being one",
        expr.sourceSpan.startLine,
        expr.sourceSpan.startCol,
        expr.sourceSpan.file,
      );
    }
  }

  /**
   * CONCAT_DATE, CONCAT_TOD, CONCAT_DT and their long forms (IEC 61131-3
   * Table 36): a constant part outside its range (a month 13, a minute 60,
   * 30 February) is an error, as a result outside the range of its type is.
   * A program that makes the IDE's own code reports this there.
   */
  private checkConcatTimeParts(
    expr: FunctionCallExpression,
    nameUpper: string,
    args: FunctionCallExpression["arguments"],
  ): void {
    const date = ["YEAR", "MONTH", "DAY"];
    const tod = ["HOUR", "MINUTE", "SECOND", "MILLISECOND"];
    const parts: Record<string, string[]> = {
      CONCAT_DATE: date,
      CONCAT_TOD: tod,
      CONCAT_LTOD: tod,
      CONCAT_DT: [...date, ...tod],
      CONCAT_LDT: [...date, ...tod],
    };
    const names = parts[nameUpper];
    if (names === undefined) return;
    const limits: Record<string, [number, number]> = {
      MONTH: [1, 12],
      DAY: [1, 31],
      HOUR: [0, 23],
      MINUTE: [0, 59],
      SECOND: [0, 59],
      MILLISECOND: [0, 999],
    };
    const value = new Map<string, number>();
    names.forEach((name, i) => {
      const arg =
        args.find((a) => a.name?.toUpperCase() === name) ??
        (args[i]?.name === undefined ? args[i] : undefined);
      const v = evalConstantInteger(arg?.value);
      if (arg === undefined || v === undefined) return;
      value.set(name, v);
      const range = limits[name];
      if (range !== undefined && (v < range[0] || v > range[1])) {
        this.addError(
          `${nameUpper}: ${name} ${v} is outside ${range[0]}..${range[1]}`,
          arg.sourceSpan.startLine,
          arg.sourceSpan.startCol,
          arg.sourceSpan.file,
        );
      }
    });
    // a constant date has its month's days: 30 February is not one
    const y = value.get("YEAR");
    const m = value.get("MONTH");
    const d = value.get("DAY");
    if (names[0] !== "YEAR" || d === undefined) return;
    const last =
      y !== undefined && m !== undefined && m >= 1 && m <= 12
        ? new Date(Date.UTC(y, m, 0)).getUTCDate()
        : 31;
    if (d > last && d <= 31) {
      const arg =
        args.find((a) => a.name?.toUpperCase() === "DAY") ?? args[2] ?? expr;
      this.addError(
        `${nameUpper}: DAY ${d} is outside 1..${last} in month ${m} of ${y}`,
        arg.sourceSpan.startLine,
        arg.sourceSpan.startCol,
        arg.sourceSpan.file,
      );
    }
  }

  private checkStdFunctionArgs(expr: FunctionCallExpression): void {
    const nameUpper = expr.functionName.toUpperCase();
    const userArgs = stripEnEno(expr.arguments);
    const argCount = userArgs.length;

    // Look up in std function registry
    const desc = this.stdRegistry.lookup(nameUpper);
    if (desc) {
      if (desc.isVariadic) {
        const minArgs = desc.minArgs ?? desc.params.length;
        if (argCount < minArgs) {
          this.addError(
            `'${nameUpper}' requires at least ${minArgs} argument(s), got ${argCount}`,
            expr.sourceSpan.startLine,
            expr.sourceSpan.startCol,
            expr.sourceSpan.file,
          );
        }
      } else {
        const expected = desc.params.length;
        if (argCount !== expected) {
          this.addError(
            `'${nameUpper}' requires ${expected} argument(s), got ${argCount}`,
            expr.sourceSpan.startLine,
            expr.sourceSpan.startCol,
            expr.sourceSpan.file,
          );
        }
      }
    } else if (this.stdRegistry.resolveConversion(nameUpper)) {
      // *_TO_* conversion functions always take exactly 1 argument
      if (argCount !== 1) {
        this.addError(
          `'${nameUpper}' requires 1 argument, got ${argCount}`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
      }
    } else {
      // Library or user-defined function (not a built-in registry function).
      // Every input WITHOUT an initial value is mandatory; inputs WITH one are
      // optional (the compiler supplies the default). A call that leaves a
      // mandatory input unsupplied — e.g. a graphical block with an
      // unconnected required pin, or hand-written ST missing an argument — is
      // a compile error here, instead of a confusing failure further down
      // (the C++ compiler for library functions, or silent zero-fill for
      // user functions). Function-block invocations resolve to a variable,
      // not a function, so their optional inputs never reach this path.
      const sym = this.symbolTables.globalScope.lookup(nameUpper);
      if (sym?.kind === "function") {
        this.checkRequiredFunctionInputs(expr, sym, userArgs);
      }
    }

    if (desc !== undefined && this.rules.externalCodegen !== true)
      this.checkConcatTimeParts(expr, nameUpper, userArgs);

    // Additional ADR / REF_LINK constraint: argument must be an l-value
    // (you can only take the address of / a reference to a variable).
    if ((nameUpper === "ADR" || nameUpper === "REF_LINK") && argCount > 0) {
      const arg = userArgs[0]!.value;
      if (!this.isLValue(arg)) {
        this.addError(
          `${nameUpper}() requires a variable reference, not an expression`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
      } else if (this.isBitPart(arg)) {
        this.addError(
          `${nameUpper}() cannot take a single bit: a bit has no address (CODESYS "Partial variable access"; BITADR gives a bit's offset)`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
      }
    }

    // EN/ENO type sanity. The codegen wrapper expects EN to evaluate to a
    // boolean and ENO to bind to a boolean l-value; bail early with a clear
    // message rather than letting the C++ compiler explode downstream.
    for (const arg of expr.arguments) {
      if (isEnArgument(arg)) {
        const t = arg.value.resolvedType;
        if (t) {
          const isBool =
            t.typeKind === "elementary" &&
            (t as ElementaryType).name.toUpperCase() === "BOOL";
          if (!isBool) {
            this.addError(
              `'EN' input must be a BOOL expression, got ${describeType(t)}`,
              arg.value.sourceSpan.startLine,
              arg.value.sourceSpan.startCol,
              arg.value.sourceSpan.file,
            );
          }
        }
      } else if (isEnoArgument(arg)) {
        if (arg.blank !== true && !this.isLValue(arg.value)) {
          this.addError(
            "'ENO' output must be bound to a variable",
            arg.value.sourceSpan.startLine,
            arg.value.sourceSpan.startCol,
            arg.value.sourceSpan.file,
          );
        }
      }
    }
  }

  /**
   * Ordered input parameters of a function, each flagged optional when it
   * declares an initial value. Handles both symbol shapes:
   *   - Library functions carry resolved `parameters` (a VariableSymbol per
   *     param; its `initialValue` string marks an optional input).
   *   - User-defined functions carry their VAR_INPUT declarations on
   *     `declaration.varBlocks` (an AST `initialValue` marks an optional one).
   */
  private functionInputParams(
    sym: FunctionSymbol,
  ): Array<{ name: string; optional: boolean }> {
    if (sym.parameters.length > 0) {
      return sym.parameters
        .filter((p) => p.isInput)
        .map((p) => ({
          name: p.name.toUpperCase(),
          optional: p.initialValue !== undefined,
        }));
    }
    const params: Array<{ name: string; optional: boolean }> = [];
    for (const block of sym.declaration.varBlocks) {
      if (block.blockType !== "VAR_INPUT") continue;
      for (const decl of block.declarations) {
        const optional = decl.initialValue !== undefined;
        for (const n of decl.names)
          params.push({ name: n.toUpperCase(), optional });
      }
    }
    return params;
  }

  /**
   * Option A: every input without an initial value is mandatory. Resolve the
   * call's named/positional arguments to parameter slots (mirroring the
   * codegen's argument reordering) and error if any mandatory input is left
   * unsupplied.
   */
  private checkRequiredFunctionInputs(
    expr: FunctionCallExpression,
    sym: FunctionSymbol,
    userArgs: Argument[],
  ): void {
    const inputParams = this.functionInputParams(sym);
    const required = inputParams.filter((p) => !p.optional);
    if (required.length === 0) return;
    // IEC 61131-3 6.6.1.4.2: a formal call may be incomplete
    if (
      this.rules.incompleteCalls &&
      userArgs.every((a) => a.isOutput || a.name !== undefined)
    ) {
      return;
    }

    // Slots claimed by name; remaining positional args fill the rest in order.
    const satisfied = new Set<string>();
    const positional: Argument[] = [];
    for (const arg of userArgs) {
      if (arg.isOutput) continue; // `=> var` outputs don't fill inputs
      if (arg.name !== undefined) satisfied.add(arg.name.toUpperCase());
      else positional.push(arg);
    }
    let pi = 0;
    for (const p of inputParams) {
      if (pi >= positional.length) break;
      if (satisfied.has(p.name)) continue;
      satisfied.add(p.name);
      pi++;
    }

    const missing = required
      .filter((p) => !satisfied.has(p.name))
      .map((p) => p.name);
    if (missing.length > 0) {
      this.addError(
        `'${expr.functionName.toUpperCase()}' is missing required input${
          missing.length > 1 ? "s" : ""
        }: ${missing.join(", ")}`,
        expr.sourceSpan.startLine,
        expr.sourceSpan.startCol,
        expr.sourceSpan.file,
      );
    }
  }

  /** Descriptor members beyond the three a generic pin carries elsewhere. */
  private static readonly EXTENDED_DESCRIPTOR_FIELDS = new Set([
    "DICOUNT",
    "DISTRIDE",
    "ELEMCLASS",
  ]);

  /**
   * Accepted, and reported: these members are an extension, so a POU reading
   * one does not port to a toolchain that carries only the first three.
   */
  private checkGenericDescriptorField(
    expr: {
      name: string;
      fieldAccess: string[];
      sourceSpan: { startLine: number; startCol: number; file?: string };
    },
    varTypeMap: Map<string, string>,
  ): void {
    const typeName = varTypeMap.get(expr.name.toUpperCase());
    if (!typeName) return;
    if (!isDeclarableGenericType(typeName) && !isAnyDescriptorType(typeName))
      return;

    for (const field of expr.fieldAccess) {
      const upper = field.toUpperCase();
      if (!SemanticAnalyzer.EXTENDED_DESCRIPTOR_FIELDS.has(upper)) continue;
      this.addWarning(
        `${upper} is an extension to the generic descriptor — the portable members are ` +
          `TYPECLASS, PVALUE and DISIZE`,
        expr.sourceSpan.startLine,
        expr.sourceSpan.startCol,
        expr.sourceSpan.file,
      );
      return;
    }
  }

  /**
   * Every element named in an access path is a member of the type it is
   * applied to. IEC 61131-3 §6.4.4.6.1: an element of a structured variable is
   * named by "two or more identifiers or array accesses separated by single
   * periods", the later identifiers naming "the sequence of element names" of
   * the data structure; §6.6.3.4, Table 41 features 6a and 7: an instance's
   * inputs and outputs are reached as `FB_Instance.Input` / `.Output`. A name
   * the type does not declare names nothing — without this, `s.nosuch := TRUE`
   * compiled and only the C++ compiler rejected it, with no ST location.
   *
   * Applied to reads and writes alike: every expression and assignment target
   * goes through validateExpression. The path is walked step by step — fields,
   * array elements and dereferences, nested to any depth — and only a type
   * whose whole member list is known here is judged; anything else (an
   * elementary type, a generic, an interface, a library function block, whose
   * manifest omits inherited members, methods and properties) ends the walk
   * without a verdict.
   */
  private checkMemberAccess(
    expr: VariableExpression,
    varTypeMap: Map<string, string>,
  ): void {
    let steps: readonly AccessStep[];
    if (expr.accessChain && expr.accessChain.length > 0) {
      steps = expr.accessChain;
    } else if (expr.subscripts.length === 0) {
      steps = expr.fieldAccess.map((name) => ({ kind: "field", name }));
    } else {
      return; // legacy shape: field / subscript interleaving unknown
    }
    if (!steps.some((step) => step.kind === "field")) return;
    const root = this.pathRoot(expr.name, steps, varTypeMap, expr.sourceSpan);
    if (root === undefined) return;
    this.checkMemberPath(root.type, root.steps, expr.sourceSpan);
  }

  /**
   * The same rule for the instance a call names — `cell.timer(...)`,
   * `pumps[2].valve(...)` — the access paths resolveCallee follows. A trailing
   * field may name a method of the instance before it, so only the steps up to
   * the called instance are judged here; the named-argument check reports a
   * callee that is not a block.
   */
  private checkCalleeMemberAccess(
    expr: FunctionCallExpression,
    varTypeMap: Map<string, string>,
  ): void {
    let baseName: string;
    let steps: AccessStep[];
    if (expr.instance?.kind === "VariableExpression") {
      baseName = expr.instance.name;
      steps = [...(expr.instance.accessChain ?? [])];
      if (steps.length === 0 && expr.instance.fieldAccess.length > 0) {
        if (expr.instance.subscripts.length > 0) return;
        steps = expr.instance.fieldAccess.map((name) => ({
          kind: "field",
          name,
        }));
      }
    } else if (expr.instance) {
      return;
    } else {
      const [head, ...fields] = expr.functionName.split(".");
      baseName = head!;
      steps = fields.map((name) => ({ kind: "field", name }));
    }
    const root = this.pathRoot(baseName, steps, varTypeMap, expr.sourceSpan);
    if (root === undefined) return;
    const base = root.type;
    steps = [...root.steps];
    const last = steps[steps.length - 1];
    if (last?.kind === "field") {
      const owner = this.checkMemberPath(
        base,
        steps.slice(0, -1),
        expr.sourceSpan,
      );
      if (owner === undefined) return;
      // The called element itself: a member instance, or a method.
      const fb = this.symbolTables.lookupFunctionBlock(owner);
      const wanted = last.name.toUpperCase();
      const isMethod = (fb === undefined ? [] : this.fbChain(fb)).some(
        (block) =>
          block.declaration.methods.some(
            (m) => m.name.toUpperCase() === wanted,
          ),
      );
      if (!isMethod) this.checkMemberPath(owner, [last], expr.sourceSpan);
      return;
    }
    if (!steps.some((step) => step.kind === "field")) return;
    this.checkMemberPath(base, steps, expr.sourceSpan);
  }

  /** Where a path starts: the type of its first name, a program's (`Prg.fb.x`) that of the variable after it. */
  private pathRoot(
    name: string,
    steps: readonly AccessStep[],
    varTypeMap: Map<string, string>,
    span: { startLine: number; startCol: number; file?: string },
  ): { type: string; steps: readonly AccessStep[] } | undefined {
    const type = this.declaredTypeOfName(name, varTypeMap);
    if (type !== undefined) return { type, steps };
    const program = this.symbolTables.globalScope.lookup(name);
    const first = steps[0];
    if (program?.kind !== "program" || first?.kind !== "field") return;
    const wanted = first.name.toUpperCase();
    const declared = this.buildVarTypeMap(program.declaration.varBlocks);
    const member = declared.get(wanted);
    if (member !== undefined) return { type: member, steps: steps.slice(1) };
    const own = this.symbolTables.lookupFunctionBlock(name)?.declaration;
    if (
      [...(own?.methods ?? []), ...(own?.properties ?? [])].some(
        (m) => m.name.toUpperCase() === wanted,
      )
    )
      return { type: name.toUpperCase(), steps };
    if (declared.size > 0)
      this.addError(
        `'${first.name}' is not a variable of program '${program.name}'`,
        span.startLine,
        span.startCol,
        span.file,
      );
    return;
  }

  /** A name's declared type: the POU's own declaration, else a global's. */
  private declaredTypeOfName(
    name: string,
    varTypeMap: Map<string, string>,
  ): string | undefined {
    const local = varTypeMap.get(name.toUpperCase());
    if (local !== undefined) return local;
    const sym = this.symbolTables.globalScope.lookup(name);
    return sym?.kind === "variable" ? sym.declaration?.type?.name : undefined;
  }

  /**
   * Walk `steps` from `typeName`, reporting the first field that the type it
   * is applied to does not declare. A type whose member list is not fully
   * known (a library block) gives no verdict, but a member it does list is
   * still followed, so `lib_fb.out.nosuch` is judged against `out`'s type.
   * Returns the type reached, or undefined once a step leads somewhere that
   * cannot be resolved (or after an error, so one bad path is reported once).
   */
  private checkMemberPath(
    typeName: string,
    steps: readonly AccessStep[],
    span: { startLine: number; startCol: number; file?: string },
  ): string | undefined {
    let current: string | undefined = typeName;
    for (const step of steps) {
      if (current === undefined) return undefined;
      if (step.kind === "dereference") continue;
      if (step.kind === "subscript") {
        current = this.elementTypeOf(current);
        continue;
      }
      // A partial access (`w.3`, `w.%B1`) is checked by checkBitAccess.
      if (parsePartialAccess(step.name)) return undefined;
      const owner = this.declaredMembersOf(current);
      const member = step.name.toUpperCase();
      if (
        (member === "EN" || member === "ENO") &&
        this.symbolTables.lookupFunctionBlock(current) !== undefined
      ) {
        // IEC 61131-3 6.6.1.5, rules 5 to 7: EN is set only as an actual
        // value in a call, ENO transferred to a variable only in a call and
        // set only inside its own POU.
        this.addError(
          member === "EN"
            ? `'${step.name}' of an instance is set only in its call, as '${step.name} := ...' (IEC 61131-3 6.6.1.5, rule 5)`
            : `'${step.name}' of an instance is read only in its call, as '${step.name} => variable', and set only inside its POU (IEC 61131-3 6.6.1.5, rules 6 and 7)`,
          span.startLine,
          span.startCol,
          span.file,
        );
        return undefined;
      }
      if (owner !== undefined && !owner.members.has(member)) {
        this.addError(
          `'${step.name}' is not a member of ${owner.what}`,
          span.startLine,
          span.startCol,
          span.file,
        );
        return undefined;
      }
      if (owner?.methods?.has(member) === true) {
        // IEC 61131-3 6.6.5.4.7: "The usage of a method output independent
        // of the method call shall be treated as an error" (VALUE:= CT.UP;);
        // a method keeps no result or outputs from one call to the next.
        this.addError(
          `'${step.name}' is a method of ${owner.what}: it is called, ${step.name}(...); a method keeps no result or outputs between calls (IEC 61131-3 6.6.5.4.7)`,
          span.startLine,
          span.startCol,
          span.file,
        );
        return undefined;
      }
      current = this.memberTypeOf(current, step.name);
    }
    return current;
  }

  /**
   * Every member a structure or function block type declares — or undefined
   * when that list is not fully known here, so nothing is reported against it.
   *
   * A structure's elements come from its declaration, local or from a library
   * manifest that exports its fields. A user function block's members are its
   * variables of every section, its methods and properties, those of the
   * blocks it extends, and the implicit EN / ENO (IEC 61131-3 §6.6.3.2, Table
   * 40 note 9). A library block's come from its manifest (ABI 5 lists its
   * pins and VAR members, its own methods and properties).
   */
  private declaredMembersOf(
    typeName: string,
  ): { what: string; members: Set<string>; methods?: Set<string> } | undefined {
    const { name, definition } = this.typeDefinitionOf(typeName);
    if (definition?.kind === "StructDefinition") {
      const members = new Set<string>();
      for (const field of definition.fields) {
        for (const n of field.names) members.add(n.toUpperCase());
      }
      const declared =
        this.symbolTables.lookupType(name)?.declaration?.declaredName ?? name;
      return { what: `structure type ${declared}`, members };
    }
    if (definition !== undefined) return undefined;
    const fb = this.symbolTables.lookupFunctionBlock(name);
    if (fb === undefined) return undefined;
    const members = new Set<string>(["EN", "ENO"]);
    const methods = new Set<string>();
    const lineage = this.fbChain(fb);
    const top = lineage[lineage.length - 1]!;
    const parent = top.declaration.extends;
    if (parent !== undefined && parent !== "") return undefined; // unknown base
    for (const block of lineage) {
      for (const varBlock of block.declaration.varBlocks) {
        for (const decl of varBlock.declarations) {
          for (const n of decl.names) members.add(n.toUpperCase());
        }
      }
      for (const v of [
        ...block.inputs,
        ...block.outputs,
        ...block.inouts,
        ...block.locals,
      ]) {
        members.add(v.name.toUpperCase());
      }
      for (const m of block.declaration.methods) {
        members.add(m.name.toUpperCase());
        methods.add(m.name.toUpperCase());
      }
      for (const p of block.declaration.properties) {
        members.add(p.name.toUpperCase());
      }
    }
    return {
      what: `${fb.declaration.isClass === true ? "class" : "function block"} type ${fb.name}`,
      members,
      methods,
    };
  }

  /**
   * Check bit access bounds on a variable expression.
   * Detects patterns like `var.31` where 31 exceeds the bit width of var's type.
   */
  private checkBitAccess(
    expr: {
      name: string;
      fieldAccess: string[];
      accessChain?: AccessStep[];
      sourceSpan: { startLine: number; startCol: number; file?: string };
    },
    varTypeMap: Map<string, string>,
    ast: CompilationUnit,
    hasSubscripts: boolean,
  ): void {
    if (expr.fieldAccess.length === 0) return;

    this.checkGenericDescriptorField(expr, varTypeMap);

    // Find the first partial access — a bare bit index (`var.31`) or a sized
    // part (`var.%B3`).
    for (let i = 0; i < expr.fieldAccess.length; i++) {
      const field = expr.fieldAccess[i]!;
      const part = parsePartialAccess(field);
      if (!part) continue;

      // Resolve the type of the field chain up to (but not including) the bit index
      let typeName = varTypeMap.get(expr.name.toUpperCase());
      if (!typeName) return;

      // The path as written, its subscripts in their places (`s.b[1].7`)
      if (expr.accessChain?.length) {
        let fields = 0,
          type: string | undefined = typeName;
        for (const [k, step] of expr.accessChain.entries()) {
          if (step.kind === "field") {
            if (fields++ === i) break;
            type =
              parsePartialAccess(step.name)?.resultType ??
              resolveFieldType(type, step.name, ast);
          } else if (step.kind === "subscript") {
            const element = resolveArrayElementType(type, ast);
            // `m[i][j]` of a two-dimensional array is `m[i, j]`
            if (element || expr.accessChain[k - 1]?.kind !== "subscript")
              type = element;
          }
          if (!type) return;
        }
        typeName = type;
      } else if (i === 0 && hasSubscripts) {
        // If the variable has subscripts (array indexing), resolve to the element type
        const elemType = resolveArrayElementType(typeName, ast);
        if (elemType) {
          typeName = elemType;
        } else {
          return; // Can't resolve element type — skip validation
        }
      }

      // Walk intermediate fields to resolve the type
      for (let j = 0; j < i && !expr.accessChain?.length; j++) {
        const intermediateField = expr.fieldAccess[j]!;
        // An earlier partial access: a part of it is taken of its type
        // (`d.%W1.%B1`, CODESYS "Partial variable access").
        const earlier = parsePartialAccess(intermediateField);
        typeName = earlier
          ? earlier.resultType
          : resolveFieldType(typeName, intermediateField, ast);
        if (!typeName) return;
      }

      const typeUpper = typeName.toUpperCase();
      const bits = getBitAccessWidth(typeUpper);
      if (bits === undefined) {
        // Type doesn't support partial access (REAL, STRING, user-defined, …).
        this.addError(
          `${partLabel(part)} access is not valid on type ${typeName}`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
        return;
      }

      // A part exists only where it is strictly narrower than the variable: a
      // WORD has bytes and bits but no double words. A part as wide as the
      // variable is the variable (CODESYS "Partial variable access": %B0 of a
      // BYTE, %L0 of an LWORD); a BOOL has no parts. The count of parts
      // follows from the widths.
      const parts = Math.floor(bits / part.widthBits);
      if (parts < 1 || typeUpper === "BOOL") {
        this.addError(
          `${partLabel(part)} access is not valid on type ${typeName}, which is ${bits} bits wide`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
        return;
      }
      if (part.index >= parts) {
        this.addError(
          `${partLabel(part)} index ${part.index} is out of range for type ${typeName} (0..${parts - 1})`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
        return;
      }

      // Well formed, but on an integer rather than a bit-field type: accepted,
      // and reported. After the bounds checks, so a malformed access gets one
      // clear error rather than an error and an aside.
      if (!isStandardPartialAccessType(typeUpper) && !/^\d+$/.test(field)) {
        this.addWarning(
          `Partial access on type ${typeName} is an extension — the standard set is BYTE, WORD, DWORD and LWORD`,
          expr.sourceSpan.startLine,
          expr.sourceSpan.startCol,
          expr.sourceSpan.file,
        );
      }
      // A part of this part is checked in the next turn.
    }
  }

  /**
   * A bit numbered by a constant (CODESYS "Bit access in variables": `xFlag := wVar.gc_ENABLE;`): the member of an
   * integer or bit-string variable that names no member but an integer constant in scope is the bit with that
   * number. Written into the access as the number, so the checks and both back ends see an ordinary `w.2`.
   * A part of a part (CODESYS "Partial variable access": `d.%W1.%B1`) is likewise written as the one part it is.
   */
  private bindConstantBitIndices(ast: CompilationUnit): void {
    const globals = new Map<string, Expression>();
    for (const block of [
      ...ast.globalVarBlocks,
      ...ast.configurations.flatMap((c) => c.varBlocks),
      // VAR_GLOBAL within a PROGRAM (Table 47, 8a 8b)
      ...ast.programs.flatMap((p) => p.varBlocks),
    ]) {
      if (!block.isConstant) continue;
      for (const d of block.declarations)
        if (d.initialValue)
          for (const n of d.names) globals.set(n.toUpperCase(), d.initialValue);
    }
    const bind = (blocks: VarBlock[], roots: ASTNode[]): void => {
      // A local declaration hides a global constant of the name; a local constant replaces it.
      const constants = new Map(globals);
      for (const block of blocks)
        for (const d of block.declarations)
          for (const n of d.names) {
            if (block.isConstant && d.initialValue)
              constants.set(n.toUpperCase(), d.initialValue);
            else constants.delete(n.toUpperCase());
          }
      const varTypeMap = this.buildVarTypeMap(blocks);
      for (const root of roots)
        walkAST(root, (node) => {
          if (node.kind !== "VariableExpression") return;
          const expr = node as VariableExpression;
          if (expr.fieldAccess.length === 0) return;
          let typeName = varTypeMap.get(expr.name.toUpperCase());
          const chain = expr.accessChain ?? [];
          let fieldNo = 0;
          for (let i = 0; i < chain.length && typeName; i++) {
            const step = chain[i]!;
            if (step.kind === "dereference") return;
            if (step.kind === "subscript") {
              typeName = resolveArrayElementType(typeName, ast);
              continue;
            }
            const part = parsePartialAccess(step.name);
            if (part) {
              // A part of this part (CODESYS `d.%W1.%B1`) is one part of the
              // variable: written as that part, so both back ends take a single
              // part. One that does not fit the outer part is left for
              // checkBitAccess to report against the outer part's type.
              const next = chain[i + 1];
              const inner =
                next?.kind === "field"
                  ? parsePartialAccess(next.name)
                  : undefined;
              if (
                inner &&
                inner.widthBits <= part.widthBits &&
                (inner.index + 1) * inner.widthBits <= part.widthBits
              ) {
                const index =
                  (part.index * part.widthBits) / inner.widthBits + inner.index;
                const letter = {
                  BOOL: "X",
                  BYTE: "B",
                  WORD: "W",
                  DWORD: "D",
                  LWORD: "L",
                }[inner.resultType];
                step.name = `%${letter}${index}`;
                chain.splice(i + 1, 1);
                expr.fieldAccess.splice(fieldNo, 2, step.name);
                i--;
                continue;
              }
              return;
            }
            const width = getBitAccessWidth(typeName);
            const upper = step.name.toUpperCase();
            if (width !== undefined && width > 1 && constants.has(upper)) {
              const index = evalConstantInteger(
                constants.get(upper),
                constants,
              );
              if (index === undefined || index < 0) return;
              step.name = String(index);
              expr.fieldAccess[fieldNo] = String(index);
              return;
            }
            if (ELEMENTARY_TYPES[typeName.toUpperCase()] !== undefined) {
              this.addError(
                `'${step.name}' is not a member of ${typeName}: a value of an elementary type has no members, and a bit of it is numbered by a literal or a constant (${expr.name}.3, ${expr.name}.%X3)`,
                expr.sourceSpan.startLine,
                expr.sourceSpan.startCol,
                expr.sourceSpan.file,
              );
              return;
            }
            typeName = resolveFieldType(typeName, step.name, ast);
            fieldNo++;
          }
        });
    };
    for (const prog of ast.programs) bind(prog.varBlocks, prog.body);
    for (const func of ast.functions) bind(func.varBlocks, func.body);
    for (const fb of ast.functionBlocks) {
      bind(fb.varBlocks, fb.body);
      for (const m of fb.methods)
        bind([...fb.varBlocks, ...m.varBlocks], m.body);
    }
  }

  // resolveStructFieldType and resolveArrayElementType removed
  // — use resolveFieldType() and resolveArrayElementType() from type-utils.ts

  // =============================================================================
  // Undefined Type Validation
  // =============================================================================

  /**
   * Check if a type name is known (registered in symbol tables or a synthetic internal type).
   */
  private isKnownType(name: string): boolean {
    const upper = name.toUpperCase();
    // Whitelist synthetic internal types
    if (upper.startsWith("__VLA_") || upper.startsWith("__INLINE_ARRAY_")) {
      return true;
    }
    if (this.testTypeNames.has(upper)) return true;
    const sym = this.symbolTables.globalScope.lookup(upper);
    if (!sym) return false;
    return (
      sym.kind === "type" ||
      sym.kind === "functionBlock" ||
      sym.kind === "program"
    );
  }

  /** REFERENCE TO is an alias with no storage of its own, so it cannot be stacked with other levels. */
  private validateReferenceLevels(
    typeRef: TypeReference,
    context: string,
  ): void {
    const stacked = [
      typeRef.referenceChain,
      typeRef.elementReferenceChain,
    ].some(
      (chain) =>
        chain !== undefined &&
        chain.length > 1 &&
        chain.includes("reference_to"),
    );
    if (!stacked) return;
    this.addError(
      `REFERENCE TO cannot be combined with other reference levels${context ? " in " + context : ""}`,
      typeRef.sourceSpan.startLine,
      typeRef.sourceSpan.startCol,
      typeRef.sourceSpan.file,
    );
  }

  /**
   * Validate a single TypeReference node. Reports an error if the referenced type is unknown.
   */
  private validateSingleTypeReference(
    typeRef: TypeReference,
    context: string,
    genericsPermitted = false,
  ): void {
    this.validateReferenceLevels(typeRef, context);

    // Skip empty or VOID type names
    if (!typeRef.name || typeRef.name.toUpperCase() === "VOID") return;

    // For arrays, validate the element type instead. A variable-length array
    // (`ARRAY [*] OF T`) names T only inside its synthetic `__VLA_<n>D_T`
    // name, which isKnownType whitelists, so T is taken out of it here: an
    // unknown T is otherwise an error only g++ reports (IEC 61131-3 6.4.4.1:
    // a variable's type is an elementary or a declared one).
    const nameToCheck =
      typeRef.elementTypeName ??
      arrayElementTypeName(typeRef.name) ??
      typeRef.name;

    if (!this.isKnownType(nameToCheck)) {
      this.addError(
        `Undefined type '${nameToCheck}'${context ? " in " + context : ""}` +
          (nameToCheck.toUpperCase() === "BIT"
            ? ": CODESYS's BIT, one bit of a byte, is not supported; use BOOL, or the bits of a BYTE (b.0)"
            : ""),
        typeRef.sourceSpan.startLine,
        typeRef.sourceSpan.startCol,
        typeRef.sourceSpan.file,
      );
      return;
    }

    // a program is no type (its one instance is its name): the modbee output
    // has no other, nor has either of one with methods
    const upper = nameToCheck.toUpperCase();
    if (
      !this.testTypeNames.has(upper) &&
      this.symbolTables.globalScope.lookup(upper)?.kind === "program" &&
      (this.rules.programsByName === true ||
        this.symbolTables.programMembers.has(upper))
    ) {
      this.addError(
        `'${nameToCheck}' is a PROGRAM, not a type: it is called and read by its name, or make it a FUNCTION_BLOCK`,
        typeRef.sourceSpan.startLine,
        typeRef.sourceSpan.startCol,
        typeRef.sourceSpan.file,
      );
      return;
    }

    // A generic names a family rather than a layout, so it can only be a
    // parameter the caller supplies a concrete argument for. `permitted`
    // defaults false and VAR_INPUT opts in. `ARRAY [*] OF ANY` cannot be
    // written at all: a variable-length array is VAR_IN_OUT only, a generic
    // VAR_INPUT only.
    if (isDeclarableGenericType(nameToCheck)) {
      const asArrayElement = typeRef.elementTypeName !== undefined;
      if (!genericsPermitted || asArrayElement) {
        this.addError(
          `Generic type '${nameToCheck.toUpperCase()}'${context ? " in " + context : ""} — ` +
            "a generic type may only be declared on a VAR_INPUT of a FUNCTION, FUNCTION_BLOCK or METHOD, " +
            "and not as an array element",
          typeRef.sourceSpan.startLine,
          typeRef.sourceSpan.startCol,
          typeRef.sourceSpan.file,
        );
      }
    }
  }

  /**
   * Validate all type references in the AST.
   * Walks variable declarations, return types, EXTENDS/IMPLEMENTS clauses,
   * method parameters, properties, global var blocks, and type definitions.
   */
  private validateTypeReferences(ast: CompilationUnit): void {
    // Helper to validate var blocks
    const validateVarBlocks = (
      varBlocks: VarBlock[],
      context: string,
      // CODESYS declares generics on FUNCTION, FUNCTION_BLOCK and METHOD, and
      // nowhere else. A PROGRAM is not in that list, so it does not opt in.
      genericsAllowedHere = false,
    ) => {
      for (const block of varBlocks) {
        for (const decl of block.declarations) {
          this.validateSingleTypeReference(
            decl.type,
            context,
            genericsAllowedHere && block.blockType === "VAR_INPUT",
          );
        }
      }
    };

    // Programs
    for (const prog of ast.programs) {
      validateVarBlocks(prog.varBlocks, `PROGRAM '${prog.name}'`);
    }

    // Functions — var blocks + return type
    for (const func of ast.functions) {
      validateVarBlocks(func.varBlocks, `FUNCTION '${func.name}'`, true);
      this.validateSingleTypeReference(
        func.returnType,
        `FUNCTION '${func.name}' return type`,
      );
    }

    // Function blocks — var blocks, methods, properties, EXTENDS, IMPLEMENTS
    for (const fb of ast.functionBlocks) {
      validateVarBlocks(fb.varBlocks, `${blockKeyword(fb)} '${fb.name}'`, true);

      // EXTENDS clause
      if (fb.extends) {
        if (!this.isKnownType(fb.extends)) {
          this.addError(
            `Undefined type '${fb.extends}' in EXTENDS clause of ${blockKeyword(fb)} '${fb.name}'`,
            fb.sourceSpan.startLine,
            fb.sourceSpan.startCol,
            fb.sourceSpan.file,
          );
        }
      }

      // IMPLEMENTS clause
      if (fb.implements) {
        for (const ifaceName of fb.implements) {
          if (!this.isKnownType(ifaceName)) {
            this.addError(
              `Undefined type '${ifaceName}' in IMPLEMENTS clause of ${blockKeyword(fb)} '${fb.name}'`,
              fb.sourceSpan.startLine,
              fb.sourceSpan.startCol,
              fb.sourceSpan.file,
            );
          }
        }
      }

      // Methods — return type + var blocks (parameters)
      for (const method of fb.methods) {
        if (method.returnType) {
          this.validateSingleTypeReference(
            method.returnType,
            `METHOD '${method.name}' of '${fb.name}' return type`,
          );
        }
        validateVarBlocks(
          method.varBlocks,
          `METHOD '${method.name}' of '${fb.name}'`,
          true,
        );
      }

      // Properties
      for (const prop of fb.properties) {
        this.validateSingleTypeReference(
          prop.type,
          `PROPERTY '${prop.name}' of '${fb.name}'`,
        );
      }
    }

    // Interfaces — methods (return type + parameters), EXTENDS
    for (const iface of ast.interfaces) {
      if (iface.extends) {
        for (const baseName of iface.extends) {
          if (!this.isKnownType(baseName)) {
            this.addError(
              `Undefined type '${baseName}' in EXTENDS clause of INTERFACE '${iface.name}'`,
              iface.sourceSpan.startLine,
              iface.sourceSpan.startCol,
              iface.sourceSpan.file,
            );
          }
        }
      }
      for (const method of iface.methods) {
        if (method.returnType) {
          this.validateSingleTypeReference(
            method.returnType,
            `METHOD '${method.name}' of INTERFACE '${iface.name}' return type`,
          );
        }
        // An interface method is a METHOD, which is one of the three scopes
        // CODESYS names. Refusing it here would make a generic method
        // undeclarable in an interface while the function block implementing
        // it declared one happily — so the pair could never be written.
        validateVarBlocks(
          method.varBlocks,
          `METHOD '${method.name}' of INTERFACE '${iface.name}'`,
          true,
        );
      }
      for (const prop of iface.properties ?? []) {
        this.validateSingleTypeReference(
          prop.type,
          `PROPERTY '${prop.name}' of INTERFACE '${iface.name}'`,
        );
      }
    }

    // Global var blocks
    for (const block of ast.globalVarBlocks) {
      for (const decl of block.declarations) {
        this.validateSingleTypeReference(decl.type, "VAR_GLOBAL");
      }
    }

    // Type definitions (struct fields, array element types, subrange base types, etc.)
    for (const typeDecl of ast.types) {
      this.validateTypeDefinitionReferences(typeDecl.name, typeDecl.definition);
    }
  }

  /**
   * A data type with named values (IEC 61131-3 Ed.3 6.4.4.3): its base is an
   * integer or bit-string type and every value is in the base's range. An
   * enumeration without a base keeps its values in INT, its storage. Values
   * that are not literals are left to the C++ compiler.
   */
  private validateEnumValues(typeName: string, def: EnumDefinition): void {
    const baseRef = def.baseType;
    const base = baseRef?.name.toUpperCase();
    if (baseRef && base !== undefined && !NAMED_VALUES_BASE_TYPES.has(base)) {
      this.addError(
        `The base type of '${typeName}' must be an integer or bit-string type, not ${base}: its named values are integers`,
        baseRef.sourceSpan.startLine,
        baseRef.sourceSpan.startCol,
        baseRef.sourceSpan.file,
      );
      return;
    }
    const range = NAMED_VALUES_RANGE[base ?? "INT"];
    if (range === undefined) return;
    let next: number | undefined = 0;
    for (const member of def.members) {
      const explicit =
        member.value !== undefined ? evalIntConst(member.value) : undefined;
      const value: number | undefined =
        member.value !== undefined ? explicit : next;
      if (value !== undefined && (value < range[0] || value > range[1])) {
        this.addError(
          `'${member.name}' := ${value} is out of range for ${base ?? "INT"} (${range[0]}..${range[1]})`,
          member.sourceSpan.startLine,
          member.sourceSpan.startCol,
          member.sourceSpan.file,
        );
      }
      next = value !== undefined ? value + 1 : undefined;
    }
  }

  /**
   * Validate type references within a type definition (struct fields, array elements, etc.).
   */
  private validateTypeDefinitionReferences(
    typeName: string,
    def: TypeDefinition,
  ): void {
    switch (def.kind) {
      case "StructDefinition":
        for (const field of def.fields) {
          this.validateSingleTypeReference(field.type, `STRUCT '${typeName}'`);
        }
        break;
      case "ArrayDefinition":
        this.validateSingleTypeReference(
          def.elementType,
          `ARRAY type '${typeName}'`,
        );
        break;
      case "SubrangeDefinition":
        this.validateSingleTypeReference(
          def.baseType,
          `subrange type '${typeName}'`,
        );
        if (
          /^(L?REAL|BOOL|W?STRING|W?CHAR|L?(TIME|DATE|TOD|DT)|LTIME)$/i.test(
            def.baseType.name,
          )
        )
          this.addError(
            `A subrange is one of an integer type, not of ${def.baseType.name.toUpperCase()} (IEC 61131-3 6.4.4.4)`,
            def.sourceSpan.startLine,
            def.sourceSpan.startCol,
            def.sourceSpan.file,
          );
        break;
      case "EnumDefinition":
        if (def.baseType) {
          this.validateSingleTypeReference(def.baseType, `ENUM '${typeName}'`);
        }
        this.validateEnumValues(typeName, def);
        break;
      case "TypeReference":
        // Type alias — validate the target type
        this.validateSingleTypeReference(def, `type alias '${typeName}'`);
        break;
    }
  }

  // =============================================================================
  // Undeclared Variable Validation
  // =============================================================================

  /**
   * Validate that all variable references in POU bodies refer to declared variables.
   */
  private validateUndeclaredVariables(ast: CompilationUnit): void {
    const global = this.symbolTables.globalScope;
    // Initial values of global variables and of structure members
    this.checkInitializersForUndeclaredVars(ast.globalVarBlocks, global, {});
    for (const config of ast.configurations) {
      this.checkInitializersForUndeclaredVars(config.varBlocks, global, {});
    }
    for (const td of ast.types) {
      if (td.definition.kind !== "StructDefinition") continue;
      for (const field of td.definition.fields) {
        if (field.initialValue !== undefined) {
          this.checkExpressionForUndeclaredVars(field.initialValue, global, {});
        }
      }
    }

    // Programs
    for (const prog of ast.programs) {
      const scope = this.symbolTables.getProgramScope(prog.name);
      if (scope) {
        this.walkStatementsForUndeclaredVars(prog.body, scope, {});
        this.checkInitializersForUndeclaredVars(prog.varBlocks, scope, {});
      }
    }

    // Functions
    for (const func of ast.functions) {
      const scope = this.symbolTables.getFunctionScope(func.name);
      if (scope) {
        this.walkStatementsForUndeclaredVars(func.body, scope, {
          functionName: func.name,
        });
        this.checkInitializersForUndeclaredVars(func.varBlocks, scope, {
          functionName: func.name,
        });
      }
    }

    // Function blocks
    for (const fb of ast.functionBlocks) {
      const scope = this.symbolTables.getFBScope(fb.name);
      if (scope) {
        this.walkStatementsForUndeclaredVars(fb.body, scope, {
          fbName: fb.name,
        });
        this.checkInitializersForUndeclaredVars(fb.varBlocks, scope, {
          fbName: fb.name,
        });
        for (const method of fb.methods) {
          const methodScope = this.symbolTables.getMethodScope(
            fb.name,
            method.name,
          );
          this.checkInitializersForUndeclaredVars(
            method.varBlocks,
            methodScope ?? scope,
            { fbName: fb.name, methodName: method.name },
          );
          this.walkStatementsForUndeclaredVars(
            method.body,
            methodScope ?? scope,
            {
              fbName: fb.name,
              methodName: method.name,
            },
          );
        }
        for (const prop of fb.properties) {
          const own =
            this.symbolTables.getPropertyScope(fb.name, prop.name) ?? scope;
          if (prop.getter) {
            this.walkStatementsForUndeclaredVars(prop.getter, own, {
              fbName: fb.name,
              propertyName: prop.name,
            });
          }
          if (prop.setter) {
            this.walkStatementsForUndeclaredVars(prop.setter, own, {
              fbName: fb.name,
              propertyName: prop.name,
            });
          }
        }
      }
    }
  }

  /**
   * Walk statements checking for undeclared variable usage.
   */
  private walkStatementsForUndeclaredVars(
    stmts: Statement[],
    scope: Scope,
    ctx: UndeclaredVarContext,
  ): void {
    for (const stmt of stmts) {
      switch (stmt.kind) {
        case "AssignmentStatement":
          this.checkExpressionForUndeclaredVars(stmt.target, scope, ctx);
          this.checkExpressionForUndeclaredVars(stmt.value, scope, ctx);
          break;
        case "RefAssignStatement":
        case "AssignmentAttemptStatement":
          this.checkExpressionForUndeclaredVars(stmt.target, scope, ctx);
          this.checkExpressionForUndeclaredVars(stmt.source, scope, ctx);
          break;
        case "FunctionCallStatement":
          this.checkExpressionForUndeclaredVars(stmt.call, scope, ctx);
          break;
        case "DeleteStatement":
          this.checkExpressionForUndeclaredVars(stmt.pointer, scope, ctx);
          break;
        case "ForStatement":
          this.checkNameDeclared(
            stmt.controlVariable,
            scope,
            ctx,
            stmt.sourceSpan,
            false,
            false,
          );
          this.checkExpressionForUndeclaredVars(stmt.start, scope, ctx);
          this.checkExpressionForUndeclaredVars(stmt.end, scope, ctx);
          if (stmt.step) {
            this.checkExpressionForUndeclaredVars(stmt.step, scope, ctx);
          }
          this.walkStatementsForUndeclaredVars(stmt.body, scope, ctx);
          break;
        case "IfStatement":
          this.checkExpressionForUndeclaredVars(stmt.condition, scope, ctx);
          this.walkStatementsForUndeclaredVars(stmt.thenStatements, scope, ctx);
          for (const clause of stmt.elsifClauses) {
            this.checkExpressionForUndeclaredVars(clause.condition, scope, ctx);
            this.walkStatementsForUndeclaredVars(clause.statements, scope, ctx);
          }
          this.walkStatementsForUndeclaredVars(stmt.elseStatements, scope, ctx);
          break;
        case "WhileStatement":
          this.checkExpressionForUndeclaredVars(stmt.condition, scope, ctx);
          this.walkStatementsForUndeclaredVars(stmt.body, scope, ctx);
          break;
        case "TryStatement":
          this.walkStatementsForUndeclaredVars(stmt.body, scope, ctx);
          if (stmt.exception)
            this.checkExpressionForUndeclaredVars(stmt.exception, scope, ctx);
          this.walkStatementsForUndeclaredVars(stmt.handler, scope, ctx);
          this.walkStatementsForUndeclaredVars(stmt.finalizer, scope, ctx);
          break;
        case "RepeatStatement":
          this.walkStatementsForUndeclaredVars(stmt.body, scope, ctx);
          this.checkExpressionForUndeclaredVars(stmt.condition, scope, ctx);
          break;
        case "CaseStatement":
          this.checkExpressionForUndeclaredVars(stmt.selector, scope, ctx);
          for (const c of stmt.cases) {
            for (const label of c.labels) {
              this.checkExpressionForUndeclaredVars(label.start, scope, ctx);
              if (label.end) {
                this.checkExpressionForUndeclaredVars(label.end, scope, ctx);
              }
            }
            this.walkStatementsForUndeclaredVars(c.statements, scope, ctx);
          }
          this.walkStatementsForUndeclaredVars(stmt.elseStatements, scope, ctx);
          break;
      }
    }
  }

  /**
   * Recursively check an expression for undeclared variable usage.
   */
  private checkExpressionForUndeclaredVars(
    expr: Expression,
    scope: Scope,
    ctx: UndeclaredVarContext,
  ): void {
    switch (expr.kind) {
      case "VariableExpression": {
        if (expr.instancePath !== undefined) {
          for (const step of expr.accessChain ?? []) {
            if (step.kind !== "subscript") continue;
            for (const idx of step.indices)
              this.checkExpressionForUndeclaredVars(idx, scope, ctx);
          }
          // The members along the path, from the root variable's declared type.
          this.checkMemberPath(
            expr.instancePath.rootType.name,
            (expr.accessChain ?? []).slice(expr.instancePath.consumed),
            expr.sourceSpan,
          );
          break;
        }
        // CODESYS's `__SYSTEM.TYPE_CLASS.TYPE_INT`: a constant, not a variable
        const typeClassMember = systemTypeClassMember(expr);
        if (typeClassMember !== undefined) {
          if (!TYPE_CLASS_MEMBERS.includes(typeClassMember)) {
            this.addError(
              `'${typeClassMember}' is not a member of __SYSTEM.TYPE_CLASS`,
              expr.sourceSpan.startLine,
              expr.sourceSpan.startCol,
              expr.sourceSpan.file,
            );
          }
          break;
        }
        this.checkNameDeclared(expr.name, scope, ctx, expr.sourceSpan, true);
        // Reject member access on a type-level symbol (FB / program / type).
        // Resolves the bug where `RED_YELLOW_GREEN.GREENTIME := …` is
        // silently accepted by the analyzer but blows up at C++
        // compile time as `expected unqualified-id before '.' token`,
        // because strucpp's codegen emits the FB name as a struct
        // type, not a struct instance.  Locally-shadowed names (a
        // `VAR foo : Foo;` declaration of the same identifier) are
        // honoured because `scope.lookup` walks the chain — the
        // shadowing variable wins.
        this.checkInstanceAccess(expr, scope);
        this.checkEnumValue(expr, scope);
        if (expr.accessChain) {
          // accessChain is the authoritative ordered chain — walk its subscripts
          for (const step of expr.accessChain) {
            if (step.kind === "subscript") {
              for (const idx of step.indices) {
                this.checkExpressionForUndeclaredVars(idx, scope, ctx);
              }
            }
          }
        } else {
          // Legacy path: no accessChain, use subscripts directly
          for (const sub of expr.subscripts) {
            this.checkExpressionForUndeclaredVars(sub, scope, ctx);
          }
        }
        break;
      }
      case "FunctionCallExpression":
        // For dotted names (fb.method), check only the object part
        if (expr.functionName.includes(".")) {
          const objName = expr.functionName.substring(
            0,
            expr.functionName.indexOf("."),
          );
          this.checkNameDeclared(objName, scope, ctx, expr.sourceSpan);
        }
        // An FB instance reached through an expression (`units[0]()`) — check
        // the instance and its subscripts, which are ordinary variables.
        if (expr.instance) {
          this.checkExpressionForUndeclaredVars(expr.instance, scope, ctx);
        }
        // Don't check non-dotted function names — they're function/FB symbols
        for (const arg of expr.arguments) {
          this.checkExpressionForUndeclaredVars(arg.value, scope, ctx);
        }
        break;
      case "MethodCallExpression":
        this.checkExpressionForUndeclaredVars(expr.object, scope, ctx);
        for (const arg of expr.arguments) {
          this.checkExpressionForUndeclaredVars(arg.value, scope, ctx);
        }
        break;
      case "BinaryExpression":
        this.checkExpressionForUndeclaredVars(expr.left, scope, ctx);
        this.checkExpressionForUndeclaredVars(expr.right, scope, ctx);
        break;
      case "UnaryExpression":
        this.checkExpressionForUndeclaredVars(expr.operand, scope, ctx);
        break;
      case "ParenthesizedExpression":
        this.checkExpressionForUndeclaredVars(expr.expression, scope, ctx);
        break;
      case "RefExpression":
        this.checkExpressionForUndeclaredVars(expr.operand, scope, ctx);
        break;
      case "DrefExpression":
        this.checkExpressionForUndeclaredVars(expr.operand, scope, ctx);
        break;
      case "ArrayLiteralExpression":
        for (const elem of expr.elements) {
          this.checkExpressionForUndeclaredVars(elem, scope, ctx);
        }
        break;
      case "NewExpression":
        if (expr.arraySize) {
          this.checkExpressionForUndeclaredVars(expr.arraySize, scope, ctx);
        }
        break;
      case "StructInitializerExpression":
        // The element names are members of the target; the values are read.
        for (const element of expr.elements) {
          this.checkExpressionForUndeclaredVars(element.value, scope, ctx);
        }
        break;
    }
  }

  /**
   * An enumerated value written bare in an initial value is a value of the
   * type it initializes. IEC 61131-3 6.4.4.2.1: enumerated literals may be
   * qualified "to enable unique identification when used in a particular
   * context", and "it is an error if sufficient information is not provided in
   * an enumerated literal to determine its value unambiguously"; its example
   * accepts `My_Traffic_light: Traffic_light:= Red;` although Red is a value of
   * two types, and refuses `IF My_Traffic_light = Red`. The declared type is
   * that information for a declaration's initial value, an element of an array
   * initializer and a member of a structure or instance initializer, so each
   * such value is rewritten to `Type.Value` here; anywhere else a bare value
   * still has to be unique (checkNameDeclared, step 6).
   */
  private qualifyInitialEnumValues(ast: CompilationUnit): void {
    const globals = new Set<string>();
    const addNames = (blocks: readonly VarBlock[], into: Set<string>): void => {
      for (const block of blocks)
        for (const decl of block.declarations)
          for (const n of decl.names) into.add(n.toUpperCase());
    };
    addNames(ast.globalVarBlocks, globals);
    for (const config of ast.configurations)
      addNames(config.varBlocks, globals);

    const typeOfRef = (ref: TypeReference): IECContext | undefined => {
      if (ref.referenceKind !== "none") return undefined;
      if (ref.arrayDimensions !== undefined) {
        const element =
          ref.elementTypeName === undefined
            ? undefined
            : typeOfName(ref.elementTypeName);
        return element === undefined ? undefined : { kind: "array", element };
      }
      return typeOfName(ref.name);
    };
    const typeOfName = (name: string, depth = 0): IECContext | undefined => {
      if (depth > 16) return undefined;
      const upper = name.toUpperCase();
      const sym = this.symbolTables.lookupType(upper);
      const decl = sym?.declaration;
      const def = decl?.definition;
      if (def?.kind === "TypeReference") return typeOfName(def.name, depth + 1);
      if (def?.kind === "ArrayDefinition") {
        const element = typeOfRef(def.elementType);
        return element === undefined ? undefined : { kind: "array", element };
      }
      if (def?.kind === "StructDefinition") {
        const fields = new Map<string, TypeReference>();
        const collect = (
          d: TypeDeclaration | undefined,
          level: number,
        ): void => {
          if (d?.definition.kind !== "StructDefinition" || level > 16) return;
          if (d.definition.extends !== undefined)
            collect(
              this.symbolTables.lookupType(d.definition.extends.toUpperCase())
                ?.declaration,
              level + 1,
            );
          for (const f of d.definition.fields)
            for (const n of f.names) fields.set(n.toUpperCase(), f.type);
        };
        collect(decl, 0);
        return { kind: "members", fields };
      }
      const resolved = sym?.resolvedType;
      if (
        resolved?.typeKind === "enum" &&
        // {attribute 'qualified_only'} (CODESYS): its values are written
        // with the type's name everywhere, an initial value included.
        !(sym?.declaration && hasAttribute(sym.declaration, "qualified_only"))
      ) {
        // An enumeration (6.4.4.2) or a data type with named values (6.4.4.3,
        // the same rule and the same example).
        const enumType = resolved as EnumType;
        return {
          kind: "enum",
          name: enumType.name,
          values: new Set(enumType.values.map((v) => v.toUpperCase())),
        };
      }
      const fb = ast.functionBlocks.find((f) => f.name.toUpperCase() === upper);
      if (fb !== undefined) {
        const fields = new Map<string, TypeReference>();
        for (const block of fb.varBlocks)
          for (const d of block.declarations)
            for (const n of d.names) fields.set(n.toUpperCase(), d.type);
        return { kind: "members", fields };
      }
      return undefined;
    };

    const qualify = (
      expr: Expression | undefined,
      type: IECContext | undefined,
      variables: ReadonlySet<string>,
    ): void => {
      if (expr === undefined || type === undefined) return;
      if (type.kind === "array" && expr.kind === "ArrayLiteralExpression") {
        for (const element of expr.elements)
          qualify(element, type.element, variables);
        return;
      }
      if (
        type.kind === "members" &&
        expr.kind === "StructInitializerExpression"
      ) {
        for (const element of expr.elements) {
          const field = type.fields.get(element.name.toUpperCase());
          if (field !== undefined)
            qualify(element.value, typeOfRef(field), variables);
        }
        return;
      }
      if (type.kind !== "enum" || expr.kind !== "VariableExpression") return;
      if (
        expr.subscripts.length > 0 ||
        expr.fieldAccess.length > 0 ||
        (expr.accessChain?.length ?? 0) > 0 ||
        expr.isDereference
      )
        return;
      const upper = expr.name.toUpperCase();
      if (!type.values.has(upper) || variables.has(upper)) return;
      const member = expr.name;
      expr.name = type.name;
      expr.fieldAccess = [member];
      expr.accessChain = [{ kind: "field", name: member }];
    };

    const declarations = (
      blocks: readonly VarBlock[],
      variables: ReadonlySet<string>,
    ): void => {
      for (const block of blocks)
        for (const decl of block.declarations)
          qualify(decl.initialValue, typeOfRef(decl.type), variables);
    };
    const inPou = (...lists: Array<readonly VarBlock[]>): void => {
      const variables = new Set(globals);
      for (const blocks of lists) addNames(blocks, variables);
      declarations(lists[lists.length - 1] ?? [], variables);
    };

    declarations(ast.globalVarBlocks, globals);
    for (const config of ast.configurations)
      declarations(config.varBlocks, globals);
    for (const program of ast.programs) inPou(program.varBlocks);
    for (const fn of ast.functions) inPou(fn.varBlocks);
    for (const fb of ast.functionBlocks) {
      inPou(fb.varBlocks);
      for (const method of fb.methods) inPou(fb.varBlocks, method.varBlocks);
    }
    for (const td of ast.types) {
      if (td.definition.kind !== "StructDefinition") continue;
      for (const field of td.definition.fields)
        qualify(field.initialValue, typeOfRef(field.type), globals);
    }
  }

  /**
   * The names an initial value reads (IEC 61131-3 6.5.1: a variable's initial
   * value), and the FB_Init arguments of an instance, are declared names.
   */
  private checkInitializersForUndeclaredVars(
    blocks: readonly VarBlock[],
    scope: Scope,
    ctx: UndeclaredVarContext,
  ): void {
    for (const block of blocks) {
      for (const decl of block.declarations) {
        if (decl.initialValue !== undefined) {
          this.checkExpressionForUndeclaredVars(decl.initialValue, scope, ctx);
        }
        for (const arg of decl.initArguments ?? []) {
          this.checkExpressionForUndeclaredVars(arg.value, scope, ctx);
        }
      }
    }
  }

  /**
   * Reject `Type.member` patterns where `Type` is a type-level
   * symbol (function block, program, or user-defined TYPE) rather
   * than an instance.  In IEC 61131-3 a function block can only be
   * accessed through an instance variable — `VAR x : MyFB;` then
   * `x.member` — never via the FB name directly.  Strucpp's codegen
   * emits the FB name as a C++ struct type, so `MyFB.member` lands
   * in g++ as `expected unqualified-id before '.' token`; catching
   * it here lets the diagnostic point at the actual ST line.
   *
   * Locally-shadowed names (a `VAR foo : Foo;` declaration of the
   * same identifier) are honoured because `scope.lookup` walks the
   * chain — the shadowing variable wins and no error fires.
   *
   * `enumValue` symbols also live in the global scope (for
   * autocomplete) but they're values, not types; member access on
   * them is rejected by the type system elsewhere, so we skip them
   * here.
   */
  private checkInstanceAccess(expr: VariableExpression, scope: Scope): void {
    const hasFieldAccess =
      expr.fieldAccess.length > 0 ||
      (expr.accessChain?.some((step) => step.kind === "field") ?? false);
    if (!hasFieldAccess) return;

    const sym = scope.lookup(expr.name);
    if (!sym) return; // undeclared — separate diagnostic from checkNameDeclared

    if (expr.typedLiteral) {
      // `E#v` names a type, whatever variable shares its name (IEC 61131-3
      // 6.4.4.2: the prefix is the data type name).
      const typeSym = this.symbolTables.lookupType(expr.name) ?? sym;
      const member = expr.fieldAccess[0] ?? "";
      if (typeSym.kind === "type" && isEnumType(typeSym.resolvedType)) {
        // An unknown member is reported by the type checker.
        return;
      }
      const hint = /^[0-9A-F_]+$/i.test(member)
        ? `; did you mean '16#${member}' or '${expr.name}#16#${member}'?`
        : ".";
      this.addError(
        `'${expr.name}#${member}' is not a valid literal: '${expr.name}' is not an enumeration${hint}`,
        expr.sourceSpan.startLine,
        expr.sourceSpan.startCol,
        expr.sourceSpan.file,
      );
      return;
    }

    let noun: string | null = null;
    if (sym.kind === "functionBlock") noun = "function block";
    // a program's values by its name (CODESYS, TwinCAT: `x := Prg.out`) are
    // the one set of values the program has; IEC 61131-3 has no such access, so
    // only with the codesys option (or an external code generator, as before)
    else if (
      sym.kind === "program" &&
      !this.rules.codesys &&
      !this.rules.externalCodegen
    )
      noun = "program";
    // Enum TYPEs intentionally allow `EnumType.Member` qualified
    // access — that's how the language disambiguates a member
    // shared between two enums.  Only flag non-enum type symbols
    // (STRUCT, ARRAY, SUBRANGE, …) where bare `.member` is
    // genuinely invalid.
    else if (sym.kind === "type" && sym.resolvedType?.typeKind !== "enum")
      noun = "type";
    if (noun === null) return;

    this.addError(
      `Cannot access members of ${noun} '${expr.name}' directly — declare a variable of type '${expr.name}' first.`,
      expr.sourceSpan.startLine,
      expr.sourceSpan.startCol,
      expr.sourceSpan.file,
    );
  }

  /**
   * `Mode.Auto` and `Mode#Auto` name a value the enumerated type has.
   * Without this a misspelt value reached C++ as `MODE::AUTOO`.
   */
  private checkEnumValue(expr: VariableExpression, scope: Scope): void {
    const first = expr.accessChain?.[0];
    const member = first?.kind === "field" ? first.name : expr.fieldAccess[0];
    if (member === undefined) return;
    const sym = scope.lookup(expr.name);
    if (sym?.kind !== "type" || sym.resolvedType?.typeKind !== "enum") return;
    const values = (sym.resolvedType as EnumType).values.map((v) =>
      v.toUpperCase(),
    );
    if (values.includes(member.toUpperCase())) return;
    this.addError(
      `'${member}' is not a value of the enumerated type '${sym.name}' (its values are ${values.join(", ")})`,
      expr.sourceSpan.startLine,
      expr.sourceSpan.startCol,
      expr.sourceSpan.file,
    );
  }

  /**
   * Check whether a name is declared in the current scope chain or context.
   * When `nameAtStart`, the name begins at the span's start and an error covers it.
   */
  private checkNameDeclared(
    name: string,
    scope: Scope,
    ctx: UndeclaredVarContext,
    sourceSpan: { startLine: number; startCol: number; file?: string },
    asValue = false,
    nameAtStart = true,
  ): void {
    const upper = name.toUpperCase();

    // 1. Scope chain lookup (local → parent → globalScope).
    //    `enumValue` hits are deliberately ignored here — the symbol
    //    table only carries them for autocomplete; the ambiguity-
    //    aware resolution path at step 6 (via `enumMemberMap`) is
    //    the source of truth for bare enum references.  Letting an
    //    enumValue match short-circuit here would swallow the
    //    "Ambiguous enum member" diagnostic.
    const scopeHit = scope.lookup(upper);
    // A function read as a value is checked after its own return variable.
    const isFunction = asValue && scopeHit?.kind === "function";
    if (scopeHit && scopeHit.kind !== "enumValue" && !isFunction) return;

    // 2. Function return variable (FuncName := value)
    if (ctx.functionName && upper === ctx.functionName.toUpperCase()) return;

    // 3. Method/property return variable
    if (ctx.methodName && upper === ctx.methodName.toUpperCase()) return;
    if (ctx.propertyName && upper === ctx.propertyName.toUpperCase()) return;

    // 4. THIS / SUPER keywords (valid in FB/method/property context)
    if ((upper === "THIS" || upper === "SUPER") && ctx.fbName) return;

    // 5. Standard functions (safety net)
    const isStandardFunction = this.stdRegistry.isStandardFunction(name);
    if (isStandardFunction && !asValue) return;

    // 6. Enum member names (bare enum values like Stopped, Running, Manual)
    const enumEntry = this.enumMemberMap.get(upper);
    const qualifiedOnly = this.qualifiedOnlyMembers.get(upper);
    if (enumEntry === undefined && qualifiedOnly !== undefined) {
      this.addError(
        `'${name}' is a value of '${qualifiedOnly}', declared {attribute 'qualified_only'}: write '${qualifiedOnly}.${name}'`,
        sourceSpan.startLine,
        sourceSpan.startCol,
        sourceSpan.file,
      );
      return;
    }
    if (enumEntry) {
      if (enumEntry.typeName === null) {
        // Ambiguous — member exists in multiple enum types
        const types = enumEntry.conflictingTypes.join("' or '");
        this.addError(
          `Ambiguous enum member '${name}' — qualify as '${types}'`,
          sourceSpan.startLine,
          sourceSpan.startCol,
          sourceSpan.file,
        );
      }
      return;
    }

    // 7. A function named without a call: `d := CURRENT_DT;`
    if (isFunction || isStandardFunction) {
      this.addError(
        `'${name}' is a function, not a variable: call it as '${name}()'`,
        sourceSpan.startLine,
        sourceSpan.startCol,
        sourceSpan.file,
      );
      return;
    }

    // 8. Not found. EN and ENO are set and read by a call from outside its
    // POU; its body has them only when it declares them (IEC 61131-3 6.6.1.5)
    if (upper === "EN" || upper === "ENO") {
      this.addError(
        `Undeclared variable '${name}': a POU's body has ${upper} only when it declares it (${upper === "EN" ? "VAR_INPUT EN : BOOL := TRUE; END_VAR" : "VAR_OUTPUT ENO : BOOL; END_VAR"}), IEC 61131-3 6.6.1.5`,
        sourceSpan.startLine,
        sourceSpan.startCol,
        sourceSpan.file,
      );
      return;
    }
    this.addError(
      `Undeclared variable '${name}'`,
      sourceSpan.startLine,
      sourceSpan.startCol,
      sourceSpan.file,
      nameAtStart ? sourceSpan.startCol + name.length : undefined,
    );
  }

  // =============================================================================
  // Test File Analysis
  // =============================================================================

  /**
   * Analyze a parsed test file against source symbol tables.
   * Validates type references in var blocks and undeclared variable usage
   * in SETUP, TEARDOWN, and TEST bodies.
   */
  analyzeTestFile(
    testFile: TestFile,
    sourceSymbolTables: SymbolTables,
  ): { errors: CompileError[]; warnings: CompileError[] } {
    this.errors = [];
    this.warnings = [];
    this.symbolTables = sourceSymbolTables;

    this.bindStdFunctionArguments([
      ...(testFile.setup?.varBlocks ?? []),
      ...(testFile.setup?.body ?? []),
      ...(testFile.teardown?.body ?? []),
      ...testFile.testCases.flatMap((tc) => [...tc.varBlocks, ...tc.body]),
    ]);

    // Build enum member map from source symbol tables for bare enum resolution
    const enumDescriptors: Array<{ name: string; members: string[] }> = [];
    for (const sym of sourceSymbolTables.globalScope.getAllSymbols()) {
      if (
        sym.kind === "type" &&
        sym.resolvedType?.typeKind === "enum" &&
        (sym.declaration as TypeDeclaration | undefined)?.inline?.owner ===
          undefined &&
        !hasAttribute(sym.declaration, "qualified_only")
      ) {
        const enumType = sym.resolvedType as EnumType;
        enumDescriptors.push({ name: enumType.name, members: enumType.values });
      }
    }
    this.enumMemberMap = buildEnumMemberMap(enumDescriptors);

    const typeScope = this.buildTestTypeScope(testFile);

    // Validate type references in SETUP and TEST var blocks
    if (testFile.setup) {
      this.validateTestVarBlocks(testFile.setup.varBlocks, "SETUP");
    }
    for (const tc of testFile.testCases) {
      this.validateTestVarBlocks(tc.varBlocks, `TEST '${tc.name}'`);
    }

    // Build SETUP scope (parented to the test file's own types)
    const setupScope = this.buildTestScope(
      testFile.setup?.varBlocks ?? [],
      typeScope,
    );

    // Walk SETUP body
    if (testFile.setup) {
      this.walkTestStatementsForUndeclaredVars(testFile.setup.body, setupScope);
    }

    // Walk TEARDOWN body (runs in setup context)
    if (testFile.teardown) {
      this.walkTestStatementsForUndeclaredVars(
        testFile.teardown.body,
        setupScope,
      );
    }

    // Walk each TEST body with scope = SETUP vars + TEST-local vars
    for (const tc of testFile.testCases) {
      const testScope = this.buildTestScope(tc.varBlocks, setupScope);
      this.walkTestStatementsForUndeclaredVars(tc.body, testScope);
    }

    this.testTypeNames.clear();
    return { errors: [...this.errors], warnings: [...this.warnings] };
  }

  /** Scope holding the TYPEs hoisted from a test file's inline enumerations and subranges. */
  private buildTestTypeScope(testFile: TestFile): Scope {
    const scope = new Scope("testTypes", this.symbolTables.globalScope);
    this.testTypeNames.clear();
    for (const typeDecl of testFile.inlineTypes ?? []) {
      if (this.symbolTables.globalScope.lookup(typeDecl.name)) {
        this.addError(
          `The ${describeInlineType(typeDecl)} uses the type name '${typeDecl.name}', ` +
            `which the program already declares; rename one of them.`,
          typeDecl.sourceSpan.startLine,
          typeDecl.sourceSpan.startCol,
          testFile.fileName,
        );
        continue;
      }
      const resolvedType: EnumType | ElementaryType =
        typeDecl.definition.kind === "EnumDefinition"
          ? enumTypeOf(
              typeDecl.name,
              typeDecl.definition,
              hasAttribute(typeDecl, "strict"),
            )
          : {
              typeKind: "elementary" as const,
              name: typeDecl.name,
              sizeBits: 0,
            };
      scope.define({
        name: typeDecl.name,
        kind: "type",
        declaration: typeDecl,
        resolvedType,
      });
      this.testTypeNames.add(typeDecl.name.toUpperCase());
    }
    return scope;
  }

  /**
   * Validate type references in test var blocks.
   */
  private validateTestVarBlocks(varBlocks: VarBlock[], context: string): void {
    for (const block of varBlocks) {
      for (const decl of block.declarations) {
        this.validateSingleTypeReference(decl.type, context);
      }
    }
  }

  /**
   * Build a Scope from test var blocks, parented to the given parent scope.
   */
  private buildTestScope(varBlocks: VarBlock[], parent: Scope): Scope {
    const scope = new Scope("test", parent);
    for (const block of varBlocks) {
      for (const decl of block.declarations) {
        for (const varName of decl.names) {
          try {
            scope.define({
              name: varName,
              kind: "variable",
              declaration: decl,
              isInput: false,
              isOutput: false,
              isInOut: false,
              isExternal: false,
              isGlobal: false,
              isRetain: false,
            });
          } catch {
            // Ignore duplicates within test blocks
          }
        }
      }
    }
    return scope;
  }

  /**
   * Walk test statements checking for undeclared variable usage.
   * Handles test-specific statement kinds (AssertCall, AdvanceTime, Mock*).
   */
  private walkTestStatementsForUndeclaredVars(
    stmts: TestStatement[],
    scope: Scope,
  ): void {
    const ctx: UndeclaredVarContext = {};
    for (const stmt of stmts) {
      switch (stmt.kind) {
        case "AssertCall":
          this.validateAssertArgCount(stmt);
          for (const arg of stmt.args) {
            this.checkExpressionForUndeclaredVars(arg, scope, ctx);
          }
          break;
        case "AdvanceTimeStatement":
          this.checkExpressionForUndeclaredVars(stmt.duration, scope, ctx);
          break;
        case "MockFunctionStatement":
          this.validateMockFunction(stmt);
          this.checkExpressionForUndeclaredVars(stmt.returnValue, scope, ctx);
          break;
        case "MockVerifyCallCountStatement":
          this.validateMockInstancePath(
            stmt.instancePath,
            stmt.sourceSpan,
            scope,
          );
          this.checkExpressionForUndeclaredVars(stmt.expectedCount, scope, ctx);
          break;
        case "MockFBStatement":
          this.validateMockInstancePath(
            stmt.instancePath,
            stmt.sourceSpan,
            scope,
          );
          break;
        case "MockVerifyCalledStatement":
          this.validateMockInstancePath(
            stmt.instancePath,
            stmt.sourceSpan,
            scope,
          );
          break;
        default:
          // Regular Statement — delegate to existing walker
          this.walkStatementsForUndeclaredVars([stmt as Statement], scope, ctx);
          break;
      }
    }
  }

  /**
   * Validate assert call argument count matches the expected count for each assert type.
   */
  private validateAssertArgCount(assert: AssertCall): void {
    const expectedArgCounts: Record<string, number> = {
      ASSERT_TRUE: 1,
      ASSERT_FALSE: 1,
      ASSERT_EQ: 2,
      ASSERT_NEQ: 2,
      ASSERT_GT: 2,
      ASSERT_LT: 2,
      ASSERT_GE: 2,
      ASSERT_LE: 2,
      ASSERT_NEAR: 3,
    };
    const expected = expectedArgCounts[assert.assertType];
    if (expected !== undefined && assert.args.length !== expected) {
      this.addError(
        `${assert.assertType} expects ${expected} argument${expected !== 1 ? "s" : ""}, got ${assert.args.length}`,
        assert.sourceSpan.startLine,
        assert.sourceSpan.startCol,
      );
    }
  }

  /**
   * Validate MOCK_FUNCTION target exists in global scope or std function registry.
   */
  private validateMockFunction(stmt: MockFunctionStatement): void {
    const name = stmt.functionName.toUpperCase();
    const inGlobal = this.symbolTables.globalScope.lookup(name);
    const inStd = this.stdRegistry.isStandardFunction(name);
    if (!inGlobal && !inStd) {
      this.addWarning(
        `Unknown function '${stmt.functionName}' in MOCK_FUNCTION statement`,
        stmt.sourceSpan.startLine,
        stmt.sourceSpan.startCol,
      );
    }
  }

  /**
   * Validate that the first segment of a MOCK/MOCK_VERIFY instance path is a declared variable.
   */
  private validateMockInstancePath(
    instancePath: string[],
    span: SourceSpan,
    scope: Scope,
  ): void {
    if (instancePath.length === 0) return;
    const rootName = instancePath[0]!.toUpperCase();
    const found = scope.lookup(rootName);
    if (!found) {
      this.addWarning(
        `Unknown variable '${instancePath[0]}' in MOCK statement`,
        span.startLine,
        span.startCol,
      );
    }
  }

  /**
   * Add a warning message.
   * Used in Phase 3+ for semantic validation warnings.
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

/**
 * Analyze a compilation unit.
 * Convenience function that creates an analyzer and runs analysis.
 */
export function analyze(
  ast: CompilationUnit,
  existingSymbolTables?: SymbolTables,
): SemanticAnalysisResult {
  const analyzer = new SemanticAnalyzer();
  return analyzer.analyze(ast, existingSymbolTables);
}

/**
 * Analyze a test file against source symbol tables.
 * Convenience function that creates an analyzer and runs test file analysis.
 */
export function analyzeTestFile(
  testFile: TestFile,
  sourceSymbolTables: SymbolTables,
): { errors: CompileError[]; warnings: CompileError[] } {
  const analyzer = new SemanticAnalyzer();
  return analyzer.analyzeTestFile(testFile, sourceSymbolTables);
}

/**
 * A method's signature (IEC 61131-3 3.87: names, types and order of its
 * parameters, and its result): `(VAR_INPUT SPEED : REAL, ...) : BOOL`.
 */
function methodSignature(method: MethodDeclaration): string {
  const params: string[] = [];
  for (const block of method.varBlocks) {
    if (
      block.blockType !== "VAR_INPUT" &&
      block.blockType !== "VAR_OUTPUT" &&
      block.blockType !== "VAR_IN_OUT"
    ) {
      continue;
    }
    for (const decl of block.declarations) {
      for (const name of decl.names) {
        params.push(
          `${block.blockType} ${name.toUpperCase()} : ${shownTypeName(decl.type.name.toUpperCase())}`,
        );
      }
    }
  }
  const result =
    method.returnType && shownTypeName(method.returnType.name.toUpperCase());
  return `(${params.join(", ")})${result ? ` : ${result}` : ""}`;
}
