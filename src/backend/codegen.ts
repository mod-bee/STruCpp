// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ Code Generator
 *
 * Generates C++ code from the typed AST or IR.
 * Produces readable, debuggable C++ that maintains line correspondence with ST source.
 */

import type {
  CompilationUnit,
  VarDeclaration,
  Statement,
  Expression,
  AssignmentStatement,
  RefAssignStatement,
  AssignmentAttemptStatement,
  IfStatement,
  CaseStatement,
  ForStatement,
  WhileStatement,
  RepeatStatement,
  TryStatement,
  FunctionCallExpression,
  Argument,
  MethodCallExpression,
  BinaryExpression,
  UnaryExpression,
  LiteralExpression,
  VariableExpression,
  InstancePathRef,
  ASTNode,
  ReferenceKind,
  TypeReference,
  AccessStep,
  ExternalCodePragma,
  MethodDeclaration,
  InterfaceDeclaration,
  PropertyDeclaration,
  Visibility,
  FunctionBlockDeclaration,
  VarBlock,
} from "../frontend/ast.js";

import { createDefaultSourceSpan } from "../frontend/ast.js";
import { parseInitialValueText } from "../frontend/expression-text.js";
import type { SymbolTables } from "../semantic/symbol-table.js";
import type { LineMapEntry, SourceSpan } from "../types.js";
import { StdFunctionRegistry } from "../semantic/std-function-registry.js";
import type {
  ProjectModel,
  ConfigurationDecl,
  ProgramInstanceDecl,
  TaskedBlock,
  ProgramDecl,
  ProjectVarDeclaration,
} from "../project-model.js";
import type {
  LibraryChunk,
  StlibArchive,
} from "../library/library-manifest.js";
import {
  collectFileScopeGlobals,
  getProjectNamespace,
  lockedGlobals,
  parseDateLiteralToDays,
  parseDtLiteralToNs,
  parseTimeLiteral,
  parseTodLiteralToNs,
} from "../project-model.js";
import { isElementaryType, TypeRegistry } from "../semantic/type-registry.js";
import { TypeClassifier } from "./type-descriptor-gen.js";
import { libraryFunctionVarBlocks } from "../library/library-loader.js";
import { isQualifiedOnly } from "../frontend/attributes.js";
import { isHostOwned } from "../semantic/instance-paths.js";
import { wrapReferenceChain } from "./reference-types.js";
import { TypeCodeGenerator, IEC_TO_CPP_VAR_TYPE } from "./type-codegen.js";
import { chunkDefinesTypeDesc } from "./type-descriptor-gen.js";
import {
  formatArrayType,
  formatIntegerLiteral,
  iecBaseToCppLiteral,
  interfaceClassName,
  sortInterfacesByExtends,
  translateIECString,
  iecStringLiteralLength,
  iecStringLiteralCodes,
  CONFIG_GLOBAL_NAME,
} from "./codegen-utils.js";
import {
  fbMethodNames,
  mangledMemberName,
  needsMemberMangling,
} from "./member-mangling.js";
import {
  fbInterfaces,
  findFunctionBlock,
  findInterface,
  implementsInterface,
  interfaceClosure,
} from "../semantic/interface-utils.js";
import { declaresVariable, stripEnEno, walkAST } from "../ast-utils.js";
import { parseConversionName } from "../semantic/type-utils.js";
import {
  arrayElementTypeName,
  buildEnumMemberMap,
  getTypeBits,
  getTypeCategory,
  isAnyDescriptorType,
  isVarInfoType,
  isDeclarableGenericType,
  isImplicitlyConvertible,
  parsePartialAccess,
  resolveAccessType,
  resolveArrayElementAccessType,
  resolveFieldDeclaration as resolveFieldDeclarationUtil,
  type AccessLookup,
  type AccessType,
  resolveArrayElementType as resolveArrayElementTypeUtil,
  MAX_TYPE_ALIAS_DEPTH,
  resolveArrayShapeByName,
  resolveFieldType as resolveFieldTypeUtil,
  type EnumMemberEntry,
  type PartialAccess,
  TYPE_CLASS_BY_IEC_TYPE,
  systemTypeClassMember,
  typeName as typeNameUtil,
  namedValuesBase,
} from "../semantic/type-utils.js";
import { exactIntegerLiteralValue } from "../literal-utils.js";
import {
  generateInitializerValue,
  generateStructInitializerSetter,
  isStructInitializerValue,
  type StructInitEmitter,
} from "./struct-init-codegen.js";
import {
  effectiveLifecycleMethod,
  FB_EXIT,
  FB_INIT,
  fbInitUserInputs,
  fbLineage,
  ownMethod,
} from "../semantic/fb-lifecycle.js";

// =============================================================================
// Located Variable Support
// =============================================================================

/** The member holding the implicit edge detector's memory of an edge input. */
function edgeMemoryName(member: string): string {
  return `__edge_${member}`;
}

/** `__VLA_<rank>D_<ElementType>`, the AST builder's name for an `ARRAY [*]`. */
const VLA_TYPE_NAME = /^__VLA_(\d+)D_(.+)$/;

/** The pointer to the one instance a program's name means when another POU
 *  calls or reads it by name (ConfigurationDecl.byName): a function that
 *  returns it by reference, one for every translation unit without C++17's
 *  inline variables. */
const byNamePointer = (programType: string): string =>
  `__strucpp_prog_${programType.toUpperCase()}()`;

/** The members of a block a task runs (TaskedBlock): `<name>_run` and so on. */
const taskedBlockName = (b: { program: string; instance: string }): string =>
  `__strucpp_tb_${b.program}_${b.instance}`;

/** A method's VAR_OUTPUT parameter (a pointer) is `<name>` + this; the
 *  method binds `<name>` itself (methodOutputBindings). */
const METHOD_OUTPUT_SUFFIX = "__out";

/** A method's VAR_INPUT passed in a lighter form than its IEC wrapper
 *  (methodInputPassing) is `<name>` + this; the method binds `<name>`. */
const METHOD_INPUT_SUFFIX = "__in";

/** The parts of a type reference that decide its C++ type. */
interface TypeShape {
  name: string;
  maxLength?: number | string;
  referenceKind?: string;
  referenceChain?: ReferenceKind[];
  arrayDimensions?: Array<{ start: number; end: number }>;
  elementTypeName?: string;
  /** Declared length of an inline array's ELEMENT — `ARRAY [0..3] OF STRING(23)`. */
  elementMaxLength?: number | string;
  elementReferenceChain?: ReferenceKind[];
}

/** A parameter of a called function or method, in declared order. */
interface CallParam {
  /** Upper-case name. */
  name: string;
  kind: "VAR_INPUT" | "VAR_IN_OUT" | "VAR_OUTPUT";
  type: TypeShape;
  /** A `VAR_IN_OUT CONSTANT` (CODESYS): read, never written, by the callee. */
  constant?: boolean;
}

/** What codegen keeps about a library FB member's type. */
interface LibraryFieldShape {
  arrayDimensions?: Array<{ start: number; end: number }>;
  elementTypeName?: string;
  referenceKind?: ReferenceKind;
}

/** A library FB member as read from its manifest. */
interface LibraryField extends LibraryFieldShape {
  name: string;
  type: string;
}

/**
 * Information about a located variable for code generation.
 */
interface LocatedVarDescriptor {
  varName: string;
  address: string;
  area: "Input" | "Output" | "Memory";
  size: "Bit" | "Byte" | "Word" | "DWord" | "LWord";
  byteIndex: number;
  bitIndex: number;
  typeName: string;
  programName: string;
  /**
   * IEC index of the array element this descriptor binds, for a located
   * ARRAY. Absent for a scalar.
   *
   * A located array is emitted as one descriptor PER ELEMENT, laid out over
   * consecutive addresses -- `AT %MW60 : ARRAY [0..66] OF WORD` becomes 67
   * descriptors at %MW60..%MW126. The descriptor table is flat and carries no
   * notion of an aggregate, so the element index is what tells the pointer
   * initialiser to bind `arr[i]` rather than `arr` (openplc-editor#565).
   */
  elementIndex?: number;
}

/** A library function's parameter, as `registerLibraryFunctions` keeps it. */
interface LibraryFunctionParam {
  name: string;
  type: string;
  direction?: string;
  /** An input's declared initial value, as ST text. */
  initialValue?: string;
  maxLength?: number;
  arrayDimensions?: Array<{ start: number; end: number }>;
  elementTypeName?: string;
  elementMaxLength?: number | string;
  /** On an in-out: `VAR_IN_OUT CONSTANT` (CODESYS), only read. */
  readOnly?: true;
}

/** The declared type of a library function's parameter. */
function libraryParamTypeRef(p: LibraryFunctionParam): TypeReference {
  return {
    kind: "TypeReference",
    sourceSpan: createDefaultSourceSpan(),
    name: p.type,
    isReference: false,
    referenceKind: "none",
    ...(p.maxLength !== undefined ? { maxLength: p.maxLength } : {}),
    ...(p.arrayDimensions !== undefined
      ? { arrayDimensions: p.arrayDimensions }
      : {}),
    ...(p.elementTypeName !== undefined
      ? { elementTypeName: p.elementTypeName }
      : {}),
    ...(p.elementMaxLength !== undefined
      ? { elementMaxLength: p.elementMaxLength }
      : {}),
  } as TypeReference;
}

/** The standard functions that take an enumerated type itself (IEC 61131-3 Table 38). */
const ENUM_TYPE_STD_FUNCTIONS = new Set(["SEL", "MUX", "EQ", "NE"]);

/** Standard-function parameter constraints that admit elementary types only. */
const ELEMENTARY_CATEGORY_CONSTRAINTS = new Set<string>([
  "ANY_ELEMENTARY",
  "ANY_MAGNITUDE",
  "ANY_NUM",
  "ANY_INT",
  "ANY_REAL",
  "ANY_BIT",
]);

/** How a POU body reaches one `GlobalVar<V>`: its VAR_EXTERNAL pointer. */
interface GlobalRef {
  /** Member-access prefix: `G->`. */
  acc: string;
  /** Struct / array / FB / derived type: accessed through with_lock(). */
  composite: boolean;
}

/**
 * Parse a located variable address and return descriptor info.
 */
function parseLocatedAddress(address: string): {
  area: "Input" | "Output" | "Memory";
  size: "Bit" | "Byte" | "Word" | "DWord" | "LWord";
  byteIndex: number;
  bitIndex: number;
} | null {
  const match = address.match(/^%([IQM])([XBWDL]?)(\d+)(?:\.(\d+))?$/i);
  if (!match) return null;

  const areaChar = match[1]!.toUpperCase();
  const sizeChar = match[2]?.toUpperCase() || "X";
  const byteIndex = parseInt(match[3]!, 10);
  const bitIndex = match[4] ? parseInt(match[4], 10) : 0;

  const areaMap: Record<string, "Input" | "Output" | "Memory"> = {
    I: "Input",
    Q: "Output",
    M: "Memory",
  };

  const sizeMap: Record<string, "Bit" | "Byte" | "Word" | "DWord" | "LWord"> = {
    X: "Bit",
    B: "Byte",
    W: "Word",
    D: "DWord",
    L: "LWord",
  };

  const area = areaMap[areaChar];
  const size = sizeMap[sizeChar];

  if (!area || !size) return null;

  return {
    area,
    size,
    byteIndex,
    bitIndex,
  };
}

// =============================================================================
// Code Generation Options
// =============================================================================

/**
 * Options for code generation.
 */
export interface CodeGenOptions {
  /** Include #line directives for debugging */
  lineDirectives: boolean;

  /** Include ST source as comments */
  sourceComments: boolean;

  /** Indentation string (default: 4 spaces) */
  indent: string;

  /** Line ending (default: \n) */
  lineEnding: string;

  /** Header filename to use in #include directive (default: "generated.hpp") */
  headerFileName: string;

  /** Additional library headers to include in the generated header */
  libraryHeaders: string[];

  /** Extra `#include "..."` lines to emit at the top of every per-POU
   *  translation unit (after the shared header include). Used by the
   *  editor to plumb in `c_blocks.h` so POU bodies that reference
   *  user-defined C/C++ block structs and extern functions resolve. */
  pouIncludes: string[];

  /** Whether this is a test build (adds mock infrastructure to FB classes) */
  isTestBuild: boolean;

  /**
   * Emit linked libraries' code apart from the unit's own: their declarations
   * in a libraries header that the unit's header includes, and each library's
   * implementation in its own translation unit that includes only that header.
   * A library's object then stays valid while the unit's own code changes.
   */
  separateLibraryFiles?: boolean;

  /**
   * Compile instance paths and globals of `instance_paths` POUs as `strucpp::external_read` / `external_write`
   * calls, and emit neither the programs, the configurations nor the globals.
   */
  externalInstancePaths?: boolean;

  /** With `externalInstancePaths`: the source files whose programs, configurations and globals the host owns. */
  externalSources?: readonly string[];

  /** Global constants injected as constexpr into the header preamble (before namespace) */
  globalConstants: Record<string, number>;

  /** ST source filename for #line directives (default: "main.st") */
  fileName: string;

  /** Override filename used in #line directives (absolute path for debugger).
   *  Falls back to fileName when not set. */
  lineDirectiveFileName?: string;

  /** Emit `//@chunk:begin/end:<kind>:<NAME>` comment markers around each
   *  top-level declaration in both header and cpp output. The library
   *  compiler uses these to slice emitted code into per-symbol chunks
   *  for function-level tree-shaking. Off by default — production
   *  compiles produce identical output regardless. */
  emitChunkMarkers?: boolean;

  /** See `CompileOptions.libraryCompile`: methods stay virtual. */
  libraryCompile?: boolean;

  /** Sources reach the methods of every visibility (CompileOptions.seesInside). */
  seesInside?: boolean;

  /** See `CompileOptions.plcDataBlock`: the configuration's globals and the
   *  configuration live in one runtime-allocated `PlcData` block. */
  plcDataBlock?: boolean;
}

/**
 * How each IEC temporal type is exchanged with an integer, per CODESYS.
 *
 * `toUnit` converts our internal representation to the unit a conversion must
 * yield; `fromUnit` converts back. `undefined` means the internal
 * representation already IS that unit, so no call is emitted.
 *
 * Internally every temporal type is nanoseconds since its own zero, except
 * DATE, which is whole days. CODESYS uses 32-bit seconds for DATE and DT,
 * 32-bit milliseconds for TOD and TIME, and 64-bit nanoseconds for all four
 * `L` variants — so the `L` rows are pass-through and the rest scale.
 *
 * One table rather than a chain of `if`s because the two directions have to
 * agree: OSCAT converts out and back inside a single expression, and a unit
 * that disagreed between them would round-trip to nonsense. See DOPE-618.
 */
interface TemporalUnitInfo {
  /** internal → CODESYS unit, for a temporal source. */
  toUnit: string | undefined;
  /** CODESYS unit → internal, for a temporal target. */
  fromUnit: string | undefined;
}

const TEMPORAL_CONVERSION_UNITS = new Map<string, TemporalUnitInfo>([
  // milliseconds
  ["TIME", { toUnit: "TIME_TO_MS", fromUnit: "TIME_FROM_MS" }],
  ["TOD", { toUnit: "TOD_TO_MS", fromUnit: "TOD_FROM_MS" }],
  ["TIME_OF_DAY", { toUnit: "TOD_TO_MS", fromUnit: "TOD_FROM_MS" }],
  // seconds
  ["DT", { toUnit: "DT_TO_SECONDS", fromUnit: "DT_FROM_SECONDS" }],
  ["DATE_AND_TIME", { toUnit: "DT_TO_SECONDS", fromUnit: "DT_FROM_SECONDS" }],
  ["DATE", { toUnit: "DATE_TO_SECONDS", fromUnit: "DATE_FROM_SECONDS" }],
  ["D", { toUnit: "DATE_TO_SECONDS", fromUnit: "DATE_FROM_SECONDS" }],
  // nanoseconds — the 64-bit variants. TIME, TOD and DT are already stored in
  // nanoseconds, so those need no call at all; DATE is stored in days and
  // still has to be scaled.
  ["LTIME", { toUnit: undefined, fromUnit: undefined }],
  ["LTOD", { toUnit: undefined, fromUnit: undefined }],
  ["LTIME_OF_DAY", { toUnit: undefined, fromUnit: undefined }],
  ["LDT", { toUnit: undefined, fromUnit: undefined }],
  ["LDATE_AND_TIME", { toUnit: undefined, fromUnit: undefined }],
  ["LDATE", { toUnit: "DATE_TO_NS", fromUnit: "DATE_FROM_NS" }],
]);

/**
 * Numeric and bit-string targets for the `TO_*` family — i.e. every elementary
 * type whose runtime representation is "just an integer or a float."
 *
 * Gates BOTH directions of the temporal scaling. A temporal source is scaled
 * only when the target is in here; a numeric source is scaled into a temporal
 * target only when the SOURCE is in here. STRING / WSTRING need a format
 * pipeline rather than a scale, and temporal types stay out so that
 * temporal→temporal conversions are left alone.
 *
 * This set and `TEMPORAL_CONVERSION_UNITS` are disjoint, which is what makes
 * the two directions mutually exclusive: no type is both a temporal type and a
 * numeric target.
 */
const NUMERIC_OR_BIT_CONVERSION_TARGETS = new Set([
  "BOOL",
  "SINT",
  "INT",
  "DINT",
  "LINT",
  "USINT",
  "UINT",
  "UDINT",
  "ULINT",
  "REAL",
  "LREAL",
  "BYTE",
  "WORD",
  "DWORD",
  "LWORD",
]);

/**
 * Default code generation options.
 */
export const defaultCodeGenOptions: CodeGenOptions = {
  lineDirectives: false,
  sourceComments: true,
  indent: "    ",
  lineEnding: "\n",
  headerFileName: "generated.hpp",
  libraryHeaders: [],
  pouIncludes: [],
  isTestBuild: false,
  globalConstants: {},
  fileName: "main.st",
};

// =============================================================================
// Code Generation Result
// =============================================================================

/**
 * Result of code generation.
 */
export interface CodeGenResult {
  /**
   * One emit bucket per output file. Always contains
   * `configuration.cpp` (library preambles, located-var defs,
   * configuration glue) plus one `pou_<NAME>.cpp` per program/FB/
   * function. The single-string `cppCode` is the legacy concatenated
   * view — derived from this map by the public `compile()` wrapper.
   */
  cppFiles: Array<{ name: string; content: string }>;

  /** Generated C++ implementation code (concatenation of cppFiles). */
  cppCode: string;

  /** Generated C++ header code */
  headerCode: string;

  /** The libraries header, written next to the unit's header, when `separateLibraryFiles` is set. */
  libraryHeader?: { name: string; content: string };

  /** Line mapping from ST to C++ implementation lines */
  lineMap: Map<number, LineMapEntry>;

  /** Line mapping from ST to C++ header lines */
  headerLineMap: Map<number, LineMapEntry>;

  /** Warnings emitted during code generation */
  warnings: Array<{
    message: string;
    line?: number;
    column?: number;
    file?: string;
  }>;
}

// =============================================================================
// Code Generator
// =============================================================================

/**
 * C++ code generator for IEC 61131-3 programs.
 */

/** Marks a TU STruC++ generated; see {@link guardedIdentifiers}. */
export const GENERATED_TU_MACRO = "STRUCPP_GENERATED_TU";
const MACRO_GUARD_PLACEHOLDER = "// @@STRUCPP_MACRO_GUARD@@";

/** Macros the STruC++ runtime headers define. Never removed. */
const RUNTIME_MACROS = new Set([
  "IEC_REGISTER_FUNDAMENTAL_WIDTH",
  "IEC_REGISTER_SIGNED_FUNDAMENTAL",
  "IEC_REGISTER_UNSIGNED_FUNDAMENTAL",
  "STRUCPP_DEBUG_FLASH",
  "STRUCPP_IEC_GLOBAL_HPP",
  "STRUCPP_V4_EXPORT",
]);

/**
 * The upper-case identifiers a block of generated declarations uses, sorted.
 * ST identifiers are emitted upper case, so this is every ST name in them
 * plus runtime type names (IEC_REAL, …), which no platform defines and which
 * removing as a macro does not touch. Preprocessor lines and comments are
 * skipped; the runtime's own macros and reserved names are never included.
 */
export function guardedIdentifiers(lines: readonly string[]): string[] {
  const names = new Set<string>();
  for (const line of lines) {
    const code = line.replace(/\/\/.*$/, "");
    if (/^\s*#/.test(code)) continue;
    for (const m of code.matchAll(
      /"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|\b[A-Z][A-Z0-9_]*\b/g,
    )) {
      const name = m[0];
      if (name.startsWith('"') || name.startsWith("'")) continue;
      if (RUNTIME_MACROS.has(name) || name.startsWith("STRUCPP_")) continue;
      names.add(name);
    }
  }
  return [...names].sort();
}

/**
 * A libraries header (`separateLibraryFiles`) with its macro guard, the
 * `push_macro`/`#undef` pairs and the `pop_macro` lines, recomputed from the
 * declarations its namespace still holds. For a tool that splits a library
 * into parts and keeps in each part's copy of the header only the
 * declarations that part reaches: the copy then guards only those names, so
 * it does not change when a declaration it does not hold does. The guard of
 * an unchanged header is the one it has. A text without that guard, or
 * without one namespace, is returned unchanged.
 */
export function reguardLibraryHeader(header: string): string {
  const eol = header.includes("\r\n") ? "\r\n" : "\n";
  const lines = header.split(eol);
  const pushOf = (line: string | undefined): string | undefined =>
    /^#pragma push_macro\("(\w+)"\)$/.exec(line ?? "")?.[1];
  const first = lines.findIndex(
    (line, i) =>
      pushOf(line) !== undefined && lines[i + 1] === `#undef ${pushOf(line)}`,
  );
  if (first < 0) return header;
  let pushEnd = first;
  while (
    pushOf(lines[pushEnd]) !== undefined &&
    lines[pushEnd + 1] === `#undef ${pushOf(lines[pushEnd])}`
  ) {
    pushEnd += 2;
  }
  const open = lines.findIndex(
    (line, i) => i >= pushEnd && /^namespace \w+ \{$/.test(line),
  );
  const last = (match: (line: string) => boolean): number => {
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (line !== undefined && match(line)) return i;
    }
    return -1;
  };
  const close = last((line) => line.startsWith("}  // namespace "));
  const popStart = last((line) => line === `#ifndef ${GENERATED_TU_MACRO}`);
  if (open < 0 || close < open || popStart < close) return header;
  let popEnd = popStart + 1;
  while (/^#pragma pop_macro\("\w+"\)$/.test(lines[popEnd] ?? "")) popEnd++;
  if (lines[popEnd] !== "#endif") return header;
  const guarded = guardedIdentifiers(lines.slice(open + 1, close));
  return [
    ...lines.slice(0, first),
    ...guarded.flatMap((m) => [`#pragma push_macro("${m}")`, `#undef ${m}`]),
    ...lines.slice(pushEnd, popStart + 1),
    ...guarded.map((m) => `#pragma pop_macro("${m}")`),
    ...lines.slice(popEnd),
  ].join(eol);
}

/**
 * True when a global of this declared type is accessed whole through `read()` / `write()`; struct, array and
 * function-block globals go through `with_lock`, as for VAR_EXTERNAL.
 */
function isScalarGlobal(type: TypeReference): boolean {
  return type.arrayDimensions === undefined && isElementaryType(type.name);
}

/**
 * The typed time functions of IEC 61131-3 Table 35 that have no runtime
 * function of their own: their operator, result type, and whether the
 * operands are dates (stored in days).
 */
const TYPED_TIME_FUNCTIONS: Record<string, [string, string, boolean]> = {
  ADD_LTIME: ["+", "LTIME", false],
  SUB_LTIME: ["-", "LTIME", false],
  MUL_LTIME: ["*", "LTIME", false],
  DIV_LTIME: ["/", "LTIME", false],
  ADD_TOD_TIME: ["+", "TOD", false],
  ADD_LTOD_LTIME: ["+", "LTOD", false],
  ADD_DT_TIME: ["+", "DT", false],
  ADD_LDT_LTIME: ["+", "LDT", false],
  SUB_DATE_DATE: ["-", "TIME", true],
  SUB_LDATE_LDATE: ["-", "LTIME", true],
  SUB_TOD_TIME: ["-", "TOD", false],
  SUB_LTOD_LTIME: ["-", "LTOD", false],
  SUB_TOD_TOD: ["-", "TIME", false],
  SUB_LTOD_LTOD: ["-", "LTIME", false],
  SUB_DT_TIME: ["-", "DT", false],
  SUB_LDT_LTIME: ["-", "LDT", false],
  SUB_DT_DT: ["-", "TIME", false],
  SUB_LDT_LDT: ["-", "LTIME", false],
};

/** IEC 61131-3 Table 30. */
const SHIFT_FUNCTIONS: ReadonlySet<string> = new Set([
  "SHL",
  "SHR",
  "ROL",
  "ROR",
]);

/** IEC 61131-3 Table 37. */
const ENDIAN_FUNCTIONS = new Set([
  "TO_BIG_ENDIAN",
  "TO_LITTLE_ENDIAN",
  "FROM_BIG_ENDIAN",
  "FROM_LITTLE_ENDIAN",
]);

/** The types whose bytes TO_BIG_ENDIAN turns around (IEC 61131-3 6.6.2.5.13): integers and bit strings of 16 bits or more, REAL, LREAL, WCHAR and the durations. */
const BYTE_ORDER_TYPES = new Set([
  "INT",
  "UINT",
  "DINT",
  "UDINT",
  "LINT",
  "ULINT",
  "WORD",
  "DWORD",
  "LWORD",
  "REAL",
  "LREAL",
  "WCHAR",
  "TIME",
  "LTIME",
]);

export class CodeGenerator {
  /** UPPER names of the function blocks some block EXTENDS: the project's
   *  and the libraries'. */
  private extendedFbNames: Set<string> = new Set();
  /** The block each library block EXTENDS, by upper-case name. */
  private libraryFbExtends: Map<string, string> = new Map();

  private options: CodeGenOptions;

  /**
   * One emit bucket per output .cpp file. The codegen splits POU
   * implementations across files so the runtime build can run
   * `make -j$(nproc)` and ccache can keep .o files for unchanged
   * POUs across rebuilds. `output` always points at the bucket for
   * the currently-active file; `setOutputFile` swaps it. The
   * bucket map preserves insertion order, which determines emit
   * order for the legacy `cppCode` concatenation.
   */
  private outputFiles: Map<string, string[]> = new Map();
  protected output: string[] = []; // currently-active bucket
  private currentLine = 1; // line counter within currently-active file

  private headerOutput: string[] = [];
  /** The libraries header, when `separateLibraryFiles` moved the libraries out of the unit's header. */
  private libraryHeader: { name: string; content: string } | undefined;
  /** Library chunks held back to follow program blocks (see generateHeader). */
  private deferredLibraryChunkNames = new Set<string>();
  /** Header line index of each C stdlib macro's `#ifdef`/`#undef`/`#endif` triple, by macro name. */
  private stdlibUndefLines = new Map<string, number>();
  private lineMap: Map<number, LineMapEntry> = new Map();
  private headerLineMap: Map<number, LineMapEntry> = new Map();
  private currentHeaderLine = 1;
  private projectModel?: ProjectModel;

  /** Track located variables for descriptor array generation */
  private locatedVars: LocatedVarDescriptor[] = [];

  /** UPPER(name) → access for the current PROGRAM / FUNCTION_BLOCK body's
   *  VAR_EXTERNAL globals (set while that body is emitted). */
  private globalRefs: Map<string, GlobalRef> = new Map();

  /** Set while an expression is rendered inside one global's with_lock():
   *  reads of that global render through `(*__glk)`; any other lock-taking
   *  sub-expression is evaluated by `hoist` into a temporary before the lock. */
  private lockCtx:
    | { rootUpper: string; hoist: (code: string) => string }
    | undefined;

  /** Set while a call is emitted under the call lock (withCallLock): the
   *  globals already held in its scope (GlobalHold). */
  private callLockHeld: Set<string> | undefined;

  /** Store AST for looking up program bodies when using project model */
  protected ast?: CompilationUnit;

  /** Current function name (for redirecting function name := to result variable) */
  private currentFunctionName: string | undefined;

  /** Standard function registry for name mapping and conversion resolution */
  private stdRegistry: StdFunctionRegistry;

  /** Warnings collected during code generation */
  private codegenWarnings: Array<{
    message: string;
    line?: number;
    column?: number;
    file?: string;
  }> = [];

  /** Counter for generating unique temporary variable names */
  private tempVarCounter = 0;

  /**
   * Stack of loop exit labels for EXIT codegen. C++ `break` only escapes the
   * innermost switch/loop, so `EXIT` inside a `CASE` nested in a loop must
   * goto past the loop instead. Each loop pushes a fresh label; an inner
   * `EXIT` records `used=true` so the closing emitter only writes the label
   * when something jumps to it.
   */
  /** The __TRY blocks with a __FINALLY around a statement: what leaves one runs it first (generateTryStatement). */
  private tryStack: Array<{
    id: number;
    loops: number;
    taken: Set<"return" | "exit" | "continue">;
  }> = [];
  private tryNo = 0;
  private loopExitLabelStack: Array<{ name: string; used: boolean }> = [];
  private loopExitLabelCounter = 0;

  /** Current statement indent level (set by generateStatement before expression generation) */
  private currentStatementIndent = "    ";

  /** Set of known function block type names (upper case) for FB instance detection */
  protected knownFBTypes: Set<string> = new Set();

  /** Set of known interface type names (upper case) */
  protected knownInterfaceTypes: Set<string> = new Set();

  /** Set of known struct/UDT type names (upper case) */
  protected knownStructTypes: Set<string> = new Set();
  /** UPPER(names) of STRUCT types that got a layout table beside them, so a
   *  generic argument can hand its callee a descriptor. Not every struct
   *  qualifies — see type-descriptor-gen.ts. */
  protected describedStructTypes: Set<string> = new Set();
  /** UPPER(name) → definition, for walking a STRUCT's members without a
   *  symbol-table round trip. Populated alongside `knownStructTypes`. */
  protected structDefs: Map<
    string,
    import("../frontend/ast.js").StructDefinition
  > = new Map();

  /** Classifies a declared type into TYPE_CLASS. Shared with the struct
   *  descriptors so `__VARINFO(x)` and a member's descriptor answer
   *  identically for the same type. */
  protected typeClassifier: TypeClassifier = new TypeClassifier([]);

  /** Map of enum type name (upper case) → set of member names (upper case) for :: emission */
  protected enumTypeMembers: Map<string, Set<string>> = new Map();

  /** Reverse map: enum member name (upper case) → owning enum type (for bare enum qualification) */
  protected enumMemberToType: Map<string, EnumMemberEntry> = new Map();

  /** Lazily built hooks for structure-initializer lowering (see getStructInitEmitter). */
  private structInitEmitter?: StructInitEmitter;

  /** Lazily built type names of the file-level VAR_GLOBALs, by upper-case name (see fileScopeGlobalTypes). */
  private fileScopeGlobalTypeCache?: Map<string, string>;

  /** Library FB field type map: "FBNAME.FIELDNAME" → type name (for field mangling in test codegen) */
  private libraryFBFieldTypes: Map<string, string> = new Map();

  /** Extended type metadata for library FB fields (array dims, reference kind) */
  private libraryFBFieldTypeRefs: Map<string, LibraryFieldShape> = new Map();

  /** Parameters of the linked libraries' functions with a concrete signature, by upper-case name. */
  private libraryFunctionBlocks: Map<string, readonly VarBlock[]> = new Map();

  /** Set of known program type names (upper case) for program invocation detection */
  protected knownProgramTypes: Set<string> = new Set();

  /** Map of variable name (upper case) → type name (original case) for current scope */
  protected currentScopeVarTypes: Map<string, string> = new Map();

  /** Map of variable name (upper case) → referenceKind ("ref_to" | "reference_to"
   *  | "pointer_to") for current scope. Only reference/pointer vars are present;
   *  used e.g. to pick the correct lowering for a REF= rebind. */
  protected currentScopeVarRefKinds: Map<string, string> = new Map();

  /** UPPER(name) -> the spelling the declaration used, for the scope being
   *  generated. Everything else matches on the folded name; this exists for
   *  the descriptor strings a callee reads back — `IEC_ANY::NAME` and
   *  `TYPENAME` — which report the name as declared. */
  protected currentScopeDeclaredNames: Map<string, string> = new Map();

  /** Map of variable name (upper case) → declared type, for current scope. */
  protected currentScopeVarTypeRefs: Map<string, TypeReference> = new Map();

  /** Parent class name of current FB (for SUPER resolution) */
  private currentFBExtends: string | undefined;

  /** Map of UPPER(typeName).UPPER(methodName) → declared method name for case normalization */
  protected methodNameMap: Map<string, string> = new Map();

  /** Map of UPPER(interfaceName) → Set of UPPER(methodName) for variable/method collision detection */
  protected interfaceMethodsByInterface: Map<string, Set<string>> = new Map();

  /** Map of UPPER(typeName).UPPER(propName) → declared property name for property access codegen */
  protected propertyNameMap: Map<string, string> = new Map();
  /** Names of the top-level VAR_GLOBAL variables (see isVariableInScope). */
  private topLevelGlobalNames: Set<string> | undefined;

  /** Current FB name (set during generateFBImplementation for property resolution) */
  private currentFBName: string | undefined;

  /** Mapping of member names (upper case) that collide with their type name
   *  or interface method names to mangled names (e.g., SENSOR → SENSOR_) */
  private memberMangledNames: Map<string, string> = new Map();

  /** Interface method names for the current FB (UPPER case), used for variable/method collision detection */
  private currentFBInterfaceMethods: Set<string> = new Set();

  /** Map of UPPER(fbName) → Set of UPPER(interfaceMethodName) for external field access mangling */
  protected fbInterfaceMethodNames: Map<string, Set<string>> = new Map();

  /** Current FB's var blocks, kept so method scopes can see FB member types */
  private currentFBVarBlocks: CompilationUnit["programs"][0]["varBlocks"] = [];

  /** Topologically sorted function blocks (computed once in generate(), used by header + impl) */
  private sortedFBs: CompilationUnit["functionBlocks"] = [];

  /** UPPER(typeName) → the function block classes a structure must follow. */
  private fbBearingTypeDeps: Map<string, Set<string>> = new Map();

  /** Those types, until the classes they name have been emitted. */
  private pendingFbBearingTypes: CompilationUnit["types"] = [];
  /**
   * The one definition of each configuration VAR_GLOBAL, emitted into
   * configuration.cpp. The header only declares them — see
   * emitFileScopeGlobals.
   */
  private fileScopeGlobalDefinitions: string[] = [];
  /**
   * With `plcDataBlock`: the member declaration of each configuration
   * VAR_GLOBAL inside `PlcData`, in the order the header would have declared
   * them.
   */
  private plcDataMembers: string[] = [];
  /** Upper-cased names of every variable the unit declares (see runtimeFunction). */
  private declaredVariableNames = new Set<string>();

  /** UPPER(name) of every type a library declares, from its `type` chunks. */
  private libraryTypeNames: Set<string> = new Set();

  /** UPPER(typeName) of every structure that reaches one of those. */
  private libraryTypeBearingTypes: Set<string> = new Set();

  /** UPPER(name) → a library STRUCT whose emitted chunk defines its layout
   *  table, so a project STRUCT holding one can point at it. */
  private libraryDescribedStructs: Map<
    string,
    import("./type-descriptor-gen.js").ExternalStruct
  > = new Map();

  /** The layout-table definitions of the project's STRUCTs, declared `extern`
   *  in the header and defined once in configuration.cpp. */
  private typeDescriptorDefinitions: Array<{
    typeName: string;
    lines: string[];
  }> = [];

  /** Project STRUCTs given a layout table by an earlier type batch. */
  private describedProjectStructs: Array<
    import("./type-descriptor-gen.js").ExternalStruct
  > = [];

  /** Per-archive reachable-chunk emission state.
   *
   *  Built by `addLibraryChunks` — one entry per library the consumer
   *  pulled at least one chunk from. The emission loop iterates this
   *  in insertion order (= the order index.ts hands archives over,
   *  which is library load order). For each library, only chunks
   *  whose name appears in `reachable` are emitted; the array order
   *  matches the library's `chunks[]` declaration order so symbol
   *  layout in the user's `generated.hpp` is stable across builds. */
  /** Library chunks held back until the program blocks they hold are
   *  declared (see the library emission in the header), and those blocks. */
  private deferredLibraryChunks: Array<{
    library: string;
    chunk: LibraryChunk;
  }> = [];
  private deferredNeeds = new Set<string>();

  /** The program function blocks the held-back library chunks need, with
   *  everything those hold or extend (names upper case). */
  private deferredClosure(): Set<string> {
    const byName = new Map(
      this.sortedFBs.map((fb) => [fb.name.toUpperCase(), fb]),
    );
    const out = new Set<string>();
    const stack = [...this.deferredNeeds];
    while (stack.length > 0) {
      const name = stack.pop()!;
      if (out.has(name) || !byName.has(name)) continue;
      out.add(name);
      const fb = byName.get(name)!;
      for (const block of fb.varBlocks) {
        for (const decl of block.declarations) {
          const t = decl.type.name.toUpperCase();
          if (byName.has(t)) stack.push(t);
          for (const held of this.fbBearingTypeDeps.get(t) ?? []) {
            if (byName.has(held)) stack.push(held);
          }
        }
      }
      if (fb.extends) stack.push(fb.extends.toUpperCase());
    }
    return out;
  }

  private libraryEmissions: Array<{
    archive: StlibArchive;
    reachable: Set<string>;
  }> = [];

  /** Map of UPPER(fbTypeName) → ordered VAR_INPUT parameter names (UPPER case).
   *  Used to resolve positional arguments in FB invocations. */
  private fbInputParams: Map<string, string[]> = new Map();

  /** UPPER(fbTypeName) → UPPER(paramName) → its generic type (`ANY`,
   *  `ANY_INT`, …). Such a parameter takes an `IEC_ANY` built at the call
   *  site, not the argument's value. Local and library FBs alike. */
  private fbGenericParams: Map<string, Map<string, string>> = new Map();

  /** UPPER(fbTypeName) → its VAR_IN_OUT parameters declared `ARRAY [*] OF …`.
   *  Such a parameter is an `ArrayView` onto the caller's array, so it needs
   *  no copy back and cannot have one: view and array are distinct types. */
  private fbVlaInoutParams: Map<string, Set<string>> = new Map();

  /** Map of UPPER(fbTypeName) → VAR_IN_OUT parameters whose type is a function
   *  block. Those are pointer members bound to the caller's own instance, so a
   *  call through one drives the caller's block rather than a copy. */
  private fbRefInoutParams: Map<string, Set<string>> = new Map();

  /** The FB-typed inout parameters of the POU being generated, so a use of one
   *  inside the body dereferences the pointer. */
  private currentRefInouts: Set<string> = new Set();

  /** The value (not FB-typed, not `ARRAY [*]`) in-outs of the FB being
   *  generated: `strucpp::InOut<V>` members, reached through `.var()`. */
  private currentValueInouts: Set<string> = new Set();
  /** In a method or property: it may be called before the block, whose call binds the in-outs. */
  private inOutsMayBeUnbound = false;
  /** The in-outs a variable of the method hides, for THIS^.name. */
  private hiddenInOuts = new Map<string, { code: string; type?: string }>();

  /** UPPER(FB type) of library blocks from an archive built before in-outs
   *  were bound by reference: their in-outs are plain members, so a call copies
   *  them in and back as it always did. */
  private fbInoutsByCopy: Set<string> = new Set();

  /** Warnings about the archives themselves, raised when they are registered
   *  (before `generate`, which starts its own warning list). */
  private libraryArchiveWarnings: Array<{ message: string }> = [];

  /** Enums an imported library declares, with their members.
   *
   *  Merged into the bare-enumerator lookup that `generate()` builds, which is
   *  otherwise the project's own types only — so a member of a library enum
   *  would emit unqualified and fail to compile. */
  private libraryEnumDescriptors: Array<{ name: string; members: string[] }> =
    [];

  /** Every enumerated type an imported library declares, for the STRUCT
   *  layout tables of a project type holding one. */
  private libraryEnumNames: string[] = [];

  /** Map of UPPER(functionName) → UPPER(paramName) → the generic type it was
   *  declared with.
   *
   *  FUNCTION is the third scope CODESYS declares a generic in, and a call to
   *  one needs the same descriptor an FB or method call builds. */
  private functionGenericParams: Map<string, Map<string, string>> = new Map();

  /** Map of UPPER(functionName) → its parameter names in declaration order,
   *  so a positional argument can be matched to the parameter it fills. */
  private functionParamOrder: Map<string, string[]> = new Map();

  /** UPPER(library function) → its parameters as the manifest lists them, so a
   *  call that leaves out a trailing VAR_OUTPUT / VAR_IN_OUT gets a temporary,
   *  as a call of a function in the project does. */
  private libraryFunctionParams: Map<string, LibraryFunctionParam[]> =
    new Map();

  /** UPPER(functionName) → its VAR_IN_OUT and VAR_OUTPUT parameters (UPPER),
   *  which the C++ function takes by reference. */
  private functionByRefParams: Map<string, Set<string>> = new Map();

  /** UPPER names of the functions declared without a return value. */
  private voidFunctions: Set<string> = new Set();
  /** Whether the function being generated has a result (IEC 61131-3 Table 20 3: it may have none). */
  private currentFunctionHasResult = true;

  /** Code that stands in for an argument expression while a call that binds
   *  a shared global by reference is rendered (see renderGlobalByRefCall). */
  private argOverrides: Map<Expression, string> | undefined;

  /** UPPER(POU) → whether running it may take a shared global's lock. */
  private pouLockMemo: Map<string, boolean> = new Map();

  /** Statements re-caching a string length after this one handed a STRING,
   *  WSTRING or a STRUCT holding one to a generic parameter. `raw_ptr()` gives
   *  the characters, not the cached length. Whole statements, because a struct
   *  syncs via `sync_strings()` and a scalar via `sync_length()`. */
  private pendingStringSyncs: string[] = [];

  /** Map of UPPER(fbTypeName) → set of VAR_IN_OUT parameter names (UPPER case).
   *  FB inout params are stored as by-value members with copy-in at the call
   *  site; this set drives the matching copy-back after the call so a callee's
   *  mutations propagate to the caller's variable (true inout semantics).
   *  ARRAY[*] params are left out: their ArrayView member aliases the caller's array. */
  private fbInoutParams: Map<string, Set<string>> = new Map();

  /** UPPER(fbTypeName) → its `VAR_IN_OUT CONSTANT` parameters (CODESYS):
   *  read, never written, by the block, so a call copies nothing back. */
  private fbConstantInoutParams: Map<string, Set<string>> = new Map();

  /** Map of UPPER(fbTypeName) → every parameter name in declaration order, so
   *  an argument given without a name can be matched to the slot it fills. */
  private fbParamOrder: Map<string, string[]> = new Map();

  // IEC_TYPE_BITS and IEC_TYPE_CAT removed — use getTypeBits()/getTypeCategory() from type-utils.ts

  constructor(
    private readonly _symbolTables?: SymbolTables,
    options: Partial<CodeGenOptions> = {},
  ) {
    this.options = { ...defaultCodeGenOptions, ...options };
    this.stdRegistry = new StdFunctionRegistry();
  }

  /** TypeCodeGenerator instance for type mapping */
  private typeCodeGen = new TypeCodeGenerator();

  /** Whether instance paths and `instance_paths` globals compile to host calls. */
  private get externalInstancePaths(): boolean {
    return this.options.externalInstancePaths === true;
  }

  /** Upper-case names of the programs the host owns under external instance paths, which are not emitted. */
  private hostPrograms = new Set<string>();

  /** Upper-case names of the configurations the host owns under external instance paths, which are not emitted. */
  private hostConfigurations = new Set<string>();

  /** A PROGRAM, CONFIGURATION or top-level VAR_GLOBAL block the host owns. */
  private isHostOwned(node: ASTNode): boolean {
    return isHostOwned(node, {
      external: this.externalInstancePaths,
      ...(this.options.externalSources !== undefined
        ? { externalSources: this.options.externalSources }
        : {}),
    });
  }

  /** The unit has an instance path (`external`: or a global) compiled through an `InstancePathRef`. */
  private usesInstancePaths = { external: false, configuration: false };

  /** Get symbol tables (for future use in Phase 3+) */
  get symbolTables(): SymbolTables {
    if (!this._symbolTables) {
      throw new Error("SymbolTables not available (test codegen mode)");
    }
    return this._symbolTables;
  }

  /**
   * Map a variable type name to its C++ type string.
   * Handles VLA synthetic names (__VLA_1D_INT → ArrayView1D<INT_t>)
   * and regular types (INT → IEC_INT).
   */
  protected mapVarTypeToCpp(
    typeName: string,
    maxLength?: number | string,
  ): string {
    // Every generic family is one `IEC_ANY` at the ABI; the family only
    // constrains what the call site may pass. Listed rather than left to the
    // `IEC_<NAME>` rule below: `IEC_ANY_INT` does not exist, and a dot is not
    // a C++ name.
    if (isDeclarableGenericType(typeName) || isAnyDescriptorType(typeName)) {
      return "IEC_ANY";
    }

    // `__SYSTEM.VAR_INFO` — same reason as `__SYSTEM.AnyType` above: a dot is
    // not a C++ name.
    if (isVarInfoType(typeName)) {
      return "strucpp::VAR_INFO";
    }

    // Handle VLA synthetic names: __VLA_{ndims}D_{elementType}
    // Use IECVar-wrapped types to match concrete Array1D<IEC_T, ...> elements
    const vlaMatch = VLA_TYPE_NAME.exec(typeName);
    if (vlaMatch) {
      const ndims = vlaMatch[1];
      const elemType = this.mapVarTypeToCpp(vlaMatch[2]!);
      return `ArrayView${ndims}D<${elemType}>`;
    }
    // Handle parameterized STRING(n) / WSTRING(n) / STRING(CONSTANT_NAME)
    if (maxLength !== undefined) {
      const upper = typeName.toUpperCase();
      if (upper === "STRING") {
        return `IECStringVar<${maxLength}>`;
      }
      if (upper === "WSTRING") {
        return `IECWStringVar<${maxLength}>`;
      }
    }
    // User-defined types fall into two camps:
    //   1. FBs / interfaces / structs / arrays — fields already wrap leaves
    //      in IECVar internally, so the bare class name is used directly.
    //   2. Enums (`enum class`) — the raw C++ enum has no value_/forced_/
    //      forced_value_ layout, so the debugger's `read_impl<int16_t>`
    //      cast walks past the 2-byte enum into adjacent memory and
    //      returns garbage when nearby variables are forced. Use the
    //      `IEC_<name>` wrapper (= `IEC_ENUM<name>`) so enum-typed fields
    //      have proper IECVar shape with forcing support.
    if (this.isUserDefinedType(typeName)) {
      // Programs use Program_NAME class naming convention
      if (this.knownProgramTypes.has(typeName.toUpperCase())) {
        return `Program_${typeName}`;
      }
      if (this.enumTypeMembers.has(typeName.toUpperCase())) {
        return `IEC_${typeName}`;
      }
      return typeName;
    }
    // Elementary types: use the canonical IECVar alias map so names whose
    // wrapper isn't simply `IEC_<NAME>` (e.g. __XWORD → IEC_XWORD) resolve
    // correctly; all standard types map to `IEC_<NAME>` as before.
    return IEC_TO_CPP_VAR_TYPE[typeName.toUpperCase()] ?? `IEC_${typeName}`;
  }

  /**
   * Map a TypeReference to its C++ type string, including parameterized length
   * and pointer/reference qualifiers.
   */
  /**
   * Build a TypeReference shape suitable for emitting a parameter type.
   *
   * Preserves array/pointer metadata (so inline ARRAY parameters become
   * `Array1D<T, L, U>&` and pointer params become `IEC_Ptr<T>&`) and a
   * STRING/WSTRING's declared length, so the callee writes within it. An
   * actual of another length is bound through `strucpp::by_ref`
   * ({@link byRefStringArg}).
   */
  protected toParamTypeRef<T extends TypeShape>(typeRef: T): TypeShape {
    return {
      name: typeRef.name,
      ...(typeRef.maxLength !== undefined
        ? { maxLength: typeRef.maxLength }
        : {}),
      ...(typeRef.arrayDimensions !== undefined
        ? { arrayDimensions: typeRef.arrayDimensions }
        : {}),
      ...(typeRef.elementTypeName !== undefined
        ? { elementTypeName: typeRef.elementTypeName }
        : {}),
      // An array of STRING(n) binds only an array of STRING(n): the element
      // keeps its length (only a scalar string is widened).
      ...(typeRef.elementMaxLength !== undefined
        ? { elementMaxLength: typeRef.elementMaxLength }
        : {}),
      ...(typeRef.elementReferenceChain !== undefined
        ? { elementReferenceChain: typeRef.elementReferenceChain }
        : {}),
      ...(typeRef.referenceKind !== undefined
        ? { referenceKind: typeRef.referenceKind }
        : {}),
      ...(typeRef.referenceChain !== undefined
        ? { referenceChain: typeRef.referenceChain }
        : {}),
    };
  }

  /**
   * The C++ type of a `VAR_EXTERNAL`, which is a POINTER to the canonical
   * `GlobalVar<V>` rather than a parameter.
   *
   * Not `toParamTypeRef`: that widens `STRING(n)`, which a parameter may do
   * and a pointer may not. All three emission sites use this.
   */
  private externalTypeRefCpp(ext: {
    typeName: string;
    maxLength?: number | string;
    arrayDimensions?: Array<{ start: number; end: number }>;
    elementTypeName?: string;
    referenceKind?: string;
  }): string {
    return this.mapTypeRefToCpp(this.projectVarToTypeRef(ext));
  }

  /**
   * Convert a project-model record (ProjectVarDeclaration /
   * VarExternalDeclaration) into a TypeReference shape suitable for
   * `mapTypeRefToCpp` / `toParamTypeRef`. Project-model records keep the
   * type name in `.typeName` and reserve `.name` for the variable name;
   * this helper rewires the fields so the shape matches what the
   * type-resolution helpers expect.
   */
  private projectVarToTypeRef(
    spec: Omit<TypeShape, "name"> & { typeName: string },
  ): TypeShape {
    return {
      name: spec.typeName,
      ...(spec.maxLength !== undefined ? { maxLength: spec.maxLength } : {}),
      ...(spec.arrayDimensions !== undefined
        ? { arrayDimensions: spec.arrayDimensions }
        : {}),
      ...(spec.elementTypeName !== undefined
        ? { elementTypeName: spec.elementTypeName }
        : {}),
      ...(spec.elementReferenceChain !== undefined
        ? { elementReferenceChain: spec.elementReferenceChain }
        : {}),
      ...(spec.referenceKind !== undefined
        ? { referenceKind: spec.referenceKind }
        : {}),
      ...(spec.referenceChain !== undefined
        ? { referenceChain: spec.referenceChain }
        : {}),
    };
  }

  /**
   * The type a pointer or reference wraps: the raw struct / FB / program name
   * for a user type, the raw value type (`INT_t`) for an elementary one. The
   * wrappers hold an IECVar<T> themselves.
   */
  private rawReferencedType(name: string, maxLength?: number | string): string {
    if (this.isUserDefinedType(name)) {
      return this.knownProgramTypes.has(name.toUpperCase())
        ? `Program_${name}`
        : name;
    }
    return this.typeCodeGen.mapTypeToCpp(name, maxLength);
  }

  protected mapTypeRefToCpp(typeRef: TypeShape): string {
    let baseType: string;

    // Handle inline array types with dimension info
    // Array1D stores T directly — use IECVar-wrapped types for elementary elements
    // and bare names for composites (whose fields already contain IECVar leaves)
    if (typeRef.arrayDimensions && typeRef.elementTypeName) {
      const elemCpp = typeRef.elementReferenceChain
        ? // ARRAY OF POINTER TO / REF_TO: each element is the wrapper a variable gets.
          wrapReferenceChain(
            typeRef.elementReferenceChain,
            this.rawReferencedType(
              typeRef.elementTypeName,
              typeRef.elementMaxLength,
            ),
          )
        : this.isUserDefinedType(typeRef.elementTypeName)
          ? typeRef.elementTypeName
          : // The element's own declared length — `ARRAY [0..3] OF STRING(23)`.
            // Without it every element falls back to the 254-character default.
            this.mapVarTypeToCpp(
              typeRef.elementTypeName,
              typeRef.elementMaxLength,
            );
      baseType = formatArrayType(elemCpp, typeRef.arrayDimensions);
    } else if (
      typeRef.elementMaxLength !== undefined &&
      !typeRef.elementReferenceChain &&
      VLA_TYPE_NAME.test(typeRef.name)
    ) {
      // ARRAY[*] OF STRING(n): a view over elements of that length, the
      // caller's array's own (a 254-character view does not bind to them).
      const [, ndims, elem] = VLA_TYPE_NAME.exec(typeRef.name)!;
      baseType = `ArrayView${ndims}D<${this.mapVarTypeToCpp(elem!, typeRef.elementMaxLength)}>`;
    } else if (
      typeRef.elementReferenceChain &&
      VLA_TYPE_NAME.test(typeRef.name)
    ) {
      // ARRAY[*] OF POINTER TO / REF_TO: a view over the same wrappers.
      const [, ndims, elem] = VLA_TYPE_NAME.exec(typeRef.name)!;
      const elemCpp = wrapReferenceChain(
        typeRef.elementReferenceChain,
        this.rawReferencedType(elem!),
      );
      baseType = `ArrayView${ndims}D<${elemCpp}>`;
    } else {
      baseType = this.mapVarTypeToCpp(
        typeRef.name,
        typeof typeRef.maxLength === "number" ? typeRef.maxLength : undefined,
      );
    }

    if (
      typeRef.referenceKind === "pointer_to" ||
      typeRef.referenceKind === "ref_to" ||
      typeRef.referenceKind === "reference_to"
    ) {
      // Pointer (IEC_Ptr<T>) and reference (IEC_REF_TO<T> / IEC_REFERENCE_TO<T>)
      // wrappers all take the raw element type (not IECVar-wrapped); they wrap
      // an IECVar<T> internally.
      // Array pointer/reference: baseType is already raw (Array1D<...>)
      const elemType =
        typeRef.arrayDimensions && typeRef.elementTypeName
          ? baseType
          : this.rawReferencedType(typeRef.name, typeRef.maxLength);
      // Nested levels (`POINTER TO REF_TO INT`) wrap innermost first.
      return wrapReferenceChain(
        typeRef.referenceChain ?? [typeRef.referenceKind],
        elemType,
      );
    }
    // For STRING(CONSTANT_NAME), emit template with the constant name
    if (typeof typeRef.maxLength === "string") {
      const upper = typeRef.name.toUpperCase();
      if (upper === "STRING") {
        return `IECStringVar<${typeRef.maxLength}>`;
      }
      if (upper === "WSTRING") {
        return `IECWStringVar<${typeRef.maxLength}>`;
      }
    }
    return baseType;
  }

  /**
   * Set the project model for enhanced code generation.
   */
  setProjectModel(model: ProjectModel): void {
    this.projectModel = model;
  }

  /**
   * Register FB type names from libraries so codegen can distinguish
   * FB invocations from regular function calls. Private — use registerLibraryArchives().
   */
  private registerLibraryFBTypes(
    fbs: Array<{
      name: string;
      inputNames: string[];
      inoutNames: string[];
      constantInoutNames?: string[];
      fields: Array<LibraryField>;
    }>,
  ): void {
    for (const fb of fbs) {
      if (
        fb.constantInoutNames !== undefined &&
        fb.constantInoutNames.length > 0
      ) {
        this.fbConstantInoutParams.set(
          fb.name.toUpperCase(),
          new Set(fb.constantInoutNames.map((n) => n.toUpperCase())),
        );
      }
      const fbUpper = fb.name.toUpperCase();
      this.knownFBTypes.add(fbUpper);
      if (fb.inputNames.length > 0) {
        this.fbInputParams.set(
          fbUpper,
          fb.inputNames.map((n) => n.toUpperCase()),
        );
      }
      if (fb.inoutNames.length > 0) {
        this.fbInoutParams.set(
          fbUpper,
          new Set(fb.inoutNames.map((n) => n.toUpperCase())),
        );
      }
      const order = [
        ...fb.inputNames.map((n) => n.toUpperCase()),
        ...fb.inoutNames.map((n) => n.toUpperCase()),
      ];
      if (order.length > 0) this.fbParamOrder.set(fbUpper, order);
      for (const f of fb.fields) {
        this.libraryFBFieldTypes.set(
          `${fbUpper}.${f.name.toUpperCase()}`,
          f.type,
        );
        if (isDeclarableGenericType(f.type)) {
          this.noteGenericParam(fbUpper, f.name, f.type);
        }
        // Store array metadata for inline array type reconstruction
        if (f.arrayDimensions || f.elementTypeName || f.referenceKind) {
          const ref: LibraryFieldShape = {};
          if (f.arrayDimensions) ref.arrayDimensions = f.arrayDimensions;
          if (f.elementTypeName) ref.elementTypeName = f.elementTypeName;
          if (f.referenceKind) ref.referenceKind = f.referenceKind;
          this.libraryFBFieldTypeRefs.set(
            `${fbUpper}.${f.name.toUpperCase()}`,
            ref,
          );
        }
      }
    }
  }

  /**
   * Register type info from library manifests (enum types for :: emission,
   * struct types for known-type detection). Private — use registerLibraryArchives().
   *
   * An ARRAY[*] in-out member of a library block is a view of the caller's array, so it has no copy-back.
   */
  private registerLibraryTypes(
    types: Array<{
      name: string;
      kind: string;
      members?: Array<{ name: string }>;
      attributes?: Array<{ name: string }>;
    }>,
  ): void {
    for (const t of types) {
      const nameUpper = t.name.toUpperCase();
      if (t.kind === "enum") {
        this.libraryEnumNames.push(t.name);
        // The name alone is enough for `::` emission in
        // generateVariableExpression; the members, when the archive carries
        // them, are what lets a bare enumerator be qualified.
        const members = (t.members ?? []).map((m) => m.name);
        if (!this.enumTypeMembers.has(nameUpper)) {
          this.enumTypeMembers.set(
            nameUpper,
            new Set(members.map((m) => m.toUpperCase())),
          );
        }
        if (members.length > 0 && !isQualifiedOnly(t.attributes)) {
          this.libraryEnumDescriptors.push({ name: t.name, members });
        }
      }
      this.knownStructTypes.add(nameUpper);
    }
  }

  /**
   * Register all type and FB metadata from library archives.
   * Single entry point used by both compile() and generateTestMain().
   */
  registerLibraryArchives(archives: StlibArchive[]): void {
    for (const archive of archives) {
      for (const fb of archive.manifest.functionBlocks) {
        if (fb.extends) {
          this.extendedFbNames.add(fb.extends.toUpperCase());
          this.libraryFbExtends.set(fb.name.toUpperCase(), fb.extends);
        }
      }
      this.registerLibraryFBTypes(
        archive.manifest.functionBlocks.map((fb) => {
          const mapVar = (v: LibraryField): LibraryField => {
            const entry: LibraryField = { name: v.name, type: v.type };
            if (v.arrayDimensions) entry.arrayDimensions = v.arrayDimensions;
            if (v.elementTypeName) entry.elementTypeName = v.elementTypeName;
            if (v.referenceKind) entry.referenceKind = v.referenceKind;
            return entry;
          };
          return {
            name: fb.name,
            inputNames: fb.inputs.map((i) => i.name),
            // An ARRAY[*] in-out member is a view of the caller's array: no copy-back.
            inoutNames: fb.inouts
              .filter((i) => !VLA_TYPE_NAME.test(i.type))
              .map((i) => i.name),
            constantInoutNames: fb.inouts
              .filter((i) => i.readOnly === true)
              .map((i) => i.name),
            fields: [
              ...fb.inputs.map(mapVar),
              ...fb.outputs.map(mapVar),
              ...fb.inouts.map(mapVar),
            ],
          };
        }),
      );
      if (archive.manifest.types) {
        this.registerLibraryTypes(archive.manifest.types);
      }
      this.registerLibraryFunctions(archive.manifest.functions);
      if (!archive.manifest.isBuiltin) {
        for (const fn of archive.manifest.functions) {
          const generic = (fn.parameters ?? []).some((p) =>
            p.type.toUpperCase().startsWith("ANY"),
          );
          if (fn.variadic !== undefined || generic) continue;
          const key = fn.name.toUpperCase();
          if (!this.libraryFunctionBlocks.has(key)) {
            this.libraryFunctionBlocks.set(key, libraryFunctionVarBlocks(fn));
          }
        }
      }
    }

    // A block from an archive built before in-outs were bound by reference
    // holds plain copies: its calls keep copying them in and back. Said once
    // per library, so the older build is visible rather than silent.
    for (const archive of archives) {
      const byCopy = archive.manifest.functionBlocks.filter(
        (fb) =>
          fb.implementation === undefined &&
          fb.inouts.length > 0 &&
          fb.inoutsByReference !== true,
      );
      for (const fb of byCopy) this.fbInoutsByCopy.add(fb.name.toUpperCase());
      if (byCopy.length > 0) {
        this.libraryArchiveWarnings.push({
          message:
            `Library '${archive.manifest.name}' was built before VAR_IN_OUT was ` +
            `bound by reference: calls to ${byCopy.map((fb) => fb.name).join(", ")} ` +
            `copy their in-outs in and back, and the debugger shows the copy. ` +
            `Rebuild the library with this STruC++ to bind them to the caller's ` +
            `variable (IEC 61131-3 §3.48).`,
        });
      }
    }

    // An FB-typed inout is a pointer, not a copy. Resolved once every archive
    // is registered, so a type from a later archive still matches.
    for (const archive of archives) {
      for (const fb of archive.manifest.functionBlocks) {
        const fbUpper = fb.name.toUpperCase();
        for (const io of fb.inouts) {
          // An `ARRAY [*] OF …` inout is an ArrayView onto the caller's array,
          // as for a local FB: no copy back (view and array are distinct types).
          if (io.type.toUpperCase().startsWith("__VLA_")) {
            let vlas = this.fbVlaInoutParams.get(fbUpper);
            if (!vlas) {
              vlas = new Set();
              this.fbVlaInoutParams.set(fbUpper, vlas);
            }
            vlas.add(io.name.toUpperCase());
            continue;
          }
          if (!this.knownFBTypes.has(io.type.toUpperCase())) continue;
          let refs = this.fbRefInoutParams.get(fbUpper);
          if (!refs) {
            refs = new Set();
            this.fbRefInoutParams.set(fbUpper, refs);
          }
          refs.add(io.name.toUpperCase());
        }
      }
    }
  }

  /** Record that function `key` takes parameter `name` by reference. */
  private noteFunctionByRefParam(key: string, name: string): void {
    let set = this.functionByRefParams.get(key);
    if (!set) {
      set = new Set();
      this.functionByRefParams.set(key, set);
    }
    set.add(name.toUpperCase());
  }

  /**
   * A library function's parameter order and generic slots, from the manifest
   * rather than the AST. Without the generic slots an argument bound to one is
   * emitted as the variable itself instead of a descriptor.
   */
  private registerLibraryFunctions(
    functions:
      | Array<{
          name: string;
          returnType?: string;
          parameters?: LibraryFunctionParam[];
        }>
      | undefined,
  ): void {
    for (const fn of functions ?? []) {
      const key = fn.name.toUpperCase();
      if (fn.parameters !== undefined && !this.libraryFunctionParams.has(key)) {
        this.libraryFunctionParams.set(key, fn.parameters);
      }
      if (fn.returnType?.toUpperCase() === "VOID") this.voidFunctions.add(key);
      const order: string[] = [];
      for (const param of fn.parameters ?? []) {
        order.push(param.name.toUpperCase());
        if (param.direction === "output" || param.direction === "inout") {
          this.noteFunctionByRefParam(key, param.name);
        }
        // A generic is VAR_INPUT only.
        if (
          param.direction !== "output" &&
          isDeclarableGenericType(param.type)
        ) {
          let params = this.functionGenericParams.get(key);
          if (!params) {
            params = new Map();
            this.functionGenericParams.set(key, params);
          }
          params.set(param.name.toUpperCase(), param.type.toUpperCase());
        }
      }
      if (order.length > 0 && !this.functionParamOrder.has(key)) {
        this.functionParamOrder.set(key, order);
      }
    }
  }

  /** Parameter blocks of a function the unit declares, else of a linked library's function with a concrete signature. */
  private functionVarBlocks(
    nameUpper: string,
  ): readonly VarBlock[] | undefined {
    const own = this.ast?.functions.find(
      (f) => f.name.toUpperCase() === nameUpper,
    );
    return own?.varBlocks ?? this.libraryFunctionBlocks.get(nameUpper);
  }

  /**
   * Hand the codegen a library archive and the set of chunk names
   * the consumer determined to be reachable from the user's AST.
   * Only those chunks are emitted into the final header/cpp.
   *
   * Single per-call entry point: nothing else mutates
   * `libraryEmissions`. The caller (index.ts) computes the reachable
   * set via function-level tree-shake before invoking this method.
   */
  addLibraryChunks(archive: StlibArchive, reachable: Set<string>): void {
    this.libraryEmissions.push({ archive, reachable });
    // A user type naming one of these cannot precede the library section that
    // declares it — see collectLibraryTypeBearingTypes.
    const declaredNames = new Map(
      (archive.manifest.types ?? []).map((t) => [
        t.name.toUpperCase(),
        t.displayName,
      ]),
    );
    for (const chunk of archive.chunks ?? []) {
      if (chunk.kind === "type")
        this.libraryTypeNames.add(chunk.name.toUpperCase());
      // Only a table the library actually emitted: an older archive, or a
      // struct its compiler could not describe, has none to point at.
      if (
        chunk.kind === "type" &&
        reachable.has(chunk.name) &&
        chunkDefinesTypeDesc(chunk.name, chunk.header, chunk.cpp)
      ) {
        const upper = chunk.name.toUpperCase();
        const declaredName = declaredNames.get(upper);
        this.libraryDescribedStructs.set(upper, {
          name: chunk.name,
          ...(declaredName !== undefined ? { declaredName } : {}),
        });
      }
    }
  }

  /**
   * Emit a chunk-boundary marker in the active header stream. No-op
   * when `emitChunkMarkers` is off. See `CodeGenOptions.emitChunkMarkers`
   * — the markers exist so the library compiler can slice emitted code
   * into per-symbol chunks for function-level tree-shaking.
   */
  protected emitHeaderChunkMarker(
    boundary: "begin" | "end",
    kind: "function" | "functionBlock" | "type" | "inlineGlobal",
    name: string,
  ): void {
    if (!this.options.emitChunkMarkers) return;
    this.emitHeader(`//@chunk:${boundary}:${kind}:${name}`);
  }

  /** Emit a chunk-boundary marker in the active cpp stream. */
  protected emitCppChunkMarker(
    boundary: "begin" | "end",
    kind: "function" | "functionBlock" | "type" | "inlineGlobal",
    name: string,
  ): void {
    if (!this.options.emitChunkMarkers) return;
    this.emit(`//@chunk:${boundary}:${kind}:${name}`);
  }

  /**
   * Switch the active emit bucket. Creates a new bucket if the file
   * name hasn't been seen before; otherwise resumes appending to the
   * existing one. Caller is responsible for emitting the per-TU
   * preamble (license, #include, namespace open) on the first switch
   * to a file via `startTranslationUnit`.
   *
   * `currentLine` keeps its global value across switches — lineMap
   * entries reference positions in the legacy concatenated `cppCode`,
   * which is what the REPL line-mapping display and gdb debug info
   * (via #line directives) consume. Splitting only affects which
   * physical .cpp file a line lands in; the logical numbering for
   * the source-map is end-to-end across all files.
   */
  private setOutputFile(name: string): void {
    let bucket = this.outputFiles.get(name);
    if (!bucket) {
      bucket = [];
      this.outputFiles.set(name, bucket);
    }
    this.output = bucket;
  }

  /**
   * Begin a new translation unit. Emits the standard preamble (banner,
   * #include for the shared header, opening namespace) into the file's
   * bucket. Pair with `endTranslationUnit` after emitting POU bodies.
   */
  private startTranslationUnit(name: string): void {
    this.setOutputFile(name);
    const ns = this.projectModel
      ? getProjectNamespace(this.projectModel)
      : "strucpp";
    this.emit(
      "// Generated by STruC++ - IEC 61131-3 Structured Text to C++ Compiler",
    );
    this.emit("// Do not edit this file manually.");
    this.emit("");
    // STruC++'s own TU: the header keeps platform macros named like ST
    // identifiers removed rather than restoring them at its end.
    this.emit(`#define ${GENERATED_TU_MACRO}`);
    this.emit(`#include "${this.options.headerFileName}"`);
    for (const extra of this.options.pouIncludes) {
      this.emit(`#include "${extra}"`);
    }
    this.emit("");
    this.emit(`namespace ${ns} {`);
    this.emit("");
  }

  /**
   * Close the namespace on the currently-active translation unit.
   * Mirrors `startTranslationUnit`.
   */
  private endTranslationUnit(): void {
    const ns = this.projectModel
      ? getProjectNamespace(this.projectModel)
      : "strucpp";
    this.emit(`}  // namespace ${ns}`);
  }

  /**
   * Build a deterministic .cpp file name for a POU. Names already
   * conform to C identifier rules (the parser enforces it), so we
   * just lowercase + prefix; per-POU uniqueness is the caller's
   * concern (multiple POUs with the same name would already be a
   * semantic error caught earlier).
   */
  private pouFileName(pouName: string): string {
    return `pou_${pouName}.cpp`;
  }

  /**
   * The parameter lists of the unit's function blocks and functions: input
   * order for positional arguments, the VAR_IN_OUT parameters a call copies
   * back (by-value), binds by pointer (an FB instance) or views
   * (`ARRAY [*]`), and the generic parameters.
   *
   * Shared with the test runner's generator (`TestCodeGenerator.initFromAST`),
   * which emits FB calls through the same `generateFBInvocation` and so needs
   * the same maps: without them a test's call never copied an in-out back to
   * the caller's variable (IEC 61131-3 §3.48: an in-out also RETURNS a value).
   */
  protected registerPouParameters(ast: CompilationUnit): void {
    // Every FB name first, so the parameter scan below resolves a type declared
    // later in the unit. Library FB types are already registered.
    for (const fb of ast.functionBlocks) {
      this.knownFBTypes.add(fb.name.toUpperCase());
    }

    // A program called by name is called as a block is: its parameters too.
    const calledPrograms = ast.programs.filter(
      (p) => this.byNameProgram(p.name) !== undefined,
    ) as unknown as typeof ast.functionBlocks;
    for (const fb of [...ast.functionBlocks, ...calledPrograms]) {
      // Build ordered input parameter names for positional argument resolution
      const inputNames: string[] = [];
      const inoutNames: string[] = [];
      const paramOrder: string[] = [];
      for (const block of fb.varBlocks) {
        if (
          block.blockType === "VAR_INPUT" ||
          block.blockType === "VAR_IN_OUT" ||
          block.blockType === "VAR_OUTPUT"
        ) {
          for (const decl of block.declarations) {
            for (const name of decl.names) paramOrder.push(name.toUpperCase());
          }
        }
        if (block.blockType === "VAR_INPUT") {
          for (const decl of block.declarations) {
            for (const name of decl.names) {
              inputNames.push(name.toUpperCase());
              if (isDeclarableGenericType(decl.type.name)) {
                this.noteGenericParam(
                  fb.name.toUpperCase(),
                  name,
                  decl.type.name,
                );
              }
            }
          }
        } else if (block.blockType === "VAR_IN_OUT") {
          for (const decl of block.declarations) {
            const isVla = decl.type.name.toUpperCase().startsWith("__VLA_");
            const isFb = this.knownFBTypes.has(decl.type.name.toUpperCase());
            for (const name of decl.names) {
              inoutNames.push(name.toUpperCase());
              if (block.isConstant) {
                let constants = this.fbConstantInoutParams.get(
                  fb.name.toUpperCase(),
                );
                if (!constants) {
                  constants = new Set();
                  this.fbConstantInoutParams.set(
                    fb.name.toUpperCase(),
                    constants,
                  );
                }
                constants.add(name.toUpperCase());
              }
              if (isFb) {
                let refs = this.fbRefInoutParams.get(fb.name.toUpperCase());
                if (!refs) {
                  refs = new Set();
                  this.fbRefInoutParams.set(fb.name.toUpperCase(), refs);
                }
                refs.add(name.toUpperCase());
              }
              if (isVla) {
                let vlas = this.fbVlaInoutParams.get(fb.name.toUpperCase());
                if (!vlas) {
                  vlas = new Set();
                  this.fbVlaInoutParams.set(fb.name.toUpperCase(), vlas);
                }
                vlas.add(name.toUpperCase());
              }
            }
          }
        }
      }
      if (inputNames.length > 0) {
        this.fbInputParams.set(fb.name.toUpperCase(), inputNames);
      }
      if (inoutNames.length > 0) {
        this.fbInoutParams.set(fb.name.toUpperCase(), new Set(inoutNames));
      }
      if (paramOrder.length > 0) {
        this.fbParamOrder.set(fb.name.toUpperCase(), paramOrder);
      }
    }
    this.inheritPouParameters(ast);

    // Functions declare generics too — the third scope, alongside FB and
    // METHOD. Every parameter block feeds the order, because an argument list
    // fills VAR_INPUT, VAR_IN_OUT and VAR_OUTPUT slots in declaration order.
    for (const func of ast.functions) {
      const key = func.name.toUpperCase();
      const order: string[] = [];
      if (func.returnType.name.toUpperCase() === "VOID") {
        this.voidFunctions.add(key);
      }
      for (const block of func.varBlocks) {
        if (
          block.blockType !== "VAR_INPUT" &&
          block.blockType !== "VAR_IN_OUT" &&
          block.blockType !== "VAR_OUTPUT"
        ) {
          continue;
        }
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            order.push(name.toUpperCase());
            if (block.blockType !== "VAR_INPUT") {
              this.noteFunctionByRefParam(key, name);
            }
            if (
              block.blockType === "VAR_INPUT" &&
              isDeclarableGenericType(decl.type.name)
            ) {
              let params = this.functionGenericParams.get(key);
              if (!params) {
                params = new Map();
                this.functionGenericParams.set(key, params);
              }
              params.set(name.toUpperCase(), decl.type.name.toUpperCase());
            }
          }
        }
      }
      if (order.length > 0) this.functionParamOrder.set(key, order);
    }
  }

  /**
   * A derived block has every variable of its base (IEC 61131-3 6.6.5.5.2
   * rule 2): its body uses the base's in-outs as in-outs, and a call binds
   * them. So a block of this unit that EXTENDS another takes over the base's
   * parameter lists, base first — the order a library manifest lists an
   * inherited interface in (buildDerivedFBEntry). A library base is already
   * registered with its own inherited lists.
   */
  private inheritPouParameters(ast: CompilationUnit): void {
    const byName = new Map(
      ast.functionBlocks.map((fb) => [fb.name.toUpperCase(), fb] as const),
    );
    const done = new Set<string>();
    const resolve = (name: string, seen: Set<string>): void => {
      const upper = name.toUpperCase();
      if (done.has(upper) || seen.has(upper)) return;
      seen.add(upper);
      const fb = byName.get(upper);
      const base = fb?.extends?.toUpperCase();
      if (fb === undefined || base === undefined) {
        done.add(upper);
        return;
      }
      resolve(base, seen);
      const mergeSet = (m: Map<string, Set<string>>) => {
        const from = m.get(base);
        if (!from || from.size === 0) return;
        m.set(upper, new Set([...from, ...(m.get(upper) ?? [])]));
      };
      const mergeList = (m: Map<string, string[]>) => {
        const from = m.get(base);
        if (!from || from.length === 0) return;
        const own = m.get(upper) ?? [];
        m.set(upper, [...from.filter((n) => !own.includes(n)), ...own]);
      };
      mergeSet(this.fbInoutParams);
      mergeSet(this.fbRefInoutParams);
      mergeSet(this.fbVlaInoutParams);
      mergeList(this.fbInputParams);
      mergeList(this.fbParamOrder);
      done.add(upper);
    };
    for (const fb of ast.functionBlocks) resolve(fb.name, new Set());
  }

  /**
   * Generate C++ code from a compilation unit.
   *
   * An ARRAY[*] in-out member is an ArrayView bound to the caller's array by the copy-in, so it has no copy-back.
   */
  generate(ast: CompilationUnit): CodeGenResult {
    this.outputFiles = new Map();
    this.output = [];
    this.headerOutput = [];
    this.libraryHeader = undefined;
    this.lineMap = new Map();
    this.headerLineMap = new Map();
    this.currentLine = 1;
    this.currentHeaderLine = 1;
    this.locatedVars = [];
    this.codegenWarnings = [];
    this.tempVarCounter = 0;
    this.ast = ast; // Store AST for looking up program bodies
    // `Q =>` with nothing after it (CODESYS) names an output and connects
    // nothing: the analyzer has checked the name, so the call goes without it.
    walkAST(ast, (node) => {
      if (
        node.kind === "FunctionCallExpression" ||
        node.kind === "MethodCallExpression"
      ) {
        const call = node as FunctionCallExpression | MethodCallExpression;
        if (call.arguments.some((a) => a.blank === true)) {
          call.arguments = call.arguments.filter((a) => a.blank !== true);
        }
      }
    });

    this.registerPouParameters(ast);

    // Build set of known interface types, method name map, and per-interface
    // method sets — the libraries' interfaces too, whose C++ their chunks hold.
    for (const iface of [...ast.interfaces, ...(ast.libraryInterfaces ?? [])]) {
      this.knownInterfaceTypes.add(iface.name.toUpperCase());
      const ifaceMethods = new Set<string>();
      for (const method of iface.methods) {
        this.methodNameMap.set(
          `${iface.name.toUpperCase()}.${method.name.toUpperCase()}`,
          method.name,
        );
        ifaceMethods.add(method.name.toUpperCase());
      }
      this.interfaceMethodsByInterface.set(
        iface.name.toUpperCase(),
        ifaceMethods,
      );
    }

    // A linked library's block properties, read through its getter
    // (`w1.Size` → `W1.get_SIZE()`), inherited ones too.
    for (const fb of ast.libraryFunctionBlocks ?? []) {
      for (const prop of fb.properties) {
        const key = `${fb.name.toUpperCase()}.${prop.name.toUpperCase()}`;
        if (!this.propertyNameMap.has(key)) {
          this.propertyNameMap.set(key, prop.name);
        }
      }
    }

    // Build method name map, property name map, and interface method names for FBs
    for (const fb of ast.functionBlocks) {
      for (const method of fb.methods) {
        this.methodNameMap.set(
          `${fb.name.toUpperCase()}.${method.name.toUpperCase()}`,
          method.name,
        );
      }
      for (const prop of fb.properties) {
        this.propertyNameMap.set(
          `${fb.name.toUpperCase()}.${prop.name.toUpperCase()}`,
          prop.name,
        );
      }
      // Precompute interface method names for each FB (for field access mangling)
      const ifaceMethods = this.getInterfaceMethodNames(fb);
      if (ifaceMethods.size > 0) {
        this.fbInterfaceMethodNames.set(fb.name.toUpperCase(), ifaceMethods);
      }
    }
    this.registerInterfaceProperties(ast);
    // A library block's methods, so a call names them in their declared case,
    // and the names its pins were renamed for in C++ (a pin named like one of
    // its methods: the library decided, the manifest says).
    for (const fb of ast.libraryFunctionBlocks ?? []) {
      const upper = fb.name.toUpperCase();
      if (ast.functionBlocks.some((f) => f.name.toUpperCase() === upper)) {
        continue;
      }
      for (const method of fb.methods) {
        this.methodNameMap.set(
          `${upper}.${method.name.toUpperCase()}`,
          method.name,
        );
      }
      const clashes = this.getInterfaceMethodNames(fb);
      for (const [pin, cpp] of Object.entries(fb.libraryCppNames ?? {})) {
        if (cpp.toUpperCase() === `${pin}_`) clashes.add(pin);
      }
      if (clashes.size > 0) this.fbInterfaceMethodNames.set(upper, clashes);
    }

    // Build set of known struct/UDT types and enum member maps
    const enumDescriptors: Array<{ name: string; members: string[] }> = [];
    this.typeClassifier = new TypeClassifier(
      ast.types,
      [...this.libraryDescribedStructs.values()],
      this.libraryEnumNames,
    );
    for (const td of ast.types) {
      this.knownStructTypes.add(td.name.toUpperCase());
      if (td.definition.kind === "StructDefinition") {
        this.structDefs.set(td.name.toUpperCase(), td.definition);
      }
      if (td.definition.kind === "EnumDefinition") {
        const memberNames = td.definition.members.map((m) => m.name);
        const members = new Set(memberNames.map((m) => m.toUpperCase()));
        this.enumTypeMembers.set(td.name.toUpperCase(), members);
        if (td.inline?.owner === undefined && !isQualifiedOnly(td.attributes)) {
          enumDescriptors.push({ name: td.name, members: memberNames });
        }
      }
    }
    // A name declared on both sides is the project's own.
    this.enumMemberToType = buildEnumMemberMap([
      ...this.libraryEnumDescriptors.map((d) => ({ ...d, library: true })),
      ...enumDescriptors,
    ]);

    // Register program names as types (CODESYS allows instantiating PROGRAMs like FBs)
    for (const prog of ast.programs) {
      this.knownProgramTypes.add(prog.name.toUpperCase());
    }

    // Which structures hold a block instance, before the sort consults it.
    this.fbBearingTypeDeps = this.collectFbBearingTypes(ast);

    // And which reach a type a library declares — both decide where the
    // structure, and the file-scope global of that structure, can be emitted.
    this.libraryTypeBearingTypes = this.collectLibraryTypeBearingTypes(ast);

    // Topologically sort FBs once (used in both header and implementation)
    this.sortedFBs = this.topologicalSortFBs(
      ast.functionBlocks.filter((fb) => !fb.ofProgram),
    );

    this.declaredVariableNames = new Set<string>();
    walkAST(ast, (node) => {
      if (node.kind !== "VarDeclaration") return;
      for (const name of (node as VarDeclaration).names) {
        this.declaredVariableNames.add(name.toUpperCase());
      }
    });
    this.hostPrograms = new Set(
      ast.programs
        .filter((p) => this.isHostOwned(p))
        .map((p) => p.name.toUpperCase()),
    );
    this.hostConfigurations = new Set(
      ast.configurations
        .filter((c) => this.isHostOwned(c))
        .map((c) => c.name.toUpperCase()),
    );
    this.usesInstancePaths = { external: false, configuration: false };
    walkAST(ast, (node) => {
      if (node.kind !== "VariableExpression") return;
      const ref = (node as VariableExpression).instancePath;
      if (ref === undefined) return;
      if (ref.id >= 0) this.usesInstancePaths.external = true;
      else if (ref.kind === "instance")
        this.usesInstancePaths.configuration = true;
    });

    // Generate header
    this.generateHeader(ast);

    // Generate implementation
    this.generateImplementation(ast);

    const eol = this.options.lineEnding;
    const cppFiles = Array.from(this.outputFiles.entries()).map(
      ([name, lines]) => ({ name, content: lines.join(eol) }),
    );
    this.pruneStdlibUndefs(cppFiles);
    return {
      cppFiles,
      // Legacy concatenation — preserves the historical single-blob
      // shape for callers (CLI single-file output, library compiler,
      // REPL preview, tests) that don't care about per-TU split. The
      // public compile() wrapper exposes this verbatim.
      cppCode: cppFiles.map((f) => f.content).join(eol),
      headerCode: this.headerOutput.join(eol),
      ...(this.libraryHeader !== undefined
        ? { libraryHeader: this.libraryHeader }
        : {}),
      lineMap: this.lineMap,
      headerLineMap: this.headerLineMap,
      warnings: [...this.libraryArchiveWarnings, ...this.codegenWarnings],
    };
  }

  /**
   * The global constants as `constexpr` definitions before the namespace, so
   * they work as template parameters. Guarded by a macro keyed on their names
   * and values: two units built with the same constants (a PLC program and an
   * HMI unit) can be included in one translation unit, while different values
   * still conflict.
   */
  private globalConstantLines(): string[] {
    const entries = Object.entries(this.options.globalConstants);
    if (entries.length === 0) return [];
    let hash = 0x811c9dc5;
    for (const ch of entries.map(([n, v]) => `${n}=${v};`).join("")) {
      hash = Math.imul(hash ^ ch.charCodeAt(0), 0x01000193) >>> 0;
    }
    const guard = `STRUCPP_GLOBAL_CONSTANTS_${hash.toString(16).toUpperCase()}`;
    return [
      "",
      "// Global constants",
      `#ifndef ${guard}`,
      `#define ${guard}`,
      ...entries.map(([name, value]) => `constexpr size_t ${name} = ${value};`),
      "#endif",
    ];
  }

  /**
   * The library chunks that hold a program block by value (a library's C/C++
   * block grafted into the program as a POU of its own), and those that need
   * them: upper-case chunk names. They follow the program blocks they need
   * (deferredLibraryChunks); the program blocks are recorded in deferredNeeds.
   */
  private computeDeferredLibraryChunks(ast: CompilationUnit): Set<string> {
    this.deferredNeeds = new Set<string>();
    const userFbNames = new Set(
      ast.functionBlocks.map((fb) => fb.name.toUpperCase()),
    );
    const chunkNames = new Set<string>();
    for (const { archive } of this.libraryEmissions) {
      for (const chunk of archive.chunks ?? [])
        chunkNames.add(chunk.name.toUpperCase());
    }
    const deferredNames = new Set<string>();
    for (let changed = true; changed; ) {
      changed = false;
      for (const { archive, reachable } of this.libraryEmissions) {
        for (const chunk of archive.chunks ?? []) {
          const name = chunk.name.toUpperCase();
          if (
            !reachable.has(chunk.name) ||
            deferredNames.has(name) ||
            chunk.header.length === 0
          )
            continue;
          let defer = false;
          for (const dep of chunk.deps ?? []) {
            const d = dep.name.toUpperCase();
            if (userFbNames.has(d) && !chunkNames.has(d)) {
              this.deferredNeeds.add(d);
              defer = true;
            } else if (deferredNames.has(d)) {
              defer = true;
            }
          }
          if (defer) {
            deferredNames.add(name);
            changed = true;
          }
        }
      }
    }

    return deferredNames;
  }

  /** Reachable chunks with a `part` slice that live in the libraries header and files (not held back). */
  private separableLibraryChunks(
    part: "header" | "cpp",
  ): Array<{ archive: StlibArchive; chunks: LibraryChunk[] }> {
    const out: Array<{ archive: StlibArchive; chunks: LibraryChunk[] }> = [];
    for (const { archive, reachable } of this.libraryEmissions) {
      const chunks = (archive.chunks ?? []).filter(
        (c) =>
          c[part].length > 0 &&
          reachable.has(c.name) &&
          !this.deferredLibraryChunkNames.has(c.name.toUpperCase()),
      );
      if (chunks.length > 0) out.push({ archive, chunks });
    }
    return out;
  }

  /** Name of the libraries header: the unit's header name with `_libraries` before the extension. */
  private libraryHeaderName(): string {
    const header = this.options.headerFileName;
    const dot = header.lastIndexOf(".");
    return dot > 0
      ? `${header.slice(0, dot)}_libraries${header.slice(dot)}`
      : `${header}_libraries`;
  }

  /**
   * The libraries header (`separateLibraryFiles`): the unit header's includes,
   * the global constants, then per library forward declarations of its blocks
   * and each chunk's declarations, guarded against platform macros named like
   * their identifiers as the unit's header is.
   */
  private buildLibraryHeader(
    prelude: string[],
    constants: string[],
    ns: string,
  ): { name: string; content: string } {
    const body: string[] = [];
    for (const { archive, chunks } of this.separableLibraryChunks("header")) {
      body.push(`// Library: ${archive.manifest.name}`);
      for (const chunk of chunks) {
        if (chunk.kind === "functionBlock") body.push(`class ${chunk.name};`);
      }
      for (const chunk of chunks) body.push(...chunk.header.split("\n"));
      body.push("");
    }
    const guarded = guardedIdentifiers(body);
    return {
      name: this.libraryHeaderName(),
      content: [
        ...prelude,
        ...guarded.flatMap((m) => [
          `#pragma push_macro("${m}")`,
          `#undef ${m}`,
        ]),
        ...constants,
        "",
        `namespace ${ns} {`,
        ...(ns !== "strucpp" ? ["using namespace strucpp;"] : []),
        "",
        ...body,
        `}  // namespace ${ns}`,
        "",
        `#ifndef ${GENERATED_TU_MACRO}`,
        ...guarded.map((m) => `#pragma pop_macro("${m}")`),
        "#endif",
        "",
      ].join(this.options.lineEnding),
    };
  }

  /** One translation unit per library (`separateLibraryFiles`): its chunks' code, including only the libraries header. */
  private emitLibraryTranslationUnits(): void {
    if (this.libraryHeader === undefined) return;
    const ns = this.projectModel
      ? getProjectNamespace(this.projectModel)
      : "strucpp";
    const fileNames = new Set<string>();
    for (const { archive, chunks } of this.separableLibraryChunks("cpp")) {
      const base = `lib_${archive.manifest.name.replace(/[^A-Za-z0-9_]/g, "_")}`;
      let fileName = `${base}.cpp`;
      for (let n = 2; fileNames.has(fileName); n++) {
        fileName = `${base}_${n}.cpp`;
      }
      fileNames.add(fileName);
      this.setOutputFile(fileName);
      this.emit(
        "// Generated by STruC++ - IEC 61131-3 Structured Text to C++ Compiler",
      );
      this.emit(`// Library: ${archive.manifest.name}`);
      this.emit(`#define ${GENERATED_TU_MACRO}`);
      this.emit(`#include "${this.libraryHeader.name}"`);
      this.emit("");
      this.emit(`namespace ${ns} {`);
      this.emit("");
      for (const chunk of chunks) {
        for (const line of chunk.cpp.split("\n")) this.emit(line);
      }
      this.emit("");
      this.emit(`}  // namespace ${ns}`);
    }
  }

  /**
   * Generate the C++ header file. When instance paths reach program instances in the default mode, it ends with an
   * `extern` declaration of the configuration object the runtime defines (the one the debug table names).
   */
  /**
   * Blanks the `#undef` triple of every C stdlib macro no generated identifier uses, in the unit header and the
   * libraries header, keeping line numbers. A standard header included after them then still sees those macros.
   */
  private pruneStdlibUndefs(
    cppFiles: ReadonlyArray<{ content: string }>,
  ): void {
    const undefLines = new Set<number>();
    for (const start of this.stdlibUndefLines.values())
      for (let i = 0; i < 3; i++) undefLines.add(start + i);
    const eol = this.options.lineEnding;
    const libraryLines = this.libraryHeader?.content.split(eol) ?? [];
    const corpus = [
      ...this.headerOutput.filter((_, i) => !undefLines.has(i)),
      ...libraryLines.filter((_, i) => !undefLines.has(i)),
      ...cppFiles.map((f) => f.content),
    ].join("\n");
    for (const [macro, start] of this.stdlibUndefLines) {
      if (new RegExp(`\\b${macro}\\b`).test(corpus)) continue;
      for (let i = start; i < start + 3; i++) {
        this.headerOutput[i] = "";
        if (i < libraryLines.length) libraryLines[i] = "";
      }
    }
    if (this.libraryHeader)
      this.libraryHeader = {
        ...this.libraryHeader,
        content: libraryLines.join(eol),
      };
  }

  /** After the runtime includes, it undefines the C standard-library macros the generated code uses as identifiers (`TMP_MAX` in OSCAT's T_AVG24). Reachable library chunks come before the unit's declarations: per archive, forward declarations of its FB classes, then each chunk's header slice in chunk order. */
  private generateHeader(ast: CompilationUnit): void {
    // Determine the namespace for this project
    const ns = this.projectModel
      ? getProjectNamespace(this.projectModel)
      : "strucpp";

    this.emitHeader("#pragma once");
    this.emitHeader("");
    this.emitHeader(
      "// Generated by STruC++ - IEC 61131-3 Structured Text to C++ Compiler",
    );
    this.emitHeader("// Do not edit this file manually.");
    this.emitHeader("");
    this.emitHeader('#include "iec_types.hpp"');
    this.emitHeader('#include "iec_var.hpp"');
    this.emitHeader('#include "iec_global.hpp"');
    this.emitHeader('#include "iec_array.hpp"');
    this.emitHeader('#include "iec_located.hpp"');
    this.emitHeader('#include "iec_std_lib.hpp"');
    this.emitHeader('#include "iec_enum.hpp"');
    this.emitHeader('#include "iec_struct.hpp"');
    this.emitHeader('#include "iec_memory.hpp"');
    this.emitHeader('#include "iec_pointer.hpp"');
    // Always: a library chunk may hold an interface the program does not name.
    this.emitHeader('#include "iec_interface.hpp"');
    this.emitHeader('#include "iec_string.hpp"');
    this.emitHeader('#include "iec_wstring.hpp"');
    if (this.externalInstancePaths) {
      this.emitHeader('#include "iec_external.hpp"');
    }
    this.emitHeader("#include <cstddef>");

    this.stdlibUndefLines.clear();
    this.emitHeader("");
    this.emitHeader(
      "// Avoid clashes between ST identifiers and C stdlib macros",
    );
    for (const m of [
      "TMP_MAX",
      "EOF",
      "BUFSIZ",
      "FOPEN_MAX",
      "FILENAME_MAX",
      "RAND_MAX",
      "EXIT_SUCCESS",
      "EXIT_FAILURE",
    ]) {
      this.stdlibUndefLines.set(m, this.headerOutput.length);
      this.emitHeader(`#ifdef ${m}`);
      this.emitHeader(`#undef ${m}`);
      this.emitHeader(`#endif`);
    }

    // Include library headers
    if (this.options.libraryHeaders.length > 0) {
      this.emitHeader("");
      this.emitHeader("// Library headers");
      for (const header of this.options.libraryHeaders) {
        this.emitHeader(`#include "${header}"`);
      }
    }

    // Undefine macros that collide with IEC identifiers.
    //
    // `<math.h>` (transitively included via `<cmath>` in iec_std_lib.hpp)
    // defines `OVERFLOW` as a legacy SVID numeric-error constant on both
    // glibc/macOS and avr-libc. That collides with several OSCAT FB
    // struct fields named OVERFLOW, and the preprocessor expansion would
    // turn those into integer literals before the C++ parser sees them.
    // The architecturally-correct fixes — wrapping in a namespace,
    // renaming the IEC identifier — either don't help (macros expand
    // before scope resolution) or break IEC FB ABI. The `#undef` has
    // zero cost on platforms where the macro isn't defined.
    //
    // (`<avr/io.h>`'s `SP` macro used to need the same treatment, but
    // post the Arduino-glue split no TU that parses `generated.hpp`
    // also pulls in `<avr/io.h>`, so the SP undef was retired.)
    this.emitHeader("");
    this.emitHeader("#undef OVERFLOW");

    // Every ST identifier is emitted upper case, and platform headers #define
    // thousands of upper-case words: Arduino's PI and ANALOG, Xtensa register
    // names such as WINDOWSTART. A TU that includes those headers before this
    // one (a C/C++ block's TU, the Arduino glue) would expand them inside the
    // declarations below. So every identifier the declarations use is saved
    // and removed here, and restored at the end of the header for a TU that is
    // not STruC++'s own. Filled in once the declarations exist.
    const macroGuardAt = this.headerOutput.length;
    this.emitHeader(MACRO_GUARD_PLACEHOLDER);

    // Emit global constants (before namespace, so they work as template parameters)
    const constants = this.globalConstantLines();
    for (const line of constants) this.emitHeader(line);

    this.emitHeader("");

    // Library chunks held back until the program blocks they hold exist.
    this.deferredLibraryChunkNames = this.computeDeferredLibraryChunks(ast);
    if (
      this.options.separateLibraryFiles === true &&
      this.separableLibraryChunks("header").length > 0
    ) {
      this.libraryHeader = this.buildLibraryHeader(
        this.headerOutput.slice(0, macroGuardAt),
        constants,
        ns,
      );
      this.emitHeader(`#include "${this.libraryHeader.name}"`);
      this.emitHeader("");
    }

    // Open namespace
    this.emitHeader(`namespace ${ns} {`);
    this.emitHeader("");

    // If using a custom namespace, import strucpp types
    if (ns !== "strucpp") {
      this.emitHeader("using namespace strucpp;  // Runtime types");
      this.emitHeader("");
    }

    // Forward-declare the POU classes before the user-defined types.
    //
    // A TYPE may name a function block — `AccumGrid : ARRAY[0..1,0..1] OF Accum`
    // emits `using ACCUMGRID = Array2D<ACCUM, …>`, and an alias to a class
    // template needs the argument to at least be declared. An incomplete type is
    // enough here because the alias doesn't instantiate anything; instantiation
    // happens where the alias is used as a member, by which point the full
    // definition has been emitted. Repeated below with the rest of the forward
    // declarations, which is harmless — redundant class declarations are legal.
    this.emitPouForwardDeclarations(ast);

    // Generate user-defined types (Phase 2.2). A structure is held back when
    // it names something the library section has not declared yet: an FB
    // instance (see emitFbBearingTypes), or a library type, released at the
    // first flush.
    const heldBack = (td: CompilationUnit["types"][number]): boolean =>
      this.fbBearingTypeDeps.has(td.name.toUpperCase()) ||
      this.libraryTypeBearingTypes.has(td.name.toUpperCase());
    this.pendingFbBearingTypes = ast.types.filter(heldBack);
    this.emitTypeDeclarations(ast.types.filter((td) => !heldBack(td)));

    // Generate top-level global variables (GVL files); one of a block type
    // (or a type holding one) follows the blocks, below.
    this.emitTopLevelGlobals(ast, "early");

    // Inject reachable library chunks (header side).
    //
    // Per archive: emit `// Library: <name>` header, then `class X;`
    // forward decls for every reachable functionBlock chunk
    // (libraries' FB classes are sometimes mutually-referential and
    // the bodies are emitted in declaration order — the forward
    // decls ahead of any body keep the layout linkable in every
    // ordering). Then emit each reachable chunk's `header` slice in
    // chunk-array order; types come first, FBs next, functions last
    // because that's the order the library compiler emitted them
    // before slicing.
    //
    // A chunk that holds a function block of the program by value - a
    // library's C/C++ block, which the consumer grafts into the program as a
    // POU of its own and which therefore has no chunk - cannot come before
    // that block's class: it is held back (its forward decl stays here) and
    // emitted after the program blocks it needs (deferredLibraryChunks).
    this.deferredLibraryChunks = [];
    const deferredNames = this.deferredLibraryChunkNames;
    const separate = this.libraryHeader !== undefined;
    for (const { archive, reachable } of this.libraryEmissions) {
      const reachableChunks: LibraryChunk[] = [];
      for (const chunk of archive.chunks ?? []) {
        if (chunk.header.length === 0) continue;
        if (reachable.has(chunk.name)) reachableChunks.push(chunk);
      }
      if (reachableChunks.length === 0) continue;

      // Separate library files: the libraries header holds every chunk but
      // the held-back ones, which stay here.
      if (!separate) {
        this.emitHeader(`// Library: ${archive.manifest.name}`);
        for (const chunk of reachableChunks) {
          if (chunk.kind === "functionBlock") {
            this.emitHeader(`class ${chunk.name};`);
          }
        }
      }

      for (const chunk of reachableChunks) {
        if (deferredNames.has(chunk.name.toUpperCase())) {
          if (separate && chunk.kind === "functionBlock") {
            this.emitHeader(`class ${chunk.name};`);
          }
          this.deferredLibraryChunks.push({
            library: archive.manifest.name,
            chunk,
          });
          continue;
        }
        if (separate) continue;
        for (const line of chunk.header.split("\n")) {
          this.emitHeader(line);
        }
      }

      if (!separate) this.emitHeader("");
    }

    // Generate forward declarations
    this.emitPouForwardDeclarations(ast);

    // Generate interface declarations (before FBs since FBs may implement
    // interfaces), each after the interfaces it EXTENDS.
    for (const iface of sortInterfacesByExtends(ast.interfaces)) {
      this.emitHeaderChunkMarker("begin", "type", iface.name);
      this.generateInterfaceHeaderDeclaration(iface);
      this.emitHeaderChunkMarker("end", "type", iface.name);
    }

    // Configuration VAR_GLOBALs as file-scope singletons — emitted before the
    // FB/program classes so their bodies (and FB constructors that bind a
    // VAR_EXTERNAL pointer to a global) can name them.
    this.emitFileScopeGlobals("early");

    // Generate function block class declarations (topologically sorted by
    // dependency). The program blocks the held-back library chunks need (and
    // what those need) come first, then those chunks, then the rest - which
    // may hold the chunks' blocks.
    const emittedFBs = new Set<string>();
    const early = this.deferredClosure();
    const emitFb = (fb: (typeof this.sortedFBs)[0]): void => {
      this.emitHeaderChunkMarker("begin", "functionBlock", fb.name);
      this.generateFBHeaderDeclaration(fb);
      this.emitHeaderChunkMarker("end", "functionBlock", fb.name);
      emittedFBs.add(fb.name.toUpperCase());
      this.emitFbBearingTypes(emittedFBs);
    };
    for (const fb of this.sortedFBs) {
      if (early.has(fb.name.toUpperCase())) emitFb(fb);
    }
    if (this.deferredLibraryChunks.length > 0) {
      let lib = "";
      for (const { library, chunk } of this.deferredLibraryChunks) {
        if (library !== lib) {
          this.emitHeader(
            `// Library: ${library} (after the program blocks it holds)`,
          );
          lib = library;
        }
        for (const line of chunk.header.split("\n")) {
          this.emitHeader(line);
        }
      }
      this.emitHeader("");
    }
    for (const fb of this.sortedFBs) {
      if (!early.has(fb.name.toUpperCase())) emitFb(fb);
    }
    // Anything still held back names a block that never arrived; emit it rather
    // than drop it, and let the compiler report the missing type.
    this.emitTypeDeclarations(this.pendingFbBearingTypes);
    this.pendingFbBearingTypes = [];

    // Globals of those types follow them.
    this.emitFileScopeGlobals("late");
    this.emitTopLevelGlobals(ast, "late");

    // Generate program class declarations
    if (this.projectModel) {
      // Use project model for enhanced generation with VAR_EXTERNAL support
      for (const prog of this.projectModel.programs.values()) {
        if (this.hostPrograms.has(prog.name.toUpperCase())) continue;
        this.emitHeaderChunkMarker(
          "begin",
          "functionBlock",
          `Program_${prog.name}`,
        );
        this.generateProgramHeaderFromModel(prog);
        this.emitHeaderChunkMarker(
          "end",
          "functionBlock",
          `Program_${prog.name}`,
        );
      }
    } else {
      // Fallback to AST-based generation
      for (const prog of ast.programs) {
        if (this.hostPrograms.has(prog.name.toUpperCase())) continue;
        this.emitHeaderChunkMarker(
          "begin",
          "functionBlock",
          `Program_${prog.name}`,
        );
        this.generateProgramHeaderDeclaration(prog);
        this.emitHeaderChunkMarker(
          "end",
          "functionBlock",
          `Program_${prog.name}`,
        );
      }
    }

    // Generate function declarations
    for (const func of ast.functions) {
      this.emitHeaderChunkMarker("begin", "function", func.name);
      this.generateFunctionHeaderDeclaration(func);
      this.emitHeaderChunkMarker("end", "function", func.name);
    }

    // Generate configuration class declarations
    if (this.projectModel) {
      for (const config of this.projectModel.configurations) {
        if (this.hostConfigurations.has(config.name.toUpperCase())) continue;
        this.generateConfigurationHeaderFromModel(config);
      }
    } else {
      for (const config of ast.configurations) {
        if (this.hostConfigurations.has(config.name.toUpperCase())) continue;
        this.generateConfigurationHeaderDeclaration(config);
      }
    }

    if (this.options.plcDataBlock && this.projectModel) {
      this.emitPlcDataDeclaration(this.projectModel.configurations[0]!);
    }

    // Generate located variables descriptor array declaration
    this.generateLocatedVarsDeclaration();

    this.emitHeader(`}  // namespace ${ns}`);

    // Instance paths reach program instances through the configuration object
    // the runtime defines (the same one the debug table names).
    const config = this.projectModel?.configurations[0];
    if (
      this.usesInstancePaths.configuration &&
      !this.externalInstancePaths &&
      config !== undefined
    ) {
      this.emitHeader("");
      this.emitHeader(
        `extern ::${ns}::Configuration_${config.name} ${CONFIG_GLOBAL_NAME};`,
      );
    }
    const guarded = guardedIdentifiers(
      this.headerOutput.slice(macroGuardAt + 1),
    );
    const guardLines = [
      "// ST identifiers that platform headers may #define (see the end of file)",
      ...guarded.flatMap((m) => [`#pragma push_macro("${m}")`, `#undef ${m}`]),
    ];
    this.headerOutput.splice(macroGuardAt, 1, ...guardLines);
    // Header lines recorded below the placeholder moved down with it.
    const placeholderLine = macroGuardAt + 1;
    const shift = guardLines.length - 1;
    this.currentHeaderLine += shift;
    for (const entry of this.headerLineMap.values()) {
      if (entry.cppStartLine > placeholderLine) entry.cppStartLine += shift;
      if (entry.cppEndLine > placeholderLine) entry.cppEndLine += shift;
    }
    this.emitHeader("");
    this.emitHeader(`#ifndef ${GENERATED_TU_MACRO}`);
    for (const m of guarded) this.emitHeader(`#pragma pop_macro("${m}")`);
    this.emitHeader("#endif");
  }

  /**
   * Generate the C++ implementation files.
   *
   * Splits across multiple translation units so the runtime build can
   * run `make -j$(nproc)` and ccache can keep .o files for unchanged
   * POUs across rebuilds:
   *
   *   configuration.cpp     library preambles, located-vars definition,
   *                         configuration glue (must be exactly one TU
   *                         to avoid duplicate symbol errors at link).
   *   pou_<NAME>.cpp        one TU per program / FB / function.
   *
   * All files share `generated.hpp`, so editing a POU's *body* leaves
   * other TUs' preprocessed source unchanged → ccache reuses them.
   * Editing a declaration invalidates the header and forces a full
   * rebuild — same as any C++ project.
   */
  private generateImplementation(ast: CompilationUnit): void {
    // 1. Shared TU: library preambles, located-vars def, configurations.
    //    Anything that must have exactly one definition in the .so
    //    lives here (multiple-TU defs would link-fail with "multiple
    //    definition of …").
    this.startTranslationUnit("configuration.cpp");

    if (this.options.plcDataBlock) this.emitPlcDataDefinition();

    // The storage of the configuration VAR_GLOBALs the header declares.
    if (this.fileScopeGlobalDefinitions.length > 0) {
      this.emit(
        "// Configuration VAR_GLOBAL storage (declared in the header).",
      );
      for (const definition of this.fileScopeGlobalDefinitions) {
        this.emit(definition);
      }
      this.emit("");
    }

    // The STRUCT layout tables the header declares `extern`: one definition
    // for the whole program instead of a copy in every TU that names one. In
    // a library build each sits in its type's chunk, so a consumer that pulls
    // the type emits the table into its own configuration.cpp.
    if (this.typeDescriptorDefinitions.length > 0) {
      this.emit("// STRUCT layout tables (declared in the header).");
      for (const { typeName, lines } of this.typeDescriptorDefinitions) {
        this.emitCppChunkMarker("begin", "type", typeName);
        for (const line of lines) this.emit(line);
        this.emitCppChunkMarker("end", "type", typeName);
      }
      this.emit("");
    }

    // Inject reachable library chunks (cpp side). Same per-archive
    // iteration order as the header side; only chunks whose `cpp`
    // slice is non-empty get emitted (types and inline globals are
    // header-only).
    for (const { archive, reachable } of this.libraryEmissions) {
      const reachableChunks: LibraryChunk[] = [];
      for (const chunk of archive.chunks ?? []) {
        if (chunk.cpp.length === 0) continue;
        // In its own file with separate library files, unless held back.
        if (
          this.libraryHeader !== undefined &&
          !this.deferredLibraryChunkNames.has(chunk.name.toUpperCase())
        ) {
          continue;
        }
        if (reachable.has(chunk.name)) reachableChunks.push(chunk);
      }
      if (reachableChunks.length === 0) continue;

      this.emit(`// Library: ${archive.manifest.name}`);
      for (const chunk of reachableChunks) {
        for (const line of chunk.cpp.split("\n")) {
          this.emit(line);
        }
      }
      this.emit("");
    }

    this.generateLocatedVarsDefinition();

    if (this.projectModel) {
      for (const config of this.projectModel.configurations) {
        if (this.hostConfigurations.has(config.name.toUpperCase())) continue;
        this.generateConfigurationImplementationFromModel(config);
      }
      this.generateTaskCoreTable(this.projectModel.configurations);
      this.generateTaskKindTable(this.projectModel.configurations);
      this.generateTaskStopOnStuckTable(this.projectModel.configurations);
      this.generateTaskStackTable(this.projectModel.configurations);
      this.generateTaskRestartOnFaultTable(this.projectModel.configurations);
    } else {
      for (const config of ast.configurations) {
        if (this.hostConfigurations.has(config.name.toUpperCase())) continue;
        this.generateConfigurationImplementation(config);
      }
    }

    this.endTranslationUnit();

    // Separate library files: each library's code in its own TU.
    this.emitLibraryTranslationUnits();

    // 2. One TU per program.
    if (this.projectModel) {
      for (const prog of this.projectModel.programs.values()) {
        if (this.hostPrograms.has(prog.name.toUpperCase())) continue;
        this.startTranslationUnit(this.pouFileName(prog.name));
        this.emitCppChunkMarker(
          "begin",
          "functionBlock",
          `Program_${prog.name}`,
        );
        this.generateProgramImplementationFromModel(prog);
        this.emitCppChunkMarker("end", "functionBlock", `Program_${prog.name}`);
        this.endTranslationUnit();
      }
    } else {
      for (const prog of ast.programs) {
        if (this.hostPrograms.has(prog.name.toUpperCase())) continue;
        this.startTranslationUnit(this.pouFileName(prog.name));
        this.emitCppChunkMarker(
          "begin",
          "functionBlock",
          `Program_${prog.name}`,
        );
        this.generateProgramImplementation(prog);
        this.emitCppChunkMarker("end", "functionBlock", `Program_${prog.name}`);
        this.endTranslationUnit();
      }
    }

    // 3. One TU per function block. Topological order doesn't matter
    //    here (each impl just sees the shared header's full set of
    //    class declarations); ordering only mattered for the header.
    for (const fb of this.sortedFBs) {
      this.startTranslationUnit(this.pouFileName(fb.name));
      this.emitCppChunkMarker("begin", "functionBlock", fb.name);
      this.generateFBImplementation(fb);
      this.emitCppChunkMarker("end", "functionBlock", fb.name);
      this.endTranslationUnit();
    }

    // 4. One TU per function.
    for (const func of ast.functions) {
      this.startTranslationUnit(this.pouFileName(func.name));
      this.emitCppChunkMarker("begin", "function", func.name);
      this.generateFunctionImplementation(func);
      this.emitCppChunkMarker("end", "function", func.name);
      this.endTranslationUnit();
    }
  }

  /**
   * Collect a function block's VAR_EXTERNAL references to CONFIGURATION
   * VAR_GLOBALs. IEC 61131-3 lets an FB access globals this way; each becomes a
   * `GlobalVar<V>*` bound to the file-scope canonical.
   *
   * References to a **file-level** VAR_GLOBAL are excluded: that storage is a
   * plain file-scope object the FB body already reaches by name, so it needs no
   * pointer member — and adding one would shadow the global it references. Same
   * rule the project model applies to PROGRAMs (see `addVarExternal`).
   */
  private collectFBExternals(
    fb: CompilationUnit["functionBlocks"][0],
  ): Array<{ name: string; typeName: string; cppType: string }> {
    const fileScopeGlobals = this.fileScopeGlobalNames();
    const externals: Array<{
      name: string;
      typeName: string;
      cppType: string;
    }> = [];
    for (const block of fb.varBlocks) {
      if (block.blockType !== "VAR_EXTERNAL") continue;
      for (const decl of block.declarations) {
        const cppType = this.mapTypeRefToCpp(decl.type);
        for (const name of decl.names) {
          if (fileScopeGlobals.has(name.toUpperCase())) continue;
          externals.push({ name, typeName: decl.type.name, cppType });
        }
      }
    }
    return externals;
  }

  /** Upper-case names of the compilation unit's file-level VAR_GLOBALs. */
  private fileScopeGlobalNames(): Set<string> {
    return new Set(this.fileScopeGlobalTypes().keys());
  }

  /** Type names of the compilation unit's file-level VAR_GLOBALs, by upper-case name. */
  private fileScopeGlobalTypes(): Map<string, string> {
    if (!this.fileScopeGlobalTypeCache) {
      this.fileScopeGlobalTypeCache = new Map(
        this.ast
          ? [...collectFileScopeGlobals(this.ast)].map(([name, decl]) => [
              name,
              decl.typeName,
            ])
          : [],
      );
    }
    return this.fileScopeGlobalTypeCache;
  }

  // ===========================================================================
  // Shared-global access
  // ===========================================================================

  /** How the current body reaches global `name`, or undefined when it is not
   *  one of the body's VAR_EXTERNAL globals. */
  private globalRefOf(name: string): GlobalRef | undefined {
    return this.globalRefs.get(name.toUpperCase());
  }

  /** Access records for a PROGRAM's or FUNCTION_BLOCK's VAR_EXTERNALs. */
  private externalRefs(
    externals: Array<{ name: string; typeName: string }>,
  ): Map<string, GlobalRef> {
    return new Map(
      externals.map((e) => [
        e.name.toUpperCase(),
        { acc: `${e.name}->`, composite: !isElementaryType(e.typeName) },
      ]),
    );
  }

  /** A direct access to a shared global (not through a dereference). */
  private isGlobalAccess(expr: VariableExpression): boolean {
    return !expr.isDereference && this.globalRefOf(expr.name) !== undefined;
  }

  /** True for a call whose callee is ST code (user or library FUNCTION, a
   *  method): it may take global locks, so it never runs under one. */
  private isUserCall(expr: Expression): boolean {
    if (expr.kind === "MethodCallExpression") return true;
    if (expr.kind !== "FunctionCallExpression") return false;
    const upper = expr.functionName.toUpperCase();
    if (upper.includes(".") || upper === "SUPER") return true;
    if (["ADR", "REF_LINK", "LOWER_BOUND", "UPPER_BOUND"].includes(upper)) {
      return false;
    }
    return (
      !this.stdRegistry.resolveConversion(upper) &&
      !this.stdRegistry.lookup(upper)
    );
  }

  /** Whether evaluating `expr` may take a global lock: it reads a global or
   *  calls ST code. */
  private mayTakeLock(expr: Expression): boolean {
    return this.someSubExpression(
      expr,
      (e) =>
        (e.kind === "VariableExpression" && this.isGlobalAccess(e)) ||
        this.isUserCall(e),
    );
  }

  /**
   * Whether running the FUNCTION_BLOCK or FUNCTION `name` may take a shared
   * global's lock: it, a block it holds or a function it calls has a
   * VAR_EXTERNAL; an interface it holds may be anything. Library POUs cannot
   * reach the project's globals.
   */
  private pouMayTakeGlobalLock(name: string): boolean {
    const upper = name.toUpperCase();
    const memo = this.pouLockMemo.get(upper);
    if (memo !== undefined) return memo;
    this.pouLockMemo.set(upper, false); // recursion guard
    const ast = this.ast;
    const pou =
      ast?.functionBlocks.find((f) => f.name.toUpperCase() === upper) ??
      ast?.functions.find((f) => f.name.toUpperCase() === upper);
    let result = false;
    if (pou) {
      if (pou.kind === "FunctionBlockDeclaration" && pou.extends) {
        result = this.pouMayTakeGlobalLock(pou.extends);
      }
      result = result || this.nodeMayTakeGlobalLock(pou, new Set());
    }
    this.pouLockMemo.set(upper, result);
    return result;
  }

  /** Whether a user type may take a shared global's lock when used. */
  private typeMayTakeGlobalLock(name: string, seen: Set<string>): boolean {
    const upper = name.toUpperCase();
    const ast = this.ast;
    if (!ast || seen.has(upper)) return false;
    seen.add(upper);
    if (findInterface(ast, upper) !== undefined) return true;
    if (
      ast.functionBlocks.some((f) => f.name.toUpperCase() === upper) ||
      ast.functions.some((f) => f.name.toUpperCase() === upper)
    ) {
      return this.pouMayTakeGlobalLock(upper);
    }
    const type = ast.types.find((t) => t.name.toUpperCase() === upper);
    return type !== undefined && this.nodeMayTakeGlobalLock(type, seen);
  }

  /** Scan of an AST subtree for {@link pouMayTakeGlobalLock}. */
  private nodeMayTakeGlobalLock(node: object, seen: Set<string>): boolean {
    const n = node as {
      kind?: string;
      blockType?: string;
      name?: string;
      elementTypeName?: string;
      functionName?: string;
    };
    if (n.kind === "VarBlock" && n.blockType === "VAR_EXTERNAL") return true;
    if (n.kind === "TypeReference") {
      for (const t of [n.name, n.elementTypeName]) {
        if (t !== undefined && this.typeMayTakeGlobalLock(t, seen)) return true;
      }
    }
    if (n.kind === "FunctionCallExpression" && n.functionName !== undefined) {
      const callee = n.functionName.split(".")[0]!;
      if (
        this.ast?.functions.some(
          (f) => f.name.toUpperCase() === callee.toUpperCase(),
        ) === true &&
        this.pouMayTakeGlobalLock(callee)
      ) {
        return true;
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (key === "sourceSpan" || value === null || typeof value !== "object") {
        continue;
      }
      if (this.nodeMayTakeGlobalLock(value as object, seen)) return true;
    }
    return false;
  }

  /** Whether `expr` reads the global `rootUpper` anywhere. */
  private expressionUsesRoot(expr: Expression, rootUpper: string): boolean {
    return this.someSubExpression(
      expr,
      (e) =>
        e.kind === "VariableExpression" &&
        this.isGlobalAccess(e) &&
        e.name.toUpperCase() === rootUpper,
    );
  }

  /** Depth-first search of an expression tree, index expressions included. */
  private someSubExpression(
    expr: Expression,
    pred: (e: Expression) => boolean,
  ): boolean {
    if (pred(expr)) return true;
    const any = (list: Expression[]): boolean =>
      list.some((e) => this.someSubExpression(e, pred));
    switch (expr.kind) {
      case "VariableExpression": {
        const idx: Expression[] = [...expr.subscripts];
        for (const step of expr.accessChain ?? []) {
          if (step.kind === "subscript") idx.push(...step.indices);
        }
        return any(idx);
      }
      case "BinaryExpression":
        return any([expr.left, expr.right]);
      case "UnaryExpression":
        return any([expr.operand]);
      case "ParenthesizedExpression":
        return any([expr.expression]);
      case "FunctionCallExpression":
        return (
          any(expr.arguments.map((a) => a.value)) ||
          (expr.instance !== undefined && any([expr.instance]))
        );
      case "MethodCallExpression":
        return any([expr.object, ...expr.arguments.map((a) => a.value)]);
      case "RefExpression":
      case "DrefExpression":
        return any([expr.operand]);
      case "ArrayLiteralExpression":
        return any(expr.elements);
      case "NewExpression":
        return expr.arraySize !== undefined && any([expr.arraySize]);
      default:
        return false;
    }
  }

  /**
   * Render code that runs inside `rootUpper`'s with_lock(): reads of that
   * global go through `(*__glk)`; every other lock-taking sub-expression is
   * evaluated first into an `auto __gwv_N` temporary emitted at `indent`.
   */
  private renderUnderLock<T>(
    rootUpper: string,
    indent: string,
    render: () => T,
  ): T {
    const saved = this.lockCtx;
    this.lockCtx = {
      rootUpper,
      hoist: (code: string): string => {
        const tmp = `__gwv_${this.tempVarCounter++}`;
        this.emit(`${indent}auto ${tmp} = ${code};`);
        return tmp;
      },
    };
    try {
      return render();
    } finally {
      this.lockCtx = saved;
    }
  }

  /** Inside {@link renderUnderLock}: evaluate `render` outside the lock into a
   *  temporary and return the temporary's name. */
  private hoistOutOfLock(render: () => string): string {
    const ctx = this.lockCtx!;
    this.lockCtx = undefined;
    let code: string;
    try {
      code = render();
    } finally {
      this.lockCtx = ctx;
    }
    return ctx.hoist(code);
  }

  /** Whether a variable expression has anything after its base name. */
  private hasAccessTail(expr: VariableExpression): boolean {
    return (
      (expr.accessChain?.length ?? 0) > 0 ||
      expr.subscripts.length > 0 ||
      expr.fieldAccess.length > 0
    );
  }

  /** `expr`'s access tail on `(*__glk)`; index expressions that take a lock
   *  are evaluated first, into `temps`. */
  private renderLockedTail(expr: VariableExpression, temps: string[]): string {
    return this.renderAccessTail(
      "(*__glk)",
      expr,
      expr.name.toUpperCase(),
      (idx) => {
        const code = this.generateExpression(idx);
        if (!this.mayTakeLock(idx)) return code;
        const tmp = `__gi${this.tempVarCounter++}`;
        temps.push(`auto ${tmp} = ${code};`);
        return tmp;
      },
    );
  }

  /**
   * A read of a global: `G->read()` for a scalar, else one with_lock()
   * returning the addressed part. Lock-taking index expressions are evaluated
   * first, into temporaries of an immediately-invoked lambda.
   */
  private renderGlobalRead(expr: VariableExpression, ref: GlobalRef): string {
    if (!ref.composite && !this.hasAccessTail(expr)) {
      return `${ref.acc}read()`;
    }
    const temps: string[] = [];
    const inner = this.renderLockedTail(expr, temps);
    const locked = `${ref.acc}with_lock([&](auto* __glk){ return ${inner}; })`;
    if (temps.length === 0) return locked;
    return `[&]{ ${temps.join(" ")} return ${locked}; }()`;
  }

  /** Split a target into the part it addresses and a trailing partial-access
   *  selector (`.3`, `.%B1`), if any. */
  private splitBitTarget(target: VariableExpression): {
    base: VariableExpression;
    part: PartialAccess | undefined;
  } {
    const chain = target.accessChain;
    const step =
      chain && chain.length > 0 ? chain[chain.length - 1] : undefined;
    const last =
      chain && chain.length > 0
        ? step?.kind === "field"
          ? step.name
          : undefined
        : target.fieldAccess[target.fieldAccess.length - 1];
    const part = last === undefined ? undefined : parsePartialAccess(last);
    if (!part) {
      return { base: target, part: undefined };
    }
    const base: VariableExpression = {
      ...target,
      fieldAccess: target.fieldAccess.slice(0, -1),
    };
    if (chain) {
      const trimmed = this.trimLastFieldFromAccessChain(chain);
      if (trimmed) base.accessChain = trimmed;
      else delete base.accessChain;
    }
    return { base, part };
  }

  /** `lv = <value>`, or the read-modify-write of one part of `lv` (see
   *  partialAccessWrite). */
  private renderStore(
    lv: string,
    part: PartialAccess | undefined,
    value: string,
  ): string {
    if (part === undefined) return `${lv} = ${value}`;
    return `${lv} = ${this.partialAccessWrite(lv, value, part)}`;
  }

  /**
   * Store rendered `value` (which takes no lock) into a global target:
   * `G->write(v)` for a whole scalar, else one with_lock() (a bit as one
   * read-modify-write). Lock-taking indices are evaluated before the lock.
   */
  private emitGlobalStore(
    target: VariableExpression,
    ref: GlobalRef,
    value: string,
    indent: string,
  ): void {
    const upper = target.name.toUpperCase();
    if (!ref.composite && !this.hasAccessTail(target)) {
      this.emit(`${indent}${ref.acc}write(${value});`);
      return;
    }
    const body = this.renderUnderLock(upper, indent, () => {
      const { base, part } = this.splitBitTarget(target);
      return this.renderStore(
        this.renderAccessTail("(*__glk)", base, upper),
        part,
        value,
      );
    });
    this.emit(`${indent}${ref.acc}with_lock([&](auto* __glk){ ${body}; });`);
  }

  /**
   * Assignment to a global target. When the right-hand side reads the same
   * global, the whole assignment is one locked step (other lock-taking parts
   * evaluated first); otherwise the value is computed first and stored under
   * the lock.
   */
  private emitGlobalAssignment(
    target: VariableExpression,
    ref: GlobalRef,
    valueExpr: Expression,
    indent: string,
  ): void {
    const upper = target.name.toUpperCase();
    if (!this.expressionUsesRoot(valueExpr, upper)) {
      if (!ref.composite && !this.hasAccessTail(target)) {
        this.emit(
          `${indent}${ref.acc}write(${this.generateExpression(valueExpr)});`,
        );
        return;
      }
      const tmp = `__gwv_${this.tempVarCounter++}`;
      this.emit(
        `${indent}auto ${tmp} = ${this.generateExpression(valueExpr)};`,
      );
      this.emitGlobalStore(target, ref, tmp, indent);
      return;
    }
    const body = this.renderUnderLock(upper, indent, () => {
      const value = this.generateExpression(valueExpr);
      const { base, part } = this.splitBitTarget(target);
      const lv = this.hasAccessTail(base)
        ? this.renderAccessTail("(*__glk)", base, upper)
        : "(*__glk)";
      return this.renderStore(lv, part, value);
    });
    this.emit(`${indent}${ref.acc}with_lock([&](auto* __glk){ ${body}; });`);
  }

  /** The type `expr` names: its variable's type through its subscripts and
   *  fields, or undefined when unknown. */
  private accessType(expr: VariableExpression): string | undefined {
    let type = this.currentScopeVarTypes.get(expr.name.toUpperCase());
    const steps: AccessStep[] = expr.accessChain ?? [
      ...(expr.subscripts.length > 0
        ? [{ kind: "subscript" as const, indices: expr.subscripts }]
        : []),
      ...expr.fieldAccess.map((name) => ({ kind: "field" as const, name })),
    ];
    for (const [i, step] of steps.entries()) {
      if (type === undefined) return undefined;
      if (step.kind === "subscript") {
        const element: string | undefined = this.elementTypeName(
          type,
          undefined,
          expr.name.toUpperCase(),
          steps.slice(0, i + 1),
        );
        // `m[i][j]` of a two-dimensional array is `m[i, j]`
        if (element !== undefined || steps[i - 1]?.kind !== "subscript")
          type = element;
      } else if (step.kind === "field") {
        type = this.resolveMemberType(type, step.name);
      } else if (step.kind === "dereference") {
        // A pointer's or reference's type is recorded as its target's.
        continue;
      } else {
        return undefined;
      }
    }
    return type;
  }

  /**
   * The ST type name an expression yields, when it can be told: a variable
   * through its subscripts and fields, or a method's result.
   */
  private expressionTypeName(expr: Expression): string | undefined {
    switch (expr.kind) {
      case "VariableExpression":
        return this.accessType(expr);
      case "ParenthesizedExpression":
        return this.expressionTypeName(expr.expression);
      case "MethodCallExpression":
        return this.findMethodDecl(
          this.expressionTypeName(expr.object),
          expr.methodName,
        )?.returnType?.name;
      case "FunctionCallExpression":
        return this.calledDecl(expr)?.returnType?.name;
      default:
        return undefined;
    }
  }

  /**
   * A method's VAR_INPUT names in declared order (for positional arguments),
   * and those declared generic (ANY, ANY_INT, …), which take an `IEC_ANY`
   * built at the call site: METHOD is one of the scopes CODESYS declares
   * generics in. Read from the declaration `findMethodDecl` resolves, so a
   * block of this unit, of a library (its manifest prototype), a base it
   * EXTENDS and an interface are read alike.
   */
  private methodInputs(
    ownerType: string | undefined,
    methodName: string,
  ): { order: string[]; generics: Set<string> } {
    const order: string[] = [];
    const generics = new Set<string>();
    for (const p of this.methodCallParams(ownerType, methodName) ?? []) {
      if (p.kind !== "VAR_INPUT") continue;
      order.push(p.name);
      if (isDeclarableGenericType(p.type.name)) generics.add(p.name);
    }
    return { order, generics };
  }

  /** A method of `typeName` (or of a function block it extends). */
  private findMethodDecl(
    typeName: string | undefined,
    methodName: string,
  ): MethodDeclaration | undefined {
    const seen = new Set<string>();
    let current = typeName;
    while (
      current !== undefined &&
      this.ast !== undefined &&
      !seen.has(current.toUpperCase())
    ) {
      const upper = current.toUpperCase();
      seen.add(upper);
      const fb = findFunctionBlock(this.ast, upper);
      if (!fb) {
        // A method prototype of an interface or one it EXTENDS (6.6.6.6.1).
        for (const name of this.interfaceClosure([upper])) {
          const method = findInterface(this.ast, name)?.methods.find(
            (m) => m.name.toUpperCase() === methodName.toUpperCase(),
          );
          if (method) return method;
        }
        return undefined;
      }
      const method = fb.methods.find(
        (m) => m.name.toUpperCase() === methodName.toUpperCase(),
      );
      if (method) return method;
      current = fb.extends;
    }
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // FB_Init / FB_Exit (CODESYS "Method: FB_Init, FB_Reinit, FB_Exit"); the
  // runtime side is iec_fb_lifecycle.hpp.
  // ---------------------------------------------------------------------------

  /** True when the block or a block it EXTENDS declares FB_Init or FB_Exit. */
  private isLifecycleFb(typeName: string | undefined): boolean {
    if (typeName === undefined || this.ast === undefined) return false;
    return fbLineage(this.ast, typeName).some(
      (fb) =>
        ownMethod(fb, FB_INIT) !== undefined ||
        ownMethod(fb, FB_EXIT) !== undefined,
    );
  }

  /** True when the block or a block it EXTENDS declares FB_Exit. */
  private hasFbExit(typeName: string): boolean {
    return (
      this.ast !== undefined &&
      effectiveLifecycleMethod(this.ast, typeName, FB_EXIT) !== undefined
    );
  }

  /** `TYPE NAME` of each FB_Init input set at a declaration, as C++ parameters. */
  private fbInitCtorParams(
    typeName: string,
    withDefaults: boolean,
  ): { decl: string; name: string }[] {
    const init =
      this.ast !== undefined
        ? effectiveLifecycleMethod(this.ast, typeName, FB_INIT)
        : undefined;
    if (init === undefined) return [];
    return fbInitUserInputs(init).map(({ name, decl }) => {
      const cppType = this.mapTypeRefToCpp(decl.type);
      const param = `__p_${name}`;
      const dflt = !withDefaults
        ? ""
        : decl.initialValue !== undefined
          ? ` = ${this.generateInitializer(decl.initialValue, cppType, decl.type.name)}`
          : ` = ${cppType}{}`;
      return { decl: `${cppType} ${param}${dflt}`, name: param };
    });
  }

  /**
   * The C++ constructor arguments that build an instance of a block with
   * FB_Init / FB_Exit in place, from the declaration's FB_Init arguments and
   * initial assignments; undefined when the default constructor does (or the
   * type is no such block).
   */
  private lifecycleCtorArgs(
    type: { name: string; arrayDimensions?: unknown; referenceKind?: string },
    initialValue: Expression | undefined,
    initArguments: readonly Argument[] | undefined,
  ): string | undefined {
    if (
      type.arrayDimensions !== undefined ||
      (type.referenceKind ?? "none") !== "none" ||
      !this.isLifecycleFb(type.name)
    ) {
      return undefined;
    }
    const setter =
      initialValue?.kind === "StructInitializerExpression"
        ? generateStructInitializerSetter(
            initialValue,
            type.name,
            this.getStructInitEmitter(),
          )
        : undefined;
    if (setter === undefined && (initArguments ?? []).length === 0) {
      return undefined;
    }
    const hasInit =
      this.ast !== undefined &&
      effectiveLifecycleMethod(this.ast, type.name, FB_INIT) !== undefined;
    // Every FB_Init input in order, an omitted one at its initial value; the
    // two the system sets come first in the method and are dropped here.
    const values = hasInit
      ? this.generateCallArguments(
          type.name,
          FB_INIT,
          initArguments ?? [],
        ).slice(2)
      : [];
    return setter !== undefined
      ? ["strucpp::FbInitThen{}", setter, ...values].join(", ")
      : values.join(", ");
  }

  /**
   * The constructors of a block with FB_Init / FB_Exit (iec_fb_lifecycle.hpp):
   * the public one taking the FB_Init inputs, the in-place one applying a
   * declaration's initial assignments, and the deferred one a derived block
   * builds its base part with.
   */
  private emitLifecycleHeader(fb: FunctionBlockDeclaration): void {
    const params = this.fbInitCtorParams(fb.name, true);
    const plain = this.fbInitCtorParams(fb.name, false);
    this.emitHeader(`    ${fb.name}(${params.map((p) => p.decl).join(", ")});`);
    this.emitHeader("    template <typename S>");
    this.emitHeader(
      `    ${fb.name}(strucpp::FbInitThen, S setter${plain.map((p) => `, ${p.decl}`).join("")})`,
    );
    this.emitHeader(
      `        : ${fb.name}(${plain.map((p) => p.name).join(", ")}) { setter(*this); }`,
    );
    const ownInit = ownMethod(fb, FB_INIT);
    const ownExit = ownMethod(fb, FB_EXIT);
    // One FbLife per instance, in the first block of the lineage with FB_Exit.
    if (
      ownExit !== undefined &&
      (fb.extends === undefined || !this.hasFbExit(fb.extends))
    ) {
      this.emitHeader("    strucpp::FbLife __fb_life_;");
    }
    this.emitHeader("protected:");
    this.emitHeader(`    explicit ${fb.name}(strucpp::FbInitDeferred);`);
    if (ownInit !== undefined) {
      const own = fbInitUserInputs(ownInit).map(
        ({ name, decl }) => `${this.mapTypeRefToCpp(decl.type)} __p_${name}`,
      );
      this.emitHeader(`    void __fb_init_own(${own.join(", ")});`);
    }
    if (ownExit !== undefined) this.emitHeader("    void __fb_exit_own();");
    this.emitHeader("public:");
  }

  /** The constructors and destructor of a block with FB_Init / FB_Exit. */
  private emitLifecycleImplementation(
    fb: FunctionBlockDeclaration,
    implicitInits: string[],
  ): void {
    const name = fb.name;
    // Deferred: the implicit initialization only.
    const baseInit =
      fb.extends !== undefined && this.isLifecycleFb(fb.extends)
        ? [`${fb.extends}(strucpp::FbInitDeferred{})`]
        : [];
    const inits = [...baseInit, ...implicitInits];
    this.emit(`${name}::${name}(strucpp::FbInitDeferred)`);
    if (inits.length > 0) this.emit(`    : ${inits.join(", ")}`);
    this.emit("{");
    this.emit("    // Initialize variables");
    this.emit("}");
    this.emit("");
    // Public: then every FB_Init of the lineage, the base first.
    const params = this.fbInitCtorParams(name, false);
    this.emit(`${name}::${name}(${params.map((p) => p.decl).join(", ")})`);
    this.emit(`    : ${name}(strucpp::FbInitDeferred{})`);
    this.emit("{");
    const lineage = this.ast ? fbLineage(this.ast, name) : [];
    for (const level of [...lineage].reverse()) {
      const init = ownMethod(level, FB_INIT);
      if (init === undefined) continue;
      const args = fbInitUserInputs(init).map((i) => `__p_${i.name}`);
      this.emit(`    ${level.name}::__fb_init_own(${args.join(", ")});`);
    }
    if (this.hasFbExit(name)) this.emit("    __fb_life_.start();");
    this.emit("}");
    this.emit("");
    const ownInit = ownMethod(fb, FB_INIT);
    if (ownInit !== undefined) {
      const own = fbInitUserInputs(ownInit);
      const decls = own.map(
        ({ name: n, decl }) => `${this.mapTypeRefToCpp(decl.type)} __p_${n}`,
      );
      this.emit(`void ${name}::__fb_init_own(${decls.join(", ")}) {`);
      const args = ["true", "false", ...own.map((i) => `__p_${i.name}`)];
      this.emit(`    ${name}::FB_INIT(${args.join(", ")});`);
      this.emit("}");
      this.emit("");
    }
    if (ownMethod(fb, FB_EXIT) !== undefined) {
      this.emit(`void ${name}::__fb_exit_own() {`);
      this.emit(`    ${name}::FB_EXIT(false);`);
      this.emit("}");
      this.emit("");
    }
    // FB_Exit: the most derived destructor runs every FB_Exit, derived first,
    // while the whole instance still exists.
    if (this.hasFbExit(name)) {
      this.emit(`${name}::~${name}() {`);
      this.emit("    if (__fb_life_.end()) {");
      for (const level of lineage) {
        if (ownMethod(level, FB_EXIT) !== undefined) {
          this.emit(`        ${level.name}::__fb_exit_own();`);
        }
      }
      this.emit("    }");
      this.emit("}");
      this.emit("");
    }
  }

  /**
   * VAR_STAT of a block or program (CODESYS "Variable: VAR_STAT"): one
   * storage for the type, shared by its instances, kept between calls — a
   * static data member, declared here and defined by
   * {@link emitStaticMemberDefinitions}.
   */
  private emitStaticMembersHeader(
    varBlocks: readonly CompilationUnit["programs"][0]["varBlocks"][0][],
  ): void {
    const statics = varBlocks.filter((b) => b.blockType === "VAR_STAT");
    if (statics.length === 0) return;
    this.emitHeader(
      "    // Static variables (VAR_STAT), shared by every instance",
    );
    for (const block of statics) {
      for (const decl of block.declarations) {
        const cppType = this.mapTypeRefToCpp(decl.type);
        for (const name of decl.names) {
          this.emitHeader(
            `    static ${cppType} ${this.mangleMemberIfNeeded(name, decl.type.name)};`,
          );
        }
      }
    }
  }

  /** The definitions of the static data members of {@link emitStaticMembersHeader}. */
  private emitStaticMemberDefinitions(
    className: string,
    varBlocks: readonly CompilationUnit["programs"][0]["varBlocks"][0][],
  ): void {
    let any = false;
    for (const block of varBlocks) {
      if (block.blockType !== "VAR_STAT") continue;
      for (const decl of block.declarations) {
        const cppType = this.mapTypeRefToCpp(decl.type);
        const init = this.localInitializer(decl, cppType);
        for (const name of decl.names) {
          const member = this.mangleMemberIfNeeded(name, decl.type.name);
          this.emit(
            `${cppType} ${className}::${member}${init === "" ? "{}" : init};`,
          );
          any = true;
        }
      }
    }
    if (any) this.emit("");
  }

  /**
   * What follows a local's name in its C++ definition: `{args}` for an
   * instance built in place (FB_Init), ` = init` for an initial value, else
   * nothing.
   */
  protected localInitializer(decl: VarDeclaration, cppType: string): string {
    const inPlace = this.lifecycleCtorArgs(
      decl.type,
      decl.initialValue,
      decl.initArguments,
    );
    // Braces: `T X(T2(*&d));` would declare a function.
    if (inPlace !== undefined) return `{${inPlace}}`;
    return decl.initialValue
      ? ` = ${this.generateInitializer(decl.initialValue, cppType, decl.type.name)}`
      : "";
  }

  /** A member of a block (or structure) declared REFERENCE TO. */
  private isReferenceToMember(
    typeName: string | undefined,
    member: string,
  ): boolean {
    if (typeName === undefined) return false;
    const kind = this.accessLookup.field(typeName, member)?.type.referenceKind;
    return kind === "reference_to";
  }

  /**
   * The variable a REFERENCE TO parameter or input is bound to by a call
   * (CODESYS "Data Type: REFERENCE TO"): a REFERENCE TO argument passes on
   * what it refers to (so a reference to a derived structure binds a
   * parameter of its base, STRUCT EXTENDS), any other argument itself.
   */
  private referenceBindTarget(value: Expression): string {
    return this.namesByReference(value)
      ? `${this.generateAliasLvalue(value)}.target()`
      : `*${this.generateAddressOf(value)}`;
  }

  /**
   * The argument for a REFERENCE TO input of a method or function, bound to
   * the argument; undefined for any other parameter.
   */
  private referenceInputArgument(
    param: { kind: string; type: TypeShape } | undefined,
    value: Expression,
  ): string | undefined {
    if (
      param?.kind !== "VAR_INPUT" ||
      param.type.referenceKind !== "reference_to"
    ) {
      return undefined;
    }
    return `${this.mapTypeRefToCpp(param.type)}(${this.referenceBindTarget(value)})`;
  }

  /**
   * A REFERENCE TO variable passed to a parameter that is not itself a
   * reference: IEC 61131-3 / CODESYS dereference a reference wherever it is
   * used as a value, so an input receives the referenced value and an
   * in-out / output the referenced variable. Any other argument: `code`.
   */
  private dereferenceArgument(
    kind: string | undefined,
    type: { referenceKind?: string } | undefined,
    value: Expression,
    code: string,
  ): string {
    if (!this.isReferenceToVariable(value)) return code;
    if (type?.referenceKind !== undefined && type.referenceKind !== "none") {
      return code;
    }
    return kind === "VAR_IN_OUT" || kind === "VAR_OUTPUT"
      ? `${code}.target()`
      : `${code}.get()`;
  }

  /** A plain REFERENCE TO variable (not a member or element of it). */
  private isReferenceToVariable(expr: Expression): boolean {
    return (
      expr.kind === "VariableExpression" &&
      expr.fieldAccess.length === 0 &&
      expr.subscripts.length === 0 &&
      !expr.isDereference &&
      (expr.accessChain === undefined || expr.accessChain.length === 0) &&
      this.currentScopeVarRefKinds.get(expr.name.toUpperCase()) ===
        "reference_to"
    );
  }

  /** Whether each positional parameter of a method is passed by reference. */

  private methodParamByRef(method: MethodDeclaration | undefined): boolean[] {
    const byRef: boolean[] = [];
    for (const block of method?.varBlocks ?? []) {
      const kind = block.blockType;
      if (
        kind !== "VAR_INPUT" &&
        kind !== "VAR_IN_OUT" &&
        kind !== "VAR_OUTPUT"
      ) {
        continue;
      }
      for (const decl of block.declarations) {
        for (let i = 0; i < decl.names.length; i++) {
          byRef.push(kind !== "VAR_INPUT");
        }
      }
    }
    return byRef;
  }

  /**
   * The arguments of a method call bound by reference (VAR_IN_OUT, VAR_OUTPUT)
   * to a shared global, or one of its elements or members: they must reach the
   * method as the global's own storage, never a copy.
   */
  private methodGlobalByRefArgs(
    objectType: string | undefined,
    method: string,
    args: Argument[],
  ): Argument[] {
    const byRef = this.methodParamByRef(
      this.findMethodDecl(objectType, method),
    );
    const plan = this.methodCallPlan(objectType, method, args);
    const out: Argument[] = [];
    plan.forEach((entry, i) => {
      const value = entry.arg?.value;
      if (
        byRef[i] === true &&
        value !== undefined &&
        value.kind === "VariableExpression" &&
        this.isGlobalAccess(value) &&
        this.splitBitTarget(value).part === undefined
      ) {
        out.push(entry.arg!);
      }
    });
    return out;
  }

  /**
   * A method call that binds shared globals by reference (and may be called
   * on one): under the call lock, each global held for the call and passed as
   * its own storage, as a function's in-outs are. By-value arguments that take
   * a lock are evaluated first, before the call lock.
   */
  private renderMethodCallHeld(
    object: VariableExpression | string,
    objectType: string | undefined,
    method: string,
    args: Argument[],
    member: string,
  ): string {
    const byRef = this.methodParamByRef(
      this.findMethodDecl(objectType, method),
    );
    const plan = this.methodCallPlan(objectType, method, args);
    const pre: string[] = [];
    const holds: string[] = [];
    const overrides = new Map(this.argOverrides ?? []);
    const savedHeld = this.callLockHeld;
    const savedOverrides = this.argOverrides;
    this.callLockHeld = new Set<string>();
    try {
      const { order, generics } = this.methodInputs(objectType, method);
      const globals = new Set(
        this.methodGlobalByRefArgs(objectType, method, args),
      );
      let positional = 0;
      plan.forEach((entry, i) => {
        const arg = entry.arg;
        if (arg === undefined) return;
        const value = arg.value;
        const paramName = arg.name ?? order[positional];
        if (arg.name === undefined) positional++;
        if (globals.has(arg) && value.kind === "VariableExpression") {
          const ref = this.globalRefOf(value.name.toUpperCase())!;
          overrides.set(value, this.heldStorage(value, ref, "", holds));
          return;
        }
        const generic =
          paramName !== undefined && generics.has(paramName.toUpperCase());
        if (byRef[i] !== true && !generic && this.mayTakeLock(value)) {
          const tmp = `__gma${this.tempVarCounter++}`;
          pre.push(`auto ${tmp} = ${this.generateExpression(value)};`);
          overrides.set(value, tmp);
        }
      });
      const target =
        typeof object === "string"
          ? object
          : this.referencedInstance(
              object,
              this.heldStorage(
                object,
                this.globalRefOf(object.name.toUpperCase())!,
                "",
                holds,
              ),
            );
      this.argOverrides = overrides;
      const codes = this.generateCallArguments(objectType, method, args);
      return (
        `[&]{ ${pre.join(" ")} strucpp::GlobalCallLock __gcl${this.tempVarCounter++}; ` +
        `${holds.join(" ")} return ${target}${member}${method}(${codes.join(", ")}); }()`
      );
    } finally {
      this.argOverrides = savedOverrides;
      this.callLockHeld = savedHeld;
    }
  }

  /**
   * Call of `method` on a function block instance held in a shared global
   * (the global, an element or a member of it), under that global's lock.
   * By-value arguments and indices that take a lock are evaluated first.
   */
  private renderGlobalMethodCall(
    object: VariableExpression,
    ref: GlobalRef,
    objectType: string | undefined,
    method: string,
    args: Argument[],
  ): string {
    const byRef = this.methodParamByRef(
      this.findMethodDecl(objectType, method),
    );
    const temps: string[] = [];
    // Generic parameters take a descriptor, as in an unlocked method call.
    const codes = this.generateCallArguments(objectType, method, args);
    const plan = this.methodCallPlan(objectType, method, args);
    const callArgs = plan.map((entry, i) => {
      const code = codes[i]!;
      if (entry.arg === undefined) return code;
      if (byRef[i] === true || !this.mayTakeLock(entry.arg.value)) return code;
      const tmp = `__gma${this.tempVarCounter++}`;
      temps.push(`auto ${tmp} = ${code};`);
      return tmp;
    });
    const target = this.referencedInstance(
      object,
      this.renderLockedTail(object, temps),
    );
    const call = `${ref.acc}with_lock([&](auto* __glk){ return ${target}.${method}(${callArgs.join(", ")}); })`;
    return temps.length === 0
      ? call
      : `[&]{ ${temps.join(" ")} return ${call}; }()`;
  }

  /**
   * Generate header declaration for a function block.
   */
  private generateFBHeaderDeclaration(
    fb: CompilationUnit["functionBlocks"][0],
  ): void {
    // Populate interface method names for variable/method collision detection
    this.currentFBInterfaceMethods = this.getInterfaceMethodNames(fb);

    // Build inheritance clause
    const bases: string[] = [];
    if (fb.extends) {
      bases.push(`public ${fb.extends}`);
    }
    if (fb.implements) {
      for (const iface of fb.implements) {
        bases.push(`public virtual ${interfaceClassName(iface)}`);
      }
    }
    const inheritance = bases.length > 0 ? ` : ${bases.join(", ")}` : "";
    const finalSpec = fb.isFinal ? " final" : "";

    this.emitHeaderLineDirective(fb.sourceSpan.startLine);
    const classLine = this.currentHeaderLine;
    this.emitHeader(`class ${fb.name}${finalSpec}${inheritance} {`);
    this.emitHeader("public:");
    this.recordHeaderLineMapping(fb.sourceSpan.startLine, classLine);

    // Member names in this FB — used to detect a member that shadows the type
    // of a sibling member (e.g. F_LAMP has both `ONTIME : UDINT` and
    // `RUNTIME : ONTIME`, where the FB type ONTIME also exists). C++ member
    // lookup would resolve the bare type name to the data member, so such a
    // member declaration needs an elaborated `class`/`struct` specifier.
    const fbMemberNames = new Set<string>();
    for (const block of fb.varBlocks) {
      for (const decl of block.declarations) {
        for (const n of decl.names) fbMemberNames.add(n.toUpperCase());
      }
    }

    // Generate member variables
    for (const block of fb.varBlocks) {
      // VAR_EXTERNAL is a reference to a configuration global, not a member of
      // the FB — emitted below as a GlobalVar<V>* pointing at the file-scope
      // canonical (mirrors the PROGRAM path). Handling it here as a plain member
      // would give the FB a private copy that never touches the shared global.
      if (block.blockType === "VAR_EXTERNAL") continue;
      // VAR_TEMP is created at each call (IEC 61131-3 6.5.2.1): declared as
      // locals of operator(), not as members of the instance.
      if (block.blockType === "VAR_TEMP") continue;
      // VAR_STAT is one storage for the type, emitted below.
      if (block.blockType === "VAR_STAT") continue;

      const comment =
        block.blockType === "VAR_INPUT"
          ? "// Inputs"
          : block.blockType === "VAR_OUTPUT"
            ? "// Outputs"
            : block.blockType === "VAR_IN_OUT"
              ? "// In-Out"
              : "// Local variables";

      this.emitHeader(`    ${comment}`);
      for (const decl of block.declarations) {
        const cppType = this.mapTypeRefToCpp(decl.type);
        const tag = this.elaboratedTagIfShadowed(decl.type.name, fbMemberNames);
        // An FB passed as an inout is aliased, not copied: the callee reads and
        // writes the caller's instance and may call it.
        const byRef =
          block.blockType === "VAR_IN_OUT" &&
          this.knownFBTypes.has(decl.type.name.toUpperCase());
        // A value in-out is the caller's variable, bound by reference at the
        // call (IEC 61131-3 §3.48) — see strucpp::InOut in iec_var.hpp.
        const valueInout =
          block.blockType === "VAR_IN_OUT" &&
          !byRef &&
          !decl.type.name.toUpperCase().startsWith("__VLA_");
        for (const name of decl.names) {
          const memberName = this.mangleMemberIfNeeded(name, decl.type.name);
          this.emitHeaderLineDirective(decl.sourceSpan.startLine);
          const memberLine = this.currentHeaderLine;
          this.emitHeader(
            byRef
              ? `    ${tag}${cppType}* ${memberName} = nullptr;`
              : valueInout
                ? // A VAR_IN_OUT CONSTANT (CODESYS) is only read.
                  `    strucpp::${block.isConstant ? "InOutConst" : "InOut"}<${tag}${cppType}> ${memberName};`
                : `    ${tag}${cppType} ${memberName};`,
          );
          this.recordHeaderLineMapping(decl.sourceSpan.startLine, memberLine);
          // R_EDGE / F_EDGE: the memory of the implicit R_TRIG / F_TRIG
          // (IEC 61131-3 6.6.3.2 item 13, Table 44), as their M starts: an
          // F_EDGE's (NOT the input last seen) TRUE, as F_TRIG's M := TRUE,
          // so a first call with the input FALSE is no falling edge.
          if (block.blockType === "VAR_INPUT" && decl.edge !== undefined) {
            this.emitHeader(
              `    bool ${edgeMemoryName(memberName)} = ${decl.edge === "F_EDGE" ? "true" : "false"};`,
            );
          }
        }
      }
    }

    this.emitStaticMembersHeader(fb.varBlocks);

    // VAR_EXTERNAL members: a pointer to the file-scope canonical GlobalVar<V>
    // (same shape a PROGRAM uses). Bound in the constructor to &<ns>::<name>.
    const fbExternals = this.collectFBExternals(fb);
    if (fbExternals.length > 0) {
      this.emitHeader("    // External variables (pointers to shared globals)");
      for (const ext of fbExternals) {
        this.emitHeader(
          `    GlobalVar<${ext.cppType}>* ${ext.name} = nullptr;`,
        );
      }
    }

    // IEC 61131-3 implicit ENO output. Mirrors EN at every call site, so
    // user code that does `IF inst.ENO THEN ...` after invoking the FB
    // resolves. Default is true so FBs invoked without an EN pin see ENO=1
    // (matches the standard: ENO defaults to TRUE when EN is omitted).
    // Only emitted on the leaf FB; if it extends another FB, the parent
    // already provides ENO.
    if (
      (fb.extends === undefined || fb.extends === "") &&
      !declaresVariable(fb.varBlocks, "ENO")
    ) {
      this.emitHeader("");
      this.emitHeader("    // Implicit IEC 61131-3 ENO pin (mirrors EN)");
      this.emitHeader("    IEC_BOOL ENO = true;");
    }
    if (this.taskedFbTypes().has(fb.name.toUpperCase())) {
      this.emitHeader("");
      this.emitHeader(
        "    // Set in the instance a task of its own runs (6.8.2 e): a call passes the inputs only",
      );
      this.emitHeader("    bool __STRUCPP_TASKED = false;");
    }

    this.emitHeader("");
    this.emitHeader("    // Constructor");
    if (this.isLifecycleFb(fb.name)) {
      this.emitLifecycleHeader(fb);
    } else {
      this.emitHeader(`    ${fb.name}();`);
    }
    this.emitHeader("");
    this.emitHeader("    // Execute function block");

    // The call of a function block is bound dynamically (IEC 61131-3
    // §6.6.7.2.9 rule 4, §6.6.8.3): a derived instance reached through a base
    // in-out runs its own body. A FINAL block with no base has nothing to bind.
    this.emitHeader(
      !fb.isFinal || fb.extends
        ? "    virtual void operator()();"
        : "    void operator()();",
    );

    // Generate method declarations (grouped by visibility)
    if (fb.methods.length > 0) {
      this.emitHeader("");
      this.generateMethodDeclarations(fb.methods, this.isSealedFb(fb));
    }

    // Generate property declarations
    if (fb.properties.length > 0) {
      this.emitHeader("");
      this.generatePropertyDeclarations(fb.properties, this.isSealedFb(fb));
    }

    // Virtual destructor (needed for classes with virtual methods)
    if (fb.methods.length > 0 || fb.properties.length > 0 || !fb.isFinal) {
      this.emitHeader("");
      // FB_Exit runs from the destructor (iec_fb_lifecycle.hpp).
      this.emitHeader(
        this.hasFbExit(fb.name)
          ? `    virtual ~${fb.name}();`
          : `    virtual ~${fb.name}() = default;`,
      );
    }

    // Assignment attempt (6.6.6.7): this instance as one of its interfaces,
    // as its own type or as a type it EXTENDS (a downcast of a reference,
    // Table 52 feature 2). Without RTTI (boards build with -fno-rtti) each
    // block answers __iec_query(id) for the ids it has; a derived block asks
    // its base for the rest.
    if (this.hasTypeQuery(fb)) {
      const own = fb.implements ?? [];
      this.emitHeader("");
      this.emitHeader("public:");
      // The root of a chain that implements no interface declares it.
      this.emitHeader(
        fb.extends || this.fbImplementsInterfaces(fb.name)
          ? "    void* __iec_query(const void* id) noexcept override {"
          : "    virtual void* __iec_query(const void* id) noexcept {",
      );
      this.emitHeader(
        `        if (id == IEC_TYPE_ID<${fb.name}>::get()) return static_cast<${fb.name}*>(this);`,
      );
      for (const name of own.length > 0 ? this.interfaceClosure(own) : []) {
        const cls = interfaceClassName(name);
        this.emitHeader(
          `        if (id == IEC_TYPE_ID<${cls}>::get()) return static_cast<${cls}*>(this);`,
        );
      }
      // The instance itself, for CODESYS __QUERYPOINTER.
      this.emitHeader(
        `        if (id == IEC_TYPE_ID<strucpp::IEC_INSTANCE_ADDRESS>::get()) return static_cast<void*>(this);`,
      );
      this.emitHeader(
        fb.extends
          ? `        return ${fb.extends}::__iec_query(id);`
          : "        return nullptr;",
      );
      this.emitHeader("    }");
    }

    // Test build: add mock infrastructure
    if (this.options.isTestBuild) {
      this.emitHeader("");
      this.emitHeader("    // Test mock infrastructure");
      this.emitHeader("    bool __mocked_ = false;");
      this.emitHeader("    struct { int call_count = 0; } __mock_state_;");
    }

    this.emitHeader("};");
    this.emitHeader("");
  }

  /**
   * Generate header declaration for a program.
   */
  private generateProgramHeaderDeclaration(
    prog: CompilationUnit["programs"][0],
  ): void {
    // A program has no methods: its members are not renamed for the method
    // names of the block generated before it.
    this.currentFBInterfaceMethods = new Set();
    this.emitHeaderLineDirective(prog.sourceSpan.startLine);
    const classLine = this.currentHeaderLine;
    this.emitHeader(`class Program_${prog.name} : public ProgramBase {`);
    this.emitHeader("public:");
    this.recordHeaderLineMapping(prog.sourceSpan.startLine, classLine);

    // Generate member variables and collect located variables
    this.emitStaticMembersHeader(prog.varBlocks);
    for (const block of prog.varBlocks) {
      // VAR_TEMP is created at each call (IEC 61131-3 6.5.2.1): a local of
      // run(), not a member of the instance.
      if (block.blockType === "VAR_TEMP") continue;
      if (block.blockType === "VAR_STAT") continue;
      for (const decl of block.declarations) {
        const cppType = this.mapTypeRefToCpp(decl.type);
        for (const name of decl.names) {
          const memberName = this.mangleMemberIfNeeded(name, decl.type.name);
          this.emitHeaderLineDirective(decl.sourceSpan.startLine);
          const memberLine = this.currentHeaderLine;
          if (decl.address) {
            // Generate variable with optional address comment
            this.emitHeader(
              `    ${cppType} ${memberName};  // AT ${decl.address}`,
            );
            // Collect located variable info
            this.collectLocatedVar(name, decl, prog.name);
          } else {
            this.emitHeader(`    ${cppType} ${memberName};`);
          }
          // R_EDGE / F_EDGE of a program input (Table 47, 6a 6b): the
          // memory of its implicit R_TRIG / F_TRIG, as in a block.
          if (block.blockType === "VAR_INPUT" && decl.edge !== undefined) {
            this.emitHeader(
              `    bool ${edgeMemoryName(memberName)} = ${decl.edge === "F_EDGE" ? "true" : "false"};`,
            );
          }
          this.recordHeaderLineMapping(decl.sourceSpan.startLine, memberLine);
        }
      }
    }

    this.emitHeader("");
    // Implicit IEC 61131-3 ENO pin. Mirrors EN at every call site, so
    // user code that does `IF prog.ENO THEN ...` after invoking the
    // program (or the test framework that wraps a program as a UUT and
    // invokes it like an FB) resolves. Default true matches the
    // standard's "ENO defaults to TRUE when EN is omitted".
    if (!declaresVariable(prog.varBlocks, "ENO")) {
      this.emitHeader("    // Implicit IEC 61131-3 ENO pin (mirrors EN)");
      this.emitHeader("    IEC_BOOL ENO = true;");
    }
    this.emitHeader("");
    this.emitHeader("    // Constructor");
    this.emitHeader(`    Program_${prog.name}();`);
    this.emitHeader("");
    this.emitHeader("    // Run program");
    this.emitHeader("    void run() override;");
    this.programMembersHeader(prog.name);
    this.emitHeader("};");
    this.emitHeader("");
  }

  /**
   * Generate header declaration for a function.
   */
  private generateFunctionHeaderDeclaration(
    func: CompilationUnit["functions"][0],
  ): void {
    const params = this.generateFunctionParams(func);

    this.emitHeaderLineDirective(func.sourceSpan.startLine);
    const declLine = this.currentHeaderLine;
    this.emitHeader(
      `${this.functionCppResult(func)} ${func.name}(${params.join(", ")});`,
    );
    this.recordHeaderLineMapping(func.sourceSpan.startLine, declLine);
  }

  /**
   * Generate function parameter list including VAR_INPUT and VAR_IN_OUT.
   * VAR_IN_OUT parameters are passed by reference.
   * VLA types use ArrayView instead of IECVar reference.
   */
  protected generateFunctionParams(
    func: CompilationUnit["functions"][0],
  ): string[] {
    const params: string[] = [];
    for (const block of func.varBlocks) {
      if (block.blockType === "VAR_INPUT") {
        // How each input crosses the call (methodInputPassing), as a
        // method's: its payload, its text or its descriptor, the function
        // binding its own IEC variable of that name (functionParamBindings).
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            const cppName = this.functionVarName(name, decl.type.name);
            const passing = this.methodInputPassing(decl.type);
            params.push(
              passing === undefined
                ? `${this.mapTypeRefToCpp(decl.type)} ${cppName}`
                : `${passing.param} ${cppName}${METHOD_INPUT_SUFFIX}`,
            );
          }
        }
      } else if (block.blockType === "VAR_IN_OUT") {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            // VLA types (ArrayView) are already reference-like; others need &
            const pname = this.functionVarName(name, decl.type.name);
            if (decl.type.name.startsWith("__VLA_")) {
              params.push(`${this.mapTypeRefToCpp(decl.type)} ${pname}`);
            } else {
              // mapTypeRefToCpp preserves arrayDimensions / elementTypeName
              // (so inline ARRAY params emit Array1D<...>) but we still want
              // STRING/WSTRING maxLength dropped so any string size binds to
              // the &-reference — strip it on a shallow copy of the typeRef.
              // A VAR_IN_OUT CONSTANT (CODESYS) is only read.
              params.push(
                `${block.isConstant ? "const " : ""}${this.mapTypeRefToCpp(this.toParamTypeRef(decl.type))}& ${pname}`,
              );
            }
          }
        }
      } else if (block.blockType === "VAR_OUTPUT") {
        // By pointer, NULL for an output the call omits: the function binds
        // its own slot then (functionParamBindings), so a call site builds
        // no temporary for it — as a method's outputs. An ARRAY [*] is a view
        // onto the caller's array, which IEC 61131-3 6.6.2.3 requires.
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            if (VLA_TYPE_NAME.test(decl.type.name)) {
              params.push(
                `${this.mapTypeRefToCpp(decl.type)} ${this.functionVarName(name, decl.type.name)}`,
              );
              continue;
            }
            params.push(
              `${this.mapTypeRefToCpp(this.toParamTypeRef(decl.type))}* ${this.functionVarName(name, decl.type.name)}${METHOD_OUTPUT_SUFFIX}`,
            );
          }
        }
      }
    }
    return params;
  }

  /**
   * How a method's VAR_INPUT crosses the call, when lighter than its IEC
   * wrapper by value (which C++ builds as a temporary at every call site): an
   * elementary value as its payload (`INT_t`), a STRING as `const char*`
   * (the method copies it into its STRING(n), truncating as an assignment
   * does), a generic (ANY) descriptor by const reference. Undefined for any
   * other input (passed as before). An omitted input is still given its
   * declared initial value at the call (IEC 61131-3 Ed.3 6.6.1.4.2), now in
   * this lighter form.
   */
  /** Inputs of every method but the lifecycle ones (FB_Init, FB_Reinit,
   *  FB_Exit: called once per instance by construction, never at a call
   *  site worth shrinking) take the lighter forms. */
  private lightInputs(methodName: string): boolean {
    const upper = methodName.toUpperCase();
    return upper !== FB_INIT && upper !== FB_EXIT && upper !== "FB_REINIT";
  }

  private methodInputPassing(type: {
    name: string;
    arrayDimensions?: unknown;
    referenceKind?: string;
  }): { kind: "payload" | "string" | "any"; param: string } | undefined {
    if (type.arrayDimensions !== undefined) return undefined;
    if (type.referenceKind !== undefined && type.referenceKind !== "none") {
      return undefined;
    }
    const upper = type.name.toUpperCase();
    if (isDeclarableGenericType(type.name) || isAnyDescriptorType(type.name)) {
      return { kind: "any", param: "const strucpp::IEC_ANY&" };
    }
    if (upper === "STRING") return { kind: "string", param: "const char*" };
    if (upper === "WSTRING") return undefined;
    if (TYPE_CLASS_BY_IEC_TYPE[upper] === undefined) return undefined;
    return { kind: "payload", param: this.typeCodeGen.mapTypeToCpp(upper) };
  }

  /** The opening lines of a function body: each input passed in a lighter
   *  form bound as its own IEC variable (the function's copy, as before), and
   *  each VAR_OUTPUT bound by its own name to the caller's variable, or to a
   *  slot built only when omitted. */
  private functionParamBindings(
    func: CompilationUnit["functions"][0],
  ): string[] {
    const lines: string[] = [];
    for (const block of func.varBlocks) {
      if (block.blockType !== "VAR_INPUT") continue;
      for (const decl of block.declarations) {
        if (this.methodInputPassing(decl.type) === undefined) continue;
        for (const name of decl.names) {
          const cppName = this.functionVarName(name, decl.type.name);
          lines.push(
            `    ${this.mapTypeRefToCpp(decl.type)} ${cppName}(${cppName}${METHOD_INPUT_SUFFIX});`,
          );
        }
      }
    }
    for (const block of func.varBlocks) {
      if (block.blockType !== "VAR_OUTPUT") continue;
      for (const decl of block.declarations) {
        for (const name of decl.names) {
          lines.push(
            ...this.outputBinding(
              decl,
              this.functionVarName(name, decl.type.name),
            ),
          );
        }
      }
    }
    return lines;
  }

  /**
   * A function's or method's VAR_OUTPUT at the top of its body: bound to the
   * caller's variable (or a slot of its own when the call leaves it out), then
   * set to its initial value. A function stores nothing from one call to the
   * next, its outputs neither (IEC 61131-3 6.6.2.1, 6.6.2.3; a method's
   * variables likewise, 6.6.5.4.4 rule 9): an output the body does not write
   * has its initial value after the call, not what the caller's variable held.
   * An ARRAY [*] is the caller's array, each element set to the element type's.
   */
  private outputBinding(decl: VarDeclaration, cppName: string): string[] {
    if (VLA_TYPE_NAME.test(decl.type.name)) {
      const elem = VLA_TYPE_NAME.exec(decl.type.name)![2]!;
      const elemCpp = this.isUserDefinedType(elem)
        ? elem
        : this.mapVarTypeToCpp(elem, decl.type.elementMaxLength);
      const init =
        decl.elementInitialValue !== undefined
          ? `${elemCpp}(${this.generateInitializer(decl.elementInitialValue, elemCpp, elem)})`
          : `${elemCpp}{}`;
      return this.isFBType(elem) ? [] : [`    ${cppName}.fill(${init});`];
    }
    const cppType = this.mapTypeRefToCpp(this.toParamTypeRef(decl.type));
    const lines = [
      `    strucpp::OutSlot<${cppType}> ${cppName}__slot; ${cppType}& ${cppName} = ${cppName}__slot.bind(${cppName}${METHOD_OUTPUT_SUFFIX}); (void)${cppName};`,
    ];
    const direct =
      !decl.type.referenceKind || decl.type.referenceKind === "none";
    if (direct && !this.isFBType(decl.type.name)) {
      const fullType = this.mapTypeRefToCpp(decl.type);
      lines.push(
        `    { ${fullType} ${cppName}__init${this.localInitializer(decl, fullType)}; ${cppName} = ${cppName}__init; }`,
      );
    }
    return lines;
  }

  /** The C++ name of a function parameter or local: `<name>_` when it is
   *  named like its own user type, as the body refers to it (enterScope). */
  private functionVarName(name: string, typeName: string): string {
    return this.isUserDefinedType(typeName) &&
      name.toUpperCase() === typeName.toUpperCase()
      ? `${name}_`
      : name;
  }

  // ===========================================================================
  // OOP Code Generation (Phase 5.2)
  // ===========================================================================

  /**
   * Generate header declaration for an interface.
   * Interfaces become abstract classes with pure virtual methods.
   */
  private generateInterfaceHeaderDeclaration(
    iface: InterfaceDeclaration,
  ): void {
    // Virtual bases: an interface reached along several EXTENDS / IMPLEMENTS
    // paths is one base (6.6.6.6.1), so the conversion to it is unambiguous.
    const bases =
      iface.extends && iface.extends.length > 0
        ? iface.extends.map((e) => `public virtual ${interfaceClassName(e)}`)
        : ["public virtual IEC_IFACE_ROOT"];
    const className = interfaceClassName(iface.name);

    // Repeated from the forward declarations so a library's chunk of this
    // interface carries its variable type too (a repeated alias is legal).
    this.emitHeader(`class ${className};`);
    this.emitHeader(`using ${iface.name} = IEC_IFACE_REF<${className}>;`);
    this.emitHeaderLineDirective(iface.sourceSpan.startLine);
    const classLine = this.currentHeaderLine;
    this.emitHeader(`class ${className} : ${bases.join(", ")} {`);
    this.emitHeader("public:");
    this.emitHeader(`    virtual ~${className}() = default;`);
    this.recordHeaderLineMapping(iface.sourceSpan.startLine, classLine);

    for (const method of iface.methods) {
      const returnType = method.returnType
        ? this.mapTypeRefToCpp(method.returnType)
        : "void";
      const params = this.generateMethodParamList(method);
      if (method.sourceSpan) {
        this.emitHeaderLineDirective(method.sourceSpan.startLine);
        const methodLine = this.currentHeaderLine;
        this.emitHeader(
          `    virtual ${returnType} ${method.name}(${params}) = 0;`,
        );
        this.recordHeaderLineMapping(method.sourceSpan.startLine, methodLine);
      } else {
        this.emitHeader(
          `    virtual ${returnType} ${method.name}(${params}) = 0;`,
        );
      }
    }

    // Property prototypes: the accessors an implementing block provides,
    // named as a block's property accessors are (generatePropertyDeclarations).
    for (const prop of iface.properties ?? []) {
      const type = this.mapTypeRefToCpp(prop.type);
      if (prop.getter) {
        this.emitHeader(`    virtual ${type} get_${prop.name}() = 0;`);
      }
      if (prop.setter) {
        this.emitHeader(
          `    virtual void set_${prop.name}(${type} ${prop.name}) = 0;`,
        );
      }
    }

    this.emitHeader("};");
    this.emitHeader("");
  }

  /**
   * Whether no call of `fb`'s methods can bind to another block's: a program
   * compile (which sees every block), no base, no interface, not ABSTRACT, and
   * nothing EXTENDS it. Its methods are then ordinary member functions, which a
   * linker drops when nothing calls them; virtual, every method of an
   * instantiated block was kept through its vtable.
   */
  private isSealedFb(fb: CompilationUnit["functionBlocks"][0]): boolean {
    if (this.options.libraryCompile || this.options.isTestBuild) return false;
    if (fb.extends || (fb.implements?.length ?? 0) > 0 || fb.isAbstract) {
      return false;
    }
    const name = fb.name.toUpperCase();
    if (this.extendedFbNames.has(name)) return false;
    if (
      this.ast?.functionBlocks.some(
        (other) => other.extends?.toUpperCase() === name,
      )
    ) {
      return false;
    }
    return !fb.methods.some((m) => m.isAbstract || m.isOverride);
  }

  /**
   * Generate method declarations in the class header, grouped by visibility.
   * `sealed`: see {@link isSealedFb}.
   */
  private generateMethodDeclarations(
    methods: MethodDeclaration[],
    sealed = false,
  ): void {
    // Group by visibility
    const groups: Record<Visibility, MethodDeclaration[]> = {
      PUBLIC: [],
      PRIVATE: [],
      PROTECTED: [],
      INTERNAL: [],
    };
    for (const method of methods) {
      groups[method.visibility].push(method);
    }

    // Track current visibility section (class starts as public:)
    let currentVisibility = "public";

    for (const [visibility, visMethods] of Object.entries(groups) as [
      Visibility,
      MethodDeclaration[],
    ][]) {
      if (visMethods.length === 0) continue;

      // INTERNAL: within the namespace, which is the whole unit here.
      const cppVisibility =
        visibility === "INTERNAL" || this.options.seesInside === true
          ? "public"
          : visibility.toLowerCase();
      if (cppVisibility !== currentVisibility) {
        this.emitHeader(`${cppVisibility}:`);
        currentVisibility = cppVisibility;
      }

      for (const method of visMethods) {
        const returnType = method.returnType
          ? this.mapTypeRefToCpp(method.returnType)
          : "void";
        const params = this.generateMethodParamList(method);

        // Build declaration with appropriate specifiers
        let prefix: string;
        let suffix: string;

        const lifecycle = ["FB_INIT", "FB_EXIT"].includes(
          method.name.toUpperCase(),
        );
        if (method.isAbstract) {
          prefix = "virtual ";
          suffix = " = 0";
        } else if (method.isOverride && !lifecycle) {
          prefix = "";
          suffix = " override";
          if (method.isFinal) suffix += " final";
        } else if (sealed) {
          prefix = "";
          suffix = "";
        } else {
          prefix = "virtual ";
          suffix = method.isFinal ? " final" : "";
        }

        this.emitHeaderLineDirective(method.sourceSpan.startLine);
        const methodLine = this.currentHeaderLine;
        this.emitHeader(
          `    ${prefix}${returnType} ${method.name}(${params})${suffix};`,
        );
        this.recordHeaderLineMapping(method.sourceSpan.startLine, methodLine);
      }
    }

    // Restore public section if we changed it (for destructor etc.)
    if (currentVisibility !== "public") {
      this.emitHeader("public:");
    }
  }

  /**
   * Generate parameter list string for a method declaration.
   * VAR_INPUT, VAR_OUTPUT (by ref), VAR_IN_OUT (by ref) become C++ params.
   */
  private generateMethodParamList(method: MethodDeclaration): string {
    return this.generateMethodParams(method).join(", ");
  }

  /**
   * Parameters of a function or method definition: a body need not read every input, so each is
   * `[[maybe_unused]]` and C++ compilers stay silent under -Wextra.
   */
  private definitionParams(params: string[]): string {
    return params.map((param) => `[[maybe_unused]] ${param}`).join(", ");
  }

  private generateMethodParams(method: MethodDeclaration): string[] {
    const params: string[] = [];
    for (const block of method.varBlocks) {
      if (block.blockType === "VAR_INPUT") {
        // How each input crosses the call (methodInputPassing): its payload
        // by value, a STRING as `const char*`, an ANY descriptor by const
        // reference; the method binds its own copy by name.
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            const passing = this.lightInputs(method.name)
              ? this.methodInputPassing(decl.type)
              : undefined;
            params.push(
              passing === undefined
                ? `${this.mapTypeRefToCpp(decl.type)} ${name}`
                : `${passing.param} ${name}${METHOD_INPUT_SUFFIX}`,
            );
          }
        }
      } else if (block.blockType === "VAR_IN_OUT") {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            // mapTypeRefToCpp preserves arrayDimensions / elementTypeName
            // (so inline ARRAY params emit Array1D<...>) while
            // toParamTypeRef strips STRING/WSTRING maxLength so any
            // string size binds to the &-reference. An ARRAY [*] is a view,
            // reference-like itself, made from the caller's array.
            // A VAR_IN_OUT CONSTANT (CODESYS) is only read.
            params.push(
              VLA_TYPE_NAME.test(decl.type.name)
                ? `${this.mapTypeRefToCpp(decl.type)} ${name}`
                : `${block.isConstant ? "const " : ""}${this.mapTypeRefToCpp(this.toParamTypeRef(decl.type))}& ${name}`,
            );
          }
        }
      } else if (block.blockType === "VAR_OUTPUT") {
        // By pointer, NULL for an output the call omits: the method binds
        // its own slot then (methodOutputBindings), so a call site builds no
        // temporary for it. An ARRAY [*] is a view onto the caller's array.
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            if (VLA_TYPE_NAME.test(decl.type.name)) {
              params.push(`${this.mapTypeRefToCpp(decl.type)} ${name}`);
              continue;
            }
            params.push(
              `${this.mapTypeRefToCpp(this.toParamTypeRef(decl.type))}* ${name}${METHOD_OUTPUT_SUFFIX}`,
            );
          }
        }
      }
    }
    return params;
  }

  /**
   * The opening lines of a method body: each VAR_OUTPUT bound by its own name
   * to the caller's variable, or to a slot of the method for an omitted one
   * (built only then, once in the method's code for every call site).
   */
  private methodOutputBindings(method: MethodDeclaration): string[] {
    const lines: string[] = [];
    // Each input passed in a lighter form: the method's own copy, by name.
    for (const block of method.varBlocks) {
      if (block.blockType !== "VAR_INPUT") continue;
      for (const decl of block.declarations) {
        for (const name of decl.names) {
          if (
            !this.lightInputs(method.name) ||
            this.methodInputPassing(decl.type) === undefined
          ) {
            continue;
          }
          lines.push(
            `    ${this.mapTypeRefToCpp(decl.type)} ${name}(${name}${METHOD_INPUT_SUFFIX});`,
          );
        }
      }
    }
    for (const block of method.varBlocks) {
      if (block.blockType !== "VAR_OUTPUT") continue;
      for (const decl of block.declarations) {
        for (const name of decl.names) {
          lines.push(...this.outputBinding(decl, name));
        }
      }
    }
    return lines;
  }

  /**
   * Generate property getter/setter declarations in the class header.
   */
  private generatePropertyDeclarations(
    properties: PropertyDeclaration[],
    sealed = false,
  ): void {
    this.emitHeader("    // Properties");
    // Sealed (see isSealedFb): plain member functions, which the linker drops
    // when unused and the compiler may inline; the names stay the same.
    const virt = sealed ? "" : "virtual ";
    for (const prop of properties) {
      const type = this.mapTypeRefToCpp(prop.type);
      this.emitHeaderLineDirective(prop.sourceSpan.startLine);
      const propLine = this.currentHeaderLine;
      if (prop.getter) {
        this.emitHeader(`    ${virt}${type} get_${prop.name}();`);
      }
      if (prop.setter) {
        this.emitHeader(
          `    ${virt}void set_${prop.name}(${type} ${prop.name});`,
        );
      }
      this.recordHeaderLineMapping(prop.sourceSpan.startLine, propLine);
    }
  }

  /**
   * Generate implementation for a method (in the .cpp file).
   * Follows the same return-variable pattern as functions.
   */
  private generateMethodImplementation(
    method: MethodDeclaration,
    className: string,
  ): void {
    const returnType = method.returnType
      ? this.mapTypeRefToCpp(method.returnType)
      : "void";
    const params = this.definitionParams(this.generateMethodParams(method));

    this.emitLineDirective(method.sourceSpan.startLine);
    const implLine = this.currentLine;
    this.emit(`${returnType} ${className}::${method.name}(${params}) {`);
    for (const line of this.methodOutputBindings(method)) {
      this.emit(line);
    }

    // Declare return variable if method has return type. An interface result
    // is a reference, NULL until assigned (6.6.6.5.1).
    if (method.returnType) {
      this.emit(
        `    ${this.mapTypeRefToCpp(method.returnType)} ${method.name}_result;`,
      );
      this.currentFunctionName = method.name;
    }

    // Merge FB scope + method scope so FB member types are visible (same pattern as properties)
    this.enterScope([...this.currentFBVarBlocks, ...method.varBlocks]);
    // Parameters and locals are declared under their own names and shadow
    // members, so a member's mangling (type or interface-method collision)
    // must not apply to them.
    for (const block of method.varBlocks) {
      for (const decl of block.declarations) {
        for (const name of decl.names) {
          this.memberMangledNames.delete(name.toUpperCase());
        }
      }
    }

    // Declare local variables (VAR, VAR_TEMP; VAR_STAT kept between calls
    // and shared by every instance, CODESYS "Variable: VAR_STAT")
    for (const block of method.varBlocks) {
      const isStatic = block.blockType === "VAR_STAT";
      if (
        block.blockType === "VAR" ||
        block.blockType === "VAR_TEMP" ||
        isStatic
      ) {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            const cppType = this.mapTypeRefToCpp(decl.type);
            const initValue = this.localInitializer(decl, cppType);
            this.emit(
              `    ${isStatic ? "static " : ""}${cppType} ${name}${initValue};`,
            );
          }
        }
      }
    }

    // Generate body
    if (method.body.length > 0) {
      this.generateStatements(method.body);
    }

    // Return if method has return type
    if (method.returnType) {
      this.emit(`    return ${method.name}_result;`);
      this.currentFunctionName = undefined;
    }

    // Clean up
    this.exitScope();

    this.emitLineDirective(method.sourceSpan.endLine);
    this.emit("}");
    this.emit("");
    this.recordLineMapping(method.sourceSpan.startLine, implLine);
  }

  /**
   * Generate implementation for a property (getter and/or setter in the .cpp file).
   */
  private generatePropertyImplementation(
    prop: PropertyDeclaration,
    className: string,
  ): void {
    const type = this.mapTypeRefToCpp(prop.type);

    // Getter
    if (prop.getter) {
      this.emitLineDirective(prop.sourceSpan.startLine);
      const getterLine = this.currentLine;
      this.emit(`${type} ${className}::get_${prop.name}() {`);
      this.emit(`    ${type} ${prop.name}_result;`);
      this.currentFunctionName = prop.name;
      this.generateStatements(prop.getter);
      this.emit(`    return ${prop.name}_result;`);
      this.currentFunctionName = undefined;
      this.emit("}");
      this.emit("");
      this.recordLineMapping(prop.sourceSpan.startLine, getterLine);
    }

    // Setter
    if (prop.setter) {
      this.emitLineDirective(prop.sourceSpan.startLine);
      const setterLine = this.currentLine;
      this.emit(`void ${className}::set_${prop.name}(${type} ${prop.name}) {`);
      // In setter, prop.name refers to the input parameter (no redirection)
      const upper = prop.name.toUpperCase();
      const global = this.currentScopeVarTypes.get(upper);
      this.currentScopeVarTypes.set(upper, prop.type.name);
      this.generateStatements(prop.setter);
      if (global === undefined) this.currentScopeVarTypes.delete(upper);
      else this.currentScopeVarTypes.set(upper, global);
      this.emit("}");
      this.emit("");
      this.recordLineMapping(prop.sourceSpan.startLine, setterLine);
    }
  }

  /**
   * Generate implementation for a program.
   */
  private generateProgramImplementation(
    prog: CompilationUnit["programs"][0],
  ): void {
    // A program has no methods: its members are not renamed for the method
    // names of the block generated before it.
    this.currentFBInterfaceMethods = new Set();
    // Constructor. An instance of a block with FB_Init / FB_Exit is built in
    // place from its FB_Init arguments and initial assignments.
    this.emitStaticMemberDefinitions(`Program_${prog.name}`, prog.varBlocks);
    const inPlaceInits: string[] = [];
    const inPlaceDecls = new Set<VarDeclaration>();
    for (const block of prog.varBlocks) {
      if (block.blockType === "VAR_TEMP" || block.blockType === "VAR_STAT")
        continue;
      for (const decl of block.declarations) {
        const args = this.lifecycleCtorArgs(
          decl.type,
          decl.initialValue,
          decl.initArguments,
        );
        if (args === undefined) continue;
        inPlaceDecls.add(decl);
        for (const name of decl.names) inPlaceInits.push(`${name}(${args})`);
      }
    }
    if (inPlaceInits.length > 0) {
      this.emit(`Program_${prog.name}::Program_${prog.name}()`);
      this.emit(`    : ${inPlaceInits.join(", ")}`);
      this.emit("{");
    } else {
      this.emit(`Program_${prog.name}::Program_${prog.name}() {`);
    }
    this.emit("    // Initialize variables");
    for (const block of prog.varBlocks) {
      if (block.blockType === "VAR_TEMP") continue; // a local of run()
      if (block.blockType === "VAR_STAT") continue; // a static member
      for (const decl of block.declarations) {
        if (inPlaceDecls.has(decl)) continue;
        if (decl.initialValue !== undefined) {
          const initExpr = this.generateInitializer(
            decl.initialValue,
            this.mapTypeRefToCpp(decl.type),
            decl.type.name,
          );
          for (const name of decl.names) {
            this.emit(`    ${name} = ${initExpr};`);
          }
        }
      }
    }

    // Initialize located variable pointers
    this.generateLocatedVarPointerInit(prog.name);

    this.emit("}");
    this.emit("");
    // PROGRAM line now maps to header class declaration, not constructor

    // Run method
    this.emit(`void Program_${prog.name}::run() {`);
    this.enterScope(prog.varBlocks);
    this.emitEdgeInputs(prog.varBlocks);
    this.emitTemporaries(prog.varBlocks);
    if (prog.body.length > 0) {
      // Generate statements (Phase 2.8: only ExternalCodePragma; Phase 3+: all statements)
      this.generateStatements(prog.body);
    } else if (this.options.sourceComments) {
      this.emit("    // Empty program body");
    }
    this.exitScope();
    this.emitLineDirective(prog.sourceSpan.endLine);
    const closingBraceLine = this.currentLine;
    this.emit("}");
    this.emit("");
    this.recordLineMapping(prog.sourceSpan.endLine, closingBraceLine);
    this.programMembersImplementation(prog.name);
  }

  /** The methods and properties of a PROGRAM: members of its class. */
  private programMembers(
    name: string,
  ): CompilationUnit["functionBlocks"][0] | undefined {
    return this.ast?.functionBlocks.find(
      (f) => f.ofProgram && f.name.toUpperCase() === name.toUpperCase(),
    );
  }

  private programMembersHeader(name: string): void {
    const members = this.programMembers(name);
    if (!members) return;
    this.emitHeader("");
    this.generateMethodDeclarations(members.methods, true);
    if (members.properties.length > 0) {
      this.emitHeader("public:");
      this.generatePropertyDeclarations(members.properties, true);
    }
  }

  private programMembersImplementation(name: string): void {
    const members = this.programMembers(name);
    if (!members) return;
    this.currentFBVarBlocks = members.varBlocks;
    this.globalRefs = this.externalRefs(this.collectFBExternals(members));
    // bound at the call of a program called by name, else its own (as in run())
    const called = this.byNameProgram(name) !== undefined;
    if (called) {
      this.currentRefInouts =
        this.fbRefInoutParams.get(name.toUpperCase()) ?? new Set();
      this.currentValueInouts = this.valueInoutsOf(name);
    }
    for (const method of members.methods)
      this.withInOuts(method, () =>
        this.generateMethodImplementation(method, `Program_${name}`),
      );
    for (const prop of members.properties) {
      this.enterScope(members.varBlocks);
      this.withInOuts(undefined, () =>
        this.generatePropertyImplementation(prop, `Program_${name}`),
      );
      this.exitScope();
    }
    this.currentFBVarBlocks = [];
    this.currentRefInouts = new Set();
    this.currentValueInouts = new Set();
    this.globalRefs = new Map();
  }

  /**
   * The in-outs of the block in a method or property of it: those no variable
   * of the method hides, and perhaps not bound yet.
   */
  private withInOuts(
    method: MethodDeclaration | undefined,
    generate: () => void,
  ): void {
    const saved = [this.currentRefInouts, this.currentValueInouts] as const;
    const own = new Set(
      (method?.varBlocks ?? []).flatMap((b) =>
        b.declarations.flatMap((d) => d.names.map((n) => n.toUpperCase())),
      ),
    );
    const seen = (names: Set<string>): Set<string> =>
      new Set([...names].filter((n) => !own.has(n)));
    this.currentRefInouts = seen(saved[0]);
    this.currentValueInouts = seen(saved[1]);
    this.inOutsMayBeUnbound = true;
    for (const [names, instance] of [
      [saved[0], true],
      [saved[1], false],
    ] as const)
      for (const upper of names) {
        const decl = this.currentFBVarBlocks
          .flatMap((b) => b.declarations)
          .find((d) => d.names.some((n) => n.toUpperCase() === upper));
        if (!decl || !own.has(upper)) continue;
        const name = decl.names.find((n) => n.toUpperCase() === upper)!;
        const member = `this->${this.mangleMemberIfNeeded(name, decl.type.name)}`;
        this.hiddenInOuts.set(upper, {
          code: instance
            ? `strucpp::iec_inout_bound(${member})`
            : `${member}.bound()`,
          type: decl.type.name,
        });
      }
    generate();
    this.inOutsMayBeUnbound = false;
    this.hiddenInOuts.clear();
    [this.currentRefInouts, this.currentValueInouts] = saved;
  }

  /**
   * Generate implementation for a function block.
   */
  private generateFBImplementation(
    fb: CompilationUnit["functionBlocks"][0],
  ): void {
    this.currentFBName = fb.name;
    this.currentFBExtends = fb.extends;
    // The body sees the variables it inherits through EXTENDS as its own
    // (IEC 61131-3 6.6.5.5.2 rule 2), each named as its owner declared it.
    const scopeBlocks = [...this.inheritedVarBlocks(fb), ...fb.varBlocks];
    this.currentFBVarBlocks = scopeBlocks;
    this.currentRefInouts =
      this.fbRefInoutParams.get(fb.name.toUpperCase()) ?? new Set();
    this.currentValueInouts = this.valueInoutsOf(fb.name);
    this.currentFBInterfaceMethods = this.getInterfaceMethodNames(fb);

    // VAR_EXTERNAL: body access (operator(), methods, properties) is rewritten
    // to go through the GlobalVar pointer (g->read()/write()/with_lock), exactly
    // like a PROGRAM. Set for the whole implementation, cleared at the end.
    const externalDecls = this.collectFBExternals(fb);
    this.globalRefs = this.externalRefs(externalDecls);

    // Constructor with initializer list for variables with defaults
    const fbInits: string[] = [];
    // Bind each VAR_EXTERNAL pointer to the file-scope canonical global. The
    // namespace qualifier disambiguates the global from the same-named pointer
    // member being initialized. File-scope visibility means this works no
    // matter how deeply the FB is instantiated — no pointer threading.
    if (externalDecls.length > 0) {
      const ns = this.projectModel
        ? getProjectNamespace(this.projectModel)
        : "strucpp";
      for (const e of externalDecls) {
        fbInits.push(`${e.name}(&${this.globalStorage(e.name, ns)})`);
      }
    }
    for (const block of fb.varBlocks) {
      if (block.blockType === "VAR_EXTERNAL") continue;
      if (block.blockType === "VAR_TEMP") continue; // a local of operator()
      if (block.blockType === "VAR_STAT") continue; // a static member
      for (const decl of block.declarations) {
        const inPlace = this.lifecycleCtorArgs(
          decl.type,
          decl.initialValue,
          decl.initArguments,
        );
        if (inPlace !== undefined) {
          for (const name of decl.names) {
            const memberName = this.mangleMemberIfNeeded(name, decl.type.name);
            fbInits.push(`${memberName}(${inPlace})`);
          }
          continue;
        }
        if (decl.initialValue) {
          const cppType = this.mapTypeRefToCpp(decl.type);
          const initExpr = this.generateInitializer(
            decl.initialValue,
            cppType,
            decl.type.name,
          );
          for (const name of decl.names) {
            const memberName = this.mangleMemberIfNeeded(name, decl.type.name);
            fbInits.push(`${memberName}(${initExpr})`);
          }
        }
      }
    }
    this.emitStaticMemberDefinitions(fb.name, fb.varBlocks);
    if (this.isLifecycleFb(fb.name)) {
      this.emitLifecycleImplementation(fb, fbInits);
    } else if (fbInits.length > 0) {
      this.emit(`${fb.name}::${fb.name}()`);
      this.emit(`    : ${fbInits.join(", ")}`);
      this.emit("{");
      this.emit("    // Initialize variables");
      this.emit("}");
      this.emit("");
    } else {
      this.emit(`${fb.name}::${fb.name}() {`);
      this.emit("    // Initialize variables");
      this.emit("}");
      this.emit("");
    }

    // Operator()
    this.emitLineDirective(fb.sourceSpan.startLine);
    const fbImplLine = this.currentLine;
    this.emit(`void ${fb.name}::operator()() {`);
    if (this.options.isTestBuild) {
      this.emit("    if (__mocked_) { __mock_state_.call_count++; return; }");
    }
    this.enterScope(scopeBlocks);
    this.emitEdgeInputs(fb.varBlocks);
    this.emitTemporaries(fb.varBlocks);
    if (fb.body.length > 0) {
      this.generateStatements(fb.body);
    } else if (this.options.sourceComments) {
      this.emit("    // Empty function block body");
    }
    this.exitScope();
    this.emitLineDirective(fb.sourceSpan.endLine);
    this.emit("}");
    this.emit("");
    this.recordLineMapping(fb.sourceSpan.startLine, fbImplLine);

    // Method implementations
    for (const method of fb.methods) {
      if (!method.isAbstract) {
        this.withInOuts(method, () =>
          this.generateMethodImplementation(method, fb.name),
        );
      }
    }

    // Property implementations (enter FB scope so FB member types are visible)
    for (const prop of fb.properties) {
      this.enterScope(scopeBlocks);
      this.withInOuts(undefined, () =>
        this.generatePropertyImplementation(prop, fb.name),
      );
      this.exitScope();
    }

    this.currentRefInouts = new Set();
    this.currentValueInouts = new Set();
    this.currentFBName = undefined;
    this.currentFBExtends = undefined;
    this.currentFBVarBlocks = [];
    this.currentFBInterfaceMethods = new Set();
    this.globalRefs = new Map();
  }

  /**
   * The variable sections a block inherits from the blocks it EXTENDS that are
   * in this unit, base first. A base's VAR_TEMP belongs to the base's body.
   */
  private inheritedVarBlocks(fb: {
    extends?: string;
  }): CompilationUnit["programs"][0]["varBlocks"] {
    const out: CompilationUnit["programs"][0]["varBlocks"][] = [];
    const seen = new Set<string>();
    let base = fb.extends;
    while (base !== undefined && !seen.has(base.toUpperCase())) {
      const upper = base.toUpperCase();
      seen.add(upper);
      const decl = this.ast?.functionBlocks.find(
        (f) => f.name.toUpperCase() === upper,
      );
      if (!decl) break;
      out.unshift(decl.varBlocks.filter((b) => b.blockType !== "VAR_TEMP"));
      base = decl.extends;
    }
    return out.flat();
  }

  /**
   * The implicit R_TRIG / F_TRIG of each edge input (IEC 61131-3 6.6.3.2
   * item 13, Table 44): the body reads a local of the input's name holding Q,
   * which shadows the member, so the caller's value stays in the member.
   */
  private emitEdgeInputs(
    varBlocks: CompilationUnit["programs"][0]["varBlocks"],
  ): void {
    for (const block of varBlocks) {
      if (block.blockType !== "VAR_INPUT") continue;
      for (const decl of block.declarations) {
        if (decl.edge === undefined) continue;
        for (const name of decl.names) {
          const member = this.mangleMemberIfNeeded(name, decl.type.name);
          const m = edgeMemoryName(member);
          const clk =
            decl.edge === "R_EDGE"
              ? `this->${member}.get()`
              : `!this->${member}.get()`;
          // Q := CLK AND NOT M; M := CLK (F_TRIG: CLK is NOT the input).
          this.emit(`    const bool ${m}_q = ${clk} && !${m};`);
          this.emit(`    ${m} = ${clk};`);
          this.emit(`    IEC_BOOL ${member}(${m}_q);`);
        }
      }
    }
  }

  /**
   * VAR_TEMP of a function block or program: allocated and initialised at each
   * call (IEC 61131-3 6.5.2.1), to the declared initial value or the type
   * default.
   */
  private emitTemporaries(
    varBlocks: CompilationUnit["programs"][0]["varBlocks"],
  ): void {
    for (const block of varBlocks) {
      if (block.blockType !== "VAR_TEMP") continue;
      for (const decl of block.declarations) {
        const cppType = this.mapTypeRefToCpp(decl.type);
        const initValue = this.localInitializer(decl, cppType);
        for (const name of decl.names) {
          const local = this.mangleMemberIfNeeded(name, decl.type.name);

          this.emit(`    ${cppType} ${local}${initValue};`);
        }
      }
    }
  }

  /**
   * Generate implementation for a function.
   */
  private generateFunctionImplementation(
    func: CompilationUnit["functions"][0],
  ): void {
    const params = this.generateFunctionParams(func);
    const retType = this.functionCppResult(func);
    const hasResult = retType !== "void";

    // Helper to emit local variable declarations (VAR/VAR_TEMP) and body
    const emitFunctionBody = (funcName: string) => {
      for (const line of this.functionParamBindings(func)) this.emit(line);
      if (hasResult) this.emit(`    ${retType} ${funcName}_result;`);
      this.currentFunctionName = func.name;
      this.currentFunctionHasResult = hasResult;
      this.enterScope(func.varBlocks);
      // VAR_EXTERNAL (IEC 61131-3 Ed.3 6.6.2.2): the body reaches the global
      // through its GlobalVar, locked like a PROGRAM's or a block's access.
      const savedRefs = this.globalRefs;
      this.globalRefs = new Map(
        this.collectFBExternals(
          func as unknown as CompilationUnit["functionBlocks"][0],
        ).map((e) => [
          e.name.toUpperCase(),
          {
            acc: `(&${this.globalStorage(e.name, "strucpp")})->`,
            composite: !isElementaryType(e.typeName),
          },
        ]),
      );

      // Declare local variables (VAR, VAR_TEMP, VAR_STAT) — same pattern as
      // method locals
      for (const block of func.varBlocks) {
        const isStatic = block.blockType === "VAR_STAT";
        if (
          block.blockType === "VAR" ||
          block.blockType === "VAR_TEMP" ||
          isStatic
        ) {
          for (const decl of block.declarations) {
            for (const name of decl.names) {
              const cppType = this.mapTypeRefToCpp(decl.type);
              const initValue = this.localInitializer(decl, cppType);
              this.emit(
                `    ${isStatic ? "static " : ""}${cppType} ${this.functionVarName(name, decl.type.name)}${initValue};`,
              );
            }
          }
        }
      }

      if (func.body.length > 0) {
        this.generateStatements(func.body);
      } else if (this.options.sourceComments) {
        this.emit("    // Empty function body");
      }
      this.globalRefs = savedRefs;
      this.exitScope();
      this.currentFunctionName = undefined;
      if (hasResult) this.emit(`    return ${funcName}_result;`);
    };

    if (this.options.isTestBuild) {
      // Test build: generate _real, dispatch pointer, and wrapper
      // 1. _real implementation (original body with renamed function)
      this.emitLineDirective(func.sourceSpan.startLine);
      const realLine = this.currentLine;
      this.emit(
        `${retType} ${func.name}_real(${this.definitionParams(params)}) {`,
      );
      emitFunctionBody(func.name);
      this.emit("}");
      this.emit("");
      this.recordLineMapping(func.sourceSpan.startLine, realLine);

      // 2. Dispatch pointer (defaults to real implementation)
      this.emit(
        `${retType} (*${func.name}_dispatch)(${params.join(", ")}) = ${func.name}_real;`,
      );
      this.emit("");

      // 3. Wrapper that calls through dispatch pointer
      const paramNames = this.generateFunctionParamNames(func);
      this.emit(`${retType} ${func.name}(${params.join(", ")}) {`);
      this.emit(`    return ${func.name}_dispatch(${paramNames.join(", ")});`);
      this.emit("}");
      this.emit("");
    } else {
      // Production build: normal function
      this.emitLineDirective(func.sourceSpan.startLine);
      const funcImplLine = this.currentLine;
      this.emit(`${retType} ${func.name}(${this.definitionParams(params)}) {`);
      emitFunctionBody(func.name);
      this.emit("}");
      this.emit("");
      this.recordLineMapping(func.sourceSpan.startLine, funcImplLine);
    }
  }

  /** The C++ result type of a function: void for one without function result (IEC 61131-3 Table 20 3). */
  private functionCppResult(func: CompilationUnit["functions"][0]): string {
    return func.returnType.name.toUpperCase() === "VOID"
      ? "void"
      : this.mapTypeRefToCpp(func.returnType);
  }

  /**
   * Generate function parameter name list (just names, no types).
   */
  private generateFunctionParamNames(
    func: CompilationUnit["functions"][0],
  ): string[] {
    const names: string[] = [];
    for (const block of func.varBlocks) {
      if (
        block.blockType === "VAR_INPUT" ||
        block.blockType === "VAR_IN_OUT" ||
        block.blockType === "VAR_OUTPUT"
      ) {
        for (const decl of block.declarations) {
          const suffix =
            block.blockType === "VAR_OUTPUT"
              ? METHOD_OUTPUT_SUFFIX
              : block.blockType === "VAR_INPUT" &&
                  this.methodInputPassing(decl.type) !== undefined
                ? METHOD_INPUT_SUFFIX
                : "";
          for (const name of decl.names) {
            names.push(
              `${this.functionVarName(name, decl.type.name)}${suffix}`,
            );
          }
        }
      }
    }
    return names;
  }

  // ===========================================================================
  // Project Model-based Generation (Phase 2.1)
  // ===========================================================================

  /**
   * Generate header declaration for a program from the project model.
   * Handles VAR_EXTERNAL as reference members.
   */
  private generateProgramHeaderFromModel(prog: ProgramDecl): void {
    // A program has no methods: its members are not renamed for the method
    // names of the block generated before it.
    this.currentFBInterfaceMethods = new Set();
    const className = `Program_${prog.name}`;

    // Look up AST program for source spans
    const astProg = this.ast?.programs.find(
      (p) => p.name.toUpperCase() === prog.name.toUpperCase(),
    );

    if (astProg) {
      this.emitHeaderLineDirective(astProg.sourceSpan.startLine);
    }
    const classLine = this.currentHeaderLine;
    this.emitHeader(`class ${className} : public ProgramBase {`);
    this.emitHeader("public:");

    // Map PROGRAM line → class declaration
    if (astProg) {
      this.recordHeaderLineMapping(astProg.sourceSpan.startLine, classLine);
    }

    // Build name→sourceLine lookup from AST for variable mappings, and the
    // edge inputs (R_EDGE / F_EDGE, Table 47 6a 6b)
    const varSourceLines = new Map<string, number>();
    const edgeInputs = new Map<string, "R_EDGE" | "F_EDGE">();
    if (astProg) {
      for (const block of astProg.varBlocks) {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            varSourceLines.set(name, decl.sourceSpan.startLine);
            if (block.blockType === "VAR_INPUT" && decl.edge !== undefined)
              edgeInputs.set(name.toUpperCase(), decl.edge);
          }
        }
      }
    }

    if (astProg) this.emitStaticMembersHeader(astProg.varBlocks);

    // A program called by name binds its in-outs at the call, as a block does
    // (strucpp::InOut, or a pointer to a block instance); otherwise they are
    // members of their own.
    const calledInouts = new Map<string, { constant: boolean }>();
    if (astProg && this.byNameProgram(prog.name) !== undefined) {
      for (const block of astProg.varBlocks) {
        if (block.blockType !== "VAR_IN_OUT") continue;
        for (const decl of block.declarations)
          if (!decl.type.name.toUpperCase().startsWith("__VLA_"))
            for (const n of decl.names)
              calledInouts.set(n.toUpperCase(), {
                constant: block.isConstant === true,
              });
      }
    }

    // Generate local variable members and collect located variables
    if (prog.varDeclarations.length > 0) {
      this.emitHeader("    // Local variables");
      for (const decl of prog.varDeclarations) {
        const constQualifier = decl.isConstant ? "const " : "";

        // Use mapTypeRefToCpp so inline ARRAY types (where typeName looks
        // like __INLINE_ARRAY_<T> and the bounds live alongside on the
        // ProjectVarDeclaration) get expanded to Array1D<T, L, U>. Going
        // through mapVarTypeToCpp directly would emit IEC___INLINE_ARRAY_<T>.
        const cppType = this.mapTypeRefToCpp({
          name: decl.typeName,
          ...(decl.maxLength !== undefined
            ? { maxLength: decl.maxLength }
            : {}),
          ...(decl.arrayDimensions !== undefined
            ? { arrayDimensions: decl.arrayDimensions }
            : {}),
          ...(decl.elementTypeName !== undefined
            ? { elementTypeName: decl.elementTypeName }
            : {}),
          ...(decl.elementMaxLength !== undefined
            ? { elementMaxLength: decl.elementMaxLength }
            : {}),
          ...(decl.elementReferenceChain !== undefined
            ? { elementReferenceChain: decl.elementReferenceChain }
            : {}),
          ...(decl.referenceKind !== undefined
            ? { referenceKind: decl.referenceKind }
            : {}),
          ...(decl.referenceChain !== undefined
            ? { referenceChain: decl.referenceChain }
            : {}),
        });
        const memberName = this.mangleMemberIfNeeded(decl.name, decl.typeName);
        // Map variable ST line → header member line
        const stLine = varSourceLines.get(decl.name);
        if (stLine !== undefined) {
          this.emitHeaderLineDirective(stLine);
        }
        const memberLine = this.currentHeaderLine;
        const inout = calledInouts.get(decl.name.toUpperCase());
        if (inout !== undefined) {
          this.emitHeader(
            this.knownFBTypes.has(decl.typeName.toUpperCase())
              ? `    ${cppType}* ${memberName} = nullptr;`
              : `    strucpp::${inout.constant ? "InOutConst" : "InOut"}<${cppType}> ${memberName};`,
          );
        } else if (decl.address) {
          this.emitHeader(
            `    ${constQualifier}${cppType} ${memberName};  // AT ${decl.address}`,
          );
          // Collect located variable info
          this.collectLocatedVarFromModel(decl, prog.name);
        } else {
          this.emitHeader(`    ${constQualifier}${cppType} ${memberName};`);
        }
        // the memory of an edge input's implicit R_TRIG / F_TRIG
        if (edgeInputs.has(decl.name.toUpperCase())) {
          this.emitHeader(
            `    bool ${edgeMemoryName(memberName)} = ${edgeInputs.get(decl.name.toUpperCase()) === "F_EDGE" ? "true" : "false"};`,
          );
        }

        if (stLine !== undefined) {
          this.recordHeaderLineMapping(stLine, memberLine);
        }
      }
    }

    // Generate external variable members.
    //
    // A VAR_EXTERNAL reference to a CONFIGURATION VAR_GLOBAL is a pointer to the
    // single canonical GlobalVar<V> (which bundles the value + that global's own
    // mutex). Access goes through the pointer: `g->read()` / `g->write(v)` /
    // `g->with_lock(f)`. The lock is a no-op in the non-threaded build. Same
    // member shape and body code in both builds.
    if (prog.varExternal.length > 0) {
      // VAR_EXTERNAL records carry separate `name`/`typeName`;
      // projectVarToTypeRef + toParamTypeRef + mapTypeRefToCpp resolve the
      // C++ type the same way the constructor params do (must agree).
      const extTypes = prog.varExternal.map((ext) =>
        this.externalTypeRefCpp(ext),
      );
      this.emitHeader("    // External variables (pointers to shared globals)");
      for (let i = 0; i < prog.varExternal.length; i++) {
        const ext = prog.varExternal[i]!;
        // Every external — scalar or composite — is a pointer to its canonical
        // GlobalVar<V>; body access goes through it under the global's lock.
        this.emitHeader(
          `    GlobalVar<${extTypes[i]!}>* ${ext.name} = nullptr;`,
        );
      }
    }

    this.emitHeader("");
    // Implicit IEC 61131-3 ENO pin (see generateProgramHeaderDeclaration
    // for the rationale; this is the project-model code path, same shape).
    if (!(astProg && declaresVariable(astProg.varBlocks, "ENO"))) {
      this.emitHeader("    // Implicit IEC 61131-3 ENO pin (mirrors EN)");
      this.emitHeader("    IEC_BOOL ENO = true;");
    }
    this.emitHeader("");
    this.emitHeader("    // Constructor");
    if (prog.varExternal.length > 0) {
      // Constructor takes a pointer to each canonical GlobalVar<V> (the
      // configuration owns the storage + mutex; the program just points at it).
      const params = prog.varExternal
        .map((ext) => {
          const cppType = this.externalTypeRefCpp(ext);
          return `GlobalVar<${cppType}>* ${ext.name}_ref`;
        })
        .join(", ");
      this.emitHeader(`    explicit ${className}(${params});`);
    } else {
      this.emitHeader(`    ${className}();`);
    }
    this.emitHeader("");
    this.emitHeader("    // Run program");
    this.emitHeader("    void run() override;");

    // Threaded-runtime override (STRUCPP_THREADED only): this program's slice
    // of the located-vars table, for PROGRAM-LOCAL `VAR AT` only. Shared globals
    // no longer use sync_in/sync_out — VAR_EXTERNAL access goes through the
    // GlobalVar pointer (per-global-mutex locked). `sync_in`/`sync_out` remain
    // reserved no-op vtable slots in ProgramBase for ABI stability; we simply
    // don't override them. Config-scope located globals are copied at the
    // barrier (owned by the configuration), so this range covers only this
    // program's own `VAR AT` declarations.
    const threadedRange = this.locatedRangeForProgram(prog.name);
    if (threadedRange.count > 0) {
      this.emitHeader("");
      this.emitHeader("#ifdef STRUCPP_THREADED");
      this.emitHeader(
        `    void located_range(uint32_t* __off, uint32_t* __cnt) const override { *__off = ${threadedRange.offset}; *__cnt = ${threadedRange.count}; }`,
      );
      this.emitHeader("#endif");
    }

    // No per-program retain members are emitted. Retained leaves are listed
    // once, project-wide, in `generated_debug.cpp`'s `retain_vars[]` — see
    // backend/debug-table-gen.ts and runtime/include/iec_retain.hpp.
    //
    // `getRetainVars` / `getRetainCount` stay as no-op base methods on
    // ProgramBase and are deliberately NOT overridden: the v4 runtime's ABI
    // mirror pins their vtable positions, and renumbering would mis-dispatch
    // run() for any program built against a different version.

    this.programMembersHeader(prog.name);
    this.emitHeader("};");
    this.emitHeader("");
  }

  /**
   * Generate implementation for a program from the project model.
   */
  private generateProgramImplementationFromModel(prog: ProgramDecl): void {
    // A program has no methods: its members are not renamed for the method
    // names of the block generated before it.
    this.currentFBInterfaceMethods = new Set();
    // Look up AST program for source span
    const astProg = this.ast?.programs.find(
      (p) => p.name.toUpperCase() === prog.name.toUpperCase(),
    );
    if (astProg) {
      this.emitStaticMemberDefinitions(
        `Program_${prog.name}`,
        astProg.varBlocks,
      );
    }

    const calledInouts = new Set(
      this.byNameProgram(prog.name) !== undefined
        ? (astProg?.varBlocks ?? [])
            .filter((b) => b.blockType === "VAR_IN_OUT")
            .flatMap((b) => b.declarations.flatMap((d) => d.names))
            .map((n) => n.toUpperCase())
        : [],
    );
    // Constructor
    if (prog.varExternal.length > 0) {
      // Same metadata-aware type resolution as the matching declaration
      // in generateProgramHeaderFromModel — must agree byte-for-byte or
      // the linker rejects the definition.
      const params = prog.varExternal
        .map((ext) => {
          const cppType = this.externalTypeRefCpp(ext);
          return `GlobalVar<${cppType}>* ${ext.name}_ref`;
        })
        .join(", ");
      this.emit(`Program_${prog.name}::Program_${prog.name}(${params})`);

      // Initializer list
      const inits: string[] = [];
      for (const decl of prog.varDeclarations) {
        // an in-out bound at the call (a program called by name) has no value
        const initVal = calledInouts.has(decl.name.toUpperCase())
          ? undefined
          : this.projectVarInitializer(decl);
        if (initVal) {
          // Name the member as `generateProgramHeaderFromModel` declared it —
          // `scale : Scale` is a collision (ST names are case-insensitive) and
          // is declared `SCALE_`, so an initializer list naming `SCALE` does not
          // compile. The FUNCTION_BLOCK constructor already does this.
          inits.push(
            `${this.mangleMemberIfNeeded(decl.name, decl.typeName)}(${initVal})`,
          );
        }
      }
      // External globals: bind the pointer member to the canonical GlobalVar<V>
      // passed by the configuration. Identical in both builds.
      const extInits = prog.varExternal.map(
        (ext) => `${ext.name}(${ext.name}_ref)`,
      );
      const combined = [...inits, ...extInits];
      if (combined.length > 0) {
        this.emit(`    : ${combined.join(", ")}`);
      }
      this.emit("{");

      // Initialize located variable pointers
      this.generateLocatedVarPointerInit(prog.name);

      this.emit("}");
    } else {
      this.emit(`Program_${prog.name}::Program_${prog.name}()`);
      // Initializer list for local variables
      const inits: string[] = [];
      for (const decl of prog.varDeclarations) {
        // an in-out bound at the call (a program called by name) has no value
        const initVal = calledInouts.has(decl.name.toUpperCase())
          ? undefined
          : this.projectVarInitializer(decl);
        if (initVal) {
          // Name the member as `generateProgramHeaderFromModel` declared it —
          // `scale : Scale` is a collision (ST names are case-insensitive) and
          // is declared `SCALE_`, so an initializer list naming `SCALE` does not
          // compile. The FUNCTION_BLOCK constructor already does this.
          inits.push(
            `${this.mangleMemberIfNeeded(decl.name, decl.typeName)}(${initVal})`,
          );
        }
      }
      if (inits.length > 0) {
        this.emit(`    : ${inits.join(", ")}`);
      }
      this.emit("{");

      // Initialize located variable pointers
      this.generateLocatedVarPointerInit(prog.name);

      this.emit("}");
    }
    this.emit("");
    // PROGRAM line now maps to header class declaration, not constructor

    // Run method
    this.emit(`void Program_${prog.name}::run() {`);
    // VAR_EXTERNAL names for this program: body access to these is rewritten to
    // go through the GlobalVar pointer (g->read()/write()/with_lock).
    this.globalRefs = this.externalRefs(prog.varExternal);
    // a program called by name reaches its in-outs as a block does
    const called = this.byNameProgram(prog.name) !== undefined;
    this.currentRefInouts = called
      ? (this.fbRefInoutParams.get(prog.name.toUpperCase()) ?? new Set())
      : new Set();
    this.currentValueInouts = called
      ? this.valueInoutsOf(prog.name)
      : new Set();
    if (astProg) {
      this.enterScope(astProg.varBlocks);
      // R_EDGE / F_EDGE inputs (Table 47 6a 6b) and VAR_TEMP (created and
      // initialised at each call, 6.5.2.1), as in a block.
      this.emitEdgeInputs(astProg.varBlocks);
      this.emitTemporaries(astProg.varBlocks);
    }
    if (astProg && astProg.body.length > 0) {
      // Generate statements (Phase 2.8: only ExternalCodePragma; Phase 3+: all statements)
      this.generateStatements(astProg.body);
    } else if (this.options.sourceComments) {
      this.emit("    // Empty program body");
    }
    if (astProg) {
      this.exitScope();
      this.emitLineDirective(astProg.sourceSpan.endLine);
    }
    this.globalRefs = new Map();
    this.currentRefInouts = new Set();
    this.currentValueInouts = new Set();
    const closingBraceLine = this.currentLine;
    this.emit("}");
    this.emit("");
    if (astProg) {
      this.recordLineMapping(astProg.sourceSpan.endLine, closingBraceLine);
    }
    this.programMembersImplementation(prog.name);
  }

  /**
   * Emit configuration VAR_GLOBALs as file-scope `GlobalVar<V>` singletons —
   * one per unique name, declared `extern` in the header and defined once in
   * configuration.cpp — instead of configuration-class members.
   *
   * File scope makes the single canonical storage (value + its own mutex)
   * reachable from every POU regardless of nesting: a program keeps receiving a
   * `GlobalVar<V>*` via the configuration constructor (which now hands over the
   * file-scope address), and a function block binds its VAR_EXTERNAL pointer
   * straight to `&<ns>::<name>` in its own constructor — no pointer threading
   * through containers. Must run before the FB/program/config classes so their
   * bodies can name the globals. Also registers located VAR_GLOBALs so the
   * runtime binds them to the I/O image.
   */
  /**
   * Forward-declare every interface, function block, program and configuration
   * class. Emitted twice: once ahead of the user-defined types, which may name a
   * function block, and once in the usual forward-declaration block.
   */
  private emitPouForwardDeclarations(ast: CompilationUnit): void {
    // An interface variable is a reference (IEC 61131-3 6.6.6.2 b): its type
    // NAME is a reference to the abstract class NAME__IFACE.
    for (const iface of ast.interfaces) {
      this.emitHeader(`class ${interfaceClassName(iface.name)};`);
      this.emitHeader(
        `using ${iface.name} = IEC_IFACE_REF<${interfaceClassName(iface.name)}>;`,
      );
    }
    for (const fb of ast.functionBlocks) {
      if (!fb.ofProgram) this.emitHeader(`class ${fb.name};`);
    }
    for (const prog of ast.programs) {
      this.emitHeader(`class Program_${prog.name};`);
    }
    for (const config of ast.configurations) {
      this.emitHeader(`class Configuration_${config.name};`);
    }
    if (
      ast.interfaces.length > 0 ||
      ast.functionBlocks.length > 0 ||
      ast.programs.length > 0 ||
      ast.configurations.length > 0
    ) {
      this.emitHeader("");
    }
  }

  /**
   * A global whose type holds a function block instance cannot precede that
   * class, so it is emitted with the types that were held back.
   */
  /**
   * The top-level VAR_GLOBAL lists (GVL files) as `inline` variables. A
   * variable of a block type, or of a type holding one, needs that class
   * complete: it is emitted in the `late` phase, after the blocks.
   */
  private emitTopLevelGlobals(
    ast: CompilationUnit,
    phase: "early" | "late",
  ): void {
    const follows = (decl: VarDeclaration): boolean =>
      this.globalFollowsBlocks(decl.type.name) ||
      (decl.type.elementTypeName !== undefined &&
        this.globalFollowsBlocks(decl.type.elementTypeName));
    // With external instance paths only the CONSTANT host-owned ones are emitted; the rest live in the host.
    const blocks = ast.globalVarBlocks
      .filter((block) => block.isConstant || !this.isHostOwned(block))
      .map((block) => ({
        block,
        decls: block.declarations.filter(
          (d) => follows(d) === (phase === "late"),
        ),
      }))
      .filter((b) => b.decls.length > 0);
    if (blocks.length === 0) return;
    this.emitHeader("// Global variables");
    this.atFileScope = true;
    const later = new Map(
      ast.globalVarBlocks.flatMap((b) =>
        b.declarations.flatMap((d) =>
          d.names.map((n) => [n.toUpperCase(), { d, b, n }] as const),
        ),
      ),
    );
    for (const { block, decls } of blocks) {
      const constQualifier = block.isConstant ? "const " : "";
      for (const decl of decls) {
        const cppType = this.mapTypeRefToCpp(decl.type);
        for (const name of decl.names) {
          // `inline`, not a static-local behind a reference: the debug table takes
          // their address into PROGMEM, which needs a constant.
          this.emitHeaderChunkMarker("begin", "inlineGlobal", name);
          // one declared further on, whose address this one starts with
          later.delete(name.toUpperCase());
          for (const x of decl.initialValue
            ? addressedNames(decl.initialValue)
            : []) {
            const of = later.get(x);
            if (of)
              this.emitHeader(
                `extern ${of.b.isConstant ? "const " : ""}${this.mapTypeRefToCpp(of.d.type)} ${of.n};`,
              );
          }
          const inPlace = this.lifecycleCtorArgs(
            decl.type,
            decl.initialValue,
            decl.initArguments,
          );
          if (inPlace !== undefined) {
            this.emitHeader(`inline ${cppType} ${name}{${inPlace}};`);
          } else if (decl.initialValue) {
            const initExpr = this.generateInitializer(
              decl.initialValue,
              cppType,
              decl.type.name,
            );
            this.emitHeader(
              `${constQualifier}inline ${cppType} ${name} = ${initExpr};`,
            );
          } else {
            this.emitHeader(`inline ${cppType} ${name}{};`);
          }
          this.emitHeaderChunkMarker("end", "inlineGlobal", name);
        }
      }
    }
    this.atFileScope = false;
    this.emitHeader("");
  }

  private globalFollowsBlocks(typeName: string): boolean {
    const upper = typeName.toUpperCase();
    // `GlobalVar<V>` holds V by value, so the storage cannot precede the
    // structure any more than the structure can precede what it names.
    return (
      this.knownFBTypes.has(upper) ||
      this.fbBearingTypeDeps.has(upper) ||
      this.libraryTypeNames.has(upper) ||
      this.libraryTypeBearingTypes.has(upper)
    );
  }

  /**
   * The C++ lvalue of configuration VAR_GLOBAL `name`: the file-scope object,
   * or with `plcDataBlock` its member of the runtime-built `PlcData` block.
   * `qualifier` is the namespace to name it from, when one is needed.
   */
  private globalStorage(name: string, qualifier?: string): string {
    const scope = qualifier !== undefined ? `${qualifier}::` : "";
    return this.options.plcDataBlock
      ? `${scope}plc_data->${name}`
      : `${scope}${name}`;
  }

  /**
   * `PlcData`: every configuration VAR_GLOBAL, then the configuration. Emitted
   * after the configuration class, the last type it needs. The leading header
   * keeps every member's offset non-zero, so a debug entry's offset 0 still
   * means "no variable".
   */
  private emitPlcDataDeclaration(config: ConfigurationDecl): void {
    this.emitHeader(
      "// Every configuration VAR_GLOBAL and the configuration, in one block the",
    );
    this.emitHeader(
      "// runtime builds at start-up: strucpp_plc_data_create() takes storage from",
    );
    this.emitHeader(
      "// strucpp_platform_plc_data_alloc() (aligned like malloc) and constructs it.",
    );
    this.emitHeader("struct PlcData {");
    this.emitHeader("    uint32_t plc__header = 0;");
    for (const member of this.plcDataMembers) this.emitHeader(member);
    this.emitHeader(`    Configuration_${config.name} plc__config;`);
    this.emitHeader("};");
    this.emitHeader("");
    this.emitHeader(
      "/** Storage for the block: sizeof(PlcData) bytes, aligned like malloc; null if there is none. */",
    );
    this.emitHeader(
      'extern "C" void* strucpp_platform_plc_data_alloc(size_t size);',
    );
    this.emitHeader(
      "/** Builds the block once (later calls return true); false if there is no storage. */",
    );
    this.emitHeader('extern "C" bool strucpp_plc_data_create(void);');
    this.emitHeader("");
  }

  /** The `PlcData` pointer and the function that builds the block. */
  private emitPlcDataDefinition(): void {
    this.emit("// The PLC data block (declared in the header).");
    this.emit("PlcData* plc_data = nullptr;");
    this.emit("");
    this.emit(
      "static_assert(alignof(PlcData) <= alignof(std::max_align_t), " +
        '"PlcData needs more than malloc alignment");',
    );
    this.emit("");
    this.emit('extern "C" bool strucpp_plc_data_create(void) {');
    this.emit("    if (plc_data != nullptr) return true;");
    this.emit(
      "    void* storage = strucpp_platform_plc_data_alloc(sizeof(PlcData));",
    );
    this.emit("    if (storage == nullptr) return false;");
    this.emit(
      "    // Set before construction: constructors bind pointers into the block.",
    );
    this.emit("    plc_data = static_cast<PlcData*>(storage);");
    this.emit("    new (storage) PlcData();");
    this.emit("    return true;");
    this.emit("}");
    this.emit("");
  }

  private emitFileScopeGlobals(phase: "early" | "late"): void {
    if (phase === "early") {
      this.fileScopeGlobalDefinitions = [];
      this.plcDataMembers = [];
    }
    if (!this.projectModel) return;
    if (phase === "early" && this.options.plcDataBlock) {
      this.emitHeader(
        "// The configuration's VAR_GLOBALs and the configuration itself live in " +
          "one block the runtime builds at start-up (see PlcData below).",
      );
      this.emitHeader("struct PlcData;");
      this.emitHeader("extern PlcData* plc_data;");
      this.emitHeader("");
    }
    const seen = new Set<string>();
    let emittedAny = false;
    for (const config of this.projectModel.configurations) {
      if (this.hostConfigurations.has(config.name.toUpperCase())) continue;
      for (const gvar of config.globalVars) {
        const key = gvar.name.toUpperCase();
        if (this.globalFollowsBlocks(gvar.typeName) !== (phase === "late")) {
          continue;
        }
        // Same name across configurations = one canonical global (strucpp
        // already treats them as such); emit its storage once.
        if (seen.has(key)) continue;
        seen.add(key);

        const cppType = this.mapTypeRefToCpp(this.projectVarToTypeRef(gvar));
        // GlobalVar's initialising constructor is a template
        // (`template<typename T> explicit GlobalVar(T)`), so a bare braced list
        // has nothing to deduce from — name the type for aggregate initialisers
        // (array literals) and pass everything else straight through.
        const rawInit = this.projectVarInitializer(gvar) ?? "";
        const inPlace =
          rawInit !== "" &&
          this.lifecycleCtorArgs(
            this.projectVarToTypeRef(gvar),
            gvar.initialValue,
            gvar.initArguments,
          ) !== undefined;
        const initVal = inPlace
          ? `strucpp::FbCtorArgs{}, ${rawInit}`
          : rawInit.startsWith("{")
            ? `${cppType}${rawInit}`
            : rawInit;

        if (this.options.plcDataBlock) {
          this.plcDataMembers.push(
            `    GlobalVar<${cppType}> ${gvar.name}{${initVal}};`,
          );
        } else if (!emittedAny) {
          this.emitHeader(
            "// Configuration VAR_GLOBAL storage — file-scope so every POU " +
              "(program or nested function block) reaches the one canonical " +
              "GlobalVar<V> (value + mutex).",
          );
          emittedAny = true;
        }
        // Declared here, defined once in configuration.cpp. An `inline`
        // definition in the header gave every translation unit that includes
        // it its own guarded copy of every global's constructor — GlobalVar's
        // is not constexpr — which on a board build cost several KB of flash
        // per POU. Still a real object: generated_debug.cpp takes `&name`
        // into PROGMEM.
        if (!this.options.plcDataBlock) {
          this.emitHeader(`extern GlobalVar<${cppType}> ${gvar.name};`);
          this.fileScopeGlobalDefinitions.push(
            `GlobalVar<${cppType}> ${gvar.name}{${initVal}};`,
          );
        }

        // A located VAR_GLOBAL (`AT %IX/%QX/%MW ...`) enters the located-vars
        // descriptor so the runtime binds it to the I/O image. Owner "@config"
        // (not a real program) keeps it out of every program's located_range.
        if (gvar.address) {
          this.collectLocatedVarFromModel(
            {
              name: gvar.name,
              typeName: gvar.typeName,
              address: gvar.address,
              // Carried through so a located ARRAY global expands to one
              // descriptor per element rather than binding only its first.
              arrayDimensions: gvar.arrayDimensions,
            },
            "@config",
          );
        }
      }
    }
    if (emittedAny) this.emitHeader("");
  }

  /**
   * Generate header declaration for a configuration from the project model.
   */
  private generateConfigurationHeaderFromModel(
    config: ConfigurationDecl,
  ): void {
    // The instance each program called or read by name means (byName), set by
    // the configuration's constructor.
    for (const p of config.byName ?? []) {
      this.emitHeader(
        `inline Program_${p.programType}*& ${byNamePointer(p.programType)} { static Program_${p.programType}* p = nullptr; return p; }`,
      );
    }
    this.emitHeader(
      `class Configuration_${config.name} : public ConfigurationInstance {`,
    );
    this.emitHeader("public:");

    // VAR_GLOBALs are emitted as file-scope singletons (see
    // emitFileScopeGlobals), not configuration-class members, so every POU can
    // reach them. Nothing to declare inside the class here.

    // Generate program instance members
    const allInstances = this.collectProgramInstances(config);
    if (allInstances.length > 0) {
      this.emitHeader("    // Program instances");
      for (const inst of allInstances) {
        this.emitHeader(
          `    Program_${inst.programType} ${inst.instanceName};`,
        );
      }
      this.emitHeader("");
    }
    // A run of an instance with connections (Table 62 8a to 9b) or blocks
    // its tasks run (6.8.2 e), what its task runs in its place; and a run of
    // each such block, with its three copies (TaskedBlock).
    const connected = this.connectedInstances(config);
    const blocks = this.taskedBlocks(config);
    if (connected.length > 0 || blocks.length > 0) {
      this.emitHeader(
        "    // Runs of program instances with connections or tasked blocks",
      );
      for (const inst of connected) {
        this.emitHeader(
          `    struct __strucpp_run_${inst.instanceName} : ProgramBase { Configuration_${config.name}* c = nullptr; void run() override; };`,
        );
        this.emitHeader(
          `    __strucpp_run_${inst.instanceName} __strucpp_conn_${inst.instanceName};`,
        );
      }
      for (const b of blocks) {
        const n = taskedBlockName(b);
        const t = this.typeCodeGen.mapTypeToCpp(b.fbType);
        this.emitHeader(`    ${t} ${n}_run, ${n}_in, ${n}_out;`);
        this.emitHeader(
          `    struct ${n}_runner : ProgramBase { Configuration_${config.name}* c = nullptr; void run() override; };`,
        );
        this.emitHeader(`    ${n}_runner ${n}_task;`);
      }
      this.emitHeader("");
    }

    // Generate task and resource storage
    const taskCount = this.countTasks(config);
    const resourceCount = config.resources.length;
    if (taskCount > 0) {
      this.emitHeader("    // Task storage");
      this.emitHeader(`    TaskInstance tasks_storage[${taskCount}];`);
      const slots = allInstances.length + this.taskedBlocks(config).length;
      this.emitHeader(
        `    ProgramBase* task_programs_storage[${slots > 0 ? slots : 1}];`,
      );
    }
    if (resourceCount > 0) {
      this.emitHeader("    // Resource storage");
      this.emitHeader(
        `    ResourceInstance resources_storage[${resourceCount}];`,
      );
    }
    this.emitHeader("");

    // Constructor
    this.emitHeader("    // Constructor");
    this.emitHeader(`    Configuration_${config.name}();`);
    this.emitHeader("");

    // ConfigurationInstance interface
    this.emitHeader("    // ConfigurationInstance interface");
    this.emitHeader("    const char* get_name() const override;");
    this.emitHeader("    ResourceInstance* get_resources() override;");
    this.emitHeader("    size_t get_resource_count() const override;");

    this.emitHeader("};");
    this.emitHeader("");
  }

  /**
   * Generate implementation for a configuration from the project model.
   */
  private generateConfigurationImplementationFromModel(
    config: ConfigurationDecl,
  ): void {
    const allInstances = this.collectProgramInstances(config);

    // Constructor
    this.emit(`Configuration_${config.name}::Configuration_${config.name}()`);

    // Initializer list
    const inits: string[] = [];

    // VAR_GLOBALs self-initialize at file scope (see emitFileScopeGlobals), so
    // there's nothing to init here.

    // Initialize program instances (with external variable references).
    // `&${ext.name}` now resolves to the file-scope global (the class no longer
    // shadows it with a member), so programs receive the same canonical pointer.
    for (const inst of allInstances) {
      const prog = this.projectModel?.programs.get(
        inst.programType.toUpperCase(),
      );
      if (prog && prog.varExternal.length > 0) {
        // Pass a pointer to each canonical GlobalVar<V> member.
        const args = prog.varExternal
          .map((ext) => `&${this.globalStorage(ext.name)}`)
          .join(", ");
        inits.push(`${inst.instanceName}(${args})`);
      } else {
        inits.push(`${inst.instanceName}()`);
      }
    }

    if (inits.length > 0) {
      this.emit(`    : ${inits.join(",")}`);
    }
    this.emit("{");

    // Wire up tasks and resources
    if (this.options.sourceComments) {
      this.emit("    // Wire up tasks and resources");
    }

    let taskIndex = 0;
    let programIndex = 0;
    let resourceIndex = 0;
    const wrapped = new Set(this.connectedInstances(config));

    for (const resource of config.resources) {
      const resourceTaskStart = taskIndex;

      for (const task of resource.tasks) {
        const taskProgramStart = programIndex;

        // Store program pointers for this task
        for (const inst of task.programInstances) {
          if (wrapped.has(inst)) {
            this.emit(`    __strucpp_conn_${inst.instanceName}.c = this;`);
            this.emit(
              `    task_programs_storage[${programIndex}] = &__strucpp_conn_${inst.instanceName};`,
            );
          } else {
            this.emit(
              `    task_programs_storage[${programIndex}] = &${inst.instanceName};`,
            );
          }
          programIndex++;
        }

        // the blocks the task runs, after its programs (6.8.2 e)
        for (const b of task.blocks ?? []) {
          const n = taskedBlockName(b);
          this.emit(`    ${n}_task.c = this;`);
          this.emit(`    task_programs_storage[${programIndex}] = &${n}_task;`);
          programIndex++;
        }

        // Initialize task
        const intervalNs = task.interval?.nanoseconds ?? 0;
        const priority = task.priority ?? 0;
        const programCount =
          task.programInstances.length + (task.blocks?.length ?? 0);
        this.emit(
          `    tasks_storage[${taskIndex}] = TaskInstance("${task.name}", ${intervalNs}LL, ${priority}, &task_programs_storage[${taskProgramStart}], ${programCount});`,
        );
        taskIndex++;
      }

      // Initialize resource
      const taskCount = resource.tasks.length;
      this.emit(
        `    resources_storage[${resourceIndex}] = ResourceInstance("${resource.name}", "${resource.processor}", &tasks_storage[${resourceTaskStart}], ${taskCount});`,
      );
      resourceIndex++;
    }

    for (const p of config.byName ?? []) {
      this.emit(`    ${byNamePointer(p.programType)} = &${p.instanceName};`);
    }
    // the copies of a tasked block start with its instance's values
    for (const b of this.taskedBlocks(config)) {
      const n = taskedBlockName(b);
      const at = `${b.program}.${b.instance}`;
      this.emit(`    ${n}_run = ${at}; ${n}_in = ${at}; ${n}_out = ${at};`);
      this.emit(`    ${at}.__STRUCPP_TASKED = true;`);
    }

    // #172: bind located VAR_GLOBAL descriptor pointers to the canonical
    // storage (through the GlobalVar<V> wrapper's `.value`). The runtime copies
    // the I/O image to/from these pointers (locking each global's mutex on the
    // threaded path).
    this.generateLocatedVarPointerInit("@config", "    ", ".value");

    this.emit("}");
    this.emit("");

    const blocks = this.taskedBlocks(config);
    for (const inst of this.connectedInstances(config)) {
      const globals = new Set(
        config.globalVars.map((g) => g.name.toUpperCase()),
      );
      const conns = inst.connections ?? [];
      const mine = blocks.filter(
        (b) => b.program === inst.instanceName.toUpperCase(),
      );
      this.emit(
        `void Configuration_${config.name}::__strucpp_run_${inst.instanceName}::run() {`,
      );
      // what the blocks' last whole runs gave, but their inputs
      for (const b of mine) {
        const n = taskedBlockName(b);
        const at = `c->${b.program}.${b.instance}`;
        this.emit("    {");
        b.inputs.forEach((x, i) =>
          this.emit(`        auto __in${i} = ${at}.${x};`),
        );
        this.emit(`        ${at} = c->${n}_out;`);
        b.inputs.forEach((x, i) => this.emit(`        ${at}.${x} = __in${i};`));
        this.emit(`        ${at}.__STRUCPP_TASKED = true;`);
        this.emit("    }");
      }
      for (const k of conns.filter((x) => x.direction === "input"))
        this.emit(
          `    c->${inst.instanceName}.${k.name.toUpperCase()} = ${this.connectionSource(k.value, globals)};`,
        );
      this.emit(`    c->${inst.instanceName}.run();`);
      for (const b of mine)
        for (const x of b.inputs)
          this.emit(
            `    c->${taskedBlockName(b)}_in.${x} = c->${b.program}.${b.instance}.${x};`,
          );
      for (const k of conns.filter((x) => x.direction === "output")) {
        const from = `c->${inst.instanceName}.${k.name.toUpperCase()}`;
        const v = k.value as VariableExpression;
        this.emit(
          globals.has(v.name.toUpperCase())
            ? `    ${this.globalStorage(v.name.toUpperCase())}.write(${from});`
            : `    ${v.name.toUpperCase()} = ${from};`,
        );
      }
      this.emit("}");
      this.emit("");
    }
    for (const b of blocks) {
      const n = taskedBlockName(b);
      this.emit(`void Configuration_${config.name}::${n}_runner::run() {`);
      for (const x of b.inputs)
        this.emit(`    c->${n}_run.${x} = c->${n}_in.${x};`);
      this.emit(`    c->${n}_run();`);
      this.emit(`    c->${n}_out = c->${n}_run;`);
      this.emit("}");
      this.emit("");
    }

    // get_name()
    this.emit(`const char* Configuration_${config.name}::get_name() const {`);
    this.emit(`    return "${config.name}";`);
    this.emit("}");
    this.emit("");

    // get_resources()
    this.emit(
      `ResourceInstance* Configuration_${config.name}::get_resources() {`,
    );
    this.emit("    return resources_storage;");
    this.emit("}");
    this.emit("");

    // get_resource_count()
    this.emit(
      `size_t Configuration_${config.name}::get_resource_count() const {`,
    );
    this.emit(`    return ${config.resources.length};`);
    this.emit("}");
    this.emit("");
  }

  /**
   * Generate header declaration for a configuration from AST (fallback).
   */
  private generateConfigurationHeaderDeclaration(
    config: CompilationUnit["configurations"][0],
  ): void {
    this.emitHeader(
      `class Configuration_${config.name} : public ConfigurationInstance {`,
    );
    this.emitHeader("public:");

    // Generate VAR_GLOBAL members
    for (const block of config.varBlocks) {
      if (block.blockType === "VAR_GLOBAL") {
        this.emitHeader("    // VAR_GLOBAL variables");
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            this.emitHeader(`    ${this.mapTypeRefToCpp(decl.type)} ${name};`);
          }
        }
      }
    }

    this.emitHeader("");
    this.emitHeader("    // Constructor");
    this.emitHeader(`    Configuration_${config.name}();`);
    this.emitHeader("");
    this.emitHeader("    // ConfigurationInstance interface");
    this.emitHeader("    const char* get_name() const override;");
    this.emitHeader("    ResourceInstance* get_resources() override;");
    this.emitHeader("    size_t get_resource_count() const override;");
    this.emitHeader("};");
    this.emitHeader("");
  }

  /**
   * `strucpp_task_core(resource, task)`: the CPU core of each task from its
   * `{CORE := n}` pragma (IEC §6.2), -1 for Auto, by the indices of the
   * configuration's resources[] and their tasks[]. Emitted only when a task has
   * a core, so a project without one compiles to the C++ it always did; a
   * runtime treats a missing symbol as every task Auto. TaskInstance is left
   * as it is: the Linux runtime reads that array by its layout.
   */
  private generateTaskCoreTable(configs: ProjectModel["configurations"]): void {
    const config = configs.find((c) =>
      c.resources.some((r) => r.tasks.some((t) => t.core !== undefined)),
    );
    if (!config) return;
    this.emit(
      "// Task CPU cores ({CORE := n}); -1 = Auto (the runtime places the task).",
    );
    this.emit(
      'extern "C" int32_t strucpp_task_core(uint32_t resource, uint32_t task) {',
    );
    config.resources.forEach((resource, r) => {
      const cores = resource.tasks.map((t) => t.core ?? -1);
      if (cores.every((c) => c === -1)) return;
      this.emit(`    if (resource == ${r}) {`);
      this.emit(
        `        static const int8_t cores[${cores.length}] = {${cores.join(", ")}};`,
      );
      this.emit(`        return task < ${cores.length} ? cores[task] : -1;`);
      this.emit("    }");
    });
    this.emit("    return -1;");
    this.emit("}");
    this.emit("");
  }

  /**
   * `strucpp_task_kind(resource, task)`: 0 a cyclic task (on its INTERVAL), 1
   * an event task (SINGLE, IEC 61131-3 6.8.2 a, b: on each rising edge of its
   * BOOL and, with an INTERVAL, on it while the BOOL is FALSE; with neither
   * SINGLE nor INTERVAL never), 2 the freewheeling task FREEWHEELING of the
   * programs without WITH (6.8.2 d: the lowest priority, again as soon as it
   * ends). `strucpp_task_event(config, resource, task)`: the BOOL of an event
   * task's SINGLE now, 1 or 0, for the runtime to sample; -1 for a task
   * without SINGLE. Emitted only when a task is not cyclic; a runtime treats a
   * missing symbol as every task cyclic. TaskInstance is left as it is (the
   * Linux runtime reads that array by its layout).
   */
  private generateTaskKindTable(configs: ProjectModel["configurations"]): void {
    const config = configs.find((c) =>
      c.resources.some((r) =>
        r.tasks.some((t) => (t.kind ?? "cyclic") !== "cyclic"),
      ),
    );
    if (!config) return;
    const code = { cyclic: 0, event: 1, freewheeling: 2 };
    this.emit(
      "// Task kinds: 0 cyclic, 1 event (SINGLE), 2 freewheeling (IEC 61131-3 6.8.2).",
    );
    this.emit(
      'extern "C" int32_t strucpp_task_kind(uint32_t resource, uint32_t task) {',
    );
    config.resources.forEach((resource, r) => {
      const kinds = resource.tasks.map((t) => code[t.kind ?? "cyclic"]);
      if (kinds.every((k) => k === 0)) return;
      this.emit(`    if (resource == ${r}) {`);
      this.emit(
        `        static const int8_t kinds[${kinds.length}] = {${kinds.join(", ")}};`,
      );
      this.emit(`        return task < ${kinds.length} ? kinds[task] : 0;`);
      this.emit("    }");
    });
    this.emit("    return 0;");
    this.emit("}");
    this.emit(
      "// The BOOL of an event task's SINGLE now: 1 or 0; -1 for a task without SINGLE.",
    );
    this.emit(
      'extern "C" int32_t strucpp_task_event(void* configuration, uint32_t resource, uint32_t task) {',
    );
    this.emit(
      `    auto& cfg = *static_cast<Configuration_${config.name}*>(configuration); (void)cfg;`,
    );
    const globals = new Set(config.globalVars.map((g) => g.name.toUpperCase()));
    config.resources.forEach((resource, r) => {
      resource.tasks.forEach((t, i) => {
        if (t.single === undefined) return;
        this.emit(
          `    if (resource == ${r} && task == ${i}) return ${this.taskEventValue(t.single, globals)} ? 1 : 0;`,
        );
      });
    });
    this.emit("    return -1;");
    this.emit("}");
    this.emit("");
  }

  /** The program instances of a configuration that their task runs through
   *  a run of their own: those with connections or blocks a task runs. */
  private connectedInstances(config: ConfigurationDecl): ProgramInstanceDecl[] {
    const tasked = new Set(this.taskedBlocks(config).map((b) => b.program));
    return config.resources.flatMap((r) =>
      r.tasks.flatMap((t) =>
        t.programInstances.filter(
          (i) =>
            (i.connections?.length ?? 0) > 0 ||
            tasked.has(i.instanceName.toUpperCase()),
        ),
      ),
    );
  }

  /** The blocks the tasks of a configuration run (TaskDecl.blocks). */
  private taskedBlocks(config: ConfigurationDecl): TaskedBlock[] {
    return config.resources.flatMap((r) =>
      r.tasks.flatMap((t) => t.blocks ?? []),
    );
  }

  /** The block types with an instance a task runs (6.8.2 e). */
  private taskedFbTypes(): Set<string> {
    return new Set(
      (this.projectModel?.configurations ?? []).flatMap((c) =>
        this.taskedBlocks(c).map((b) => b.fbType.toUpperCase()),
      ),
    );
  }

  /** The C++ of a connection's source (checked by checkConnections): a
   *  constant, a global variable (a configuration's in its GlobalVar), a
   *  direct address (by now the located global it stands for) or an output of
   *  a program instance (`P.out`), read inside a run that has the
   *  configuration as `c`. */
  private connectionSource(e: Expression, configGlobals: Set<string>): string {
    if (e.kind === "VariableExpression" && e.subscripts.length === 0) {
      const name = e.name.toUpperCase();
      if (e.fieldAccess.length === 1)
        return `c->${name}.${e.fieldAccess[0]!.toUpperCase()}`;
      if (e.fieldAccess.length === 0)
        return configGlobals.has(name)
          ? `${this.globalStorage(name)}.read()`
          : name;
    }
    return this.generateExpression(e);
  }

  /** The C++ of a SINGLE's BOOL: a global variable (of the configuration, in
   *  its GlobalVar, or of a global variable list) or an output of a program
   *  instance of the configuration (`P.out`). */
  private taskEventValue(e: Expression, configGlobals: Set<string>): string {
    if (e.kind === "VariableExpression" && e.subscripts.length === 0) {
      if (e.fieldAccess.length === 0) {
        return configGlobals.has(e.name.toUpperCase())
          ? `static_cast<bool>(${this.globalStorage(e.name)}.value)`
          : `static_cast<bool>(${e.name})`;
      }
      return `static_cast<bool>(cfg.${e.name}.${e.fieldAccess.map((f) => f.toUpperCase()).join(".")})`;
    }
    return `static_cast<bool>(${this.generateExpression(e)})`;
  }

  /**
   * `strucpp_task_stop_on_stuck(resource, task)`: 1 when a stuck scan of the
   * task stops the PLC (the default), 0 when it only reports it and the PLC
   * keeps running, from its `{STOP_ON_STUCK := TRUE|FALSE}` pragma (IEC §6.2).
   * Emitted only when a task has the setting; a runtime treats a missing symbol
   * as every task stopping the PLC, as before the setting existed.
   */
  private generateTaskStopOnStuckTable(
    configs: ProjectModel["configurations"],
  ): void {
    const config = configs.find((c) =>
      c.resources.some((r) => r.tasks.some((t) => t.stopOnStuck !== undefined)),
    );
    if (!config) return;
    this.emit(
      "// Stop the PLC when the task is stuck ({STOP_ON_STUCK := b}); 1 = stop (the default).",
    );
    this.emit(
      'extern "C" int32_t strucpp_task_stop_on_stuck(uint32_t resource, uint32_t task) {',
    );
    config.resources.forEach((resource, r) => {
      const stops = resource.tasks.map((t) =>
        t.stopOnStuck === false ? 0 : 1,
      );
      if (stops.every((v) => v === 1)) return;
      this.emit(`    if (resource == ${r}) {`);
      this.emit(
        `        static const int8_t stops[${stops.length}] = {${stops.join(", ")}};`,
      );
      this.emit(`        return task < ${stops.length} ? stops[task] : 1;`);
      this.emit("    }");
    });
    this.emit("    return 1;");
    this.emit("}");
    this.emit("");
  }

  /**
   * `strucpp_task_stack(resource, task)`: the task's stack in bytes from its
   * `{STACK := n}` pragma (IEC §6.2), 0 for the target's default. Emitted only
   * when a task has a stack; a runtime treats a missing symbol as every task on
   * its default stack.
   */
  private generateTaskStackTable(
    configs: ProjectModel["configurations"],
  ): void {
    const config = configs.find((c) =>
      c.resources.some((r) => r.tasks.some((t) => t.stack !== undefined)),
    );
    if (!config) return;
    this.emit(
      "// Task stacks in bytes ({STACK := n}); 0 = the target's default.",
    );
    this.emit(
      'extern "C" uint32_t strucpp_task_stack(uint32_t resource, uint32_t task) {',
    );
    config.resources.forEach((resource, r) => {
      const stacks = resource.tasks.map((t) => t.stack ?? 0);
      if (stacks.every((v) => v === 0)) return;
      this.emit(`    if (resource == ${r}) {`);
      this.emit(
        `        static const uint32_t stacks[${stacks.length}] = {${stacks.map((v) => `${v}u`).join(", ")}};`,
      );
      this.emit(`        return task < ${stacks.length} ? stacks[task] : 0u;`);
      this.emit("    }");
    });
    this.emit("    return 0u;");
    this.emit("}");
    this.emit("");
  }

  /**
   * `strucpp_task_restart_on_fault(resource, task)`: seconds after a fault of
   * the task before the runtime recovers it, from its `{RESTART_ON_FAULT := n}`
   * pragma (IEC §6.2), 0 when it stops and stays stopped (the default). Emitted
   * only when a task has the setting; a runtime treats a missing symbol as every
   * task staying stopped, as before the setting existed.
   */
  private generateTaskRestartOnFaultTable(
    configs: ProjectModel["configurations"],
  ): void {
    const config = configs.find((c) =>
      c.resources.some((r) =>
        r.tasks.some((t) => t.restartOnFault !== undefined),
      ),
    );
    if (!config) return;
    this.emit(
      "// Recover the task this many seconds after a fault ({RESTART_ON_FAULT := n}); 0 = stay stopped.",
    );
    this.emit(
      'extern "C" uint32_t strucpp_task_restart_on_fault(uint32_t resource, uint32_t task) {',
    );
    config.resources.forEach((resource, r) => {
      const delays = resource.tasks.map((t) => t.restartOnFault ?? 0);
      if (delays.every((v) => v === 0)) return;
      this.emit(`    if (resource == ${r}) {`);
      this.emit(
        `        static const uint32_t delays[${delays.length}] = {${delays.map((v) => `${v}u`).join(", ")}};`,
      );
      this.emit(`        return task < ${delays.length} ? delays[task] : 0u;`);
      this.emit("    }");
    });
    this.emit("    return 0u;");
    this.emit("}");
    this.emit("");
  }

  /**
   * Generate implementation for a configuration from AST (fallback).
   */
  private generateConfigurationImplementation(
    config: CompilationUnit["configurations"][0],
  ): void {
    this.emit(`Configuration_${config.name}::Configuration_${config.name}() {`);
    this.emit("    // Initialize configuration");
    this.emit("}");
    this.emit("");

    this.emit(`const char* Configuration_${config.name}::get_name() const {`);
    this.emit(`    return "${config.name}";`);
    this.emit("}");
    this.emit("");

    this.emit(
      `ResourceInstance* Configuration_${config.name}::get_resources() {`,
    );
    this.emit("    return nullptr;");
    this.emit("}");
    this.emit("");

    this.emit(
      `size_t Configuration_${config.name}::get_resource_count() const {`,
    );
    this.emit("    return 0;");
    this.emit("}");
    this.emit("");
  }

  // ===========================================================================
  // Statement Generation (Phase 2.8+)
  // ===========================================================================

  /**
   * Generate code for a statement.
   */
  protected generateStatement(stmt: Statement, indent: string = "    "): void {
    this.currentStatementIndent = indent;
    this.emitLineDirective(stmt.sourceSpan.startLine);
    const cppStartLine = this.currentLine;
    // Compound statements handle their own line mappings internally
    let isCompound = false;
    switch (stmt.kind) {
      case "AssignmentStatement":
        this.generateAssignmentStatement(stmt, indent);
        break;
      case "RefAssignStatement":
        this.generateRefAssignStatement(stmt, indent);
        break;
      case "AssignmentAttemptStatement":
        this.generateAssignmentAttempt(stmt, indent);
        break;
      case "FunctionCallStatement": {
        const member =
          stmt.call.kind === "MethodCallExpression"
            ? this.memberBlockCall(stmt.call)
            : this.ownBlockCall(stmt.call);
        if (member !== undefined) {
          this.generateFBInvocation(member, indent);
        } else if (stmt.call.kind === "MethodCallExpression") {
          this.emit(
            `${indent}${this.generateMethodCallExpression(stmt.call)};`,
          );
        } else {
          const fbType = this.getFBInvocationType(
            stmt.call.functionName,
            stmt.call.instance,
          );
          if (fbType) {
            this.generateFBInvocation(stmt.call, indent);
          } else if (
            stmt.call.kind === "FunctionCallExpression" &&
            this.hasEnEno(stmt.call.arguments)
          ) {
            // Non-FB function call statement with EN/ENO
            const { enExpr, enoVar, enoNegated, filteredArgs } =
              this.extractEnEno(stmt.call.arguments);
            const modifiedCall: FunctionCallExpression = {
              ...stmt.call,
              arguments: filteredArgs,
            };
            const callExpr = this.generateFunctionCallExpression(modifiedCall);
            this.emitEnEnoWrapper(
              indent,
              enExpr,
              enoVar,
              (bi) => {
                this.emit(`${bi}${callExpr};`);
              },
              null,
              enoNegated,
            );
          } else {
            this.emit(`${indent}${this.generateExpression(stmt.call)};`);
          }
        }
        break;
      }
      case "IfStatement":
        this.generateIfStatement(stmt, indent);
        isCompound = true;
        break;
      case "CaseStatement":
        this.generateCaseStatement(stmt, indent);
        isCompound = true;
        break;
      case "ForStatement":
        this.generateForStatement(stmt, indent);
        isCompound = true;
        break;
      case "WhileStatement":
        this.generateWhileStatement(stmt, indent);
        isCompound = true;
        break;
      case "RepeatStatement":
        this.generateRepeatStatement(stmt, indent);
        isCompound = true;
        break;
      case "TryStatement":
        this.generateTryStatement(stmt, indent);
        isCompound = true;
        break;
      case "ContinueStatement": {
        if (this.leaveTry("continue", indent)) break;
        // `continue` is correct where EXIT needs a goto: a switch captures
        // `break` but never `continue`, so it always reaches the innermost
        // loop — ST's rule. A FOR still runs its increment, a WHILE or REPEAT
        // re-tests its condition.
        if (this.loopExitLabelStack.length > 0) {
          this.emit(`${indent}continue;`);
        } else {
          // CONTINUE outside a loop is invalid IEC ST, and a bare `continue`
          // would not compile. Emit nothing rather than crash codegen, matching
          // the defensive branch on EXIT below.
          this.emit(`${indent}; // CONTINUE outside a loop`);
        }
        break;
      }
      case "ExitStatement": {
        if (this.leaveTry("exit", indent)) break;
        const top = this.loopExitLabelStack[this.loopExitLabelStack.length - 1];
        if (top) {
          top.used = true;
          this.emit(`${indent}goto ${top.name};`);
        } else {
          // EXIT outside a loop is invalid IEC ST; emit defensive break
          // rather than crash codegen.
          this.emit(`${indent}break;`);
        }
        break;
      }
      case "ReturnStatement":
        if (this.leaveTry("return", indent)) break;
        this.generateReturnStatement(indent);
        break;
      case "ExternalCodePragma":
        this.generateExternalCodePragma(stmt, indent);
        break;
      case "DeleteStatement":
        this.emit(
          `${indent}strucpp::iec_delete(${this.generateExpression(stmt.pointer)});`,
        );
        break;
      case "AssertCall":
        // Assert calls only appear in test files, not in normal source compilation
        break;
      default: {
        const _exhaustive: never = stmt;
        throw new Error(
          `Unhandled statement kind: ${(_exhaustive as Statement).kind}`,
        );
      }
    }
    this.flushStringSyncs(indent);
    if (!isCompound) {
      this.recordLineMapping(stmt.sourceSpan.startLine, cppStartLine);
    }
  }

  /**
   * Emit `sync_length()` for each STRING or WSTRING variable this statement
   * handed to a generic parameter.
   *
   * `PVALUE` is `raw_ptr()`, the characters only, so the cached length must be
   * recomputed after the call. Emitted after the statement; duplicates dropped.
   */
  private flushStringSyncs(indent: string): void {
    if (this.pendingStringSyncs.length === 0) return;
    const pending = this.pendingStringSyncs;
    this.pendingStringSyncs = [];
    const seen = new Set<string>();
    for (const stmt of pending) {
      if (seen.has(stmt)) continue;
      seen.add(stmt);
      this.emit(`${indent}${stmt}`);
    }
  }

  /**
   * Assignment attempt `target ?= source;` (IEC 61131-3 6.6.6.7): a valid
   * reference when the source's instance implements the target interface,
   * else NULL. The semantic pass admits only an interface target and an
   * interface, instance or NULL source.
   */
  private generateAssignmentAttempt(
    stmt: AssignmentAttemptStatement,
    indent: string,
  ): void {
    const targetType =
      stmt.targetRefTo ?? this.expressionTypeName(stmt.target) ?? "";
    const source = stmt.source;
    // A reference's type is recorded as its target's: tell them apart here.
    const targetIsRef = stmt.targetRefTo !== undefined;
    const sourceIsRef = stmt.sourceRefTo !== undefined;
    let value: string;
    if (source.kind === "LiteralExpression" && source.literalType === "NULL") {
      value = "IEC_NULL";
    } else if (targetIsRef) {
      // Table 52 feature 2: a REF_TO a block from a reference or an interface.
      const sourceType = stmt.sourceRefTo ?? this.expressionTypeName(source);
      const code = this.generateExpression(source);
      const ref = `IEC_REF_TO<${targetType}>`;
      if (sourceType === undefined) {
        value = "IEC_NULL";
      } else if (!sourceIsRef) {
        // an interface: ask the instance behind it
        value = `strucpp::iec_ref_attempt<${targetType}>(${code}.get())`;
      } else if (this.fbIsOrExtends(sourceType, targetType)) {
        // the same type or an upcast: always the instance itself
        value = `${ref}(${code}.get())`;
      } else if (this.fbIsOrExtends(targetType, sourceType)) {
        // a downcast: valid only when the instance is of the target type
        value = `strucpp::iec_ref_attempt<${targetType}>(${code}.get())`;
      } else {
        // unrelated blocks: no instance is of both types
        value = "IEC_NULL";
      }
    } else if (sourceIsRef) {
      // an interface from a REF_TO a block: ask the instance it refers to
      const sourceType = stmt.sourceRefTo;
      const code = this.generateExpression(source);
      const decl =
        sourceType !== undefined
          ? this.ast?.functionBlocks.find(
              (f) => f.name.toUpperCase() === sourceType.toUpperCase(),
            )
          : undefined;
      value =
        sourceType === undefined || (decl && !this.hasTypeQuery(decl))
          ? "IEC_NULL"
          : `${targetType}::attempt(${code}.get())`;
    } else {
      const sourceType = this.expressionTypeName(source);
      const code = this.generateExpression(source);
      if (sourceType !== undefined && this.isInterfaceType(sourceType)) {
        value = `${targetType}::attempt(${code}.get())`;
      } else if (
        sourceType !== undefined &&
        this.fbImplementsInterface(sourceType, targetType)
      ) {
        value = code;
      } else if (
        sourceType !== undefined &&
        this.fbImplementsInterfaces(sourceType)
      ) {
        // A derived instance may implement it: ask the instance.
        value = `${targetType}::attempt(&(${code}))`;
      } else {
        value = "IEC_NULL";
      }
    }
    const globalRef =
      stmt.target.kind === "VariableExpression" &&
      this.isGlobalAccess(stmt.target)
        ? this.globalRefOf(stmt.target.name)
        : undefined;
    if (globalRef && stmt.target.kind === "VariableExpression") {
      const tmp = `__gwv_${this.tempVarCounter++}`;
      this.emit(`${indent}${targetType} ${tmp} = ${value};`);
      this.emitCaptureToLvalue(stmt.target, tmp, indent);
      return;
    }
    this.emit(`${indent}${this.generateExpression(stmt.target)} = ${value};`);
  }

  /**
   * Generate code for an assignment statement.
   * ST: target := value;  →  C++: target = value;
   */
  private generateAssignmentStatement(
    stmt: AssignmentStatement,
    indent: string,
  ): void {
    if (stmt.value.kind === "NewExpression" && stmt.value.asText) {
      const to = this.generateExpression(stmt.target);
      const size = stmt.value.arraySize
        ? this.generateExpression(stmt.value.arraySize)
        : "1";
      this.emit(
        `${indent}${to} = strucpp::iec_new_text<typename std::remove_reference<decltype(${to})>::type::element_type>(${size});`,
      );
      return;
    }
    if (
      stmt.target.kind === "VariableExpression" &&
      stmt.target.instancePath !== undefined &&
      stmt.target.instancePath.id >= 0
    ) {
      this.emitInstancePathWrite(stmt.target.instancePath, stmt.value, indent);
      return;
    }
    if (
      stmt.target.kind === "VariableExpression" &&
      stmt.target.instancePath?.globalScope === "configuration" &&
      this.emitConfigurationGlobalStore(
        stmt.target,
        this.generateRealOperand(stmt.value, this.inferExprType(stmt.target)),
        indent,
      )
    )
      return;

    // A shared global (VAR_EXTERNAL) target is stored under its own lock.
    const globalRef =
      stmt.target.kind === "VariableExpression" &&
      this.isGlobalAccess(stmt.target)
        ? this.globalRefOf(stmt.target.name)
        : undefined;

    // Check for property write: m.Speed := 75 → m.set_Speed(75). On a global
    // FB instance the setter runs under the instance's lock.
    const propWrite = this.detectPropertyWrite(stmt.target);
    if (propWrite && globalRef && stmt.target.kind === "VariableExpression") {
      const target = stmt.target;
      const upper = target.name.toUpperCase();
      const tmp = `__gwv_${this.tempVarCounter++}`;
      this.emit(
        `${indent}auto ${tmp} = ${this.generateExpression(stmt.value)};`,
      );
      const obj = this.renderUnderLock(upper, indent, () => {
        const base: VariableExpression = {
          ...target,
          fieldAccess: target.fieldAccess.slice(0, -1),
        };
        if (target.accessChain) {
          const trimmed = this.trimLastFieldFromAccessChain(target.accessChain);
          if (trimmed) base.accessChain = trimmed;
          else delete base.accessChain;
        }
        return this.referencedInstance(
          base,
          this.renderAccessTail("(*__glk)", base, upper),
        );
      });
      this.emit(
        `${indent}${globalRef.acc}with_lock([&](auto* __glk){ ${obj}.set_${propWrite.propertyName}(${tmp}); });`,
      );
      return;
    }
    if (propWrite) {
      const value = this.generateExpression(stmt.value);
      this.emit(
        `${indent}${propWrite.objectCode}set_${propWrite.propertyName}(${value});`,
      );
      return;
    }

    // EN/ENO on function call assignment:
    // result := func(EN := cond, args..., ENO => eno_var);
    // → if (cond) { result = func(args); eno_var = true; } else { eno_var = false; }
    if (
      stmt.value.kind === "FunctionCallExpression" &&
      this.hasEnEno(stmt.value.arguments)
    ) {
      const { enExpr, enoVar, enoNegated, filteredArgs } = this.extractEnEno(
        stmt.value.arguments,
      );
      const target = globalRef ? "" : this.generateExpression(stmt.target);
      const modifiedCall: FunctionCallExpression = {
        ...stmt.value,
        arguments: filteredArgs,
      };
      const callExpr = this.generateFunctionCallExpression(modifiedCall);
      const targetExpr = stmt.target;
      this.emitEnEnoWrapper(
        indent,
        enExpr,
        enoVar,
        (bi) => {
          if (!globalRef) {
            this.emit(`${bi}${target} = ${callExpr};`);
            return;
          }
          // The call runs before the target's lock is taken.
          const tmp = `__gwv_${this.tempVarCounter++}`;
          this.emit(`${bi}auto ${tmp} = ${callExpr};`);
          this.emitCaptureToLvalue(targetExpr, tmp, bi);
        },
        null,
        enoNegated,
      );
      return;
    }

    // Shared-global target: one locked step when the value reads the same
    // global, else the value first and a locked store.
    if (globalRef && stmt.target.kind === "VariableExpression") {
      this.emitGlobalAssignment(stmt.target, globalRef, stmt.value, indent);
      return;
    }

    // Partial access write: `var.N := v` and `var.%B1 := v` alike become a
    // read-modify-write of the whole variable. All arithmetic is 64-bit, so a
    // shift of 32 or more (LWORD.%D1, LWORD.33) is not undefined behaviour.
    const writePart =
      stmt.target.kind === "VariableExpression" &&
      stmt.target.fieldAccess.length > 0
        ? parsePartialAccess(
            stmt.target.fieldAccess[stmt.target.fieldAccess.length - 1]!,
          )
        : undefined;
    if (stmt.target.kind === "VariableExpression" && writePart) {
      // Build the base variable (without the bit index)
      const baseVar: VariableExpression = {
        ...stmt.target,
        fieldAccess: stmt.target.fieldAccess.slice(0, -1),
      };
      // Also trim the accessChain if present
      if (stmt.target.accessChain) {
        const trimmed = this.trimLastFieldFromAccessChain(
          stmt.target.accessChain,
        );
        if (trimmed) {
          baseVar.accessChain = trimmed;
        } else {
          delete baseVar.accessChain;
        }
      }
      const baseCode = this.generateExpression(baseVar);
      const value = this.generateExpression(stmt.value);
      this.emit(
        `${indent}${baseCode} = ${this.partialAccessWrite(baseCode, value, writePart)};`,
      );
      return;
    }

    const target = this.generateExpression(stmt.target);
    const value =
      this.charLiteralOperand(stmt.value, stmt.target) ??
      (stmt.target.kind === "VariableExpression"
        ? this.interfaceArrayLiteral(stmt.value, this.accessType(stmt.target))
        : undefined) ??
      (this.isUntypedRealLiteral(stmt.value)
        ? this.generateRealOperand(stmt.value, this.inferExprType(stmt.target))
        : this.inRealArithmetic(
            stmt.value,
            this.inferExprType(stmt.target),
            () => this.generateSequencedExpression(stmt.value),
          ));

    this.emit(`${indent}${target} = ${value};`);
  }

  /**
   * An array literal given to an array of an interface type, each element as
   * that interface's reference (IEC 61131-3 6.6.6.5.1: an instance of a block
   * implementing it, another interface variable, or NULL) — `{IV(V1), IV(V2)}`.
   * Bare, `{V1, V2}` deduces the list as one of block instances, which the
   * array cannot copy from. Undefined for anything else.
   */
  private interfaceArrayLiteral(
    value: Expression,
    arrayTypeName: string | undefined,
  ): string | undefined {
    if (
      value.kind !== "ArrayLiteralExpression" ||
      !arrayTypeName ||
      !this.ast
    ) {
      return undefined;
    }
    const element = resolveArrayElementTypeUtil(arrayTypeName, this.ast);
    if (!element || !this.knownInterfaceTypes.has(element.toUpperCase())) {
      return undefined;
    }
    const cpp = this.mapVarTypeToCpp(element);
    const items = value.elements.map(
      (e) => `${cpp}(${this.generateExpression(e)})`,
    );
    return `{${items.join(", ")}}`;
  }

  /**
   * Generate code for a REF= rebind. The lowering depends on the target's
   * reference kind, because the two runtime wrappers expose different APIs:
   *
   *   REFERENCE TO (IEC_REFERENCE_TO)  →  target.bind(source);
   *   REF_TO       (IEC_REF_TO)        →  target = REF(source);
   *
   * IEC_REF_TO has no bind() — it rebinds via assignment from REF()/ADR() —
   * so emitting bind() unconditionally (the old behaviour) failed to compile
   * for REF_TO targets.
   */
  private generateRefAssignStatement(
    stmt: RefAssignStatement,
    indent: string,
  ): void {
    const target = this.generateExpression(stmt.target);
    // `r REF= other` where `other` is itself a REFERENCE TO: bind to what it
    // refers to.
    // Any other source is bound in place: a shared global's own storage, not
    // a copy read under its lock (IEC 61131-3 Ed.3 6.4.4.10.3; a reference
    // is not locked, as in CODESYS).
    const source = this.referencedInstance(
      stmt.source,
      this.generateAliasLvalue(stmt.source),
    );
    const targetKind =
      stmt.target.kind === "VariableExpression"
        ? this.referenceKindOf(stmt.target)
        : undefined;
    if (targetKind === "ref_to") {
      this.emit(`${indent}${target} = REF(${source});`);
    } else {
      // REFERENCE_TO (and the default) rebind via bind().
      this.emit(`${indent}${target}.bind(${source});`);
    }
  }

  /**
   * The instance a call or a method is of, written as `code`: through a
   * REFERENCE TO (a variable, `s.r`, `arr[1]`, a method's result) what it
   * names, whose own type then chooses the method.
   */
  private referencedInstance(expr: Expression, code: string): string {
    return this.namesByReference(expr) ? `${code}.target()` : code;
  }
  /** Whether the steps from a variable (or from a value of `rootType`) end at a REFERENCE TO. */
  private chainNamesByReference(
    rootType: string | undefined,
    nameUpper: string,
    chain: AccessStep[],
  ): boolean {
    return (
      this.pathType(rootType, nameUpper, chain)?.referenceKind ===
      "reference_to"
    );
  }
  /**
   * The type an index at the end of `chain` gives: an array's element, or for
   * `p[i]` of a POINTER TO what it points to; `arrayType` is the array's when
   * the path cannot be followed.
   */
  private elementTypeName(
    arrayType: string,
    rootType: string | undefined,
    nameUpper: string,
    chain: AccessStep[],
  ): string | undefined {
    return (
      this.pathType(rootType, nameUpper, chain)?.name ??
      (this.ast ? resolveArrayElementTypeUtil(arrayType, this.ast) : undefined)
    );
  }
  private pathType(
    rootType: string | undefined,
    nameUpper: string,
    chain: AccessStep[],
  ): AccessType | undefined {
    const root: AccessType | undefined =
      this.currentScopeVarTypeRefs.get(nameUpper) ??
      (rootType !== undefined
        ? { name: rootType, referenceKind: "none" }
        : undefined);
    if (root === undefined) return undefined;
    const path = { accessChain: chain } as VariableExpression;
    return resolveAccessType(root, path, this.accessLookup);
  }
  private namesByReference(expr: Expression): boolean {
    switch (expr.kind) {
      case "ParenthesizedExpression":
        return this.namesByReference(expr.expression);
      case "VariableExpression":
        return this.referenceKindOf(expr) === "reference_to";
      case "MethodCallExpression":
        return (
          this.findMethodDecl(
            this.expressionTypeName(expr.object),
            expr.methodName,
          )?.returnType?.referenceKind === "reference_to"
        );
      case "FunctionCallExpression":
        return (
          this.calledDecl(expr)?.returnType?.referenceKind === "reference_to"
        );
      default:
        return false;
    }
  }
  /** The function, or the method written `inst.M(...)`, a call runs. */
  private calledDecl(
    expr: FunctionCallExpression,
  ): { returnType?: TypeReference } | undefined {
    const upper = expr.functionName.toUpperCase();
    const dot = upper.indexOf(".");
    if (dot <= 0)
      return this.ast?.functions.find((f) => f.name.toUpperCase() === upper);
    const prefix = upper.substring(0, dot);
    const owner =
      prefix === "THIS"
        ? this.currentFBName
        : prefix === "SUPER"
          ? this.currentFBExtends
          : this.rootTypeOf(prefix);
    return this.findMethodDecl(owner, upper.substring(dot + 1));
  }

  /**
   * The reference kind of a REF= target or of an instance called: a
   * variable's own, or for a member or element (`s.r`, `arr[1]`) the declared
   * kind of what it lands on.
   */
  private referenceKindOf(target: VariableExpression): string | undefined {
    const nameUpper = target.name.toUpperCase();
    const hasAccess =
      target.subscripts.length > 0 ||
      target.fieldAccess.length > 0 ||
      target.isDereference ||
      (target.accessChain !== undefined && target.accessChain.length > 0);
    if (!hasAccess) return this.currentScopeVarRefKinds.get(nameUpper);
    const base = this.currentScopeVarTypeRefs.get(nameUpper);
    if (base === undefined) return undefined;
    return resolveAccessType(base, target, this.accessLookup)?.referenceKind;
  }

  /** Member and element lookups over the AST and the library FBs. */
  private readonly accessLookup: AccessLookup = {
    field: (type, field) => {
      const local = this.ast
        ? resolveFieldDeclarationUtil(type, field, this.ast)
        : undefined;
      if (local) return local;
      // A library function block: its member types come from the manifest.
      const key = `${type.toUpperCase()}.${field.toUpperCase()}`;
      const name = this.libraryFBFieldTypes.get(key);
      if (name === undefined) return undefined;
      const kind = this.libraryFBFieldTypeRefs.get(key)?.referenceKind;
      return { type: { name, referenceKind: kind ?? "none" } };
    },
    arrayElement: (type) =>
      this.ast ? resolveArrayElementAccessType(type, this.ast) : undefined,
  };

  /**
   * Generate code for an external code pragma.
   * The code content is emitted AS-IS to the output.
   */
  private generateExternalCodePragma(
    pragma: ExternalCodePragma,
    indent: string,
  ): void {
    // Split the code into lines and emit each with proper indentation
    const lines = pragma.code.split(/\r?\n/);
    for (const line of lines) {
      // Emit the line with base indentation
      // The code is emitted AS-IS, but we add the base indent for consistency
      if (line.trim() === "") {
        this.emit("");
      } else {
        this.emit(`${indent}${line}`);
      }
    }
  }

  // ===========================================================================
  // Control Flow Statement Generation (Phase 3.2)
  // ===========================================================================

  /**
   * Generate code for an IF statement.
   * ST: IF/ELSIF/ELSE → C++: if/else if/else
   */
  private generateIfStatement(stmt: IfStatement, indent: string): void {
    const ifLine = this.currentLine;
    this.emit(
      `${indent}if (${this.generateSequencedExpression(stmt.condition)}) {`,
    );
    this.recordLineMapping(stmt.sourceSpan.startLine, ifLine);
    this.generateStatements(stmt.thenStatements, indent + this.options.indent);

    for (const elsif of stmt.elsifClauses) {
      this.emitLineDirective(elsif.sourceSpan.startLine);
      const elsifLine = this.currentLine;
      this.emit(
        `${indent}} else if (${this.generateSequencedExpression(elsif.condition)}) {`,
      );
      this.recordLineMapping(elsif.sourceSpan.startLine, elsifLine);
      this.generateStatements(elsif.statements, indent + this.options.indent);
    }

    if (stmt.elseStatements.length > 0) {
      // Map ELSE to the `} else {` line. Use endLine-1 as an approximation
      // for the ELSE keyword line (one line before END_IF).
      // The ELSE doesn't have its own AST node, so we derive from context.
      let elseStLine: number | undefined;
      if (stmt.elsifClauses.length > 0) {
        elseStLine =
          stmt.elsifClauses[stmt.elsifClauses.length - 1]!.sourceSpan.endLine +
          1;
      } else if (stmt.thenStatements.length > 0) {
        elseStLine =
          stmt.thenStatements[stmt.thenStatements.length - 1]!.sourceSpan
            .endLine + 1;
      }
      if (elseStLine !== undefined) {
        this.emitLineDirective(elseStLine);
      }
      const elseLine = this.currentLine;
      this.emit(`${indent}} else {`);
      if (elseStLine !== undefined) {
        this.recordLineMapping(elseStLine, elseLine);
      }
      this.generateStatements(
        stmt.elseStatements,
        indent + this.options.indent,
      );
    }

    this.emitLineDirective(stmt.sourceSpan.endLine);
    const closingLine = this.currentLine;
    this.emit(`${indent}}`);
    this.recordLineMapping(stmt.sourceSpan.endLine, closingLine);
  }

  /**
   * Generate code for a CASE statement.
   * ST: CASE/OF → C++: switch/case with range expansion
   */
  private generateCaseStatement(stmt: CaseStatement, indent: string): void {
    const switchLine = this.currentLine;
    this.emit(`${indent}switch (${this.generateExpression(stmt.selector)}) {`);
    this.recordLineMapping(stmt.sourceSpan.startLine, switchLine);
    const innerIndent = indent + this.options.indent;
    const bodyIndent = innerIndent + this.options.indent;

    for (const caseElement of stmt.cases) {
      this.emitLineDirective(caseElement.sourceSpan.startLine);
      const caseLabelLine = this.currentLine;
      // Each branch body is its own block: a declaration in it (a temporary of
      // a shared-global write, say) must not be jumped over by a later label.
      const labelLines: string[] = [];
      for (const label of caseElement.labels) {
        if (label.end) {
          // Range: expand to individual case labels
          const startVal = this.evaluateLiteralInt(label.start);
          const endVal = this.evaluateLiteralInt(label.end);
          if (startVal !== undefined && endVal !== undefined) {
            for (let i = startVal; i <= endVal; i++) {
              labelLines.push(`${innerIndent}case ${i}:`);
            }
          } else {
            // Fallback: emit as comment with expression
            labelLines.push(
              `${innerIndent}case ${this.generateExpression(label.start)}: // range to ${this.generateExpression(label.end)}`,
            );
          }
        } else {
          labelLines.push(
            `${innerIndent}case ${this.generateExpression(label.start)}:`,
          );
        }
      }
      const last = labelLines.length - 1;
      if (last >= 0 && !labelLines[last]!.includes("//")) {
        labelLines[last] += " {";
      } else {
        labelLines.push(`${innerIndent}{`);
      }
      for (const line of labelLines) this.emit(line);
      this.recordLineMapping(caseElement.sourceSpan.startLine, caseLabelLine);
      this.generateStatements(caseElement.statements, bodyIndent);
      this.emit(`${bodyIndent}break;`);
      this.emit(`${innerIndent}}`);
    }

    if (stmt.elseStatements.length > 0) {
      this.emit(`${innerIndent}default: {`);
      this.generateStatements(stmt.elseStatements, bodyIndent);
      this.emit(`${bodyIndent}break;`);
      this.emit(`${innerIndent}}`);
    }

    this.emitLineDirective(stmt.sourceSpan.endLine);
    const closingLine = this.currentLine;
    this.emit(`${indent}}`);
    this.recordLineMapping(stmt.sourceSpan.endLine, closingLine);
  }

  /**
   * Generate code for a FOR statement.
   * ST: FOR i := start TO end BY step DO → C++: for (i = start; i <= end; i += step)
   */
  private generateForStatement(stmt: ForStatement, indent: string): void {
    // In function bodies, the control variable may be the function name (IEC ST return variable)
    let varName = stmt.controlVariable;
    if (
      this.currentFunctionName &&
      varName.toUpperCase() === this.currentFunctionName.toUpperCase()
    ) {
      varName = `${this.currentFunctionName}_result`;
    }
    const start = this.generateExpression(stmt.start);
    const end = this.generateExpression(stmt.end);
    // The final value and the increment are evaluated once, before the loop,
    // and each test is on the next value in 64 bits before it is stored in
    // the control variable (IEC_FOR, IEC 61131-3 7.3.3.4.2), so a loop up to
    // the largest value of the variable's type ends. A final value that is not
    // a literal is a value of the variable's type first, as ModBee's VM has it.
    const step = stmt.step ? this.generateExpression(stmt.step) : "1";
    const wrap = this.evaluateLiteralInt(stmt.end) === undefined;
    const counter = `__strucpp_for_${this.loopExitLabelCounter}`;
    // start, final value, increment: evaluated in this order, as written
    this.emit(
      `${indent}{ const auto ${counter}_from = iec_unwrap(${start}); ::strucpp::IEC_FOR<decltype(${varName})> ${counter}(${end}, ${step}, ${wrap});`,
    );
    const forLine = this.currentLine;
    this.emit(
      `${indent}for (${varName} = ${counter}_from; ${counter}.test(${varName}); ${counter}.step(${varName})) {`,
    );
    this.recordLineMapping(stmt.sourceSpan.startLine, forLine);

    const exitLabel = {
      name: `__strucpp_loop_exit_${this.loopExitLabelCounter++}`,
      used: false,
    };
    this.loopExitLabelStack.push(exitLabel);
    this.generateStatements(stmt.body, indent + this.options.indent);
    this.loopExitLabelStack.pop();
    this.emitLineDirective(stmt.sourceSpan.endLine);
    const closingLine = this.currentLine;
    this.emit(`${indent}}`);
    if (exitLabel.used) this.emit(`${indent}${exitLabel.name}: ;`);
    this.emit(`${indent}}`);
    this.recordLineMapping(stmt.sourceSpan.endLine, closingLine);
  }

  /**
   * Generate code for a WHILE statement.
   * ST: WHILE condition DO → C++: while (condition)
   */
  private generateWhileStatement(stmt: WhileStatement, indent: string): void {
    const whileLine = this.currentLine;
    this.emit(
      `${indent}while (${this.generateSequencedExpression(stmt.condition)}) {`,
    );
    this.recordLineMapping(stmt.sourceSpan.startLine, whileLine);
    const exitLabel = {
      name: `__strucpp_loop_exit_${this.loopExitLabelCounter++}`,
      used: false,
    };
    this.loopExitLabelStack.push(exitLabel);
    this.generateStatements(stmt.body, indent + this.options.indent);
    this.loopExitLabelStack.pop();
    this.emitLineDirective(stmt.sourceSpan.endLine);
    const closingLine = this.currentLine;
    this.emit(`${indent}}`);
    if (exitLabel.used) this.emit(`${indent}${exitLabel.name}: ;`);
    this.recordLineMapping(stmt.sourceSpan.endLine, closingLine);
  }

  /**
   * Generate code for a REPEAT statement.
   * ST: REPEAT ... UNTIL condition → C++: do { ... } while (!(condition))
   */
  private generateRepeatStatement(stmt: RepeatStatement, indent: string): void {
    const doLine = this.currentLine;
    this.emit(`${indent}do {`);
    this.recordLineMapping(stmt.sourceSpan.startLine, doLine);
    const exitLabel = {
      name: `__strucpp_loop_exit_${this.loopExitLabelCounter++}`,
      used: false,
    };
    this.loopExitLabelStack.push(exitLabel);
    this.generateStatements(stmt.body, indent + this.options.indent);
    this.loopExitLabelStack.pop();
    this.emitLineDirective(stmt.sourceSpan.endLine);
    const untilLine = this.currentLine;
    this.emit(
      `${indent}} while (!(${this.generateSequencedExpression(stmt.condition)}));`,
    );
    if (exitLabel.used) this.emit(`${indent}${exitLabel.name}: ;`);
    this.recordLineMapping(stmt.sourceSpan.endLine, untilLine);
  }

  /**
   * Generate code for a RETURN statement.
   * In functions: return functionName_result;
   * In programs/FBs: return;
   */
  /** RETURN, EXIT or CONTINUE out of a __TRY with __FINALLY: noted, and done after it. */
  private leaveTry(
    way: "return" | "exit" | "continue",
    indent: string,
  ): boolean {
    const top = this.tryStack[this.tryStack.length - 1];
    if (
      !top ||
      (way !== "return" && this.loopExitLabelStack.length > top.loops)
    )
      return false;
    top.taken.add(way);
    const no = { return: 1, exit: 2, continue: 3 }[way];
    this.emit(`${indent}{ left__${top.id} = ${no}; goto finally__${top.id}; }`);
    return true;
  }

  /**
   * `__TRY … __CATCH(exc) … __FINALLY … __ENDTRY` (CODESYS). __CATCH's
   * statements stand after the C++ catch, so a fault in them is the next
   * __TRY's around, and __FINALLY is then not run.
   */
  private generateTryStatement(stmt: TryStatement, indent: string): void {
    const id = this.tryNo++,
      inner = indent + this.options.indent,
      body = inner + this.options.indent;
    const frame = {
      id,
      loops: this.loopExitLabelStack.length,
      taken: new Set<"return" | "exit" | "continue">(),
    };
    this.emit(`${indent}{`);
    this.emit(`${inner}uint32_t fault__${id} = 0;`);
    if (stmt.finalizer.length > 0) {
      this.emit(`${inner}int left__${id} = 0;`);
      this.tryStack.push(frame);
    }
    this.emit(`${inner}STRUCPP_TRY {`);
    this.generateStatements(stmt.body, body);
    this.emit(`${inner}} STRUCPP_CATCH(fault__${id})`);
    this.emit(`${inner}if (fault__${id}) {`);
    if (stmt.exception)
      this.emit(
        `${body}${this.generateExpression(stmt.exception)} = static_cast<EXCEPTIONCODE>(fault__${id});`,
      );
    this.generateStatements(stmt.handler, body);
    this.emit(`${inner}}`);
    if (stmt.finalizer.length > 0) {
      this.tryStack.pop();
      if (frame.taken.size > 0) this.emit(`${indent}finally__${id}:;`);
      this.generateStatements(stmt.finalizer, inner);
      for (const [way, no, kind] of [
        ["return", 1, "ReturnStatement"],
        ["exit", 2, "ExitStatement"],
        ["continue", 3, "ContinueStatement"],
      ] as const) {
        if (!frame.taken.has(way)) continue;
        this.emit(`${inner}if (left__${id} == ${no}) {`);
        this.generateStatements([{ kind, sourceSpan: stmt.sourceSpan }], body);
        this.emit(`${inner}}`);
      }
    }
    this.emit(`${indent}}`);
  }

  private generateReturnStatement(indent: string): void {
    if (this.currentFunctionName && this.currentFunctionHasResult) {
      this.emit(`${indent}return ${this.currentFunctionName}_result;`);
    } else {
      this.emit(`${indent}return;`);
    }
  }

  /**
   * Evaluate an expression as a literal integer value (for CASE ranges and FOR step direction).
   * Returns undefined if the expression is not a compile-time integer constant.
   */
  private evaluateLiteralInt(expr: Expression): number | undefined {
    if (expr.kind === "LiteralExpression" && expr.literalType === "INT") {
      return typeof expr.value === "number"
        ? expr.value
        : parseInt(String(expr.value), 10);
    }
    if (
      expr.kind === "UnaryExpression" &&
      expr.operator === "-" &&
      expr.operand.kind === "LiteralExpression"
    ) {
      const val = this.evaluateLiteralInt(expr.operand);
      return val !== undefined ? -val : undefined;
    }
    return undefined;
  }

  /**
   * Generate code for a list of statements.
   */
  private generateStatements(
    stmts: Statement[],
    indent: string = "    ",
  ): void {
    for (const stmt of stmts) {
      this.generateStatement(stmt, indent);
    }
  }

  // ===========================================================================
  // Expression Generation (Phase 3.1)
  // ===========================================================================

  /**
   * Generate C++ code for an expression.
   * Returns the C++ expression as a string.
   */
  /**
   * `expr` evaluated left to right. IEC 61131-3 Ed.3 7.3.2 evaluates an
   * operator's operands left first, and a call's arguments before the call;
   * C++ leaves the order of operands and arguments unspecified, so an
   * expression with two or more calls that may have side effects (a method,
   * a user or library function) evaluates them into temporaries in source
   * order first. Anything else is generated as it is. AND_THEN and OR_ELSE
   * are one call here: their right side may not run (shortCircuitCpp).
   */
  private generateSequencedExpression(expr: Expression): string {
    if (this.lockCtx) return this.generateExpression(expr);
    const calls: Expression[] = [];
    if (this.isShortCircuit(expr)) return this.generateExpression(expr);
    const visit = (node: Expression): void => {
      walkAST(node, (child) => {
        if (child === node) return;
        if (this.isShortCircuit(child)) {
          if (this.hasSideEffectCall(child as Expression))
            calls.push(child as Expression);
          return false;
        }
        if (
          child.kind === "MethodCallExpression" ||
          child.kind === "FunctionCallExpression"
        ) {
          visit(child as Expression);
          if (this.mayHaveSideEffects(child as Expression)) {
            calls.push(child as Expression);
          }
          return false;
        }
        return undefined;
      });
    };
    visit(expr);
    if (calls.length < 2 || !this.callsUnsequenced(expr)) {
      return this.generateExpression(expr);
    }
    const saved = this.argOverrides;
    const overrides = new Map(saved ?? []);
    const temps: string[] = [];
    try {
      for (const call of calls) {
        this.argOverrides = overrides;
        const code = this.generateExpression(call);
        const name = `__seq${this.tempVarCounter++}`;
        temps.push(`auto ${name} = ${code};`);
        overrides.set(call, name);
      }
      this.argOverrides = overrides;
      const final = this.generateExpression(expr);
      return `[&]() { ${temps.join(" ")} return ${final}; }()`;
    } finally {
      this.argOverrides = saved;
    }
  }

  private isShortCircuit(node: { kind: string }): boolean {
    return (
      node.kind === "BinaryExpression" &&
      CodeGenerator.SHORT_CIRCUIT[(node as BinaryExpression).operator] !==
        undefined
    );
  }

  /** Whether a call that may have side effects is anywhere in `e`. */
  private hasSideEffectCall(e: Expression): boolean {
    let found = false;
    walkAST(e, (node) => {
      if (found) return false;
      if (this.mayHaveSideEffects(node as Expression)) found = true;
      return undefined;
    });
    return found;
  }

  /**
   * Whether two calls with side effects are operands of one operator, or
   * arguments of one call: C++ leaves their order open. A call and the calls
   * in its own arguments are ordered already.
   */
  private callsUnsequenced(expr: Expression): boolean {
    let unsequenced = false;
    walkAST(expr, (node) => {
      if (unsequenced || this.isShortCircuit(node)) return false;
      const parts: Expression[] =
        node.kind === "BinaryExpression"
          ? [(node as BinaryExpression).left, (node as BinaryExpression).right]
          : node.kind === "FunctionCallExpression" ||
              node.kind === "MethodCallExpression"
            ? (
                node as FunctionCallExpression | MethodCallExpression
              ).arguments.map((a) => a.value)
            : [];
      if (parts.filter((e) => this.hasSideEffectCall(e)).length >= 2)
        unsequenced = true;
      return undefined;
    });
    return unsequenced;
  }

  /** A call that may change state: a method, or a function of the unit or a library (not a standard one). */
  private mayHaveSideEffects(expr: Expression): boolean {
    if (expr.kind === "MethodCallExpression") return true;
    if (expr.kind !== "FunctionCallExpression") return false;
    const upper = expr.functionName.toUpperCase();
    if (upper.includes(".")) return true;
    return (
      this.ast?.functions.some((f) => f.name.toUpperCase() === upper) ===
        true ||
      this.libraryFunctionParams.has(upper) ||
      // A method of the own block called by its bare name.
      (this.currentFBName !== undefined &&
        this.findMethodDecl(this.currentFBName, expr.functionName) !==
          undefined)
    );
  }

  protected generateExpression(expr: Expression): string {
    const override = this.argOverrides?.get(expr);
    if (override !== undefined) return override;
    switch (expr.kind) {
      case "LiteralExpression":
        return this.generateLiteralExpression(expr);
      case "VariableExpression":
        return this.generateVariableExpression(expr);
      case "BinaryExpression":
        return this.generateBinaryExpression(expr);
      case "UnaryExpression":
        return this.generateUnaryExpression(expr);
      case "ParenthesizedExpression":
        return `(${this.generateExpression(expr.expression)})`;
      case "FunctionCallExpression":
        return this.generateFunctionCallExpression(expr);
      case "MethodCallExpression":
        return this.generateMethodCallExpression(expr);
      case "RefExpression":
        return `REF(${this.generateExpression(expr.operand)})`;
      case "DrefExpression":
        return `${this.generateExpression(expr.operand)}.deref()`;
      case "NewExpression": {
        const cppType = this.typeCodeGen.mapTypeToCpp(expr.allocationType.name);
        if (expr.arraySize) {
          return `strucpp::iec_new_array<${cppType}>(${this.generateExpression(expr.arraySize)})`;
        }
        return `strucpp::iec_new<${cppType}>()`;
      }
      case "ArrayLiteralExpression": {
        const elements = expr.elements.map((e) => this.generateExpression(e));
        return `{${elements.join(", ")}}`;
      }
      case "DefaultValueExpression":
        // value-initialised: the element type's initial value
        return "{}";
      case "StructInitializerExpression":
        // A structure initializer needs the target's C++ type, which only a
        // declaration supplies — declarations route through
        // `generateInitializer` instead. It is not an expression IEC allows in a
        // statement either, and the analyzer rejects it there
        // (`validateStructInitializerPlacement`), so this is unreachable for any
        // unit that got past semantic analysis. Loud rather than silent: the
        // previous `return "{}"` value-initialised, which discarded every
        // element the initializer named and produced no diagnostic anywhere.
        throw new Error(
          `Internal error: structure initializer at ${expr.sourceSpan.startLine}:` +
            `${expr.sourceSpan.startCol} reached expression codegen, where the ` +
            `target type is unknown. It is only valid as a declaration's initial value.`,
        );
    }
  }

  /**
   * A signed integer converted to a wider bit string goes in as its own bits,
   * the bytes to its left zero (IEC 61131-3 6.6.2.5.5: SINT_TO_DWORD(-1) is
   * 16#000000FF).
   */
  private zeroExtendArg(generated: string, from: string, to: string): string {
    const signed = ["SINT", "INT", "DINT", "LINT"];
    const bits = ["BYTE", "WORD", "DWORD", "LWORD"];
    if (!signed.includes(from) || !bits.includes(to)) return generated;
    if ((getTypeBits(to) ?? 0) <= (getTypeBits(from) ?? 0)) return generated;
    return `strucpp::iec_zero_extend(static_cast<IEC_${from}>(${generated}))`;
  }

  /**
   * A string literal compared with or assigned to a CHAR or a WCHAR is that
   * character (`c = 'A'`, `c := 'A'`), or undefined.
   */
  private charLiteralOperand(
    operand: Expression,
    other: Expression,
  ): string | undefined {
    if (
      operand.kind !== "LiteralExpression" ||
      operand.typePrefix !== undefined ||
      (operand.literalType !== "STRING" && operand.literalType !== "WSTRING")
    ) {
      return undefined;
    }
    const otherType = this.inferExprType(other)?.toUpperCase();
    if (otherType !== "CHAR" && otherType !== "WCHAR") return undefined;
    return this.charLiteral(operand.rawValue, otherType === "WCHAR");
  }

  /**
   * C++ of a call of a standard function's form that has no runtime function of
   * its own, or undefined: a typed form (IEC 61131-3 Table 21 2a, ADD_INT,
   * MUX_INT_REAL) as the generic function with its inputs of that type; typed
   * truncation and the BCD conversions (Table 22 2b to 4); the typed time
   * functions (Table 35); TO_/FROM_BIG_ENDIAN and _LITTLE_ENDIAN (Table 37).
   * A function of the program's own of that name is left to the general path.
   */
  private standardFormCall(
    expr: FunctionCallExpression,
    nameUpper: string,
  ): string | undefined {
    if (
      this.ast?.functions.some((f) => f.name.toUpperCase() === nameUpper) ===
        true ||
      this.libraryFunctionBlocks.has(nameUpper)
    ) {
      return undefined;
    }
    const args = stripEnEno(expr.arguments);
    const gen = (i: number): string => {
      const arg = args[i];
      return arg === undefined ? "0" : this.generateExpression(arg.value);
    };
    const typeOf = (i: number): string | undefined => {
      const arg = args[i];
      return arg === undefined
        ? undefined
        : this.inferExprType(arg.value)?.toUpperCase();
    };
    const cpp = (type: string): string => `IEC_${type.toUpperCase()}`;

    // Table 35: durations, times of day and dates and times in nanoseconds,
    // a DATE (LDATE) in days
    const time = TYPED_TIME_FUNCTIONS[nameUpper];
    if (time !== undefined && args.length === 2) {
      const [op, result, dates] = time;
      if (op === "*" || op === "/") {
        return `${op === "*" ? "MUL_TIME" : "DIV_TIME"}(${gen(0)}, ${gen(1)})`;
      }
      const a = dates ? `DATE_TO_NS(${gen(0)})` : `iec_unwrap(${gen(0)})`;
      const b = dates ? `DATE_TO_NS(${gen(1)})` : `iec_unwrap(${gen(1)})`;
      return `${cpp(result)}(static_cast<int64_t>(${a} ${op} ${b}))`;
    }

    if (ENDIAN_FUNCTIONS.has(nameUpper) && args.length === 1) {
      const type = typeOf(0);
      const turns =
        nameUpper.includes("BIG") &&
        type !== undefined &&
        BYTE_ORDER_TYPES.has(type);
      return turns ? `strucpp::iec_byte_swap(${gen(0)})` : gen(0);
    }

    // a shift or rotation of a literal without a type works in the smallest
    // bit string that holds it (CODESYS "ROL": "If this is a constant, then
    // CODESYS uses the smallest possible data type"; IEC 61131-3 leaves it)
    if (SHIFT_FUNCTIONS.has(nameUpper) && args.length === 2) {
      const named = (n: string, i: number) =>
        args.find((a) => a.name?.toUpperCase() === n) ??
        (args[i]?.name === undefined ? args[i] : undefined);
      const input = named("IN", 0);
      const count = named("N", 1);
      const lit = input?.value;
      const v =
        lit?.kind === "LiteralExpression" &&
        lit.typePrefix === undefined &&
        lit.literalType === "INT"
          ? exactIntegerLiteralValue(lit.rawValue)
          : undefined;
      if (input && count && v !== undefined && v >= 0n) {
        const type =
          v <= 0xffn
            ? "BYTE"
            : v <= 0xffffn
              ? "WORD"
              : v <= 0xffffffffn
                ? "DWORD"
                : "LWORD";
        const fn = this.stdRegistry.lookup(nameUpper)?.cppName ?? nameUpper;
        return `${this.runtimeFunction(fn)}(static_cast<IEC_${type}>(${this.generateExpression(input.value)}), ${this.generateExpression(count.value)})`;
      }
    }

    const desc = this.stdRegistry.lookup(nameUpper);
    const f = desc?.form;
    if (desc === undefined || f === undefined) return undefined;
    if (f.kind === "trunc") {
      return `strucpp::iec_trunc_to<${cpp(f.to)}>(${gen(0)})`;
    }
    if (f.kind === "bcd") {
      const digits = (type: string | undefined): number =>
        2 * ((getTypeBits(type ?? "") ?? 32) / 8);
      if (!f.decode) {
        return `strucpp::iec_to_bcd<${cpp(f.to)}>(${gen(0)}, ${digits(f.to)})`;
      }
      // the overloaded BCD_TO_*: the input's size; a literal's, the smallest
      // bit string that holds it
      let from = f.from ?? typeOf(0);
      const arg = args[0]?.value;
      if (
        f.from === undefined &&
        arg?.kind === "LiteralExpression" &&
        arg.typePrefix === undefined
      ) {
        const v = exactIntegerLiteralValue(arg.rawValue) ?? 0n;
        from =
          v <= 0xffn
            ? "BYTE"
            : v <= 0xffffn
              ? "WORD"
              : v <= 0xffffffffn
                ? "DWORD"
                : "LWORD";
      }
      return `strucpp::iec_from_bcd<${cpp(f.to)}>(${gen(0)}, ${digits(from)})`;
    }
    // a typed form: each input of the generic type as the type of the name;
    // a selector and a shift count keep their own
    const base = this.stdRegistry.lookup(f.base);
    if (base === undefined) return undefined;
    const cast = args.map((a, i) => {
      const param = desc.params[Math.min(i, desc.params.length - 1)];
      const code = this.generateExpression(a.value);
      return param?.constraint === "specific" && param.specificType
        ? `static_cast<${cpp(param.specificType)}>(${code})`
        : code;
    });
    return `${this.runtimeFunction(base.cppName)}(${cast.join(", ")})`;
  }

  /** C++ of a one-character literal as a CHAR (Windows-1252) or a WCHAR (UTF-16). */
  private charLiteral(quoted: string, wide: boolean): string {
    const code = iecStringLiteralCodes(quoted, wide)[0] ?? 0;
    return wide
      ? `IEC_WCHAR(static_cast<WCHAR_t>(${code}))`
      : `IEC_CHAR(static_cast<CHAR_t>(${code}))`;
  }

  /**
   * Generate C++ for a literal expression.
   */
  private generateLiteralExpression(expr: LiteralExpression): string {
    // Handle typed literals: BYTE#255 → static_cast<IEC_BYTE>(255)
    if (expr.typePrefix) {
      const cppType = `IEC_${expr.typePrefix}`;
      const hashIdx = expr.rawValue.indexOf("#");
      const valuePart = expr.rawValue.substring(hashIdx + 1);
      // CHAR#'A', WCHAR#"$20AC": the character's code (IEC 61131-3 Table 6)
      const prefix = expr.typePrefix.toUpperCase();
      if ((prefix === "CHAR" || prefix === "WCHAR") && /^['"]/.test(valuePart))
        return this.charLiteral(valuePart, prefix === "WCHAR");
      // An integer payload goes through the exact lowering too — `LINT#<64-bit>`
      // must not round, and `INT#0010` must not become a C++ octal constant.
      const cppValue =
        expr.literalType === "INT"
          ? formatIntegerLiteral(valuePart, expr.value as number)
          : iecBaseToCppLiteral(valuePart);
      return `static_cast<${cppType}>(${cppValue})`;
    }

    switch (expr.literalType) {
      case "BOOL":
        return expr.value === true ||
          expr.value === "TRUE" ||
          expr.rawValue?.toUpperCase() === "TRUE"
          ? "true"
          : "false";
      case "INT": {
        return formatIntegerLiteral(expr.rawValue, expr.value as number);
      }
      case "REAL": {
        const str = String(expr.value);
        // Ensure real literals have a decimal point (but not for scientific notation)
        return str.includes(".") || /[eE]/.test(str) ? str : str + ".0";
      }
      case "STRING": {
        // rawValue includes surrounding single quotes: 'hello' → strip them
        const inner = expr.rawValue.replace(/^'|'$/g, "");
        const escaped = translateIECString(inner);
        return `"${escaped}"`;
      }
      case "WSTRING": {
        // IEC WSTRING literals are double-quoted in source; strip either
        // form for safety. The C++ prefix is `u` (char16_t), not `L`
        // (wchar_t — wchar_t is 32-bit on Linux/AVR, so L"…" wouldn't
        // bind to IECWStringVar's char16_t* constructor).
        const wInner = expr.rawValue.replace(/^["']|["']$/g, "");
        const wEscaped = translateIECString(wInner, true);
        return `u"${wEscaped}"`;
      }
      case "TIME": {
        const timeVal = parseTimeLiteral(String(expr.value));
        return `${timeVal.nanoseconds}LL`;
      }
      case "DATE":
        // DATE: int64 days since Unix epoch (UTC).  `iec_date.hpp`
        // stores DATE as days (see `DT_FROM_DATE_AND_TOD`'s
        // `iec_unwrap(date) * DT_NS_PER_DAY` math).  Lowering to ns
        // here would break every conversion / arithmetic helper.
        return `${parseDateLiteralToDays(String(expr.value))}LL`;
      case "TIME_OF_DAY":
        // TOD: int64 nanoseconds since midnight.
        return `${parseTodLiteralToNs(String(expr.value))}LL`;
      case "DATE_AND_TIME":
        // DT: int64 nanoseconds since Unix epoch (UTC).
        return `${parseDtLiteralToNs(String(expr.value))}LL`;
      case "NULL":
        return "IEC_NULL";
      default:
        return String(expr.value);
    }
  }

  /**
   * Generate C++ for a variable expression.
   */
  /**
   * An operand as an LVALUE naming the storage itself, for anything that
   * aliases it rather than reading it.
   *
   * A shared global's read paths hand back a COPY (`read()`, `with_lock`), so
   * aliasing one points at a temporary that dies with the full expression.
   * The storage is named instead, which also keeps the operand a plain lvalue
   * — a `with_lock` lambda inside `sizeof` is C++20, and this targets C++17.
   * Anything else is already its own storage.
   */
  private generateAliasLvalue(expr: Expression): string {
    if (expr.kind === "VariableExpression" && !expr.isDereference) {
      const ref = this.globalRefOf(expr.name);
      if (ref) {
        return this.renderAccessTail(
          `${ref.acc}value`,
          expr,
          expr.name.toUpperCase(),
        );
      }
    }
    return this.generateExpression(expr);
  }

  /**
   * The address of an operand, for a parameter that aliases it.
   */
  private generateAddressOf(expr: Expression): string {
    return `&${this.generateAliasLvalue(expr)}`;
  }

  /**
   * Whether addressing `expr` takes a lock: a shared global is addressed in
   * place (no lock), so only an index reading another one does; anything
   * else when it reads a shared global at all.
   */
  private addressTakesLock(expr: Expression): boolean {
    if (
      expr.kind === "VariableExpression" &&
      !expr.isDereference &&
      this.globalRefOf(expr.name) !== undefined
    ) {
      const indices = [
        ...expr.subscripts,
        ...(expr.accessChain ?? []).flatMap((step) =>
          step.kind === "subscript" ? step.indices : [],
        ),
      ];
      return indices.some((i) => this.mayTakeLock(i));
    }
    return this.mayTakeLock(expr);
  }

  private generateVariableExpression(expr: VariableExpression): string {
    const nameUpper = expr.name.toUpperCase();

    if (expr.instancePath !== undefined) {
      const access = this.generateInstancePathRead(expr, expr.instancePath);
      if (access !== undefined) return access;
    }

    // CODESYS's `__SYSTEM.TYPE_CLASS.TYPE_INT` (the analyzer has checked the member)
    const typeClassMember = systemTypeClassMember(expr);
    if (typeClassMember !== undefined) {
      return `strucpp::TYPE_CLASS::${typeClassMember}`;
    }

    // Shared global. Under this global's own lock it reads through `(*__glk)`;
    // under another global's lock it is read into a temporary before that lock
    // is taken; otherwise it is one locked read (see renderGlobalRead).
    const gref = expr.isDereference ? undefined : this.globalRefOf(expr.name);
    if (gref) {
      if (this.lockCtx) {
        if (this.lockCtx.rootUpper === nameUpper) {
          return this.renderAccessTail("(*__glk)", expr, nameUpper);
        }
        return this.hoistOutOfLock(() => this.renderGlobalRead(expr, gref));
      }
      return this.renderGlobalRead(expr, gref);
    }

    // Handle THIS reference
    if (nameUpper === "THIS") {
      // THIS^ (dereference) with no field access → (*this)
      if (expr.isDereference && expr.fieldAccess.length === 0) {
        return "(*this)";
      }
      // A longer path from the own instance (`THIS.s.n`, `THIS.a[i]`).
      const chain = expr.accessChain ?? [];
      // an in-out that a variable of the method hides (the others are written
      // without THIS: lowerThisInOuts)
      const hidden = this.hiddenInOuts.get(
        expr.fieldAccess[0]?.toUpperCase() ?? "",
      );
      if (hidden !== undefined) {
        const rest =
          expr.accessChain !== undefined
            ? chain.slice(chain.findIndex((s) => s.kind === "field") + 1)
            : expr.fieldAccess
                .slice(1)
                .map((name) => ({ kind: "field" as const, name }));
        return this.generateAccessChain(
          hidden.code,
          rest,
          nameUpper,
          undefined,
          hidden.type,
        );
      }
      if (chain.length > 1 || chain.some((s) => s.kind !== "field")) {
        return this.generateAccessChain(
          "(*this)",
          chain,
          nameUpper,
          undefined,
          this.currentFBName,
        );
      }
      // THIS.member or THIS^.member → this->member
      // Check if last field is a property → this->get_Prop()
      let result = "this->";
      if (expr.fieldAccess.length > 0) {
        let currentType = this.currentFBName;
        for (let i = 0; i < expr.fieldAccess.length; i++) {
          const field = expr.fieldAccess[i]!;
          const isLast = i === expr.fieldAccess.length - 1;
          const prop = this.propertyRead(currentType, field);
          if (prop) {
            result += `${i > 0 ? this.memberSeparator(currentType) : ""}${prop.code}`;
            currentType = prop.type;
            continue;
          }
          const fieldType = this.resolveMemberType(currentType, field);
          const fieldCppName = this.needsFieldMangling(
            field,
            fieldType,
            currentType,
          )
            ? `${field}_`
            : field;
          if (i > 0) result += ".";
          result += fieldCppName;
          if (!isLast) {
            currentType = fieldType;
          }
        }
      }
      return result;
    }

    // Handle SUPER reference → BaseClass::member
    // Check if last field is a property → BaseClass::get_Prop()
    if (nameUpper === "SUPER" && this.currentFBExtends) {
      const chain = expr.accessChain ?? [];
      if (chain.some((s) => s.kind !== "field")) {
        return this.generateAccessChain(
          `static_cast<${this.currentFBExtends}&>(*this)`,
          chain,
          nameUpper,
          undefined,
          this.currentFBExtends,
        );
      }
      let result = `${this.currentFBExtends}::`;
      if (expr.fieldAccess.length > 0) {
        let currentType: string | undefined = this.currentFBExtends;
        for (let i = 0; i < expr.fieldAccess.length; i++) {
          const field = expr.fieldAccess[i]!;
          const isLast = i === expr.fieldAccess.length - 1;
          const prop = this.propertyRead(currentType, field);
          if (prop) {
            result += `${i > 0 ? this.memberSeparator(currentType) : ""}${prop.code}`;
            currentType = prop.type;
            continue;
          }
          const fieldType = this.resolveMemberType(currentType, field);
          const fieldCppName = this.needsFieldMangling(
            field,
            fieldType,
            currentType,
          )
            ? `${field}_`
            : field;
          if (i > 0) result += ".";
          result += fieldCppName;
          if (!isLast) {
            currentType = fieldType;
          }
        }
      }
      return result;
    }

    // In function/method bodies, references to the function/method name redirect to the result variable
    let result: string;
    if (
      this.currentFunctionName &&
      nameUpper === this.currentFunctionName.toUpperCase()
    ) {
      result = `${this.currentFunctionName}_result`;
    } else {
      if (this.currentRefInouts.has(nameUpper)) {
        // An FB-typed inout is a pointer to the caller's own instance, so a
        // read, a write or a call through it reaches the caller's block.
        const instance = this.memberMangledNames.get(nameUpper) ?? expr.name;
        result = this.inOutsMayBeUnbound
          ? `strucpp::iec_inout_bound(${instance})`
          : `(*${instance})`;
      } else if (this.currentValueInouts.has(nameUpper)) {
        // A value in-out is the caller's variable (strucpp::InOut).
        result = `${this.memberMangledNames.get(nameUpper) ?? expr.name}.${this.inOutsMayBeUnbound ? "bound" : "var"}()`;
      } else {
        // Check for member name collision mangling (SENSOR SENSOR → SENSOR SENSOR_)
        const memberMangled = this.memberMangledNames.get(nameUpper);
        if (memberMangled) {
          result = memberMangled;
        } else {
          result = this.resolveVariableBaseName(expr.name);
        }
      }
    }

    // Bare enum member: Stopped → Irrigation_State::Stopped
    // Only qualify if the name is NOT a declared variable in the current scope
    // (a local variable named RED should not be rewritten as Color::RED), nor
    // the result variable of a function, method or property of that name.
    const enumEntry = this.enumMemberToType.get(nameUpper);
    if (
      enumEntry?.typeName &&
      nameUpper !== this.currentFunctionName?.toUpperCase() &&
      !this.isVariableInScope(nameUpper) &&
      expr.fieldAccess.length === 0 &&
      (!expr.accessChain || expr.accessChain.length === 0)
    ) {
      return `${enumEntry.typeName}::${expr.name}`;
    }

    // Enum qualified access: TrafficState.RED → TrafficState::RED
    if (this.enumTypeMembers.has(nameUpper)) {
      if (
        expr.accessChain &&
        expr.accessChain.length === 1 &&
        expr.accessChain[0]!.kind === "field"
      ) {
        return `${expr.name}::${expr.accessChain[0]!.name}`;
      }
      if (expr.fieldAccess.length === 1) {
        return `${expr.name}::${expr.fieldAccess[0]}`;
      }
    }

    return this.renderAccessTail(result, expr, nameUpper);
  }

  /** C++ value type of an external instance path's leaf, as passed to `external_read` / `external_write`. */
  private instancePathLeafCpp(ref: InstancePathRef): string {
    const leaf = ref.leaf;
    if (leaf === undefined) {
      throw new Error(
        `Internal error: instance path '${ref.path}' has no leaf type.`,
      );
    }
    return this.mapVarTypeToCpp(leaf.type, leaf.maxLength);
  }

  /**
   * Read of an instance path or of a global reached from an `instance_paths` POU: a host call in external mode, the
   * program instance's member through the configuration object or the configuration global's canonical value
   * otherwise. Undefined for a top-level global in the default mode, which compiles as any other variable. Throws in
   * external mode for an access the analyzer gave no id, which has no storage in this unit.
   */
  private generateInstancePathRead(
    expr: VariableExpression,
    ref: InstancePathRef,
  ): string | undefined {
    if (ref.id < 0 && this.externalInstancePaths) {
      throw new Error(
        `Internal error: '${ref.path}' has no external id with externalInstancePaths.`,
      );
    }
    if (ref.id >= 0) {
      const read = `strucpp::external_read<${this.instancePathLeafCpp(ref)}>(${ref.id})`;
      return ref.bit === undefined
        ? read
        : `((static_cast<uint64_t>(${read}) >> ${ref.bit}) & 1)`;
    }
    const tail = (expr.accessChain ?? []).slice(ref.consumed);
    const rootTypeName = ref.rootType.name;
    if (ref.kind === "instance" && ref.instance !== undefined) {
      const member = this.needsFieldMangling(
        ref.variable,
        rootTypeName,
        ref.programType,
      )
        ? `${ref.variable}_`
        : ref.variable;
      const base = `::${CONFIG_GLOBAL_NAME}.${ref.instance}.${member}`;
      return this.generateAccessChain(
        base,
        tail,
        ref.variable,
        undefined,
        rootTypeName,
      );
    }
    if (ref.globalScope === "configuration") {
      if (ref.byReference === true)
        return this.generateAccessChain(
          `${ref.variable}.value`,
          tail,
          ref.variable,
          undefined,
          rootTypeName,
        );
      if (tail.length === 0 && isScalarGlobal(ref.rootType))
        return `${ref.variable}.read()`;
      const inner = this.generateAccessChain(
        "(*__glk)",
        tail,
        ref.variable,
        undefined,
        rootTypeName,
      );
      return `${ref.variable}.with_lock([&](auto* __glk){ return ${inner}; })`;
    }
    return undefined;
  }

  /**
   * Stores `source` (rendered C++) in a configuration global reached from an `instance_paths` POU in the default
   * mode, under the global's lock as VAR_EXTERNAL does: `write()` for a whole scalar, `with_lock` otherwise, with the
   * value computed before the lock is taken. False for any other target.
   */
  private emitConfigurationGlobalStore(
    target: Expression,
    source: string,
    indent: string,
  ): boolean {
    if (target.kind !== "VariableExpression") return false;
    const ref = target.instancePath;
    if (ref === undefined || ref.id >= 0) return false;
    if (ref.globalScope !== "configuration") return false;
    const tail = (target.accessChain ?? []).slice(ref.consumed);
    const name = ref.variable;
    const typeName = ref.rootType.name;
    if (tail.length === 0 && isScalarGlobal(ref.rootType)) {
      this.emit(`${indent}${name}.write(${source});`);
      return true;
    }
    const tmp = `__gwv_${this.tempVarCounter++}`;
    this.emit(`${indent}auto ${tmp} = ${source};`);
    const last = tail[tail.length - 1];
    if (last?.kind === "field" && /^\d+$/.test(last.name)) {
      const lv = this.generateAccessChain(
        "(*__glk)",
        tail.slice(0, -1),
        name,
        undefined,
        typeName,
      );
      this.emit(
        `${indent}${name}.with_lock([&](auto* __glk){ ${lv} = (${lv} & ~(1ULL << ${last.name})) | ((${tmp} ? 1ULL : 0ULL) << ${last.name}); });`,
      );
      return true;
    }
    const lv = this.generateAccessChain(
      "(*__glk)",
      tail,
      name,
      undefined,
      typeName,
    );
    this.emit(
      `${indent}${name}.with_lock([&](auto* __glk){ ${lv} = ${tmp}; });`,
    );
    return true;
  }

  /** `strucpp::external_write` of an instance path or global; a bit write reads, merges and writes the whole value. */
  private emitInstancePathWrite(
    ref: InstancePathRef,
    valueExpr: Expression,
    indent: string,
  ): void {
    const cppType = this.instancePathLeafCpp(ref);
    const leafType = ref.leaf?.type ?? "";
    if (ref.bit === undefined) {
      const value = this.generateRealOperand(valueExpr, leafType);
      this.emit(
        `${indent}strucpp::external_write<${cppType}>(${ref.id}, ${value});`,
      );
      return;
    }
    const value = this.generateExpression(valueExpr);
    const raw = this.typeCodeGen.mapTypeToCpp(leafType);
    const current = `static_cast<uint64_t>(strucpp::external_read<${cppType}>(${ref.id}))`;
    this.emit(
      `${indent}strucpp::external_write<${cppType}>(${ref.id}, static_cast<${raw}>((${current} & ~(1ULL << ${ref.bit})) | ((${value} ? 1ULL : 0ULL) << ${ref.bit})));`,
    );
  }

  /** An index; an enumeration's value as its integer (CODESYS). */
  private indexText(
    e: Expression,
    indexCode: (e: Expression) => string,
  ): string {
    return e.resolvedType?.typeKind === "enum"
      ? `strucpp::iec_enum_int(${indexCode(e)})`
      : indexCode(e);
  }

  /**
   * Render an expression's access chain (subscripts / field access / bit access /
   * dereference) onto a given base string. Factored out of
   * generateVariableExpression so the same access logic can be rendered onto a
   * different base — e.g. `(*p)` inside a composite shared-global `with_lock`
   * lambda.
   */
  private renderAccessTail(
    base: string,
    expr: VariableExpression,
    nameUpper: string,
    indexCode: (e: Expression) => string = (e) => this.generateExpression(e),
  ): string {
    // A member or element of what a REFERENCE TO variable refers to: the
    // reference is implicit (CODESYS "Data Type: REFERENCE TO"), so the
    // access is on its target.
    let result =
      this.hasAccessTail(expr) &&
      this.currentScopeVarRefKinds.get(nameUpper) === "reference_to"
        ? `${base}.target()`
        : base;

    // Use ordered access chain when available (preserves interleaving)
    if (expr.accessChain && expr.accessChain.length > 0) {
      return this.generateAccessChain(
        result,
        expr.accessChain,
        nameUpper,
        indexCode,
      );
    }

    // Legacy path: flat subscripts/fieldAccess/dereference (no interleaving)
    // Subscripts (array access). Use the bounds-checked .at() accessor (1D and
    // 2D+) so an out-of-range index raises a clean fault — throw on exception
    // targets (caught by the runtime, stops the faulting task), or
    // iec_runtime_fault(ArrayBounds) on -fno-exceptions MCU targets — instead of
    // the unchecked operator[]/operator() that silently corrupts memory.
    if (expr.subscripts.length > 1) {
      const args = expr.subscripts.map((e) => this.indexText(e, indexCode));
      result += `.at(${args.join(", ")})`;
    } else {
      for (const sub of expr.subscripts) {
        result += `.at(${this.indexText(sub, indexCode)})`;
      }
    }

    // Field access (struct members) — detect property reads and bit access on last field
    if (expr.fieldAccess.length > 0) {
      let currentType = this.rootTypeOf(nameUpper);
      // Subscripted, the fields belong to the ELEMENT: an FB element's member
      // renamed for a method of its block (`ISOPEN_`) is found through it.
      if (expr.subscripts.length > 0 && currentType !== undefined) {
        const element = [
          { kind: "subscript" as const, indices: expr.subscripts },
        ];
        if (this.chainNamesByReference(currentType, nameUpper, element))
          result += ".target()";
        currentType = this.elementTypeName(
          currentType,
          undefined,
          nameUpper,
          element,
        );
      }
      for (let i = 0; i < expr.fieldAccess.length; i++) {
        const field = expr.fieldAccess[i]!;
        const isLast = i === expr.fieldAccess.length - 1;
        const inReference =
          !isLast && this.isReferenceToMember(currentType, field);
        // Partial access: `.0`/`.%X0` for a bit, `.%B1`, `.%W0`, `.%D1` for a
        // wider part. Shifted by the part's width, so index 0 is the least
        // significant.
        const part = parsePartialAccess(field);
        if (part) {
          result = this.partialAccessRead(result, part);
          continue;
        }
        const prop = this.propertyRead(currentType, field);
        if (prop) {
          result += `${this.memberSeparator(currentType)}${prop.code}`;
          currentType = prop.type;
          continue;
        }
        // Check if this field needs mangling (name == type or interface method in parent)
        const fieldType = this.resolveMemberType(currentType, field);
        const fieldCppName = this.needsFieldMangling(
          field,
          fieldType,
          currentType,
        )
          ? `${field}_`
          : field;
        result += `.${fieldCppName}`;
        if (inReference) result += ".target()";
        if (!isLast) {
          currentType = fieldType;
        }
      }
    }

    // Dereference (^ operator → pointer dereference)
    if (expr.isDereference) {
      result = `(*${result})`;
    }

    return result;
  }

  /**
   * Generate C++ code from an ordered access chain.
   * Handles correct interleaving of field accesses, subscripts, and dereferences.
   *
   * Key rules:
   * - field after subscript: use -> (because Array operator[] returns IECVar<T>&)
   * - field after field: use .
   * - field after dereference: use .
   * - subscript of 1 index: use [idx]
   * - subscript of 2+ indices: use (idx1, idx2) (multidim Array)
   * - dereference: wrap in (*...)
   */
  private generateAccessChain(
    base: string,
    chain: AccessStep[],
    baseNameUpper: string,
    indexCode: (e: Expression) => string = (e) => this.generateExpression(e),
    rootType?: string,
  ): string {
    let result = base;
    let currentType = rootType ?? this.rootTypeOf(baseNameUpper);
    let inReference = false;

    for (let i = 0; i < chain.length; i++) {
      const step = chain[i]!;
      // a member or element of what a REFERENCE TO on the way names
      if (inReference) result += ".target()";
      inReference =
        i < chain.length - 1 &&
        this.chainNamesByReference(
          rootType,
          baseNameUpper,
          chain.slice(0, i + 1),
        );

      switch (step.kind) {
        case "field": {
          // Partial access — see partialAccessRead.
          const part = parsePartialAccess(step.name);
          if (part) {
            result = this.partialAccessRead(result, part);
            continue;
          }
          // A property is read through its getter; a member or element after it is that of the value it gives
          const prop = this.propertyRead(currentType, step.name);
          if (prop) {
            result += `${this.memberSeparator(currentType)}${prop.code}`;
            currentType = prop.type;
            break;
          }
          const fieldType = this.resolveMemberType(currentType, step.name);
          const fieldCppName = this.needsFieldMangling(
            step.name,
            fieldType,
            currentType,
          )
            ? `${step.name}_`
            : step.name;
          // Array elements store T directly — always use . for field access
          result += `.${fieldCppName}`;
          currentType = fieldType;
          break;
        }
        case "subscript": {
          // Bounds-checked .at() (not operator[]/operator()): an out-of-range
          // IEC array index raises a clean fault — `throw` on exception targets
          // (the runtime v4 dispatcher catches it and stops just the faulting
          // task) and iec_runtime_fault(IecFault::ArrayBounds) on -fno-exceptions
          // MCU targets. operator[] stays unchecked+constexpr for the debug-table
          // generator's &arr[i] address-of expressions; POU bodies use .at().
          if (step.indices.length > 1) {
            const args = step.indices.map((e) => this.indexText(e, indexCode));
            result += `.at(${args.join(", ")})`;
          } else if (step.indices.length === 1) {
            result += `.at(${this.indexText(step.indices[0]!, indexCode)})`;
          }
          // A field after the subscript belongs to the element's type (an FB
          // element's output renamed for a method of its block, `ISOPEN_`).
          if (currentType !== undefined) {
            currentType = this.elementTypeName(
              currentType,
              rootType,
              baseNameUpper,
              chain.slice(0, i + 1),
            );
          }
          break;
        }
        case "dereference": {
          result = `(*${result})`;
          break;
        }
      }
    }

    return result;
  }

  /**
   * Operator mapping from ST to C++.
   */
  private static readonly BINARY_OP_MAP: Record<string, string> = {
    "+": "+",
    "-": "-",
    "*": "*",
    "/": "/",
    MOD: "%",
    AND: "&",
    OR: "|",
    XOR: "^",
    "=": "==",
    "<>": "!=",
    "<": "<",
    ">": ">",
    "<=": "<=",
    ">=": ">=",
  };

  /**
   * The runtime function for a DT → TOD or DT → DATE conversion
   * (IEC 61131-3 table 22: DT_TO_TOD, DT_TO_DATE and their LDT / long-name
   * forms), or undefined for any other pair.
   *
   * A DT is nanoseconds since 1970, a TOD nanoseconds since midnight and a
   * DATE a day count, so these are not casts: the value has to be split.
   * The plain TO_TOD / TO_DATE cast returned the whole DT.
   */
  private static dateTimeSplitFn(
    fromUpper: string,
    toUpper: string,
  ): string | undefined {
    const dt = ["DT", "DATE_AND_TIME", "LDT", "LDATE_AND_TIME"];
    const tod = ["TOD", "TIME_OF_DAY", "LTOD", "LTIME_OF_DAY"];
    if (!dt.includes(fromUpper)) return undefined;
    if (tod.includes(toUpper)) return "TOD_OF_DT";
    if (toUpper === "DATE" || toUpper === "LDATE") return "DATE_OF_DT";
    return undefined;
  }

  private static readonly ARITHMETIC_OPS: ReadonlySet<string> = new Set([
    "+",
    "-",
    "*",
    "/",
    "**",
  ]);

  /** REAL while REAL arithmetic is written (generateRealOperand). */
  private realArithmetic: string | undefined;

  private static readonly SHORT_CIRCUIT: Record<string, string> = {
    AND_THEN: "&&",
    OR_ELSE: "||",
  };

  private static readonly COMPARISON_OPS: ReadonlySet<string> = new Set([
    "=",
    "<>",
    "<",
    ">",
    "<=",
    ">=",
  ]);

  /**
   * Generate C++ for a binary expression.
   *
   * `DATE - DATE` is emitted in nanoseconds, since DATE is stored in days and TIME in nanoseconds.
   */
  private generateBinaryExpression(expr: BinaryExpression): string {
    if (CodeGenerator.SHORT_CIRCUIT[expr.operator])
      return this.shortCircuitCpp(expr);
    const outer = CodeGenerator.ARITHMETIC_OPS.has(expr.operator)
      ? this.realArithmetic
      : undefined;
    const left =
      this.charLiteralOperand(expr.left, expr.right) ??
      this.generateRealOperand(
        expr.left,
        this.realLiteralContext(expr.right) ?? outer,
      );
    const right =
      this.charLiteralOperand(expr.right, expr.left) ??
      this.generateRealOperand(
        expr.right,
        this.realLiteralContext(expr.left) ?? outer,
      );

    if (expr.operator === "**") return this.powerCpp(expr, left, right);

    const cppOp = CodeGenerator.BINARY_OP_MAP[expr.operator] ?? expr.operator;

    const textCompare = this.stringComparison(expr, left, right, cppOp);
    if (textCompare !== undefined) return textCompare;

    const dates = this.dateArithmetic(expr, left, right);
    if (dates !== undefined) return dates;

    // IEC 61131-3 AND/OR/XOR are always bitwise. C++ bitwise & | ^ have
    // higher precedence than comparison operators (== != < >), unlike ST
    // where AND/OR have lower precedence. Parenthesize operands to preserve
    // the correct evaluation order.
    if (
      expr.operator === "AND" ||
      expr.operator === "OR" ||
      expr.operator === "XOR"
    ) {
      // BOOL AND BOOL is BOOL. In C++ `bool & bool` promotes to int, which a
      // template such as NOT, SEL or MAX then deduces as INT and rejects
      // (`NOT(a > 0.0 AND b > 0.0)`), so a BOOL result is kept a bool.
      if (this.inferExprType(expr) === "BOOL") {
        return `static_cast<bool>((${left}) ${cppOp} (${right}))`;
      }
      return `(${left}) ${cppOp} (${right})`;
    }

    // An integer division by zero is an error (IEC 61131-3 Table 71 note a)
    // and MOD by zero is 0; C++'s own / and % are undefined there (SIGFPE).
    if (expr.operator === "/")
      return `::strucpp::iec_divide(${left}, ${right})`;
    if (expr.operator === "MOD") {
      return `::strucpp::iec_modulo(${left}, ${right})`;
    }

    return `${left} ${cppOp} ${right}`;
  }

  /**
   * C++ for AND_THEN and OR_ELSE. Under a global's lock the right side may have a part evaluated before the lock
   * (lockCtx.hoist), which would then always run: the whole expression goes before the lock instead.
   */
  private shortCircuitCpp(expr: BinaryExpression): string {
    const render = (): string => {
      const side = (e: Expression): string =>
        `static_cast<bool>(${this.generateSequencedExpression(e)})`;
      return `(${side(expr.left)} ${CodeGenerator.SHORT_CIRCUIT[expr.operator]} ${side(expr.right)})`;
    };
    const ctx = this.lockCtx;
    if (!ctx) return render();
    let hoisted = false;
    this.lockCtx = {
      rootUpper: ctx.rootUpper,
      hoist: (): string => {
        hoisted = true;
        return "";
      },
    };
    let code: string;
    try {
      code = render();
    } finally {
      this.lockCtx = ctx;
    }
    return hoisted ? this.hoistOutOfLock(render) : code;
  }

  /**
   * MUX and MAX/MIN inputs of one IEC type cast to it when one of them is a computed expression: C++ promotes integer
   * arithmetic to `int`, which breaks the single-type deduction of the runtime templates. Mixed types keep the
   * runtime's common-type overloads.
   */
  private castSelectionInputs(
    args: string[],
    ordered: readonly Argument[],
    name: string,
  ): void {
    const upper = name.toUpperCase();
    if (upper !== "MUX" && upper !== "MAX" && upper !== "MIN") return;
    const first = upper === "MUX" ? 1 : 0;
    const inputs = ordered.slice(first);
    const computed = inputs.some(
      (a) =>
        a.value.kind !== "VariableExpression" &&
        a.value.kind !== "LiteralExpression",
    );
    if (!computed) return;
    const types = inputs.map((a) => this.inferExprType(a.value)?.toUpperCase());
    const type = types[0];
    if (
      type === undefined ||
      getTypeCategory(type) === undefined ||
      types.some((t) => t !== type)
    ) {
      return;
    }
    for (let i = first; i < ordered.length; i++) {
      args[i] = `static_cast<IEC_${type}>(${args[i]!})`;
    }
  }

  /**
   * C++ for DATE ± TIME and DATE - DATE, or undefined. A DATE counts days and
   * a duration nanoseconds, unlike DT and TOD, which count nanoseconds too.
   */
  private dateArithmetic(
    expr: BinaryExpression,
    left: string,
    right: string,
  ): string | undefined {
    if (expr.operator !== "+" && expr.operator !== "-") return undefined;
    const isDate = (e: Expression): boolean =>
      /^L?DATE$/i.test(this.inferExprType(e) ?? "");
    const l = isDate(expr.left);
    const r = isDate(expr.right);
    if (!l && !r) return undefined;
    const ns = (date: boolean, cpp: string): string =>
      date ? `DATE_TO_NS(${cpp})` : `(${cpp})`;
    const result = `${ns(l, left)} ${expr.operator} ${ns(r, right)}`;
    return l && r ? `(${result})` : `iec_unwrap(DATE_FROM_NS(${result}))`;
  }

  /**
   * C++ for `left ** right`. A REAL or LREAL result goes through EXPT with
   * both operands of that type, so REAL computes in single precision exactly
   * like EXPT (IEC 61131-3 Ed.3 6.6.2.5.4: `**` is EXPT); other results keep
   * a double `pow`.
   */
  private powerCpp(
    expr: BinaryExpression,
    left: string,
    right: string,
  ): string {
    const result = this.isOpenReal(expr)
      ? (this.realArithmetic ?? "LREAL")
      : this.inferExprType(expr)?.toUpperCase();
    if (result === "REAL" || result === "LREAL") {
      const t = result === "REAL" ? "REAL_t" : "LREAL_t";
      return `EXPT(static_cast<${t}>(${left}), static_cast<${t}>(${right}))`;
    }
    return `std::pow(static_cast<double>(${left}), static_cast<double>(${right}))`;
  }

  /**
   * An untyped real literal (`1.5`, not `LREAL#1.5`) takes the type of its
   * context (IEC 61131-3 Ed.3 6.3.2: a literal without a type prefix is typed
   * by its use): in a REAL context it is emitted as a float (`1.5f`), so REAL
   * arithmetic stays in single precision, which REAL is (Table 10: 32 bits)
   * and a microcontroller without double-precision hardware needs;
   * otherwise as a double.
   */
  private generateRealOperand(
    expr: Expression,
    contextType: string | undefined,
  ): string {
    const generated = this.inRealArithmetic(expr, contextType, () =>
      this.generateExpression(expr),
    );
    if (contextType?.toUpperCase() !== "REAL") return generated;
    if (
      this.isUntypedRealLiteral(expr) &&
      /^[-+]?[\d.eE+-]+$/.test(generated)
    ) {
      return `${generated}f`;
    }
    if (
      expr.kind === "UnaryExpression" &&
      expr.operator === "-" &&
      this.isUntypedRealLiteral(expr.operand)
    ) {
      const inner = this.generateExpression(expr.operand);
      if (/^[\d.eE+-]+$/.test(inner)) return `-${inner}f`;
    }
    return generated;
  }

  /**
   * `generate()` with realArithmetic set to REAL when `expr` is arithmetic in
   * a REAL context: REAL arithmetic is REAL down to two untyped literals that
   * meet in it (`R := 3.0E38 + 3.0E38 - 3.0E38` overflows as the REAL it is).
   */
  private inRealArithmetic(
    expr: Expression,
    contextType: string | undefined,
    generate: () => string,
  ): string {
    const arithmetic = (e: Expression): boolean =>
      (e.kind === "BinaryExpression" &&
        CodeGenerator.ARITHMETIC_OPS.has(e.operator)) ||
      (e.kind === "ParenthesizedExpression" && arithmetic(e.expression)) ||
      (e.kind === "UnaryExpression" &&
        e.operator === "-" &&
        arithmetic(e.operand));
    const saved = this.realArithmetic;
    this.realArithmetic =
      contextType?.toUpperCase() === "REAL" && arithmetic(expr)
        ? "REAL"
        : undefined;
    try {
      return generate();
    } finally {
      this.realArithmetic = saved;
    }
  }

  private isUntypedRealLiteral(expr: Expression): boolean {
    return (
      expr.kind === "LiteralExpression" &&
      expr.literalType === "REAL" &&
      !expr.rawValue.includes("#")
    );
  }

  /** Type an operand gives an untyped real literal next to it; none when it is one itself. */
  private realLiteralContext(expr: Expression): string | undefined {
    if (this.isUntypedRealLiteral(expr)) return undefined;
    if (
      expr.kind === "UnaryExpression" &&
      this.isUntypedRealLiteral(expr.operand)
    ) {
      return undefined;
    }
    // an integer variable has no say in REAL or LREAL: `way - d * 0.1` is an LREAL's, `r - d * 0.1` a REAL's
    const type = this.inferExprType(expr);
    return this.isOpenReal(expr) || isIntegerName(type) ? undefined : type;
  }

  /** Arithmetic of untyped real literals and integers: a REAL where one is wanted, else an LREAL as its literals. */
  private isOpenReal(expr: Expression): boolean {
    if (expr.kind === "ParenthesizedExpression")
      return this.isOpenReal(expr.expression);
    if (expr.kind === "UnaryExpression")
      return expr.operator === "-" && this.isOpenReal(expr.operand);
    if (
      expr.kind !== "BinaryExpression" ||
      !CodeGenerator.ARITHMETIC_OPS.has(expr.operator)
    )
      return this.isUntypedRealLiteral(expr);
    const l = this.isOpenReal(expr.left),
      r = this.isOpenReal(expr.right);
    return (
      (l || r) &&
      (l || isIntegerName(this.inferExprType(expr.left))) &&
      (r || isIntegerName(this.inferExprType(expr.right)))
    );
  }

  /**
   * A comparison of character strings (IEC 61131-3 Table 29), or undefined.
   *
   * The runtime orders a string variable only against another, and C++
   * compares two literals as addresses, so ordering in any form, and = / <>
   * between two literals, go through `iec_compare_text` (`iec_compare_wtext`).
   */
  private stringComparison(
    expr: BinaryExpression,
    left: string,
    right: string,
    cppOp: string,
  ): string | undefined {
    const ordering = ["<", "<=", ">", ">="].includes(expr.operator);
    const equality = expr.operator === "=" || expr.operator === "<>";
    if (!ordering && !equality) return undefined;
    const kind = (e: Expression): "STRING" | "WSTRING" | undefined => {
      const t = this.inferExprType(e)?.toUpperCase() ?? "";
      if (
        t === "STRING" ||
        t.startsWith("STRING[") ||
        t.startsWith("STRING(")
      ) {
        return "STRING";
      }
      if (
        t === "WSTRING" ||
        t.startsWith("WSTRING[") ||
        t.startsWith("WSTRING(")
      ) {
        return "WSTRING";
      }
      return undefined;
    };
    const k = kind(expr.left);
    if (k === undefined || kind(expr.right) !== k) return undefined;
    const literal = (e: Expression) =>
      e.kind === "LiteralExpression" &&
      (e.literalType === "STRING" || e.literalType === "WSTRING");
    if (equality && !(literal(expr.left) && literal(expr.right))) {
      return undefined;
    }
    const fn = k === "STRING" ? "iec_compare_text" : "iec_compare_wtext";
    return `(strucpp::${fn}(${left}, ${right}) ${cppOp} 0)`;
  }

  /**
   * Generate C++ for a unary expression.
   */
  private generateUnaryExpression(expr: UnaryExpression): string {
    const operand = this.generateExpression(expr.operand);

    switch (expr.operator) {
      case "NOT": {
        // NOT on non-BOOL ANY_BIT types must use bitwise complement (~)
        const opType = this.inferExprType(expr.operand);
        if (opType) {
          const cat = getTypeCategory(opType.toUpperCase());
          if (cat === "BIT" && opType.toUpperCase() !== "BOOL") {
            return `~${operand}`;
          }
        }
        return `!${operand}`;
      }
      case "-":
        return `-${operand}`;
      case "+":
        return `+${operand}`;
    }
  }

  /**
   * Generate C++ for a method call expression (chained method calls).
   * e.g., fb.method1(args).method2(args) → fb.method1(args).method2(args)
   */
  /**
   * Arguments for a method call, with a descriptor built for any parameter
   * declared generic.
   *
   * Shared because a method call arrives as either a `MethodCallExpression`
   * or a `FunctionCallExpression` whose name carries the dot (`inst.Method`),
   * which is what `x := inst.Method(y)` produces.
   */
  private generateCallArguments(
    ownerType: string | undefined,
    methodName: string,
    args: ReadonlyArray<{ name?: string; value: Expression }>,
  ): string[] {
    const { order, generics } = this.methodInputs(ownerType, methodName);

    const params = this.methodCallParams(ownerType, methodName);
    let positional = 0;
    return this.methodCallPlan(ownerType, methodName, args).map((entry) => {
      if (entry.arg === undefined) return entry.code!;
      const arg = entry.arg;
      const slot = arg.name?.toUpperCase() ?? entry.slot;
      const param =
        slot !== undefined
          ? params?.find((p) => p.name === slot)
          : params?.[positional];
      const paramName = slot ?? order[positional];
      if (!arg.name && entry.slot === undefined) positional++;
      if (paramName && generics.has(paramName.toUpperCase())) {
        const descriptor = this.generateAnyDescriptor(arg.value);
        if (descriptor) return descriptor;
      }
      // A REFERENCE TO parameter is bound to the argument (CODESYS "Data
      // Type: REFERENCE TO").
      const bound = this.referenceInputArgument(param, arg.value);
      if (bound !== undefined) return bound;
      const code = this.byRefStringArg(
        param,
        this.dereferenceArgument(
          param?.kind,
          param?.type,
          arg.value,
          this.generateExpression(arg.value),
        ),
      );
      if (param?.kind === "VAR_INPUT" && this.lightInputs(methodName)) {
        // A STRING goes as its text; an elementary value converts to the
        // payload parameter by itself (IECVar's conversion to its value).
        const passing = this.methodInputPassing(param.type);
        if (passing?.kind === "string") return `strucpp::str_arg(${code})`;
        return code;
      }
      if (
        param?.kind === "VAR_OUTPUT" &&
        !VLA_TYPE_NAME.test(param.type.name)
      ) {
        const cppType = this.mapTypeRefToCpp(this.toParamTypeRef(param.type));
        return `strucpp::out_ptr<${cppType}>(${code})`;
      }
      return code;
    });
  }

  /**
   * The argument for a by-reference STRING/WSTRING parameter, wrapped so an
   * actual of any length binds: `strucpp::by_ref` is the actual itself when
   * its type is the parameter's, else a copy assigned back after the call.
   */
  /** A function's VAR_OUTPUT argument: the bound variable's address (the
   *  parameter is a pointer, NULL when omitted); a VAR_INPUT's in the form
   *  it crosses the call. Anything else as it is. */
  private outputArgument(
    param: CallParam | undefined,
    code: string,
    negated = false,
  ): string {
    if (param?.kind === "VAR_INPUT") {
      // A function's STRING input goes as its text (methodInputPassing); an
      // elementary value converts to the payload parameter by itself.
      return this.methodInputPassing(param.type)?.kind === "string"
        ? `strucpp::str_arg(${code})`
        : code;
    }
    if (param?.kind !== "VAR_OUTPUT") return code;
    // An ARRAY [*] output: the view made from the caller's array.
    if (VLA_TYPE_NAME.test(param.type.name)) return code;
    const cppType = this.mapTypeRefToCpp(this.toParamTypeRef(param.type));
    // NOT o => v: the callee writes a copy, stored negated into v after the call.
    if (negated) return `strucpp::neg_out<${cppType}>(${code})`;
    return `strucpp::out_ptr<${cppType}>(${code})`;
  }

  private byRefStringArg(param: CallParam | undefined, code: string): string {
    if (
      param === undefined ||
      (param.kind !== "VAR_IN_OUT" && param.kind !== "VAR_OUTPUT") ||
      param.type.arrayDimensions !== undefined ||
      (param.type.referenceKind !== undefined &&
        param.type.referenceKind !== "none")
    ) {
      return code;
    }
    const upper = param.type.name.toUpperCase();
    if (param.constant === true) {
      // VAR_IN_OUT CONSTANT: the actual as it is when it is of the
      // parameter's own type, else a copy of it (a literal, a constant, a
      // string of another length) that lives until the end of the call's
      // full expression; nothing is written back.
      const cppType = this.mapTypeRefToCpp(
        upper === "STRING" || upper === "WSTRING"
          ? this.toParamTypeRef(param.type)
          : param.type,
      );
      return `strucpp::by_cref<${cppType}>(${code})`;
    }
    if (upper !== "STRING" && upper !== "WSTRING") return code;
    const cppType = this.mapTypeRefToCpp(this.toParamTypeRef(param.type));
    // An in-out refuses a longer string, which a copy would cut short; an
    // output is assigned to its variable (truncated, as an assignment is).
    return param.kind === "VAR_IN_OUT"
      ? `strucpp::by_ref_inout<${cppType}>(${code})`
      : `strucpp::by_ref<${cppType}>(${code})`;
  }

  /** A function's parameters in declared order (a project function's, else a
   *  library function's from its manifest), or undefined if unknown. */
  private functionCallParams(nameUpper: string): CallParam[] | undefined {
    const decl = this.ast?.functions.find(
      (f) => f.name.toUpperCase() === nameUpper,
    );
    if (decl) {
      const params: CallParam[] = [];
      for (const block of decl.varBlocks) {
        const kind = block.blockType;
        if (
          kind !== "VAR_INPUT" &&
          kind !== "VAR_IN_OUT" &&
          kind !== "VAR_OUTPUT"
        ) {
          continue;
        }
        for (const d of block.declarations) {
          for (const name of d.names) {
            params.push({
              name: name.toUpperCase(),
              kind,
              type: d.type,
              ...(kind === "VAR_IN_OUT" && block.isConstant
                ? { constant: true }
                : {}),
            });
          }
        }
      }
      return params;
    }
    const library = this.libraryFunctionParams.get(nameUpper);
    return library?.map((p) => ({
      name: p.name.toUpperCase(),
      kind:
        p.direction === "output"
          ? "VAR_OUTPUT"
          : p.direction === "inout"
            ? "VAR_IN_OUT"
            : "VAR_INPUT",
      type: libraryParamTypeRef(p),
      ...(p.direction === "inout" && p.readOnly === true
        ? { constant: true }
        : {}),
    }));
  }

  /** A method's parameters in declared order, or undefined if unknown. */
  private methodCallParams(
    ownerType: string | undefined,
    methodName: string,
  ): CallParam[] | undefined {
    const decl = this.findMethodDecl(ownerType, methodName);
    if (!decl) return undefined;
    const params: CallParam[] = [];
    for (const block of decl.varBlocks ?? []) {
      const kind = block.blockType;
      if (
        kind !== "VAR_INPUT" &&
        kind !== "VAR_IN_OUT" &&
        kind !== "VAR_OUTPUT"
      ) {
        continue;
      }
      for (const d of block.declarations) {
        for (const name of d.names) {
          params.push({
            name: name.toUpperCase(),
            kind,
            type: d.type,
            ...(kind === "VAR_IN_OUT" && block.isConstant
              ? { constant: true }
              : {}),
          });
        }
      }
    }
    return params;
  }

  /**
   * The arguments of a formal method call in the method's declared order
   * (IEC 61131-3 6.6.1.4.2, which methods follow): each named argument in its
   * parameter's place, an omitted input as its declared initial value (else
   * its type's default), an omitted output as none. A call that omits an
   * in-out is taken as written. Entries are the call's own argument, or
   * the C++ of a default.
   */
  private methodCallPlan<A extends { name?: string; value: Expression }>(
    ownerType: string | undefined,
    methodName: string,
    args: ReadonlyArray<A>,
  ): Array<{ arg?: A; code?: string; slot?: string }> {
    const asWritten = args.map((arg) => ({ arg }));
    const decl = this.findMethodDecl(ownerType, methodName);
    if (!decl) return asWritten;
    // A positional call that gives every parameter is taken as written; a
    // call with no arguments omits them all (IEC 61131-3 6.6.1.4.2).
    if (
      !args.some((a) => a.name !== undefined) &&
      args.length >= (this.methodCallParams(ownerType, methodName)?.length ?? 0)
    ) {
      return asWritten;
    }
    // Positional arguments before named ones (CODESYS `m.Split(8, Half =>
    // h)`) fill the parameters no name claims, in declaration order.
    const claimed = new Set(
      args
        .filter((a) => a.name !== undefined)
        .map((a) => a.name!.toUpperCase()),
    );
    const positional = args.filter((a) => a.name === undefined);
    let nextPositional = 0;
    const plan: Array<{ arg?: A; code?: string; slot?: string }> = [];
    for (const block of decl.varBlocks ?? []) {
      const kind = block.blockType;
      if (
        kind !== "VAR_INPUT" &&
        kind !== "VAR_IN_OUT" &&
        kind !== "VAR_OUTPUT"
      ) {
        continue;
      }
      for (const d of block.declarations) {
        for (const name of d.names) {
          const named = args.find(
            (a) =>
              a.name !== undefined &&
              a.name.toUpperCase() === name.toUpperCase(),
          );
          const arg =
            named ??
            (!claimed.has(name.toUpperCase()) &&
            nextPositional < positional.length
              ? positional[nextPositional++]
              : undefined);
          if (arg) {
            plan.push({ arg, slot: name.toUpperCase() });
          } else if (kind === "VAR_INPUT") {
            const passing = this.lightInputs(methodName)
              ? this.methodInputPassing(d.type)
              : undefined;
            const cppType =
              passing?.kind === "payload"
                ? passing.param
                : this.mapTypeRefToCpp(d.type);
            let code = d.initialValue
              ? this.generateInitializer(d.initialValue, cppType, d.type.name)
              : `${cppType}{}`;
            if (passing?.kind === "string") {
              // the declared initial value as the text the method copies
              code = d.initialValue
                ? `strucpp::str_arg(${this.generateInitializer(d.initialValue, this.mapTypeRefToCpp(d.type), d.type.name)})`
                : `""`;
            }
            plan.push({ code });
          } else if (kind === "VAR_OUTPUT") {
            // An omitted output: NULL, the method writes a slot of its own.
            plan.push({ code: "nullptr" });
          } else {
            return asWritten;
          }
        }
      }
    }
    return plan.length >= args.length ? plan : asWritten;
  }

  private generateMethodCallExpression(expr: MethodCallExpression): string {
    // ST code never runs under a global's lock: evaluate it before the lock.
    if (this.lockCtx) {
      return this.hoistOutOfLock(() => this.generateMethodCallExpression(expr));
    }
    // Try type-specific resolution first (avoids collisions when two FBs share a method name)
    let resolvedName: string;
    const objectType = this.expressionTypeName(expr.object);
    if (expr.object.kind === "VariableExpression") {
      const varType = objectType;
      resolvedName = varType
        ? this.resolveMethodName(varType, expr.methodName)
        : this.resolveMethodNameGlobal(expr.methodName);
      // A method of a global FB instance runs under the instance's lock.
      const ref = this.isGlobalAccess(expr.object)
        ? this.globalRefOf(expr.object.name)
        : undefined;
      if (
        this.methodGlobalByRefArgs(objectType, expr.methodName, expr.arguments)
          .length > 0
      ) {
        return this.renderMethodCallHeld(
          ref
            ? expr.object
            : this.referencedInstance(
                expr.object,
                this.generateExpression(expr.object),
              ),
          ref ? this.accessType(expr.object) : objectType,
          resolvedName,
          expr.arguments,
          objectType !== undefined && this.isInterfaceType(objectType)
            ? "->"
            : ".",
        );
      }
      if (ref) {
        return this.renderGlobalMethodCall(
          expr.object,
          ref,
          this.accessType(expr.object),
          resolvedName,
          expr.arguments,
        );
      }
    } else {
      resolvedName = this.resolveMethodNameGlobal(expr.methodName);
    }
    const obj = this.referencedInstance(
      expr.object,
      this.generateExpression(expr.object),
    );
    const args = this.generateCallArguments(
      objectType,
      expr.methodName,
      expr.arguments,
    ).join(", ");
    // Through an interface variable the call goes to the referenced instance;
    // a NULL reference is a runtime error (6.6.6.5.2), raised by `->`.
    const member =
      objectType !== undefined && this.isInterfaceType(objectType) ? "->" : ".";
    return `${obj}${member}${resolvedName}(${args})`;
  }

  // ===========================================================================
  // Implicit type widening / argument coercion helpers
  // ===========================================================================

  /**
   * Returns true when `source` can be implicitly widened to `target`.
   * Covers same-category widening (BYTE→DWORD), BIT→INT crossover (BYTE→INT),
   * and integer→REAL promotion.
   */
  private canImplicitWiden(source: string, target: string): boolean {
    return isImplicitlyConvertible(source, target);
  }

  /**
   * Lightweight type inference for an expression using the current scope's
   * variable type map. Returns the IEC type name (upper case) or undefined.
   */
  private inferExprType(expr: Expression): string | undefined {
    if (expr.kind !== "LiteralExpression" && this.isOpenReal(expr))
      return "LREAL";
    // Use pre-computed type from semantic analysis when available
    if (expr.resolvedType) {
      const name = typeNameUtil(expr.resolvedType);
      if (name) return name.toUpperCase();
    }
    // Fallback to ad-hoc inference for standalone codegen (tests without semantic analysis)
    switch (expr.kind) {
      case "VariableExpression": {
        // Walk `fieldAccess` so `FB_INSTANCE.OUTPUT` resolves to the
        // output's element type rather than the FB's type — without
        // this, type-driven literal casts (see `harmonizeStdFuncArgs`)
        // would synthesise `static_cast<IEC_<FB_TYPE>>(literal)`, and
        // `IEC_<FB_TYPE>` aliases don't exist (only types emit them).
        let type = this.currentScopeVarTypes.get(expr.name.toUpperCase());
        if (!type) return undefined;
        for (const field of expr.fieldAccess ?? []) {
          const next = this.resolveMemberType(type, field);
          if (!next) return undefined;
          type = next;
        }
        return type.toUpperCase();
      }
      case "LiteralExpression": {
        if (expr.typePrefix) return expr.typePrefix.toUpperCase();
        // Map literal types to IEC names
        switch (expr.literalType) {
          case "INT":
            return "INT";
          case "REAL":
            return "REAL";
          case "BOOL":
            return "BOOL";
          case "STRING":
            return "STRING";
          default:
            return undefined;
        }
      }
      case "UnaryExpression":
        return this.inferExprType(expr.operand);
      case "BinaryExpression": {
        if (
          CodeGenerator.COMPARISON_OPS.has(expr.operator) ||
          CodeGenerator.SHORT_CIRCUIT[expr.operator]
        )
          return "BOOL";
        // For bitwise/arithmetic ops, infer from operands
        const lt = this.inferExprType(expr.left);
        const rt = this.inferExprType(expr.right);
        // Prefer variable types over literal types
        if (lt && rt) {
          const lBits = getTypeBits(lt) ?? 0;
          const rBits = getTypeBits(rt) ?? 0;
          return rBits > lBits ? rt : lt;
        }
        return lt ?? rt;
      }
      case "FunctionCallExpression": {
        const fnUpper = expr.functionName.toUpperCase();
        // Check user-defined functions
        if (this.ast) {
          const funcDecl = this.ast.functions.find(
            (f) => f.name.toUpperCase() === fnUpper,
          );
          if (funcDecl) return funcDecl.returnType?.name.toUpperCase();
        }
        // Check conversion functions (INT_TO_REAL → REAL)
        const conv = this.stdRegistry.resolveConversion(fnUpper);
        if (conv) return conv.toType.toUpperCase();
        // Check std functions with specific return type
        const std = this.stdRegistry.lookup(fnUpper);
        if (std?.specificReturnType)
          return std.specificReturnType.toUpperCase();
        // For generic functions returning same type as first param, infer from first arg
        if (std?.returnMatchesFirstParam && expr.arguments.length > 0) {
          return this.inferExprType(expr.arguments[0]!.value);
        }
        return undefined;
      }
      case "MethodCallExpression": {
        // Resolve object type → find FB declaration → find method → return type
        if (expr.object.kind === "VariableExpression") {
          const objType = this.rootTypeOf(expr.object.name.toUpperCase());
          if (objType && this.ast) {
            const fb = this.ast.functionBlocks.find(
              (f) => f.name.toUpperCase() === objType.toUpperCase(),
            );
            if (fb) {
              const method = fb.methods.find(
                (m) => m.name.toUpperCase() === expr.methodName.toUpperCase(),
              );
              if (method?.returnType) {
                return method.returnType.name.toUpperCase();
              }
            }
          }
        }
        return undefined;
      }
      case "ParenthesizedExpression":
        return this.inferExprType(expr.expression);
      default:
        return undefined;
    }
  }

  /**
   * Extract ordered parameter types from a user-defined function declaration.
   * Returns undefined if function not found.
   */
  private getParamTypes(funcName: string): string[] | undefined {
    const varBlocks = this.functionVarBlocks(funcName.toUpperCase());
    if (!varBlocks) return undefined;
    const types: string[] = [];
    for (const block of varBlocks) {
      if (
        block.blockType === "VAR_INPUT" ||
        block.blockType === "VAR_IN_OUT" ||
        block.blockType === "VAR_OUTPUT"
      ) {
        for (const decl of block.declarations) {
          for (let i = 0; i < decl.names.length; i++) {
            types.push(decl.type.name.toUpperCase());
          }
        }
      }
    }
    return types.length > 0 ? types : undefined;
  }

  /**
   * Apply implicit widening casts to a list of argument strings for a
   * user-defined function call. Modifies `args` in place.
   */
  private coerceUserFuncArgs(
    args: string[],
    argExprs: FunctionCallExpression["arguments"],
    paramTypes: string[],
    passings?: ReadonlyArray<{ kind: string; param: string } | undefined>,
  ): void {
    const exprCount = argExprs.length;
    for (let i = 0; i < args.length && i < paramTypes.length; i++) {
      if (i >= exprCount) break; // padded temp vars have no expr to infer from
      // An output is the bound variable's address, never a converted value.
      if (args[i]!.startsWith("strucpp::out_ptr<")) continue;
      const expr = argExprs[i]!.value;
      const argType = this.inferExprType(expr);
      if (!argType) continue;
      const paramType = paramTypes[i]!;
      if (argType === paramType) continue;
      // A generic parameter takes a descriptor, which is not the argument's
      // type and must not be cast to one.
      if (isDeclarableGenericType(paramType)) continue;
      // Bare literals (no typePrefix) are untyped — always castable to param type
      if (
        this.isBareLiteral(expr) ||
        this.canImplicitWiden(argType, paramType)
      ) {
        const passing = passings?.[i];
        if (passing?.kind === "string") continue;
        const target =
          passing?.kind === "payload" ? passing.param : `IEC_${paramType}`;
        args[i] = `static_cast<${target}>(${args[i]})`;
      }
    }
  }

  /** Returns true if expr is a bare literal (no typePrefix), possibly negated */
  private isBareLiteral(expr: Expression): boolean {
    const inner = expr.kind === "UnaryExpression" ? expr.operand : expr;
    return inner.kind === "LiteralExpression" && !inner.typePrefix;
  }

  /**
   * Scale the argument of a `TO_*` conversion when a temporal type is on
   * either side of it.
   *
   * Why this lives in codegen and not in the runtime:
   *  - `IEC_TIME`, `IEC_LTIME`, `IEC_TOD`, `IEC_LTOD`, `IEC_DT`,
   *    `IEC_LDT`, `IEC_DATE`, `IEC_LDATE` are all
   *    `using ... = IECVar<int64_t>` aliases — they collapse to the same
   *    C++ type after preprocessing.
   *  - A runtime overload `TO_UINT(IEC_TIME)` therefore CANNOT be
   *    distinguished from `TO_UINT(IEC_DATE)`, and `TO_DT(seconds)`
   *    cannot be distinguished from `TO_DT(IEC_DT)`.
   *  - The IEC type label only survives at the language layer, so the
   *    scaling has to happen here, before the type identity is erased.
   *
   * The units are CODESYS's, which is what the IEC libraries we ship are
   * written against. From its documentation: DATE, DT and TOD are held in a
   * 32-bit DWORD with a 1970-01-01 epoch, at SECONDS resolution for DATE and
   * DT and MILLISECONDS for TOD; TIME is 32-bit milliseconds; and the 64-bit
   * LDATE / LDT / LTOD / LTIME are all nanoseconds. Its own examples pin this
   * down: `DT_TO_DINT(DT#2019-9-1-12:0:0.0)` = 1567339200 (seconds),
   * `DATE_TO_DINT(D#1970-1-2)` = 86400 (seconds, NOT 1 day — the prose on
   * that page says "days" and is wrong, the example is right), and
   * `TOD_TO_DINT(TOD#12:0:0)` = 43200000 (milliseconds).
   *
   * Getting this wrong is not a cosmetic scaling error. Milliseconds since
   * the epoch overflow a DWORD every ~49.7 days, so the result comes back
   * aliased rather than merely a factor of 1000 out, and CODESYS's documented
   * DT range (to 2106) only holds when the unit is seconds. See DOPE-618.
   */
  private temporalConversionUnit(
    typeUpper: string,
  ): TemporalUnitInfo | undefined {
    return TEMPORAL_CONVERSION_UNITS.get(typeUpper);
  }

  /**
   * Temporal SOURCE, numeric target: internal representation → CODESYS unit.
   */
  private wrapTemporalArgForNumericConversion(
    argExpr: string,
    fromTypeUpper: string,
    toTypeUpper: string,
  ): string {
    // STRING targets need a separate format pipeline, not a scale.
    if (!NUMERIC_OR_BIT_CONVERSION_TARGETS.has(toTypeUpper)) {
      return argExpr;
    }
    const unit = this.temporalConversionUnit(fromTypeUpper);
    if (!unit) return argExpr;
    return unit.toUnit === undefined ? argExpr : `${unit.toUnit}(${argExpr})`;
  }

  /**
   * Numeric SOURCE, temporal target: CODESYS unit → internal representation.
   *
   * The mirror of the above, and it has to move with it: OSCAT round-trips
   * through both in a single expression — `DWORD_TO_DT(DT_TO_DWORD(mez) -
   * 7200)` in DCF77, for one — so a fix to one direction alone would leave
   * those worse off than before.
   */
  private wrapNumericArgForTemporalConversion(
    argExpr: string,
    fromTypeUpper: string,
    toTypeUpper: string,
  ): string {
    // Only a genuinely numeric source. A temporal source is a
    // temporal→temporal conversion, which is a semantic question (does
    // DT_TO_DATE truncate to the day?) rather than a unit one, and is left
    // alone here.
    if (!NUMERIC_OR_BIT_CONVERSION_TARGETS.has(fromTypeUpper)) {
      return argExpr;
    }
    const unit = this.temporalConversionUnit(toTypeUpper);
    if (!unit) return argExpr;
    return unit.fromUnit === undefined
      ? argExpr
      : `${unit.fromUnit}(${argExpr})`;
  }

  /**
   * Apply whichever of the two directions fits this conversion.
   *
   * Branches on which side is temporal rather than on whether the first call
   * changed the string. A row whose scaling is a legitimate no-op — the `L`
   * variants are exactly that shape — returns its argument untouched, so a
   * value comparison cannot distinguish "this direction did not apply" from
   * "it applied and had nothing to do", and would fall through to the other
   * direction on a correct answer.
   *
   * That fall-through is harmless today because
   * `NUMERIC_OR_BIT_CONVERSION_TARGETS` and `TEMPORAL_CONVERSION_UNITS` are
   * disjoint, so the second guard rejects what the first already handled. But
   * that is a property of two separate tables agreeing, and this reads the
   * question directly instead of relying on it.
   */
  private scaleConversionArg(
    argExpr: string,
    fromTypeUpper: string,
    toTypeUpper: string,
  ): string {
    if (TEMPORAL_CONVERSION_UNITS.has(fromTypeUpper)) {
      return this.wrapTemporalArgForNumericConversion(
        argExpr,
        fromTypeUpper,
        toTypeUpper,
      );
    }
    if (TEMPORAL_CONVERSION_UNITS.has(toTypeUpper)) {
      return this.wrapNumericArgForTemporalConversion(
        argExpr,
        fromTypeUpper,
        toTypeUpper,
      );
    }
    return argExpr;
  }

  /** The base type of an argument of a data type with named values, if it is one. */
  private namedValuesBaseName(expr: Expression): string | undefined {
    const type = expr.resolvedType;
    if (type === undefined) return undefined;
    const base = namedValuesBase(type);
    return base !== undefined ? typeNameUtil(base).toUpperCase() : undefined;
  }

  /**
   * For std-lib template functions (like LIMIT, MAX, MIN) where all params
   * share the same generic constraint, harmonize argument types so C++ template
   * deduction succeeds. Casts literals to the dominant variable type, or widens
   * all args to the widest type if variables differ.
   */
  /**
   * An input a formal call leaves out: the default value of its data type
   * (IEC 61131-3 6.6.1.4.2) — of the type it names, or of the type an input
   * of the same kind is given with; an untyped 0 when none is given.
   */
  private defaultedStdArg(
    argExprs: FunctionCallExpression["arguments"],
    idx: number,
    stdFunc: { params: Array<{ constraint: string; specificType?: string }> },
  ): string {
    const paramAt = (i: number) =>
      stdFunc.params[Math.min(i, stdFunc.params.length - 1)];
    const param = paramAt(idx);
    if (param?.constraint === "specific" && param.specificType)
      return `${this.typeCodeGen.mapTypeToCpp(param.specificType.toUpperCase())}{}`;
    if (param?.constraint === "BOOL") return "IEC_BOOL{}";
    const of = (name: string) => `${this.typeCodeGen.mapTypeToCpp(name)}{}`;
    let literal: string | undefined;
    for (let i = 0; i < argExprs.length; i++) {
      const other = argExprs[i]!;
      if (i === idx || other.defaulted === true || other.isOutput) continue;
      if (paramAt(i)?.constraint !== param?.constraint) continue;
      if (other.value.kind === "LiteralExpression") {
        // a literal's own C++ is a raw value: its IEC type names the default
        literal ??= other.value.typePrefix ?? other.value.literalType;
        continue;
      }
      return `std::decay_t<decltype(${this.generateExpression(other.value)})>{}`;
    }
    const kind = literal?.toUpperCase();
    if (kind === "STRING" || kind === "WSTRING" || kind === "BOOL")
      return of(kind);
    if (
      kind === "TIME" ||
      kind === "DATE" ||
      kind === "TIME_OF_DAY" ||
      kind === "DATE_AND_TIME"
    )
      return of(kind);
    if (kind === undefined && param?.constraint === "ANY_STRING")
      return of("STRING");
    return "0";
  }

  private harmonizeStdFuncArgs(
    args: string[],
    argExprs: FunctionCallExpression["arguments"],
    stdFunc: {
      params: Array<{
        constraint: string;
        isOutput?: boolean;
        ownType?: boolean;
      }>;
    },
    typeOverrides: Array<string | undefined> = [],
  ): void {
    if (stdFunc.params.length === 0) return;
    // an output (SPLIT_DATE's YEAR, MONTH, DAY) is written into its own
    // variable, and an input of its own type (CONCAT_DATE's parts) keeps it:
    // neither is cast
    if (stdFunc.params.some((p) => p.isOutput === true || p.ownType === true))
      return;
    // Infer types for all arguments
    const argTypes: (string | undefined)[] = argExprs.map(
      (a, i) => typeOverrides[i] ?? this.inferExprType(a.value),
    );
    // The inputs of one generic kind share one type (IEC 61131-3 6.4.2: all
    // of a generic function's inputs of one generic type are of the same
    // type): LIMIT's three, SEL's IN0 and IN1, MUX's IN0..INn — harmonized
    // apart from a selector (G, K) or a shift count (N) of another kind.
    const indices = argExprs.map((_, i) => i).filter((i) => i < args.length);
    const first = stdFunc.params[0]!.constraint;
    if (stdFunc.params.every((p) => p.constraint === first)) {
      if (first !== "specific" && first !== "BOOL")
        this.harmonizeGroup(args, argExprs, indices, argTypes);
      return;
    }
    const groups = new Map<string, number[]>();
    for (let i = 0; i < argExprs.length && i < args.length; i++) {
      const constraint =
        stdFunc.params[Math.min(i, stdFunc.params.length - 1)]!.constraint;
      if (constraint === "specific" || constraint === "BOOL") continue;
      const group = groups.get(constraint) ?? [];
      group.push(i);
      groups.set(constraint, group);
    }
    const isString = (t: string | undefined) =>
      t !== undefined && /^W?STRING\b/i.test(t);
    for (const group of groups.values()) {
      if (group.length < 2) continue;
      // a string goes to the runtime's own string overloads
      if (group.some((i) => isString(argTypes[i]))) continue;
      this.harmonizeGroup(args, argExprs, group, argTypes);
    }
  }

  /** Cast the arguments at `indices` to the one type they share. */
  private harmonizeGroup(
    args: string[],
    argExprs: FunctionCallExpression["arguments"],
    indices: number[],
    argTypes: (string | undefined)[],
  ): void {
    // Separate variable types from literal types
    const varTypes: string[] = [];
    const literalIndices: number[] = [];
    for (const i of indices) {
      const expr = argExprs[i]!.value;
      const t = argTypes[i];
      if (!t) continue;
      if (
        expr.kind === "LiteralExpression" ||
        (expr.kind === "UnaryExpression" &&
          expr.operand.kind === "LiteralExpression")
      ) {
        literalIndices.push(i);
      } else {
        varTypes.push(t);
      }
    }

    // Find dominant type from variable types, or from literal types if all args are literals
    let dominant: string;
    if (varTypes.length === 0) {
      // All literals — pick the widest literal type as dominant
      const litTypes = literalIndices
        .map((i) => argTypes[i])
        .filter((t): t is string => !!t);
      if (litTypes.length === 0) return;
      dominant = litTypes[0]!;
      for (let i = 1; i < litTypes.length; i++) {
        const bits1 = getTypeBits(dominant) ?? 0;
        const bits2 = getTypeBits(litTypes[i]!) ?? 0;
        if (bits2 > bits1) dominant = litTypes[i]!;
      }
    } else {
      // Find dominant type: if all var types agree, use that; otherwise pick widest
      dominant = varTypes[0]!;
      for (let i = 1; i < varTypes.length; i++) {
        if (varTypes[i] !== dominant) {
          // Pick wider type
          const bits1 = getTypeBits(dominant) ?? 0;
          const bits2 = getTypeBits(varTypes[i]!) ?? 0;
          if (bits2 > bits1) dominant = varTypes[i]!;
        }
      }
    }

    // Cast literals to dominant type.
    // Bare literals (no typePrefix) are untyped — castable to dominant unless
    // this would narrow a REAL/LREAL literal to an integer type (losing
    // precision).  When the call also carries a variable argument we must
    // ALWAYS wrap bare literals: the variable side is an `IECVar<T>` but a
    // bare literal lowers to a raw `int`/`double`, so C++ template deduction
    // sees conflicting `T`s (`IECVar<int>` vs `int`) even when both share
    // the same IEC type name on our side.
    for (const i of literalIndices) {
      const litType = argTypes[i];
      if (!litType) continue;
      const expr = argExprs[i]!.value;
      const litCat = getTypeCategory(litType);
      const domCat = getTypeCategory(dominant);
      // Never narrow a REAL literal to integer — that truncates (e.g. 1.5 → 1)
      if (litCat === "REAL" && domCat !== "REAL" && this.isBareLiteral(expr)) {
        continue;
      }
      // Bare literal paired with at least one IEC variable: cast even when
      // the inferred IEC type matches `dominant`, to lift raw C++ literals
      // into the IECVar<> template space.
      if (this.isBareLiteral(expr) && varTypes.length > 0) {
        args[i] = `static_cast<IEC_${dominant}>(${args[i]})`;
        continue;
      }
      if (litType === dominant) continue;
      if (
        this.isBareLiteral(expr) ||
        this.canImplicitWiden(litType, dominant)
      ) {
        args[i] = `static_cast<IEC_${dominant}>(${args[i]})`;
      }
    }

    // Cast variable args that need widening to dominant type
    for (const i of indices) {
      if (literalIndices.includes(i)) continue;
      const t = argTypes[i];
      if (t && t !== dominant && this.canImplicitWiden(t, dominant)) {
        args[i] = `static_cast<IEC_${dominant}>(${args[i]})`;
      }
    }
  }

  /** C++ of a conversion to or from an enumeration (see generateFunctionCallExpression), or undefined. */
  private enumConversionCall(
    expr: FunctionCallExpression,
    nameUpper: string,
  ): string | undefined {
    if (
      this.ast?.functions.some((f) => f.name.toUpperCase() === nameUpper) ===
        true ||
      this.libraryFunctionParams.has(nameUpper)
    ) {
      return undefined;
    }
    const conv = parseConversionName(nameUpper);
    const arg = expr.arguments[0]?.value;
    if (conv === undefined || arg === undefined) return undefined;
    const isEnum = (name: string | undefined): boolean =>
      name !== undefined && this.enumTypeMembers.has(name.toUpperCase());
    const value = this.generateExpression(arg);
    if (isEnum(conv.target)) {
      return `strucpp::iec_to_enum<${this.enumCppName(conv.target)}>(${value})`;
    }
    const argType = this.inferExprType(arg);
    // To a number only: TO_STRING of an enumeration names its member
    // ({attribute 'to_string'}), handled by the standard function.
    const numeric =
      conv.target !== "STRING" &&
      conv.target !== "WSTRING" &&
      isElementaryType(conv.target);
    if (
      numeric &&
      ((conv.source !== undefined && isEnum(conv.source)) ||
        (conv.source === undefined && isEnum(argType)))
    ) {
      return `TO_${conv.target}(strucpp::iec_enum_int(${value}))`;
    }
    return undefined;
  }

  /** The C++ name of an enumeration type as its declaration spells it. */
  private enumCppName(upper: string): string {
    const local = this.ast?.types.find((t) => t.name.toUpperCase() === upper);
    if (local !== undefined) return local.name;
    return (
      this.libraryEnumNames.find((n) => n.toUpperCase() === upper) ?? upper
    );
  }

  /** `SIZEOF(INT)`, `SIZEOF(MyStruct)`: of a type's name instead of a variable. */
  private sizeOfType(expr: FunctionCallExpression): string | undefined {
    const arg = expr.arguments[0]?.value;
    if (
      arg?.kind !== "VariableExpression" ||
      this.hasAccessTail(arg) ||
      arg.isDereference ||
      this.isVariableInScope(arg.name.toUpperCase())
    )
      return undefined;
    if (isElementaryType(arg.name))
      return `IEC_SIZEOF(${this.typeCodeGen.mapTypeToCpp(arg.name.toUpperCase())}{})`;
    return this.isUserDefinedType(arg.name) || this.isFBType(arg.name)
      ? `static_cast<IEC_UDINT>(sizeof(strucpp::${arg.name}))`
      : undefined;
  }

  /**
   * Generate C++ for a function call expression.
   * Handles: dotted method calls (THIS.method, SUPER.method, instance.method),
   * standard functions, *_TO_* conversions, DELETE->DELETE_STR mapping,
   * named argument reordering, and user-defined function calls.
   */
  protected generateFunctionCallExpression(
    expr: FunctionCallExpression,
  ): string {
    // ST code never runs under a global's lock: evaluate it before the lock.
    if (this.lockCtx && this.isUserCall(expr)) {
      return this.hoistOutOfLock(() =>
        this.generateFunctionCallExpression(expr),
      );
    }

    if (expr.operation !== undefined) {
      return `(${this.generateExpression(expr.operation)})`;
    }

    // Handle dotted method calls: THIS.method, SUPER.method, instance.method
    if (expr.functionName.includes(".")) {
      const dotIdx = expr.functionName.indexOf(".");
      const prefix = expr.functionName.substring(0, dotIdx);
      const methodName = expr.functionName.substring(dotIdx + 1);

      // Resolve method name case from declaration; THIS and SUPER name the
      // own block and its base, so the call binds like any method call.
      const prefixUpper = prefix.toUpperCase();
      const varType =
        prefixUpper === "THIS"
          ? this.currentFBName
          : prefixUpper === "SUPER"
            ? this.currentFBExtends
            : this.rootTypeOf(prefixUpper);

      const resolvedMethod = varType
        ? this.resolveMethodName(varType, methodName)
        : this.resolveMethodNameGlobal(methodName);

      // A method of a global FB instance runs under the instance's lock.
      const ref = this.globalRefOf(prefix);
      const instanceExpr: VariableExpression = {
        kind: "VariableExpression",
        sourceSpan: expr.sourceSpan,
        name: prefix,
        subscripts: [],
        fieldAccess: [],
        isDereference: false,
      };
      if (
        prefix.toUpperCase() !== "THIS" &&
        prefix.toUpperCase() !== "SUPER" &&
        this.methodGlobalByRefArgs(varType, methodName, expr.arguments).length >
          0
      ) {
        return this.renderMethodCallHeld(
          ref
            ? instanceExpr
            : this.referencedInstance(
                instanceExpr,
                this.instanceBaseName(prefix),
              ),
          varType,
          resolvedMethod,
          expr.arguments,
          varType !== undefined && this.isInterfaceType(varType) ? "->" : ".",
        );
      }
      if (ref) {
        return this.renderGlobalMethodCall(
          instanceExpr,
          ref,
          varType,
          resolvedMethod,
          expr.arguments,
        );
      }

      // A generic method parameter takes the same descriptor a generic
      // function block input does — METHOD is one of the three scopes a
      // generic may be declared in.
      const args = this.generateCallArguments(
        varType,
        methodName,
        expr.arguments,
      );
      if (prefix.toUpperCase() === "THIS") {
        return `this->${resolvedMethod}(${args.join(", ")})`;
      } else if (prefix.toUpperCase() === "SUPER" && this.currentFBExtends) {
        return `${this.currentFBExtends}::${resolvedMethod}(${args.join(", ")})`;
      } else {
        // instance.method() call; through an interface variable, `->` reaches
        // the referenced instance (NULL is a runtime error, 6.6.6.5.2).
        const member =
          varType !== undefined && this.isInterfaceType(varType) ? "->" : ".";
        const instance = this.referencedInstance(
          instanceExpr,
          this.instanceBaseName(prefix),
        );
        return `${instance}${member}${resolvedMethod}(${args.join(", ")})`;
      }
    }

    const nameUpper = expr.functionName.toUpperCase();

    const typeSize = nameUpper === "SIZEOF" && this.sizeOfType(expr);
    if (typeSize) return typeSize;

    // SUPER^() — parent body call
    if (nameUpper === "SUPER" && this.currentFBExtends) {
      const args = expr.arguments.map((arg) =>
        this.generateExpression(arg.value),
      );
      return `${this.currentFBExtends}::operator()(${args.join(", ")})`;
    }

    // 0. A conversion to or from an enumeration (CODESYS), unless a function
    // of the unit takes the name: TO_<E>(x) / <T>_TO_<E>(x) is the member
    // whose integer value is x; <E>_TO_<T>(e) and TO_<T>(e) the value of e.
    const enumConversion = this.enumConversionCall(expr, nameUpper);
    if (enumConversion !== undefined) return enumConversion;

    // 0. ADR(x) → &(x) (CODESYS address-of operator)
    if (nameUpper === "ADR") {
      // The operand itself: a shared global's own storage, not a copy read
      // under its lock (the address of that copy did not compile).
      const args = expr.arguments.map((arg) =>
        this.generateAliasLvalue(arg.value),
      );
      return `&(${args[0] ?? ""})`;
    }

    // 0. CODESYS reference operators (iec_pointer.hpp, iec_interface.hpp).
    if (nameUpper === "__ISVALIDREF") {
      const arg = expr.arguments[0]?.value;
      // an in-out of the block: bound by a call of it
      if (arg?.kind === "VariableExpression" && !arg.accessChain?.length) {
        const upper = arg.name.toUpperCase();
        const member = this.memberMangledNames.get(upper) ?? arg.name;
        if (this.currentRefInouts.has(upper)) return `(${member} != nullptr)`;
        if (this.currentValueInouts.has(upper))
          return `(${member}.ref != nullptr)`;
      }
      return arg === undefined
        ? "false"
        : `(${this.generateExpression(arg)}).is_valid()`;
    }
    if (nameUpper === "__QUERYINTERFACE" || nameUpper === "__QUERYPOINTER") {
      const source = expr.arguments[0]?.value;
      const dest = expr.arguments[1]?.value;
      if (source !== undefined && dest !== undefined) {
        const sourceType = this.expressionTypeName(source);
        const code = this.generateExpression(source);
        const pointer =
          sourceType !== undefined && this.isInterfaceType(sourceType)
            ? `${code}.get()`
            : `&(${code})`;
        const helper =
          nameUpper === "__QUERYINTERFACE"
            ? "strucpp::iec_query_interface"
            : "strucpp::iec_query_pointer";
        return `${helper}(${this.generateExpression(dest)}, ${pointer})`;
      }
    }

    // 0a. __VARINFO(x) → a strucpp::VAR_INFO describing x.

    if (nameUpper === "__VARINFO") {
      const arg = expr.arguments[0]?.value;
      const info = arg === undefined ? undefined : this.generateVarInfo(arg);
      if (info !== undefined) return info;
    }

    // 0b. REF_LINK(x) → REF(x) — callable form of the REF() reference operator
    // (REF is a reserved token and can't take the graphical EN/IN/ENO call
    // form). Assigning the result to a REF_TO variable binds it.
    if (nameUpper === "REF_LINK") {
      const args = expr.arguments.map((arg) =>
        this.generateExpression(arg.value),
      );
      return `REF(${args[0] ?? ""})`;
    }

    // 0b. LOWER_BOUND/UPPER_BOUND(arr, dim) → arr.lower_bound() / arr.upper_bound()
    if (nameUpper === "LOWER_BOUND" || nameUpper === "UPPER_BOUND") {
      const method =
        nameUpper === "LOWER_BOUND" ? "lower_bound" : "upper_bound";
      const arrExpr = this.generateExpression(expr.arguments[0]!.value);
      if (expr.arguments.length >= 2) {
        const dimExpr = this.generateExpression(expr.arguments[1]!.value);
        return `${arrExpr}.${method}(${dimExpr})`;
      }
      return `${arrExpr}.${method}()`;
    }

    // 0c. Forms of the standard functions written here: typed forms, typed
    // truncation, BCD, the typed time functions, endianness.
    const form = this.standardFormCall(expr, nameUpper);
    if (form !== undefined) return form;

    // 1. Check for *_TO_* conversion pattern (e.g., INT_TO_REAL -> TO_REAL)
    const conversion = this.stdRegistry.resolveConversion(nameUpper);
    if (conversion) {
      const split = CodeGenerator.dateTimeSplitFn(
        conversion.fromType.toUpperCase(),
        conversion.toType.toUpperCase(),
      );
      if (split && expr.arguments.length === 1) {
        return `${this.runtimeFunction(split)}(${this.generateExpression(expr.arguments[0]!.value)})`;
      }
      const args = expr.arguments.map((arg, idx) => {
        const generated = this.generateExpression(arg.value);
        if (idx !== 0) return generated;
        // Type-aware unit scaling, in whichever direction applies — a
        // temporal source going to an integer, or an integer going into a
        // temporal target. See `TEMPORAL_CONVERSION_UNITS` for the units and
        // why they are CODESYS's.
        //
        // It has to happen here rather than in the runtime because the C++
        // runtime aliases every temporal type to `IECVar<int64_t>`: a `TIME`
        // and a `DATE` are literally the same type after compilation, and the
        // codegen layer is the last place that still knows which one this
        // expression is. Without it `TO_UINT(time_var)` lowers to a
        // `static_cast<uint16_t>(raw_ns)` and the user sees the low 16 bits of
        // a nanosecond count.
        return this.zeroExtendArg(
          this.scaleConversionArg(
            generated,
            conversion.fromType.toUpperCase(),
            conversion.toType.toUpperCase(),
          ),
          conversion.fromType.toUpperCase(),
          conversion.toType.toUpperCase(),
        );
      });
      return `${this.runtimeFunction(conversion.cppName)}(${args.join(", ")})`;
    }

    // 2. Check for standard function (may have different cppName). A date
    // and time function a linked library defines itself is the library's
    // (OSCAT's DAY_OF_WEEK counts from Monday = 1; iec_date.hpp).
    const stdFunc = this.stdRegistry.lookup(nameUpper);
    if (
      stdFunc &&
      !(
        stdFunc.category === "time" && this.libraryFunctionBlocks.has(nameUpper)
      )
    ) {
      if (
        stdFunc.isConversion &&
        stdFunc.specificReturnType &&
        expr.arguments.length === 1
      ) {
        const fromType = this.inferExprType(expr.arguments[0]!.value);
        const split = fromType
          ? CodeGenerator.dateTimeSplitFn(
              fromType.toUpperCase(),
              stdFunc.specificReturnType.toUpperCase(),
            )
          : undefined;
        if (split) {
          return `${this.runtimeFunction(split)}(${this.generateExpression(expr.arguments[0]!.value)})`;
        }
      }
      const args = expr.arguments.map((arg, idx) => {
        if (arg.defaulted === true)
          return this.defaultedStdArg(expr.arguments, idx, stdFunc);
        let generated = this.generateExpression(arg.value);
        // For the bare `TO_xxx(temporal_var)` spelling, `nameUpper` is
        // a registered std function (not a `*_TO_*` form) so the source
        // type isn't in the name — infer it from the argument's IEC
        // type and apply the same temporal→ms wrap as the conversion
        // branch above.  Conversion std functions advertise
        // `isConversion: true` and carry the target in
        // `specificReturnType`, so we have everything needed without
        // adding a new schema field.
        if (idx === 0 && stdFunc.isConversion && stdFunc.specificReturnType) {
          const fromType = this.inferExprType(arg.value);
          if (fromType) {
            generated = this.zeroExtendArg(
              this.scaleConversionArg(
                generated,
                fromType.toUpperCase(),
                stdFunc.specificReturnType.toUpperCase(),
              ),
              fromType.toUpperCase(),
              stdFunc.specificReturnType.toUpperCase(),
            );
          }
        }
        return generated;
      });
      // A value of a data type with named values is a value of its base type
      // (IEC 61131-3 Ed.3 6.4.4.3), so a standard function takes it as one.
      // SEL, MUX, EQ and NE take the type itself (Table 38).
      const argTypes: Array<string | undefined> = [];
      if (!ENUM_TYPE_STD_FUNCTIONS.has(nameUpper)) {
        expr.arguments.forEach((arg, idx) => {
          const base = this.namedValuesBaseName(arg.value);
          if (base === undefined || idx >= args.length) return;
          // Only where the parameter takes an elementary category; an ANY
          // or by-reference parameter takes the variable as it is.
          const param =
            stdFunc.params[Math.min(idx, stdFunc.params.length - 1)];
          if (
            param === undefined ||
            param.isByRef ||
            !ELEMENTARY_CATEGORY_CONSTRAINTS.has(param.constraint)
          ) {
            return;
          }
          args[idx] = `strucpp::iec_named_base(${args[idx]})`;
          argTypes[idx] = base;
        });
      }
      // A CHAR (WCHAR) is a STRING (WSTRING) of one character where one is
      // wanted (IEC 61131-3 Table 34, NOTE 2 and 3).
      expr.arguments.forEach((arg, idx) => {
        const param = stdFunc.params[Math.min(idx, stdFunc.params.length - 1)];
        if (param?.constraint !== "ANY_STRING" || idx >= args.length) return;
        const t = this.inferExprType(arg.value)?.toUpperCase();
        if (t !== "CHAR" && t !== "WCHAR") return;
        args[idx] =
          `${t === "CHAR" ? "TO_STRING" : "TO_WSTRING"}(${args[idx]})`;
        argTypes[idx] = t === "CHAR" ? "STRING" : "WSTRING";
      });
      this.harmonizeStdFuncArgs(args, expr.arguments, stdFunc, argTypes);
      this.castSelectionInputs(args, expr.arguments, stdFunc.name);
      return `${this.runtimeFunction(stdFunc.cppName)}(${args.join(", ")})`;
    }

    // 2b. A shared global bound to a by-reference parameter.
    const byRefCall = this.renderGlobalByRefCall(expr);
    if (byRefCall !== undefined) return byRefCall;

    // 2b. A method of the own block called by its bare name (`ProtOk(...)`):
    // its arguments as for any method call, REFERENCE TO inputs bound. Through
    // `this->`, so a local of the same name (`cy := Cy();`) does not hide it.
    if (
      this.currentFBName !== undefined &&
      !expr.functionName.includes(".") &&
      expr.instance === undefined &&
      this.ast?.functions.some((f) => f.name.toUpperCase() === nameUpper) !==
        true &&
      !this.libraryFunctionParams.has(nameUpper) &&
      this.findMethodDecl(this.currentFBName, expr.functionName) !== undefined
    ) {
      const args = this.generateCallArguments(
        this.currentFBName,
        expr.functionName,
        expr.arguments,
      );
      return `this->${this.resolveMethodName(this.currentFBName, expr.functionName)}(${args.join(", ")})`;
    }

    // 3. Check for named arguments that may need reordering. A call with no
    // arguments at all is a formal call that omits every input: it too takes
    // the declared initial values (IEC 61131-3 6.6.1.4.2), which a library
    // function's C++ signature does not carry. A positional call that omits
    // trailing inputs takes their declared initial values the same way.
    const hasNamedArgs = expr.arguments.some((arg) => arg.name !== undefined);
    const declaredInputs = (this.functionCallParams(nameUpper) ?? []).filter(
      (p) => p.kind === "VAR_INPUT",
    ).length;
    const positionalShort =
      !hasNamedArgs && stripEnEno(expr.arguments).length < declaredInputs;
    if (
      (hasNamedArgs || expr.arguments.length === 0 || positionalShort) &&
      this.ast
    ) {
      const reordered = this.reorderNamedArguments(expr);
      if (reordered) {
        return `${this.functionCallee(expr.functionName)}(${reordered.join(", ")})`;
      }
    }

    // 4. Default: emit as-is (with output argument validation)
    const generics = this.functionGenericParams.get(nameUpper);
    const paramOrder = this.functionParamOrder.get(nameUpper);
    const callParams = this.functionCallParams(nameUpper);
    let positionalSlot = 0;
    const args = expr.arguments.map((arg) => {
      const paramName = arg.name ?? paramOrder?.[positionalSlot];
      const param = arg.name
        ? callParams?.find((p) => p.name === arg.name!.toUpperCase())
        : callParams?.[positionalSlot];
      if (!arg.name) positionalSlot++;
      const generated =
        this.generateGenericArgument(generics, paramName, arg.value) ??
        this.referenceInputArgument(param, arg.value) ??
        this.outputArgument(
          param,
          this.byRefStringArg(
            param,
            this.dereferenceArgument(
              param?.kind,
              param?.type,
              arg.value,
              this.generateExpression(arg.value),
            ),
          ),
          arg.negated === true,
        );
      if (arg.isOutput && arg.value.kind !== "VariableExpression") {
        this.codegenWarnings.push({
          message: `Output argument '${arg.name ?? ""}' should be a variable, not an expression`,
          line: arg.sourceSpan.startLine,
          column: arg.sourceSpan.startCol,
          file: arg.sourceSpan.file,
        });
      }
      return generated;
    });

    // Pad missing trailing VAR_OUTPUT/VAR_IN_OUT params with temp variables
    if (this.ast) {
      const funcDecl = this.ast.functions.find(
        (f) => f.name.toUpperCase() === nameUpper,
      );
      if (funcDecl) {
        const paramInfo: Array<{ blockType: string; type: TypeReference }> = [];
        for (const block of funcDecl.varBlocks) {
          if (
            block.blockType === "VAR_INPUT" ||
            block.blockType === "VAR_IN_OUT" ||
            block.blockType === "VAR_OUTPUT"
          ) {
            for (const decl of block.declarations) {
              for (let ni = 0; ni < decl.names.length; ni++) {
                paramInfo.push({ blockType: block.blockType, type: decl.type });
              }
            }
          }
        }
        while (args.length < paramInfo.length) {
          const param = paramInfo[args.length]!;
          if (param.blockType === "VAR_OUTPUT") {
            args.push("nullptr");
          } else if (param.blockType === "VAR_IN_OUT") {
            args.push(this.emitOutputTempVarOfType(param.type));
          } else {
            args.push(this.getTypeDefaultValue(param.type.name));
          }
        }
      } else {
        // A library function: the same temporaries for its trailing outputs.
        // Stops at an input: an older archive also listed the function's own
        // locals as inputs, which the C++ signature does not have.
        const params = this.libraryFunctionParams.get(nameUpper) ?? [];
        while (args.length < params.length) {
          const param = params[args.length]!;
          if (param.direction !== "output" && param.direction !== "inout") {
            break;
          }
          args.push(
            param.direction === "output"
              ? "nullptr"
              : this.emitOutputTempVarOfType(libraryParamTypeRef(param)),
          );
        }
      }
    }

    // Apply implicit widening casts for user-defined function args, to the
    // payload an input crosses the call as (methodInputPassing).
    const paramTypes = this.getParamTypes(nameUpper);
    if (paramTypes) {
      this.coerceUserFuncArgs(
        args,
        expr.arguments,
        paramTypes,
        callParams?.map((p) =>
          p.kind === "VAR_INPUT" ? this.methodInputPassing(p.type) : undefined,
        ),
      );
    }

    return `${this.functionCallee(expr.functionName)}(${args.join(", ")})`;
  }

  /**
   * The C++ name a call of a user function uses: qualified when a variable of
   * the scope has the function's name (`f : FB; x := F(5);`, names being
   * case-insensitive), which would hide the function in C++.
   */
  private functionCallee(name: string): string {
    return !name.includes(".") &&
      this.currentScopeVarTypes.has(name.toUpperCase()) &&
      this.ast?.functions.some(
        (f) => f.name.toUpperCase() === name.toUpperCase(),
      ) === true
      ? `strucpp::${name}`
      : name;
  }

  /**
   * A call of a user function that binds a shared global (the global or a part
   * of it) to a VAR_IN_OUT or VAR_OUTPUT, or undefined when none does. When
   * the function takes no global lock, the call runs under the first such
   * global's lock with the parameter bound to that global's own storage, and
   * other lock-taking arguments are evaluated first. A global the call does
   * not hold the lock of is copied in and stored back after the call.
   */
  private renderGlobalByRefCall(
    expr: FunctionCallExpression,
  ): string | undefined {
    const nameUpper = expr.functionName.toUpperCase();
    const byRef = this.functionByRefParams.get(nameUpper);
    if (!byRef) return undefined;
    const generics = this.functionGenericParams.get(nameUpper);
    const order = this.functionParamOrder.get(nameUpper) ?? [];
    const slotOf = new Map<Argument, string>();
    const claimed = new Set<string>();
    for (const arg of expr.arguments) {
      if (arg.name) claimed.add(arg.name.toUpperCase());
    }
    let next = 0;
    for (const arg of expr.arguments) {
      if (arg.name) {
        slotOf.set(arg, arg.name.toUpperCase());
        continue;
      }
      while (next < order.length && claimed.has(order[next]!)) next++;
      if (next >= order.length) continue;
      slotOf.set(arg, order[next]!);
      claimed.add(order[next]!);
      next++;
    }
    const isByRef = (arg: Argument): boolean => {
      const slot = slotOf.get(arg);
      return (
        slot !== undefined && byRef.has(slot) && generics?.has(slot) !== true
      );
    };
    const boundGlobal = (arg: Argument): VariableExpression | undefined =>
      isByRef(arg) &&
      arg.value.kind === "VariableExpression" &&
      this.isGlobalAccess(arg.value) &&
      this.argOverrides?.has(arg.value) !== true
        ? arg.value
        : undefined;
    const bound = expr.arguments
      .map(boundGlobal)
      .filter((g): g is VariableExpression => g !== undefined);
    if (bound.length === 0) return undefined;

    // A bit or other part of a global is not addressable: always a copy.
    const lockable = bound.find(
      (g) => this.splitBitTarget(g).part === undefined,
    );
    // A function that takes a global's lock itself runs under the call lock,
    // holding every global it binds there (withCallLock).
    const callLock =
      lockable !== undefined &&
      (this.pouMayTakeGlobalLock(nameUpper) ||
        bound.some(
          (g) =>
            g.name.toUpperCase() !== lockable.name.toUpperCase() &&
            this.splitBitTarget(g).part === undefined,
        ));
    const lockUpper =
      lockable === undefined ? undefined : lockable.name.toUpperCase();
    const temps: string[] = [];
    if (callLock) {
      temps.push(`strucpp::GlobalCallLock __gcl${this.tempVarCounter++};`);
    }
    const held = new Set<string>();
    const after: string[] = [];
    const overrides = new Map(this.argOverrides ?? []);
    for (const arg of expr.arguments) {
      const v = arg.value;
      const global = boundGlobal(arg);
      if (global !== undefined) {
        const upper = global.name.toUpperCase();
        const ref = this.globalRefOf(upper)!;
        const { base, part } = this.splitBitTarget(global);
        if (upper === lockUpper && part === undefined) {
          overrides.set(v, this.renderLockedTail(global, temps));
          continue;
        }
        if (callLock && part === undefined) {
          const savedHeld = this.callLockHeld;
          this.callLockHeld = held;
          try {
            overrides.set(v, this.heldStorage(global, ref, "", temps));
          } finally {
            this.callLockHeld = savedHeld;
          }
          continue;
        }
        const tmp = `__gca${this.tempVarCounter++}`;
        const tmpType = part === undefined ? "auto" : `IEC_${part.resultType}`;
        temps.push(
          `${tmpType} ${tmp} = ${this.renderGlobalRead(global, ref)};`,
        );
        overrides.set(v, tmp);
        if (!ref.composite && !this.hasAccessTail(global)) {
          after.push(`${ref.acc}write(${tmp});`);
        } else {
          const lv = this.hasAccessTail(base)
            ? this.renderLockedTail(base, after)
            : "(*__glk)";
          after.push(
            `${ref.acc}with_lock([&](auto* __glk){ ${this.renderStore(lv, part, tmp)}; });`,
          );
        }
      } else if (
        lockUpper !== undefined &&
        this.argOverrides?.has(v) !== true &&
        this.mayTakeLock(v)
      ) {
        // Evaluated before the lock, so no lock is taken inside it.
        const tmp = `__gca${this.tempVarCounter++}`;
        if (isByRef(arg)) {
          temps.push(`auto* ${tmp} = &(${this.generateExpression(v)});`);
          overrides.set(v, `(*${tmp})`);
        } else if (generics?.has(slotOf.get(arg) ?? "") !== true) {
          temps.push(`auto ${tmp} = ${this.generateExpression(v)};`);
          overrides.set(v, tmp);
        }
      }
    }

    const saved = this.argOverrides;
    this.argOverrides = overrides;
    let call: string;
    try {
      call = this.generateFunctionCallExpression(expr);
    } finally {
      this.argOverrides = saved;
    }
    if (lockUpper !== undefined) {
      const ref = this.globalRefOf(lockUpper)!;
      call = `${ref.acc}with_lock([&](auto* __glk){ return ${call}; })`;
    }
    if (temps.length === 0 && after.length === 0) return call;
    if (after.length === 0)
      return `[&]{ ${temps.join(" ")} return ${call}; }()`;
    if (this.voidFunctions.has(nameUpper)) {
      return `[&]{ ${temps.join(" ")} ${call}; ${after.join(" ")} }()`;
    }
    return `[&]{ ${temps.join(" ")} auto __r = ${call}; ${after.join(" ")} return __r; }()`;
  }

  /**
   * The declared initial value of a function parameter a call omits, in the
   * form its input crosses the call (methodInputPassing): the payload, or the
   * text of a STRING.
   */
  private functionInputDefault(
    blockType: string,
    type: TypeReference,
    initial: Expression,
  ): string {
    const passing =
      blockType === "VAR_INPUT" ? this.methodInputPassing(type) : undefined;
    const cppType = this.mapTypeRefToCpp(type);
    if (passing?.kind === "payload") {
      return this.generateInitializer(initial, passing.param, type.name);
    }
    const value = this.generateInitializer(initial, cppType, type.name);
    return passing?.kind === "string" ? `strucpp::str_arg(${value})` : value;
  }

  /**
   * Reorder named arguments to match function declaration parameter order.
   * Positional args are placed first (in declaration order, skipping named slots),
   * then named args fill their declared slots. Unfilled parameters get default values.
   * Returns null if function not found in AST.
   */
  private reorderNamedArguments(expr: FunctionCallExpression): string[] | null {
    if (!this.ast) return null;

    // Find the function declaration in the AST
    const funcDecl = this.ast.functions.find(
      (f) => f.name.toUpperCase() === expr.functionName.toUpperCase(),
    );
    // A library function is described by its manifest instead: a formal call
    // maps its arguments by name and takes the declared initial value of an
    // input it omits (IEC 61131-3 6.6.1.4.2).
    const libraryParams = funcDecl
      ? undefined
      : this.libraryFunctionParams.get(expr.functionName.toUpperCase());
    if (!funcDecl && !libraryParams) return null;

    // Build parameter info from VAR_INPUT, VAR_IN_OUT, VAR_OUTPUT blocks
    const params: Array<{
      name: string;
      typeName: string;
      blockType: string;
      defaultExpr?: string;
      typeRef?: TypeReference;
      /** A `VAR_IN_OUT CONSTANT` (CODESYS). */
      constant?: boolean;
    }> = [];
    for (const p of libraryParams ?? []) {
      const typeRef = libraryParamTypeRef(p);
      const entry: (typeof params)[number] = {
        name: p.name.toUpperCase(),
        typeName: p.type,
        blockType:
          p.direction === "output"
            ? "VAR_OUTPUT"
            : p.direction === "inout"
              ? "VAR_IN_OUT"
              : "VAR_INPUT",
        typeRef,
        ...(p.direction === "inout" && p.readOnly === true
          ? { constant: true }
          : {}),
      };
      const initial =
        p.initialValue !== undefined
          ? parseInitialValueText(p.initialValue)
          : undefined;
      if (initial) {
        entry.defaultExpr = this.functionInputDefault(
          entry.blockType,
          typeRef,
          initial,
        );
      }
      params.push(entry);
    }
    for (const block of funcDecl?.varBlocks ?? []) {
      if (
        block.blockType === "VAR_INPUT" ||
        block.blockType === "VAR_IN_OUT" ||
        block.blockType === "VAR_OUTPUT"
      ) {
        for (const decl of block.declarations) {
          for (const name of decl.names) {
            const entry: (typeof params)[number] = {
              name: name.toUpperCase(),
              typeName: decl.type.name,
              blockType: block.blockType,
              typeRef: decl.type,
              ...(block.blockType === "VAR_IN_OUT" && block.isConstant
                ? { constant: true }
                : {}),
            };
            if (decl.initialValue) {
              entry.defaultExpr = this.functionInputDefault(
                block.blockType,
                decl.type,
                decl.initialValue,
              );
            }
            params.push(entry);
          }
        }
      }
    }

    // Build set of parameter slots claimed by named arguments
    // (skip implicit EN/ENO — handled separately by EN/ENO codegen logic)
    const namedArgs = new Map<
      string,
      { value: Expression; isOutput: boolean; negated: boolean }
    >();
    const claimedSlots = new Set<string>();
    for (const arg of expr.arguments) {
      if (arg.name !== undefined) {
        const upperName = arg.name.toUpperCase();
        if (upperName === "EN" || upperName === "ENO") continue;
        namedArgs.set(upperName, {
          value: arg.value,
          isOutput: arg.isOutput,
          negated: arg.negated === true,
        });
        claimedSlots.add(upperName);

        // Validate output argument is a variable
        if (arg.isOutput && arg.value.kind !== "VariableExpression") {
          this.codegenWarnings.push({
            message: `Output argument '${arg.name}' should be a variable, not an expression`,
            line: arg.sourceSpan.startLine,
            column: arg.sourceSpan.startCol,
            file: arg.sourceSpan.file,
          });
        }
      }
    }

    // Warn about named args that don't match any declared parameter,
    // and check for direction mismatches (=> on VAR_INPUT)
    const paramLookup = new Map(params.map((p) => [p.name, p]));
    for (const [argName, argInfo] of namedArgs) {
      const param = paramLookup.get(argName);
      if (!param) {
        const span = expr.sourceSpan;
        this.codegenWarnings.push({
          message: `Named argument '${argName}' does not match any parameter of function '${expr.functionName}'`,
          line: span.startLine,
          column: span.startCol,
          file: span.file,
        });
      } else if (argInfo.isOutput && param.blockType === "VAR_INPUT") {
        const span = expr.sourceSpan;
        this.codegenWarnings.push({
          message: `Output argument '=>' used for input parameter '${param.name.toLowerCase()}' — did you mean ':='?`,
          line: span.startLine,
          column: span.startCol,
          file: span.file,
        });
      }
    }

    // Collect positional args (preserving source order). Rendered once the
    // slot each fills is known, since a generic slot takes a descriptor
    // instead of the value.
    const positionalArgs: Expression[] = [];
    for (const arg of expr.arguments) {
      if (arg.name === undefined) {
        positionalArgs.push(arg.value);
      }
    }
    const generics = this.functionGenericParams.get(
      expr.functionName.toUpperCase(),
    );
    const renderArg = (
      value: Expression,
      param: (typeof params)[number],
      negated = false,
    ): string =>
      this.generateGenericArgument(generics, param.name, value) ??
      (param.typeRef !== undefined
        ? this.referenceInputArgument(
            { kind: param.blockType, type: param.typeRef },
            value,
          )
        : undefined) ??
      this.outputArgument(
        param.typeRef &&
          (param.blockType === "VAR_OUTPUT" || param.blockType === "VAR_INPUT")
          ? { name: param.name, kind: param.blockType, type: param.typeRef }
          : undefined,
        this.byRefStringArg(
          param.typeRef &&
            (param.blockType === "VAR_IN_OUT" ||
              param.blockType === "VAR_OUTPUT")
            ? {
                name: param.name,
                kind: param.blockType,
                type: param.typeRef,
                ...(param.constant === true ? { constant: true } : {}),
              }
            : undefined,
          this.dereferenceArgument(
            param.blockType,
            param.typeRef,
            value,
            this.generateExpression(value),
          ),
        ),
        negated,
      );

    // Assign positional args to unclaimed parameter slots (in declaration order)
    const result: (string | undefined)[] = new Array<string | undefined>(
      params.length,
    );
    let positionalIdx = 0;
    for (let i = 0; i < params.length; i++) {
      const param = params[i]!;
      if (claimedSlots.has(param.name)) {
        // This slot is reserved for a named arg - skip it for positional fill
        continue;
      }
      if (positionalIdx < positionalArgs.length) {
        result[i] = renderArg(positionalArgs[positionalIdx]!, param);
        positionalIdx++;
      }
    }

    // Fill named arg slots
    for (let i = 0; i < params.length; i++) {
      const param = params[i]!;
      const named = namedArgs.get(param.name);
      if (named !== undefined) {
        result[i] = renderArg(named.value, param, named.negated);
      }
    }

    // Fill any remaining unfilled slots with defaults (or temp vars for output params)
    for (let i = 0; i < params.length; i++) {
      if (result[i] === undefined) {
        const param = params[i]!;
        if (param.blockType === "VAR_OUTPUT") {
          result[i] = "nullptr";
        } else if (param.blockType === "VAR_IN_OUT") {
          result[i] = param.typeRef
            ? this.emitOutputTempVarOfType(param.typeRef)
            : this.emitOutputTempVar(param.typeName);
        } else {
          result[i] =
            param.defaultExpr ?? this.getTypeDefaultValue(param.typeName);
        }
      }
    }

    return result.map((v, i) => {
      if (v !== undefined) return v;
      const param = params[i]!;
      if (param.blockType === "VAR_OUTPUT") return "nullptr";
      if (param.blockType === "VAR_IN_OUT") {
        return param.typeRef
          ? this.emitOutputTempVarOfType(param.typeRef)
          : this.emitOutputTempVar(param.typeName);
      }
      return param.defaultExpr ?? this.getTypeDefaultValue(param.typeName);
    });
  }

  // ===========================================================================
  // Helper Methods
  // ===========================================================================

  /**
   * Emit a temporary variable declaration for an omitted VAR_OUTPUT/VAR_IN_OUT argument.
   * The temp is emitted before the current statement line (since generateExpression()
   * runs before the statement's emit() call). Returns the temp variable name.
   */
  private emitOutputTempVar(typeName: string): string {
    const name = `__output_tmp_${this.tempVarCounter++}`;
    const cppType = this.mapVarTypeToCpp(typeName);
    this.emit(`${this.currentStatementIndent}${cppType} ${name};`);
    return name;
  }

  /** {@link emitOutputTempVar} for a full type (an array's bounds), as a
   *  by-reference parameter of that type is declared ({@link toParamTypeRef}). */
  private emitOutputTempVarOfType(type: TypeReference): string {
    const name = `__output_tmp_${this.tempVarCounter++}`;
    this.emit(
      `${this.currentStatementIndent}${this.mapTypeRefToCpp(this.toParamTypeRef(type))} ${name};`,
    );
    return name;
  }

  /**
   * Check if a type name refers to a known function block type.
   */
  private isFBType(typeName: string): boolean {
    return this.knownFBTypes.has(typeName.toUpperCase());
  }

  /**
   * When `typeName` (a member's declared type) is also the name of a sibling
   * member in the same scope, return the C++ elaborated-type-specifier keyword
   * (`class `/`struct `) needed so the bare type name isn't resolved to the data
   * member. Returns "" when there's no shadowing or the type isn't a composite.
   */
  private elaboratedTagIfShadowed(
    typeName: string,
    memberNames: Set<string>,
  ): string {
    const u = typeName.toUpperCase();
    if (!memberNames.has(u)) return "";
    // Enums are emitted as `using IEC_X = IEC_ENUM<X>` aliases, which cannot be
    // named with an elaborated `struct`/`class` specifier. They also never need
    // disambiguation here because the member is already mangled (name_).
    if (this.enumTypeMembers.has(u)) return "";
    if (this.knownFBTypes.has(u)) return "class ";
    if (this.knownStructTypes.has(u)) return "struct ";
    return "";
  }

  /**
   * Check if a type name refers to a known interface type.
   */
  private isInterfaceType(typeName: string): boolean {
    return this.knownInterfaceTypes.has(typeName.toUpperCase());
  }

  /** The interfaces named and those they EXTEND (6.6.6.6.1), upper case. */
  private interfaceClosure(names: readonly string[]): string[] {
    return this.ast ? interfaceClosure(this.ast, names) : [];
  }

  /** Whether `typeName` (a block or an interface) implements `ifaceName`. */
  private fbImplementsInterface(typeName: string, ifaceName: string): boolean {
    return this.ast
      ? implementsInterface(this.ast, typeName, ifaceName)
      : false;
  }

  /**
   * Whether a block answers __iec_query: it implements an interface (or a
   * block it EXTENDS does), it EXTENDS a block, a block EXTENDS it, or it is a
   * library block another program may extend.
   */
  private hasTypeQuery(fb: CompilationUnit["functionBlocks"][0]): boolean {
    if (fb.extends || this.fbImplementsInterfaces(fb.name)) return true;
    const name = fb.name.toUpperCase();
    if (
      this.extendedFbNames.has(name) ||
      this.ast?.functionBlocks.some(
        (other) => other.extends?.toUpperCase() === name,
      )
    ) {
      return true;
    }
    return this.options.libraryCompile === true && fb.isFinal !== true;
  }

  /** The block `name` EXTENDS, a program's or a library's. */
  private fbParent(name: string): string | undefined {
    const upper = name.toUpperCase();
    const own = this.ast?.functionBlocks.find(
      (f) => f.name.toUpperCase() === upper,
    );
    return own ? own.extends : this.libraryFbExtends.get(upper);
  }

  /** Whether the block `derived` is `base` or EXTENDS it. */
  private fbIsOrExtends(derived: string, base: string): boolean {
    const wanted = base.toUpperCase();
    const seen = new Set<string>();
    let current: string | undefined = derived;
    while (current !== undefined && !seen.has(current.toUpperCase())) {
      if (current.toUpperCase() === wanted) return true;
      seen.add(current.toUpperCase());
      current = this.fbParent(current);
    }
    return false;
  }

  /** Whether the FB `name`, or one it EXTENDS, IMPLEMENTS an interface. */
  private fbImplementsInterfaces(name: string): boolean {
    return this.ast ? fbInterfaces(this.ast, name).length > 0 : false;
  }

  /**
   * Resolve the declared case of a method name given the type and method name.
   * Returns the declared name if found, or the original name if not.
   */
  private resolveMethodName(typeName: string, methodName: string): string {
    const key = `${typeName.toUpperCase()}.${methodName.toUpperCase()}`;
    return this.methodNameMap.get(key) ?? methodName;
  }

  /**
   * Resolve method name case by searching all known types.
   * Used when the object type is not easily determined (e.g., chained calls).
   */
  private resolveMethodNameGlobal(methodName: string): string {
    const upper = methodName.toUpperCase();
    for (const [key, declaredName] of this.methodNameMap) {
      if (key.endsWith(`.${upper}`)) {
        return declaredName;
      }
    }
    return methodName;
  }

  /**
   * Interface properties, own and inherited, for access through an interface
   * variable (`i.nCount` → `I->get_NCOUNT()`).
   */
  protected registerInterfaceProperties(ast: CompilationUnit): void {
    for (const iface of [...ast.interfaces, ...(ast.libraryInterfaces ?? [])]) {
      for (const name of this.interfaceClosure([iface.name])) {
        for (const prop of findInterface(ast, name)?.properties ?? []) {
          this.propertyNameMap.set(
            `${iface.name.toUpperCase()}.${prop.name.toUpperCase()}`,
            prop.name,
          );
        }
      }
    }
  }

  /** `->` after an interface variable (a reference), `.` after anything else. */
  private memberSeparator(typeName: string | undefined): string {
    return typeName !== undefined && this.isInterfaceType(typeName)
      ? "->"
      : ".";
  }

  /**
   * Resolve a property name from the property name map.
   * Returns the declared property name if the field is a property, undefined otherwise.
   */
  private resolvePropertyName(
    typeName: string | undefined,
    fieldName: string,
  ): string | undefined {
    if (!typeName) return undefined;
    // A property a block inherits through EXTENDS is its own too.
    const seen = new Set<string>();
    let current: string | undefined = typeName;
    while (current !== undefined && !seen.has(current.toUpperCase())) {
      seen.add(current.toUpperCase());
      const key = `${current.toUpperCase()}.${fieldName.toUpperCase()}`;
      const found = this.propertyNameMap.get(key);
      if (found !== undefined) return found;
      current = this.ast
        ? findFunctionBlock(this.ast, current)?.extends
        : undefined;
    }
    return undefined;
  }

  /** The getter's call of a property, and the property's type. */
  private propertyRead(
    typeName: string | undefined,
    fieldName: string,
  ): { code: string; type: string | undefined } | undefined {
    const name = this.resolvePropertyName(typeName, fieldName);
    if (name === undefined || !this.ast) return undefined;
    const upper = name.toUpperCase();
    let type: string | undefined;
    const seen = new Set<string>();
    for (
      let fb = findFunctionBlock(this.ast, typeName!);
      fb && !type && !seen.has(fb.name.toUpperCase());
      fb = fb.extends ? findFunctionBlock(this.ast, fb.extends) : undefined
    ) {
      seen.add(fb.name.toUpperCase());
      type = fb.properties.find((p) => p.name.toUpperCase() === upper)?.type
        .name;
    }
    if (!type)
      for (const i of this.interfaceClosure([typeName!]))
        type ??= findInterface(this.ast, i)?.properties?.find(
          (p) => p.name.toUpperCase() === upper,
        )?.type.name;
    return { code: `get_${name}()`, type };
  }

  /**
   * Resolve the type of a member field on a given FB or struct type.
   * Used for chained access like ctrl.motor.Speed where we need to know
   * motor's type to check if Speed is a property.
   */
  protected resolveMemberType(
    typeName: string | undefined,
    memberName: string,
  ): string | undefined {
    if (!typeName) return undefined;
    if (this.ast) {
      const result = resolveFieldTypeUtil(typeName, memberName, this.ast);
      if (result) return result;
    }
    // Fallback: check library FB field types
    return this.libraryFBFieldTypes.get(
      `${typeName.toUpperCase()}.${memberName.toUpperCase()}`,
    );
  }

  /**
   * Detect if an assignment target is a property write (e.g., m.Speed := 75).
   * Returns the object code prefix and property name if so, undefined otherwise.
   */
  private detectPropertyWrite(
    target: Expression,
  ): { objectCode: string; propertyName: string } | undefined {
    if (target.kind !== "VariableExpression") return undefined;
    const expr = target;
    if (expr.fieldAccess.length === 0) return undefined;

    const nameUpper = expr.name.toUpperCase();
    const lastField = expr.fieldAccess[expr.fieldAccess.length - 1]!;

    // Resolve the type at the point just before the last field
    let currentType: string | undefined;
    if (nameUpper === "THIS") currentType = this.currentFBName;
    else if (nameUpper === "SUPER") currentType = this.currentFBExtends;
    else currentType = this.rootTypeOf(nameUpper);

    // Every step before the last field, in order: an element of an array
    // (`fa[2].prop`) is of the element type.
    const steps: AccessStep[] =
      expr.accessChain && expr.accessChain.length > 0
        ? expr.accessChain
        : [
            ...(expr.subscripts.length > 0
              ? [{ kind: "subscript" as const, indices: expr.subscripts }]
              : []),
            ...expr.fieldAccess.map((name) => ({
              kind: "field" as const,
              name,
            })),
          ];
    const last = steps[steps.length - 1];
    if (last?.kind !== "field") return undefined;
    for (const [i, step] of steps.slice(0, -1).entries()) {
      if (!currentType) break;
      if (step.kind === "field") {
        currentType = this.resolveMemberType(currentType, step.name);
      } else if (step.kind === "subscript") {
        currentType = this.elementTypeName(
          currentType,
          undefined,
          nameUpper,
          steps.slice(0, i + 1),
        );
      }
      // (p^: the declared type of a pointer is what it points to)
    }

    if (!currentType) return undefined;
    const propName = this.resolvePropertyName(currentType, lastField);
    if (!propName) return undefined;

    // Build the object code (everything except the last field)
    let objectCode: string;
    if (nameUpper === "THIS") {
      objectCode = "this->";
      let ct: string | undefined = this.currentFBName;
      for (let i = 0; i < expr.fieldAccess.length - 1; i++) {
        const f = expr.fieldAccess[i]!;
        const ft = this.resolveMemberType(ct, f);
        objectCode += (this.needsFieldMangling(f, ft, ct) ? `${f}_` : f) + ".";
        ct = ft;
      }
    } else if (nameUpper === "SUPER" && this.currentFBExtends) {
      objectCode = this.currentFBExtends + "::";
      let ct: string | undefined = this.currentFBExtends;
      for (let i = 0; i < expr.fieldAccess.length - 1; i++) {
        const f = expr.fieldAccess[i]!;
        const ft = this.resolveMemberType(ct, f);
        objectCode += (this.needsFieldMangling(f, ft, ct) ? `${f}_` : f) + ".";
        ct = ft;
      }
    } else {
      // Generate a VariableExpression with fieldAccess trimmed to all-but-last
      // Also trim the accessChain if present
      const baseExpr: VariableExpression = {
        ...expr,
        fieldAccess: expr.fieldAccess.slice(0, -1),
      };
      if (expr.accessChain) {
        const trimmed = this.trimLastFieldFromAccessChain(expr.accessChain);
        if (trimmed) {
          baseExpr.accessChain = trimmed;
        } else {
          delete baseExpr.accessChain;
        }
      }
      objectCode =
        this.referencedInstance(
          baseExpr,
          this.generateVariableExpression(baseExpr),
        ) + this.memberSeparator(currentType);
    }

    return { objectCode, propertyName: propName };
  }

  /**
   * Read one part of a bit-field variable.
   *
   * `index` counts parts from the least significant end, so the shift is the
   * part's own width times its index: `Do.%B3` is `(Do >> 24) & 0xFF`. All of
   * it is done in 64 bits, so a shift of 32 or more is well defined.
   */
  private partialAccessRead(base: string, part: PartialAccess): string {
    const shift = part.index * part.widthBits;
    const mask =
      part.widthBits === 1
        ? "1"
        : `0x${((1n << BigInt(part.widthBits)) - 1n).toString(16).toUpperCase()}ULL`;
    return `((static_cast<uint64_t>(${base}) >> ${shift}) & ${mask})`;
  }

  /**
   * The right-hand side of a partial-access write: the whole variable with one
   * part replaced. Clears the part's bits, then ORs the value in masked to the
   * part's width, so a wider value cannot corrupt its neighbours. A bit keeps
   * `value ? 1 : 0`.
   */
  private partialAccessWrite(
    base: string,
    value: string,
    part: PartialAccess,
  ): string {
    const shift = part.index * part.widthBits;
    if (part.widthBits === 1) {
      return `(${base} & ~(1ULL << ${shift})) | ((${value} ? 1ULL : 0ULL) << ${shift})`;
    }
    const mask = `0x${((1n << BigInt(part.widthBits)) - 1n).toString(16).toUpperCase()}ULL`;
    return `(${base} & ~(${mask} << ${shift})) | ((static_cast<uint64_t>(${value}) & ${mask}) << ${shift})`;
  }

  /**
   * Remove the last field step from an access chain (for bit access / property trim).
   * Returns undefined if the chain becomes empty.
   */
  private trimLastFieldFromAccessChain(
    chain: AccessStep[],
  ): AccessStep[] | undefined {
    const trimmed = [...chain];
    for (let i = trimmed.length - 1; i >= 0; i--) {
      if (trimmed[i]!.kind === "field") {
        trimmed.splice(i, 1);
        break;
      }
    }
    return trimmed.length > 0 ? trimmed : undefined;
  }

  /**
   * Check if a type name refers to any user-defined type (FB, interface, or struct/UDT).
   * These types should NOT get the IEC_ prefix.
   */
  protected isUserDefinedType(typeName: string): boolean {
    const upper = typeName.toUpperCase();
    return (
      this.knownFBTypes.has(upper) ||
      this.knownInterfaceTypes.has(upper) ||
      this.knownStructTypes.has(upper) ||
      this.knownProgramTypes.has(upper)
    );
  }

  /**
   * Enter a new scope for code generation. Populates currentScopeVarTypes
   * from the variable blocks of a program or function block.
   */
  private enterScope(
    varBlocks: CompilationUnit["programs"][0]["varBlocks"],
  ): void {
    this.currentScopeVarTypes.clear();
    this.currentScopeVarRefKinds.clear();
    this.currentScopeDeclaredNames.clear();
    this.currentScopeVarTypeRefs.clear();
    this.memberMangledNames.clear();
    // The top-level VAR_GLOBAL lists (GVL files) are in every scope, below
    // the POU's own names: their types resolve member access and calls
    // (`gx(x := 1)`, `ga[2]()`). They are emitted under their own names.
    for (const block of this.ast?.globalVarBlocks ?? []) {
      for (const decl of block.declarations) {
        for (const name of decl.names) {
          const upper = name.toUpperCase();
          this.currentScopeVarTypes.set(upper, decl.type.name);
          this.currentScopeVarTypeRefs.set(upper, decl.type);
          if (
            decl.type.referenceKind !== undefined &&
            decl.type.referenceKind !== "none"
          ) {
            this.currentScopeVarRefKinds.set(upper, decl.type.referenceKind);
          }
        }
      }
    }
    for (const block of varBlocks) {
      for (const decl of block.declarations) {
        const cppType = this.isUserDefinedType(decl.type.name)
          ? decl.type.name
          : `IEC_${decl.type.name}`;
        decl.names.forEach((name, i) => {
          this.currentScopeVarTypes.set(name.toUpperCase(), decl.type.name);
          const declared = decl.declaredNames?.[i];
          if (declared !== undefined) {
            this.currentScopeDeclaredNames.set(name.toUpperCase(), declared);
          }
          this.currentScopeVarTypeRefs.set(name.toUpperCase(), decl.type);
          if (
            decl.type.referenceKind !== undefined &&
            decl.type.referenceKind !== "none"
          ) {
            this.currentScopeVarRefKinds.set(
              name.toUpperCase(),
              decl.type.referenceKind,
            );
          }
          // Detect member name collisions with type name (GCC -Wchanges-meaning)
          if (
            this.isUserDefinedType(decl.type.name) &&
            name.toUpperCase() === cppType.toUpperCase()
          ) {
            this.memberMangledNames.set(name.toUpperCase(), `${name}_`);
          }
          // Detect member name collisions with interface method names
          if (this.currentFBInterfaceMethods.has(name.toUpperCase())) {
            this.memberMangledNames.set(name.toUpperCase(), `${name}_`);
          }
        });
      }
    }
  }

  /**
   * Exit the current scope, clearing variable type tracking.
   */
  private exitScope(): void {
    this.currentScopeVarTypes.clear();
    this.currentScopeDeclaredNames.clear();
  }

  /** Write out a set of user-defined type declarations. */
  private emitTypeDeclarations(types: CompilationUnit["types"]): void {
    if (types.length === 0) return;
    const typeRegistry = new TypeRegistry();
    typeRegistry.registerTypes(types);
    const typeCodeGen = new TypeCodeGenerator({
      indent: this.options.indent,
      lineEnding: this.options.lineEnding,
      emitChunkMarkers: this.options.emitChunkMarkers ?? false,
      // Struct fields must mangle by the same rule as everything else that
      // names them, and only codegen knows the FB / program type names.
      isUserDefinedType: (t): boolean => this.isUserDefinedType(t),
      // Types are emitted in batches: a struct here may nest one with a layout
      // table from a library or from an earlier batch.
      externalStructs: [
        ...this.libraryDescribedStructs.values(),
        ...this.describedProjectStructs,
      ],
      // The library's enumerations, and the project's: a struct held back to a
      // later batch (one with a library type in it) names enumerations an
      // earlier batch emitted, which its layout table and its forceable
      // IEC_<Name> fields must still know as enumerations.
      externalEnums: [
        ...this.libraryEnumNames,
        ...(this.ast?.types ?? [])
          .filter((t) => t.definition.kind === "EnumDefinition")
          .map((t) => t.name),
      ],
      // Element defaults qualify bare enumerators by the same lookup as every
      // other expression: the library's enumerations and all of the project's.
      enumMembers: this.enumMemberToType,
    });
    const typeCode = typeCodeGen.generateFromRegistry(typeRegistry);
    for (const t of typeCodeGen.describedTypes)
      this.describedStructTypes.add(t);
    this.typeDescriptorDefinitions.push(...typeCodeGen.descriptorDefinitions);
    for (const t of types) {
      if (typeCodeGen.describedTypes.has(t.name.toUpperCase())) {
        this.describedProjectStructs.push({
          name: t.name,
          ...(t.declaredName !== undefined
            ? { declaredName: t.declaredName }
            : {}),
        });
      }
    }
    // A struct with no layout table is not an error — it compiles and runs, and
    // a program that never puts it on a generic pin is unaffected. It IS worth
    // saying, because the symptom otherwise is a null `TYPEDESC` at run time
    // with nothing anywhere to explain it.
    for (const u of typeCodeGen.undescribedTypes) {
      this.codegenWarnings.push({
        message:
          `STRUCT '${u.typeName}' has no member layout, so a block given one on ` +
          `an ANY pin cannot walk it: member '${u.member}' cannot be described — ` +
          `${u.reason}`,
      });
    }
    for (const line of typeCode.split(this.options.lineEnding)) {
      this.emitHeader(line);
    }
  }

  /** Release each held-back type once every class it holds has been emitted. */
  private emitFbBearingTypes(emittedFBs: Set<string>): void {
    const ready = this.pendingFbBearingTypes.filter((td) => {
      const deps = this.fbBearingTypeDeps.get(td.name.toUpperCase());
      return !deps || [...deps].every((d) => emittedFBs.has(d));
    });
    if (ready.length === 0) return;
    this.pendingFbBearingTypes = this.pendingFbBearingTypes.filter(
      (td) => !ready.includes(td),
    );
    this.emitTypeDeclarations(ready);
  }

  /**
   * Structures that reach a type a LIBRARY declares — an enumeration or a
   * structure out of a `.stlib`.
   *
   * Library chunks are injected after the user's types, so a structure naming
   * one was emitted before its declaration and C++ reported it undeclared. A
   * structure holding a library FUNCTION BLOCK never hit this —
   * `collectFbBearingTypes` already defers that one. Nothing to wait for
   * beyond the library section, so these carry no dependency set.
   */
  private collectLibraryTypeBearingTypes(ast: CompilationUnit): Set<string> {
    if (this.libraryTypeNames.size === 0) return new Set();

    // Every definition kind can name a library type, not just a structure: an
    // alias IS a type reference, an array names its element, a subrange or
    // typed enum names its base. Each is its own declaration, so each can land
    // ahead of the library section.
    const referenced = new Map<string, string[]>();
    for (const td of ast.types) {
      const names: string[] = [];
      const definition = td.definition;
      switch (definition.kind) {
        case "StructDefinition":
          // STRUCT EXTENDS a library structure: the base class first.
          if (definition.extends !== undefined) names.push(definition.extends);
          for (const field of definition.fields) {
            names.push(field.type.name);
            if (field.type.elementTypeName)
              names.push(field.type.elementTypeName);
          }
          break;
        case "ArrayDefinition":
          names.push(definition.elementType.name);
          if (definition.elementType.elementTypeName) {
            names.push(definition.elementType.elementTypeName);
          }
          break;
        case "SubrangeDefinition":
          names.push(definition.baseType.name);
          break;
        case "EnumDefinition":
          if (definition.baseType) names.push(definition.baseType.name);
          break;
        default:
          // A bare `TypeReference` is an alias for the type it names.
          names.push(definition.name);
          if (definition.elementTypeName)
            names.push(definition.elementTypeName);
          break;
      }
      referenced.set(
        td.name.toUpperCase(),
        names.map((name) => name.toUpperCase()),
      );
    }

    const found = new Set<string>();
    const visit = (name: string, seen: Set<string>): boolean => {
      if (found.has(name)) return true;
      if (seen.has(name)) return false;
      seen.add(name);
      for (const candidate of referenced.get(name) ?? []) {
        if (this.libraryTypeNames.has(candidate) || visit(candidate, seen)) {
          found.add(name);
          return true;
        }
      }
      return false;
    };
    for (const name of referenced.keys()) visit(name, new Set());
    return found;
  }

  /**
   * Structures that reach a function block instance, mapped to the classes
   * they need declared first. A member held by value needs the complete type,
   * so such a structure cannot precede the class it holds.
   */
  private collectFbBearingTypes(
    ast: CompilationUnit,
  ): Map<string, Set<string>> {
    const fields = new Map<string, VarDeclaration[]>();
    for (const td of ast.types) {
      if (td.definition.kind === "StructDefinition") {
        fields.set(td.name.toUpperCase(), td.definition.fields);
      }
    }
    const found = new Map<string, Set<string>>();
    const visit = (name: string, seen: Set<string>): Set<string> => {
      const done = found.get(name);
      if (done) return done;
      const blocks = new Set<string>();
      if (seen.has(name)) return blocks;
      seen.add(name);
      for (const field of fields.get(name) ?? []) {
        const type = field.type.name.toUpperCase();
        const element = field.type.elementTypeName?.toUpperCase();
        for (const candidate of [type, element]) {
          if (candidate === undefined) continue;
          if (this.knownFBTypes.has(candidate)) blocks.add(candidate);
          else for (const inner of visit(candidate, seen)) blocks.add(inner);
        }
      }
      if (blocks.size > 0) found.set(name, blocks);
      return blocks;
    };
    for (const name of fields.keys()) visit(name, new Set());
    return found;
  }

  /** Upper-cased element type of an array type, through nested and named arrays; the type itself otherwise. */
  private arrayBaseTypeName(typeName: string): string {
    let current = typeName.toUpperCase();
    for (let depth = 0; depth < MAX_TYPE_ALIAS_DEPTH && this.ast; depth++) {
      const element = resolveArrayElementTypeUtil(current, this.ast);
      if (element === undefined) break;
      current = element.toUpperCase();
    }
    return current;
  }

  /**
   * Topologically sort function blocks so that FBs containing instances of
   * other FBs, directly or as array elements, are emitted after their
   * dependencies (Kahn's algorithm).
   */
  private topologicalSortFBs(
    fbs: CompilationUnit["functionBlocks"],
  ): CompilationUnit["functionBlocks"] {
    if (fbs.length <= 1) return fbs;

    // Build name → FB mapping
    const fbMap = new Map<string, (typeof fbs)[0]>();
    for (const fb of fbs) {
      fbMap.set(fb.name.toUpperCase(), fb);
    }

    // Build adjacency: fbName → set of FB names it depends on (has as members)
    const deps = new Map<string, Set<string>>();
    for (const fb of fbs) {
      const fbDeps = new Set<string>();
      for (const block of fb.varBlocks) {
        for (const decl of block.declarations) {
          const typeName = this.arrayBaseTypeName(decl.type.name);
          if (fbMap.has(typeName) && typeName !== fb.name.toUpperCase()) {
            fbDeps.add(typeName);
          }
          // A structure holding an instance is emitted with those classes, so
          // a block using it has to follow them too.
          for (const held of this.fbBearingTypeDeps.get(typeName) ?? []) {
            if (fbMap.has(held) && held !== fb.name.toUpperCase()) {
              fbDeps.add(held);
            }
          }
        }
      }
      // Also check EXTENDS (parent FB must come first)
      if (fb.extends) {
        const parentUpper = fb.extends.toUpperCase();
        if (fbMap.has(parentUpper)) {
          fbDeps.add(parentUpper);
        }
      }
      deps.set(fb.name.toUpperCase(), fbDeps);
    }

    // Kahn's algorithm
    const inDegree = new Map<string, number>();
    for (const fb of fbs) {
      inDegree.set(
        fb.name.toUpperCase(),
        deps.get(fb.name.toUpperCase())!.size,
      );
    }

    const queue: string[] = [];
    for (const [name, degree] of inDegree) {
      if (degree === 0) queue.push(name);
    }

    const sorted: (typeof fbs)[0][] = [];
    while (queue.length > 0) {
      const name = queue.shift()!;
      sorted.push(fbMap.get(name)!);

      // Reduce in-degree for FBs that depend on this one
      for (const [fbName, fbDeps] of deps) {
        if (fbDeps.has(name)) {
          fbDeps.delete(name);
          const newDeg = inDegree.get(fbName)! - 1;
          inDegree.set(fbName, newDeg);
          if (newDeg === 0) queue.push(fbName);
        }
      }
    }

    // If cycle detected, append remaining in original order
    if (sorted.length < fbs.length) {
      for (const fb of fbs) {
        if (!sorted.includes(fb)) {
          sorted.push(fb);
        }
      }
    }

    return sorted;
  }

  /**
   * Check if a function call statement is actually an FB invocation.
   * Returns the FB type name if it is, undefined otherwise.
   *
   * `isElementCall` distinguishes `units[0]()` from `units()`: there the
   * declared type is the array, so the instance type is its element type.
   */
  /**
   * `pl.c[1].Cooling(IN := r)`: a function block that is a member of a
   * structure or block element (IEC 61131-3 Table 11 7) called as an
   * instance, not a method: the call of the instance the path lands on.
   */
  private memberBlockCall(
    call: MethodCallExpression,
  ): FunctionCallExpression | undefined {
    const obj = call.object;
    if (obj.kind !== "VariableExpression") return undefined;
    // a method of the object is called as a method (fbs[1].Draw())
    const root = this.currentScopeVarTypeRefs.get(obj.name.toUpperCase());
    const objType =
      root !== undefined
        ? resolveAccessType(root, obj, this.accessLookup)
        : undefined;
    if (this.findMethodDecl(objType?.name, call.methodName) !== undefined) {
      return undefined;
    }
    const instance: VariableExpression = {
      ...obj,
      fieldAccess: [...obj.fieldAccess, call.methodName],
      ...(obj.accessChain !== undefined
        ? {
            accessChain: [
              ...obj.accessChain,
              { kind: "field" as const, name: call.methodName },
            ],
          }
        : {}),
    };
    if (this.getFBInvocationType(obj.name, instance) === undefined) {
      return undefined;
    }
    return {
      kind: "FunctionCallExpression",
      sourceSpan: call.sourceSpan,
      functionName: obj.name,
      arguments: call.arguments,
      instance,
    };
  }

  /**
   * `THIS^.t(IN := r)`, `SUPER^.t(...)`: an instance of the own block or of a
   * base, called; not a method. The names of both are one set (IEC 61131-3
   * 6.6.7.2.9 rule 3), so both are reached through THIS.
   */
  private ownBlockCall(
    call: FunctionCallExpression,
  ): FunctionCallExpression | undefined {
    const parts = call.functionName.split(".");
    if (
      call.instance !== undefined ||
      this.currentFBName === undefined ||
      parts.length < 2 ||
      !/^(THIS|SUPER)$/i.test(parts[0]!)
    ) {
      return undefined;
    }
    const functionName = ["THIS", ...parts.slice(1)].join(".");
    if (this.getFBInvocationType(functionName) === undefined) return undefined;
    return {
      ...call,
      functionName,
      instance: {
        kind: "VariableExpression",
        sourceSpan: call.sourceSpan,
        name: "THIS",
        subscripts: [],
        fieldAccess: parts.slice(1),
        isDereference: false,
      },
    };
  }

  private getFBInvocationType(
    functionName: string,
    instance?: Expression,
  ): string | undefined {
    const isElementCall = instance !== undefined;
    // A block reached through a path (`a.b[i]`, `rf^`, `s.r^`): the type the
    // path lands on, references dereferenced (IEC 61131-3 6.4.4.10.3).
    if (instance?.kind === "VariableExpression") {
      const root = this.currentScopeVarTypeRefs.get(
        instance.name.toUpperCase(),
      );
      const landed =
        root !== undefined
          ? resolveAccessType(root, instance, this.accessLookup)
          : undefined;
      if (
        landed !== undefined &&
        ["none", "reference_to"].includes(landed.referenceKind ?? "none") &&
        this.isFBType(landed.name)
      ) {
        return landed.name;
      }
    }
    const declaredType =
      this.currentScopeVarTypes.get(functionName.toUpperCase()) ??
      this.fileScopeGlobalTypes().get(functionName.toUpperCase()) ??
      (instance === undefined &&
      !this.isVariableInScope(functionName.toUpperCase())
        ? this.byNameProgram(functionName)?.programType
        : undefined);
    if (!declaredType) {
      // A block reached through a structure: walk the members to its type.
      // A method name resolves to no member, so a method call falls through.
      if (!functionName.includes(".")) return undefined;
      const parts = functionName.split(".");
      let walked =
        parts[0] === "THIS"
          ? this.currentFBName
          : this.currentScopeVarTypes.get(parts[0]!.toUpperCase());
      for (let i = 1; i < parts.length && walked; i++) {
        walked = this.resolveMemberType(walked, parts[i]!);
      }
      return walked && this.isFBType(walked) ? walked : undefined;
    }
    const varType = isElementCall
      ? this.ast
        ? resolveArrayElementTypeUtil(declaredType, this.ast)
        : undefined
      : declaredType;
    if (
      varType &&
      (this.isFBType(varType) ||
        this.knownProgramTypes.has(varType.toUpperCase()))
    ) {
      return varType;
    }
    return undefined;
  }

  /**
   * Extract implicit EN/ENO arguments from a function/FB call.
   * Returns the EN condition expression, ENO target variable, and the
   * remaining arguments with EN/ENO stripped out.
   */
  private extractEnEno(args: Argument[]): {
    enExpr: string | null;
    enoVar: string | null;
    enoNegated: boolean;
    filteredArgs: Argument[];
  } {
    let enExpr: string | null = null;
    let enoVar: string | null = null;
    let enoNegated = false;
    const filteredArgs: Argument[] = [];

    for (const arg of args) {
      const nameUpper = arg.name?.toUpperCase();
      if (nameUpper === "EN" && !arg.isOutput) {
        enExpr = this.generateExpression(arg.value);
      } else if (nameUpper === "ENO" && arg.isOutput) {
        enoVar = this.generateExpression(arg.value);
        enoNegated = arg.negated === true; // NOT ENO => v (IEC 61131-3 Figure 10 c)
      } else {
        filteredArgs.push(arg);
      }
    }

    return { enExpr, enoVar, enoNegated, filteredArgs };
  }

  /**
   * Check if a function call argument list contains EN or ENO implicit parameters.
   */
  private hasEnEno(args: Argument[]): boolean {
    return args.some((a) => {
      const n = a.name?.toUpperCase();
      return (n === "EN" && !a.isOutput) || (n === "ENO" && a.isOutput);
    });
  }

  /**
   * Emit an EN/ENO wrapper around a body-emitting callback.
   *
   * Two ENO sinks are reflected uniformly:
   *   - `enoVar`              — the caller's `ENO => var` binding, if any.
   *   - `instanceEnoTarget`   — the FB instance's implicit ENO member
   *                             (e.g. `inst.ENO`), passed for FB calls so
   *                             `IF inst.ENO THEN ...` reads the right
   *                             value.  null for plain function calls.
   *
   * Both sinks are written every time so they can't carry stale values
   * across calls.  Per IEC 61131-3 §6.4.1.3, ENO defaults to TRUE when
   * EN is omitted — so an unguarded call writes TRUE to every sink it
   * has, which also overwrites any FALSE left behind by a prior gated
   * invocation.
   */
  private emitEnEnoWrapper(
    indent: string,
    enExpr: string | null,
    enoVar: string | null,
    emitBody: (bodyIndent: string) => void,
    instanceEnoTarget: string | null = null,
    enoNegated = false,
  ): void {
    const writeTargets = (atIndent: string, value: boolean): void => {
      if (enoVar !== null) {
        this.emit(`${atIndent}${enoVar} = ${enoNegated ? !value : value};`);
      }
      if (instanceEnoTarget !== null) {
        this.emit(`${atIndent}${instanceEnoTarget} = ${value};`);
      }
    };

    if (enExpr !== null) {
      const bodyIndent = indent + this.options.indent;
      this.emit(`${indent}if (${enExpr}) {`);
      emitBody(bodyIndent);
      writeTargets(bodyIndent, true);
      this.emit(`${indent}} else {`);
      writeTargets(bodyIndent, false);
      this.emit(`${indent}}`);
    } else {
      emitBody(indent);
      writeTargets(indent, true);
    }
  }

  /**
   * Generate code for an FB invocation.
   * Pattern: assign inputs → call operator() → capture outputs
   */
  private generateFBInvocation(
    call: FunctionCallExpression,
    indent: string,
  ): void {
    const rawName = this.resolveVariableBaseName(call.functionName);

    // An instance held in a shared global (the global or an element of it) is
    // called in place under that global's lock.
    const instanceExpr: VariableExpression =
      call.instance?.kind === "VariableExpression"
        ? call.instance
        : {
            kind: "VariableExpression",
            sourceSpan: call.sourceSpan,
            name: call.functionName,
            subscripts: [],
            fieldAccess: [],
            isDereference: false,
          };
    // A block instance reached through a REFERENCE TO is called on the
    // instance it refers to.
    const instanceCode = (): string =>
      call.instance !== undefined
        ? this.referencedInstance(
            call.instance,
            this.generateExpression(call.instance),
          )
        : rawName.includes(".")
          ? this.dottedInstanceName(rawName, call.sourceSpan)
          : this.referencedInstance(
              instanceExpr,
              this.instanceBaseName(rawName),
            );

    // EN FALSE: the block is not called and no input or output is passed
    // (IEC 61131-3 6.6.1.5: IF EN THEN call; ENO := TRUE; ELSE ENO := FALSE)
    const enArg = call.arguments.find(
      (a) => a.name?.toUpperCase() === "EN" && !a.isOutput,
    );
    if (enArg !== undefined) {
      const enoArg = call.arguments.find(
        (a) => a.name?.toUpperCase() === "ENO" && a.isOutput,
      );
      const inner = indent + this.options.indent;
      this.emit(`${indent}if (${this.generateExpression(enArg.value)}) {`);
      this.generateFBInvocation(
        { ...call, arguments: call.arguments.filter((a) => a !== enArg) },
        inner,
      );
      this.emit(`${indent}} else {`);
      if (this.isGlobalAccess(instanceExpr)) {
        const lockUpper = instanceExpr.name.toUpperCase();
        const target = this.renderUnderLock(lockUpper, inner, () =>
          this.referencedInstance(
            instanceExpr,
            this.renderAccessTail("(*__glk)", instanceExpr, lockUpper),
          ),
        );
        this.emit(
          `${inner}${this.globalRefOf(instanceExpr.name)!.acc}with_lock([&](auto* __glk){ ${target}.ENO = false; });`,
        );
      } else {
        this.emit(`${inner}${instanceCode()}.ENO = false;`);
      }
      if (enoArg !== undefined) {
        this.emitCaptureToLvalue(
          enoArg.value,
          enoArg.negated === true ? "true" : "false",
          inner,
        );
      }
      this.emit(`${indent}}`);
      return;
    }

    if (this.isGlobalAccess(instanceExpr)) {
      const instanceFbType = this.getFBInvocationType(
        call.functionName,
        call.instance,
      );
      this.withCallLock(
        this.callNeedsCallLock(
          call,
          instanceFbType,
          instanceExpr.name.toUpperCase(),
        ),
        indent,
        (inner) =>
          this.generateLockedFBInvocation(
            call,
            instanceExpr.name.toUpperCase(),
            this.globalRefOf(instanceExpr.name)!,
            instanceExpr,
            instanceFbType,
            inner,
          ),
      );
      return;
    }

    // An in-out bound to a shared global is bound to the global's own storage
    // with the call under that global's lock; a block that takes a global's
    // lock itself is called under the call lock as well (withCallLock).
    const lockFbType = this.getFBInvocationType(
      call.functionName,
      call.instance,
    );
    const boundGlobal = this.fbInoutBoundGlobal(call, lockFbType);
    if (boundGlobal !== undefined && lockFbType !== undefined) {
      this.withCallLock(
        this.callNeedsCallLock(
          call,
          lockFbType,
          boundGlobal.name.toUpperCase(),
        ),
        indent,
        (inner) => {
          let target = instanceCode();
          if (call.instance !== undefined && this.mayTakeLock(call.instance)) {
            const ptr = `__gfi${this.tempVarCounter++}`;
            this.emit(`${inner}auto* ${ptr} = &(${target});`);
            target = `(*${ptr})`;
          }
          this.generateLockedFBInvocation(
            call,
            boundGlobal.name.toUpperCase(),
            this.globalRefOf(boundGlobal.name)!,
            target,
            lockFbType,
            inner,
          );
        },
      );
      return;
    }

    // `units[0](…)` invokes an element rather than a bare instance: the target
    // is the subscripted expression, and the FB type is the array's element
    // type. Everything below (input assignment, the call, inout copy-back,
    // output capture) then works against that expression unchanged.
    // A shared global's mutex is bypassed here for the same reason binding one
    // to an inout bypasses it: the caller holds the instance across the call,
    // so a lock spanning it would not be the thing protecting it.
    const instanceName = instanceCode();

    // Extract implicit EN/ENO parameters
    const { enExpr, enoVar, enoNegated, filteredArgs } = this.extractEnEno(
      call.arguments,
    );

    // Resolve FB type for positional argument mapping
    const fbTypeName = this.getFBInvocationType(
      call.functionName,
      call.instance,
    );
    const inputParamNames = fbTypeName
      ? this.fbInputParams.get(fbTypeName.toUpperCase())
      : undefined;

    // A function-block inout is bound to the caller's instance rather than
    // given a copy of it.
    const refInoutBind = fbTypeName
      ? this.fbRefInoutParams.get(fbTypeName.toUpperCase())
      : undefined;

    // Value in-outs bound to the caller's variable itself (by reference): the
    // address is taken ONCE, before the call, so an index the call changes
    // does not move the binding, and two in-outs naming one variable are one
    // variable. `slot` is the call's own copy where the actual is of another
    // type (empty otherwise), copied back after the call.
    const boundInouts = new Map<Argument, { ptr: string; slot: string }>();
    // Value in-outs whose actual cannot be bound (a bit, a shared global): the
    // call's own copy, copied in before and back after (`tmp`).
    const copiedInouts = new Map<Argument, string>();
    const valueInouts = fbTypeName
      ? this.valueInoutsOf(fbTypeName)
      : new Set<string>();
    const constantInouts =
      fbTypeName !== undefined
        ? this.fbConstantInoutParams.get(fbTypeName.toUpperCase())
        : undefined;
    const fbClass =
      fbTypeName !== undefined ? this.mapVarTypeToCpp(fbTypeName) : "";

    // Which parameter each argument fills. A named one says so; the rest take
    // the slots the named ones left, in declaration order.
    const slotOf = new Map<Argument, string>();
    const claimed = new Set<string>();
    for (const arg of filteredArgs) {
      if (arg.name) claimed.add(arg.name.toUpperCase());
    }
    const order =
      (fbTypeName
        ? this.fbParamOrder.get(fbTypeName.toUpperCase())
        : undefined) ??
      inputParamNames ??
      [];
    let nextSlot = 0;
    for (const arg of filteredArgs) {
      if (arg.name) {
        slotOf.set(arg, arg.name);
        continue;
      }
      while (nextSlot < order.length && claimed.has(order[nextSlot]!))
        nextSlot++;
      if (nextSlot >= order.length) continue;
      slotOf.set(arg, order[nextSlot]!);
      claimed.add(order[nextSlot]!);
      nextSlot++;
    }

    // An ARRAY[*] in-out bound to a shared global here (the block takes a
    // global lock, so the call cannot run under this one) views a copy that
    // is stored back after the call.
    const vlaGlobalCopies: Array<{ target: VariableExpression; tmp: string }> =
      [];
    const vlaParams = fbTypeName
      ? this.fbVlaInoutParams.get(fbTypeName.toUpperCase())
      : undefined;

    // Assign input parameters (named or positional)
    let positionalIndex = 0;
    for (const arg of filteredArgs) {
      if (arg.isOutput) continue;
      const paramName = slotOf.get(arg);
      const v = arg.value;

      if (
        paramName &&
        vlaParams?.has(paramName.toUpperCase()) === true &&
        v.kind === "VariableExpression" &&
        this.isGlobalAccess(v)
      ) {
        const tmp = `__gva${this.tempVarCounter++}`;
        this.emit(`${indent}auto ${tmp} = ${this.generateExpression(v)};`);
        this.emit(
          `${indent}${instanceName}.${this.fbParamMemberName(paramName, fbTypeName)} = ${tmp};`,
        );
        vlaGlobalCopies.push({ target: v, tmp });
      } else if (paramName && refInoutBind?.has(paramName.toUpperCase())) {
        this.emit(
          `${indent}${instanceName}.${this.fbParamMemberName(paramName, fbTypeName)} = ${this.generateAddressOf(arg.value)};`,
        );
      } else if (
        paramName &&
        valueInouts.has(paramName.toUpperCase()) &&
        this.inoutBindsByReference(arg.value)
      ) {
        const ptr = `__io${this.tempVarCounter++}`;
        const slot = `__ios${this.tempVarCounter++}`;
        const member = this.fbParamMemberName(paramName, fbTypeName);
        this.emit(
          `${indent}auto* ${ptr} = ${this.generateAddressOf(arg.value)};`,
        );
        this.emit(
          `${indent}strucpp::inout_slot_t<decltype(${fbClass}::${member}), decltype(*${ptr})> ${slot};`,
        );
        this.emit(
          `${indent}strucpp::iec_inout_bind(${instanceName}.${member}, *${ptr}, ${slot});`,
        );
        boundInouts.set(arg, { ptr, slot });
        if (!arg.name) positionalIndex++;
      } else if (
        paramName !== undefined &&
        valueInouts.has(paramName.toUpperCase())
      ) {
        // Not bindable: the call's own copy, beside the call.
        const tmp = `__iot${this.tempVarCounter++}`;
        const member = this.fbParamMemberName(paramName, fbTypeName);
        this.emit(
          `${indent}strucpp::inout_value_t<decltype(${fbClass}::${member})> ${tmp};`,
        );
        const value = this.generateArgumentValue(
          paramName,
          arg.value,
          fbTypeName,
        );
        // A VAR_IN_OUT CONSTANT: by_cref refuses a literal or string longer
        // than the in-out holds, which an assignment would cut short.
        this.emit(
          constantInouts?.has(paramName.toUpperCase())
            ? `${indent}${tmp} = strucpp::by_cref<strucpp::inout_value_t<decltype(${fbClass}::${member})>>(${value});`
            : `${indent}${tmp} = ${value};`,
        );
        this.emit(`${indent}${instanceName}.${member}.bind(${tmp});`);
        copiedInouts.set(arg, tmp);
        if (arg.name === undefined) positionalIndex++;
      } else if (paramName && this.isOutputParam(fbTypeName, paramName)) {
        // An output filled positionally reads back after the call, not before.
        this.emit(
          `${indent}// WARNING: positional argument ${positionalIndex} could not be resolved`,
        );
        positionalIndex++;
      } else if (paramName && this.isReferenceToMember(fbTypeName, paramName)) {
        // A REFERENCE TO input is bound to the argument (CODESYS "Data Type:
        // REFERENCE TO"), or to what a REFERENCE TO argument refers to.
        this.emit(
          `${indent}${instanceName}.${this.fbParamMemberName(paramName, fbTypeName)}.bind(${this.referenceBindTarget(arg.value)});`,
        );
        if (!arg.name) positionalIndex++;
      } else if (paramName) {
        this.emit(
          `${indent}${instanceName}.${this.fbParamMemberName(paramName, fbTypeName)} = ${this.generateArgumentValue(paramName, arg.value, fbTypeName)};`,
        );
        if (!arg.name) positionalIndex++;
      } else {
        // Positional argument without type info — emit as warning comment
        this.emit(
          `${indent}// WARNING: positional argument ${positionalIndex} could not be resolved`,
        );
        positionalIndex++;
      }
    }

    // A value in-out this call leaves out works on the stored binding.
    const unbound = this.omittedValueInouts(valueInouts, slotOf, fbTypeName);

    // Call the FB/program execution body, wrapped with EN/ENO logic.
    // Pass the FB instance's ENO field so source code can read
    // `inst.ENO` after the invocation and see the right value.
    this.emitEnEnoWrapper(
      indent,
      enExpr,
      enoVar,
      (bi) => {
        for (const m of unbound) {
          this.emit(`${bi}${instanceName}.${m}.require();`);
        }
        if (
          fbTypeName !== undefined &&
          this.taskedFbTypes().has(fbTypeName.toUpperCase())
        ) {
          // an instance its own task runs: the call passes its inputs only
          this.emit(`${bi}if (!${instanceName}.__STRUCPP_TASKED) {`);
          this.emitPOUCallLine(
            instanceName,
            call.functionName,
            bi + this.options.indent,
          );
          this.emit(`${bi}}`);
        } else {
          this.emitPOUCallLine(instanceName, call.functionName, bi);
        }
      },
      `${instanceName}.ENO`,
      enoNegated,
    );

    for (const c of vlaGlobalCopies) {
      this.emitGlobalStore(
        c.target,
        this.globalRefOf(c.target.name)!,
        c.tmp,
        indent,
      );
    }

    // A value inout is stored by value and copied in before the call, so it has
    // to be copied back or the callee's writes are lost.
    const inoutParams = fbTypeName
      ? this.fbInoutParams.get(fbTypeName.toUpperCase())
      : undefined;
    const vlaInouts = fbTypeName
      ? this.fbVlaInoutParams.get(fbTypeName.toUpperCase())
      : undefined;
    const refInouts = fbTypeName
      ? this.fbRefInoutParams.get(fbTypeName.toUpperCase())
      : undefined;
    if (inoutParams && inoutParams.size > 0) {
      for (const arg of filteredArgs) {
        if (arg.isOutput) continue;
        const paramName = slotOf.get(arg);
        if (!paramName) continue;
        const upper = paramName.toUpperCase();
        // A variable-length parameter is a view onto the caller's own array,
        // so the callee's writes already landed there. Copying back would
        // assign an ArrayView to the array it points at: no such conversion,
        // and a self-assignment if there were.
        if (vlaInouts?.has(upper)) continue;
        // A function-block inout is a pointer at the caller's own instance, so
        // the callee wrote there directly.
        if (refInouts?.has(upper)) continue;
        const member = this.fbParamMemberName(paramName, fbTypeName);
        const bound = boundInouts.get(arg);
        if (bound) {
          // Bound by reference: the callee wrote the caller's variable. Only a
          // copied-in actual (another type) is copied back, through the
          // address taken before the call.
          this.emit(
            `${indent}strucpp::iec_inout_back(${instanceName}.${member}, *${bound.ptr}, ${bound.slot});`,
          );
          continue;
        }
        // A value in-out copied in is copied back from the call's copy, and
        // its binding to that copy dropped: the copy ends with the call. A
        // VAR_IN_OUT CONSTANT was only read: nothing goes back.
        const copy = copiedInouts.get(arg);
        if (copy !== undefined) {
          if (
            !constantInouts?.has(upper) &&
            !this.emitBitCapture(arg.value, copy, indent)
          ) {
            this.emitCaptureToLvalue(arg.value, copy, indent);
          }
          this.emit(`${indent}${instanceName}.${member}.unbind();`);
          continue;
        }
        // A plain member of a block from an older archive: its own copy.
        const copiedFrom = `${instanceName}.${member}`;
        if (
          inoutParams.has(upper) &&
          this.emitBitCapture(arg.value, copiedFrom, indent)
        ) {
          continue;
        }
        if (inoutParams.has(upper)) {
          this.emitCaptureToLvalue(arg.value, copiedFrom, indent);
        }
      }
    }

    // Capture output arguments (=> syntax), excluding ENO (already handled)
    for (const arg of filteredArgs) {
      if (arg.name && arg.isOutput) {
        const member = `${instanceName}.${this.fbParamMemberName(arg.name, fbTypeName)}`;
        this.emitCaptureToLvalue(
          arg.value,
          arg.negated === true ? `!(${member})` : member,
          indent,
        );
      }
    }
  }

  /** Which parameter each argument of a call of `fbTypeName` fills: a named
   *  one says so; the rest take the slots left, in declaration order. */
  private fbArgSlots(
    args: Argument[],
    fbTypeName: string | undefined,
  ): Map<Argument, string> {
    const fbUpper = fbTypeName?.toUpperCase();
    const slotOf = new Map<Argument, string>();
    const claimed = new Set<string>();
    for (const arg of args) {
      if (arg.name) claimed.add(arg.name.toUpperCase());
    }
    const order =
      (fbUpper !== undefined
        ? (this.fbParamOrder.get(fbUpper) ?? this.fbInputParams.get(fbUpper))
        : undefined) ?? [];
    let nextSlot = 0;
    for (const arg of args) {
      if (arg.name) {
        slotOf.set(arg, arg.name);
        continue;
      }
      while (nextSlot < order.length && claimed.has(order[nextSlot]!))
        nextSlot++;
      if (nextSlot >= order.length) continue;
      slotOf.set(arg, order[nextSlot]!);
      claimed.add(order[nextSlot]!);
      nextSlot++;
    }
    return slotOf;
  }

  /** The first argument of an FB call that binds an in-out to a shared
   *  global (the global or a part of it), as that global's access path. */
  private fbInoutBoundGlobal(
    call: FunctionCallExpression,
    fbTypeName: string | undefined,
  ): VariableExpression | undefined {
    if (fbTypeName === undefined) return undefined;
    const inouts = this.fbInoutParams.get(fbTypeName.toUpperCase());
    const refs = this.fbRefInoutParams.get(fbTypeName.toUpperCase());
    const slots = this.fbArgSlots(call.arguments, fbTypeName);
    for (const arg of call.arguments) {
      if (arg.isOutput) continue;
      const slot = slots.get(arg)?.toUpperCase();
      if (slot === undefined) continue;
      if (inouts?.has(slot) !== true && refs?.has(slot) !== true) continue;
      if (
        arg.value.kind === "VariableExpression" &&
        this.isGlobalAccess(arg.value) &&
        this.splitBitTarget(arg.value).part === undefined
      ) {
        return arg.value;
      }
    }
    return undefined;
  }

  /**
   * Whether a block call locked on `lockUpper` needs the call lock: the block
   * may take a global's lock itself (VAR_EXTERNAL, an interface), or the call
   * binds an in-out to another shared global.
   */
  private callNeedsCallLock(
    call: FunctionCallExpression,
    fbTypeName: string | undefined,
    lockUpper: string,
  ): boolean {
    if (fbTypeName === undefined) return false;
    if (this.pouMayTakeGlobalLock(fbTypeName)) return true;
    const upper = fbTypeName.toUpperCase();
    const inouts = this.fbInoutParams.get(upper);
    const refs = this.fbRefInoutParams.get(upper);
    const vlas = this.fbVlaInoutParams.get(upper);
    const slots = this.fbArgSlots(call.arguments, fbTypeName);
    return call.arguments.some((arg) => {
      if (arg.isOutput) return false;
      const slot = slots.get(arg)?.toUpperCase();
      if (
        slot === undefined ||
        (inouts?.has(slot) !== true &&
          refs?.has(slot) !== true &&
          vlas?.has(slot) !== true)
      ) {
        return false;
      }
      const v = arg.value;
      return (
        v.kind === "VariableExpression" &&
        this.isGlobalAccess(v) &&
        v.name.toUpperCase() !== lockUpper &&
        this.splitBitTarget(v).part === undefined
      );
    });
  }

  /**
   * Emit a call (`emitCall`) that works on shared globals in place. When it
   * `needed` the call lock (callNeedsCallLock), the call runs in a scope
   * holding it (strucpp::GlobalCallLock), and every other global it binds is
   * held there too (GlobalHold), so it works on their own storage rather than
   * on a copy stored back after the call, which would undo another task's
   * write (IEC 61131-3 Ed.3 6.8.2 g).
   */
  private withCallLock(
    needed: boolean,
    indent: string,
    emitCall: (indent: string) => void,
  ): void {
    if (!needed) {
      emitCall(indent);
      return;
    }
    const saved = this.callLockHeld;
    this.emit(`${indent}{`);
    this.emit(
      `${indent}  strucpp::GlobalCallLock __gcl${this.tempVarCounter++};`,
    );
    this.callLockHeld = new Set<string>();
    try {
      emitCall(`${indent}  `);
    } finally {
      this.callLockHeld = saved;
    }
    this.emit(`${indent}}`);
  }

  /**
   * Under the call lock: hold `ref`'s global for the rest of the scope (once
   * per global), and return the storage `expr` names on it; lock-taking index
   * expressions are evaluated first, into `temps` (emitted as statements when
   * `temps` is undefined).
   */
  private heldStorage(
    expr: VariableExpression,
    ref: GlobalRef,
    indent: string,
    temps?: string[],
  ): string {
    const held = this.callLockHeld!;
    const upper = expr.name.toUpperCase();
    const hold = (code: string): void => {
      if (temps !== undefined) temps.push(code);
      else this.emit(`${indent}${code}`);
    };
    if (!held.has(upper)) {
      held.add(upper);
      hold(
        `strucpp::GlobalHold __gh${this.tempVarCounter++}(${ref.acc.slice(0, -2)});`,
      );
    }
    return this.renderAccessTail(`(${ref.acc}value)`, expr, upper, (idx) => {
      const code = this.generateExpression(idx);
      if (!this.mayTakeLock(idx)) return code;
      const tmp = `__gi${this.tempVarCounter++}`;
      hold(`auto ${tmp} = ${code};`);
      return tmp;
    });
  }

  /**
   * Call of a function block under one shared global's lock (`lockUpper`):
   * an instance held in that global (`instance` is its access path), or a
   * local instance (`instance` is its C++) with an in-out bound into it.
   * In-outs bound into the locked global use its own storage: an ARRAY[*],
   * block or value in-out points at it. Inputs and other lock-taking arguments
   * are evaluated before the lock; outputs, ENO and value in-outs bound to
   * another global (a copy beside the call) go through temporaries stored
   * after the release, so no other global's lock is taken inside.
   */
  private generateLockedFBInvocation(
    call: FunctionCallExpression,
    lockUpper: string,
    ref: GlobalRef,
    instance: VariableExpression | string,
    fbTypeName: string | undefined,
    indent: string,
  ): void {
    if (fbTypeName === undefined) {
      throw new Error(
        `Internal error: no function block type for the call of '${call.functionName}'.`,
      );
    }
    let enArg: Expression | undefined;
    let enoTarget: Expression | undefined;
    let enoNeg = false;
    const args: Argument[] = [];
    for (const arg of call.arguments) {
      const n = arg.name?.toUpperCase();
      if (n === "EN" && !arg.isOutput) enArg = arg.value;
      else if (n === "ENO" && arg.isOutput) {
        enoTarget = arg.value;
        enoNeg = arg.negated === true;
      } else args.push(arg);
    }

    const value = (
      e: Expression,
      code = this.generateExpression(e),
    ): string => {
      if (!this.mayTakeLock(e)) return code;
      const tmp = `__gfa${this.tempVarCounter++}`;
      this.emit(`${indent}auto ${tmp} = ${code};`);
      return tmp;
    };

    const fbUpper = fbTypeName.toUpperCase();
    const inoutParams = this.fbInoutParams.get(fbUpper);
    const vlaInouts = this.fbVlaInoutParams.get(fbUpper);
    const refInouts = this.fbRefInoutParams.get(fbUpper);
    const slotOf = this.fbArgSlots(args, fbTypeName);
    const valueInouts = this.valueInoutsOf(fbTypeName);
    const fbCpp = this.mapVarTypeToCpp(fbTypeName);

    const inputs: Array<{ member: string; code: string }> = [];
    // Statements inside the lock, before the call (value in-outs bound) and
    // after it (their copy back, and bindings to a copy dropped).
    const lockedBind: string[] = [];
    // Value in-outs copied back inside the lock, and arguments whose in-out
    // needs no copy back after it.
    const lockedBack: Array<{ lv: string; member: string }> = [];
    const lockedAfter: string[] = [];
    // Value in-outs whose call's copy is stored to the actual after the lock.
    const copiedBack: Array<{ tmp: string; target: Expression }> = [];
    const settled = new Set<Argument>();
    /** Bind a value in-out to `*ptr` inside the lock (a copy if its type differs). */
    const bindInLock = (member: string, ptr: string): void => {
      const slot = `__ios${this.tempVarCounter++}`;
      lockedBind.push(
        `strucpp::inout_slot_t<decltype(${fbCpp}::${member}), decltype(*${ptr})> ${slot};`,
        `strucpp::iec_inout_bind(__fbi.${member}, *${ptr}, ${slot});`,
      );
      lockedAfter.push(
        `strucpp::iec_inout_back(__fbi.${member}, *${ptr}, ${slot});`,
      );
    };
    // ARRAY[*] in-outs bound to another global: a copy, stored back after.
    const afterStores: Array<{ target: VariableExpression; tmp: string }> = [];
    let positionalIndex = 0;
    for (const arg of args) {
      if (arg.isOutput) continue;
      const paramName = slotOf.get(arg);
      const upper = paramName?.toUpperCase();
      const isRef = upper !== undefined && refInouts?.has(upper) === true;
      const isVla = upper !== undefined && vlaInouts?.has(upper) === true;
      const isInout =
        isRef ||
        isVla ||
        (upper !== undefined && inoutParams?.has(upper) === true);
      const v = arg.value;
      const global =
        v.kind === "VariableExpression" && this.isGlobalAccess(v)
          ? v
          : undefined;
      if (
        paramName &&
        isInout &&
        global?.name.toUpperCase() === lockUpper &&
        this.splitBitTarget(global).part === undefined
      ) {
        const lv = this.renderUnderLock(lockUpper, indent, () =>
          this.renderAccessTail("(*__glk)", global, lockUpper),
        );
        const member = this.fbParamMemberName(paramName, fbTypeName);
        if (upper !== undefined && valueInouts.has(upper)) {
          // Bound to the global's own storage, with the call inside its lock;
          // the binding stays, as the caller's variable's does.
          const ptr = `__iop${this.tempVarCounter++}`;
          lockedBind.push(`auto* ${ptr} = &(${lv});`);
          bindInLock(member, ptr);
        } else {
          inputs.push({ member, code: isRef ? `&${lv}` : lv });
          if (!isRef && !isVla) lockedBack.push({ lv, member });
        }
        settled.add(arg);
      } else if (
        paramName &&
        isInout &&
        global !== undefined &&
        this.callLockHeld !== undefined &&
        this.splitBitTarget(global).part === undefined
      ) {
        // Under the call lock another global is held as well, and its in-out
        // bound to its own storage like the locked global's.
        const lv = this.heldStorage(
          global,
          this.globalRefOf(global.name)!,
          indent,
        );
        const member = this.fbParamMemberName(paramName, fbTypeName);
        if (upper !== undefined && valueInouts.has(upper)) {
          const ptr = `__iop${this.tempVarCounter++}`;
          this.emit(`${indent}auto* ${ptr} = &(${lv});`);
          bindInLock(member, ptr);
        } else {
          inputs.push({ member, code: isRef ? `&${lv}` : lv });
          if (!isRef && !isVla) lockedBack.push({ lv, member });
        }
        settled.add(arg);
      } else if (paramName && isRef) {
        // A function-block inout is bound to the caller's instance.
        inputs.push({
          member: this.fbParamMemberName(paramName, fbTypeName),
          code: this.generateAddressOf(v),
        });
      } else if (paramName && isVla && global) {
        const tmp = `__gfa${this.tempVarCounter++}`;
        this.emit(`${indent}auto ${tmp} = ${this.generateExpression(v)};`);
        inputs.push({
          member: this.fbParamMemberName(paramName, fbTypeName),
          code: tmp,
        });
        afterStores.push({ target: global, tmp });
        settled.add(arg);
      } else if (paramName && isInout && !global && this.mayTakeLock(v)) {
        // An index takes a lock: address the argument before the lock.
        const ptr = `__gfp${this.tempVarCounter++}`;
        this.emit(`${indent}auto* ${ptr} = &(${this.generateExpression(v)});`);
        const member = this.fbParamMemberName(paramName, fbTypeName);
        if (upper !== undefined && valueInouts.has(upper)) {
          bindInLock(member, ptr);
        } else {
          inputs.push({ member, code: `(*${ptr})` });
          if (!isVla) lockedBack.push({ lv: `(*${ptr})`, member });
        }
        settled.add(arg);
      } else if (
        paramName !== undefined &&
        upper !== undefined &&
        valueInouts.has(upper) &&
        this.inoutBindsByReference(v)
      ) {
        // The caller's own variable: bound by reference, addressed before
        // the lock, as a call outside one binds it.
        const ptr = `__io${this.tempVarCounter++}`;
        this.emit(`${indent}auto* ${ptr} = ${this.generateAddressOf(v)};`);
        bindInLock(this.fbParamMemberName(paramName, fbTypeName), ptr);
        settled.add(arg);
        if (arg.name === undefined) positionalIndex++;
      } else if (
        paramName !== undefined &&
        upper !== undefined &&
        valueInouts.has(upper)
      ) {
        // Not bindable (a bit, another shared global): the call's own copy,
        // declared before the lock, filled and bound inside it, stored to the
        // actual after the release.
        const member = this.fbParamMemberName(paramName, fbTypeName);
        const tmp = `__iot${this.tempVarCounter++}`;
        this.emit(
          `${indent}strucpp::inout_value_t<decltype(${fbCpp}::${member})> ${tmp};`,
        );
        const code =
          this.genericParamType(fbTypeName, paramName) === undefined &&
          this.expressionUsesRoot(v, lockUpper)
            ? this.renderUnderLock(lockUpper, indent, () =>
                this.generateExpression(v),
              )
            : value(v, this.generateArgumentValue(paramName, v, fbTypeName));
        lockedBind.push(`${tmp} = ${code};`, `__fbi.${member}.bind(${tmp});`);
        lockedAfter.push(`__fbi.${member}.unbind();`);
        copiedBack.push({ tmp, target: v });
        settled.add(arg);
        if (arg.name === undefined) positionalIndex++;
      } else if (paramName && this.isReferenceToMember(fbTypeName, paramName)) {
        // A REFERENCE TO input is bound to the argument's own storage, as a
        // call outside a lock binds it (IEC 61131-3 Ed.3 6.4.4.10.3, CODESYS
        // "Data Type: REFERENCE TO"), and stays bound. It was given a copy
        // read under the argument's lock and stored through while unbound.
        // An index that takes a lock is addressed before this lock.
        const member = this.fbParamMemberName(paramName, fbTypeName);
        let bindTarget = this.referenceBindTarget(v);
        if (this.addressTakesLock(v)) {
          const ptr = `__gfr${this.tempVarCounter++}`;
          this.emit(`${indent}auto* ${ptr} = &(${bindTarget});`);
          bindTarget = `*${ptr}`;
        }
        lockedBind.push(`__fbi.${member}.bind(${bindTarget});`);
        settled.add(arg);
        if (!arg.name) positionalIndex++;
      } else if (paramName && !this.isOutputParam(fbTypeName, paramName)) {
        // An input reading the locked global reads it inside the lock, so the
        // call sees one consistent state of it. A global instance to an
        // interface input binds to its storage (no copy is hoisted).
        const code =
          this.interfaceGlobalArgument(paramName, v, fbTypeName) ??
          (this.genericParamType(fbTypeName, paramName) === undefined &&
          this.expressionUsesRoot(v, lockUpper)
            ? this.renderUnderLock(lockUpper, indent, () =>
                this.generateExpression(v),
              )
            : value(v, this.generateArgumentValue(paramName, v, fbTypeName)));
        inputs.push({
          member: this.fbParamMemberName(paramName, fbTypeName),
          code,
        });
        if (!arg.name) positionalIndex++;
      } else {
        this.emit(
          `${indent}// WARNING: positional argument ${positionalIndex} could not be resolved`,
        );
        positionalIndex++;
      }
    }
    const en = enArg !== undefined ? value(enArg) : null;

    // Values read out under the lock, stored to the caller's variables after.
    // A variable-length or function-block inout already wrote to the caller's
    // own storage, so it is not copied back.
    const captures: Array<{
      tmp: string;
      member: string;
      target: Expression;
      neg?: boolean;
    }> = [];
    for (const arg of args) {
      if (settled.has(arg)) continue;
      let paramName: string | undefined;
      if (arg.isOutput) {
        paramName = arg.name;
      } else {
        const slot = slotOf.get(arg);
        const upper = slot?.toUpperCase();
        if (
          upper !== undefined &&
          inoutParams?.has(upper) === true &&
          vlaInouts?.has(upper) !== true &&
          refInouts?.has(upper) !== true
        ) {
          paramName = slot;
        }
      }
      if (paramName === undefined) continue;
      captures.push({
        tmp: `__gfo${this.tempVarCounter++}`,
        member: this.fbParamMemberName(paramName, fbTypeName),
        target: arg.value,
        neg: arg.isOutput && arg.negated === true,
      });
    }
    if (enoTarget !== undefined) {
      captures.push({
        tmp: `__gfo${this.tempVarCounter++}`,
        member: "ENO",
        target: enoTarget,
        neg: enoNeg,
      });
    }
    for (const c of captures) {
      this.emit(`${indent}decltype(${fbCpp}::${c.member}) ${c.tmp};`);
    }

    let target: string;
    if (typeof instance === "string") {
      target = instance;
    } else {
      target = this.renderUnderLock(lockUpper, indent, () =>
        this.referencedInstance(
          instance,
          this.renderAccessTail("(*__glk)", instance, lockUpper),
        ),
      );
    }
    const inner = indent + this.options.indent;
    this.emit(`${indent}${ref.acc}with_lock([&](auto* __glk){`);
    this.emit(`${inner}auto& __fbi = ${target};`);
    for (const input of inputs) {
      this.emit(`${inner}__fbi.${input.member} = ${input.code};`);
    }
    for (const st of lockedBind) this.emit(`${inner}${st}`);
    const unbound = this.omittedValueInouts(valueInouts, slotOf, fbTypeName);
    this.emitEnEnoWrapper(
      inner,
      en,
      null,
      (bi) => {
        for (const m of unbound) this.emit(`${bi}__fbi.${m}.require();`);
        this.emitPOUCallLine("__fbi", call.functionName, bi);
      },
      "__fbi.ENO",
    );
    for (const st of lockedAfter) this.emit(`${inner}${st}`);
    for (const b of lockedBack) {
      this.emit(`${inner}${b.lv} = __fbi.${b.member};`);
    }
    for (const c of captures) {
      this.emit(`${inner}${c.tmp} = __fbi.${c.member};`);
    }
    this.emit(`${indent}});`);
    for (const st of afterStores) {
      this.emitGlobalStore(
        st.target,
        this.globalRefOf(st.target.name)!,
        st.tmp,
        indent,
      );
    }
    for (const c of captures) {
      this.emitCaptureToLvalue(
        c.target,
        c.neg === true ? `!(${c.tmp})` : c.tmp,
        indent,
      );
    }
    for (const c of copiedBack) {
      if (!this.emitBitCapture(c.target, c.tmp, indent)) {
        this.emitCaptureToLvalue(c.target, c.tmp, indent);
      }
    }
  }

  /**
   * Emit `<target> = <source>` where `source` is an already-rendered C++
   * expression that takes no lock. A shared-global target is stored under its
   * lock (`write()` / with_lock). Used for FB VAR_IN_OUT copy-back and `=>`
   * output capture.
   */
  private emitCaptureToLvalue(
    target: Expression,
    source: string,
    indent: string,
  ): void {
    if (this.emitConfigurationGlobalStore(target, source, indent)) return;
    if (target.kind === "VariableExpression" && this.isGlobalAccess(target)) {
      this.emitGlobalStore(
        target,
        this.globalRefOf(target.name)!,
        source,
        indent,
      );
      return;
    }
    const prop = this.detectPropertyWrite(target);
    if (prop) {
      this.emit(
        `${indent}${prop.objectCode}set_${prop.propertyName}(${source});`,
      );
      return;
    }
    this.emit(`${indent}${this.generateExpression(target)} = ${source};`);
  }

  /**
   * Collect all interface method names (UPPER case) for a FB's IMPLEMENTS list.
   */
  /**
   * The method names a member of this block is mangled against: its own, its
   * bases', and those of every interface it implements (member-mangling.ts).
   */
  protected getInterfaceMethodNames(fb: { name: string }): Set<string> {
    return this.ast ? fbMethodNames(this.ast, fb.name) : new Set();
  }

  /**
   * If a member variable name collides with its C++ type name or an interface
   * method name (case-insensitive), append '_' to avoid C++ errors.
   * Populates memberMangledNames map and returns the (possibly mangled) name.
   */
  private mangleMemberIfNeeded(name: string, stTypeName: string): string {
    // Declaring a member of the FB currently being generated, so the interface
    // methods in scope are that FB's.
    const mangled = mangledMemberName(name, stTypeName, {
      isUserDefinedType: (t) => this.isUserDefinedType(t),
      interfaceMethods: this.currentFBInterfaceMethods,
    });
    if (mangled !== name) {
      this.memberMangledNames.set(name.toUpperCase(), mangled);
    }
    return mangled;
  }

  /**
   * C++ member name for a parameter of the function block being invoked, by the
   * same rule its declaration used (see member-mangling.ts).
   *
   * An FB whose input is named after its own type, or after an interface method
   * it implements, is declared with a trailing underscore — so assigning through
   * the bare name reaches a member that does not exist. Left alone when the FB
   * type is unknown, which only disables the check.
   */
  private fbParamMemberName(
    paramName: string,
    fbTypeName: string | undefined,
  ): string {
    if (fbTypeName === undefined) return paramName;
    return this.needsFieldMangling(
      paramName,
      this.resolveMemberType(fbTypeName, paramName),
      fbTypeName,
    )
      ? `${paramName}_`
      : paramName;
  }

  /**
   * Check if a field access needs mangling — true when the field name collides
   * with its type name (GCC -Wchanges-meaning) or with an interface method name.
   *
   * Reaching a member through a named owner rather than from inside it, so the
   * interface methods come from that owner's entry.
   */
  protected needsFieldMangling(
    fieldName: string,
    fieldTypeName: string | undefined,
    parentTypeName?: string,
  ): boolean {
    return needsMemberMangling(fieldName, fieldTypeName, {
      isUserDefinedType: (t) => this.isUserDefinedType(t),
      interfaceMethods:
        parentTypeName !== undefined
          ? this.fbInterfaceMethodNames.get(parentTypeName.toUpperCase())
          : undefined,
    });
  }

  /**
   * Resolve the base name for a variable. Subclasses can override to add
   * prefixes (e.g., "s." for SETUP variables in test codegen).
   */
  protected resolveVariableBaseName(name: string): string {
    // a program called or read by name (CODESYS): its one instance
    const prog = this.byNameProgram(name);
    if (prog && !this.isVariableInScope(name.toUpperCase()))
      return `(*${byNamePointer(prog.programType)})`;
    return name;
  }

  /** The type of a path's first name: a variable's, or the program it names. */
  private rootTypeOf(nameUpper: string): string | undefined {
    return (
      this.currentScopeVarTypes.get(nameUpper) ??
      (this.isVariableInScope(nameUpper)
        ? undefined
        : this.byNameProgram(nameUpper)?.programType)
    );
  }

  /** A program another POU calls or reads by name (ConfigurationDecl.byName). */
  private byNameProgram(
    name: string,
  ): { programType: string; instanceName: string; own: boolean } | undefined {
    const upper = name.toUpperCase();
    return this.projectModel?.configurations[0]?.byName?.find(
      (p) => p.programType.toUpperCase() === upper,
    );
  }

  /**
   * The value in-outs of an FB type: not FB-typed (a pointer), not
   * `ARRAY [*]` (a view). Empty for a library block from an archive built
   * before in-outs were bound by reference — its members are plain copies.
   */
  private valueInoutsOf(fbTypeName: string): Set<string> {
    const upper = fbTypeName.toUpperCase();
    const all = this.fbInoutParams.get(upper);
    if (!all || this.fbInoutsByCopy.has(upper)) return new Set();
    const refs = this.fbRefInoutParams.get(upper);
    const vlas = this.fbVlaInoutParams.get(upper);
    return new Set([...all].filter((n) => !refs?.has(n) && !vlas?.has(n)));
  }

  /**
   * The value in-outs of a call's block that no argument of the call fills, as
   * the block's members. The call works on the binding an earlier call stored
   * (IEC 61131-3 §6.6.3.4.1), so it checks there is one.
   */
  private omittedValueInouts(
    valueInouts: Set<string>,
    slotOf: Map<Argument, string>,
    fbTypeName: string | undefined,
  ): string[] {
    if (valueInouts.size === 0) return [];
    const given = new Set([...slotOf.values()].map((n) => n.toUpperCase()));
    return [...valueInouts]
      .filter((n) => !given.has(n))
      .map((n) => this.fbParamMemberName(n, fbTypeName));
  }

  /**
   * Whether an in-out actual is bound by reference: a variable (or element,
   * or member) whose storage can be addressed. A bit or other partial access
   * (`w.3`, `w.%B1`) cannot be, and a shared global (VAR_EXTERNAL) is copied
   * in and back, so the call never holds a reference to it outside its lock
   * (the copy-in / locked copy-back the thread-safe globals use).
   */
  private inoutBindsByReference(actual: Expression): boolean {
    if (actual.kind !== "VariableExpression") return false;
    if (this.isSharedGlobalName(actual.name)) return false;
    // An instance path the resolver did not mark by reference is copied in and back.
    if (
      actual.instancePath !== undefined &&
      actual.instancePath.byReference !== true
    )
      return false;
    const fields = [
      ...actual.fieldAccess,
      ...(actual.accessChain ?? []).flatMap((st) =>
        st.kind === "field" ? [st.name] : [],
      ),
    ];
    return !fields.some((f) => parsePartialAccess(f) !== undefined);
  }

  /**
   * Copy a value back into a partial access (`w.3`, `w.%B1`) of a local
   * variable: a read-modify-write of the whole variable, as an assignment to it
   * is. Returns false (nothing emitted) for any other target, which the caller
   * stores as before. An in-out bound to a bit cannot be a reference, so it is
   * copied in and back; the copy-back used to assign to the bit's rvalue.
   */
  private emitBitCapture(
    target: Expression,
    source: string,
    indent: string,
  ): boolean {
    if (target.kind !== "VariableExpression" || target.isDereference)
      return false;
    if (this.isSharedGlobalName(target.name)) return false;
    const last = target.fieldAccess[target.fieldAccess.length - 1];
    const part = last !== undefined ? parsePartialAccess(last) : undefined;
    if (!part) return false;
    const baseVar: VariableExpression = {
      ...target,
      fieldAccess: target.fieldAccess.slice(0, -1),
    };
    if (target.accessChain) {
      const trimmed = this.trimLastFieldFromAccessChain(target.accessChain);
      if (trimmed) baseVar.accessChain = trimmed;
      else delete baseVar.accessChain;
    }
    const baseCode = this.generateExpression(baseVar);
    this.emit(
      `${indent}${baseCode} = ${this.partialAccessWrite(baseCode, source, part)};`,
    );
    return true;
  }

  /**
   * Whether `name` reaches a shared global (VAR_EXTERNAL) in the POU being
   * generated. This branch tracks them as `programExternals` /
   * `compositeExternals`; the thread-safe-globals line (dev-build) resolves
   * them through `globalRefOf`. Asked of whichever this build has, so the same
   * change applies on both until the two meet.
   */
  private isSharedGlobalName(name: string): boolean {
    const self = this as unknown as {
      programExternals?: Set<string>;
      compositeExternals?: Set<string>;
      globalRefOf?: (n: string) => unknown;
    };
    const upper = name.toUpperCase();
    if (self.programExternals?.has(upper) === true) return true;
    if (self.compositeExternals?.has(upper) === true) return true;
    return (
      typeof self.globalRefOf === "function" &&
      self.globalRefOf.call(this, name) !== undefined
    );
  }

  /** Whether a parameter is one of the block's outputs. */
  private isOutputParam(
    fbTypeName: string | undefined,
    paramName: string,
  ): boolean {
    if (!fbTypeName) return false;
    const key = fbTypeName.toUpperCase();
    const upper = paramName.toUpperCase();
    if (!this.fbParamOrder.get(key)?.includes(upper)) return false;
    return (
      !this.fbInputParams.get(key)?.includes(upper) &&
      !this.fbInoutParams.get(key)?.has(upper)
    );
  }

  /**
   * The C++ name an FB instance is reached by — a dereference when the instance
   * is an FB-typed inout, which is held as a pointer.
   */
  private instanceBaseName(name: string): string {
    const raw = this.resolveVariableBaseName(name);
    const upper = raw.toUpperCase();
    // A shared global is held behind a pointer, so reach its value.
    const ref = this.globalRefOf(name);
    if (ref) return `${ref.acc}value`;
    const member = this.memberMangledNames.get(upper) ?? raw;
    return this.currentRefInouts.has(upper) ? `(*${member})` : member;
  }

  /**
   * The instance a call names, when it is written as a dotted path. Built as a
   * variable access so member mangling and the shared-global holder are
   * rendered the same way they are everywhere else.
   */
  private dottedInstanceName(name: string, span: SourceSpan): string {
    const parts = name.split(".");
    const head = parts[0]!;
    const expr: VariableExpression = {
      kind: "VariableExpression",
      sourceSpan: span,
      name: head,
      subscripts: [],
      fieldAccess: parts.slice(1),
      isDereference: false,
    };
    return this.referencedInstance(
      expr,
      this.renderAccessTail(
        this.instanceBaseName(head),
        expr,
        head.toUpperCase(),
      ),
    );
  }

  /**
   * Emit the call line for a POU (FB or program) invocation.
   * Subclasses can override the call pattern (e.g. ".run()" for programs).
   */
  /**
   * What to assign to one FB input member: the argument itself, or a
   * descriptor addressing it when the parameter was declared generic.
   */
  private generateArgumentValue(
    paramName: string,
    value: Expression,
    fbTypeName: string | undefined,
  ): string {
    const storage = this.interfaceGlobalArgument(paramName, value, fbTypeName);
    if (storage !== undefined) return storage;
    if (this.genericParamType(fbTypeName, paramName)) {
      const descriptor = this.generateAnyDescriptor(value);
      if (descriptor) return descriptor;
    }
    const ifaceList = this.interfaceArrayLiteral(
      value,
      fbTypeName !== undefined
        ? this.resolveMemberType(fbTypeName, paramName)
        : undefined,
    );
    if (ifaceList !== undefined) return ifaceList;
    return this.generateExpression(value);
  }

  /**
   * A global function block instance passed to an interface input: the
   * interface refers to the global's own storage (`G->value`), never to a
   * copy of it. The semantic check allows this only when one task uses the
   * instance, so the reference needs no lock. Undefined otherwise.
   */
  private interfaceGlobalArgument(
    paramName: string,
    value: Expression,
    fbTypeName: string | undefined,
  ): string | undefined {
    if (fbTypeName === undefined || value.kind !== "VariableExpression") {
      return undefined;
    }
    if (value.isDereference || this.hasAccessTail(value)) return undefined;
    const formal = this.resolveMemberType(fbTypeName, paramName);
    if (formal === undefined || !this.isInterfaceType(formal)) return undefined;
    const ref = this.globalRefOf(value.name);
    return ref === undefined ? undefined : `${ref.acc}value`;
  }

  /**
   * A descriptor for an argument filling a generic parameter, or undefined
   * when the parameter is not generic.
   */
  private generateGenericArgument(
    generics: Map<string, string> | undefined,
    paramName: string | undefined,
    value: Expression,
  ): string | undefined {
    if (!generics || !paramName) return undefined;
    if (!generics.has(paramName.toUpperCase())) return undefined;
    return this.generateAnyDescriptor(value);
  }

  /** Record that one FB parameter was declared with a generic type. */
  private noteGenericParam(
    fbUpper: string,
    paramName: string,
    genericType: string,
  ): void {
    let params = this.fbGenericParams.get(fbUpper);
    if (!params) {
      params = new Map();
      this.fbGenericParams.set(fbUpper, params);
    }
    params.set(paramName.toUpperCase(), genericType.toUpperCase());
  }

  /** The generic type a parameter was declared with, or undefined. */
  private genericParamType(
    fbTypeName: string | undefined,
    paramName: string,
  ): string | undefined {
    if (!fbTypeName) return undefined;
    return this.fbGenericParams
      .get(fbTypeName.toUpperCase())
      ?.get(paramName.toUpperCase());
  }

  /**
   * `__VARINFO(x)` — CODESYS's `__SYSTEM.VAR_INFO` for one named variable.
   *
   * Resolved at the call site, like the `ANY` descriptor: only codegen knows
   * the IEC type name, and a trait keyed on the C++ payload could not tell
   * `BYTE` from `USINT`. `AREA` -1, `BITADDRESS` 0, `BITNR` -1, `BYTEOFFSET`
   * 0 — see iec_varinfo.hpp.
   */
  private generateVarInfo(expr: Expression): string | undefined {
    const declaredType = this.inferExprType(expr);
    if (declaredType === undefined || declaredType === "") return undefined;

    const value = this.generateAliasLvalue(expr);
    const typeName = this.cppNameLiteral(
      this.declaredTypeDisplayName(declaredType),
    );

    // A POINTER TO / REF_TO / REFERENCE TO variable is an ADDRESS, not a value
    // of the type it points at. `inferExprType` reports the target, so a
    // `POINTER TO INT` claimed TYPE_INT without this.
    const refKind =
      expr.kind === "VariableExpression"
        ? this.currentScopeVarRefKinds.get(expr.name.toUpperCase())
        : undefined;
    if (refKind !== undefined) {
      const cls = refKind === "pointer_to" ? "TYPE_POINTER" : "TYPE_REFERENCE";
      // The type NAME has to say it is a pointer too. `inferExprType` reports
      // the target, so "INT" alone would read as an INT beside a
      // TYPE_POINTER class — two fields telling different stories.
      const refName = this.cppNameLiteral(
        `${refKind === "pointer_to" ? "POINTER TO" : "REFERENCE TO"} ` +
          this.declaredTypeDisplayName(declaredType),
      );
      return (
        `strucpp::VAR_INFO{ reinterpret_cast<uintptr_t>(&${value}), 0, -1, -1, ` +
        `static_cast<int16_t>(sizeof(${value}) * 8), 0, ` +
        `strucpp::TYPE_CLASS::${cls}, ${refName}, 0, ` +
        `strucpp::TYPE_CLASS::${cls}, ` +
        `static_cast<uint32_t>(sizeof(${value}) * 8) }`
      );
    }

    // An array, inline (`__INLINE_ARRAY_*`) or declared as its own TYPE. The
    // named case only became reachable once the classifier was shared: before
    // that, an ARRAY declared as a TYPE reported TYPE_USERDEF with no count.
    const element =
      arrayElementTypeName(declaredType) ??
      this.typeClassifier.namedArrayElement(declaredType)?.name;
    if (element !== undefined) {
      const payload = this.typeCodeGen.mapTypeToCpp(element);
      const elem = this.typeClassifier.classify(element);
      const base =
        elem === undefined
          ? "strucpp::TYPE_CLASS::TYPE_USERDEF"
          : `strucpp::TYPE_CLASS::${elem.typeClass}`;
      return (
        `strucpp::VAR_INFO{ reinterpret_cast<uintptr_t>(${value}.elements()), 0, -1, -1, ` +
        `static_cast<int16_t>(sizeof(${value}) * 8), 0, ` +
        `strucpp::TYPE_CLASS::TYPE_ARRAY, ${typeName}, ` +
        `static_cast<uint32_t>(${value}.element_count()), ${base}, ` +
        `static_cast<uint32_t>(sizeof(${payload}) * 8) }`
      );
    }

    // `__XWORD` has no single TYPE_CLASS enumerator — its width is the
    // target's pointer width. Choosing with `sizeof` is right on a 32-bit
    // controller and a 64-bit runtime alike, and stays a constant expression.
    if (declaredType.toUpperCase() === "__XWORD") {
      const cls =
        "(sizeof(strucpp::XWORD_t) == 8 ? strucpp::TYPE_CLASS::TYPE_LWORD" +
        " : sizeof(strucpp::XWORD_t) == 4 ? strucpp::TYPE_CLASS::TYPE_DWORD" +
        " : strucpp::TYPE_CLASS::TYPE_WORD)";
      return (
        `strucpp::VAR_INFO{ reinterpret_cast<uintptr_t>(&${value}), 0, -1, -1, ` +
        `static_cast<int16_t>(strucpp::IEC_SIZEOF(${value}) * 8), 0, ` +
        `${cls}, ${typeName}, 0, ${cls}, ` +
        `static_cast<uint32_t>(strucpp::IEC_SIZEOF(${value}) * 8) }`
      );
    }

    // The address comes from `&`, not `raw_ptr()`: an alias or subrange in a
    // POU is declared RAW (`INT_t A;`) and has no `raw_ptr()`. iec_var.hpp
    // pins `&x` and `x.raw_ptr()` to one address, so `&` serves both.
    const resolved = this.typeClassifier.classify(declaredType);
    if (resolved !== undefined && resolved.nestedStruct === undefined) {
      // An elementary type, an alias or subrange of one, or an enumeration:
      // each has its own payload pointer.
      return (
        `strucpp::VAR_INFO{ reinterpret_cast<uintptr_t>(&${value}), 0, -1, -1, ` +
        `static_cast<int16_t>(strucpp::IEC_SIZEOF(${value}) * 8), 0, ` +
        `strucpp::TYPE_CLASS::${resolved.typeClass}, ${typeName}, 0, ` +
        `strucpp::TYPE_CLASS::${resolved.typeClass}, ` +
        `static_cast<uint32_t>(strucpp::IEC_SIZEOF(${value}) * 8) }`
      );
    }

    if (this.isUserDefinedType(declaredType)) {
      // CODESYS reports TYPE_USERDEF for a DUT and a function block instance
      // alike; a structure is addressed whole, with no payload pointer.
      return (
        `strucpp::VAR_INFO{ reinterpret_cast<uintptr_t>(&${value}), 0, -1, -1, ` +
        `static_cast<int16_t>(sizeof(${value}) * 8), 0, ` +
        `strucpp::TYPE_CLASS::TYPE_USERDEF, ${typeName}, 0, ` +
        `strucpp::TYPE_CLASS::TYPE_USERDEF, ` +
        `static_cast<uint32_t>(sizeof(${value}) * 8) }`
      );
    }
    return undefined;
  }

  /**
   * `&<TYPE>__TYPEDESC` for a struct that has a layout table, else `nullptr`.
   *
   * Only a STRUCT gets one. IEC 61131-3 §6.4.3 scopes ANY_DERIVED to the DATA
   * types of Table 11 and an FB is a POU, and a generated FB class may carry a
   * vptr or an EXTENDS base subobject, where `offsetof` is unanswerable.
   */
  /**
   * Queue a `sync_strings()` for a struct that carries a string member.
   *
   * The scalar case one branch up, one level deeper: writing a STRING MEMBER
   * through the descriptor writes characters and leaves the cached length as
   * it was. Skipped when the struct holds no strings; one call however many it
   * holds, since the walk is the runtime's.
   */
  private noteStructStringSync(value: string, typeName: string): void {
    if (!this.structHoldsString(typeName)) return;
    this.pendingStringSyncs.push(
      `strucpp::sync_strings(&${value}, &${typeName}__TYPEDESC);`,
    );
  }

  /** Whether a STRUCT has a STRING or WSTRING anywhere beneath it. */
  private structHoldsString(typeName: string, depth = 0): boolean {
    if (depth > 16) return false; // a cycle; the analyzer reports it
    const def = this.structDefs.get(typeName.toUpperCase());
    if (!def) return false;
    for (const field of def.fields) {
      const names = [
        field.type.name,
        ...(field.type.elementTypeName !== undefined
          ? [field.type.elementTypeName]
          : []),
      ];
      for (const name of names) {
        const upper = name.toUpperCase();
        if (upper === "STRING" || upper === "WSTRING") return true;
        if (this.structHoldsString(name, depth + 1)) return true;
      }
    }
    return false;
  }

  /**
   * The argument as declared: "Plant", "motor.speedRpm", "profile[2]".
   *
   * Rebuilt from the AST, not sliced from the source, which would carry
   * whatever sat between the tokens. A non-constant subscript renders `[*]`.
   */
  private argumentSourceName(expr: Expression): string | undefined {
    if (expr.kind === "ParenthesizedExpression") {
      return this.argumentSourceName(expr.expression);
    }
    if (expr.kind === "DrefExpression") {
      const target = this.argumentSourceName(expr.operand);
      return target === undefined ? undefined : `${target}^`;
    }
    if (expr.kind !== "VariableExpression") return undefined;
    const v = expr;
    // The DECLARATION's spelling, not the call site's. `Plant.spPressureAlt`
    // and `PLANT.SPPRESSUREALT` are one variable to IEC 61131-3 §6.1.2, so
    // taking the call site would report one variable under two spellings
    // depending on how the pin happened to be typed.
    let cursorType = this.currentScopeVarTypes.get(v.name.toUpperCase());
    let text =
      this.currentScopeDeclaredNames.get(v.name.toUpperCase()) ??
      v.name.toUpperCase();

    const renderIndex = (e: Expression): string =>
      e.kind === "LiteralExpression" ? String(e.value) : "*";

    /** Step into a member, returning its declared spelling and its type. */
    const field = (name: string): string => {
      const def =
        cursorType === undefined
          ? undefined
          : this.structDefs.get(cursorType.toUpperCase());
      const upper = name.toUpperCase();
      for (const decl of def?.fields ?? []) {
        const i = decl.names.findIndex((n) => n.toUpperCase() === upper);
        if (i === -1) continue;
        cursorType = decl.type.name;
        return decl.declaredNames?.[i] ?? decl.names[i]!;
      }
      // A function block member, or a type this pass never saw laid out.
      // Folded is the only spelling on hand, and it still names the member.
      cursorType = undefined;
      return upper;
    };

    if (v.accessChain !== undefined && v.accessChain.length > 0) {
      for (const step of v.accessChain) {
        if (step.kind === "field") text += `.${field(step.name)}`;
        else if (step.kind === "subscript") {
          text += `[${step.indices.map(renderIndex).join(",")}]`;
        } else text += "^";
      }
      return text;
    }
    // Older AST shape: subscripts then fields, which is the order the parser
    // produced before accessChain preserved the interleaving.
    if (v.subscripts.length > 0) {
      text += `[${v.subscripts.map(renderIndex).join(",")}]`;
    }
    for (const f of v.fieldAccess) text += `.${field(f)}`;
    return text;
  }

  /** A C++ string literal, or `nullptr` when there is nothing to say. */
  private cppNameLiteral(text: string | undefined): string {
    if (text === undefined || text === "") return "nullptr";
    return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
  }

  /**
   * `NAME` and `TYPENAME` for a generic argument, as a trailing field list.
   *
   * Emitted for every argument kind, not just a struct: a scalar wired to an
   * `ANY` pin is otherwise anonymous, and a block that has to name what it was
   * handed has nothing to name it with.
   *
   * `NAME` names the variable behind the argument, and is null exactly when
   * there is none: a literal, an enumeration value, an expression.
   */
  private anyIdentityFields(expr: Expression, declaredType: string): string {
    const name = this.isAnyAddressable(expr)
      ? this.argumentSourceName(expr)
      : undefined;
    return (
      `${this.cppNameLiteral(name)}, ` +
      `${this.cppNameLiteral(this.declaredTypeDisplayName(declaredType))}`
    );
  }

  /**
   * The declared type as an engineer would write it.
   *
   * An inline or variable-length array carries a synthetic name
   * (`__INLINE_ARRAY_INT`, `__VLA_1D_WORD`) that means nothing to a callee
   * reading `TYPENAME`, so it renders back into `ARRAY OF INT`.
   */
  private declaredTypeDisplayName(declaredType: string): string {
    const element = arrayElementTypeName(declaredType);
    const name = element ?? declaredType;
    const declared = this.typeClassifier.declaredTypeName(name);
    // `declaredTypeName` returns its argument untouched for a name with no
    // TYPE declaration — an elementary type, a word of the standard's grammar
    // (IEC 61131-3 Table 10). Those stay folded, as CODESYS reports them.
    const shown = declared === name ? name.toUpperCase() : declared;
    return element === undefined ? shown : `ARRAY OF ${shown}`;
  }

  private typeDescriptorArg(typeName: string | undefined): string {
    if (typeName === undefined || typeName === "") return "nullptr";
    const upper = typeName.toUpperCase();
    if (!this.knownStructTypes.has(upper)) return "nullptr";
    if (this.describedStructTypes.has(upper)) return `&${typeName}__TYPEDESC`;
    // A STRUCT a LIBRARY declares, whose table its archive chunk defines.
    // Only the project's own were looked for here, so a library struct - a
    // settings record the library ships for its own blocks to read - reached
    // an ANY pin with a null TYPEDESC, alone or as an array's elements, and
    // the block had nothing to walk.
    const library = this.libraryDescribedStructs.get(upper);
    if (library !== undefined) return `&${library.name}__TYPEDESC`;
    return "nullptr";
  }

  /**
   * The `IEC_ANY` descriptor for an argument bound to a generic parameter.
   *
   * Three fields, as CODESYS defines them: `typeclass` from the DECLARED type
   * (the C++ payload cannot tell `BYTE` from `USINT`), `pvalue` from
   * `raw_ptr()` (the payload, which `force()` keeps current), `diSize` from
   * `IEC_SIZEOF`. Undefined for a type no generic accepts.
   */
  private generateAnyDescriptor(expr: Expression): string | undefined {
    const declaredType = this.inferExprType(expr);
    if (!declaredType) return undefined;

    if (!this.isAnyAddressable(expr)) {
      return this.anyDescriptorForTemporary(expr, declaredType);
    }

    // An IEC_ANY aliases its operand: it hands the callee a pointer the
    // callee keeps. So the operand has to name the storage, not a read of it
    // — see generateAliasLvalue.
    // A REFERENCE TO variable is described as the variable it refers to.
    const alias = this.generateAliasLvalue(expr);
    const value = this.isReferenceToVariable(expr)
      ? `${alias}.target()`
      : alias;
    return this.anyDescriptorForStorage(
      expr,
      declaredType,
      value,
      true,
      this.endsInDereference(expr),
    );
  }

  /** `p^`, `r^`, `(p^)`, `a.p^`: what a pointer or reference points at. */
  private endsInDereference(expr: Expression): boolean {
    if (expr.kind === "ParenthesizedExpression") {
      return this.endsInDereference(expr.expression);
    }
    if (expr.kind === "DrefExpression") return true;
    if (expr.kind !== "VariableExpression") return false;
    const chain = expr.accessChain ?? [];
    if (chain.length > 0)
      return chain[chain.length - 1]!.kind === "dereference";
    return (
      expr.isDereference &&
      expr.fieldAccess.length === 0 &&
      expr.subscripts.length === 0
    );
  }

  /** Whether an argument names storage an IEC_ANY can point at. */
  private isAnyAddressable(expr: Expression): boolean {
    if (expr.kind === "ParenthesizedExpression") {
      return this.isAnyAddressable(expr.expression);
    }
    if (expr.kind === "DrefExpression") return true;
    if (expr.kind !== "VariableExpression") return false;
    // An enumeration value parses as a name but is a constant.
    return !this.isEnumValueReference(expr);
  }

  /** `RUN` or `MODE.RUN`: an enumeration value, not a variable. */
  private isEnumValueReference(expr: VariableExpression): boolean {
    const nameUpper = expr.name.toUpperCase();
    const chain = expr.accessChain ?? [];
    if (chain.length === 0 && expr.fieldAccess.length === 0) {
      return (
        this.enumMemberToType.get(nameUpper)?.typeName !== undefined &&
        !this.isVariableInScope(nameUpper)
      );
    }
    return (
      this.enumTypeMembers.has(nameUpper) &&
      chain.length === 1 &&
      chain[0]!.kind === "field" &&
      !this.isVariableInScope(nameUpper)
    );
  }

  /**
   * A variable of the current POU, or a top-level global: it wins over an
   * enumeration value of its name (IEC 61131-3 6.4.4.2, 6.5.2.2).
   */
  private isVariableInScope(nameUpper: string): boolean {
    if (this.currentScopeVarTypes.has(nameUpper)) return true;
    if (this.ast === undefined) return false;
    this.topLevelGlobalNames ??= new Set(
      (this.ast?.globalVarBlocks ?? []).flatMap((b) =>
        b.declarations.flatMap((d) => d.names.map((n) => n.toUpperCase())),
      ),
    );
    return this.topLevelGlobalNames.has(nameUpper);
  }

  /**
   * The descriptor for a call argument with no storage of its own: a literal
   * or a computed result, held in a temporary of its declared type.
   *
   * The temporary is created inside the call's full expression, which C++
   * keeps alive until the call returns. Hoisting it before the statement
   * would evaluate it once in a loop condition and out of turn in an ELSIF.
   * A function block pin keeps its descriptor past the call, so the semantic
   * pass allows only a variable there.
   */
  private anyDescriptorForTemporary(
    expr: Expression,
    declaredType: string,
  ): string | undefined {
    if (arrayElementTypeName(declaredType) !== undefined) return undefined;
    // A string literal is as long as it is written: the default STRING (254)
    // would cut a longer one.
    const literalLength =
      expr.kind === "LiteralExpression" &&
      (expr.literalType === "STRING" || expr.literalType === "WSTRING") &&
      typeof expr.value === "string"
        ? Math.max(
            1,
            iecStringLiteralLength(expr.value, expr.literalType === "WSTRING"),
          )
        : undefined;
    const fieldType =
      literalLength === undefined
        ? this.typeCodeGen.mapStructFieldTypeToCpp(declaredType)
        : `${expr.kind === "LiteralExpression" && expr.literalType === "WSTRING" ? "IECWStringVar" : "IECStringVar"}<${literalLength}>`;
    // An enumeration's field type is the bare enum; its value lives in the
    // wrapper, which is what the descriptor points into.
    const cppType = this.enumTypeMembers.has(declaredType.toUpperCase())
      ? `IEC_ENUM<${fieldType}>`
      : fieldType;
    const describe = this.anyDescriptorForStorage(
      expr,
      declaredType,
      "__anyv",
      false,
    );
    if (describe === undefined) return undefined;
    return (
      `strucpp::any_of_temporary(${cppType}(${this.generateExpression(expr)}), ` +
      `[](${cppType}& __anyv) { return ${describe}; })`
    );
  }

  /** The descriptor addressing `value`, the storage of `expr`. */
  private anyDescriptorForStorage(
    expr: Expression,
    declaredType: string,
    value: string,
    syncStrings = true,
    dereferenced = false,
  ): string | undefined {
    // Through a pointer the payload is bare, not a variable wrapping it.
    const payload = dereferenced
      ? `strucpp::any_payload(${value})`
      : `reinterpret_cast<uint8_t*>(${value}.raw_ptr())`;
    const element = arrayElementTypeName(declaredType);
    if (element) {
      return this.anyDescriptorForArray(
        value,
        element,
        this.anyIdentityFields(expr, declaredType),
      );
    }

    const typeClass = TYPE_CLASS_BY_IEC_TYPE[declaredType.toUpperCase()];
    if (typeClass) {
      if (
        syncStrings &&
        (typeClass === "TYPE_STRING" || typeClass === "TYPE_WSTRING")
      ) {
        // The characters travel through raw_ptr(); the cached length does not.
        this.pendingStringSyncs.push(
          dereferenced
            ? `strucpp::any_sync_length(${value});`
            : `${value}.sync_length();`,
        );
      }
      return (
        `strucpp::IEC_ANY{ strucpp::TYPE_CLASS::${typeClass}, ` +
        `${payload}, ` +
        `static_cast<int32_t>(strucpp::IEC_SIZEOF(${value})), 1, ` +
        `static_cast<int32_t>(sizeof(${value})), ` +
        `strucpp::TYPE_CLASS::${typeClass}, nullptr, ` +
        `${this.anyIdentityFields(expr, declaredType)} }`
      );
    }

    // A structure is TYPE_USERDEF and addressed whole; an enumeration is
    // TYPE_ENUM and has a payload pointer.
    if (this.isUserDefinedType(declaredType)) {
      const isEnum = this.enumTypeMembers.has(declaredType.toUpperCase());
      const cls = isEnum ? "TYPE_ENUM" : "TYPE_USERDEF";
      const ptr = isEnum ? payload : `reinterpret_cast<uint8_t*>(&${value})`;
      const size = isEnum
        ? `static_cast<int32_t>(strucpp::IEC_SIZEOF(${value}))`
        : `static_cast<int32_t>(sizeof(${value}))`;
      // A structure's layout; an enumeration's TypeDesc, which holds its names
      // ({attribute 'to_string'}; null otherwise).
      const desc = isEnum
        ? `strucpp::iec_enum_names<${this.typeCodeGen.mapTypeToCpp(declaredType)}>::type_desc()`
        : this.typeDescriptorArg(declaredType);
      if (syncStrings && !isEnum && desc !== "nullptr") {
        this.noteStructStringSync(value, declaredType);
      }
      return (
        `strucpp::IEC_ANY{ strucpp::TYPE_CLASS::${cls}, ${ptr}, ${size}, 1, ` +
        `static_cast<int32_t>(sizeof(${value})), strucpp::TYPE_CLASS::${cls}, ` +
        `${desc}, ${this.anyIdentityFields(expr, declaredType)} }`
      );
    }
    return undefined;
  }

  /**
   * The descriptor for an array argument: `TYPE_ARRAY` whatever the elements
   * are, `DISIZE` the payload packed, `DISTRIDE` the wrapper's width.
   */
  private anyDescriptorForArray(
    value: string,
    elementTypeName: string,
    identity = "nullptr, nullptr",
  ): string {
    const payload = this.typeCodeGen.mapTypeToCpp(elementTypeName);
    const wrapper = this.typeCodeGen.mapStructFieldTypeToCpp(elementTypeName);
    const count = `static_cast<int32_t>(${value}.element_count())`;
    const elementClass = TYPE_CLASS_BY_IEC_TYPE[elementTypeName.toUpperCase()];
    const base = elementClass
      ? `reinterpret_cast<uint8_t*>(${value}.elements()->raw_ptr())`
      : `reinterpret_cast<uint8_t*>(${value}.elements())`;
    // The element's class is known here and nowhere downstream: TYPECLASS says
    // only TYPE_ARRAY, and the width cannot separate WORD from UINT.
    const elemClass = elementClass
      ? `strucpp::TYPE_CLASS::${elementClass}`
      : this.enumTypeMembers.has(elementTypeName.toUpperCase())
        ? "strucpp::TYPE_CLASS::TYPE_ENUM"
        : "strucpp::TYPE_CLASS::TYPE_USERDEF";
    // For an array of structures the layout that matters is the ELEMENT's —
    // DICOUNT and DISTRIDE already say how to step between them.
    const desc =
      elemClass === "strucpp::TYPE_CLASS::TYPE_ENUM"
        ? `strucpp::iec_enum_names<${payload}>::type_desc()`
        : this.typeDescriptorArg(elementTypeName);
    return (
      `strucpp::IEC_ANY{ strucpp::TYPE_CLASS::TYPE_ARRAY, ${base}, ` +
      `static_cast<int32_t>(${value}.element_count() * sizeof(${payload})), ` +
      `${count}, static_cast<int32_t>(sizeof(${wrapper})), ${elemClass}, ` +
      `${desc}, ${identity} }`
    );
  }

  protected emitPOUCallLine(
    instanceName: string,
    _rawName: string,
    indent: string,
  ): void {
    this.emit(`${indent}${instanceName}();`);
  }

  /**
   * Initialiser for a project-model variable, or undefined when the member
   * should be left to its default constructor.
   *
   * Shared by the PROGRAM constructor initialiser lists and the file-scope
   * VAR_GLOBAL definitions so all three agree on how a declaration initialises.
   */
  private projectVarInitializer(
    decl: ProjectVarDeclaration,
  ): string | undefined {
    // References (REF_TO / REFERENCE TO) and pointers (POINTER TO) wrap a
    // pointer internally and must be default-constructed (unbound/null) —
    // `name(0)` is ambiguous for IEC_REF_TO, and also for IEC_Ptr, which has an
    // integer-address ctor (the `0` literal matches both the nullptr_t and the
    // uintptr_t overload). The default ctor sets the pointer to nullptr, which
    // is exactly the IEC default. References are bound later via REF= / :=
    // REF(); pointers via := ADR()/&. A declared initial value (`r : REF_TO
    // INT := REF(i)`, IEC 61131-3 Table 14 6) is the initialiser, as a
    // FUNCTION_BLOCK's constructor has it.
    if (
      decl.referenceKind === "ref_to" ||
      decl.referenceKind === "reference_to" ||
      decl.referenceKind === "pointer_to"
    ) {
      return decl.initialValue
        ? this.generateInitializer(
            decl.initialValue,
            this.mapTypeRefToCpp(this.projectVarToTypeRef(decl)),
            decl.typeName,
          )
        : undefined;
    }
    const inPlace = this.lifecycleCtorArgs(
      this.projectVarToTypeRef(decl),
      decl.initialValue,
      decl.initArguments,
    );
    if (inPlace !== undefined) return inPlace;
    if (decl.initialValue) {
      return this.generateInitializer(
        decl.initialValue,
        this.mapTypeRefToCpp(this.projectVarToTypeRef(decl)),
        decl.typeName,
      );
    }

    // Composite types (struct, enum, array, FB instance) report no default here
    // (empty string) and are skipped, so their own default constructor runs.
    const typeDefault = this.getTypeDefaultValue(decl.typeName);
    return typeDefault === "" ? undefined : typeDefault;
  }

  /**
   * How generated code names a runtime function it calls.
   *
   * IEC 61131-3 keeps functions and variables in separate namespaces, so a
   * variable may be called `sel`, `max` or `to_int` while the POU calls SEL,
   * MAX or TO_INT. C++ does not: the member or local hides the function. Where
   * the unit declares a variable of that name anywhere, the call is qualified
   * with the runtime's namespace; everywhere else it stays as it was.
   */
  private runtimeFunction(cppName: string): string {
    return this.declaredVariableNames.has(cppName.toUpperCase())
      ? `strucpp::${cppName}`
      : cppName;
  }

  /**
   * Emit C++ for a declaration initialiser.
   *
   * Everything but a structure initializer is an ordinary expression;
   * `structure_initialization` additionally needs the target's C++ type, which
   * only the declaration site knows, so it routes through
   * {@link generateInitializerValue}.
   */
  protected generateInitializer(
    value: Expression,
    cppType: string,
    stTypeName: string | undefined,
  ): string {
    const enumerator = this.enumeratorOfType(value, stTypeName);
    if (enumerator !== undefined) return enumerator;
    // a REFERENCE TO starts at a variable (`REF= x`, `:= x`, `:= ADR(x)`) or at what a call returns
    if (cppType.startsWith("IEC_REFERENCE_TO<")) {
      const of = addressOperand(value) ?? value;
      if (of.kind === "VariableExpression")
        return `${cppType}(${this.referenceBindTarget(of)})`;
    }
    // `c : CHAR := 'A'`: the literal is the character
    const charType = stTypeName?.toUpperCase();
    if (
      (charType === "CHAR" || charType === "WCHAR") &&
      value.kind === "LiteralExpression" &&
      value.typePrefix === undefined &&
      (value.literalType === "STRING" || value.literalType === "WSTRING")
    ) {
      return this.charLiteral(value.rawValue, charType === "WCHAR");
    }
    if (!isStructInitializerValue(value)) {
      return this.generateExpression(value);
    }
    return generateInitializerValue(
      value,
      cppType,
      stTypeName,
      this.getStructInitEmitter(),
    );
  }

  /**
   * A bare name that is a value of the declared enumeration type `T`: `T::v`.
   *
   * The value is typed by the declaration it initialises (IEC 61131-3 6.4.4.2:
   * an enumerated literal takes the type it is assigned to; it is qualified,
   * `T#v`, only to be unique). A library's manifest records an input's default
   * as written, and an enumeration type's own default is written bare (`None`
   * in `E_Unit : (None, Bar) := None`), also for a qualified_only type whose
   * values have no bare name a call site could resolve. A call omitting that
   * input emitted `NONE`, a g++ error, where the source build has
   * `E_UNIT::NONE`. Resolving against the declared type also keeps a value
   * from being taken for another enumeration's value of the same name.
   */
  private enumeratorOfType(
    value: Expression,
    stTypeName: string | undefined,
  ): string | undefined {
    if (stTypeName === undefined || value.kind !== "VariableExpression") {
      return undefined;
    }
    const v = value;
    if (
      v.fieldAccess.length > 0 ||
      (v.accessChain?.length ?? 0) > 0 ||
      (v.subscripts?.length ?? 0) > 0
    ) {
      return undefined;
    }
    const typeUpper = stTypeName.toUpperCase();
    const member = v.name.toUpperCase();
    if (this.enumTypeMembers.get(typeUpper)?.has(member) !== true) {
      return undefined;
    }
    return `${typeUpper}::${member}`;
  }

  /**
   * Hooks {@link generateInitializerValue} uses to resolve element names and
   * nested element types. Reuses the same member-mangling and field-resolution
   * helpers the statement path uses, so `p.X` in a body and `X :=` in an
   * initializer always name the same C++ member.
   */
  private getStructInitEmitter(): StructInitEmitter {
    this.structInitEmitter ??= {
      emitValue: (value: Expression): string => this.generateExpression(value),
      memberName: (
        fieldName: string,
        ownerTypeName: string | undefined,
      ): string =>
        this.needsFieldMangling(
          fieldName,
          this.resolveMemberType(ownerTypeName, fieldName),
          ownerTypeName,
        )
          ? `${fieldName}_`
          : fieldName,
      fieldTypeName: (
        fieldName: string,
        ownerTypeName: string | undefined,
      ): string | undefined => this.resolveMemberType(ownerTypeName, fieldName),
      arrayElementTypeName: (
        typeName: string | undefined,
      ): string | undefined =>
        typeName !== undefined && typeName !== "" && this.ast
          ? resolveArrayElementTypeUtil(typeName, this.ast)
          : undefined,
      initializesInPlace: (stTypeName: string | undefined): boolean =>
        this.isLifecycleFb(stTypeName),
      capture: (initializer): string =>
        this.atFileScope || addressedNames(initializer).length === 0 ? "" : "&",
      boundTo: (value, fieldName, ownerTypeName): string | undefined => {
        const of = addressOperand(value) ?? value;
        return of.kind === "VariableExpression" &&
          this.isReferenceToMember(ownerTypeName, fieldName)
          ? this.referenceBindTarget(of)
          : undefined;
      },
    };
    return this.structInitEmitter;
  }
  /** Writing the initial value of a global variable: a lambda there has nothing to capture. */
  private atFileScope = false;

  /**
   * Value-initialisation for a type that has no declared initialiser.
   *
   * Returns an empty string for composite types (structs, enums, arrays, FB
   * instances), whose default constructor already does the right thing — the
   * callers use that to skip the member entirely in a constructor initialiser
   * list.
   */
  private getTypeDefaultValue(typeName: string): string {
    const upperType = typeName.toUpperCase();
    if (upperType === "BOOL") return "false";
    if (upperType === "REAL" || upperType === "LREAL") return "0.0";
    if (upperType === "STRING") return '""';
    if (upperType === "WSTRING") return 'u""';

    // Check if it's an elementary type that uses numeric default
    const numericTypes = [
      "SINT",
      "INT",
      "DINT",
      "LINT",
      "USINT",
      "UINT",
      "UDINT",
      "ULINT",
      "BYTE",
      "WORD",
      "DWORD",
      "LWORD",
      "TIME",
      "DATE",
      "TOD",
      "DT",
      "LTIME",
      "LDATE",
      "LTOD",
      "LDT",
      "CHAR",
      "WCHAR",
    ];
    if (numericTypes.includes(upperType)) {
      return "0";
    }

    // User-defined types (structs, enums, arrays, subranges, type aliases)
    // use default initialization - return empty string to skip in initializer list
    return "";
  }

  /**
   * Collect all program instances from a configuration.
   */
  private collectProgramInstances(
    config: ConfigurationDecl,
  ): Array<{ instanceName: string; programType: string; taskName?: string }> {
    const instances: Array<{
      instanceName: string;
      programType: string;
      taskName?: string;
    }> = [];
    for (const resource of config.resources) {
      for (const task of resource.tasks) {
        for (const inst of task.programInstances) {
          instances.push(inst);
        }
      }
    }
    // a program called by name that no task runs: an instance of its own
    for (const p of config.byName ?? []) {
      if (p.own)
        instances.push({
          instanceName: p.instanceName,
          programType: p.programType,
        });
    }
    return instances;
  }

  /**
   * Count total tasks in a configuration.
   */
  private countTasks(config: ConfigurationDecl): number {
    let count = 0;
    for (const resource of config.resources) {
      count += resource.tasks.length;
    }
    return count;
  }

  /**
   * Push the descriptor(s) one located declaration produces.
   *
   * A scalar produces one. An ARRAY produces one PER ELEMENT, walking the
   * address forward by one slot each time, so `AT %MW60 : ARRAY [0..66] OF
   * WORD` fills %MW60..%MW126 (openplc-editor#565). The runtime table is flat
   * and knows nothing about aggregates -- the expansion happens here so that
   * every consumer of `locatedVars[]` (the descriptor array, the count, the
   * per-program range, the located-globals list) gets the element-level view
   * without any of them having to understand arrays.
   *
   * Bit addresses advance across the byte boundary (%IX0.7 -> %IX1.0), which
   * is why the step is computed on the linearised index rather than on
   * `byteIndex` alone.
   *
   * `dims` is `undefined` for a non-array. The semantic analyzer has already
   * rejected the array shapes that cannot be laid out linearly (multi-
   * dimensional, non-constant bounds), so anything reaching here with bounds
   * is a single dimension with a known extent.
   */
  /**
   * The dimensions a located declaration actually has, resolving a NAMED
   * ARRAY type the way the semantic analyzer already does.
   *
   * The AST builder writes bounds onto the TypeReference only for an INLINE
   * `ARRAY [a..b] OF T`. A named type (`TYPE Buf : ARRAY [0..9] OF WORD`) has
   * none, so reading `decl.type.arrayDimensions` alone made codegen see a
   * scalar where the analyzer had seen ten slots: one descriptor was emitted
   * and the pointer initialiser called `.raw_ptr()` on the array itself, which
   * does not compile. Resolving by name here keeps the two passes agreeing.
   *
   * Answers `undefined` for anything that is not a single fixed dimension --
   * multi-dimensional and variable-length shapes are rejected in semantics and
   * never reach codegen, so this is a fallback rather than a second opinion.
   */
  private resolveLocatedDims(
    typeName: string,
    dims: Array<{ start: number; end: number }> | undefined,
  ): Array<{ start: number; end: number }> | undefined {
    if (dims && dims.length > 0) return dims;
    if (!this.ast) return undefined;

    const shape = resolveArrayShapeByName(typeName, this.ast);
    if (!shape || shape.dims.length !== 1) return undefined;

    const dim = shape.dims[0];
    return dim ? [dim] : undefined;
  }

  private pushLocatedDescriptors(
    varName: string,
    address: string,
    typeName: string,
    programName: string,
    dims: Array<{ start: number; end: number }> | undefined,
  ): void {
    const parsed = parseLocatedAddress(address);
    if (!parsed) return;

    const resolved = this.resolveLocatedDims(typeName, dims);
    const dim = resolved?.length === 1 ? resolved[0] : undefined;
    if (!dim) {
      this.locatedVars.push({
        varName,
        address,
        area: parsed.area,
        size: parsed.size,
        byteIndex: parsed.byteIndex,
        bitIndex: parsed.bitIndex,
        typeName,
        programName,
      });
      return;
    }

    const isBit = parsed.size === "Bit";
    const baseSlot = isBit
      ? parsed.byteIndex * 8 + parsed.bitIndex
      : parsed.byteIndex;

    for (let iecIndex = dim.start; iecIndex <= dim.end; iecIndex++) {
      const slot = baseSlot + (iecIndex - dim.start);
      this.locatedVars.push({
        varName,
        address,
        area: parsed.area,
        size: parsed.size,
        byteIndex: isBit ? Math.floor(slot / 8) : slot,
        bitIndex: isBit ? slot % 8 : 0,
        typeName,
        programName,
        elementIndex: iecIndex,
      });
    }
  }

  /**
   * Collect a located variable for descriptor array generation.
   */
  private collectLocatedVar(
    varName: string,
    decl: VarDeclaration,
    programName: string,
  ): void {
    if (!decl.address) return;

    this.pushLocatedDescriptors(
      varName,
      decl.address,
      decl.type.name,
      programName,
      // Inline `ARRAY [a..b] OF T`: the AST builder resolves the bounds onto
      // the TypeReference. A named ARRAY type carries none here and is
      // handled by the model path, which resolves the alias first.
      decl.type.arrayDimensions,
    );
  }

  /**
   * Collect a located variable from project model for descriptor array generation.
   */
  private collectLocatedVarFromModel(
    decl: {
      name: string;
      typeName: string;
      address?: string;
      // Explicit `| undefined` (not just `?`): exactOptionalPropertyTypes is
      // on, and callers forward an optional field straight through.
      arrayDimensions?: Array<{ start: number; end: number }> | undefined;
    },
    programName: string,
  ): void {
    if (!decl.address) return;

    this.pushLocatedDescriptors(
      decl.name,
      decl.address,
      decl.typeName,
      programName,
      decl.arrayDimensions,
    );
  }

  /**
   * Generate the located variables descriptor array in the header.
   */
  private generateLocatedVarsDeclaration(): void {
    // Library compilations (no PROGRAM, no CONFIGURATION — only FBs /
    // functions / types) must NOT emit these symbols, otherwise the
    // consumer's program would see two definitions when its preamble
    // includes the library. Top-level program builds always emit them so
    // the runtime sketch can reference `locatedVars` / `locatedVarsCount`
    // unconditionally — including when the user has zero `AT %...`
    // declarations (then we emit a 1-element placeholder array because
    // C++ disallows zero-length arrays at namespace scope; the sketch's
    // binding loop iterates `i < locatedVarsCount` so the placeholder is
    // never accessed at runtime).
    const hasPrograms =
      !!this.projectModel && this.projectModel.programs.size > 0;
    if (!hasPrograms) return;

    const isEmpty = this.locatedVars.length === 0;
    const arrayLen = isEmpty ? 1 : this.locatedVars.length;

    this.emitHeader(
      "// =============================================================================",
    );
    this.emitHeader("// Located Variables Descriptor Array");
    this.emitHeader(
      "// =============================================================================",
    );
    this.emitHeader("");
    this.emitHeader("/**");
    this.emitHeader(" * Located variable descriptors for runtime I/O binding.");
    this.emitHeader(
      " * The runtime iterates this array to bind variables to I/O image tables.",
    );
    this.emitHeader(" */");
    this.emitHeader("");

    // Forward declarations for program instances.
    //
    // One line per DECLARATION, not per descriptor: a located array expands to
    // one descriptor per element, and repeating the same "AT %MW60" line 67
    // times would bury the rest of the header in noise.
    const listed = new Set<string>();
    for (const locVar of this.locatedVars) {
      const scope =
        locVar.programName === "@config"
          ? "configuration"
          : `Program_${locVar.programName}`;
      const line = `// Forward: ${locVar.varName} AT ${locVar.address} in ${scope}`;
      if (listed.has(line)) continue;
      listed.add(line);
      this.emitHeader(line);
    }
    if (isEmpty) {
      this.emitHeader("// (no located variables — placeholder entry only)");
    }
    this.emitHeader("");

    // The actual array will be defined in the implementation file
    // and initialized in the constructor
    this.emitHeader(`extern LocatedVar locatedVars[${arrayLen}];`);
    this.emitHeader(
      `constexpr uint32_t locatedVarsCount = ${this.locatedVars.length};`,
    );
    this.emitHeader("");

    // Located CONFIGURATION VAR_GLOBALs — see generateLocatedGlobalsDefinition()
    // for why the scope has to be stated rather than inferred by the runtime.
    const globalCount = this.locatedVars.filter(
      (v) => v.programName === "@config",
    ).length;
    this.emitHeader("#ifdef STRUCPP_THREADED");
    this.emitHeader(
      `extern void *locatedGlobals[${globalCount === 0 ? 1 : globalCount}];`,
    );
    this.emitHeader(`constexpr uint32_t locatedGlobalsCount = ${globalCount};`);
    this.emitHeader("#endif");
    this.emitHeader("");
  }

  /**
   * Generate the located variables array definition in the implementation.
   */
  private generateLocatedVarsDefinition(): void {
    // Mirror the declaration's library-skip + placeholder logic.
    const hasPrograms =
      !!this.projectModel && this.projectModel.programs.size > 0;
    if (!hasPrograms) return;

    const isEmpty = this.locatedVars.length === 0;
    const arrayLen = isEmpty ? 1 : this.locatedVars.length;

    this.emit(
      "// =============================================================================",
    );
    this.emit("// Located Variables Descriptor Array");
    this.emit(
      "// =============================================================================",
    );
    this.emit("");
    this.emit(`LocatedVar locatedVars[${arrayLen}] = {`);

    if (isEmpty) {
      this.emit(
        `    { LocatedArea::Input, LocatedSize::Bit, 0, 0, {0, 0, 0}, nullptr }  // placeholder; locatedVarsCount is 0`,
      );
    } else {
      for (let i = 0; i < this.locatedVars.length; i++) {
        const locVar = this.locatedVars[i]!;
        const comma = i < this.locatedVars.length - 1 ? "," : "";
        this.emit(
          `    { LocatedArea::${locVar.area}, LocatedSize::${locVar.size}, ` +
            `${locVar.byteIndex}, ${locVar.bitIndex}, {0, 0, 0}, nullptr }${comma}  // ${this.describeLocatedDescriptor(locVar)}`,
        );
      }
    }

    this.emit("};");
    this.emit("");

    this.generateLocatedGlobalsDefinition();
  }

  /**
   * Emit the located-globals pointer array plus its C-linkage accessors.
   *
   * `locatedVars[]` mixes two ownership classes: POU-local `VAR ... AT` (serviced
   * by the owning IEC task around run()) and CONFIGURATION `VAR_GLOBAL ... AT`
   * (owned by no task, so a host dispatcher must copy them at a quiescent frame
   * boundary). The descriptors carry no scope, and a runtime cannot recover it:
   * globals are file-scope singletons that appear nowhere in the configuration
   * object graph. Runtimes previously *inferred* the split from each entry's
   * position in locatedVars[], which broke as soon as a POU declared a located
   * variable and silently stopped servicing every located global.
   *
   * So state it here instead. locatedGlobals[] holds the canonical storage
   * pointer of every located VAR_GLOBAL — the same raw_ptr() value written into
   * locatedVars[].pointer — letting a runtime identify the config-scope entries by
   * pointer identity, independent of array order. Located variables are always
   * elementary types, so every entry is a scalar IECVar and raw_ptr() exists.
   *
   * Emitted only under STRUCPP_THREADED: freestanding targets bind every located
   * variable directly and have no dispatcher, so they would pay RAM for nothing.
   *
   * The accessors are emitted here rather than left to a host runtime's shim so
   * the generated code stays self-contained. A shim referencing these symbols
   * would fail to COMPILE against an older project's generated header, whereas an
   * accessor emitted beside its own array always matches. A runtime predating
   * this simply never resolves the symbols and skips located globals.
   */
  private generateLocatedGlobalsDefinition(): void {
    const globals = this.locatedVars.filter((v) => v.programName === "@config");
    // C++ forbids zero-length arrays at namespace scope; emit a placeholder and
    // report count 0, exactly as locatedVars[] does. That lets a runtime tell
    // "accessors absent" (older project — cannot service globals) apart from
    // "present but count 0" (project genuinely has no located globals).
    const arrayLen = globals.length === 0 ? 1 : globals.length;

    this.emit("#ifdef STRUCPP_THREADED");
    this.emit(
      "// Canonical storage pointers of the located CONFIGURATION VAR_GLOBALs.",
    );
    this.emit(
      "// Populated in the configuration constructor (like locatedVars[] above).",
    );
    this.emit(`void *locatedGlobals[${arrayLen}] = {`);
    if (globals.length === 0) {
      this.emit(`    nullptr  // placeholder; locatedGlobalsCount is 0`);
    } else {
      for (let i = 0; i < globals.length; i++) {
        const g = globals[i]!;
        const comma = i < globals.length - 1 ? "," : "";
        this.emit(
          `    nullptr${comma}  // ${this.describeLocatedDescriptor(g)}`,
        );
      }
    }
    this.emit("};");
    this.emit("");
    this.emit(
      "// C linkage: a host runtime is built once and loads many .so files, so it",
    );
    this.emit(
      "// cannot reach namespaced C++ symbols by mangled name portably.",
    );
    this.emit(
      'extern "C" void *const *strucpp_get_located_globals(void) { return locatedGlobals; }',
    );
    this.emit(
      'extern "C" uint32_t strucpp_get_located_global_count(void) { return locatedGlobalsCount; }',
    );
    this.emit("");
    this.generateGlobalLockHooks(globals);
    this.emit("#endif  // STRUCPP_THREADED");
    this.emit("");
  }

  /**
   * The C-linkage hooks a runtime service uses to take a global's lock by
   * index `g` (see {@link lockedGlobals} for the order), and to find the global
   * a located-global entry belongs to. Emitted inside the STRUCPP_THREADED
   * block of the configuration TU.
   */
  private generateGlobalLockHooks(located: LocatedVarDescriptor[]): void {
    const globals = lockedGlobals(this.projectModel);
    const index = new Map(globals.map((g, i) => [g.key, i]));
    this.emit("// Each CONFIGURATION global's lock, by index.");
    this.emit("static detail::GlobalMutex *strucpp_global_mutex(uint32_t g) {");
    if (globals.length === 0) {
      this.emit("    (void)g;");
      this.emit("    return nullptr;");
    } else {
      if (this.options.plcDataBlock) {
        this.emit("    if (plc_data == nullptr) return nullptr;");
      }
      this.emit("    switch (g) {");
      globals.forEach((g, i) =>
        this.emit(
          `        case ${i}: return ${this.globalStorage(g.name)}.lock_handle();`,
        ),
      );
      this.emit("        default: return nullptr;");
      this.emit("    }");
    }
    this.emit("}");
    this.emit(
      `extern "C" uint32_t strucpp_global_count(void) { return ${globals.length}; }`,
    );
    this.emit(
      'extern "C" bool strucpp_global_try_lock(uint32_t g) { return detail::global_try_lock(strucpp_global_mutex(g)); }',
    );
    this.emit(
      'extern "C" void strucpp_global_lock(uint32_t g) { detail::global_lock(strucpp_global_mutex(g)); }',
    );
    this.emit(
      'extern "C" void strucpp_global_unlock(uint32_t g) { detail::global_unlock(strucpp_global_mutex(g)); }',
    );
    this.emit("// locatedGlobals[k] -> the index of the global it is in.");
    this.emit('extern "C" int32_t strucpp_located_global_index(uint32_t k) {');
    if (located.length === 0) {
      this.emit("    (void)k;");
      this.emit("    return -1;");
    } else {
      const entries = located.map(
        (v) => index.get(v.varName.toUpperCase()) ?? -1,
      );
      this.emit(
        `    static const int32_t index[${entries.length}] = {${entries.join(", ")}};`,
      );
      this.emit(`    return k < ${entries.length} ? index[k] : -1;`);
    }
    this.emit("}");
  }

  /**
   * This program's contiguous slice [offset, offset+count) of the project-wide
   * locatedVars[] table. The table is built in program-iteration order, so a
   * single program's located vars are contiguous. Used by the STRUCPP_THREADED
   * located_range() override so the runtime can scope located I/O copy-in/out
   * to the owning task.
   */
  private locatedRangeForProgram(programName: string): {
    offset: number;
    count: number;
  } {
    let offset = -1;
    let count = 0;
    for (let i = 0; i < this.locatedVars.length; i++) {
      if (this.locatedVars[i]!.programName === programName) {
        if (offset < 0) offset = i;
        count++;
      }
    }
    return { offset: offset < 0 ? 0 : offset, count };
  }

  /**
   * Generate initialization code for located variable pointers.
   * Called from within a program constructor.
   */
  private generateLocatedVarPointerInit(
    programName: string,
    indent: string = "    ",
    // Member accessor between the variable name and `.raw_ptr()`. Empty for
    // program-local `VAR AT` (the member is the IEC value directly); ".value"
    // for configuration VAR_GLOBAL (the member is a GlobalVar<V> wrapper).
    memberAccess: string = "",
  ): void {
    const progVars = this.locatedVars.filter(
      (v) => v.programName === programName,
    );
    if (progVars.length === 0) return;

    this.emit(`${indent}// Initialize located variable pointers`);
    // Walk the global array by position rather than looking each entry back
    // up by name. A located ARRAY contributes one descriptor per element, all
    // sharing a varName, so a name lookup (`findIndex`) resolves every one of
    // them to the FIRST slot: element 0 would be bound N times and elements
    // 1..N-1 left null (openplc-editor#565). The index is right here anyway.
    for (let index = 0; index < this.locatedVars.length; index++) {
      const locVar = this.locatedVars[index]!;
      if (locVar.programName !== programName) continue;
      this.emit(
        `${indent}locatedVars[${index}].pointer = ${this.locatedStorageExpr(locVar, memberAccess)};`,
      );
    }

    // Configuration VAR_GLOBALs additionally record their storage pointer in
    // locatedGlobals[], which is what lets a host runtime tell config-scope
    // entries from POU-local ones without guessing from array position. Emitted
    // here (rather than as a static initializer) because raw_ptr() is not a
    // constant expression, and to keep it beside the locatedVars[] population it
    // must agree with.
    if (programName === "@config") {
      this.emit("#ifdef STRUCPP_THREADED");
      this.emit(`${indent}// Initialize located-global pointers`);
      for (let g = 0; g < progVars.length; g++) {
        const locVar = progVars[g]!;
        this.emit(
          `${indent}locatedGlobals[${g}] = ${this.locatedStorageExpr(locVar, memberAccess)};`,
        );
      }
      this.emit("#endif");
    }
  }

  /**
   * The C++ expression yielding the storage a descriptor binds to.
   *
   * Scalar: `name[.value].raw_ptr()`. Array element: `name[.value][i].raw_ptr()`,
   * where `i` is the IEC index — `IEC_ARRAY_1D::operator[]` maps the declared
   * index range onto its internal storage, so the declared index is what goes
   * in, not a zero-based offset.
   */
  private locatedStorageExpr(
    locVar: LocatedVarDescriptor,
    memberAccess: string,
  ): string {
    const element =
      locVar.elementIndex === undefined ? "" : `[${locVar.elementIndex}]`;
    const storage =
      locVar.programName === "@config"
        ? this.globalStorage(locVar.varName)
        : locVar.varName;
    return `${storage}${memberAccess}${element}.raw_ptr()`;
  }

  /**
   * How a descriptor labels itself in the generated table's trailing comment.
   *
   * For an array element this is the address the element actually occupies,
   * not the array's declared base — 67 rows all reading `AT %MW60` would tell
   * a reader nothing about which slot each row binds.
   */
  private describeLocatedDescriptor(locVar: LocatedVarDescriptor): string {
    if (locVar.elementIndex === undefined) {
      return `${locVar.varName} AT ${locVar.address}`;
    }
    const areaChar = { Input: "I", Output: "Q", Memory: "M" }[locVar.area];
    const sizeChar = {
      Bit: "X",
      Byte: "B",
      Word: "W",
      DWord: "D",
      LWord: "L",
    }[locVar.size];
    const offset =
      locVar.size === "Bit"
        ? `${locVar.byteIndex}.${locVar.bitIndex}`
        : `${locVar.byteIndex}`;
    return `${locVar.varName}[${locVar.elementIndex}] AT %${areaChar}${sizeChar}${offset}`;
  }

  /**
   * Emit a line to the implementation output.
   */
  protected emit(line: string): void {
    this.output.push(line);
    this.currentLine++;
  }

  /**
   * Emit a line to the header output.
   */
  private emitHeader(line: string): void {
    this.headerOutput.push(line);
    this.currentHeaderLine++;
  }

  /**
   * Emit a #line directive before implementation code for source-level debugging.
   */
  private emitLineDirective(stLine: number): void {
    if (this.options.lineDirectives) {
      const fn = (
        this.options.lineDirectiveFileName ?? this.options.fileName
      ).replaceAll("\\", "/");
      this.emit(`#line ${stLine} "${fn}"`);
    }
  }

  /**
   * Emit a #line directive before header code for source-level debugging.
   */
  private emitHeaderLineDirective(stLine: number): void {
    if (this.options.lineDirectives) {
      const fn = (
        this.options.lineDirectiveFileName ?? this.options.fileName
      ).replaceAll("\\", "/");
      this.emitHeader(`#line ${stLine} "${fn}"`);
    }
  }

  /**
   * Record a line mapping from ST to C++.
   * Used in Phase 3+ for debugging support.
   */
  private recordLineMapping(stLine: number, cppStartLine: number): void {
    // currentLine points to the *next* line to be emitted, so the last
    // emitted line is currentLine - 1.
    const lastEmittedLine = this.currentLine - 1;
    const existing = this.lineMap.get(stLine);
    if (existing !== undefined) {
      existing.cppEndLine = lastEmittedLine;
    } else {
      this.lineMap.set(stLine, {
        cppStartLine,
        cppEndLine: lastEmittedLine,
      });
    }
  }

  private recordHeaderLineMapping(
    stLine: number,
    headerStartLine: number,
  ): void {
    const lastEmittedHeaderLine = this.currentHeaderLine - 1;
    const existing = this.headerLineMap.get(stLine);
    if (existing !== undefined) {
      existing.cppEndLine = lastEmittedHeaderLine;
    } else {
      this.headerLineMap.set(stLine, {
        cppStartLine: headerStartLine,
        cppEndLine: lastEmittedHeaderLine,
      });
    }
  }
}

/**
 * Generate C++ code from a compilation unit.
 * Convenience function that creates a generator and runs code generation.
 */
export function generateCode(
  ast: CompilationUnit,
  symbolTables: SymbolTables,
  options?: Partial<CodeGenOptions>,
): CodeGenResult {
  const generator = new CodeGenerator(symbolTables, options);
  return generator.generate(ast);
}

/** x of ADR(x) or REF(x). */
function addressOperand(value: Expression): Expression | undefined {
  if (value.kind === "RefExpression") return value.operand;
  return value.kind === "FunctionCallExpression" &&
    value.functionName.toUpperCase() === "ADR"
    ? value.arguments[0]?.value
    : undefined;
}
/** The variables whose address an initial value takes. */
function addressedNames(value: Expression): string[] {
  const out: string[] = [];
  walkAST(value, (node) => {
    const of = addressOperand(node as Expression);
    if (of?.kind === "VariableExpression") out.push(of.name.toUpperCase());
  });
  return out;
}

function isIntegerName(type: string | undefined): boolean {
  return /^U?[SDL]?INT$/i.test(type ?? "");
}
