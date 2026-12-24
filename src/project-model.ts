// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ Project Model
 *
 * This module defines the project model interfaces and provides a builder
 * that constructs the project model from the AST. It also performs validation
 * of the project structure, including VAR_GLOBAL and VAR_EXTERNAL resolution.
 */

import type {
  ReferenceKind,
  CompilationUnit,
  ConfigurationDeclaration,
  ResourceDeclaration,
  TaskDeclaration,
  ProgramInstance,
  ProgramDeclaration,
  FunctionDeclaration,
  FunctionBlockDeclaration,
  VarBlock,
  VarDeclaration,
  Expression,
  Argument,
  Statement,
  VariableExpression,
  FunctionCallExpression,
  ProgramConnection,
} from "./frontend/ast.js";
import { walkAST } from "./ast-utils.js";

import type { CompileError, SourceSpan } from "./types.js";

// =============================================================================
// Project Model Interfaces
// =============================================================================

/**
 * Library reference with namespace information.
 */
export interface LibraryReference {
  /** Library name */
  name: string;
  /** Namespace identifier for the library */
  namespace: string;
  /** Optional path to library files */
  path?: string;
}

/**
 * Project configuration for namespace and library management.
 */
export interface ProjectConfig {
  /** Project name */
  name: string;
  /** Namespace identifier (defaults to project name if not specified) */
  namespace?: string;
  /** Referenced libraries */
  libraries: LibraryReference[];
}

/**
 * Time value representation for task intervals.
 */
export interface TimeValue {
  /** Time in nanoseconds */
  nanoseconds: number;
  /** Original string representation */
  rawValue: string;
}

/**
 * Variable declaration in the project model.
 */
export interface ProjectVarDeclaration {
  name: string;
  typeName: string;
  maxLength?: number | string; // For STRING(n) / WSTRING(n) parameterized length; string for constant names
  /**
   * Declared initialiser, kept as the AST expression.
   *
   * Codegen lowers it with the same expression emitter it uses for statement
   * bodies. An earlier version flattened this to a string here, which silently
   * dropped every composite initialiser (array literals, structure
   * initializers) — `expressionToString` had no case for them — and forced
   * codegen to re-implement literal lowering for the string form.
   */
  initialValue?: Expression;
  /** FB_Init arguments written after the type (VarDeclaration.initArguments). */
  initArguments?: Argument[];
  isConstant: boolean;

  isRetain: boolean;
  address?: string;
  /** For inline ARRAY types (typeName like __INLINE_ARRAY_<T>) — bounds carried
   *  through so codegen can reconstruct Array1D<T, L, U>. Without this, a
   *  variable typed __INLINE_ARRAY_DINT emits as IEC___INLINE_ARRAY_DINT
   *  (an undefined type) because the bounds were dropped. */
  arrayDimensions?: Array<{ start: number; end: number }>;
  /** Element type for inline arrays (e.g. "DINT"). */
  elementTypeName?: string;
  /** Declared length of an inline array's ELEMENT — `ARRAY [0..3] OF STRING(23)`. */
  elementMaxLength?: number | string;
  /** Element reference levels for an inline array of pointers or references. */
  elementReferenceChain?: ReferenceKind[];
  /** Pointer/reference qualifier carried through from the AST TypeReference. */
  referenceKind?: string;
  /** Every reference level, outermost first, when there is more than one. */
  referenceChain?: ReferenceKind[];
}

/**
 * External variable declaration (reference to global).
 *
 * Carries the same type-shape metadata as ProjectVarDeclaration so codegen
 * can reconstruct Array1D<...> / IEC_Ptr<...> for VAR_EXTERNAL references
 * to inline-array or pointer globals. Without these, codegen falls through
 * to mapVarTypeToCpp's IEC_${name} default and emits broken types like
 * IEC___INLINE_ARRAY_DINT.
 */
export interface VarExternalDeclaration {
  name: string;
  typeName: string;
  maxLength?: number | string;
  arrayDimensions?: Array<{ start: number; end: number }>;
  elementTypeName?: string;
  /** Declared length of an inline array's ELEMENT — `ARRAY [0..3] OF STRING(23)`. */
  elementMaxLength?: number | string;
  elementReferenceChain?: ReferenceKind[];
  referenceKind?: string;
  referenceChain?: ReferenceKind[];
  /** Declared in VAR_EXTERNAL CONSTANT. */
  isConstant?: boolean;
  /** Location of the declaration, so a "no matching VAR_GLOBAL" diagnostic can
   *  point at the offending line instead of being emitted file-less. */
  sourceSpan?: SourceSpan;
}

/**
 * Program declaration in the project model.
 */
export interface ProgramDecl {
  name: string;
  varDeclarations: ProjectVarDeclaration[];
  varExternal: VarExternalDeclaration[];
  hasBody: boolean;
}

/**
 * Program instance declaration.
 */
export interface ProgramInstanceDecl {
  instanceName: string;
  programType: string;
  taskName?: string;
  /** `PROGRAM RETAIN P WITH T : M` (IEC 61131-3 6.5.6.2): every variable of
   *  the instance is retained but those declared NON_RETAIN or CONSTANT, the
   *  inputs at %I, and those of its function block instances, which keep
   *  their own declarations (as ModBee has it). */
  retain?: boolean;
  /** `P(x1 := %IX1.1, OUT1 => w)` (Table 62 8a to 9b): an input set before
   *  each run of the instance, an output copied after it. */
  connections?: ProgramConnection[];
}

/**
 * Task declaration in the project model.
 */
export interface TaskDecl {
  name: string;
  interval?: TimeValue;
  priority?: number;
  /** CPU core from `{CORE := n}` (IEC §6.2 pragma); absent = Auto. */
  core?: number;
  /** From `{STOP_ON_STUCK := TRUE|FALSE}`: whether a stuck scan of this task
   *  stops the PLC; absent = TRUE (the runtime's default). */
  stopOnStuck?: boolean;
  /** Stack in bytes from `{STACK := n}`; absent = the target's default. */
  stack?: number;
  /** From `{RESTART_ON_FAULT := n}`: seconds after a fault of this task (a
   *  runtime error, a stuck scan, the PLC stopped by it) before the runtime
   *  recovers it - at most a few times a day; absent = stop and stay stopped. */
  restartOnFault?: number;
  /** cyclic: on its INTERVAL; event: on each rising edge of `single` and, with
   *  an INTERVAL, on it while `single` is FALSE (IEC 61131-3 6.8.2 a, b), and
   *  without SINGLE or INTERVAL never; freewheeling: the task FREEWHEELING of
   *  the programs without WITH, at the lowest priority, again as soon as it
   *  ends (6.8.2 d). Absent: cyclic. */
  kind?: "cyclic" | "event" | "freewheeling";
  /** The BOOL of SINGLE as written: a global variable or an output of a
   *  program instance (Annex A, Data_Source). */
  single?: Expression;
  programInstances: ProgramInstanceDecl[];
  /** The function block instances this task runs (`P2 : G(FB1 WITH SLOW_1)`,
   *  IEC 61131-3 6.8.2 e), after its programs. */
  blocks?: TaskedBlock[];
}

/**
 * An instance of a program's VAR that a task of its own runs (Table 62 6b),
 * as ModBee runs it: on a copy of its own (`run`); after each run the copy
 * goes whole to an `outbox`, which the program's task copies into the
 * program's instance (all but its inputs) before each run of the program; the
 * inputs the program sets go to an `inbox` after it, and into `run` before
 * the block's next run. A call of the instance in the program passes its
 * inputs only (6.8.2 e, g).
 */
export interface TaskedBlock {
  /** The program instance and its block instance (upper case). */
  program: string;
  instance: string;
  /** The block's type as declared, and its VAR_INPUTs (its bases' too). */
  fbType: string;
  inputs: string[];
}

/**
 * Resource declaration in the project model.
 */
export interface ResourceDecl {
  name: string;
  processor: string;
  tasks: TaskDecl[];
}

/**
 * Configuration declaration in the project model.
 */
export interface ConfigurationDecl {
  name: string;
  globalVars: ProjectVarDeclaration[];
  resources: ResourceDecl[];
  /** Programs another POU calls or reads by name (`Prg(in := 1)`, `x :=
   *  Prg.out`), as CODESYS and TwinCAT have them: "Programs do not have
   *  instances", so the name means the one instance a task runs, or, when no
   *  task runs the program, an instance of its own (`own`), named as the
   *  program, that only those calls run. */
  byName?: Array<{ programType: string; instanceName: string; own: boolean }>;
}

/**
 * Function declaration in the project model.
 */
export interface FunctionDecl {
  name: string;
  returnType: string;
  parameters: ProjectVarDeclaration[];
}

/**
 * Function block declaration in the project model.
 */
export interface FunctionBlockDecl {
  name: string;
  inputs: ProjectVarDeclaration[];
  outputs: ProjectVarDeclaration[];
  inouts: ProjectVarDeclaration[];
  locals: ProjectVarDeclaration[];
  /** VAR_EXTERNAL references to configuration globals. IEC 61131-3 permits a
   *  function block (unlike a function) to access globals via VAR_EXTERNAL. */
  varExternal: VarExternalDeclaration[];
}

/**
 * The complete project model.
 */
export interface ProjectModel {
  configurations: ConfigurationDecl[];
  programs: Map<string, ProgramDecl>;
  functions: Map<string, FunctionDecl>;
  functionBlocks: Map<string, FunctionBlockDecl>;

  /** Project configuration (optional, for namespace support) */
  config?: ProjectConfig;
}

/**
 * Get the effective namespace for a project model.
 * Returns the configured namespace, or the project name, or "strucpp" as fallback.
 */
export function getProjectNamespace(model: ProjectModel): string {
  if (model.config?.namespace) {
    return model.config.namespace;
  }
  if (model.config?.name) {
    return model.config.name;
  }
  return "strucpp";
}

/**
 * Resolve a qualified name to its namespace and local name.
 * Returns undefined if the name is not qualified.
 */
export function resolveQualifiedName(
  name: string,
): { namespace: string; localName: string } | undefined {
  const dotIndex = name.indexOf(".");
  if (dotIndex === -1) {
    return undefined;
  }
  return {
    namespace: name.substring(0, dotIndex),
    localName: name.substring(dotIndex + 1),
  };
}

/**
 * Convert an IEC qualified name to C++ qualified name.
 * Replaces dots with double colons.
 */
export function toQualifiedCppName(name: string): string {
  return name.replace(/\./g, "::");
}

/**
 * Convert an AST VarDeclaration to a ProjectVarDeclaration.
 *
 * Module-level so both the project-model builder and
 * {@link collectFileScopeGlobals} produce identical records.
 */
export function toProjectVarDeclaration(
  name: string,
  decl: VarDeclaration,
  block: VarBlock,
): ProjectVarDeclaration {
  // Use conditional spreading for optional properties to comply with exactOptionalPropertyTypes
  return {
    name,
    typeName: decl.type.name,
    isConstant: block.isConstant,
    isRetain: block.isRetain,
    ...(decl.initialValue !== undefined
      ? { initialValue: decl.initialValue }
      : {}),
    ...(decl.initArguments !== undefined
      ? { initArguments: decl.initArguments }
      : {}),
    ...(decl.address !== undefined ? { address: decl.address } : {}),

    ...(decl.type.maxLength !== undefined
      ? { maxLength: decl.type.maxLength }
      : {}),
    // Carry inline-array metadata through so codegen can rebuild
    // Array1D<T, L, U> instead of falling through to mapVarTypeToCpp's
    // IEC_${name} branch (which produces IEC___INLINE_ARRAY_<T>).
    ...(decl.type.arrayDimensions !== undefined
      ? { arrayDimensions: decl.type.arrayDimensions }
      : {}),
    ...(decl.type.elementTypeName !== undefined
      ? { elementTypeName: decl.type.elementTypeName }
      : {}),
    ...(decl.type.elementMaxLength !== undefined
      ? { elementMaxLength: decl.type.elementMaxLength }
      : {}),
    ...(decl.type.elementReferenceChain !== undefined
      ? { elementReferenceChain: decl.type.elementReferenceChain }
      : {}),
    ...(decl.type.referenceKind !== undefined &&
    decl.type.referenceKind !== "none"
      ? { referenceKind: decl.type.referenceKind }
      : {}),
    ...(decl.type.referenceChain !== undefined
      ? { referenceChain: decl.type.referenceChain }
      : {}),
  };
}

/**
 * Collect the file-level VAR_GLOBAL blocks of a compilation unit, keyed by
 * upper-case name.
 *
 * These are a different animal from CONFIGURATION VAR_GLOBALs: they are emitted
 * as plain file-scope storage that every POU already reaches by name, with no
 * `GlobalVar<V>` wrapper and no mutex. A VAR_EXTERNAL that names one therefore
 * needs no pointer member and no pointer threading — the declaration only
 * documents the access, and the body resolves straight to the global. Both the
 * project model (which drops such externals from a POU's pointer-plumbing list)
 * and codegen (same, for function blocks) use this to tell the two apart.
 */
export function collectFileScopeGlobals(
  ast: CompilationUnit,
): Map<string, ProjectVarDeclaration> {
  const globals = new Map<string, ProjectVarDeclaration>();
  for (const block of ast.globalVarBlocks) {
    for (const decl of block.declarations) {
      for (const name of decl.names) {
        globals.set(
          name.toUpperCase(),
          toProjectVarDeclaration(name, decl, block),
        );
      }
    }
  }
  return globals;
}

/**
 * The CONFIGURATION globals in the index order a runtime locks them by
 * (strucpp_global_lock), each name once.
 */
export function lockedGlobals(
  model: ProjectModel | undefined,
): Array<{ key: string; name: string }> {
  const out: Array<{ key: string; name: string }> = [];
  const seen = new Set<string>();
  for (const config of model?.configurations ?? []) {
    for (const g of config.globalVars) {
      const key = g.name.toUpperCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ key, name: g.name });
    }
  }
  return out;
}

/**
 * Result of building the project model.
 */
export interface ProjectModelResult {
  success: boolean;
  model: ProjectModel;
  errors: CompileError[];
  warnings: CompileError[];
}

// =============================================================================
// Time Literal Parsing
// =============================================================================

/**
 * Parse a TIME literal string to nanoseconds.
 * Supports formats like T#20ms, T#1s, T#100us, TIME#1h2m3s, etc.
 */
/**
 * Parse an IEC 61131-3 DATE literal (`D#YYYY-MM-DD` /
 * `DATE#YYYY-MM-DD`) into **days since the Unix epoch (UTC)**.
 *
 * Why days and not nanoseconds: `iec_date.hpp` stores `IEC_DATE` as
 * signed days, and helpers like `DT_FROM_DATE_AND_TOD` multiply the
 * raw stored value by `DT_NS_PER_DAY` to compose a DT — that math
 * only works if DATE is days.  An earlier version of this helper
 * lowered to nanoseconds, which silently broke `DATE_TO_DAYS`,
 * `DT_FROM_DATE_AND_TOD`, and every `TO_<int>(DATE)` conversion
 * (they'd return the raw ns count instead of the day count).
 *
 * Returns `0n` (Unix epoch) for any unparsable input rather than
 * throwing, mirroring `parseTimeLiteral`.
 */
export function parseDateLiteralToDays(literal: string): bigint {
  const stripped = literal.replace(/^(LDATE|LD|DATE|D)#/i, "");
  const m = stripped.match(/^(\d+)-(\d+)-(\d+)$/);
  if (!m) return 0n;
  const MS_PER_DAY = 86_400_000n;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return BigInt(ms) / MS_PER_DAY;
}

/**
 * Parse an IEC TIME_OF_DAY literal (`TOD#HH:MM:SS[.fff]` /
 * `TIME_OF_DAY#…`) into nanoseconds since midnight. The optional
 * fractional-seconds tail is treated as a decimal fraction of a
 * second, capped at sub-nanosecond precision (extra digits beyond
 * 9 are truncated, not rounded — there's no IEC-standardised
 * rounding mode). Returns 0 for unparsable input.
 */
export function parseTodLiteralToNs(literal: string): bigint {
  // the literal's value comes with its underscores taken out (TIMEOFDAY#)
  const stripped = literal.replace(/^(L?TIME_?OF_?DAY|L?TOD)#/i, "");
  const m = stripped.match(/^(\d+):(\d+)(?::(\d+)(?:\.(\d+))?)?$/);
  if (!m) return 0n;
  const hh = m[1] ?? "0";
  const mm = m[2] ?? "0";
  const ss = m[3] ?? "0";
  const frac = m[4] ?? "";
  const NS_PER_SEC = 1_000_000_000n;
  const NS_PER_MIN = 60n * NS_PER_SEC;
  const NS_PER_HOUR = 60n * NS_PER_MIN;
  const fracPadded = (frac + "000000000").slice(0, 9);
  return (
    BigInt(hh) * NS_PER_HOUR +
    BigInt(mm) * NS_PER_MIN +
    BigInt(ss) * NS_PER_SEC +
    BigInt(fracPadded || "0")
  );
}

/**
 * Parse an IEC DATE_AND_TIME literal (`DT#YYYY-MM-DD-HH:MM:SS[.fff]`
 * / `DATE_AND_TIME#…`) into nanoseconds since the Unix epoch (UTC).
 * Returns 0 for unparsable input.
 */
export function parseDtLiteralToNs(literal: string): bigint {
  const stripped = literal.replace(/^(L?DATE_?AND_?TIME|L?DT)#/i, "");
  const m = stripped.match(
    /^(\d+)-(\d+)-(\d+)-(\d+):(\d+)(?::(\d+)(?:\.(\d+))?)?$/,
  );
  if (!m) return 0n;
  const y = m[1] ?? "0";
  const mo = m[2] ?? "0";
  const d = m[3] ?? "0";
  const hh = m[4] ?? "0";
  const mm = m[5] ?? "0";
  const ss = m[6] ?? "0";
  const frac = m[7] ?? "";
  const ms = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(hh),
    Number(mm),
    Number(ss),
  );
  const fracPadded = (frac + "000000000").slice(0, 9);
  return BigInt(ms) * 1_000_000n + BigInt(fracPadded || "0");
}

export function parseTimeLiteral(literal: string): TimeValue {
  const rawValue = literal;
  let nanoseconds = 0;

  // Remove the duration prefix (case insensitive): T, LT, TIME or LTIME.
  // LTIME shares TIME's nanosecond representation, so both parse the same.
  let value = literal.replace(/^(LTIME|LT|TIME|T)#/i, "");
  // A signed duration (`T#-14ms`, IEC 61131-3 Ed.3 Table 8): the sign applies
  // to the whole interval.
  const negative = value.startsWith("-");
  if (negative || value.startsWith("+")) value = value.slice(1);

  // Parse components: d (days), h (hours), m (minutes), s (seconds), ms (milliseconds), us (microseconds), ns (nanoseconds)
  const patterns = [
    { regex: /(\d+(?:\.\d+)?)d/i, multiplier: 24 * 60 * 60 * 1_000_000_000 },
    { regex: /(\d+(?:\.\d+)?)h/i, multiplier: 60 * 60 * 1_000_000_000 },
    { regex: /(\d+(?:\.\d+)?)m(?!s)/i, multiplier: 60 * 1_000_000_000 },
    { regex: /(\d+(?:\.\d+)?)s(?!$)/i, multiplier: 1_000_000_000 },
    { regex: /(\d+(?:\.\d+)?)ms/i, multiplier: 1_000_000 },
    { regex: /(\d+(?:\.\d+)?)us/i, multiplier: 1_000 },
    { regex: /(\d+(?:\.\d+)?)ns/i, multiplier: 1 },
    // Handle bare seconds at the end (e.g., T#1s)
    { regex: /(\d+(?:\.\d+)?)s$/i, multiplier: 1_000_000_000 },
  ];

  for (const { regex, multiplier } of patterns) {
    const match = value.match(regex);
    if (match && match[1] !== undefined) {
      nanoseconds += parseFloat(match[1]) * multiplier;
      value = value.replace(regex, "");
    }
  }

  return { nanoseconds: negative ? -nanoseconds : nanoseconds, rawValue };
}

// =============================================================================
// Project Model Builder
// =============================================================================

/**
 * Builds a ProjectModel from a CompilationUnit AST.
 */
export class ProjectModelBuilder {
  /** A back end of the caller's runs the tasks: STruC++'s own C++ output's
   *  limits (no connections) are not checked. */
  constructor(private readonly options: { externalCodegen?: boolean } = {}) {}
  private errors: CompileError[] = [];
  private warnings: CompileError[] = [];
  private programs: Map<string, ProgramDecl> = new Map();
  private functions: Map<string, FunctionDecl> = new Map();
  private functionBlocks: Map<string, FunctionBlockDecl> = new Map();
  private configurations: ConfigurationDecl[] = [];

  /** The VAR_GLOBAL CONSTANTs of the configuration being processed, by
   *  upper-case name: what a task's INTERVAL may name. */
  private timeConstants: Map<string, Expression> = new Map();
  /** The tasks of the configuration being processed, by upper-case name. */
  private configTaskNames: Set<string> = new Set();

  /** File-level VAR_GLOBALs by upper-case name — see collectFileScopeGlobals. */
  private fileScopeGlobals: Map<string, ProjectVarDeclaration> = new Map();

  /**
   * Build the project model from an AST.
   */
  build(ast: CompilationUnit): ProjectModelResult {
    this.errors = [];
    this.warnings = [];
    this.programs = new Map();
    this.functions = new Map();
    this.functionBlocks = new Map();
    this.configurations = [];
    this.fileScopeGlobals = collectFileScopeGlobals(ast);

    // First pass: collect all program, function, and function block declarations
    for (const prog of ast.programs) {
      this.processProgram(prog);
    }

    for (const func of ast.functions) {
      this.processFunction(func);
    }

    for (const fb of ast.functionBlocks) {
      if (!fb.ofProgram) this.processFunctionBlock(fb);
    }

    // Second pass: process configurations and validate references
    for (const config of ast.configurations) {
      this.processConfiguration(config);
    }

    // strucpp_task_core() and its siblings answer for one configuration: the
    // one a runtime loads.
    const pinned = ast.configurations.filter((c) =>
      c.resources.some((r) =>
        r.tasks.some((t) => (t.taskPragmas ?? []).length > 0),
      ),
    );
    if (pinned.length > 1) {
      const second = pinned[1]!;
      this.addError(
        `Configuration ${second.name}: task settings ({CORE := n}, {STOP_ON_STUCK := b}, {STACK := n}, {RESTART_ON_FAULT := n}) can be set in one configuration only`,
        second.sourceSpan.startLine,
        second.sourceSpan.startCol,
      );
    }

    if (!this.options.externalCodegen) {
      this.checkConnections(ast);
      this.assignTaskedBlocks(ast);
      this.resolveProgramsByName(ast);
    }

    // Third pass: validate VAR_EXTERNAL references
    this.validateExternalReferences();

    return {
      success: this.errors.length === 0,
      model: {
        configurations: this.configurations,
        programs: this.programs,
        functions: this.functions,
        functionBlocks: this.functionBlocks,
      },
      errors: this.errors,
      warnings: this.warnings,
    };
  }

  /**
   * Process a program declaration.
   */
  private processProgram(prog: ProgramDeclaration): void {
    const name = prog.name.toUpperCase();

    if (this.programs.has(name)) {
      this.addError(
        `Duplicate program declaration: ${prog.name}`,
        prog.sourceSpan.startLine,
        prog.sourceSpan.startCol,
      );
      return;
    }

    const varDeclarations: ProjectVarDeclaration[] = [];
    const varExternal: VarExternalDeclaration[] = [];

    for (const block of prog.varBlocks) {
      if (block.blockType === "VAR_EXTERNAL") {
        for (const decl of block.declarations) {
          for (const varName of decl.names) {
            // Carry type-shape metadata through so codegen can rebuild
            // Array1D<...> / IEC_Ptr<...> instead of falling through to
            // mapVarTypeToCpp's IEC_${name} default.
            this.addVarExternal(varExternal, {
              ...this.convertVarExternal(varName, decl),
              isConstant: block.isConstant,
            });
          }
        }
      } else if (block.blockType === "VAR_TEMP") {
        // Created at each call (IEC 61131-3 6.5.2.1): a local of run(), not a
        // member of the program instance (codegen emitTemporaries).
        continue;
      } else if (block.blockType === "VAR_STAT") {
        // One storage for the program type (CODESYS "Variable: VAR_STAT"): a
        // static member, emitted from the AST.
        continue;
      } else {
        for (const decl of block.declarations) {
          for (const varName of decl.names) {
            varDeclarations.push(toProjectVarDeclaration(varName, decl, block));
          }
        }
      }
    }

    this.programs.set(name, {
      name: prog.name,
      varDeclarations,
      varExternal,
      hasBody: prog.body.length > 0,
    });
  }

  /**
   * Process a function declaration.
   */
  private processFunction(func: FunctionDeclaration): void {
    const name = func.name.toUpperCase();

    if (this.functions.has(name)) {
      this.addError(
        `Duplicate function declaration: ${func.name}`,
        func.sourceSpan.startLine,
        func.sourceSpan.startCol,
      );
      return;
    }

    const parameters: ProjectVarDeclaration[] = [];

    for (const block of func.varBlocks) {
      if (block.blockType === "VAR_INPUT") {
        for (const decl of block.declarations) {
          for (const varName of decl.names) {
            parameters.push(toProjectVarDeclaration(varName, decl, block));
          }
        }
      }
    }

    this.functions.set(name, {
      name: func.name,
      returnType: func.returnType.name,
      parameters,
    });
  }

  /**
   * Process a function block declaration.
   */
  private processFunctionBlock(fb: FunctionBlockDeclaration): void {
    const name = fb.name.toUpperCase();

    if (this.functionBlocks.has(name)) {
      this.addError(
        `Duplicate function block declaration: ${fb.name}`,
        fb.sourceSpan.startLine,
        fb.sourceSpan.startCol,
      );
      return;
    }

    const inputs: ProjectVarDeclaration[] = [];
    const outputs: ProjectVarDeclaration[] = [];
    const inouts: ProjectVarDeclaration[] = [];
    const locals: ProjectVarDeclaration[] = [];
    const varExternal: VarExternalDeclaration[] = [];

    for (const block of fb.varBlocks) {
      // VAR_EXTERNAL references a configuration global — captured separately so
      // it's validated (and code-generated) as a global reference, not lumped
      // in with the FB's own locals.
      if (block.blockType === "VAR_EXTERNAL") {
        for (const decl of block.declarations) {
          for (const varName of decl.names) {
            this.addVarExternal(varExternal, {
              ...this.convertVarExternal(varName, decl),
              isConstant: block.isConstant,
            });
          }
        }
        continue;
      }

      const target =
        block.blockType === "VAR_INPUT"
          ? inputs
          : block.blockType === "VAR_OUTPUT"
            ? outputs
            : block.blockType === "VAR_IN_OUT"
              ? inouts
              : locals;

      for (const decl of block.declarations) {
        for (const varName of decl.names) {
          target.push(toProjectVarDeclaration(varName, decl, block));
        }
      }
    }

    this.functionBlocks.set(name, {
      name: fb.name,
      inputs,
      outputs,
      inouts,
      locals,
      varExternal,
    });
  }

  /**
   * Process a configuration declaration.
   */
  private processConfiguration(config: ConfigurationDeclaration): void {
    const globalVars: ProjectVarDeclaration[] = [];
    // the VAR_GLOBAL CONSTANTs an INTERVAL may name: the configuration's,
    // its resources' and those outside it
    this.timeConstants = new Map();
    this.configTaskNames = new Set();
    for (const block of [
      ...config.varBlocks,
      ...config.resources.flatMap((r) => r.varBlocks),
    ]) {
      if (block.blockType !== "VAR_GLOBAL" || !block.isConstant) continue;
      for (const decl of block.declarations)
        for (const n of decl.names)
          if (decl.initialValue)
            this.timeConstants.set(n.toUpperCase(), decl.initialValue);
    }
    for (const [n, g] of this.fileScopeGlobals)
      if (g.isConstant && g.initialValue && !this.timeConstants.has(n))
        this.timeConstants.set(n, g.initialValue);

    // Collect VAR_GLOBAL declarations
    for (const block of config.varBlocks) {
      if (block.blockType === "VAR_GLOBAL") {
        for (const decl of block.declarations) {
          for (const varName of decl.names) {
            globalVars.push(toProjectVarDeclaration(varName, decl, block));
          }
        }
      }
    }

    const resources: ResourceDecl[] = [];

    for (const resource of config.resources) {
      resources.push(this.processResource(resource, config.name));
    }

    this.configurations.push({
      name: config.name,
      globalVars,
      resources,
    });
  }

  /**
   * The instances `FB1 WITH SLOW_1` of the program instances (6.8.2 e), each
   * given to its task (TaskDecl.blocks), checked as ModBee checks them: a
   * function block instance of the program's VAR, of a block without
   * VAR_IN_OUT or methods (its task runs it on a copy of its own), declared
   * in this source (not a block of a library).
   */
  private assignTaskedBlocks(ast: CompilationUnit): void {
    const config = ast.configurations[0];
    const model = this.configurations[0];
    if (config === undefined || model === undefined) return;
    const tasks = new Map(
      model.resources.flatMap((r) =>
        r.tasks.map((t) => [t.name.toUpperCase(), t] as const),
      ),
    );
    const fbOf = (name: string): FunctionBlockDeclaration | undefined =>
      ast.functionBlocks.find(
        (f) => f.name.toUpperCase() === name.toUpperCase(),
      );
    for (const resource of config.resources)
      for (const instance of resource.programInstances)
        for (const b of instance.fbTasks ?? []) {
          const program = instance.instanceName.toUpperCase();
          const name = b.instanceName.toUpperCase();
          const report = (message: string): void =>
            this.addError(
              message,
              b.sourceSpan.startLine,
              b.sourceSpan.startCol,
            );
          const task = tasks.get(b.taskName.toUpperCase());
          if (!task) {
            report(
              `${name} WITH ${b.taskName.toUpperCase()}: there is no TASK ${b.taskName.toUpperCase()}`,
            );
            continue;
          }
          if (
            [...tasks.values()].some((t) =>
              t.blocks?.some(
                (x) => x.program === program && x.instance === name,
              ),
            )
          ) {
            report(`${program}.${name} is given a task twice`);
            continue;
          }
          const prog = ast.programs.find(
            (p) => p.name.toUpperCase() === instance.programType.toUpperCase(),
          );
          if (!prog) continue;
          const where = `${prog.name.toUpperCase()}.${name} WITH a task`;
          let section: VarBlock | undefined;
          let decl: VarDeclaration | undefined;
          for (const vb of prog.varBlocks)
            for (const d of vb.declarations)
              if (d.names.some((n) => n.toUpperCase() === name)) {
                section = vb;
                decl = d;
              }
          if (!section || !decl) {
            report(
              `${where}: PROGRAM ${prog.name.toUpperCase()} declares no ${name}`,
            );
            continue;
          }
          const fb = fbOf(decl.type.name);
          if (!fb || decl.type.arrayDimensions || decl.type.isReference) {
            const library = (ast.libraryFunctionBlocks ?? []).some(
              (f) => f.name.toUpperCase() === decl.type.name.toUpperCase(),
            );
            report(
              library
                ? `${where}: ${decl.type.name.toUpperCase()} is a block of the host (C++), which runs where it is called`
                : `${where}: ${name} is not a function block instance (IEC 61131-3 6.8.2 e: a task runs a function block instance)`,
            );
            continue;
          }
          if (section.blockType !== "VAR" || decl.address !== undefined) {
            report(
              `${where}: the instance is declared in ${section.blockType}${decl.address !== undefined ? " AT" : ""}; a task runs an instance of the program's VAR`,
            );
            continue;
          }
          const inputs: string[] = [];
          let bad = false;
          for (
            let t: FunctionBlockDeclaration | undefined = fb;
            t;
            t = t.extends ? fbOf(t.extends) : undefined
          ) {
            const tn = t.name.toUpperCase();
            if (t.varBlocks.some((vb) => vb.blockType === "VAR_IN_OUT")) {
              report(
                `${where}: ${tn} has VAR_IN_OUT, which would reach the program's variables while its task runs it`,
              );
              bad = true;
              break;
            }
            if (t.methods.length > 0) {
              report(
                `${where}: ${tn} has methods, which run in the POU that calls them (IEC 61131-3 6.8.2 NOTE 2), not under the block's task`,
              );
              bad = true;
              break;
            }
            for (const vb of t.varBlocks)
              if (vb.blockType === "VAR_INPUT")
                for (const d of vb.declarations)
                  inputs.push(...d.names.map((n) => n.toUpperCase()));
          }
          if (bad) continue;
          (task.blocks ??= []).push({
            program,
            instance: name,
            fbType: fb.name,
            inputs,
          });
        }
  }

  /**
   * The connections of the program instances (IEC 61131-3 Table 62 8a to 9b;
   * Annex A Prog_Data_Source, Data_Sink), as ModBee checks them: an input
   * `:=` a constant, a global variable, a directly represented variable or an
   * output of a program instance; an output `=>` a global variable or a
   * directly represented variable. A direct address is by now the located
   * global it stands for (lowerDirectAddresses).
   */
  private checkConnections(ast: CompilationUnit): void {
    const config = ast.configurations[0];
    if (config === undefined) return;
    const programOf = (type: string): ProgramDeclaration | undefined =>
      ast.programs.find((p) => p.name.toUpperCase() === type.toUpperCase());
    const instances = new Map(
      config.resources.flatMap((r) =>
        r.programInstances.map(
          (i) => [i.instanceName.toUpperCase(), i.programType] as const,
        ),
      ),
    );
    const globals = new Set<string>([
      ...this.fileScopeGlobals.keys(),
      ...[...config.varBlocks, ...config.resources.flatMap((r) => r.varBlocks)]
        .filter((b) => b.blockType === "VAR_GLOBAL")
        .flatMap((b) => b.declarations.flatMap((d) => d.names))
        .map((n) => n.toUpperCase()),
    ]);
    const dir = (type: string, name: string): string | undefined =>
      programOf(type)?.varBlocks.find((b) =>
        b.declarations.some((d) =>
          d.names.some((n) => n.toUpperCase() === name.toUpperCase()),
        ),
      )?.blockType;
    const literal = (e: Expression): boolean =>
      e.kind === "LiteralExpression" ||
      (e.kind === "UnaryExpression" &&
        e.operator === "-" &&
        literal(e.operand));
    const plain = (e: Expression): e is VariableExpression =>
      e.kind === "VariableExpression" &&
      e.subscripts.length === 0 &&
      (e.accessChain ?? []).every((s) => s.kind === "field");
    for (const resource of config.resources)
      for (const instance of resource.programInstances)
        for (const c of instance.connections ?? []) {
          const name = c.name.toUpperCase();
          const output = c.direction === "output";
          const at = `${instance.instanceName.toUpperCase()}(${name} ${output ? "=>" : ":="} ...)`;
          const report = (message: string, span = c.sourceSpan): void =>
            this.addError(message, span.startLine, span.startCol);
          const want = output ? "VAR_OUTPUT" : "VAR_INPUT";
          if (dir(instance.programType, name) !== want) {
            report(
              `${at}: ${name} is not a ${want} of PROGRAM ${instance.programType.toUpperCase()}`,
            );
            continue;
          }
          const v = c.value;
          const global =
            plain(v) &&
            v.fieldAccess.length === 0 &&
            globals.has(v.name.toUpperCase());
          if (output) {
            if (!global)
              report(
                `${at}: an output goes to a global variable or a direct address (IEC 61131-3 Annex A, Data_Sink)`,
                v.sourceSpan,
              );
            continue;
          }
          const programOutput =
            plain(v) &&
            v.fieldAccess.length === 1 &&
            instances.has(v.name.toUpperCase()) &&
            dir(instances.get(v.name.toUpperCase())!, v.fieldAccess[0]!) ===
              "VAR_OUTPUT";
          if (!(literal(v) || global || programOutput))
            report(
              `${at}: an input takes a constant, a global variable, a direct address or an output of a program instance (IEC 61131-3 Annex A, Prog_Data_Source)`,
              v.sourceSpan,
            );
        }
  }

  /**
   * The programs a POU calls or reads by name, and the instance each name
   * means (ConfigurationDecl.byName), in the first configuration: the one this
   * controller runs.
   */
  private resolveProgramsByName(ast: CompilationUnit): void {
    const config = this.configurations[0];
    if (config === undefined || this.programs.size === 0) return;
    const used = new Map<string, SourceSpan>();
    const pous: Array<{ varBlocks: VarBlock[]; body: Statement[] }> = [
      ...ast.programs,
      ...ast.functions,
      ...ast.functionBlocks,
      ...ast.functionBlocks.flatMap((fb) =>
        (fb.methods ?? []).map((m) => ({
          varBlocks: [...fb.varBlocks, ...m.varBlocks],
          body: m.body,
        })),
      ),
    ];
    for (const pou of pous) {
      const own = new Set(
        pou.varBlocks.flatMap((b) =>
          b.declarations.flatMap((d) => d.names.map((n) => n.toUpperCase())),
        ),
      );
      const note = (name: string, span: SourceSpan): void => {
        const upper = name.split(".")[0]!.toUpperCase();
        if (
          this.programs.has(upper) &&
          !own.has(upper) &&
          !this.fileScopeGlobals.has(upper) &&
          !config.globalVars.some((g) => g.name.toUpperCase() === upper) &&
          !used.has(upper)
        )
          used.set(upper, span);
      };
      for (const stmt of pou.body)
        walkAST(stmt, (node) => {
          if (node.kind === "VariableExpression")
            note((node as VariableExpression).name, node.sourceSpan);
          else if (node.kind === "FunctionCallExpression")
            note(
              (node as FunctionCallExpression).functionName,
              node.sourceSpan,
            );
        });
    }
    if (used.size === 0) return;
    const instances = config.resources.flatMap((r) =>
      r.tasks.flatMap((t) => t.programInstances),
    );
    config.byName = [];
    for (const [upper, span] of used) {
      const prog = this.programs.get(upper)!;
      const runs = instances.filter(
        (i) => i.programType.toUpperCase() === upper,
      );
      if (runs.length > 1) {
        this.addError(
          `program ${prog.name} runs as ${runs.map((r) => r.instanceName).join(", ")}: its name alone does not say which of them a call or ${prog.name}.x means`,
          span.startLine,
          span.startCol,
          span.file,
        );
        continue;
      }
      if (
        runs.length === 0 &&
        instances.some((i) => i.instanceName.toUpperCase() === upper)
      ) {
        this.addError(
          `program ${prog.name} is called by name, but a program instance of another program has that name`,
          span.startLine,
          span.startCol,
          span.file,
        );
        continue;
      }
      config.byName.push({
        programType: prog.name,
        instanceName: runs[0]?.instanceName ?? prog.name,
        own: runs.length === 0,
      });
    }
  }

  /**
   * Process a resource declaration.
   */
  private processResource(
    resource: ResourceDeclaration,
    configName: string,
  ): ResourceDecl {
    const tasks: TaskDecl[] = [];

    // First, collect all tasks
    const taskMap = new Map<string, TaskDecl>();
    for (const task of resource.tasks) {
      // one name among the tasks of all resources, as ModBee runs them
      if (
        !this.options.externalCodegen &&
        (taskMap.has(task.name.toUpperCase()) ||
          this.configTaskNames.has(task.name.toUpperCase()))
      )
        this.addError(
          `TASK ${task.name} is declared twice`,
          task.sourceSpan.startLine,
          task.sourceSpan.startCol,
        );
      this.configTaskNames.add(task.name.toUpperCase());
      const taskDecl = this.processTask(task);
      taskMap.set(task.name.toUpperCase(), taskDecl);
      tasks.push(taskDecl);
    }

    // Then, assign program instances to tasks
    const instanceNames = new Set<string>();
    for (const instance of resource.programInstances) {
      const instanceDecl = this.processProgramInstance(instance, configName);
      if (
        !this.options.externalCodegen &&
        instanceNames.has(instance.instanceName.toUpperCase())
      )
        this.addError(
          `program instance ${instance.instanceName} is declared twice`,
          instance.sourceSpan.startLine,
          instance.sourceSpan.startCol,
        );
      instanceNames.add(instance.instanceName.toUpperCase());

      // Validate program type exists
      if (!this.programs.has(instance.programType.toUpperCase())) {
        this.addError(
          `Unknown program type '${instance.programType}' in program instance '${instance.instanceName}'`,
          instance.sourceSpan.startLine,
          instance.sourceSpan.startCol,
        );
      }

      // Add to appropriate task
      if (instance.taskName) {
        const task = taskMap.get(instance.taskName.toUpperCase());
        if (task) {
          task.programInstances.push(instanceDecl);
        } else {
          this.addError(
            `Unknown task '${instance.taskName}' in program instance '${instance.instanceName}'`,
            instance.sourceSpan.startLine,
            instance.sourceSpan.startCol,
          );
        }
      } else if (!this.options.externalCodegen) {
        // No task association: the lowest priority, released again as soon as
        // it ends (IEC 61131-3 6.8.2 d), in the task FREEWHEELING, as ModBee's
        // runtime has it (CODESYS's freewheeling task).
        let free = taskMap.get("FREEWHEELING");
        if (free !== undefined && free.kind !== "freewheeling") {
          this.addError(
            `PROGRAM ${instance.instanceName} has no task, so it runs in the freewheeling task FREEWHEELING (IEC 61131-3 6.8.2 d); a task of that name is declared already`,
            instance.sourceSpan.startLine,
            instance.sourceSpan.startCol,
          );
        } else {
          if (free === undefined) {
            free = {
              name: "FREEWHEELING",
              kind: "freewheeling",
              priority: 255,
              programInstances: [],
            };
            taskMap.set("FREEWHEELING", free);
            tasks.push(free);
          }
          free.programInstances.push(instanceDecl);
        }
      }
    }

    return {
      name: resource.name,
      processor: resource.onType,
      tasks,
    };
  }

  /**
   * Process a task declaration.
   */
  private processTask(task: TaskDeclaration): TaskDecl {
    let interval: TimeValue | undefined;
    let priority: number | undefined;
    let single: Expression | undefined;

    // Task_Init: '(' ( 'SINGLE' ':=' Data_Source ',' )? ( 'INTERVAL' ':='
    // Data_Source ',' )? 'PRIORITY' ':=' Unsigned_Int ')' (IEC 61131-3 Annex A)
    const at = task.sourceSpan;
    const seen = (task.parameterNames ?? [...task.properties.keys()])
      .map((n) => n.toUpperCase())
      .filter((n) => ["SINGLE", "INTERVAL", "PRIORITY"].includes(n));
    for (const [propName, expr] of task.properties) {
      const upperName = propName.toUpperCase();
      if (!["SINGLE", "INTERVAL", "PRIORITY"].includes(upperName)) {
        this.addError(
          `TASK '${task.name}': '${propName}' is not one of its inputs SINGLE, INTERVAL, PRIORITY (IEC 61131-3 6.8.2, Table 63)`,
          at.startLine,
          at.startCol,
        );
        continue;
      }
      if (upperName === "INTERVAL") {
        // a constant TIME, a literal or a VAR_GLOBAL CONSTANT, as CODESYS's
        // task configuration has it
        const constant =
          expr.kind === "VariableExpression" &&
          expr.fieldAccess.length === 0 &&
          expr.subscripts.length === 0
            ? this.timeConstants.get(expr.name.toUpperCase())
            : undefined;
        interval = this.extractTimeValue(constant ?? expr);
        if (interval === undefined && !this.options.externalCodegen)
          this.addError(
            `TASK ${task.name}: INTERVAL is a constant TIME here, a literal such as T#20ms or a VAR_GLOBAL CONSTANT (as CODESYS's task configuration has it)`,
            at.startLine,
            at.startCol,
          );
      } else if (upperName === "PRIORITY") {
        priority = this.extractIntValue(expr);
        if (
          priority === undefined ||
          !(expr.kind === "LiteralExpression" && priority >= 0)
        )
          this.addError(
            `TASK '${task.name}': PRIORITY is an unsigned integer literal (IEC 61131-3 Annex A, Task_Init)`,
            at.startLine,
            at.startCol,
          );
      } else {
        single = expr;
      }
    }
    // the parameters in the grammar's order, each once, PRIORITY at the end
    const order = ["SINGLE", "INTERVAL", "PRIORITY"];
    const sorted = [...seen].sort(
      (a, b) => order.indexOf(a) - order.indexOf(b),
    );
    if (
      !seen.includes("PRIORITY") ||
      new Set(seen).size !== seen.length ||
      seen.join() !== sorted.join()
    )
      this.addError(
        `TASK '${task.name}': write ( SINGLE := ..., INTERVAL := ..., PRIORITY := n ), each at most once and in this order, PRIORITY always (IEC 61131-3 Annex A, Task_Init)`,
        at.startLine,
        at.startCol,
      );

    const { core, stopOnStuck, stack, restartOnFault } =
      this.taskSettings(task);

    // Use conditional spreading for optional properties to comply with exactOptionalPropertyTypes
    return {
      name: task.name,
      programInstances: [],
      // SINGLE, or neither SINGLE nor INTERVAL (scheduled never, 6.8.2 a, b)
      kind:
        single !== undefined || !seen.includes("INTERVAL") ? "event" : "cyclic",
      ...(single !== undefined ? { single } : {}),
      ...(interval !== undefined ? { interval } : {}),
      ...(priority !== undefined ? { priority } : {}),
      ...(core !== undefined ? { core } : {}),
      ...(stopOnStuck !== undefined ? { stopOnStuck } : {}),
      ...(stack !== undefined ? { stack } : {}),
      ...(restartOnFault !== undefined ? { restartOnFault } : {}),
    };
  }

  /**
   * The task's settings from its pragmas after the parameter list (IEC
   * 61131-3 §6.2: a pragma's syntax and meaning are the Implementer's):
   * `{CORE := n, STOP_ON_STUCK := FALSE, STACK := n}`, in any order, in one
   * pragma or several, each key at most once.
   *
   * - CORE: the CPU core, a whole number 0..63; the runtime places a core the
   *   target lacks on its own (Auto).
   * - STOP_ON_STUCK: TRUE (the default) or FALSE; FALSE keeps the PLC and the
   *   other tasks running when this task is stuck in one scan (it is still
   *   detected and reported).
   * - STACK: the task's stack in bytes, a whole number 1024..67108864; the
   *   runtime uses its default for a size it cannot give.
   * - RESTART_ON_FAULT: seconds, a whole number 1..86400; after a fault of
   *   this task the runtime recovers it that long later (at most a few times
   *   a day, then it stays stopped). Absent: stopped, as before.
   */
  private taskSettings(task: TaskDeclaration): {
    core?: number;
    stopOnStuck?: boolean;
    stack?: number;
    restartOnFault?: number;
  } {
    const settings: {
      core?: number;
      stopOnStuck?: boolean;
      stack?: number;
      restartOnFault?: number;
    } = {};
    const seen = new Set<string>();
    for (const pragma of task.taskPragmas ?? []) {
      const refuse = (why: string) =>
        this.addError(
          `Task ${task.name}: ${pragma.image} ${why}`,
          pragma.line,
          pragma.column,
        );
      const body = pragma.image.replace(/^\{|\}$/g, "");
      for (const entry of body.split(",")) {
        const m = /^\s*([A-Za-z_]\w*)\s*:=\s*(\S(?:.*\S)?)\s*$/.exec(entry);
        const key = m ? m[1]!.toUpperCase() : "";
        const value = m ? m[2]! : "";
        if (
          key !== "CORE" &&
          key !== "STOP_ON_STUCK" &&
          key !== "STACK" &&
          key !== "RESTART_ON_FAULT"
        ) {
          refuse(
            "is not a task setting; write {CORE := n}, {STOP_ON_STUCK := TRUE|FALSE}, {STACK := n} or {RESTART_ON_FAULT := n}, separated by commas",
          );
          continue;
        }
        if (seen.has(key)) {
          refuse(`gives ${key} more than once`);
          continue;
        }
        seen.add(key);
        if (key === "CORE") {
          const core = /^\d+$/.test(value) ? Number(value) : NaN;
          if (core >= 0 && core <= 63) settings.core = core;
          else
            refuse(
              "is not a core; write {CORE := n} with n a whole number from 0 to 63",
            );
        } else if (key === "STOP_ON_STUCK") {
          const upper = value.toUpperCase();
          if (upper === "TRUE" || upper === "FALSE")
            settings.stopOnStuck = upper === "TRUE";
          else
            refuse(
              "is not a setting; write {STOP_ON_STUCK := TRUE} or {STOP_ON_STUCK := FALSE}",
            );
        } else if (key === "RESTART_ON_FAULT") {
          const seconds = /^\d+$/.test(value) ? Number(value) : NaN;
          if (seconds >= 1 && seconds <= 86400)
            settings.restartOnFault = seconds;
          else
            refuse(
              "is not a restart delay; write {RESTART_ON_FAULT := n} with n a whole number of seconds from 1 to 86400",
            );
        } else {
          const stack = /^\d+$/.test(value) ? Number(value) : NaN;
          if (stack >= 1024 && stack <= 67108864) settings.stack = stack;
          else
            refuse(
              "is not a stack size; write {STACK := n} with n a whole number of bytes from 1024 to 67108864",
            );
        }
      }
    }
    return settings;
  }

  /**
   * Process a program instance.
   */
  private processProgramInstance(
    instance: ProgramInstance,
    _configName: string,
  ): ProgramInstanceDecl {
    // Use conditional spreading for optional taskName to comply with exactOptionalPropertyTypes
    return {
      instanceName: instance.instanceName,
      programType: instance.programType,
      ...(instance.taskName !== undefined
        ? { taskName: instance.taskName }
        : {}),
      ...(instance.retain?.toUpperCase() === "RETAIN" ? { retain: true } : {}),
      ...(instance.connections ? { connections: instance.connections } : {}),
    };
  }

  /**
   * Record a POU's VAR_EXTERNAL reference.
   *
   * A reference to a **file-level** VAR_GLOBAL is dropped (the semantic
   * analyzer checks it against the global): those globals are plain file-scope storage that the POU body
   * already resolves to by name, so keeping them would make codegen add a
   * `GlobalVar<V>*` member and shadow the very global being referenced. A
   * reference to a CONFIGURATION VAR_GLOBAL is kept for the pointer plumbing and
   * validated later by {@link validateExternalReferences}, once every
   * configuration has been processed.
   */
  private addVarExternal(
    varExternal: VarExternalDeclaration[],
    ext: VarExternalDeclaration,
  ): void {
    if (!this.fileScopeGlobals.has(ext.name.toUpperCase()))
      varExternal.push(ext);
  }

  /**
   * Validate VAR_EXTERNAL references against VAR_GLOBAL declarations.
   */
  private validateExternalReferences(): void {
    // Build a map of all global variables across all configurations
    const globalVarMap = new Map<
      string,
      { typeName: string; configName: string; isConstant?: boolean }
    >();

    for (const config of this.configurations) {
      for (const globalVar of config.globalVars) {
        const key = globalVar.name.toUpperCase();
        if (globalVarMap.has(key)) {
          // Global variable defined in multiple configurations - this is allowed
          // but we should check type consistency
          const existing = globalVarMap.get(key)!;
          if (
            existing.typeName.toUpperCase() !== globalVar.typeName.toUpperCase()
          ) {
            this.addWarning(
              `Global variable '${globalVar.name}' has different types in configurations '${existing.configName}' (${existing.typeName}) and '${config.name}' (${globalVar.typeName})`,
              0,
              0,
            );
          }
        } else {
          globalVarMap.set(key, {
            typeName: globalVar.typeName,
            configName: config.name,
            isConstant: globalVar.isConstant,
          });
        }
      }
    }

    // Check every POU that may declare VAR_EXTERNAL. IEC 61131-3 allows both
    // PROGRAMs and FUNCTION_BLOCKs to access globals this way (functions may
    // not, so they're intentionally not checked here).
    for (const prog of this.programs.values()) {
      this.checkVarExternalReferences(
        prog.varExternal,
        `program '${prog.name}'`,
        globalVarMap,
      );
    }
    for (const fb of this.functionBlocks.values()) {
      this.checkVarExternalReferences(
        fb.varExternal,
        `function block '${fb.name}'`,
        globalVarMap,
      );
    }
  }

  /**
   * Validate a POU's VAR_EXTERNAL references against the project's globals,
   * emitting a diagnostic anchored at each declaration (so the editor can flag
   * the offending line) when a global is missing or its type disagrees.
   */
  private checkVarExternalReferences(
    externals: VarExternalDeclaration[],
    ownerLabel: string,
    globalVarMap: Map<
      string,
      { typeName: string; configName: string; isConstant?: boolean }
    >,
  ): void {
    for (const ext of externals) {
      const globalVar = globalVarMap.get(ext.name.toUpperCase());
      const span = ext.sourceSpan;

      // Its type and CONSTANT are checked by the semantic analyzer.
      if (!globalVar) {
        this.addError(
          `VAR_EXTERNAL '${ext.name}' in ${ownerLabel} has no matching VAR_GLOBAL declaration`,
          span?.startLine ?? 0,
          span?.startCol ?? 0,
          span?.file,
        );
      }
    }
  }

  /**
   * Build a VarExternalDeclaration from a VAR_EXTERNAL entry, carrying the
   * type-shape metadata codegen needs plus the source location so a
   * "no matching VAR_GLOBAL" diagnostic can point at the declaration.
   */
  private convertVarExternal(
    name: string,
    decl: VarDeclaration,
  ): VarExternalDeclaration {
    return {
      name,
      typeName: decl.type.name,
      sourceSpan: decl.sourceSpan,
      ...(decl.type.maxLength !== undefined
        ? { maxLength: decl.type.maxLength }
        : {}),
      ...(decl.type.arrayDimensions !== undefined
        ? { arrayDimensions: decl.type.arrayDimensions }
        : {}),
      ...(decl.type.elementTypeName !== undefined
        ? { elementTypeName: decl.type.elementTypeName }
        : {}),
      ...(decl.type.elementMaxLength !== undefined
        ? { elementMaxLength: decl.type.elementMaxLength }
        : {}),
      ...(decl.type.elementReferenceChain !== undefined
        ? { elementReferenceChain: decl.type.elementReferenceChain }
        : {}),
      ...(decl.type.referenceKind !== undefined &&
      decl.type.referenceKind !== "none"
        ? { referenceKind: decl.type.referenceKind }
        : {}),
      ...(decl.type.referenceChain !== undefined
        ? { referenceChain: decl.type.referenceChain }
        : {}),
    };
  }

  /**
   * Extract a TIME value from an expression.
   */
  private extractTimeValue(expr: Expression): TimeValue | undefined {
    if (expr.kind === "LiteralExpression") {
      const lit = expr;
      if (lit.literalType === "TIME" && typeof lit.value === "string") {
        return parseTimeLiteral(lit.value);
      }
      // Handle raw string that might be a time literal
      if (
        typeof lit.rawValue === "string" &&
        lit.rawValue.match(/^(LTIME|LT|TIME|T)#/i)
      ) {
        return parseTimeLiteral(lit.rawValue);
      }
    }
    return undefined;
  }

  /**
   * Extract an integer value from an expression.
   */
  private extractIntValue(expr: Expression): number | undefined {
    if (expr.kind === "LiteralExpression") {
      const lit = expr;
      if (typeof lit.value === "number") {
        return Math.floor(lit.value);
      }
    }
    return undefined;
  }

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
      ...(file !== undefined ? { file } : {}),
    });
  }

  /**
   * Add a warning message.
   */
  private addWarning(message: string, line: number, column: number): void {
    this.warnings.push({
      message,
      line,
      column,
      severity: "warning",
    });
  }
}

/**
 * Build a project model from an AST.
 * Convenience function that creates a builder and builds the model.
 */
export function buildProjectModel(
  ast: CompilationUnit,
  options: { externalCodegen?: boolean } = {},
): ProjectModelResult {
  const builder = new ProjectModelBuilder(options);
  return builder.build(ast);
}
