// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ Abstract Syntax Tree Definitions
 *
 * This module defines the AST node types used throughout the compiler.
 * The AST is produced by the CST visitor from the parser output.
 */

import type { SourceSpan } from "../types.js";

// =============================================================================
// Base Types
// =============================================================================

/**
 * Base interface for all AST nodes.
 */
export interface ASTNode {
  /** Node type discriminator */
  readonly kind: string;

  /** Source location of this node */
  sourceSpan: SourceSpan;

  /** Parent node (set during tree construction) */
  parent?: ASTNode;

  /**
   * Attribute pragmas written right before the declaration
   * (`{attribute 'qualified_only'}`, CODESYS "Attribute Pragmas"), attached
   * after parsing (frontend/attributes.ts). Absent when there are none.
   */
  attributes?: Attribute[];
}

/** An attribute pragma; see {@link Attribute}. */
export type PragmaAttribute = Attribute;

/** True when the node carries the attribute (case-insensitive name). */
export function hasAttribute(node: ASTNode | undefined, name: string): boolean {
  const wanted = name.toLowerCase();
  return (
    node?.attributes?.some((a) => a.name.toLowerCase() === wanted) ?? false
  );
}

/**
 * Base interface for typed AST nodes (after semantic analysis).
 */
export interface TypedNode extends ASTNode {
  /** Resolved type after type checking */
  resolvedType?: IECType;
}

// =============================================================================
// Type System
// =============================================================================

/**
 * Base interface for IEC types.
 */
export interface IECType {
  readonly typeKind: string;
}

/**
 * Elementary type (BOOL, INT, REAL, etc.)
 */
export interface ElementaryType extends IECType {
  typeKind: "elementary";
  name: string;
  sizeBits: number;
}

/**
 * Array type
 */
export interface ArrayType extends IECType {
  typeKind: "array";
  elementType: IECType;
  dimensions: Array<{ start: number; end: number }>;
}

/**
 * Structure type
 */
export interface StructType extends IECType {
  typeKind: "struct";
  name: string;
  fields: Map<string, IECType>;
}

/**
 * Enumeration type
 */
export interface EnumType extends IECType {
  typeKind: "enum";
  name: string;
  values: string[];
  /**
   * Base type (upper case) of a data type with named values, IEC 61131-3 Ed.3
   * 6.4.4.3 (`T : USINT (A := 0, ...)`), whose values are values of that type.
   * Absent for an enumeration (6.4.4.2).
   */
  baseType?: string;
  /**
   * Declared `{attribute 'strict'}` (CODESYS "Enumeration", strict
   * programming rules): no arithmetic, and only its own values assigned, so
   * a data type with named values is checked as an enumeration.
   */
  strict?: true;
}

/**
 * Reference type (REF_TO)
 */
export interface ReferenceType extends IECType {
  typeKind: "reference";
  referencedType: IECType;
  isImplicitDeref: boolean; // true for REFERENCE_TO (CODESYS), false for REF_TO
}

/**
 * Function block type
 */
export interface FunctionBlockType extends IECType {
  typeKind: "functionBlock";
  name: string;
  inputVars: Map<string, IECType>;
  outputVars: Map<string, IECType>;
  inoutVars: Map<string, IECType>;
}

// =============================================================================
// Compilation Unit
// =============================================================================

/**
 * A CODESYS attribute pragma, `{attribute 'name'}` or `{attribute 'name' := 'value'}`, as written.
 */
export interface Attribute {
  name: string;
  value?: string;
}

/**
 * Root node representing a complete compilation unit.
 */
/**
 * Where a declaration stands among namespaces (IEC 61131-3 6.9). Set by the
 * AST builder; `lowerNamespaces` resolves the names and clears it.
 */
export interface NamespaceScoped {
  /** The namespace it is declared in, outermost first, as written; absent in the global namespace. */
  namespace?: string[];
  /** The namespaces its USING directives name (its own, its namespaces' and its file's), each split at its dots. */
  usings?: string[][];
  /** In a namespace declared INTERNAL: the path of the innermost such namespace. */
  internalTo?: string[];
  /**
   * The namespace it was declared in, outermost first, kept by the namespace
   * pass (which removes `namespace`) for the access rules after it: an
   * INTERNAL member is reachable only within its namespace (IEC 61131-3
   * 6.6.5.9, 6.6.5.10).
   */
  declaredIn?: string[];
}

export interface CompilationUnit extends ASTNode {
  kind: "CompilationUnit";
  programs: ProgramDeclaration[];
  functions: FunctionDeclaration[];
  functionBlocks: FunctionBlockDeclaration[];
  interfaces: InterfaceDeclaration[];
  types: TypeDeclaration[];
  configurations: ConfigurationDeclaration[];
  globalVarBlocks: VarBlock[];
  /**
   * The interfaces of the libraries the unit is compiled against, as
   * synthetic declarations (method prototypes only). Consulted wherever an
   * interface is looked up by name, never emitted: their C++ rides in the
   * libraries' chunks. See `libraryOopDeclarations`.
   */
  libraryInterfaces?: InterfaceDeclaration[];
  /**
   * The libraries' function blocks with EXTENDS, IMPLEMENTS or methods, as
   * synthetic declarations (no variables, no bodies), for the same lookups.
   */
  libraryFunctionBlocks?: FunctionBlockDeclaration[];
  /**
   * VAR_CONFIG blocks outside a CONFIGURATION, in a global variable list as
   * CODESYS has them ("Variable: VAR_CONFIG"). Those of a CONFIGURATION are in
   * its {@link ConfigurationDeclaration.varConfigBlocks}.
   */
  varConfigBlocks?: VarConfigBlock[];
}

// =============================================================================
// Program Organization Units
// =============================================================================

/**
 * PROGRAM declaration
 */
export interface ProgramDeclaration extends ASTNode, NamespaceScoped {
  kind: "ProgramDeclaration";
  /** CODESYS attribute pragmas written right before the declaration. */
  attributes?: Attribute[];
  name: string;
  /** `name` as the engineer spelled it — see `VarDeclaration.declaredNames`. */
  declaredName?: string;
  varBlocks: VarBlock[];
  /** Its VAR_ACCESS blocks (Prog_Access_Decls, Table 47 9): access paths, not variables of the program. */
  varAccessBlocks?: VarAccessBlock[];
  /**
   * As written (CODESYS "Object: Method", "Object: Property": below a program
   * too); moved to a block of the program's name by lower-program-members.ts.
   */
  methods?: MethodDeclaration[];
  properties?: PropertyDeclaration[];
  body: Statement[];
}

/**
 * FUNCTION declaration
 */
export interface FunctionDeclaration extends ASTNode, NamespaceScoped {
  kind: "FunctionDeclaration";
  /** CODESYS attribute pragmas written right before the declaration. */
  attributes?: Attribute[];
  name: string;
  /** `name` as the engineer spelled it — see `VarDeclaration.declaredNames`. */
  declaredName?: string;
  returnType: TypeReference;
  varBlocks: VarBlock[];
  body: Statement[];
}

/**
 * FUNCTION_BLOCK declaration
 */
export interface FunctionBlockDeclaration extends ASTNode, NamespaceScoped {
  kind: "FunctionBlockDeclaration";
  /** CODESYS attribute pragmas written right before the declaration. */
  attributes?: Attribute[];
  name: string;
  /** `name` as the engineer spelled it — see `VarDeclaration.declaredNames`. */
  declaredName?: string;
  /**
   * A CLASS (IEC 61131-3 6.6.5): the function block's declaration with VAR
   * and VAR_EXTERNAL sections only, no body, and methods called on an
   * instance, never the instance itself (6.6.5.2).
   */
  isClass?: boolean;
  /**
   * The methods and properties of the PROGRAM of this name
   * (lower-program-members.ts): no type of its own, the program's instance is
   * its only one.
   */
  ofProgram?: true;
  isAbstract: boolean;
  isFinal: boolean;
  extends?: string;
  implements?: string[];
  varBlocks: VarBlock[];
  methods: MethodDeclaration[];
  properties: PropertyDeclaration[];
  body: Statement[];
  /**
   * Library blocks only (`CompilationUnit.libraryFunctionBlocks`): the pins
   * the library's codegen renamed in C++ (a pin named like a method of the
   * block), upper-case name → C++ name, from the manifest's `cppName`.
   */
  libraryCppNames?: Record<string, string>;
  /**
   * Library blocks only: the upper-case names of its variables (pins and VAR
   * members, inherited ones included) from the manifest; a library block's
   * synthetic declaration has no variable blocks.
   */
  libraryVariables?: string[];
}

/**
 * Visibility modifier for OOP members
 */
/**
 * Access specifier (IEC 61131-3 6.6.5.9, 6.6.5.10). INTERNAL is access
 * within the namespace: the compilation unit here, a library for its own
 * blocks (a library exports PUBLIC methods only).
 */
export type Visibility = "PUBLIC" | "PRIVATE" | "PROTECTED" | "INTERNAL";

/**
 * METHOD declaration within a Function Block
 */
export interface MethodDeclaration extends ASTNode, NamespaceScoped {
  kind: "MethodDeclaration";
  /** CODESYS attribute pragmas written right before the declaration. */
  attributes?: Attribute[];
  name: string;
  /** `name` as the engineer spelled it — see `VarDeclaration.declaredNames`. */
  declaredName?: string;
  visibility: Visibility;
  isAbstract: boolean;
  isFinal: boolean;
  isOverride: boolean;
  returnType?: TypeReference;
  varBlocks: VarBlock[];
  body: Statement[];
  /** The code of a property's GET or SET that has variables of its own: "GET of PROPERTY 'P'". */
  accessorOf?: string;
}

/**
 * INTERFACE declaration (top-level POU)
 */
export interface InterfaceDeclaration extends ASTNode, NamespaceScoped {
  kind: "InterfaceDeclaration";
  /** CODESYS attribute pragmas written right before the declaration. */
  attributes?: Attribute[];
  name: string;
  /** `name` as the engineer spelled it — see `VarDeclaration.declaredNames`. */
  declaredName?: string;
  extends?: string[];
  methods: MethodDeclaration[];
  /**
   * Property prototypes (CODESYS "Object: Property", on an interface): the
   * accessors a block implementing the interface provides. `getter` /
   * `setter` are empty arrays for an accessor the interface declares, absent
   * otherwise. Empty when the interface declares no property.
   */
  properties: PropertyDeclaration[];
  /** Set on an interface a linked library declares: checked like the unit's own, emitted by the library. */
  library?: string;
}

/**
 * PROPERTY declaration within a Function Block, or a property signature within an INTERFACE
 */
export interface PropertyDeclaration extends ASTNode {
  kind: "PropertyDeclaration";
  /** CODESYS attribute pragmas written right before the declaration. */
  attributes?: Attribute[];
  name: string;
  /** `name` as the engineer spelled it — see `VarDeclaration.declaredNames`. */
  declaredName?: string;
  type: TypeReference;
  visibility: Visibility;
  isAbstract?: true;
  isFinal?: true;
  getter?: Statement[];
  setter?: Statement[];
}

// =============================================================================
// Variable Declarations
// =============================================================================

/**
 * Variable block type
 */
export type VarBlockType =
  | "VAR"
  | "VAR_INPUT"
  | "VAR_OUTPUT"
  | "VAR_IN_OUT"
  | "VAR_EXTERNAL"
  | "VAR_GLOBAL"
  | "VAR_TEMP"
  | "VAR_INST"
  /** Static: one storage per POU, kept between calls (CODESYS "Variable: VAR_STAT"). */
  | "VAR_STAT";

/**
 * Variable block (VAR, VAR_INPUT, etc.)
 */
export interface VarBlock extends ASTNode, NamespaceScoped {
  kind: "VarBlock";
  /**
   * A VAR_GLOBAL written in this PROGRAM, moved to the project's globals
   * (lower-program-globals.ts): a back end that instantiates programs itself
   * refuses a second instance of it.
   */
  programGlobalOf?: string;
  /** CODESYS attribute pragmas written right before the declaration. */
  attributes?: Attribute[];
  blockType: VarBlockType;
  isConstant: boolean;
  /**
   * True for `RETAIN` and for `PERSISTENT`.
   *
   * PERSISTENT is folded in rather than tracked separately: CODESYS
   * distinguishes them (PERSISTENT also survives a program download) and this
   * toolchain does not implement that yet, so the honest mapping is the weaker
   * guarantee both share. Splitting them would mean claiming a guarantee
   * nothing delivers.
   */
  isRetain: boolean;
  /**
   * True when the block spelled `NON_RETAIN` explicitly.
   *
   * Semantically the default — a plain `VAR` is already non-retained — so
   * nothing downstream branches on it. It is recorded so the qualifier is not
   * silently dropped by anything that reproduces source from the AST (the LSP
   * formatter, `--decompile-lib`), and so `NON_RETAIN` combined with `RETAIN`
   * can be reported as the contradiction it is.
   */
  isNonRetain: boolean;
  /**
   * Access specifier written on the section (`VAR PROTECTED`, IEC 61131-3
   * §6.6.5.10 / §6.6.7.2.6). Absent when none was written.
   */
  access?: Visibility;
  declarations: VarDeclaration[];
}

/**
 * Single variable declaration
 */
export interface VarDeclaration extends ASTNode {
  kind: "VarDeclaration";
  /** CODESYS attribute pragmas written right before the declaration. */
  attributes?: Attribute[];
  names: string[];
  /**
   * The same names, spelled as they were declared.
   *
   * `names` is folded (IEC 61131-3 §6.1.2) and everything that resolves,
   * checks or mangles keeps using it. This is for the strings a descriptor
   * reports, where `spPressureAlt` must not become `SPPRESSUREALT`. Parallel
   * to `names`; absent on declarations not built from source.
   */
  declaredNames?: string[];
  /**
   * A VAR_INST of a method, made a variable of the block
   * (semantic/method-instance-vars.ts), or a global of a named list
   * (lower-global-lists.ts): `declaredNames` is its path, `METHOD.NAME` in
   * the instance, `LIST.NAME`.
   */
  ofMethod?: true;
  type: TypeReference;
  initialValue?: Expression;
  /** The initial value is written `REF= v` (CODESYS "Data Type: REFERENCE"): only of a REFERENCE TO. */
  refInitialized?: true;
  /**
   * The element type's initial value of an `ARRAY [*]`, whose size is not
   * known here, so it has no initialValue of its own: a function's VAR_OUTPUT
   * ARRAY [*] starts each call with every element at it (type-defaults.ts).
   */
  elementInitialValue?: Expression;
  /**
   * An input whose initial value reads a variable rather than only constants:
   * a call that omits the input cannot evaluate it there, so it must pass it
   * (set by the analyzer, or by the loader for a library method).
   */
  defaultNotConstant?: true;
  /**
   * Arguments for the instance's FB_Init, written after the type:
   * `com1 : serialdevice(iCOMnum := 1);` (CODESYS "Method: FB_Init"). Empty
   * for `fb : T();`; absent when no parentheses follow the type.
   */
  initArguments?: Argument[];
  /** The `AT` operand verbatim: a `%` location, or an OpenPLC alias name. */

  address?: string;
  /**
   * Which form {@link address} took.
   *
   * `"direct"` is an IEC `%` location. `"alias"` is a bare identifier, which
   * the OpenPLC Editor uses as a symbolic name for an I/O channel and resolves
   * to a real address before compiling. Absent when there is no address.
   *
   * Consumers that need a compilable location must check this: an alias is
   * accepted by the parser for the editor's benefit, never by a compile.
   *
   * `"relative"` is a structure member's place in its structure (IEC 61131-3
   * 6.4.4.7): `%B2` or `%X3.0`, in {@link address} without spaces.
   *
   * `"partly"` is a partly specified location, `%I*`, `%Q*` or `%M*` (IEC
   * 61131-3 6.5.5.4, Table 16 11): VAR_CONFIG gives each instance its address.
   */
  addressKind?: "direct" | "alias" | "relative" | "partly";
  /**
   * Span of the `AT` operand itself, so a caller can read it back from the
   * original source. The lexer upper-cases identifiers, so {@link address}
   * loses the spelling the user typed — an editor that writes the declaration
   * back to disk has to slice the source to keep `Motor_Start` from becoming
   * `MOTOR_START`. Absent when there is no address.
   */
  addressSpan?: SourceSpan;
  /**
   * `AT %IB12 : REAL;` without a name (IEC 61131-3 6.5.5.3): the declaration
   * gives the direct variable its type. Named `__DIRECT_<address>`, the name a
   * direct variable written in a body resolves to.
   */
  anonymousAt?: true;
  /**
   * Span of each declared name, positionally matching {@link names}, for the
   * same reason as {@link addressSpan}: the AST holds the folded-case name and
   * only the source holds the user's spelling.
   */
  nameSpans?: SourceSpan[];
  /**
   * `R_EDGE` / `F_EDGE` on a BOOL input (IEC 61131-3 Annex A `Edge_Decl`,
   * §6.6.3.2 item 13): the body sees the output of an implicit R_TRIG / F_TRIG
   * on the input. Absent on an ordinary declaration.
   */
  edge?: "R_EDGE" | "F_EDGE";
  /** Span of the `R_EDGE` / `F_EDGE` qualifier. */
  edgeSpan?: SourceSpan;
  /**
   * A member a structure inherits through EXTENDS: the base structure that
   * declares it. Set by lower-struct-extends.ts; absent on a structure's own
   * members and on every other declaration.
   */
  inheritedFrom?: string;
}

// =============================================================================
// Type Declarations
// =============================================================================

/**
 * TYPE declaration block
 */
export interface TypeDeclaration extends ASTNode, NamespaceScoped {
  kind: "TypeDeclaration";
  /** CODESYS attribute pragmas written right before the declaration. */
  attributes?: Attribute[];
  name: string;
  /** `name` as the engineer spelled it — see `VarDeclaration.declaredNames`. */
  declaredName?: string;
  definition: TypeDefinition;
  /**
   * Default value attached to the type itself
   * (`TYPE Temp : REAL := 25.0; END_TYPE`, `TYPE Origin : Point := (x := 0.0);`).
   *
   * IEC 61131-3 Annex B.1.3.3 `initialized_simple_type_declaration` /
   * `initialized_structure` / `initialized_array_type_declaration`. Applied to
   * every declaration of the type that does not carry its own initialiser — see
   * `applyTypeDefaults` in the AST builder.
   */
  defaultValue?: Expression;
  /** Set on a TYPE hoisted from an inline enumeration or subrange, or from an array of arrays. */
  inline?: InlineTypeOrigin;
  /**
   * `TYPE D EXTENDS B : STRUCT ...` (CODESYS "Data Structure: STRUCT",
   * extension of a type declaration): the base structure, as written.
   */
  extends?: string;
  /** Set on a type a linked library declares; its enumeration members are reached only qualified. */
  library?: string;
}

/** Where a hoisted inline type was written. */
export interface InlineTypeOrigin {
  /** First variable of the declaration ("" for the inner array of an array of arrays, which many may use). */
  variable: string;
  /** POU, type or TEST that holds the declaration ("" as above). */
  container: string;
  /** POU whose bodies see the members; absent for global, CONFIGURATION and STRUCT fields. */
  owner?: string;
}

/**
 * Type definition (struct, enum, array, subrange, or alias)
 */
export type TypeDefinition =
  | StructDefinition
  | EnumDefinition
  | ArrayDefinition
  | SubrangeDefinition
  | TypeReference;

/**
 * Structure definition
 */
export interface StructDefinition extends ASTNode {
  kind: "StructDefinition";
  /**
   * Its members. For a structure that EXTENDS another (CODESYS "Data
   * Structure: STRUCT", extension of a type declaration), the base's members
   * come first, each marked `inheritedFrom` (lower-struct-extends.ts).
   */
  fields: VarDeclaration[];
  /** The structure it EXTENDS, as written. */
  extends?: string;
  /** CODESYS's UNION: every member at offset 0, the size of the largest. */
  union?: boolean;
  /**
   * `STRUCT OVERLAP` (IEC 61131-3 6.4.4.7): members with relative locations
   * may share memory, and the structure cannot be initialized explicitly.
   */
  overlap?: true;
}

/**
 * Enumeration member with optional explicit value
 */
export interface EnumMember extends ASTNode {
  kind: "EnumMember";
  /** CODESYS attribute pragmas written right before the declaration. */
  attributes?: Attribute[];
  name: string;
  /** `name` as the engineer spelled it — see `VarDeclaration.declaredNames`. */
  declaredName?: string;
  value?: Expression;
}

/**
 * Enumeration definition
 * Supports both simple enums: (RED, YELLOW, GREEN)
 * and typed enums with explicit values: INT (IDLE := 0, RUNNING := 1)
 */
export interface EnumDefinition extends ASTNode {
  kind: "EnumDefinition";
  baseType?: TypeReference;
  members: EnumMember[];
  defaultValue?: string;
}

/**
 * Subrange definition
 * Restricts a base type to a range of values: INT(0..100)
 */
export interface SubrangeDefinition extends ASTNode {
  kind: "SubrangeDefinition";
  baseType: TypeReference;
  lowerBound: Expression;
  upperBound: Expression;
}

/**
 * Array definition
 */
export interface ArrayDefinition extends ASTNode {
  kind: "ArrayDefinition";
  dimensions: ArrayDimension[];
  elementType: TypeReference;
}

/**
 * Array dimension
 * For fixed bounds: start and end are set, isVariableLength is false
 * For variable-length (ARRAY[*]): isVariableLength is true, start/end are undefined
 */
export interface ArrayDimension extends ASTNode {
  kind: "ArrayDimension";
  isVariableLength: boolean;
  start?: Expression;
  end?: Expression;
}

/**
 * Reference kind for type references
 */
export type ReferenceKind = "none" | "ref_to" | "reference_to" | "pointer_to";

/**
 * Type reference (name of a type)
 */
export interface TypeReference extends ASTNode {
  kind: "TypeReference";
  name: string;
  isReference: boolean; // true for REF_TO (for backwards compat)
  referenceKind: ReferenceKind; // more specific: "none", "ref_to", or "reference_to"
  /**
   * Every reference level, outermost first, when there is more than one:
   * `POINTER TO REF_TO INT` is `["pointer_to", "ref_to"]` with `name` "INT".
   * `referenceKind` is always the first entry. Absent for zero or one level,
   * so single-level types are unchanged.
   */
  referenceChain?: ReferenceKind[];
  /**
   * An anonymous type written inside a declaration: `a : (Idle, Running);`
   * or `a : INT(0..100);`. The AST keeps it where it was written; compile
   * lowers it to a TYPE declaration (see `lowerInlineTypes`) and points
   * `name` at that, so it behaves exactly like the declared equivalent.
   */
  inlineDefinition?: EnumDefinition | SubrangeDefinition;
  /**
   * The elements are arrays themselves, written there: `ARRAY[1..2] OF ARRAY[0..2] OF INT`, as is the name an element's
   * type has here (`__ARRAY_0_2_OF_INT`). `lowerInlineTypes` declares it once as a TYPE, for all that are written alike.
   */
  elementArray?: {
    name: string;
    definition: ArrayDefinition | SubrangeDefinition;
  };
  maxLength?: number | string; // For STRING(n) / WSTRING(n) parameterized length; string for constant names
  arrayDimensions?: Array<{ start: number; end: number }>; // For __INLINE_ARRAY_* types
  elementTypeName?: string; // Element type for inline arrays (e.g. "BYTE" for ARRAY[0..7] OF BYTE)

  /**
   * Declared length of the ELEMENT of an inline array —
   * `ARRAY [0..3] OF STRING(23)`. Separate from `maxLength`, which belongs to
   * the type itself: on an inline array the TypeReference describes the array.
   */
  elementMaxLength?: number | string;
  /**
   * The element's reference levels, outermost first, for an inline array of
   * pointers or references: `ARRAY[0..3] OF POINTER TO INT` is
   * `["pointer_to"]` with `elementTypeName` "INT". Absent for plain elements.
   */
  elementReferenceChain?: ReferenceKind[];
}

// =============================================================================
// Configuration
// =============================================================================

/**
 * CONFIGURATION declaration
 */
export interface ConfigurationDeclaration extends ASTNode {
  kind: "ConfigurationDeclaration";
  name: string;
  varBlocks: VarBlock[];
  resources: ResourceDeclaration[];
  /** Its VAR_CONFIG blocks (Config_Init). */
  varConfigBlocks?: VarConfigBlock[];
  /** Its VAR_ACCESS blocks (Access_Decls, Table 62 10a). */
  varAccessBlocks?: VarAccessBlock[];
}

/**
 * VAR_ACCESS ... END_VAR (IEC 61131-3 6.8.1): the names which "some of the
 * communication services specified in IEC 61131-5" reach variables by, in a
 * CONFIGURATION (Table 62 10a to 10i) or a PROGRAM (Table 47 9). Resolving a
 * path needs the program instances, which the code generator knows; STruC++'s
 * own C++ output has no communication services and leaves them out.
 */
export interface VarAccessBlock extends ASTNode {
  kind: "VarAccessBlock";
  entries: VarAccessEntry[];
}

/**
 * One step of an access path: a name or subscripts, as a VAR_CONFIG path's;
 * a directly represented variable (`%IX1.1`, first or after the resource's
 * name); a partial access, last (`%X3`, `3`, `%B1`).
 */
export type AccessPathStep =
  | VarConfigStep
  | { direct: string; sourceSpan: SourceSpan }
  | { partial: string; sourceSpan: SourceSpan };

/**
 * `BAKER : STATION_1.P1.x2 : UINT READ_WRITE;`: the access name, the path,
 * the type declared for it, the direction as written (READ_ONLY when none is
 * given, 6.8.1).
 */
export interface VarAccessEntry extends ASTNode {
  kind: "VarAccessEntry";
  name: string;
  declaredName: string;
  path: AccessPathStep[];
  type: TypeReference;
  direction?: "READ_ONLY" | "READ_WRITE";
}

/**
 * VAR_CONFIG ... END_VAR (IEC 61131-3 6.8.1, Table 62 11a 11b): instance
 * specific locations, for variables declared `AT %I*`, `%Q*` or `%M*`, and
 * instance specific initial values, which "always prevail type specific
 * initial values".
 */
export interface VarConfigBlock extends ASTNode {
  kind: "VarConfigBlock";
  entries: VarConfigEntry[];
  /** The CONFIGURATION it is in; absent for one in a global variable list. */
  configuration?: string;
}

/** One step of a VAR_CONFIG path: a name, or the subscripts of an array element. */
export type VarConfigStep =
  | { name: string; declaredName: string; sourceSpan: SourceSpan }
  | { subscripts: Expression[]; sourceSpan: SourceSpan };

/**
 * `STATION_2.P4.FB1.C2 AT %QB25 : BYTE;`: the path (resource if any, program
 * instance, function block instances, variable, structure components), and a
 * declaration without names that holds the rest: the location (address,
 * addressKind), the type, the initial value.
 */
export interface VarConfigEntry extends ASTNode {
  kind: "VarConfigEntry";
  path: VarConfigStep[];
  declaration: VarDeclaration;
}

/**
 * RESOURCE declaration
 */
export interface ResourceDeclaration extends ASTNode {
  kind: "ResourceDeclaration";
  name: string;
  onType: string;
  /** Its VAR_GLOBAL (Table 62 4, 12a) and VAR_EXTERNAL (13a 13b) sections.
   *  The VAR_GLOBAL ones are moved to the configuration's (all resources of a
   *  configuration share one name space here) by lowerResourceGlobals. */
  varBlocks: VarBlock[];
  tasks: TaskDeclaration[];
  programInstances: ProgramInstance[];
  /** The one resource of a configuration that declares its tasks and programs
   *  without RESOURCE (Single_Resource_Decl, 6.8.1 NOTE 1): its name is the
   *  configuration's, and access paths do not begin with it. */
  implicit?: boolean;
}

/**
 * TASK declaration
 */
export interface TaskDeclaration extends ASTNode {
  kind: "TaskDeclaration";
  name: string;
  properties: Map<string, Expression>;
  /** The parameters' names as written, in order (a repeated one too). */
  parameterNames?: string[];
  /** The task's settings pragmas after the parameter list (`{CORE := n,
   *  STOP_ON_STUCK := FALSE, STACK := n}`), as written (checked by the
   *  project model). Absent when there are none. */
  taskPragmas?: { image: string; line: number; column: number }[];
}

/**
 * Program instance
 */
export interface ProgramInstance extends ASTNode {
  kind: "ProgramInstance";
  instanceName: string;
  taskName?: string;
  /** The program's type as written; a qualified name (Prog_Type_Access) is
   *  lowered with the namespaces. */
  programType: string;
  /** PROGRAM RETAIN / NON_RETAIN P1 ... (Prog_Config). */
  retain?: "RETAIN" | "NON_RETAIN";
  /** `FB1 WITH SLOW_1` (FB_Task, Table 62 6b): an instance of the program
   *  that its own task runs (6.8.2 e). */
  fbTasks?: FbTaskAssociation[];
  /** `x1 := %IX1.1`, `OUT1 => w` (Prog_Cnxn, Table 62 8a 8b 9a 9b). */
  connections?: ProgramConnection[];
}

export interface FbTaskAssociation extends ASTNode {
  kind: "FbTaskAssociation";
  instanceName: string;
  taskName: string;
}

/** A program's input connected to a source (`:=`, copied in before each run
 *  of the program) or its output to a sink (`=>`, copied out after). */
export interface ProgramConnection extends ASTNode {
  kind: "ProgramConnection";
  name: string;
  direction: "input" | "output";
  value: Expression;
}

// =============================================================================
// Statements
// =============================================================================

/**
 * Union of all statement types
 */
export type Statement =
  | AssignmentStatement
  | RefAssignStatement
  | AssignmentAttemptStatement
  | IfStatement
  | CaseStatement
  | ForStatement
  | WhileStatement
  | RepeatStatement
  | TryStatement
  | ExitStatement
  | ContinueStatement
  | ReturnStatement
  | FunctionCallStatement
  | ExternalCodePragma
  | DeleteStatement
  | AssertCall;

/**
 * Assignment statement
 */
export interface AssignmentStatement extends ASTNode {
  kind: "AssignmentStatement";
  target: Expression;
  value: Expression;
}

/**
 * REF= assignment statement (bind REFERENCE_TO to a variable)
 */
export interface RefAssignStatement extends ASTNode {
  kind: "RefAssignStatement";
  target: Expression;
  source: Expression;
}

/**
 * Assignment attempt `target ?= source;`, IEC 61131-3 6.6.6.7: the target
 * receives a valid reference when the source's instance implements the
 * target's interface, else NULL.
 */
export interface AssignmentAttemptStatement extends ASTNode {
  kind: "AssignmentAttemptStatement";
  target: Expression;
  source: Expression;
  /** Set by the type checker: the block, when the target is a REF_TO one (Table 52 feature 2). */
  targetRefTo?: string | undefined;
  /** Set by the type checker: the block, when the source is a REF_TO one. */
  sourceRefTo?: string | undefined;
}

/**
 * IF statement
 */
export interface IfStatement extends ASTNode {
  kind: "IfStatement";
  condition: Expression;
  thenStatements: Statement[];
  elsifClauses: ElsifClause[];
  elseStatements: Statement[];
  /** Written as `x S= operand` or `x R= operand`. */
  setReset?: true;
}

/**
 * ELSIF clause
 */
export interface ElsifClause extends ASTNode {
  kind: "ElsifClause";
  condition: Expression;
  statements: Statement[];
}

/**
 * CASE statement
 */
export interface CaseStatement extends ASTNode {
  kind: "CaseStatement";
  selector: Expression;
  cases: CaseElement[];
  elseStatements: Statement[];
}

/**
 * CASE element
 */
export interface CaseElement extends ASTNode {
  kind: "CaseElement";
  labels: CaseLabel[];
  statements: Statement[];
}

/**
 * Case label (single value or range)
 */
export interface CaseLabel extends ASTNode {
  kind: "CaseLabel";
  start: Expression;
  end?: Expression;
}

/**
 * FOR statement
 */
export interface ForStatement extends ASTNode {
  kind: "ForStatement";
  controlVariable: string;
  start: Expression;
  end: Expression;
  step?: Expression;
  body: Statement[];
}

/**
 * WHILE statement
 */
export interface WhileStatement extends ASTNode {
  kind: "WhileStatement";
  condition: Expression;
  body: Statement[];
}

/**
 * REPEAT statement
 */
export interface RepeatStatement extends ASTNode {
  kind: "RepeatStatement";
  body: Statement[];
  condition: Expression;
}

/**
 * EXIT statement
 */
export interface ExitStatement extends ASTNode {
  kind: "ExitStatement";
}

/** CONTINUE statement — skips to the next iteration of the enclosing loop. */
export interface ContinueStatement extends ASTNode {
  kind: "ContinueStatement";
}

/**
 * CONTINUE statement
 */
export interface ContinueStatement extends ASTNode {
  kind: "ContinueStatement";
}

/**
 * RETURN statement
 */
export interface ReturnStatement extends ASTNode {
  kind: "ReturnStatement";
}

/**
 * Function call as statement
 */
export interface FunctionCallStatement extends ASTNode {
  kind: "FunctionCallStatement";
  call: FunctionCallExpression | MethodCallExpression;
}

/**
 * `__TRY … __CATCH(exc) … __FINALLY … __ENDTRY` (CODESYS): a fault in `body`
 * ends it, `exception` gets its code and `handler` runs; then `finalizer`.
 */
export interface TryStatement extends ASTNode {
  kind: "TryStatement";
  body: Statement[];
  /** The variable of __CATCH(…); absent: `__CATCH` alone. */
  exception?: Expression;
  handler: Statement[];
  finalizer: Statement[];
}

/**
 * __DELETE(pointer) statement - deallocate dynamic memory
 */
export interface DeleteStatement extends ASTNode {
  kind: "DeleteStatement";
  pointer: Expression;
}

// =============================================================================
// Pragmas
// =============================================================================

/**
 * External code pragma: {external ... }
 * Content is passed through AS-IS to generated C++ code.
 * Allows mixing Structured Text with C/C++ code.
 */
export interface ExternalCodePragma extends ASTNode {
  kind: "ExternalCodePragma";
  /** Raw C/C++ code content (AS-IS, no transformation) */
  code: string;
}

// =============================================================================
// Expressions
// =============================================================================

/**
 * Union of all expression types
 */
export type Expression =
  | BinaryExpression
  | UnaryExpression
  | FunctionCallExpression
  | MethodCallExpression
  | VariableExpression
  | LiteralExpression
  | ParenthesizedExpression
  | RefExpression
  | DrefExpression
  | NewExpression
  | ArrayLiteralExpression
  | StructInitializerExpression
  | DefaultValueExpression;

/**
 * Binary operator
 */
export type BinaryOperator =
  | "+"
  | "-"
  | "*"
  | "/"
  | "MOD"
  | "**"
  | "AND"
  | "OR"
  | "AND_THEN"
  | "OR_ELSE"
  | "XOR"
  | "="
  | "<>"
  | "<"
  | ">"
  | "<="
  | ">=";

/**
 * Binary expression
 */
export interface BinaryExpression extends TypedNode {
  kind: "BinaryExpression";
  operator: BinaryOperator;
  left: Expression;
  right: Expression;
}

/**
 * Unary operator
 */
export type UnaryOperator = "NOT" | "-" | "+";

/**
 * Unary expression
 */
export interface UnaryExpression extends TypedNode {
  kind: "UnaryExpression";
  operator: UnaryOperator;
  operand: Expression;
}

/**
 * Function or FB call expression
 */
export interface FunctionCallExpression extends TypedNode {
  kind: "FunctionCallExpression";
  /**
   * ADD, SUB, MUL or DIV with a duration or a date among its arguments, as the
   * operators it stands for (IEC 61131-3 Tables 28 and 30). Set by the type
   * checker; the code generator emits it in place of the call.
   */
  operation?: Expression;
  functionName: string;
  arguments: Argument[];
  /** Inputs named with nothing after them, `a := ` (CODESYS): left out of the call; only the names are checked. */
  omitted?: Argument[];
  /**
   * Set when the callee is a function block instance reached through an
   * expression rather than a bare name — today an array element, `units[0]()`.
   *
   * `functionName` still carries the base variable name (`units`), which is what
   * resolves the declared type; this expression is what the invocation is
   * emitted against.
   */
  instance?: Expression;
  /** What the source reads of the call where it stands (`.Q`): always refused, by the type checker. */
  resultPath?: string;
}

/**
 * Method call on an expression (for method chaining / fluent interface).
 * e.g., fb.method1(args).method2(args) → nested MethodCallExpression nodes
 */
export interface MethodCallExpression extends TypedNode {
  kind: "MethodCallExpression";
  object: Expression; // The expression to call the method on
  methodName: string;
  arguments: Argument[];
  /** As FunctionCallExpression.omitted. */
  omitted?: Argument[];
  /** As FunctionCallExpression.resultPath. */
  resultPath?: string;
}

/**
 * Function argument
 */
export interface Argument extends ASTNode {
  kind: "Argument";
  name?: string;
  isOutput: boolean;
  /** NOT Q => out: the output negated before it is stored (IEC 61131-3 Table 19 8b) */
  negated?: boolean;
  /** Q => with nothing after it (CODESYS): the output named but not connected (an input: see `omitted`) */
  blank?: boolean;
  /**
   * An input a formal call leaves out, put in its place by the analyzer: it
   * has the default value of its data type (IEC 61131-3 6.6.1.4.2,
   * Table 20 1b). Its value is a placeholder, never read.
   */
  defaulted?: boolean;
  /** The type, or kind of type, a defaulted input takes: BOOL, STRING, ANY_NUM, ... */
  defaultType?: string;
  value: Expression;
}

/**
 * An ordered access step in a variable access chain.
 * Preserves the interleaving of field accesses, subscripts, and dereferences.
 */
export type AccessStep =
  | { kind: "field"; name: string }
  | { kind: "subscript"; indices: Expression[] }
  | { kind: "dereference" };

/**
 * Variable reference expression
 */
export interface VariableExpression extends TypedNode {
  kind: "VariableExpression";
  name: string;
  subscripts: Expression[];
  fieldAccess: string[];
  /**
   * Set by the type checker when the last step names a BOOL member that is one
   * bit of a byte (`AT %X3.0` in its structure, IEC 61131-3 6.4.4.7).
   */
  bitMember?: true;
  isDereference: boolean;
  /** THIS written without `^`: CODESYS's pointer to the own instance, where a POINTER TO is wanted. */
  bareThis?: true;
  /** Ordered access chain preserving interleaving of fields, subscripts, deref */
  accessChain?: AccessStep[];
  /** Written as a typed enumeration value (`E_State#Idle`). */
  typedLiteral?: true;
  /** Set by semantic analysis when the expression is an instance path or a global reached from an `instance_paths` POU. */
  instancePath?: InstancePathRef;
}

/**
 * What a program instance path (`inst.Prog.Var`, `Config.Res.inst.Prog.Var`) or a global used in a POU marked
 * `{attribute 'instance_paths'}` resolves to.
 */
export interface InstancePathRef {
  /** A program instance's variable, or a global variable. */
  kind: "instance" | "global";
  /** Where a global is declared: a CONFIGURATION's VAR_GLOBAL or a top-level VAR_GLOBAL block. */
  globalScope?: "configuration" | "unit";
  /** Canonical upper-case path of the accessed leaf, without a trailing bit index. */
  path: string;
  /** Leading `accessChain` steps taken by the path prefix before the root variable's own access steps. */
  consumed: number;
  /** Declared type of the root variable (the program variable or the global). */
  rootType: TypeReference;
  /** Upper-case root variable name. */
  variable: string;
  configuration?: string;
  resource?: string;
  instance?: string;
  programType?: string;
  /** Elementary or string type the path ends at, when it ends at one. */
  leaf?: { type: string; maxLength?: number };
  /** Bit index when the path ends in a bit access (`.3`). */
  bit?: number;
  /** Dense id of `path` in external mode; -1 in the default mode. */
  id: number;
  /** Passed by address or reference (ADR, REF, REF=, a function's or method's VAR_IN_OUT or REFERENCE TO parameter). */
  byReference?: boolean;
}

/**
 * Literal expression
 */
export interface LiteralExpression extends TypedNode {
  kind: "LiteralExpression";
  literalType: LiteralType;
  value: string | number | boolean;
  rawValue: string;
  typePrefix?: string;
}

/**
 * Literal type
 */
export type LiteralType =
  | "BOOL"
  | "INT"
  | "REAL"
  | "STRING"
  | "WSTRING"
  | "TIME"
  | "DATE"
  | "TIME_OF_DAY"
  | "DATE_AND_TIME"
  | "NULL";

/**
 * Parenthesized expression
 */
export interface ParenthesizedExpression extends TypedNode {
  kind: "ParenthesizedExpression";
  expression: Expression;
}

/**
 * REF(variable) expression - get reference to a variable
 */
export interface RefExpression extends TypedNode {
  kind: "RefExpression";
  operand: Expression;
}

/**
 * DREF(expression) expression - explicit dereference
 */
export interface DrefExpression extends TypedNode {
  kind: "DrefExpression";
  operand: Expression;
}

/**
 * __NEW(Type) or __NEW(Type, size) expression - allocate dynamic memory
 */
export interface NewExpression extends TypedNode {
  kind: "NewExpression";
  allocationType: TypeReference;
  arraySize?: Expression;
  /** Set by the checker: assigned to a POINTER TO STRING or WSTRING, the elements are its bytes (`__NEW(BYTE, 81)`). */
  asText?: boolean;
}

/**
 * Array literal expression (comma-separated list of values)
 * Used for inline array initializers: ARRAY := 0, 31, 59, 90;
 */
export interface ArrayLiteralExpression extends TypedNode {
  kind: "ArrayLiteralExpression";
  elements: Expression[];
  /**
   * How many values the source gave, when type defaults filled the rest of the
   * list (applyTypeDefaults), so the analyzer can still warn about a short
   * initializer (IEC 61131-3 6.4.4.5.2).
   */
  sourceCount?: number;
}

/**
 * An array element left at its type's initial value: each element of an empty
 * repetition `n()` in an array initializer (IEC 61131-3 Annex A:
 * Array_Elem_Init : Array_Elem_Init_Value | Unsigned_Int '(' Array_Elem_Init_Value ? ')').
 */
export interface DefaultValueExpression extends TypedNode {
  kind: "DefaultValueExpression";
}

/**
 * One `element := value` pair inside a structure initializer.
 * IEC 61131-3 Annex B.1.4.3 `structure_element_initialization`.
 */
export interface StructElementInitializer extends ASTNode {
  kind: "StructElementInitializer";
  /** Structure element (field) name, as written in the source. */
  name: string;
  value: Expression;
}

/**
 * Structure initializer: `(field := value, field := value)`
 *
 * IEC 61131-3 Annex B.1.4.3 `structure_initialization`. Used to initialise
 * STRUCT-typed variables in a declaration and to set the initial inputs of a
 * function block instance (`t : TON := (PT := T#1s)`). Elements may be given in
 * any order and may be omitted, in which case the element keeps the default
 * from its own declaration.
 */
export interface StructInitializerExpression extends TypedNode {
  kind: "StructInitializerExpression";
  elements: StructElementInitializer[];
}

// =============================================================================
// Test Framework Types
// =============================================================================

/**
 * Root node representing a parsed test file.
 */
export interface TestFile {
  fileName: string;
  setup?: SetupBlock;
  teardown?: TeardownBlock;
  testCases: TestCase[];
  /** TYPEs hoisted from inline enumerations and subranges in its VAR blocks. */
  inlineTypes?: TypeDeclaration[];
}

/**
 * SETUP block: shared initialization that runs before each TEST.
 */
export interface SetupBlock {
  varBlocks: VarBlock[];
  body: TestStatement[];
  sourceSpan: SourceSpan;
}

/**
 * TEARDOWN block: cleanup that runs after each TEST.
 */
export interface TeardownBlock {
  body: TestStatement[];
  sourceSpan: SourceSpan;
}

/**
 * A single TEST block.
 */
export interface TestCase {
  name: string;
  varBlocks: VarBlock[];
  body: TestStatement[];
  sourceSpan: SourceSpan;
}

/**
 * Assert function type
 */
export type AssertType =
  | "ASSERT_EQ"
  | "ASSERT_NEQ"
  | "ASSERT_TRUE"
  | "ASSERT_FALSE"
  | "ASSERT_GT"
  | "ASSERT_LT"
  | "ASSERT_GE"
  | "ASSERT_LE"
  | "ASSERT_NEAR";

/**
 * Assert function call within a test block.
 */
export interface AssertCall extends ASTNode {
  kind: "AssertCall";
  assertType: AssertType;
  args: Expression[];
  message?: string;
  sourceSpan: SourceSpan;
}

/**
 * MOCK instance.path; - Mock an FB instance (skip body, retain outputs).
 */
export interface MockFBStatement extends ASTNode {
  kind: "MockFBStatement";
  instancePath: string[];
  sourceSpan: SourceSpan;
}

/**
 * MOCK_FUNCTION FuncName RETURNS expression; - Mock a function with fixed return value.
 */
export interface MockFunctionStatement extends ASTNode {
  kind: "MockFunctionStatement";
  functionName: string;
  returnValue: Expression;
  sourceSpan: SourceSpan;
}

/**
 * MOCK_VERIFY_CALLED(instance.path); - Assert mocked FB was called at least once.
 */
export interface MockVerifyCalledStatement extends ASTNode {
  kind: "MockVerifyCalledStatement";
  instancePath: string[];
  sourceSpan: SourceSpan;
}

/**
 * MOCK_VERIFY_CALL_COUNT(instance.path, count); - Assert mocked FB call count.
 */
export interface MockVerifyCallCountStatement extends ASTNode {
  kind: "MockVerifyCallCountStatement";
  instancePath: string[];
  expectedCount: Expression;
  sourceSpan: SourceSpan;
}

/**
 * A statement within a test block (either a regular statement, assert call, or mock statement).
 */
/**
 * ADVANCE_TIME(duration) - Advance scan-cycle time in tests.
 */
export interface AdvanceTimeStatement extends ASTNode {
  kind: "AdvanceTimeStatement";
  duration: Expression;
  sourceSpan: SourceSpan;
}

export type TestStatement =
  | Statement
  | AssertCall
  | AdvanceTimeStatement
  | MockFBStatement
  | MockFunctionStatement
  | MockVerifyCalledStatement
  | MockVerifyCallCountStatement;

// =============================================================================
// Factory Functions
// =============================================================================

/**
 * Create a default source span for nodes without location info.
 */
export function createDefaultSourceSpan(): SourceSpan {
  return {
    file: "",
    startLine: 0,
    endLine: 0,
    startCol: 0,
    endCol: 0,
  };
}

/**
 * Create an empty compilation unit.
 */
export function createCompilationUnit(): CompilationUnit {
  return {
    kind: "CompilationUnit",
    sourceSpan: createDefaultSourceSpan(),
    programs: [],
    functions: [],
    functionBlocks: [],
    interfaces: [],
    types: [],
    configurations: [],
    globalVarBlocks: [],
  };
}
