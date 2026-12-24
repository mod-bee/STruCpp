// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ Type Definitions
 *
 * Core type definitions used throughout the compiler.
 */

/**
 * Compilation options for the STruC++ compiler.
 */
/** A library's C++ blocks (CompileOptions.modbeeCppBlocks). */
export interface ModbeeCppLibrary {
  library: string;
  /** each block's code, its first line in `file`, and its declaration as written (the case of its names) */
  blocks: {
    name: string;
    code: string;
    codeLine: number;
    file: string;
    declaration: string;
  }[];
}

export interface CompileOptions {
  /** Enable debug mode with additional output */
  debug: boolean;

  /** Generate line mapping between ST and C++ */
  lineMapping: boolean;

  /** Optimization level (0 = none, 1 = basic, 2 = full) */
  optimizationLevel: 0 | 1 | 2;

  /** Output directory for generated files */
  outputDir?: string;

  /** Include #line directives in generated C++ */
  lineDirectives?: boolean;

  /** Absolute source path used in #line directives (for debugger file resolution).
   *  Falls back to fileName when not set. */
  lineDirectiveFileName?: string;

  /** Include ST source as comments in generated C++ */
  sourceComments?: boolean;

  /** Header filename to use in #include directive (default: "generated.hpp") */
  headerFileName?: string;

  /** Extra `#include "..."` lines emitted in every per-POU translation
   *  unit (after the shared `headerFileName` include). The editor sets
   *  this to `["c_blocks.h"]` when the project has C/C++ blocks so that
   *  POU bodies which call into user-defined `<NAME>_VARS` structs and
   *  `<name>_setup` / `<name>_loop` extern functions resolve. Empty by
   *  default; harmless when unset. */
  pouIncludes?: string[];

  /**
   * Emit linked libraries apart from the unit's own code: their declarations in a libraries header and each one's
   * implementation in its own translation unit that does not include the unit's header, so a build can keep a
   * library's object while the unit's code changes.
   */
  separateLibraryFiles?: boolean;

  /**
   * Linked libraries, by name, emitted whole: every chunk whether or not the unit reaches it, so the library's code
   * (and, with separateLibraryFiles, its compiled object) does not change with the unit. Other libraries keep only
   * what the unit reaches.
   */
  wholeLibraries?: string[];

  /**
   * C++ namespace of everything the unit declares (default `strucpp`). Two units linked into one binary, such as a
   * PLC program and an HMI unit, each get their own. A custom namespace sees the runtime types through
   * `using namespace strucpp`. The debug table's own arrays stay in `strucpp::debug`, so only one unit of a binary
   * links its debug table.
   */
  namespace?: string;

  /**
   * Accept CODESYS's forms where IEC 61131-3 is stricter (analysis; the C++ output does not take them): an
   * enumeration without a base type has the base INT, so its value reads as an INT; a FUNCTION_BLOCK's local
   * variable may be located (`AT %QX0.1`), its instances sharing the address.
   */
  codesys?: boolean;

  /**
   * Compiler defines: names, with their values or "", that hold in every source for `{IF defined(name)}` and
   * `{IF hasvalue(name, 'value')}` (CODESYS: the application's properties, "Compiler definitions").
   */
  defines?: Record<string, string>;

  /**
   * IEC 61131-3 6.6.1.4.2: a formal call (every argument named, or none) may leave inputs out; each gets its initial
   * value or its type's default. Without it every input without an initial value must be given (the C++ output needs
   * that).
   */
  incompleteCalls?: boolean;

  /**
   * IEC 61131-3 6.1.2's form of an identifier: "Multiple leading or multiple embedded underlines are not allowed
   * [...] Trailing underscores are not allowed". With it, `LIM__SW5` and `LIM_SW5_` are errors wherever they are
   * written, and a declared name may not start with two underscores (CODESYS keeps those for its own: __NEW,
   * __XWORD). Names this front end generates (__DIRECT_, __INLINE_, __VLA_, __IL_) are not affected. Off by
   * default: generated sources such as an HMI unit's `HMI__Page` use two underscores.
   */
  iecIdentifiers?: boolean;

  /**
   * A flat, byte-addressed image for located variables, with each area's size in bytes (ModBee: I 64, Q 64, M 128).
   * An address's number is then the byte it starts at, whatever its size (`%IW21` is bytes 21 and 22; a bit with
   * one level, `%IX9`, counts bits from the area's first byte), and a located variable whose bytes go past the end
   * of its area is an error. Without it the runtime binds the addresses and sets their limits (OpenPLC's slots).
   */
  locatedAreas?: { I: number; Q: number; M: number };

  /**
   * The checked AST goes to another code generator: rules that exist only for the C++ output are not applied
   * (a global named as a standard function's C++ name).
   */
  externalCodegen?: boolean;

  /**
   * Which C++ to write: absent for the IECVar classes of codegen.ts; `modbee` for ModBee's controllers (plain
   * values and structs, functions taking `plc::Ctx&`, the data image in `ctx.ram`; backend/modbee/README.md).
   */
  target?: "modbee";
  /**
   * With target `modbee`: go on past a type or POU the writer cannot write yet and list each in `errors` (for a survey
   * of what a set of sources needs; the C++ is then not usable).
   */
  modbeeSurvey?: boolean;

  /**
   * The controller's limits (target `modbee`), as the IDE gives them: the shortest task interval it runs, in µs (1000
   * when not given: an MCU; a Linux controller 100), and the bytes its data image may take (sizeof(Image), checked
   * when the C++ is compiled: a static_assert), and of these the bytes __NEW has (8192 when not given; a program without
   * __NEW and __DELETE has none).
   */
  modbeeLimits?: {
    minIntervalUs?: number;
    dataBytes?: number;
    dynamicBytes?: number;
  };

  /**
   * The C++ blocks of libraries (target `modbee`): a library's FUNCTION_BLOCKs whose bodies and methods are C++ (an
   * OpenPLC library's .cpp blocks), with their code (after the declaration, `codeLine` its first line in `file`). Their
   * bodies and methods go to a unit `CB_<LIBRARY>` of empty ones (the simulator's), and the writer gives each library's
   * C++ binding (ModbeeOutput.cppBlocks), which a controller's build compiles in their place. A PROGRAM can be given
   * so too (a project's own C++ POU): its task calls its loop(). A program, or a block without methods, reaches the
   * global variables it names in VAR_EXTERNAL.
   */
  modbeeCppBlocks?: ModbeeCppLibrary[];

  /**
   * Compile instance paths (`inst.Prog.Var`) and globals used by POUs marked `{attribute 'instance_paths'}` as calls
   * to `strucpp::external_read<T>(id)` and `strucpp::external_write<T>(id, value)` (`iec_external.hpp`), which go
   * through the host's `external_variable(id)` and `external_store(id, value)`. The programs, the CONFIGURATION and the globals are then not emitted (their declarations
   * only supply types), no debug table is generated, and `instancePaths` in the result maps each id to its path.
   */
  externalInstancePaths?: boolean;

  /**
   * With `externalInstancePaths`: the source files (`fileName` / `additionalSources[].fileName`) whose PROGRAMs,
   * CONFIGURATIONs and top-level VAR_GLOBAL blocks the host owns. Only those are left out of the output and reached
   * through the host functions; everything declared in other files compiles normally. Undefined means all of them.
   */
  externalSources?: string[];

  /**
   * The source files (`fileName` / `additionalSources[].fileName`) that are libraries': __NEW makes their blocks and
   * types without {attribute 'enable_dynamic_creation'} (CODESYS "Operator: __NEW").
   */
  librarySources?: string[];

  /**
   * The source files (`fileName` / `additionalSources[].fileName`) of tests: what is declared in them reaches the
   * PROTECTED, PRIVATE and INTERNAL variables, methods and properties of every block and program (`Main.Pump.On.ET`),
   * as if they were PUBLIC. Every other rule applies to them.
   */
  seesInside?: string[];

  /** Primary source file name for error reporting (default: "main.st") */
  fileName?: string;

  /** Additional ST source files to compile together */
  additionalSources?: Array<{
    source: string;
    fileName: string;
  }>;

  /**
   * Pre-loaded .stlib library archives.  The compiler used to also
   * accept a `libraryPaths: string[]` option for fs-based discovery;
   * that option is removed — callers running on Node load archives
   * themselves via `strucpp/node`'s `discoverStlibs(dir)` (or
   * `loadStlibFromFile(path)`) and pass them through here.  Browser
   * consumers fetch archive bytes and parse with
   * `loadStlibFromBuffer` / `loadStlibFromString`.
   */
  libraries?: import("./library/library-manifest.js").StlibArchive[];

  /**
   * Headers the build environment provides beyond the runtime's own, with their API version when they have one
   * (for example `[{ name: "hmi_core.h", version: "1" }]` for a build that links the HMI core). When set, every
   * library POU the unit uses is checked before code generation: each header it needs, transitively, must be
   * provided at the version it was compiled against, or the compile fails naming the POU. POUs the unit does not use
   * are never checked, and never emitted when the build lacks what they need. Undefined: the environment is not
   * stated and headers are not checked. Library requirements are checked against `libraries` either way.
   */
  providedHeaders?: import("./library/library-manifest.js").HeaderRequirement[];

  /** Skip source inclusion when compiling libraries (closed-source) */
  noSource?: boolean;

  /** Whether this is a test build (adds mock infrastructure to generated code) */
  isTestBuild?: boolean;

  /** Global constants injected as constexpr into the C++ header preamble (before namespace).
   *  Useful for library-wide sizing parameters like STRING_LENGTH, LIST_LENGTH. */
  globalConstants?: Record<string, number>;

  /**
   * Which sources are global variable lists, and their names: `{ "GVL.st": "GVL" }` by file name. `GVL.x` is then the
   * variable `x` of that list, two lists may each have an `x`, and `{attribute 'qualified_only'}` on a list holds.
   */
  globalLists?: Record<string, string>;

  /**
   * MD5 string embedded in the debug map + exposed to the target via
   * FC 0x45. Caller computes over (program.st, strucpp version, any other
   * state that should invalidate the editor's cached layout). If unset,
   * the debug map's md5 field is left empty.
   */
  md5?: string;

  /**
   * Wrap each top-level emitted declaration with
   * `//@chunk:begin/end:<kind>:<NAME>` markers in both header and cpp
   * output. The library compiler enables this so it can slice emitted
   * code into per-symbol chunks for function-level tree-shaking.
   * Production compiles leave it off and see no output change.
   */
  emitChunkMarkers?: boolean;

  /**
   * The code is a library archive's: a consumer may extend its function
   * blocks, so their methods stay virtual. A program compile sees every block
   * that could, and binds a method statically where nothing does.
   */
  libraryCompile?: boolean;

  /**
   * Keep the configuration's VAR_GLOBALs and the configuration instance in one
   * block, `strucpp::PlcData`, that the runtime builds at start-up
   * (`strucpp_plc_data_create()`) in storage from
   * `strucpp_platform_plc_data_alloc()`, so a board can place it, e.g. in
   * external RAM. Debug tables then hold offsets inside the block instead of
   * addresses. Needs exactly one configuration, and every translation unit
   * built with `-DSTRUCPP_PLC_DATA_BLOCK=1`. Off: output is unchanged.
   */
  plcDataBlock?: boolean;
}

/**
 * Severity level for compiler messages.
 */
export type Severity = "error" | "warning" | "info";

/**
 * A compiler error or warning message.
 */
export interface CompileError {
  /** The error message */
  message: string;

  /** Line number in the source file (1-indexed) */
  line: number;

  /** Column number in the source file (1-indexed) */
  column: number;

  /** End line number (1-indexed). Falls back to line if not set. */
  endLine?: number;

  /** End column number (1-indexed). Falls back to column if not set. */
  endColumn?: number;

  /** Severity of the message */
  severity: Severity;

  /** Optional source file path */
  file?: string;

  /** Optional error code */
  code?: string;

  /** Optional suggestion for fixing the error */
  suggestion?: string;

  // ===========================================================================
  // POU-relative location (populated post-parse when the error sits inside a
  // POU strucpp parsed). Programmatic consumers like the OpenPLC Editor use
  // these to surface errors in the right tab and at a line number that
  // matches what the user sees.  Standalone CLI use ignores them — the
  // existing `line`/`column`/`file` fields are unchanged.
  // ===========================================================================

  /** Containing POU name (uppercased per IEC) when known. */
  pouName?: string;

  /** Containing POU kind. */
  pouKind?: "PROGRAM" | "FUNCTION" | "FUNCTION_BLOCK";

  /**
   * Which structural section of the POU the error sits in:
   *   - 'var-block': inside any VAR…END_VAR block
   *   - 'body': in the executable body
   *   - 'interface': in the POU header / between sections (rare)
   */
  section?: "var-block" | "body" | "interface";

  /**
   * 1-indexed line within the POU body (only set when section === 'body').
   * The OpenPLC Editor's Monaco body view starts at line 1 with the first
   * body statement, so this matches what the user sees.  For 'var-block'
   * the editor uses `line` directly because the var block is at the top of
   * the per-POU file and lines align.
   */
  bodyLine?: number;

  /**
   * Variable name when the diagnostic is anchored to a specific declaration
   * (e.g. an initial-value type mismatch).  Lets editors highlight the
   * exact row in a variables-table view rather than guessing from a line
   * number.
   */
  variableName?: string;
}

/**
 * Line mapping entry from ST to C++.
 */
export interface LineMapEntry {
  /** First C++ line for this ST line */
  cppStartLine: number;

  /** Last C++ line for this ST line */
  cppEndLine: number;
}

/**
 * Per-translation-unit emit produced by the codegen.
 *
 * The codegen splits implementation across one TU per POU plus a
 * shared `configuration.cpp` for library preambles, located-var
 * definitions, and configuration runtime glue. Per-POU TUs let the
 * runtime build with `make -j$(nproc)` and ccache can reuse .o files
 * for POUs whose preprocessed source didn't change. The header
 * (`generated.hpp`) is shared — declaration-only edits invalidate
 * everything as usual.
 */
export interface CppFile {
  /** Basename only — caller writes it next to generated.hpp. */
  name: string;
  /** Full file content including the standard preamble + namespace. */
  content: string;
}

/**
 * Result of a compilation.
 */
export interface CompileResult {
  /** With `target: "modbee"`: its header, source, leaves and tasks (cppFiles and headerCode hold the same C++). */
  modbee?: import("./backend/modbee/writer.js").ModbeeOutput;

  /** Whether compilation was successful */
  success: boolean;

  /**
   * Generated C++ implementation files, one per POU plus one shared
   * `configuration.cpp`. The runtime's Makefile picks them up via
   * `wildcard $(GENERATED_DIR)/*.cpp`, so emitting more files just
   * results in more parallel compile work — no list to keep in sync.
   */
  cppFiles: CppFile[];

  /**
   * Concatenated implementation source — derived from `cppFiles`.
   * Kept for legacy callers (CLI single-file output, library compiler,
   * REPL preview, tests) that want one blob; new consumers should use
   * `cppFiles` and write each file independently.
   */
  cppCode: string;

  /** Generated C++ header code */
  headerCode: string;

  /**
   * The linked libraries' declarations, written next to the header under `name`, when `separateLibraryFiles` is set.
   * Each library's implementation is then its own entry in `cppFiles` (`lib_<library>.cpp`).
   */
  libraryHeader?: { name: string; content: string };

  /** Line mapping from ST line numbers to C++ implementation line ranges */
  lineMap: Map<number, LineMapEntry>;

  /** Line mapping from ST line numbers to C++ header line ranges */
  headerLineMap: Map<number, LineMapEntry>;

  /** Compilation errors */
  errors: CompileError[];

  /** Compilation warnings */
  warnings: CompileError[];

  /** Optional debug information */
  debugInfo?: unknown;

  /** Parsed AST (only populated on successful compilation) */
  ast?: import("./frontend/ast.js").CompilationUnit;

  /** Project model (only populated on successful compilation) */
  projectModel?: import("./project-model.js").ProjectModel;

  /** Symbol tables from semantic analysis (only populated on successful compilation) */
  symbolTables?: import("./semantic/symbol-table.js").SymbolTables;

  /** Resolved library archives (stdlib + user) used during compilation */
  resolvedLibraries?: import("./library/library-manifest.js").StlibArchive[];

  /**
   * With `externalInstancePaths`: every distinct instance path or global reached from an `instance_paths` POU, by id.
   */
  instancePaths?: import("./semantic/instance-paths.js").InstancePathEntry[];

  /**
   * Per-project debugger pointer-table C++ source. Write to
   * `generated_debug.cpp` in the build directory. Consumed by
   * strucpp::debug::handle_*() at runtime. See debug-table-gen.ts.
   */
  debugTableCpp?: string;

  /**
   * Editor-side manifest mapping variable paths to (arrayIdx, elemIdx)
   * addresses. Serialize to `debug-map.json`. See debug-table-gen.ts.
   */
  debugMap?: import("./backend/debug-table-gen.js").DebugMapV2;
}

/**
 * Result of semantic analysis (no code generation).
 * Unlike CompileResult, always returns partial results even when errors are present.
 */
export interface AnalysisResult {
  /** Parsed AST (available even with semantic errors) */
  ast?: import("./frontend/ast.js").CompilationUnit;

  /** Symbol tables from semantic analysis (available even with errors) */
  symbolTables?: import("./semantic/symbol-table.js").SymbolTables;

  /** Project model (available if AST was built successfully) */
  projectModel?: import("./project-model.js").ProjectModel;

  /** Standard function registry for autocomplete */
  stdFunctionRegistry?: import("./semantic/std-function-registry.js").StdFunctionRegistry;

  /** Analysis errors */
  errors: CompileError[];

  /** Analysis warnings */
  warnings: CompileError[];
}

/**
 * Source location span for AST nodes.
 */
export interface SourceSpan {
  /** Source file path */
  file: string;

  /** Start line (1-indexed) */
  startLine: number;

  /** End line (1-indexed) */
  endLine: number;

  /** Start column (1-indexed) */
  startCol: number;

  /** End column (1-indexed) */
  endCol: number;
}
