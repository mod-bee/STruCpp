// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ Standard Function Registry
 *
 * Maps IEC 61131-3 standard function names to their C++ runtime implementations.
 * Used for type checking (argument/return type validation) and codegen name mapping.
 */

// =============================================================================
// Type Definitions
// =============================================================================

/**
 * Type constraint for function parameters and return types.
 * Matches IEC 61131-3 generic type categories.
 */
export type TypeConstraint =
  | "ANY"
  | "ANY_NUM"
  | "ANY_INT"
  | "ANY_REAL"
  | "ANY_BIT"
  | "ANY_ELEMENTARY"
  | "ANY_STRING"
  | "BOOL"
  | "specific";

/**
 * Descriptor for a standard function parameter.
 */
export interface StdFunctionParam {
  name: string;
  constraint: TypeConstraint;
  specificType?: string;
  isByRef: boolean;
  /**
   * Other formal names a call may bind this parameter by. IEC 61131-3 names
   * ATAN2's inputs Y and X; the pins have always been IN1 and IN2, so both
   * spellings bind.
   */
  aliases?: readonly string[];
  /** An output of the function, bound with `=>` (SPLIT_DATE's YEAR, MONTH and DAY). */
  isOutput?: boolean;
  /**
   * An input of a generic type that does not share its type with the other
   * inputs of that generic type (CONCAT_DATE's YEAR, MONTH and DAY are each
   * of any integer type, IEC 61131-3 Table 36).
   */
  ownType?: boolean;
}

/**
 * Descriptor for a standard function.
 */
export interface StdFunctionDescriptor {
  /** IEC function name (e.g., "ABS") */
  name: string;
  /** C++ function name (may differ, e.g., "DELETE" -> "DELETE_STR") */
  cppName: string;
  /** Return type constraint */
  returnConstraint: TypeConstraint;
  /** Whether return type matches the first parameter's type */
  returnMatchesFirstParam: boolean;
  /** Specific return type name (when returnConstraint is "specific") */
  specificReturnType?: string;
  /** Parameter descriptors */
  params: StdFunctionParam[];
  /** Whether the function accepts variadic arguments (2+) */
  isVariadic: boolean;
  /** Minimum argument count for variadic functions */
  minArgs?: number;
  /** Whether this is a type conversion function */
  isConversion: boolean;
  /**
   * A form of a function the C++ writer lowers on its own: a typed form of a
   * standard function (ADD_INT, MUX_INT_REAL), a typed truncation
   * (REAL_TRUNC_INT) or a BCD conversion (WORD_BCD_TO_UINT, TO_BCD_WORD).
   */
  form?:
    | { kind: "typed"; base: string; type: string }
    | { kind: "trunc"; to: string }
    | { kind: "bcd"; decode: boolean; from?: string; to: string };
  /** Function category */
  category:
    | "numeric"
    | "trig"
    | "selection"
    | "comparison"
    | "bitwise"
    | "bitshift"
    | "conversion"
    | "arithmetic"
    | "string"
    | "time"
    | "system";
}

/**
 * Resolved conversion function info.
 */
export interface ConversionInfo {
  fromType: string;
  toType: string;
  cppName: string;
}

/** The formal parameters a call to a standard function binds to. */
export interface StdSignature {
  params: ReadonlyArray<{
    name: string;
    aliases?: readonly string[];
    isOutput?: boolean;
    /** The data types the input takes (a conversion's IN has none here). */
    constraint?: TypeConstraint;
    specificType?: string;
  }>;
  isVariadic: boolean;
}

/** A `*_TO_*` conversion takes one input, IN. */
const CONVERSION_SIGNATURE: StdSignature = {
  params: [{ name: "IN" }],
  isVariadic: false,
};

/**
 * The numbered parameter an extensible function grows from: its last one,
 * `IN2` of ADD, `IN1` of MUX. IEC 61131-3 names the extra inputs by counting
 * on from it — ADD(IN1, IN2, IN3, …), MUX(K, IN0, IN1, IN2, …).
 */
function extensibleTail(
  sig: StdSignature,
): { prefix: string; number: number; index: number } | undefined {
  if (!sig.isVariadic || sig.params.length === 0) return undefined;
  const index = sig.params.length - 1;
  const match = /^(.*?)(\d+)$/.exec(sig.params[index]!.name.toUpperCase());
  if (!match) return undefined;
  return { prefix: match[1]!, number: Number(match[2]), index };
}

/**
 * The position of a formal parameter in a call, or undefined when the
 * function has no parameter of that name.
 */
export function stdParamIndex(
  sig: StdSignature,
  name: string,
): number | undefined {
  const upper = name.toUpperCase();
  const fixed = sig.params.findIndex(
    (p) => p.name.toUpperCase() === upper || (p.aliases ?? []).includes(upper),
  );
  if (fixed >= 0) return fixed;
  const tail = extensibleTail(sig);
  if (tail === undefined || !upper.startsWith(tail.prefix)) return undefined;
  const digits = upper.slice(tail.prefix.length);
  if (!/^[1-9]\d*$/.test(digits)) return undefined;
  const index = tail.index + Number(digits) - tail.number;
  return index >= sig.params.length ? index : undefined;
}

/** The formal parameter name at a position of a call. */
export function stdParamNameAt(
  sig: StdSignature,
  index: number,
): string | undefined {
  if (index < sig.params.length) return sig.params[index]!.name.toUpperCase();
  const tail = extensibleTail(sig);
  if (tail === undefined) return undefined;
  return `${tail.prefix}${tail.number + index - tail.index}`;
}

/** The parameter list as a diagnostic shows it: `IN1, IN2, …` when extensible. */
export function describeStdParams(sig: StdSignature): string {
  const names = sig.params.map((p) => p.name.toUpperCase());
  return extensibleTail(sig) !== undefined
    ? `${names.join(", ")}, …`
    : names.join(", ");
}

// =============================================================================
// Elementary Type Names (for conversion validation)
// =============================================================================

const ELEMENTARY_TYPE_NAMES = new Set([
  "BOOL",
  "BYTE",
  "WORD",
  "DWORD",
  "LWORD",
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
  "TIME",
  "DATE",
  "TIME_OF_DAY",
  "DATE_AND_TIME",
  "STRING",
  "WSTRING",
  "TOD",
  "DT",
  "CHAR",
  "WCHAR",
]);

/** The integer types: results of TRUNC_* and *_BCD_TO_*, inputs of *_TO_BCD_*. */
const INTEGER_TYPE_NAMES = new Set([
  "SINT",
  "INT",
  "DINT",
  "LINT",
  "USINT",
  "UINT",
  "UDINT",
  "ULINT",
]);

/** The bit strings that hold BCD (IEC 61131-3 Table 22, footnote d). */
const BCD_TYPE_NAMES = new Set(["BYTE", "WORD", "DWORD", "LWORD"]);

/** Standard functions with typed forms, <name>_<type> (IEC 61131-3 Table 21 2a). */
const TYPED_FUNCTION_BASES = new Set([
  "ABS",
  "NEG",
  "SQRT",
  "LN",
  "LOG",
  "EXP",
  "SIN",
  "COS",
  "TAN",
  "ASIN",
  "ACOS",
  "ATAN",
  "ATAN2",
  "EXPT",
  "ADD",
  "MUL",
  "SUB",
  "DIV",
  "MOD",
  "MOVE",
  "SHL",
  "SHR",
  "ROL",
  "ROR",
  "AND",
  "OR",
  "XOR",
  "NOT",
  "SEL",
  "MAX",
  "MIN",
  "LIMIT",
  "MUX",
  "GT",
  "GE",
  "EQ",
  "LE",
  "LT",
  "NE",
]);

/** 64-bit time types: converted from (LTIME_TO_LINT...) by the generic TO_<type>, as their values are int64. */
const LONG_TIME_TYPE_NAMES = new Set([
  "LTIME",
  "LDATE",
  "LTOD",
  "LDT",
  "LTIME_OF_DAY",
  "LDATE_AND_TIME",
]);

// =============================================================================
// Registry Class
// =============================================================================

/**
 * Registry of IEC 61131-3 standard functions.
 * Maps function names (case-insensitive) to their descriptors.
 */
export class StdFunctionRegistry {
  private functions: Map<string, StdFunctionDescriptor> = new Map();

  constructor() {
    this.registerAll();
  }

  /**
   * Look up a standard function by name (case-insensitive).
   */
  lookup(name: string): StdFunctionDescriptor | undefined {
    const upper = name.toUpperCase();
    return this.functions.get(upper) ?? this.resolveTyped(upper);
  }

  /**
   * The typed forms of IEC 61131-3: Table 21 2a, a standard function with the
   * type of its inputs and result in its name (ADD_INT, SQRT_REAL, GT_DINT,
   * SEL_WORD); Table 22 2b and 2c, truncation (REAL_TRUNC_INT, TRUNC_INT); and
   * Table 22 3 and 4, the BCD conversions (WORD_BCD_TO_UINT, BCD_TO_INT,
   * USINT_TO_BCD_BYTE, TO_BCD_WORD).
   */
  private resolveTyped(upper: string): StdFunctionDescriptor | undefined {
    const ints = INTEGER_TYPE_NAMES,
      bits = BCD_TYPE_NAMES;
    const conv = (
      name: string,
      param: StdFunctionParam,
      result: string,
    ): StdFunctionDescriptor => ({
      name,
      cppName: name,
      returnConstraint: "specific",
      returnMatchesFirstParam: false,
      specificReturnType: result,
      params: [param],
      isVariadic: false,
      isConversion: true,
      category: "conversion",
    });
    const specific = (type: string): StdFunctionParam => ({
      name: "IN",
      constraint: "specific",
      specificType: type,
      isByRef: false,
    });
    let m = /^(?:(REAL|LREAL)_)?TRUNC_([A-Z]+)$/.exec(upper);
    if (m && ints.has(m[2]!)) {
      return {
        ...conv(
          upper,
          m[1]
            ? specific(m[1])
            : { name: "IN", constraint: "ANY_REAL", isByRef: false },
          m[2]!,
        ),
        form: { kind: "trunc", to: m[2]! },
      };
    }
    const bcd = (
      desc: StdFunctionDescriptor,
      decode: boolean,
      from: string | undefined,
      to: string,
    ): StdFunctionDescriptor => ({
      ...desc,
      form: { kind: "bcd", decode, ...(from ? { from } : {}), to },
    });
    m = /^(?:([A-Z]+)_)?BCD_TO_([A-Z]+)$/.exec(upper);
    if (m && ints.has(m[2]!) && (m[1] === undefined || bits.has(m[1]))) {
      return bcd(
        conv(
          upper,
          m[1]
            ? specific(m[1])
            : { name: "IN", constraint: "ANY_BIT", isByRef: false },
          m[2]!,
        ),
        true,
        m[1],
        m[2]!,
      );
    }
    m = /^(?:([A-Z]+)_)?TO_BCD_([A-Z]+)$/.exec(upper);
    if (m && bits.has(m[2]!) && (m[1] === undefined || ints.has(m[1]))) {
      return bcd(
        conv(
          upper,
          m[1]
            ? specific(m[1])
            : { name: "IN", constraint: "ANY_INT", isByRef: false },
          m[2]!,
        ),
        false,
        m[1],
        m[2]!,
      );
    }
    // CODESYS Util: BCD_TO_BYTE/WORD/DWORD and BYTE/WORD/DWORD_TO_BCD keep
    // the bit string's type; INT_TO_BCD makes a BYTE of an INT
    m = /^BCD_TO_(BYTE|WORD|DWORD)$/.exec(upper);
    if (m) return bcd(conv(upper, specific(m[1]!), m[1]!), true, m[1], m[1]!);
    m = /^(BYTE|WORD|DWORD)_TO_BCD$/.exec(upper);
    if (m) return bcd(conv(upper, specific(m[1]!), m[1]!), false, m[1], m[1]!);
    if (upper === "INT_TO_BCD")
      return bcd(conv(upper, specific("INT"), "BYTE"), false, "INT", "BYTE");
    // MUX_*_** (IEC 61131-3 Table 32, c): K of type *, the other inputs and the result of type **
    m = /^MUX_([A-Z]+)_([A-Z_]+)$/.exec(upper);
    const mux = this.functions.get("MUX");
    if (
      m &&
      mux &&
      ints.has(m[1]!) &&
      (ELEMENTARY_TYPE_NAMES.has(m[2]!) || LONG_TIME_TYPE_NAMES.has(m[2]!))
    ) {
      return {
        ...mux,
        name: upper,
        form: { kind: "typed", base: "MUX", type: m[2]! },
        returnConstraint: "specific",
        returnMatchesFirstParam: false,
        specificReturnType: m[2]!,
        params: mux.params.map((p) => ({
          ...p,
          constraint: "specific" as const,
          specificType: p.name.toUpperCase() === "K" ? m[1]! : m[2]!,
        })),
      };
    }
    const typed = /^([A-Z0-9]+)_([A-Z_]+)$/.exec(upper);
    if (!typed || !TYPED_FUNCTION_BASES.has(typed[1]!)) return undefined;
    const type = typed[2]!;
    if (!ELEMENTARY_TYPE_NAMES.has(type) && !LONG_TIME_TYPE_NAMES.has(type))
      return undefined;
    const base = this.functions.get(typed[1]!);
    if (!base) return undefined;
    // the inputs of the generic type take the type of the name; a selector
    // (G of SEL, K of MUX) and a shift count (N) keep theirs
    const keep = new Set(["G", "K", "N"]);
    return {
      ...base,
      name: upper,
      form: { kind: "typed", base: base.name, type },
      returnConstraint: base.returnConstraint === "BOOL" ? "BOOL" : "specific",
      returnMatchesFirstParam: false,
      specificReturnType: base.returnConstraint === "BOOL" ? "BOOL" : type,
      params: base.params.map((p) =>
        keep.has(p.name.toUpperCase()) ||
        p.constraint === "specific" ||
        p.constraint === "BOOL"
          ? p
          : { ...p, constraint: "specific" as const, specificType: type },
      ),
    };
  }

  /**
   * Check whether a name is a standard function.
   */
  isStandardFunction(name: string): boolean {
    const upper = name.toUpperCase();
    return (
      this.functions.has(upper) || this.resolveConversion(upper) !== undefined
    );
  }

  /**
   * Resolve a *_TO_* conversion function name.
   * Returns undefined if not a valid conversion pattern.
   */
  resolveConversion(name: string): ConversionInfo | undefined {
    const upper = name.toUpperCase();
    const match = upper.match(/^([A-Z_]+)_TO_([A-Z_]+)$/);
    if (!match) return undefined;

    const fromType = match[1]!;
    const toType = match[2]!;

    if (
      !(
        ELEMENTARY_TYPE_NAMES.has(fromType) ||
        LONG_TIME_TYPE_NAMES.has(fromType)
      ) ||
      !(ELEMENTARY_TYPE_NAMES.has(toType) || LONG_TIME_TYPE_NAMES.has(toType))
    ) {
      return undefined;
    }

    return {
      fromType,
      toType,
      cppName: `TO_${toType}`,
    };
  }

  /**
   * The formal parameters of a standard function or a `*_TO_*` conversion, or
   * undefined when the name is neither.
   */
  signature(name: string): StdSignature | undefined {
    const desc = this.lookup(name);
    if (desc) return { params: desc.params, isVariadic: desc.isVariadic };
    if (this.resolveConversion(name)) return CONVERSION_SIGNATURE;
    return undefined;
  }

  /**
   * Get all registered functions.
   */
  getAll(): StdFunctionDescriptor[] {
    return Array.from(this.functions.values());
  }

  // ===========================================================================
  // Registration
  // ===========================================================================

  private register(desc: StdFunctionDescriptor): void {
    this.functions.set(desc.name.toUpperCase(), desc);
  }

  private registerAll(): void {
    this.registerNumericFunctions();
    this.registerTrigFunctions();
    this.registerArithmeticFunctions();
    this.registerSelectionFunctions();
    this.registerComparisonFunctions();
    this.registerBitwiseFunctions();
    this.registerBitshiftFunctions();
    this.registerConversionFunctions();
    this.registerStringFunctions();
    this.registerTimeFunctions();
    this.registerSystemFunctions();
  }

  // ---------------------------------------------------------------------------
  // Numeric Functions
  // ---------------------------------------------------------------------------

  private registerNumericFunctions(): void {
    // ABS(ANY_NUM) -> ANY_NUM
    this.register({
      name: "ABS",
      cppName: "ABS",
      returnConstraint: "ANY_NUM",
      returnMatchesFirstParam: true,
      params: [{ name: "IN", constraint: "ANY_NUM", isByRef: false }],
      isVariadic: false,
      isConversion: false,
      category: "numeric",
    });

    // NEG(ANY_NUM) -> ANY_NUM
    this.register({
      name: "NEG",
      cppName: "NEG",
      returnConstraint: "ANY_NUM",
      returnMatchesFirstParam: true,
      params: [{ name: "IN", constraint: "ANY_NUM", isByRef: false }],
      isVariadic: false,
      isConversion: false,
      category: "numeric",
    });

    // TRUNC(ANY_REAL) -> DINT: the integer part, toward zero
    this.register({
      name: "TRUNC",
      cppName: "TRUNC",
      returnConstraint: "specific",
      returnMatchesFirstParam: false,
      specificReturnType: "DINT",
      params: [{ name: "IN", constraint: "ANY_REAL", isByRef: false }],
      isVariadic: false,
      isConversion: false,
      category: "numeric",
    });

    // Real-only functions: SQRT, LN, LOG, EXP, ROUND
    for (const fn of ["SQRT", "LN", "LOG", "EXP", "ROUND"]) {
      this.register({
        name: fn,
        cppName: fn,
        returnConstraint: "ANY_REAL",
        returnMatchesFirstParam: true,
        params: [{ name: "IN", constraint: "ANY_REAL", isByRef: false }],
        isVariadic: false,
        isConversion: false,
        category: "numeric",
      });
    }

    // Validate functions (IEC 61131-3 6.6.2.5.15, Table 39): IS_VALID(ANY_REAL) and IS_VALID_BCD(ANY_BIT) -> BOOL
    for (const [fn, constraint] of [
      ["IS_VALID", "ANY_REAL"],
      ["IS_VALID_BCD", "ANY_BIT"],
    ] as const) {
      this.register({
        name: fn,
        cppName: fn,
        returnConstraint: "BOOL",
        returnMatchesFirstParam: false,
        specificReturnType: "BOOL",
        params: [{ name: "IN", constraint, isByRef: false }],
        isVariadic: false,
        isConversion: false,
        category: "numeric",
      });
    }

    // EXPT(ANY_REAL, ANY_REAL) -> ANY_REAL
    this.register({
      name: "EXPT",
      cppName: "EXPT",
      returnConstraint: "ANY_REAL",
      returnMatchesFirstParam: true,
      params: [
        { name: "IN1", constraint: "ANY_REAL", isByRef: false },
        { name: "IN2", constraint: "ANY_REAL", isByRef: false },
      ],
      isVariadic: false,
      isConversion: false,
      category: "numeric",
    });
  }

  // ---------------------------------------------------------------------------
  // Trigonometric Functions
  // ---------------------------------------------------------------------------

  private registerTrigFunctions(): void {
    for (const fn of ["SIN", "COS", "TAN", "ASIN", "ACOS", "ATAN"]) {
      this.register({
        name: fn,
        cppName: fn,
        returnConstraint: "ANY_REAL",
        returnMatchesFirstParam: true,
        params: [{ name: "IN", constraint: "ANY_REAL", isByRef: false }],
        isVariadic: false,
        isConversion: false,
        category: "trig",
      });
    }

    // ATAN2(ANY_REAL, ANY_REAL) -> ANY_REAL
    this.register({
      name: "ATAN2",
      cppName: "ATAN2",
      returnConstraint: "ANY_REAL",
      returnMatchesFirstParam: true,
      params: [
        {
          name: "IN1",
          constraint: "ANY_REAL",
          isByRef: false,
          aliases: ["Y"],
        },
        {
          name: "IN2",
          constraint: "ANY_REAL",
          isByRef: false,
          aliases: ["X"],
        },
      ],
      isVariadic: false,
      isConversion: false,
      category: "trig",
    });
  }

  // ---------------------------------------------------------------------------
  // Arithmetic Functions
  // ---------------------------------------------------------------------------

  private registerArithmeticFunctions(): void {
    // ADD, MUL are variadic (2+)
    for (const fn of ["ADD", "MUL"]) {
      this.register({
        name: fn,
        cppName: fn,
        returnConstraint: "ANY_NUM",
        returnMatchesFirstParam: true,
        params: [
          { name: "IN1", constraint: "ANY_NUM", isByRef: false },
          { name: "IN2", constraint: "ANY_NUM", isByRef: false },
        ],
        isVariadic: true,
        minArgs: 2,
        isConversion: false,
        category: "arithmetic",
      });
    }

    // SUB, DIV, MOD are binary
    for (const fn of ["SUB", "DIV", "MOD"]) {
      this.register({
        name: fn,
        cppName: fn,
        returnConstraint: "ANY_NUM",
        returnMatchesFirstParam: true,
        params: [
          { name: "IN1", constraint: "ANY_NUM", isByRef: false },
          { name: "IN2", constraint: "ANY_NUM", isByRef: false },
        ],
        isVariadic: false,
        isConversion: false,
        category: "arithmetic",
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Selection Functions
  // ---------------------------------------------------------------------------

  private registerSelectionFunctions(): void {
    // SEL(BOOL, ANY, ANY) -> ANY
    this.register({
      name: "SEL",
      cppName: "SEL",
      returnConstraint: "ANY",
      returnMatchesFirstParam: false,
      params: [
        { name: "G", constraint: "BOOL", isByRef: false },
        { name: "IN0", constraint: "ANY", isByRef: false },
        { name: "IN1", constraint: "ANY", isByRef: false },
      ],
      isVariadic: false,
      isConversion: false,
      category: "selection",
    });

    // MAX, MIN are variadic (2+)
    for (const fn of ["MAX", "MIN"]) {
      this.register({
        name: fn,
        cppName: fn,
        returnConstraint: "ANY_ELEMENTARY",
        returnMatchesFirstParam: true,
        params: [
          { name: "IN1", constraint: "ANY_ELEMENTARY", isByRef: false },
          { name: "IN2", constraint: "ANY_ELEMENTARY", isByRef: false },
        ],
        isVariadic: true,
        minArgs: 2,
        isConversion: false,
        category: "selection",
      });
    }

    // LIMIT(ANY_ELEMENTARY, ANY_ELEMENTARY, ANY_ELEMENTARY) -> ANY_ELEMENTARY
    this.register({
      name: "LIMIT",
      cppName: "LIMIT",
      returnConstraint: "ANY_ELEMENTARY",
      returnMatchesFirstParam: false,
      params: [
        { name: "MN", constraint: "ANY_ELEMENTARY", isByRef: false },
        { name: "IN", constraint: "ANY_ELEMENTARY", isByRef: false },
        { name: "MX", constraint: "ANY_ELEMENTARY", isByRef: false },
      ],
      isVariadic: false,
      isConversion: false,
      category: "selection",
    });

    // MUX(INT, ANY, ANY, ...) -> ANY
    this.register({
      name: "MUX",
      cppName: "MUX",
      returnConstraint: "ANY",
      returnMatchesFirstParam: false,
      params: [
        {
          name: "K",
          constraint: "specific",
          specificType: "INT",
          isByRef: false,
        },
        { name: "IN0", constraint: "ANY", isByRef: false },
        { name: "IN1", constraint: "ANY", isByRef: false },
      ],
      isVariadic: true,
      minArgs: 3,
      isConversion: false,
      category: "selection",
    });

    // MOVE(ANY) -> ANY
    this.register({
      name: "MOVE",
      cppName: "MOVE",
      returnConstraint: "ANY",
      returnMatchesFirstParam: true,
      params: [{ name: "IN", constraint: "ANY", isByRef: false }],
      isVariadic: false,
      isConversion: false,
      category: "selection",
    });
  }

  // ---------------------------------------------------------------------------
  // Comparison Functions
  // ---------------------------------------------------------------------------

  private registerComparisonFunctions(): void {
    // Binary comparisons: GT, GE, EQ, LE, LT, NE
    for (const fn of ["GT", "GE", "EQ", "LE", "LT", "NE"]) {
      this.register({
        name: fn,
        cppName: fn,
        returnConstraint: "BOOL",
        returnMatchesFirstParam: false,
        specificReturnType: "BOOL",
        params: [
          { name: "IN1", constraint: "ANY_ELEMENTARY", isByRef: false },
          { name: "IN2", constraint: "ANY_ELEMENTARY", isByRef: false },
        ],
        isVariadic: true,
        minArgs: 2,
        isConversion: false,
        category: "comparison",
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Bitwise Functions
  // ---------------------------------------------------------------------------

  private registerBitwiseFunctions(): void {
    // NOT(ANY_BIT) -> ANY_BIT (unary, but registered for function-call form)
    this.register({
      name: "NOT",
      cppName: "NOT",
      returnConstraint: "ANY_BIT",
      returnMatchesFirstParam: true,
      params: [{ name: "IN", constraint: "ANY_BIT", isByRef: false }],
      isVariadic: false,
      isConversion: false,
      category: "bitwise",
    });

    // AND, OR, XOR are variadic (2+)
    for (const fn of ["AND", "OR", "XOR"]) {
      this.register({
        name: fn,
        cppName: fn,
        returnConstraint: "ANY_BIT",
        returnMatchesFirstParam: true,
        params: [
          { name: "IN1", constraint: "ANY_BIT", isByRef: false },
          { name: "IN2", constraint: "ANY_BIT", isByRef: false },
        ],
        isVariadic: true,
        minArgs: 2,
        isConversion: false,
        category: "bitwise",
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Bit Shift Functions
  // ---------------------------------------------------------------------------

  private registerBitshiftFunctions(): void {
    for (const fn of ["SHL", "SHR", "ROL", "ROR"]) {
      this.register({
        name: fn,
        cppName: fn,
        returnConstraint: "ANY_BIT",
        returnMatchesFirstParam: true,
        params: [
          { name: "IN", constraint: "ANY_BIT", isByRef: false },
          {
            name: "N",
            constraint: "specific",
            specificType: "INT",
            isByRef: false,
          },
        ],
        isVariadic: false,
        isConversion: false,
        category: "bitshift",
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Conversion Functions (TO_*)
  // ---------------------------------------------------------------------------

  private registerConversionFunctions(): void {
    const convTargets = [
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
      "TIME",
      "DATE",
      "TOD",
      "DT",
      "STRING",
      // IEC 61131-3 Ed.3 Table 22 1b: TO_** for every output type.
      "WSTRING",
      "BYTE",
      "WORD",
      "DWORD",
      "LWORD",
      "CHAR",
      "WCHAR",
      "LTIME",
      "LDATE",
      "LTOD",
      "LDT",
    ];

    for (const target of convTargets) {
      this.register({
        name: `TO_${target}`,
        cppName: `TO_${target}`,
        returnConstraint: "specific",
        returnMatchesFirstParam: false,
        specificReturnType: target,
        params: [{ name: "IN", constraint: "ANY", isByRef: false }],
        isVariadic: false,
        isConversion: true,
        category: "conversion",
      });
    }
  }

  // ---------------------------------------------------------------------------
  // String Functions
  // ---------------------------------------------------------------------------

  private registerStringFunctions(): void {
    // LEN(STRING) -> INT
    this.register({
      name: "LEN",
      cppName: "LEN",
      returnConstraint: "specific",
      returnMatchesFirstParam: false,
      specificReturnType: "INT",
      params: [{ name: "IN", constraint: "ANY_STRING", isByRef: false }],
      isVariadic: false,
      isConversion: false,
      category: "string",
    });

    // LEFT(STRING, INT) -> STRING
    this.register({
      name: "LEFT",
      cppName: "LEFT",
      returnConstraint: "ANY_STRING",
      returnMatchesFirstParam: true,
      params: [
        { name: "IN", constraint: "ANY_STRING", isByRef: false },
        {
          name: "L",
          constraint: "specific",
          specificType: "INT",
          isByRef: false,
        },
      ],
      isVariadic: false,
      isConversion: false,
      category: "string",
    });

    // RIGHT(STRING, INT) -> STRING
    this.register({
      name: "RIGHT",
      cppName: "RIGHT",
      returnConstraint: "ANY_STRING",
      returnMatchesFirstParam: true,
      params: [
        { name: "IN", constraint: "ANY_STRING", isByRef: false },
        {
          name: "L",
          constraint: "specific",
          specificType: "INT",
          isByRef: false,
        },
      ],
      isVariadic: false,
      isConversion: false,
      category: "string",
    });

    // MID(STRING, INT, INT) -> STRING
    this.register({
      name: "MID",
      cppName: "MID",
      returnConstraint: "ANY_STRING",
      returnMatchesFirstParam: true,
      params: [
        { name: "IN", constraint: "ANY_STRING", isByRef: false },
        {
          name: "L",
          constraint: "specific",
          specificType: "INT",
          isByRef: false,
        },
        {
          name: "P",
          constraint: "specific",
          specificType: "INT",
          isByRef: false,
        },
      ],
      isVariadic: false,
      isConversion: false,
      category: "string",
    });

    // CONCAT(STRING, STRING, ...) -> STRING (variadic 2+)
    this.register({
      name: "CONCAT",
      cppName: "CONCAT",
      returnConstraint: "ANY_STRING",
      returnMatchesFirstParam: true,
      params: [
        { name: "IN1", constraint: "ANY_STRING", isByRef: false },
        { name: "IN2", constraint: "ANY_STRING", isByRef: false },
      ],
      isVariadic: true,
      minArgs: 2,
      isConversion: false,
      category: "string",
    });

    // INSERT(STRING, STRING, INT) -> STRING
    this.register({
      name: "INSERT",
      cppName: "INSERT",
      returnConstraint: "ANY_STRING",
      returnMatchesFirstParam: true,
      params: [
        { name: "IN1", constraint: "ANY_STRING", isByRef: false },
        { name: "IN2", constraint: "ANY_STRING", isByRef: false },
        {
          name: "P",
          constraint: "specific",
          specificType: "INT",
          isByRef: false,
        },
      ],
      isVariadic: false,
      isConversion: false,
      category: "string",
    });

    // DELETE(STRING, INT, INT) -> STRING  (maps to DELETE_STR in C++)
    this.register({
      name: "DELETE",
      cppName: "DELETE_STR",
      returnConstraint: "ANY_STRING",
      returnMatchesFirstParam: true,
      params: [
        { name: "IN", constraint: "ANY_STRING", isByRef: false },
        {
          name: "L",
          constraint: "specific",
          specificType: "INT",
          isByRef: false,
        },
        {
          name: "P",
          constraint: "specific",
          specificType: "INT",
          isByRef: false,
        },
      ],
      isVariadic: false,
      isConversion: false,
      category: "string",
    });

    // REPLACE(STRING, STRING, INT, INT) -> STRING
    this.register({
      name: "REPLACE",
      cppName: "REPLACE",
      returnConstraint: "ANY_STRING",
      returnMatchesFirstParam: true,
      params: [
        { name: "IN1", constraint: "ANY_STRING", isByRef: false },
        { name: "IN2", constraint: "ANY_STRING", isByRef: false },
        {
          name: "L",
          constraint: "specific",
          specificType: "INT",
          isByRef: false,
        },
        {
          name: "P",
          constraint: "specific",
          specificType: "INT",
          isByRef: false,
        },
      ],
      isVariadic: false,
      isConversion: false,
      category: "string",
    });

    // FIND(STRING, STRING) -> INT
    this.register({
      name: "FIND",
      cppName: "FIND",
      returnConstraint: "specific",
      returnMatchesFirstParam: false,
      specificReturnType: "INT",
      params: [
        { name: "IN1", constraint: "ANY_STRING", isByRef: false },
        { name: "IN2", constraint: "ANY_STRING", isByRef: false },
      ],
      isVariadic: false,
      isConversion: false,
      category: "string",
    });

    // Note: CODE, CHR, TRIM, LOWERCASE, UPPERCASE are OSCAT-defined functions
    // (not IEC standard). They are transpiled from OSCAT ST sources, not registered here.
    // C++ runtime provides template implementations in iec_string.hpp for use by
    // the transpiled OSCAT code.
  }

  // ---------------------------------------------------------------------------
  // Time Functions
  // ---------------------------------------------------------------------------

  private registerTimeFunctions(): void {
    // TIME() - returns absolute runtime time (elapsed since start)
    // CODESYS-compatible: TIME() with no args returns monotonic elapsed time
    this.register({
      name: "TIME",
      cppName: "TIME",
      returnConstraint: "specific",
      returnMatchesFirstParam: false,
      specificReturnType: "TIME",
      params: [],
      isVariadic: false,
      isConversion: false,
      category: "time",
    });

    // CURRENT_DT() - wall-clock date-and-time as IEC_DT.
    // Used by the Additional Function Blocks library's RTC FB. Distinct
    // from TIME() (scan-cycle elapsed time): CURRENT_DT() is system clock.
    this.register({
      name: "CURRENT_DT",
      cppName: "CURRENT_DT",
      returnConstraint: "specific",
      returnMatchesFirstParam: false,
      specificReturnType: "DT",
      params: [],
      isVariadic: false,
      isConversion: false,
      category: "time",
    });

    this.register({
      name: "TIME_FROM_MS",
      cppName: "TIME_FROM_MS",
      returnConstraint: "specific",
      returnMatchesFirstParam: false,
      specificReturnType: "TIME",
      params: [
        {
          name: "IN",
          constraint: "specific",
          specificType: "LINT",
          isByRef: false,
        },
      ],
      isVariadic: false,
      isConversion: false,
      category: "time",
    });

    this.register({
      name: "TIME_FROM_S",
      cppName: "TIME_FROM_S",
      returnConstraint: "specific",
      returnMatchesFirstParam: false,
      specificReturnType: "TIME",
      params: [
        {
          name: "IN",
          constraint: "specific",
          specificType: "LREAL",
          isByRef: false,
        },
      ],
      isVariadic: false,
      isConversion: false,
      category: "time",
    });

    this.register({
      name: "TIME_TO_MS",
      cppName: "TIME_TO_MS",
      returnConstraint: "specific",
      returnMatchesFirstParam: false,
      specificReturnType: "LINT",
      params: [
        {
          name: "IN",
          constraint: "specific",
          specificType: "TIME",
          isByRef: false,
        },
      ],
      isVariadic: false,
      isConversion: false,
      category: "time",
    });

    this.register({
      name: "TIME_TO_S",
      cppName: "TIME_TO_S",
      returnConstraint: "specific",
      returnMatchesFirstParam: false,
      specificReturnType: "LREAL",
      params: [
        {
          name: "IN",
          constraint: "specific",
          specificType: "TIME",
          isByRef: false,
        },
      ],
      isVariadic: false,
      isConversion: false,
      category: "time",
    });

    // The remaining TIME_TO_* units iec_time.hpp implements. Each returns
    // int64_t, so each reports LINT. Registered together because a name the
    // runtime provides but the registry omits is a call that checks clean here
    // and then fails in the C++ compiler.
    for (const unit of ["NS", "US", "M", "H", "D"]) {
      this.register({
        name: `TIME_TO_${unit}`,
        cppName: `TIME_TO_${unit}`,
        returnConstraint: "specific",
        returnMatchesFirstParam: false,
        specificReturnType: "LINT",
        params: [
          {
            name: "IN",
            constraint: "specific",
            specificType: "TIME",
            isByRef: false,
          },
        ],
        isVariadic: false,
        isConversion: false,
        category: "time",
      });
    }

    // The date/time arithmetic the runtime already implements. An ANY_*
    // parameter is deliberately loose: ADD_DT's second operand is nanoseconds,
    // written either as a TIME literal or as an integer.
    const timeFn = (
      name: string,
      returns: string,
      params: Array<[string, string]>,
    ): void => {
      this.register({
        name,
        cppName: name,
        returnConstraint: "specific",
        returnMatchesFirstParam: false,
        specificReturnType: returns,
        params: params.map(([pName, pType]) =>
          pType.startsWith("ANY")
            ? {
                name: pName,
                constraint: pType as TypeConstraint,
                isByRef: false,
                ownType: true,
              }
            : {
                name: pName,
                constraint: "specific" as const,
                specificType: pType,
                isByRef: false,
              },
        ),
        isVariadic: false,
        isConversion: false,
        category: "time",
      });
    };

    timeFn("ADD_TIME", "TIME", [
      ["IN1", "TIME"],
      ["IN2", "TIME"],
    ]);
    timeFn("SUB_TIME", "TIME", [
      ["IN1", "TIME"],
      ["IN2", "TIME"],
    ]);
    timeFn("ABS_TIME", "TIME", [["IN", "TIME"]]);
    timeFn("MUL_TIME", "TIME", [
      ["IN", "TIME"],
      ["N", "ANY_NUM"],
    ]);
    timeFn("DIV_TIME", "TIME", [
      ["IN", "TIME"],
      ["N", "ANY_NUM"],
    ]);
    timeFn("DIVTIME", "LINT", [
      ["IN1", "TIME"],
      ["IN2", "TIME"],
    ]);

    timeFn("ADD_DATE", "DATE", [
      ["IN", "DATE"],
      ["DAYS", "ANY_INT"],
    ]);
    timeFn("SUB_DATE", "DATE", [
      ["IN", "DATE"],
      ["DAYS", "ANY_INT"],
    ]);
    timeFn("DIFF_DATE", "LINT", [
      ["IN1", "DATE"],
      ["IN2", "DATE"],
    ]);

    timeFn("ADD_DT", "DT", [
      ["IN", "DT"],
      ["NS", "ANY_ELEMENTARY"],
    ]);
    timeFn("SUB_DT", "DT", [
      ["IN", "DT"],
      ["NS", "ANY_ELEMENTARY"],
    ]);
    timeFn("DIFF_DT", "LINT", [
      ["IN1", "DT"],
      ["IN2", "DT"],
    ]);

    timeFn("ADD_TOD", "TOD", [
      ["IN", "TOD"],
      ["NS", "ANY_ELEMENTARY"],
    ]);
    timeFn("SUB_TOD", "TOD", [
      ["IN", "TOD"],
      ["NS", "ANY_ELEMENTARY"],
    ]);
    timeFn("DIFF_TOD", "LINT", [
      ["IN1", "TOD"],
      ["IN2", "TOD"],
    ]);

    timeFn("CONCAT_DATE_TOD", "DT", [
      ["IN1", "DATE"],
      ["IN2", "TOD"],
    ]);
    // IEC 61131-3 Table 36 1a names the inputs DATE and TOD
    this.functions.get("CONCAT_DATE_TOD")!.params[0]!.aliases = ["DATE"];
    this.functions.get("CONCAT_DATE_TOD")!.params[1]!.aliases = ["TOD"];
    timeFn("DATE_OF_DT", "DATE", [["IN", "DT"]]);
    timeFn("TOD_OF_DT", "TOD", [["IN", "DT"]]);
    // IEC 61131-3 Table 35: the typed time functions of both sets of types
    for (const [name, returns, in1, in2] of [
      ["ADD_LTIME", "LTIME", "LTIME", "LTIME"],
      ["SUB_LTIME", "LTIME", "LTIME", "LTIME"],
      ["MUL_LTIME", "LTIME", "LTIME", "ANY_NUM"],
      ["DIV_LTIME", "LTIME", "LTIME", "ANY_NUM"],
      ["ADD_TOD_TIME", "TOD", "TOD", "TIME"],
      ["ADD_LTOD_LTIME", "LTOD", "LTOD", "LTIME"],
      ["ADD_DT_TIME", "DT", "DT", "TIME"],
      ["ADD_LDT_LTIME", "LDT", "LDT", "LTIME"],
      ["SUB_DATE_DATE", "TIME", "DATE", "DATE"],
      ["SUB_LDATE_LDATE", "LTIME", "LDATE", "LDATE"],
      ["SUB_TOD_TIME", "TOD", "TOD", "TIME"],
      ["SUB_LTOD_LTIME", "LTOD", "LTOD", "LTIME"],
      ["SUB_TOD_TOD", "TIME", "TOD", "TOD"],
      ["SUB_LTOD_LTOD", "LTIME", "LTOD", "LTOD"],
      ["SUB_DT_TIME", "DT", "DT", "TIME"],
      ["SUB_LDT_LTIME", "LDT", "LDT", "LTIME"],
      ["SUB_DT_DT", "TIME", "DT", "DT"],
      ["SUB_LDT_LDT", "LTIME", "LDT", "LDT"],
    ] as const) {
      timeFn(name, returns, [
        ["IN1", in1],
        ["IN2", in2],
      ]);
    }
    // IEC 61131-3 Table 36: concatenate and split, and the day of the week
    timeFn("CONCAT_DATE_LTOD", "LDT", [
      ["IN1", "DATE"],
      ["IN2", "LTOD"],
    ]);
    this.functions.get("CONCAT_DATE_LTOD")!.params[0]!.aliases = ["DATE"];
    this.functions.get("CONCAT_DATE_LTOD")!.params[1]!.aliases = ["LTOD"];
    const date = ["YEAR", "MONTH", "DAY"];
    const tod = ["HOUR", "MINUTE", "SECOND", "MILLISECOND"];
    const anyInt = (names: string[]): Array<[string, string]> =>
      names.map((n) => [n, "ANY_INT"]);
    timeFn("CONCAT_DATE", "DATE", anyInt(date));
    timeFn("CONCAT_TOD", "TOD", anyInt(tod));
    timeFn("CONCAT_LTOD", "LTOD", anyInt(tod));
    timeFn("CONCAT_DT", "DT", anyInt([...date, ...tod]));
    timeFn("CONCAT_LDT", "LDT", anyInt([...date, ...tod]));
    const split = (name: string, input: string, outs: string[]): void => {
      this.register({
        name,
        cppName: name,
        returnConstraint: "specific",
        returnMatchesFirstParam: false,
        specificReturnType: "BOOL",
        params: [
          {
            name: "IN",
            constraint: "specific",
            specificType: input,
            isByRef: false,
          },
          ...outs.map((n) => ({
            name: n,
            constraint: "ANY_INT" as const,
            isByRef: true,
            isOutput: true,
          })),
        ],
        isVariadic: false,
        isConversion: false,
        category: "time",
      });
    };
    split("SPLIT_DATE", "DATE", date);
    split("SPLIT_TOD", "TOD", tod);
    split("SPLIT_LTOD", "LTOD", tod);
    split("SPLIT_DT", "DT", [...date, ...tod]);
    split("SPLIT_LDT", "LDT", [...date, ...tod]);
    timeFn("DAY_OF_WEEK", "USINT", [["IN", "DATE"]]);
    this.functions.get("DAY_OF_WEEK")!.cppName = "IEC_DAY_OF_WEEK";
    // IEC 61131-3 Table 37: endianness
    for (const name of [
      "TO_BIG_ENDIAN",
      "TO_LITTLE_ENDIAN",
      "FROM_BIG_ENDIAN",
      "FROM_LITTLE_ENDIAN",
    ]) {
      this.register({
        name,
        cppName: name,
        returnConstraint: "ANY",
        returnMatchesFirstParam: true,
        params: [{ name: "IN", constraint: "ANY", isByRef: false }],
        isVariadic: false,
        isConversion: false,
        category: "conversion",
      });
    }
  }

  // ---------------------------------------------------------------------------
  // System Functions (CODESYS extensions)
  // ---------------------------------------------------------------------------

  private registerSystemFunctions(): void {
    // ADR(variable) -> __XWORD (pointer-width address of variable). Returning
    // the pointer-width type lets a `_TMP : __XWORD := ADR(x)` temp round-trip
    // the address on every target and assign to a typed POINTER TO X.
    this.register({
      name: "ADR",
      cppName: "ADR",
      returnConstraint: "specific",
      returnMatchesFirstParam: false,
      specificReturnType: "__XWORD",
      params: [{ name: "IN", constraint: "ANY", isByRef: true }],
      isVariadic: false,
      isConversion: false,
      category: "system",
    });

    // REF_LINK(variable) -> reference to the variable (CODESYS REF() exposed
    // as a callable block, since the bare REF() is a reserved operator token
    // and cannot be invoked with the graphical EN/IN/ENO call form). Codegen
    // lowers REF_LINK(x) to the runtime REF(x); wire its output to a REF_TO
    // variable to bind it (myref := REF_LINK(target)). Replaces hand-written
    // "link a reference" function blocks.
    this.register({
      name: "REF_LINK",
      cppName: "REF",
      returnConstraint: "specific",
      returnMatchesFirstParam: false,
      specificReturnType: "__XWORD",
      params: [{ name: "IN", constraint: "ANY", isByRef: true }],
      isVariadic: false,
      isConversion: false,
      category: "system",
    });

    // SIZEOF(variable) -> UDINT (size in bytes)
    this.register({
      name: "SIZEOF",
      cppName: "IEC_SIZEOF",
      returnConstraint: "specific",
      returnMatchesFirstParam: false,
      specificReturnType: "UDINT",
      params: [{ name: "IN", constraint: "ANY", isByRef: false }],
      isVariadic: false,
      isConversion: false,
      category: "system",
    });

    // __VARINFO(variable) -> __SYSTEM.VAR_INFO (CODESYS variable information).
    // Like ADR and SIZEOF it takes the variable itself, not a read of it: the
    // answer is about the storage, so codegen needs the operand to name it.
    this.register({
      name: "__VARINFO",
      cppName: "__VARINFO",
      returnConstraint: "specific",
      returnMatchesFirstParam: false,
      specificReturnType: "__SYSTEM.VAR_INFO",
      params: [{ name: "IN", constraint: "ANY", isByRef: true }],
      isVariadic: false,
      isConversion: false,
      category: "system",
    });

    // MEMCPY(dest, src, n) -> ULINT (CODESYS memcpy)
    this.register({
      name: "MEMCPY",
      cppName: "MEMCPY",
      returnConstraint: "specific",
      returnMatchesFirstParam: false,
      specificReturnType: "ULINT",
      params: [
        { name: "DEST", constraint: "ANY", isByRef: false },
        { name: "SRC", constraint: "ANY", isByRef: false },
        { name: "N", constraint: "ANY_INT", isByRef: false },
      ],
      isVariadic: false,
      isConversion: false,
      category: "system",
    });

    // LOWER_BOUND(arr, dim) -> DINT (lower bound of array dimension)
    this.register({
      name: "LOWER_BOUND",
      cppName: "LOWER_BOUND",
      returnConstraint: "specific",
      returnMatchesFirstParam: false,
      specificReturnType: "DINT",
      params: [
        { name: "ARR", constraint: "ANY", isByRef: true },
        { name: "DIM", constraint: "ANY_INT", isByRef: false },
      ],
      isVariadic: false,
      isConversion: false,
      category: "system",
    });

    // UPPER_BOUND(arr, dim) -> DINT (upper bound of array dimension)
    this.register({
      name: "UPPER_BOUND",
      cppName: "UPPER_BOUND",
      returnConstraint: "specific",
      returnMatchesFirstParam: false,
      specificReturnType: "DINT",
      params: [
        { name: "ARR", constraint: "ANY", isByRef: true },
        { name: "DIM", constraint: "ANY_INT", isByRef: false },
      ],
      isVariadic: false,
      isConversion: false,
      category: "system",
    });
  }
}
