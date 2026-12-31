// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ Symbol Table
 *
 * Manages symbol tables for name resolution during semantic analysis.
 * Supports nested scopes and different symbol kinds.
 */

import type {
  FunctionDeclaration,
  FunctionBlockDeclaration,
  ProgramDeclaration,
  TypeDeclaration,
  VarDeclaration,
  IECType,
} from "../frontend/ast.js";
import {
  ANY_DESCRIPTOR_TYPE,
  VAR_INFO_TYPE,
  DECLARABLE_GENERIC_TYPES,
  ELEMENTARY_TYPES,
} from "./type-utils.js";
import { IEC_BASE_TYPES } from "./iec-types-data.js";

// =============================================================================
// Symbol Types
// =============================================================================

/**
 * Kind of symbol
 */
export type SymbolKind =
  | "variable"
  | "constant"
  | "function"
  | "functionBlock"
  | "program"
  | "type"
  | "enumValue";

/**
 * Base interface for all symbols
 */
export interface BaseSymbol {
  /** Symbol name */
  name: string;

  /** Kind of symbol */
  kind: SymbolKind;

  /** Resolved type (if applicable) */
  type?: IECType;
}

/**
 * Variable symbol
 */
export interface VariableSymbol extends BaseSymbol {
  kind: "variable";
  declaration: VarDeclaration;
  isInput: boolean;
  isOutput: boolean;
  isInOut: boolean;
  isExternal: boolean;
  isGlobal: boolean;
  isRetain: boolean;
  /** A library block's member declared in a `NON_RETAIN` section: never
   *  retained, even in a RETAIN instance (IEC 61131-3 6.5.6.2). */
  isNonRetain?: boolean;
  /** A library block's member declared CONSTANT (manifest `readOnly`). */
  isConstant?: boolean;
  address?: string | undefined;
  /** Default value as an ST expression string, for library function/FB
   *  parameters reconstructed from a manifest (whose `declaration` carries no
   *  AST initial value). Presence marks the input as OPTIONAL. User-defined
   *  POUs instead carry their default on `declaration.initialValue`. */
  initialValue?: string | undefined;
  /**
   * The C++ member name, when the declaring unit mangled it and that unit was
   * a LIBRARY (see `LibraryVarType.cppName`).
   *
   * Only set for symbols reconstructed from a manifest. A consuming
   * compilation cannot always re-derive the mangling — both rules are answered
   * against the declaring unit — and naming a member the class does not
   * declare fails the build of `generated_debug.cpp`.
   */
  cppName?: string | undefined;
}

/**
 * Constant symbol
 */
export interface ConstantSymbol extends BaseSymbol {
  kind: "constant";
  declaration: VarDeclaration;
  value?: unknown;
  /** A `VAR_INPUT CONSTANT` or `VAR_IN_OUT CONSTANT` parameter: storage the
   *  call gives, read-only in the body, not a value written into the code. */
  parameter?: true;
}

/**
 * Function symbol
 */
export interface FunctionSymbol extends BaseSymbol {
  kind: "function";
  declaration: FunctionDeclaration;
  returnType: IECType;
  parameters: VariableSymbol[];
  /** Set for a library function that takes more arguments after its last parameter (`LibraryFunctionEntry.variadic`). */
  variadic?: { minArgs: number };
}

/**
 * Function block symbol
 */
export interface FunctionBlockSymbol extends BaseSymbol {
  kind: "functionBlock";
  declaration: FunctionBlockDeclaration;
  inputs: VariableSymbol[];
  outputs: VariableSymbol[];
  inouts: VariableSymbol[];
  locals: VariableSymbol[];
  /**
   * Name of the library this function block came from, set only by
   * `registerLibrarySymbols`.
   *
   * The explicit marker that tells a library FB from a user-defined one. The
   * leaf walk used to infer it from "are the flat arrays populated", which is
   * a proxy that fails quietly in both directions — a user FB read as a
   * library one loses its whole subtree, and vice versa names members that do
   * not exist.
   */
  libraryName?: string;
  /**
   * A library block whose value in-outs are bound by reference
   * (`LibraryFBEntry.inoutsByReference`). Absent on a block from an older
   * archive, whose in-outs are plain copies.
   */
  inoutsByReference?: boolean;
  /**
   * The block a library block EXTENDS (`LibraryFBEntry.extends`). Its
   * `inputs`, `outputs` and `inouts` already include the inherited ones, so
   * this only answers "is it derived from", never where a member lives.
   */
  libraryExtends?: string;
  /** The library archive exports this block's methods and properties, so its declaration lists all of them. */
  membersExported?: true;
}

/**
 * Program symbol
 */
export interface ProgramSymbol extends BaseSymbol {
  kind: "program";
  declaration: ProgramDeclaration;
  variables: VariableSymbol[];
}

/**
 * Type symbol
 */
export interface TypeSymbol extends BaseSymbol {
  kind: "type";
  declaration: TypeDeclaration;
  resolvedType: IECType;
}

/**
 * Enum value symbol
 */
export interface EnumValueSymbol extends BaseSymbol {
  kind: "enumValue";
  enumType: string;
  value: number;
  /** Declared by a linked library: a project's own enumeration may reuse the name. */
  fromLibrary?: true;
}

/**
 * Union of all symbol types
 */
export type AnySymbol =
  | VariableSymbol
  | ConstantSymbol
  | FunctionSymbol
  | FunctionBlockSymbol
  | ProgramSymbol
  | TypeSymbol
  | EnumValueSymbol;

// =============================================================================
// Symbol Table
// =============================================================================

/**
 * Error thrown when a symbol is not found
 */
export class SymbolNotFoundError extends Error {
  constructor(
    public readonly symbolName: string,
    public readonly scope: string,
  ) {
    super(`Symbol '${symbolName}' not found in scope '${scope}'`);
    this.name = "SymbolNotFoundError";
  }
}

/**
 * Error thrown when a symbol is already defined
 */
export class DuplicateSymbolError extends Error {
  constructor(
    public readonly symbolName: string,
    public readonly scope: string,
  ) {
    super(`Symbol '${symbolName}' already defined in scope '${scope}'`);
    this.name = "DuplicateSymbolError";
  }
}

/**
 * A single scope in the symbol table hierarchy.
 */
export class Scope {
  private symbols: Map<string, AnySymbol> = new Map();

  constructor(
    public readonly name: string,
    public readonly parent?: Scope,
    /** What a block's scope finds in the blocks it EXTENDS: between its own names and the parent's. */
    private readonly inherited?: (upper: string) => AnySymbol | undefined,
  ) {}

  /**
   * Define a symbol in this scope.
   * @throws DuplicateSymbolError if symbol already exists in this scope
   */
  define(symbol: AnySymbol): void {
    const normalizedName = symbol.name.toUpperCase();
    if (this.symbols.has(normalizedName)) {
      throw new DuplicateSymbolError(symbol.name, this.name);
    }
    this.symbols.set(normalizedName, symbol);
  }

  /**
   * Define a symbol, replacing any existing definition.
   * Used by the analyzer when user code redefines a library-registered symbol.
   */
  defineOrReplace(symbol: AnySymbol): void {
    this.symbols.set(symbol.name.toUpperCase(), symbol);
  }

  /** Remove a symbol from this scope (a variable replacing an enum value's entry). */
  remove(name: string): void {
    this.symbols.delete(name.toUpperCase());
  }

  /**
   * Look up a symbol in this scope only (not parent scopes).
   */
  lookupLocal(name: string): AnySymbol | undefined {
    return this.symbols.get(name.toUpperCase());
  }

  /**
   * Look up a symbol in this scope, the blocks it EXTENDS and parent scopes.
   */
  lookup(name: string): AnySymbol | undefined {
    const normalizedName = name.toUpperCase();
    const symbol = this.symbols.get(normalizedName);
    if (symbol !== undefined) {
      return symbol;
    }
    const inherited = this.inherited?.(normalizedName);
    if (inherited !== undefined) {
      return inherited;
    }
    if (this.parent !== undefined) {
      return this.parent.lookup(normalizedName);
    }
    return undefined;
  }

  /**
   * Check if a symbol exists in this scope only.
   */
  hasLocal(name: string): boolean {
    return this.symbols.has(name.toUpperCase());
  }

  /**
   * Check if a symbol exists in this scope or parent scopes.
   */
  has(name: string): boolean {
    return this.lookup(name) !== undefined;
  }

  /**
   * Get all symbols in this scope.
   */
  getAllSymbols(): AnySymbol[] {
    return Array.from(this.symbols.values());
  }

  /**
   * Get all symbols of a specific kind.
   */
  getSymbolsByKind<K extends SymbolKind>(
    kind: K,
  ): Extract<AnySymbol, { kind: K }>[] {
    return this.getAllSymbols().filter(
      (s): s is Extract<AnySymbol, { kind: K }> => s.kind === kind,
    );
  }
}

/**
 * Global symbol tables for a compilation unit.
 */
export class SymbolTables {
  /** Global scope containing types, functions, FBs, programs */
  public readonly globalScope: Scope;

  /** Map of function names to their local scopes */
  private functionScopes: Map<string, Scope> = new Map();

  /** Map of function block names to their local scopes */
  private fbScopes: Map<string, Scope> = new Map();

  /** Map of program names to their local scopes */
  private programScopes: Map<string, Scope> = new Map();

  /** Map of "FBNAME.METHODNAME" to their local scopes (parent = FB scope) */
  private methodScopes: Map<string, Scope> = new Map();
  private propertyScopes: Map<string, Scope> = new Map();

  constructor() {
    this.globalScope = new Scope("global");
    this.initializeBuiltinTypes();
  }

  /**
   * Initialize built-in IEC types.
   */
  private initializeBuiltinTypes(): void {
    // Derived from IEC_BASE_TYPES rather than restated, so a type registered
    // there is declarable here without a second edit. The elementary list used
    // to be spelled out, which is how LTIME, LTOD and LDT could be registered
    // and still report "Undefined type".
    const elementaryNames = IEC_BASE_TYPES.flatMap((t) => [
      t.name,
      ...t.aliases,
    ]);

    const builtinTypes = [
      ...elementaryNames,

      // CODESYS generic types. Declarable only on a VAR_INPUT of a FUNCTION,
      // FUNCTION_BLOCK or METHOD — `validateGenericTypeUsage` in the analyzer
      // enforces that, since the symbol table says a name exists and not where
      // it may be written.
      ...DECLARABLE_GENERIC_TYPES,

      // The descriptor a generic parameter carries, declarable in its own
      // right so a block can store one. Concrete, not generic.
      ANY_DESCRIPTOR_TYPE,

      // What `__VARINFO(x)` yields. Concrete, and declarable so a POU can keep
      // one in a VAR the way CODESYS's own example does.
      VAR_INFO_TYPE,
    ];

    for (const typeName of builtinTypes) {
      this.globalScope.define({
        name: typeName,
        kind: "type",
        declaration: undefined as unknown as TypeDeclaration,
        resolvedType: ELEMENTARY_TYPES[typeName] ?? {
          typeKind: "elementary",
          name: typeName,
          sizeBits: 0,
        },
      } as TypeSymbol);
    }
  }

  /**
   * Create a new scope for a function.
   */
  createFunctionScope(name: string): Scope {
    const scope = new Scope(name, this.globalScope);
    this.functionScopes.set(name.toUpperCase(), scope);
    return scope;
  }

  /**
   * Create a new scope for a function block.
   */
  createFBScope(name: string): Scope {
    const scope = new Scope(name, this.globalScope, (upper) =>
      this.inheritedVariable(name, upper),
    );
    this.fbScopes.set(name.toUpperCase(), scope);
    return scope;
  }

  /** A variable of a block that block `name` EXTENDS (IEC 61131-3 6.6.5.5.2 rule 2), nearest first. */
  private inheritedVariable(
    name: string,
    upper: string,
  ): AnySymbol | undefined {
    const seen = new Set([name.toUpperCase()]);
    let base = this.lookupFunctionBlock(name)?.declaration.extends;
    while (base !== undefined && !seen.has(base.toUpperCase())) {
      seen.add(base.toUpperCase());
      const hit = this.getFBScope(base)?.lookupLocal(upper);
      if (hit?.kind === "variable" || hit?.kind === "constant") return hit;
      const block = this.lookupFunctionBlock(base);
      // a library base carries its variables as lists, inherited ones included
      const member = block && libraryBlockMember(block, upper);
      if (member !== undefined) return member;
      base = block?.declaration.extends;
    }
    return undefined;
  }

  /**
   * Create a new scope for a program.
   */
  createProgramScope(name: string): Scope {
    const scope = new Scope(name, this.globalScope);
    this.programScopes.set(name.toUpperCase(), scope);
    return scope;
  }

  /**
   * Get the scope for a function.
   */
  getFunctionScope(name: string): Scope | undefined {
    return this.functionScopes.get(name.toUpperCase());
  }

  /**
   * Get the scope for a function block.
   */
  getFBScope(name: string): Scope | undefined {
    return this.fbScopes.get(name.toUpperCase());
  }

  /**
   * Get the scope for a program.
   */
  getProgramScope(name: string): Scope | undefined {
    return this.programScopes.get(name.toUpperCase());
  }

  /**
   * Create a new scope for a method within a function block.
   * The method scope's parent is the FB scope, giving the lookup chain:
   * method locals → FB members → globals.
   */
  createMethodScope(fbName: string, methodName: string): Scope {
    const fbScope = this.getFBScope(fbName);
    const parent = fbScope ?? this.globalScope;
    const key = `${fbName.toUpperCase()}.${methodName.toUpperCase()}`;
    const scope = new Scope(`${fbName}.${methodName}`, parent);
    this.methodScopes.set(key, scope);
    return scope;
  }

  /**
   * Get the scope for a method within a function block.
   */
  getMethodScope(fbName: string, methodName: string): Scope | undefined {
    const key = `${fbName.toUpperCase()}.${methodName.toUpperCase()}`;
    return this.methodScopes.get(key);
  }

  /**
   * Create the scope of a property's accessors: the property's own name is its
   * value there, nearer than the block's members and the global names.
   */
  createPropertyScope(fbName: string, result: VariableSymbol): Scope {
    const scope = new Scope(
      `${fbName}.${result.name}`,
      this.getFBScope(fbName) ?? this.globalScope,
    );
    scope.define(result);
    this.propertyScopes.set(scope.name.toUpperCase(), scope);
    return scope;
  }

  /**
   * Get the scope of a property's accessors.
   */
  getPropertyScope(fbName: string, propertyName: string): Scope | undefined {
    return this.propertyScopes.get(`${fbName}.${propertyName}`.toUpperCase());
  }

  /**
   * Look up a type by name.
   */
  lookupType(name: string): TypeSymbol | undefined {
    const symbol = this.globalScope.lookup(name);
    if (symbol?.kind === "type") {
      return symbol;
    }
    return undefined;
  }

  /**
   * Look up a function by name.
   */
  lookupFunction(name: string): FunctionSymbol | undefined {
    const symbol = this.globalScope.lookup(name);
    if (symbol?.kind === "function") {
      return symbol;
    }
    return undefined;
  }

  /**
   * Look up a function block by name.
   */
  lookupFunctionBlock(name: string): FunctionBlockSymbol | undefined {
    const symbol = this.globalScope.lookup(name);
    if (symbol?.kind === "functionBlock") {
      return symbol;
    }
    return symbol?.kind === "program"
      ? this.programMembers.get(name.toUpperCase())
      : undefined;
  }

  /** The methods and properties of a program (lower-program-members.ts), by its name. */
  readonly programMembers = new Map<string, FunctionBlockSymbol>();
  defineProgramMembers(symbol: FunctionBlockSymbol): void {
    this.programMembers.set(symbol.name.toUpperCase(), symbol);
  }

  /**
   * Look up a program by name.
   */
  lookupProgram(name: string): ProgramSymbol | undefined {
    const symbol = this.globalScope.lookup(name);
    if (symbol?.kind === "program") {
      return symbol;
    }
    return undefined;
  }
}

/**
 * A variable of a library function block by upper-case name: its inputs,
 * outputs, in-outs and VAR members (inherited ones included), or undefined.
 * A block of the unit has a scope instead.
 */
export function libraryBlockMember(
  fb: FunctionBlockSymbol,
  upper: string,
): VariableSymbol | undefined {
  if (fb.libraryName === undefined) return undefined;
  for (const list of [fb.inputs, fb.outputs, fb.inouts, fb.locals]) {
    const hit = (list ?? []).find((v) => v.name.toUpperCase() === upper);
    if (hit !== undefined) return hit;
  }
  return undefined;
}
