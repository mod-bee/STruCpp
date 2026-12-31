// The `modbee` C++ writer (README.md here; modbee-plc LEAN-RUNTIME-DESIGN.md 6.1): plain values and structs, free
// functions taking `plc::Ctx&`, the data image in `ctx.ram`, ModBee's results where C++ leaves them undefined.
import { withConstants } from "../../semantic/method-instance-vars.js";
import { CONST_COPY, flatAt, splitConst } from "./const-init.js";
import { Instances } from "./instances.js";
import { Rules, type RuleError } from "./rules.js";
import type {
  AccessPathStep,
  Argument,
  ArrayLiteralExpression,
  CaseStatement,
  CompilationUnit,
  Expression,
  TryStatement,
  ForStatement,
  FunctionBlockDeclaration,
  FunctionCallExpression,
  FunctionDeclaration,
  IECType,
  InterfaceDeclaration,
  MethodCallExpression,
  MethodDeclaration,
  ProgramConnection,
  PropertyDeclaration,
  LiteralExpression,
  ProgramDeclaration,
  Statement,
  StructDefinition,
  StructInitializerExpression,
  TypeDeclaration,
  TypeReference,
  VarAccessEntry,
  VarBlock,
  VarDeclaration,
  NewExpression,
  VariableExpression,
} from "../../frontend/ast.js";
import type {
  ProjectModel,
  TaskedBlock,
  TaskDecl,
} from "../../project-model.js";
import type { ModbeeCppLibrary, SourceSpan } from "../../types.js";
import { translateIECString } from "../codegen-utils.js";
import { hasAttribute } from "../../frontend/ast.js";
import { walkAST } from "../../ast-utils.js";
import { characterCount } from "../../semantic/type-checker.js";
import {
  FB_EXIT,
  FB_INIT,
  FB_INIT_SYSTEM_INPUTS,
  FB_REINIT,
  ownMethod,
} from "../../semantic/fb-lifecycle.js";

/** What the runtime calls for the instances as a program goes and as an online change is made (writeHook). */
type Hook = "exit" | "reinit";
const HOOKS: Hook[] = ["exit", "reinit"];
const HOOK_METHOD: Record<Hook, string> = { exit: FB_EXIT, reinit: FB_REINIT };

// ---------------------------------------------------------------------------------------------------------- types

/** An integer literal's exact value: its type prefix (LWORD#), sign, base (16#, 8#, 2#) and underscores read. */
function intLiteral(e: LiteralExpression): bigint {
  const r = e.rawValue
    .toUpperCase()
    .replace(/_/g, "")
    .replace(/^[A-Z]+#/, "");
  const m = /^([-+]?)(?:(2|8|16)#)?([0-9A-F]+)$/.exec(r);
  if (!m) return BigInt(String(e.value));
  const prefix =
    m[2] === "16" ? "0x" : m[2] === "8" ? "0o" : m[2] === "2" ? "0b" : "";
  const v = BigInt(prefix + m[3]);
  return m[1] === "-" ? -v : v;
}

/**
 * The characters of a quoted string literal ('...' or "..."), escapes read (IEC 61131-3 Tables 6 and 7): a STRING's as
 * Windows-1252 bytes, a WSTRING's as UTF-16 code units.
 */
function iecChars(raw: string, wide: boolean): number[] {
  const body = raw.replace(/^[A-Z_]+#/i, "").slice(1, -1);
  const out: number[] = [];
  const cp1252 = [
    0x20ac, 0, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030,
    0x0160, 0x2039, 0x0152, 0, 0x017d, 0, 0, 0x2018, 0x2019, 0x201c, 0x201d,
    0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, 0, 0x017e,
    0x0178,
  ];
  const put = (c: number) => {
    if (wide) {
      if (c > 0xffff) {
        c -= 0x10000;
        out.push(0xd800 + (c >> 10), 0xdc00 + (c & 0x3ff));
      } else out.push(c);
      return;
    }
    if (c < 0x80 || (c >= 0xa0 && c <= 0xff)) {
      out.push(c);
      return;
    }
    const k = cp1252.indexOf(c);
    out.push(k >= 0 ? 0x80 + k : 0x3f);
  };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!;
    if (ch === "$" && i + 1 < body.length) {
      const n = body[i + 1]!;
      const esc: Record<string, number> = {
        $: 0x24,
        "'": 0x27,
        '"': 0x22,
        L: 10,
        N: 10,
        P: 12,
        R: 13,
        T: 9,
      };
      if (esc[n.toUpperCase()] !== undefined) {
        out.push(esc[n.toUpperCase()]!);
        i++;
        continue;
      }
      const k = wide ? 4 : 2,
        hex = body.slice(i + 1, i + 1 + k);
      if (new RegExp(`^[0-9A-Fa-f]{${k}}$`).test(hex)) {
        out.push(parseInt(hex, 16));
        i += k;
        continue;
      }
    }
    if (!wide && ch === "'" && body[i + 1] === "'") {
      out.push(0x27);
      i++;
      continue;
    }
    const cp = body.codePointAt(i)!;
    if (cp > 0xffff) i++;
    put(cp);
  }
  return out;
}

// ---- time and date literals, as ModBee's lexer reads them (modbee-plc ide/src/core/lexer.ts: TEMPORAL_PREFIX,
// parseTimeLiteral, parseDateLiteral; LDATE in the parser)
const TEMPORAL_PREFIX: Record<string, "TIME" | "DATE" | "TOD" | "DT"> = {
  T: "TIME",
  TIME: "TIME",
  LT: "TIME",
  LTIME: "TIME",
  D: "DATE",
  DATE: "DATE",
  LD: "DATE",
  LDATE: "DATE",
  TOD: "TOD",
  TIME_OF_DAY: "TOD",
  LTOD: "TOD",
  LTIME_OF_DAY: "TOD",
  DT: "DT",
  DATE_AND_TIME: "DT",
  LDT: "DT",
  LDATE_AND_TIME: "DT",
};
const UNIT_NS: Record<string, bigint> = {
  d: 86400000000000n,
  h: 3600000000000n,
  m: 60000000000n,
  s: 1000000000n,
  ms: 1000000n,
  us: 1000n,
  ns: 1n,
};
/** Decimal text times a whole number of nanoseconds, exact, truncated. */
const scaled = (text: string, unit: bigint) => {
  const [whole, frac = ""] = text.split(".");
  return (
    BigInt(whole || "0") * unit +
    (frac ? (BigInt(frac) * unit) / 10n ** BigInt(frac.length) : 0n)
  );
};
/** A time or date literal's type and value: TIME and TOD, DT, LDATE in nanoseconds, DATE in days. */
function temporalLiteral(
  raw: string,
): { type: string; value: bigint } | undefined {
  const m = /^([A-Za-z_]+)#(.*)$/.exec(raw.trim());
  const kind = m && TEMPORAL_PREFIX[m[1]!.toUpperCase()];
  if (!m || !kind) return undefined;
  const body = m[2]!;
  if (kind === "TIME") {
    const t = /^([+-]?)((?:\d+(?:\.\d+)?(?:ms|us|ns|d|h|m|s))+)$/.exec(
      body.toLowerCase().replace(/_/g, ""),
    );
    if (!t) return undefined;
    let total = 0n;
    for (const [, value, unit] of t[2]!.matchAll(
      /(\d+(?:\.\d+)?)(ms|us|ns|d|h|m|s)/g,
    ))
      total += scaled(value!, UNIT_NS[unit!]!);
    return { type: "TIME", value: t[1] === "-" ? -total : total };
  }
  const date = "(\\d{1,4})-(\\d{1,2})-(\\d{1,2})",
    time = "(\\d{1,2}):(\\d{1,2})(?::(\\d{1,2}(?:\\.\\d+)?))?";
  const d = new RegExp(
    `^${kind === "DATE" ? date : kind === "TOD" ? `()()()${time}` : `${date}-${time}`}$`,
  ).exec(body.replace(/_/g, ""));
  if (!d) return undefined;
  let days = 0n;
  if (kind !== "TOD") {
    const ms = Date.UTC(+d[1]!, +d[2]! - 1, +d[3]!);
    days = BigInt(ms / 86400000);
    if (kind === "DATE") {
      const long = /^(LD|LDATE)$/i.test(m[1]!);
      return long
        ? { type: "LDATE", value: days * UNIT_NS.d! }
        : { type: "DATE", value: days };
    }
  }
  return {
    type: kind,
    value:
      days * UNIT_NS.d! +
      BigInt(d[4]!) * UNIT_NS.h! +
      BigInt(d[5]!) * UNIT_NS.m! +
      scaled(d[6] ?? "0", UNIT_NS.s!),
  };
}

/** An elementary type: its C++ type, size, whether signed, whether floating. */
interface Elem {
  cpp: string;
  size: number;
  signed: boolean;
  float: boolean;
  bits: boolean;
}
const E = (
  cpp: string,
  size: number,
  signed: boolean,
  float = false,
  bits = false,
): Elem => ({ cpp, size, signed, float, bits });
const ELEM: Record<string, Elem> = {
  BOOL: E("uint8_t", 1, false),
  SINT: E("int8_t", 1, true),
  INT: E("int16_t", 2, true),
  DINT: E("int32_t", 4, true),
  LINT: E("int64_t", 8, true),
  USINT: E("uint8_t", 1, false),
  UINT: E("uint16_t", 2, false),
  UDINT: E("uint32_t", 4, false),
  ULINT: E("uint64_t", 8, false),
  BYTE: E("uint8_t", 1, false, false, true),
  WORD: E("uint16_t", 2, false, false, true),
  DWORD: E("uint32_t", 4, false, false, true),
  LWORD: E("uint64_t", 8, false, false, true),
  REAL: E("float", 4, true, true),
  LREAL: E("double", 8, true, true),
  TIME: E("int64_t", 8, true),
  LTIME: E("int64_t", 8, true),
  DATE: E("int64_t", 8, true),
  LDATE: E("int64_t", 8, true),
  TOD: E("int64_t", 8, true),
  TIME_OF_DAY: E("int64_t", 8, true),
  LTOD: E("int64_t", 8, true),
  LTIME_OF_DAY: E("int64_t", 8, true),
  DT: E("int64_t", 8, true),
  DATE_AND_TIME: E("int64_t", 8, true),
  LDT: E("int64_t", 8, true),
  LDATE_AND_TIME: E("int64_t", 8, true),
  CHAR: E("uint8_t", 1, false),
  WCHAR: E("uint16_t", 2, false),
};
/** The name the leaf table and the harness use for an elementary type. */
const LEAF_NAME: Record<string, string> = {
  TIME_OF_DAY: "TOD",
  DATE_AND_TIME: "DT",
  LTIME: "TIME",
  LTOD: "TOD",
  LTIME_OF_DAY: "TOD",
  LDT: "DT",
  LDATE_AND_TIME: "DT",
};

/** The STruC++ runtime's IEC_<TYPE> a C++ block's variable of an elementary type is (modbee_blocks.h). */
const COMPAT_ELEM = new Set([
  "BOOL",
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
  "REAL",
  "LREAL",
  "TIME",
  "DATE",
  "TOD",
  "DT",
]);
/** Macros of Arduino and of chip SDKs that would hide names of C++ blocks' code (ModBee's earlier binding's list). */
const CPP_BLOCK_MACROS = [
  "min",
  "max",
  "abs",
  "round",
  "MIN",
  "MAX",
  "CONCAT",
  "PA",
  "PB",
  "PC",
  "PD",
  "PE",
  "PF",
  "PG",
  "PH",
  "PJ",
  "PK",
  "PL",
  "PM",
  "PN",
  "PP",
  "PQ",
  "PR",
  "PS",
  "PT",
];

/** What the writer knows of a type, resolved from a TypeReference. */
export type T =
  | { k: "elem"; name: string; e: Elem }
  | { k: "string"; n: number; wide: boolean }
  | { k: "array"; dims: { lo: number; hi: number }[]; of: T }
  | { k: "struct"; name: string }
  | { k: "enum"; name: string; base: string }
  | { k: "fb"; name: string }
  | { k: "iface"; name: string }
  /** ARRAY[*, ...] OF of: a view of the array a call gives (plc::Open). */
  | { k: "open"; dims: number; of: T }
  /** REF_TO, or with auto CODESYS's REFERENCE TO: followed wherever it is used, bound by REF= or a call. */
  | { k: "ref"; to: T; auto?: true; ptr?: true }
  /** CODESYS's ANY (__SYSTEM.AnyType): the value's address and its descriptor (plc::Any). */
  | { k: "any" };

const elemT = (name: string): T => ({ k: "elem", name, e: ELEM[name]! });
/** __SYSTEM.TYPE_CLASS, the class word of an ANY's descriptor (ModBee's native.ts TYPE_CLASS). */
const TYPE_CLASS: Record<string, number> = {
  BOOL: 0,
  BYTE: 2,
  WORD: 3,
  DWORD: 4,
  LWORD: 5,
  SINT: 6,
  INT: 7,
  DINT: 8,
  LINT: 9,
  USINT: 10,
  UINT: 11,
  UDINT: 12,
  ULINT: 13,
  REAL: 14,
  LREAL: 15,
  STRING: 16,
  WSTRING: 17,
  TIME: 18,
  DATE: 19,
  DT: 20,
  TOD: 21,
  POINTER: 22,
  REFERENCE: 23,
  ENUM: 25,
  ARRAY: 26,
  USERDEF: 28,
  NONE: 29,
};
/** __SYSTEM.TYPE_CLASS's members by value (CODESYS's numbering; ModBee's declare.ts SYSTEM_TYPE_CLASS). */
const SYSTEM_TYPE_CLASS = [
  "TYPE_BOOL",
  "TYPE_BIT",
  "TYPE_BYTE",
  "TYPE_WORD",
  "TYPE_DWORD",
  "TYPE_LWORD",
  "TYPE_SINT",
  "TYPE_INT",
  "TYPE_DINT",
  "TYPE_LINT",
  "TYPE_USINT",
  "TYPE_UINT",
  "TYPE_UDINT",
  "TYPE_ULINT",
  "TYPE_REAL",
  "TYPE_LREAL",
  "TYPE_STRING",
  "TYPE_WSTRING",
  "TYPE_TIME",
  "TYPE_DATE",
  "TYPE_DATEANDTIME",
  "TYPE_TIMEOFDAY",
  "TYPE_POINTER",
  "TYPE_REFERENCE",
  "TYPE_SUBRANGE",
  "TYPE_ENUM",
  "TYPE_ARRAY",
  "TYPE_PARAMS",
  "TYPE_USERDEF",
  "TYPE_NONE",
  "TYPE_ANY",
  "TYPE_ANYBIT",
  "TYPE_ANYDATE",
  "TYPE_ANYINT",
  "TYPE_ANYNUM",
  "TYPE_ANYREAL",
  "TYPE_LAZY",
  "TYPE_LTIME",
  "TYPE_BITCONST",
];
const innermost = (t: T): T => (t.k === "array" ? innermost(t.of) : t);
const PTR_WIDE: Record<string, string> = {
  __XWORD: "ULINT",
  __UXINT: "ULINT",
  __XINT: "LINT",
};

// ---- ModBee's typing rules for expressions, the same as the IDE's bytecode writer has them (modbee-plc
// ide/src/core/codegen.ts: typeOf, unify, wider, workType, literalType, constantBits), so both give the same values.

/** A type, and whether it is an untyped literal's (which takes the type of the other side or of where it goes). */
type Lit = "int" | "real" | "default";
interface Typed {
  t: T;
  lit?: Lit;
}
/** The bytecode's name of a time or date type. */
const CANON: Record<string, string> = {
  LTIME: "TIME",
  TIME_OF_DAY: "TOD",
  LTOD: "TOD",
  LTIME_OF_DAY: "TOD",
  DATE_AND_TIME: "DT",
  LDT: "DT",
  LDATE_AND_TIME: "DT",
};
const canon = (t: T): string =>
  t.k === "elem" ? (CANON[t.name] ?? t.name) : t.k === "enum" ? t.base : "";
const RANK = [
  "SINT",
  "USINT",
  "BYTE",
  "INT",
  "UINT",
  "WORD",
  "DINT",
  "UDINT",
  "DWORD",
  "LINT",
  "ULINT",
  "LWORD",
  "DATE",
  "TOD",
  "DT",
  "TIME",
];
const isFloatT = (t: T): boolean => t.k === "elem" && t.e.float;
const isBoolT = (t: T): boolean => t.k === "elem" && t.name === "BOOL";
const isIntT = (t: T): boolean =>
  (t.k === "elem" && !t.e.float && t.name !== "BOOL") || t.k === "enum";
const isTemporalT = (t: T): boolean =>
  ["TIME", "DATE", "LDATE", "TOD", "DT"].includes(canon(t));
const sizeT = (t: T): number =>
  t.k === "elem" ? t.e.size : t.k === "enum" ? (ELEM[t.base]?.size ?? 2) : 0;
const signedT = (t: T): boolean =>
  t.k === "elem"
    ? t.e.signed
    : t.k === "enum"
      ? (ELEM[t.base]?.signed ?? true)
      : false;
/** An untyped integer literal: a DINT, or the smallest of LINT and ULINT that holds it. */
const literalType = (v: bigint): T =>
  elemT(
    v <= 0x7fffffffn ? "DINT" : v <= 0x7fffffffffffffffn ? "LINT" : "ULINT",
  );
/** The wider of two integer types (by size, then signed-unsigned rank); a non-integer side wins as it is. */
function wider(x: T, y: T): T {
  if (!isIntT(x) || !isIntT(y)) return x.k === "elem" && !isIntT(x) ? x : y;
  if (sizeT(x) !== sizeT(y)) return sizeT(x) > sizeT(y) ? x : y;
  return RANK.indexOf(canon(x)) > RANK.indexOf(canon(y)) ? x : y;
}
/**
 * The type arithmetic and comparison are worked in (CODESYS, SA0066: intermediate results are not cut): an integer
 * narrower than 32 bits as DINT, a 32-bit signed one with an unsigned one as LINT; cut to its type when stored.
 */
function workType(t: T, a: T, b: T): T {
  if (!isIntT(t) || isTemporalT(t)) return t;
  if (sizeT(t) < 4) return elemT("DINT");
  if (sizeT(t) > 4) return t;
  const signed = (x: T) =>
    isIntT(x) && !isTemporalT(x) ? signedT(x) : undefined;
  const sa = signed(a),
    sb = signed(b);
  return sa !== undefined && sb !== undefined && sa !== sb ? elemT("LINT") : t;
}
/** Two operands' type: a literal takes the other side's (unless it does not fit a 32-bit one), else the wider. */
function unify(a: Typed, b: Typed): Typed {
  if (a.lit === "default") return b;
  if (b.lit === "default") return a;
  if (a.lit && b.lit)
    return a.lit === "real" || b.lit === "real"
      ? { t: elemT("LREAL"), lit: "real" }
      : { t: wider(a.t, b.t), lit: "int" };
  const big = (x: Typed) => x.lit === "int" && canon(x.t) !== "DINT";
  const fitsOther = (lit: Typed, other: T) =>
    other.k === "elem" || other.k === "enum"
      ? !(big(lit) && isIntT(other) && !isTemporalT(other) && sizeT(other) < 8)
      : false;
  // an integer variable has no say in REAL or LREAL: `way - d * 0.1` is an LREAL's, `r - d * 0.1` a REAL's
  if (a.lit === "real" || b.lit === "real") {
    const t = a.lit === "real" ? b.t : a.t;
    return isFloatT(t) ? { t } : { t: elemT("LREAL"), lit: "real" };
  }
  if (a.lit === "int" && fitsOther(a, b.t)) return { t: b.t };
  if (b.lit === "int" && fitsOther(b, a.t)) return { t: a.t };
  if (a.lit === "int" || b.lit === "int") return { t: wider(a.t, b.t) };
  const x = a.t,
    y = b.t;
  if (canon(x) === canon(y) && x.k === y.k) return { t: x };
  if (isFloatT(x) || isFloatT(y))
    return {
      t: elemT(canon(x) === "LREAL" || canon(y) === "LREAL" ? "LREAL" : "REAL"),
    };
  if (isBoolT(x) || isBoolT(y)) return { t: isBoolT(x) ? y : x };
  if (canon(x) === "TIME" || canon(y) === "TIME") return { t: elemT("TIME") };
  if (sizeT(x) !== sizeT(y)) return { t: sizeT(x) > sizeT(y) ? x : y };
  return { t: RANK.indexOf(canon(x)) > RANK.indexOf(canon(y)) ? x : y };
}
/** The type of + - * / MOD with a time or date operand (IEC 61131-3 Table 30, 35), else undefined (the bytecode's). */
function temporalResult(op: string, a: T, b: T): T | undefined {
  const x = canon(a),
    y = canon(b),
    is = (l: string, r: string) => x === l && y === r;
  if ((op === "+" || op === "-") && y === "TIME" && isTemporalT(a)) return a;
  if (op === "+" && x === "TIME" && isTemporalT(b)) return b;
  if (
    op === "-" &&
    (is("DATE", "DATE") ||
      is("LDATE", "LDATE") ||
      is("TOD", "TOD") ||
      is("DT", "DT"))
  )
    return elemT("TIME");
  if (op === "MOD" && is("TIME", "TIME")) return a;
  const num = (t: T) => (isIntT(t) && !isTemporalT(t)) || isFloatT(t);
  if ((op === "*" || op === "/") && x === "TIME" && num(b)) return a;
  if (op === "*" && y === "TIME" && num(a)) return b;
  return undefined;
}
/** One time or date type to another (the bytecode's temporalStep): a DATE is days, the others nanoseconds. */
function temporalStep(v: string, from: string, to: string): string {
  const dated = (n: string) => n === "DT" || n === "LDATE";
  if (from === "DATE" && (to === "LDATE" || to === "DT"))
    return `(int64_t)(${v} * plc::str::kNsDay)`;
  if (to === "DATE" && dated(from))
    return `plc::floordiv(${v}, plc::str::kNsDay)`;
  if (to === "LDATE" && from === "DT")
    return `(${v} - plc::floormod(${v}, plc::str::kNsDay))`;
  if (to === "TOD" && dated(from))
    return `plc::floormod(${v}, plc::str::kNsDay)`;
  return v;
}

/** Time functions of the standard that are operators here (the bytecode's TEMPORAL_FNS). */
const TEMPORAL_FNS: Record<string, string> = {
  ADD_TIME: "+",
  ADD_TOD: "+",
  ADD_TOD_TIME: "+",
  ADD_DT: "+",
  ADD_DT_TIME: "+",
  SUB_TIME: "-",
  SUB_TOD: "-",
  SUB_TOD_TIME: "-",
  SUB_TOD_TOD: "-",
  SUB_DT: "-",
  SUB_DT_TIME: "-",
  SUB_DT_DT: "-",
  SUB_DATE_DATE: "-",
  DIFF_DATE: "-",
  DIFF_DT: "-",
  DIFF_TOD: "-",
  MUL_TIME: "*",
  MULTIME: "*",
  DIV_TIME: "/",
  DIVTIME: "/",
  ADD_LTIME: "+",
  SUB_LTIME: "-",
  MUL_LTIME: "*",
  DIV_LTIME: "/",
  ADD_LTOD_LTIME: "+",
  ADD_LDT_LTIME: "+",
  SUB_LDATE_LDATE: "-",
  SUB_LTOD_LTIME: "-",
  SUB_LTOD_LTOD: "-",
  SUB_LDT_LTIME: "-",
  SUB_LDT_LDT: "-",
};
/** IEC 61131-3 Table 36: the parts a date and a time of day are made of and split into. */
const DATE_PARTS = ["YEAR", "MONTH", "DAY"],
  TOD_PARTS = ["HOUR", "MINUTE", "SECOND", "MILLISECOND"];
const CONCAT_FNS: Record<
  string,
  { parts: string[]; to: "DATE" | "TOD" | "DT" }
> = {
  CONCAT_DATE: { parts: DATE_PARTS, to: "DATE" },
  CONCAT_TOD: { parts: TOD_PARTS, to: "TOD" },
  CONCAT_LTOD: { parts: TOD_PARTS, to: "TOD" },
  CONCAT_DT: { parts: [...DATE_PARTS, ...TOD_PARTS], to: "DT" },
  CONCAT_LDT: { parts: [...DATE_PARTS, ...TOD_PARTS], to: "DT" },
};
const SPLIT_FNS: Record<
  string,
  { from: "DATE" | "TOD" | "DT"; parts: string[] }
> = {
  SPLIT_DATE: { from: "DATE", parts: DATE_PARTS },
  SPLIT_TOD: { from: "TOD", parts: TOD_PARTS },
  SPLIT_LTOD: { from: "TOD", parts: TOD_PARTS },
  SPLIT_DT: { from: "DT", parts: [...DATE_PARTS, ...TOD_PARTS] },
  SPLIT_LDT: { from: "DT", parts: [...DATE_PARTS, ...TOD_PARTS] },
};
const ENDIAN_FNS = [
  "TO_BIG_ENDIAN",
  "TO_LITTLE_ENDIAN",
  "FROM_BIG_ENDIAN",
  "FROM_LITTLE_ENDIAN",
];
/** Standard functions with typed forms, <name>_<type> (IEC 61131-3 Table 21 2a): ADD_INT, SQRT_REAL, GT_DINT, SEL_WORD. */
const TYPED_BASES = new Set([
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
/** The input of a typed function that keeps its own type, and its place: the selector of SEL and MUX, the count of a shift. */
const KEEP_INPUT: Record<string, [string, number]> = {
  SEL: ["G", 0],
  MUX: ["K", 0],
  SHL: ["N", 1],
  SHR: ["N", 1],
  ROL: ["N", 1],
  ROR: ["N", 1],
};
const INT_NAMES = [
  "SINT",
  "INT",
  "DINT",
  "LINT",
  "USINT",
  "UINT",
  "UDINT",
  "ULINT",
];
const BCD_NAMES = ["BYTE", "WORD", "DWORD", "LWORD"];
/** BCD into an integer and back (the bytecode's bcdFn): IEC 61131-3 Table 22 3 and 4, and CODESYS Util's forms. */
function bcdFn(
  n: string,
): { decode: boolean; from: string | undefined; to: string } | undefined {
  let m = /^(?:(\w+)_)?BCD_TO_(\w+)$/.exec(n);
  if (m && (!m[1] || BCD_NAMES.includes(m[1]))) {
    if (INT_NAMES.includes(m[2]!))
      return { decode: true, from: m[1], to: m[2]! };
    if (!m[1] && ["BYTE", "WORD", "DWORD"].includes(m[2]!))
      return { decode: true, from: m[2], to: m[2]! };
  }
  m = /^(?:(\w+)_)?TO_BCD_(\w+)$/.exec(n);
  if (m && BCD_NAMES.includes(m[2]!) && (!m[1] || INT_NAMES.includes(m[1])))
    return { decode: false, from: m[1], to: m[2]! };
  m = /^(INT|BYTE|WORD|DWORD)_TO_BCD$/.exec(n);
  if (m)
    return { decode: false, from: m[1], to: m[1] === "INT" ? "BYTE" : m[1]! };
  return undefined;
}
/** Durations as a number of units, and back (TIME_TO_MS, TIME_FROM_S). */
const UNIT_FNS: Record<string, bigint> = {
  NS: 1n,
  US: 1000n,
  MS: 1000000n,
  S: 1000000000n,
  M: 60000000000n,
  H: 3600000000000n,
  D: 86400000000000n,
};
const unitFn = (name: string) => {
  const m = /^TIME_(TO|FROM)_(NS|US|MS|S|M|H|D)$/.exec(name);
  return m && { to: m[1] === "TO", ns: UNIT_FNS[m[2]!]!, real: m[2] === "S" };
};
/** An expression converted as an assignment converts it (the bytecode's `as`). */
interface AsExpression {
  kind: "__As";
  expr: Expression;
  type: string;
}
const asE = (x: Expression, type: string): Expression =>
  ({ kind: "__As", expr: x, type }) as unknown as Expression;

/** A shift's or rotation's untyped literal input: the smallest bit string that holds it (CODESYS). */
function constantBits(e: Expression): T | undefined {
  if (e.kind !== "LiteralExpression" || e.literalType !== "INT" || e.typePrefix)
    return undefined;
  const v = intLiteral(e);
  if (v < 0n) return undefined;
  return elemT(
    v <= 0xffn
      ? "BYTE"
      : v <= 0xffffn
        ? "WORD"
        : v <= 0xffffffffn
          ? "DWORD"
          : "LWORD",
  );
}
/** Functions that return one of their arguments: untyped literals stay untyped. */
const CMP = ["=", "<>", "<", ">", "<=", ">="];
/** ModBee's own functions (the IDE declares them to the front end, without a body): firmware services (design 7.1). */
const MODBEE_FNS = new Set(["TIME_MS", "FIRST_SCAN", "SOE_LOG"]);
/** Whether TO_BIG_ENDIAN turns a value around: integers, BCD, floats, WCHAR and TIME of two bytes or more. */
const turnsAround = (t: T): boolean => {
  if (t.k !== "elem") return false;
  const n = canon(t);
  return (
    t.e.size >= 2 &&
    (INT_NAMES.includes(n) ||
      BCD_NAMES.includes(n) ||
      isFloatT(t) ||
      n === "WCHAR" ||
      n === "TIME")
  );
};
const OPERATORS: Record<string, string> = {
  ADD: "+",
  MUL: "*",
  AND: "AND",
  OR: "OR",
  XOR: "XOR",
  SUB: "-",
  DIV: "/",
  MOD: "MOD",
  GT: ">",
  GE: ">=",
  EQ: "=",
  LE: "<=",
  LT: "<",
  NE: "<>",
};
/** CODESYS's AND and OR whose right side is evaluated only when the left does not decide. */
const SHORT_CIRCUIT: Record<string, string> = {
  AND_THEN: "&&",
  OR_ELSE: "||",
};
const SELECT_FNS = ["ABS", "NEG", "MOVE", "MIN", "MAX", "LIMIT", "SEL", "MUX"];

/** A place a value is read from or written to: a C++ lvalue, a bit of the image, or bytes of the image. */
type Place =
  /** `set`: a property of a STRING, structure or array type; `cpp` is the copy its GET gives. `dyn`: an instance that
   *  may be of a type derived from its own (THIS, a VAR_IN_OUT, what a reference names). */
  | {
      k: "lv";
      cpp: string;
      t: T;
      set?: (v: string) => string;
      dyn?: boolean;
    }
  | { k: "bit"; at: string; bit: number; t: T }
  | { k: "mem"; at: string; t: T }
  /** A partial access (IEC 61131-3 Table 17): `width` bits of `of` from bit `shift`. */
  | { k: "part"; of: Place; shift: number; width: number; t: T }
  /** Bytes at a pointer (a member of a structure with relative locations): `ptr` a uint8_t*; `bit` one bit of it. */
  | { k: "raw"; ptr: string; bit?: number; t: T }
  /** A property: read through its GET, written through its SET. */
  | { k: "prop"; get: string; set: (v: string) => string; t: T };

/** A leaf of the image: its path, type, place; RETAIN: kept across a restart and a download, by path, type and size
 *  (IEC 61131-3 6.5.6; the bytecode's retainEntries). */
/** An array among the leaves: its elements' leaves are this.leaves[start..end), the first element's first. */
interface ArrayRun {
  start: number;
  end: number;
  path: string;
  dims: [number, number][];
  /** its first element in the image, as a member path */
  first: string;
}
export interface ModbeeLeaf {
  path: string;
  type: string;
  access: string;
  retain?: true;
  /** a STRING's length */ len?: number;
}
/** A task as the controller's scheduler takes it (IEC 61131-3 6.8.2). */
export interface ModbeeTask {
  name: string;
  /** its C++ function: `void fn(plc::Ctx&)` */
  fn: string;
  /** cyclic: on its interval; event: on each rising edge of its SINGLE and, with an interval, on it while SINGLE is
   *  FALSE (6.8.2 a, b); freewheeling: again as soon as it ends, below every other task (6.8.2 d). */
  kind: "cyclic" | "event" | "freewheeling";
  /** µs; 0: none (an event task without INTERVAL, a freewheeling task) */
  intervalUs: number;
  /** 0 is the highest; without PRIORITY its place in the list, a freewheeling task 255 */
  priority: number;
  /** an event task's `uint8_t fn(plc::Ctx&)` giving its SINGLE now (none: never released by an edge) */
  event?: string;
  /** {CORE := n}, {STACK := n}, {STOP_ON_STUCK := b}, {RESTART_ON_FAULT := s} */
  core?: number;
  stack?: number;
  stopOnStuck?: boolean;
  restartOnFault?: number;
}
export interface ModbeeOutput {
  header: string;
  /** One unit per POU (its body, initialisation, methods and properties), then `CONFIG` (image_init and the tasks)
   *  and `LAYOUT` (the leaf table): each a .cpp that includes the header (design 6.1). */
  units: { name: string; source: string }[];
  /** The link table's symbols, by slot (design 4.3): slot 0 `plc_no_method`, then every entry point, then a row per
   *  type number of the methods of its instances' type (`ctx.link[ctx.vt[type] + method]`). */
  link: string[];
  /** By type number: vt[0] the number of type numbers + 1, vt[t] the first slot of type t's row, vt[n] the end. */
  vt: number[];
  /** The fault sites, by number (the low 24 bits of a fault's site): POU and source line. */
  sites: { pou: string; line: number }[];
  /** The names `layoutTable` records refer to, by index. */
  layoutNames: string[];
  /** The function blocks of the layout table whose instances carry a type number (TYPE__): those that take part in
   *  inheritance or implement an interface. */
  typed: string[];
  /** The type number of each of them, which its instances hold: where another one changes it, they are to have theirs. */
  typeNumbers: Record<string, number>;
  /** `plc_link` and `plc_vt` as C++, for a build that links every unit at once (the harness, the simulator). */
  linkSource: string;
  /** Every elementary or STRING variable the IDE shows: its path as ModBee names it and its place in the image. */
  leaves: ModbeeLeaf[];
  /** The tasks, in order (each resource's in its order; the programs without WITH last, as FREEWHEELING). */
  tasks: ModbeeTask[];
  /** Warnings: a recursion with no {attribute 'estimated-stack-usage'} (CODESYS C0298). */
  warnings: RuleError[];
  /** The recursions: their bodies (entry symbols) and each task's room, in calls of them (plc::Level). */
  recursion: { bodies: string[]; tasks: Record<string, number> };
  /** What the most stack a task needs is worked out from, with the compiler's frame of each function: the entry points
   *  each one calls (a call by an instance's type: every implementation it may be), and the recursions, each with the
   *  trips round it that `tasks` above gives room for. */
  stack: {
    calls: Record<string, string[]>;
    groups: { bodies: string[]; trips: number }[];
  };
  /** Each library's C++ blocks (CompileOptions.modbeeCppBlocks): the unit of their empty bodies and methods (the
   *  simulator's), and the C++ a controller compiles in its place, which needs modbee_layout.h: `#define
   *  MBL__TYPE__MEMBER offset` and `MBL__TYPE size` of each of `types`, from the program's layout table. */
  cppBlocks: {
    library: string;
    unit: string;
    source: string;
    types: string[];
    /** the link table's symbols the source defines (each block's body and methods) */
    entries: string[];
  }[];
  /** The memory of __NEW: its bytes in the image (Image::HEAP__), and the blocks and types of the program that are made
   *  in it. What is there is not in the layout: an online change that moves the data, or one that lays out such a type
   *  otherwise, is not possible. */
  dynamic?: { bytes: number; types: string[] };
  /** What the writer refuses ("modbee writer: ...": what it cannot write yet), where it was writing then. */
  errors: { message: string; line: number; file?: string }[];
  /** The rules the program breaks (rules.ts), each where it is broken: nothing is written then. */
  ruleErrors: RuleError[];
}

class Unsupported extends Error {}
/** A program ModBee refuses, as its bytecode compiler does. */
class Refused extends Error {}
/** IEC 61131-3 Primary_Expr has no Array_Init: an array literal is an initial value (Array_Spec_Init) only. */
const ARRAY_LITERAL =
  "An array literal stands only in a declaration, as an initial value (IEC 61131-3): declare a variable with it, for example under VAR CONSTANT, and name that here";

/** The bytes __NEW has when the controller's settings say nothing. */
const DYNAMIC_BYTES = 8192;
const DYNAMIC_EXIT =
  "void dynamic_exit(plc::Ctx& ctx, uint32_t no, void* at, uint32_t bytes)";

/** Levels of recursion a group keeps room for when no {attribute 'estimated-stack-usage'} says how much stack it
 *  needs (IEC 61131-3 6.6.1.1 leaves recursion to the implementer; CODESYS warns, C0298). */
export const RECURSION_LEVELS = 32;
/** A body with that many bytes of its own variables on the stack checks that it has the room (plc::stack_room). */
const LARGE_FRAME = 256;

/** Locations: %I at 0x00, %Q at 0x40, %M at 0x80 of the image (as ModBee's), byte-addressed. */
const AREA: Record<string, number> = { I: 0x00, Q: 0x40, M: 0x80 };
const DATA_BASE = 0x100;

interface Scope {
  /** POU name and kind. */
  pou: string;
  kind: "program" | "fb" | "function" | "init";
  /** Variables of the POU: name (upper) to place builder. */
  vars: Map<string, ScopeVar>;
  /** A function's own name stands for its result. */
  result?: { cpp: string; t: T };
  /** The block whose body, method or property this is. */
  fb?: string;
}
/** dyn: the instance it names may be of a derived type (THIS, a VAR_IN_OUT): its methods are chosen when it runs. */
/** A program instance: its name (RESOURCE.name where two resources use one, as ModBee names it), its member of the Image. */
type Inst = {
  inst: string;
  type: string;
  task?: string;
  cpp: string;
  res?: string;
  conns?: ProgramConnection[];
  retain?: boolean;
};
/** A task of the configuration, with its programs and its SINGLE as written. */
type ListedTask = Omit<ModbeeTask, "event"> & {
  /** the name as written */
  written: string;
  programs: Inst[];
  single?: Expression;
};
/** An instance a task of its own runs (IEC 61131-3 6.8.2 e): the program's, and its copies `run`, `inbox`, `outbox`
 *  (the bytecode's declare.ts taskedBlocks). */
type Tasked = {
  task: string;
  inst: Inst;
  fb: string;
  at: string;
  run: string;
  inbox: string;
  outbox: string;
  inputs: string[];
};

type ScopeVar = {
  cpp: string;
  t: T;
  located?: Place;
  dyn?: boolean;
  /** An in-out of a block or program: the pointer the call of it binds. */
  bound?: string;
};

export function writeModbee(
  ast: CompilationUnit,
  model: ProjectModel | undefined,
  survey = false,
  limits?: Writer["limits"],
  cppBlocks?: ModbeeCppLibrary[],
): ModbeeOutput {
  const w = new Writer(ast, model);
  w.survey = survey;
  if (limits) w.limits = limits;
  for (const l of cppBlocks ?? [])
    for (const b of l.blocks)
      w.cppBlocks.set(b.name.toUpperCase(), { ...b, library: l.library });
  return w.write();
}

/** The C++ of RETURN, EXIT and CONTINUE where a statement stands. */
interface Leave {
  ret: () => string;
  exit: () => string;
  next: () => string;
}

class Writer {
  private h: string[] = [];
  private c: string[] = [];
  /** The units' lines, by unit; the one being written. */
  private units = new Map<string, string[]>();
  private unit = "";
  /** Every entry point: its unit and slot. */
  private entries = new Map<string, { unit: string; slot: number }>();
  /** The methods called through `ctx.vt`, each with its number in every type's row ("BODY", "M", "P__GET"). */
  private methodNo = new Map<string, number>();
  private dispatchSigs = new Map<string, { type: string; method: string }>();
  private errors: { message: string; line: number; file?: string }[] = [];
  /** Where the writer is in the source: the statement, declaration or entry being written (for its errors). */
  private at: { startLine: number; file?: string } | undefined;
  private fail(message: string): void {
    this.errors.push({
      message,
      line: this.at?.startLine ?? 0,
      ...(this.at?.file ? { file: this.at.file } : {}),
    });
  }
  private leaves: ModbeeLeaf[] = [];
  /** The arrays among the leaves (from `start` to `end`), each written to plc_leaves once with its element's rows. */
  private arrayRuns: ArrayRun[] = [];
  private types = new Map<string, TypeDeclaration>();
  private fbs = new Map<string, FunctionBlockDeclaration>();
  private functions = new Map<string, FunctionDeclaration>();
  private programs = new Map<string, ProgramDeclaration>();
  private globals = new Map<string, ScopeVar>();
  private ifaces = new Map<string, InterfaceDeclaration>();
  /** Type numbers of the blocks that take part in inheritance or implement an interface (the bytecode's numberTypes). */
  private typeIds = new Map<string, number>();
  /** Methods chosen when the program runs: TYPE__METHOD__call, by type and method ("" the body). */
  private scope!: Scope;
  private tmpNo = 0;
  private loopDepth = 0;
  /** Where RETURN goes: the end of the POU, or of the SFC action it is in. */
  /** What RETURN, EXIT and CONTINUE are here: inside a __TRY they first leave it (tryStmt). */
  private leave: Leave = {
    ret: () => "goto fn_end;",
    exit: () => "break;",
    next: () => "continue;",
  };

  constructor(
    private ast: CompilationUnit,
    private model: ProjectModel | undefined,
  ) {
    // ModBee's own functions are services, not code of the program
    const own = (f: FunctionDeclaration) =>
      MODBEE_FNS.has(f.name.toUpperCase()) && !f.body.length;
    if (ast.functions.some(own))
      this.ast = ast = {
        ...ast,
        functions: ast.functions.filter((f) => !own(f)),
      };
    for (const t of ast.types) this.types.set(t.name.toUpperCase(), t);
    for (const f of ast.functionBlocks) this.fbs.set(f.name.toUpperCase(), f);
    for (const f of ast.functions) this.functions.set(f.name.toUpperCase(), f);
    for (const p of ast.programs) this.programs.set(p.name.toUpperCase(), p);
    for (const i of ast.interfaces ?? [])
      this.ifaces.set(i.name.toUpperCase(), i);
    // blocks that take part in inheritance or implement an interface get a type number, by their root
    const root = (n: string): string => {
      const seen = new Set<string>();
      while (this.baseOf(n) && !seen.has(n)) {
        seen.add(n);
        n = this.baseOf(n)!;
      }
      return n;
    };
    const roots = new Set(
      ast.functionBlocks
        .filter((f) => f.extends || f.implements?.length)
        .map((f) => root(f.name.toUpperCase())),
    );
    let id = 1;
    for (const f of ast.functionBlocks)
      if (roots.has(root(f.name.toUpperCase())))
        this.typeIds.set(f.name.toUpperCase(), id++);
  }

  // ------------------------------------------------------------------------------------- classes and interfaces

  private baseOf(n: string): string | undefined {
    const b = this.fbs.get(n)?.extends?.toUpperCase();
    return b && this.fbs.has(b) ? b : undefined;
  }
  /** A block and its bases, the block first. */
  private chain(n: string): FunctionBlockDeclaration[] {
    const out: FunctionBlockDeclaration[] = [];
    for (
      let q: string | undefined = n;
      q && this.fbs.has(q) && out.length < 64;
      q = this.baseOf(q)
    )
      out.push(this.fbs.get(q)!);
    return out;
  }
  /** The variable sections of a block, its bases' first (their VAR_TEMP are their bodies' own). */
  private allBlocks(n: string): VarBlock[] {
    const fb = this.programs.get(n) ?? this.fbs.get(n);
    if (!fb) return [];
    const base = this.baseOf(n);
    return [
      ...(base
        ? this.allBlocks(base).filter((b) => b.blockType !== "VAR_TEMP")
        : []),
      ...fb.varBlocks,
    ];
  }
  private ifaceIsA(i: string, target: string): boolean {
    if (i === target) return true;
    return (this.ifaces.get(i)?.extends ?? []).some((x) =>
      this.ifaceIsA(x.toUpperCase(), target),
    );
  }
  private isA(n: string, target: string): boolean {
    return this.chain(n).some(
      (q) =>
        q.name.toUpperCase() === target ||
        (q.implements ?? []).some((i) =>
          this.ifaceIsA(i.toUpperCase(), target),
        ),
    );
  }
  /** The blocks an instance named as `target` (a block or an interface) may be, that can have instances. */
  private candidates(target: string): string[] {
    return [...this.typeIds.keys()].filter(
      (n) => !this.fbs.get(n)!.isAbstract && this.isA(n, target),
    );
  }
  /** A method of a block (its bases' too) or of an interface (those it extends too): its declaration and where. */
  private methodOf(
    type: string,
    m: string,
  ): { owner: string; decl: MethodDeclaration } | undefined {
    for (const q of this.chain(type)) {
      const d = q.methods.find((x) => x.name.toUpperCase() === m);
      if (d) return { owner: q.name.toUpperCase(), decl: d };
    }
    const i = this.ifaces.get(type);
    if (i) {
      const d = i.methods.find((x) => x.name.toUpperCase() === m);
      if (d) return { owner: type, decl: d };
      for (const x of i.extends ?? []) {
        const f = this.methodOf(x.toUpperCase(), m);
        if (f) return f;
      }
    }
    return undefined;
  }
  private propOf(
    type: string,
    p: string,
  ): { owner: string; decl: PropertyDeclaration } | undefined {
    for (const q of this.chain(type)) {
      const d = q.properties.find((x) => x.name.toUpperCase() === p);
      if (d) return { owner: q.name.toUpperCase(), decl: d };
    }
    const i = this.ifaces.get(type);
    if (i) {
      const d = i.properties.find((x) => x.name.toUpperCase() === p);
      if (d) return { owner: type, decl: d };
      for (const x of i.extends ?? []) {
        const f = this.propOf(x.toUpperCase(), p);
        if (f) return f;
      }
    }
    return undefined;
  }
  /**
   * A call of the method of the instance's own type (design 4.3): `ctx.link[ctx.vt[type] + method]`, the type number
   * read from the instance. Each method name has one number in every type's row, so a call through an interface finds
   * it as one through a reference to a base block does. `obj` is what names the instance, for the recursion check.
   */
  private dispatchCall(
    type: string,
    method: string,
    ptr: string,
    args: string[],
    obj?: Expression,
  ): string {
    const key = method || "BODY";
    let no = this.methodNo.get(key);
    if (no === undefined) {
      no = this.methodNo.size;
      this.methodNo.set(key, no);
    }
    this.dispatchSigs.set(`${type}__${key}`, { type, method });
    if (this.body)
      this.edge(
        `?${type}?${key}?${obj ? this.asked.push({ body: this.body, obj }) - 1 : ""}`,
      );
    return `plc::Method<${type}__${key}__fn>::call(ctx, ${ptr}, ${no}, ${this.site()}${args.map((x) => `, ${x}`).join("")})`;
  }
  /** The instances of calls whose method or body the instance's type chooses, for the recursion check. */
  private asked: { body: string; obj: Expression }[] = [];
  /** The function an entry point is called through: by name in its own unit, else through its link slot. */
  private fn(sym: string): string {
    if (this.body) this.edge(sym);
    const e = this.entries.get(sym);
    return !e || e.unit === this.unit
      ? sym
      : `plc::far<decltype(&${sym})>(ctx, ${sym}__SLOT)`;
  }
  /** Start writing a unit (or go on with one). */
  private enter(unit: string): void {
    this.unit = unit;
    let u = this.units.get(unit);
    if (!u) {
      u = [
        "// Generated by STruC++ (target modbee). Do not edit.",
        '#include "program.h"',
        "",
      ];
      this.units.set(unit, u);
    }
    this.c = u;
  }
  /** The entry points of every unit, in slot order (slot 0: plc_no_method). */
  private registerEntries(tasks: { fn: string; kind: string }[]): void {
    const add = (sym: string, unit: string) => {
      if (!this.entries.has(sym))
        this.entries.set(sym, { unit, slot: this.entries.size + 1 });
    };
    for (const f of this.ast.functions)
      add(f.name.toUpperCase(), f.name.toUpperCase());
    for (const fb of this.ast.functionBlocks) {
      const n = fb.name.toUpperCase(),
        cb = this.cbUnit(n) ?? n;
      if (!fb.ofProgram) {
        if (this.cppExternals(n).length) {
          add(`${n}__body`, n);
          add(`${n}__cpp`, cb);
        } else add(`${n}__body`, cb);
        add(`${n}__init`, n);
        for (const w of HOOKS)
          if (this.hooked({ k: "fb", name: n }, w)) add(`${n}__${w}`, n);
      }
      for (const m of fb.methods)
        if (!m.isAbstract) add(`${n}__${m.name.toUpperCase()}`, cb);
      for (const pr of fb.properties) {
        if (pr.getter) add(`${n}__${pr.name.toUpperCase()}__GET`, n);
        if (pr.setter) add(`${n}__${pr.name.toUpperCase()}__SET`, n);
      }
    }
    for (const p of this.ast.programs) {
      const n = p.name.toUpperCase();
      add(`${n}__body`, n);
      const cb = this.cbUnit(n);
      if (cb) add(`${n}__cpp`, cb);
      add(`${n}__init`, n);
      for (const w of HOOKS)
        if (this.hookedParts(n, w).length) add(`${n}__${w}`, n);
    }
    add("image_init", "CONFIG");
    for (const w of HOOKS) if (this.hookedImage()) add(`image_${w}`, "CONFIG");
    for (const t of tasks) {
      add(t.fn, "CONFIG");
      if (t.kind === "event") add(`${t.fn}__event`, "CONFIG");
    }
    if (this.dynamicExits().length) add("dynamic_exit", "CONFIG");
  }
  /** The function of `type` for a dispatched method ("BODY", "M", "P__GET"), or undefined. */
  private implOf(type: string, key: string): string | undefined {
    if (key === "BODY") return `${type}__body`;
    const g = /^(\w+)__(GET|SET)$/.exec(key);
    if (g) {
      const pr = this.propOf(type, g[1]!);
      if (!pr || !(g[2] === "GET" ? pr.decl.getter : pr.decl.setter))
        return undefined;
      return `${pr.owner}__${key}`;
    }
    const m = this.methodOf(type, key);
    return m && !m.decl.isAbstract && this.fbs.has(m.owner)
      ? `${m.owner}__${key}`
      : undefined;
  }
  /** A method's, getter's or setter's C++ parameters and their names, after ctx and the instance. */
  private methodParams(
    type: string,
    method: string,
  ): { list: string; names: string[]; ret: string } {
    if (method === "") return { list: "", names: [], ret: "void" };
    const g = /^(\w+)__(GET|SET)$/.exec(method);
    if (g) {
      const pr = this.propOf(type, g[1]!)!,
        t = this.resolve(pr.decl.type);
      if (this.aggregate(t)) {
        const r = `${pr.owner}__${g[1]!}__R&`;
        return g[2] === "GET"
          ? { list: `, ${r} result__`, names: ["result__"], ret: r }
          : { list: `, ${r} v`, names: ["v"], ret: "void" };
      }
      return g[2] === "GET"
        ? { list: "", names: [], ret: this.cppOf(t) }
        : { list: `, ${this.cppOf(t)} v`, names: ["v"], ret: "void" };
    }
    const m = this.methodOf(type, method)!;
    const ps = this.paramsOf(m.decl.varBlocks);
    const rt = this.methodRet(m.decl);
    if (rt && this.aggregate(rt)) {
      const r = `${m.owner}__${method}__R&`;
      return {
        list: `, ${r} result__${ps.map((x) => `, ${this.paramDecl(x)}`).join("")}`,
        names: ["result__", ...ps.map((x) => this.id(x.name))],
        ret: r,
      };
    }
    const ret = rt ? this.cppOf(rt) : "void";
    return {
      list: ps.map((x) => `, ${this.paramDecl(x)}`).join(""),
      names: ps.map((x) => this.id(x.name)),
      ret,
    };
  }
  private layoutNames: string[] = [];
  /** `TYPE.MEMBER` in C++ of each constant that has a place in the data (writeLayoutTable). */
  private constMembers = new Set<string>();
  /**
   * Every call of a helper (modbee_helpers.h: the STRING, WSTRING, REAL and LREAL functions) goes through its link
   * slot, as a call to another unit: the helpers are one unit of their own, compiled once (design 6.4). The small
   * inline ones (a character's code, CHR) stay in the program's code.
   */
  private callHelpers(): void {
    const tmpl =
      "assign|concat|left|right|mid|find|insert|del|replace|smin|smax|cmp|len";
    const plain =
      "widen|narrow|from_uint|from_int|from_real|from_temporal|to_int|to_real|to_bool|to_temporal";
    for (const lines of this.units.values())
      for (let i = 0; i < lines.length; i++) {
        let l = lines[i]!;
        if (!l.includes("plc::str::") && !l.includes("plc_")) continue;
        l = l
          .replace(
            new RegExp(`plc::str::(${tmpl})<(char|uint16_t)>\\(`, "g"),
            (_, n: string, c: string) =>
              `plc_str_${n}_${c === "char" ? "s" : "w"}(`,
          )
          .replace(new RegExp(`plc::str::(${plain})\\(`, "g"), "plc_str_$1(")
          .replace(/\b(plc_(?:str|m)_\w+)\(/g, (_, h: string) => {
            if (!this.entries.has(h))
              this.entries.set(h, {
                unit: "HELPERS",
                slot: this.entries.size + 1,
              });
            // a slot call at each site (decided 22 Dec 2026 on the largest customer project's sizes)
            return `plc::far<decltype(&${h})>(ctx, ${h}__SLOT)(`;
          });
        lines[i] = l;
      }
  }
  /**
   * Design 6.3: per structure, block, program and the Image, each member's offset and size as the compiler laid them
   * out, as records { type, member, offset, size } (names by index into layoutNames) in the section .modbee_layout,
   * which is never downloaded: the IDE reads it from the object file and so never guesses the target's alignment. A
   * block's base is the member "(base)" at 0 (one non-empty base, its first member the type number). A constant's
   * type begins with "const ": an online change gives it the new program's value, never the old one.
   */
  private writeLayoutTable(): void {
    const names = new Map<string, number>();
    const no = (n: string) => {
      let i = names.get(n);
      if (i === undefined) {
        i = names.size;
        names.set(n, i);
      }
      return i;
    };
    const recs: string[] = [];
    let type: string | undefined;
    for (const line of this.h) {
      const open = /^struct (\w+)(?: : ::(\w+))? \{$/.exec(line);
      const one =
        /^struct (\w+) \{ (?:alignas\(8\) )?uint8_t raw\[.*\]; \};$/.exec(line);
      if (one) {
        recs.push(
          `{ ${no(one[1]!)}, ${no("raw")}, 0, (uint32_t)sizeof(::${one[1]}), ${no("uint8_t[]")} }`,
        );
        continue;
      }
      if (open) {
        type = open[1]!;
        recs.push(
          `{ ${no(type)}, ${no("")}, 0, (uint32_t)sizeof(::${type}), ${no(`::${type}`)} }`,
        );
        if (open[2])
          recs.push(
            `{ ${no(type)}, ${no("(base)")}, 0, (uint32_t)sizeof(::${open[2]}), ${no(`::${open[2]}`)} }`,
          );
        continue;
      }
      if (line === "};") {
        type = undefined;
        continue;
      }
      if (!type) continue;
      const decl = line.trim();
      const m = /([A-Za-z_]\w*)\s*((?:\)|\[[^\]]*\])*)\s*;$/.exec(decl);
      if (!m || type === "plc_leaf") continue;
      const constant = this.constMembers.has(`${type}.${m[1]}`) ? "const " : "";
      // the member's C++ type as written, without its name: int32_t, ::NODE[3], ::CHAIN (*), void*
      const of = `${constant}${decl.slice(0, m.index).trim()}${m[2]!.replace(/\s+/g, "")}`;
      recs.push(
        `{ ${no(type)}, ${no(m[1]!)}, (uint32_t)__builtin_offsetof(::${type}, ${m[1]}), (uint32_t)sizeof(((::${type}*)0)->${m[1]}), ${no(of)} }`,
      );
    }
    this.layoutNames = [...names.keys()];
    this.c.push(
      '// the layout of every type (design 6.3): { type, member, offset, size, member type }; the member "" is the whole',
      "// type; names are indexes into the writer's layoutNames",
      `__attribute__((used, section(".modbee_layout"))) static const uint32_t plc_layout[][5] = {`,
      ...recs.map((x) => `    ${x},`),
      "};",
      "",
    );
  }

  /** The function types of the dispatched methods, the slots, and the link table and vt (design 4.3). */
  private writeLink(): { link: string[]; vt: number[]; linkSource: string } {
    for (const [key, { type, method }] of this.dispatchSigs) {
      const { list, ret } = this.methodParams(type, method);
      this.h.push(
        `typedef ${ret} (*${key}__fn)(plc::Ctx& ctx, void* self_${list});`,
      );
    }
    const link = ["plc_no_method", ...this.entries.keys()];
    this.h.push(
      `enum : uint16_t { ${[...this.entries].map(([sym, e]) => `${sym}__SLOT = ${e.slot}`).join(", ")} };`,
      "",
    );
    const ids = [...this.typeIds.entries()],
      max = ids.reduce((m, [, n]) => Math.max(m, n), 0);
    const vt: number[] = [max + 1];
    for (let t = 1; t <= max; t++) {
      vt[t] = link.length;
      const name = ids.find(([, n]) => n === t)?.[0];
      if (!name || this.fbs.get(name)?.isAbstract) continue;
      const row: string[] = [];
      for (const [key, no] of this.methodNo) {
        const f = this.implOf(name, key);
        if (f) row[no] = f;
      }
      for (let i = 0; i < row.length; i++) link.push(row[i] ?? "plc_no_method");
    }
    vt[max + 1] = link.length;
    if (link.length > 0xffff)
      throw new Unsupported("more than 65535 link slots");
    const linkSource = [
      "// Generated by STruC++ (target modbee). Do not edit.",
      '#include "program.h"',
      "",
      `void* const plc_link[] = {\n${link.map((x) => `    (void*)&${x},`).join("\n")}\n};`,
      `const uint16_t plc_vt[] = { ${vt.join(", ")} };`,
      "",
    ].join("\n");
    return { link, vt, linkSource };
  }

  // ---------------------------------------------------------------------------------------------- type resolution

  private resolve(r: TypeReference): T {
    const vla = /^__VLA_(\d+)D_(.+)$/i.exec(r.name);
    if (vla)
      return {
        k: "open",
        dims: Number(vla[1]),
        of: this.named(vla[2]!.toUpperCase(), r.elementMaxLength),
      };
    // each reference level, the outermost first. CODESYS's POINTER TO: a native pointer, as REF_TO, that also converts to
    // and from an address (ADR) and counts bytes in + and -
    const [first, ...inner] =
      r.referenceChain ??
      (r.referenceKind && r.referenceKind !== "none" ? [r.referenceKind] : []);
    if (first)
      return {
        k: "ref",
        to: this.resolve({
          ...r,
          referenceKind: inner[0] ?? "none",
          referenceChain: inner.length > 1 ? inner : undefined,
        } as TypeReference),
        ...(first === "reference_to" ? { auto: true } : {}),
        ...(first === "pointer_to" ? { ptr: true } : {}),
      };
    if (r.arrayDimensions?.length) {
      const of = this.resolve({
        ...r,
        arrayDimensions: undefined,
        name: r.elementTypeName ?? "INT",
        maxLength: r.elementMaxLength,
        // ARRAY OF POINTER TO x: the element's levels are kept beside the array (ast.ts elementReferenceChain)
        referenceKind: r.elementReferenceChain?.[0] ?? "none",
        referenceChain: r.elementReferenceChain,
        elementReferenceChain: undefined,
      } as unknown as TypeReference);
      return {
        k: "array",
        dims: r.arrayDimensions.map((d) => ({ lo: d.start, hi: d.end })),
        of,
      };
    }
    return this.named(r.name.toUpperCase(), r.maxLength);
  }

  private named(name: string, maxLength?: number | string): T {
    if (name === "STRING" || name === "WSTRING") {
      const n =
        typeof maxLength === "number"
          ? maxLength
          : maxLength === undefined
            ? 254
            : Number(maxLength);
      // a constant length is a number here (folded); anything else is not constant
      if (!Number.isFinite(n))
        throw new Refused("expected a constant integer expression");
      return { k: "string", n, wide: name === "WSTRING" };
    }
    if (ELEM[name]) return elemT(name);
    // ANY and the generic ANY_* as a parameter's type: a value of any type, with its descriptor (as ModBee's declare.ts)
    if (/^ANY(_[A-Z]+)?$/.test(name) || name === "__SYSTEM.ANYTYPE")
      return { k: "any" };
    // CODESYS's pointer-wide integers: 64 bits, as ModBee's writer (declare.ts) has them on every controller
    const wide = PTR_WIDE[name];
    if (wide) return elemT(wide);
    if (this.fbs.has(name)) return { k: "fb", name };
    if (this.ifaces.has(name)) return { k: "iface", name };
    const td = this.types.get(name);
    if (!td) throw new Unsupported(`type ${name}`);
    const d = td.definition;
    switch (d.kind) {
      case "StructDefinition":
        return { k: "struct", name };
      case "EnumDefinition":
        return {
          k: "enum",
          name,
          base: d.baseType?.name.toUpperCase() ?? "INT",
        };
      case "SubrangeDefinition":
        return this.named(d.baseType.name.toUpperCase());
      case "ArrayDefinition": {
        const dims = d.dimensions.map((x) => {
          if (x.isVariableLength) throw new Unsupported("ARRAY[*]");
          return { lo: this.constInt(x.start!), hi: this.constInt(x.end!) };
        });
        return { k: "array", dims, of: this.resolve(d.elementType) };
      }
      case "TypeReference":
        return this.resolve(d);
    }
    throw new Unsupported(`type ${name}`);
  }

  /** The C++ spelling of a type, for a declaration of `name`. */
  private decl(t: T, name: string): string {
    switch (t.k) {
      case "elem":
        return `${t.e.cpp} ${name}`;
      case "string":
        return t.wide
          ? `uint16_t ${name}[${t.n + 1}]`
          : `char ${name}[${t.n + 1}]`;
      case "array":
        return this.decl(
          t.of,
          `${name}${t.dims.map((d) => `[${d.hi - d.lo + 1}]`).join("")}`,
        );
      case "struct":
        return `::${t.name} ${name}`;
      case "enum":
        return `${ELEM[t.base]?.cpp ?? "int16_t"} ${name}`;
      case "fb":
        return `::${t.name} ${name}`;
      case "ref":
        return this.decl(t.to, `(*${name})`);
      case "iface":
        return `void* ${name}`;
      case "open":
        return `plc::Open<${this.decl(t.of, "").trim()}, ${t.dims}> ${name}`;
      case "any":
        return `plc::Any ${name}`;
    }
  }

  private cppOf(t: T): string {
    if (t.k === "elem") return t.e.cpp;
    if (t.k === "enum") return ELEM[t.base]?.cpp ?? "int16_t";
    if (t.k === "ref") {
      const c = this.decl(t.to, "*");
      // (a pointer to an array has its star inside: spelled so that it stands wherever a type can)
      return /^[\w:]+ \*$/.test(c)
        ? c.replace(" ", "")
        : `decltype((${this.decl(t.to, "(*)")})0)`;
    }
    if (t.k === "iface") return "void*";
    if (t.k === "open" || t.k === "any") return this.decl(t, "").trim();
    throw new Unsupported(`a value of ${t.k}`);
  }

  /** The elementary type an IEC type of an expression stands for. */
  private exprT(it: IECType | undefined, fallback?: T): T {
    if (!it) {
      if (fallback) return fallback;
      throw new Unsupported("an expression without a type");
    }
    switch (it.typeKind) {
      case "elementary": {
        const n = (it as unknown as { name: string }).name.toUpperCase();
        if (n === "STRING" || n === "WSTRING")
          return { k: "string", n: 254, wide: n === "WSTRING" };
        if (ELEM[n]) return elemT(n);
        if (fallback) return fallback;
        throw new Unsupported(`type ${n}`);
      }
      case "enum": {
        const en = it as unknown as { name: string; baseType?: string };
        return {
          k: "enum",
          name: en.name.toUpperCase(),
          base: en.baseType?.toUpperCase() ?? "INT",
        };
      }
      case "array": {
        const a = it as unknown as {
          elementType: IECType;
          dimensions: { start: number; end: number }[];
        };
        return {
          k: "array",
          dims: a.dimensions.map((d) => ({ lo: d.start, hi: d.end })),
          of: this.exprT(a.elementType),
        };
      }
      case "struct":
        return {
          k: "struct",
          name: (it as unknown as { name: string }).name.toUpperCase(),
        };
      case "functionBlock":
        return {
          k: "fb",
          name: (it as unknown as { name: string }).name.toUpperCase(),
        };
    }
    if (fallback) return fallback;
    throw new Unsupported(`type ${it.typeKind}`);
  }

  private constInt(e: Expression): number {
    // a type's bound: a constant, whatever the POU it is written in has (the front end refuses a variable there)
    const v = this.constValue(e, true);
    if (v === undefined)
      throw new Unsupported("a bound that is not a constant");
    return Number(v);
  }

  private constValue(e: Expression, bound = false): bigint | undefined {
    if (e.kind === "LiteralExpression" && e.literalType === "INT")
      return intLiteral(e);
    if (e.kind === "UnaryExpression" && e.operator === "-") {
      const v = this.constValue(e.operand, bound);
      return v === undefined ? undefined : -v;
    }
    if (e.kind === "ParenthesizedExpression")
      return this.constValue(e.expression, bound);
    if (e.kind === "BinaryExpression") {
      const a = this.constValue(e.left, bound),
        b = this.constValue(e.right, bound);
      if (a === undefined || b === undefined) return undefined;
      switch (e.operator) {
        case "+":
          return a + b;
        case "-":
          return a - b;
        case "*":
          return a * b;
        case "/":
          return b ? a / b : undefined;
        case "MOD":
          return b ? a % b : 0n;
        case "AND":
          return a & b;
        case "OR":
          return a | b;
        case "XOR":
          return a ^ b;
      }
    }
    if (e.kind === "VariableExpression" && !e.subscripts.length) {
      const name = e.name.toUpperCase();
      // an enumeration's value: TYPE.VALUE, TYPE#VALUE or the value alone
      if (e.fieldAccess.length === 1)
        return this.enumConsts.get(
          `${name}.${e.fieldAccess[0]!.toUpperCase()}`,
        );
      if (e.fieldAccess.length) return undefined;
      // a variable of the POU hides a global constant of its name
      if (
        !bound &&
        (this.scope?.vars.has(name) ||
          (this.scope?.result && name === this.scope.pou))
      )
        return undefined;
      const g = this.constants.get(name);
      if (g) return this.constValue(g, true); // its value, written among the globals
      return this.enumConsts.get(name.replace("#", "."));
    }
    return undefined;
  }
  private constants = new Map<string, Expression>();
  private keepRef = false;
  /** The place of a REFERENCE TO itself (REF=, __ISVALIDREF, a reference passed on). */
  private refPlace(e: Expression): Place {
    this.keepRef = true;
    try {
      return this.place(e);
    } finally {
      this.keepRef = false;
    }
  }
  /** What a REFERENCE TO is bound to by a call or REF=: the address of the variable, or a reference passed on. */
  private refAddr(e: Expression): string {
    const own = (() => {
      try {
        const p = this.refPlace(e);
        return p.k === "lv" && p.t.k === "ref" && p.t.auto ? p.cpp : undefined;
      } catch {
        return undefined;
      }
    })();
    if (own) return own;
    const pl = this.partLv(this.place(e));
    if (pl.k === "lv") return `&(${pl.cpp})`;
    if (pl.k === "mem")
      return `reinterpret_cast<${this.decl(pl.t, "(*)")}>(ctx.ram + ${pl.at})`;
    throw new Unsupported("a REFERENCE TO bound to a bit, part or property");
  }
  /** modbeeSurvey: each type or POU that cannot be written is listed, and the rest still written. */
  survey = false;
  /** The C++ blocks of libraries, by block (CompileOptions.modbeeCppBlocks). */
  cppBlocks = new Map<
    string,
    {
      library: string;
      code: string;
      codeLine: number;
      file: string;
      declaration: string;
    }
  >();
  /** The unit of a C++ block's body and methods: one per library. */
  private cbUnit(fb: string): string | undefined {
    const b = this.cppBlocks.get(fb);
    return b ? `CB_${b.library.toUpperCase().replace(/\W/g, "_")}` : undefined;
  }
  /** The entry of a C++ POU's code: a block's body itself, where nothing has to be handed to it first. */
  private cppEntry(name: string): string {
    return this.programs.has(name) || this.cppExternals(name).length
      ? `${name}__cpp`
      : `${name}__body`;
  }
  /**
   * The global variables a C++ POU names in VAR_EXTERNAL. Its code is compiled apart from the program and does not know
   * where they are, so it reaches each through a pointer in its instance (`NAME__EXT`), which its body, in the
   * program's own unit, sets at every call.
   */
  private cppExternals(
    name: string,
  ): { d: VarDeclaration; name: string; t: T; block: VarBlock }[] {
    if (!this.cppBlocks.has(name)) return [];
    const p = this.fbs.get(name) ?? this.programs.get(name);
    return p ? this.varsOf(p.varBlocks, ["VAR_EXTERNAL"]) : [];
  }
  private cppMembers(name: string): string[] {
    if (!this.cppBlocks.has(name)) return [];
    return [
      ...this.cppExternals(name).map(
        (v) => `    ${this.decl(v.t, `(*${this.id(v.name)}__EXT)`)};`,
      ),
      // its setup() has run (the first call of its body or a method runs it)
      "    uint8_t SETUP__;",
    ];
  }
  /**
   * The body of a C++ POU in the program's own unit: the addresses of its global variables, then its code. One at a
   * direct address (an input, an output) has no address of its own type: the code gets a copy, written back when it
   * was changed. Nothing else runs on the program's data meanwhile: a C++ body has no point where a task gives it up.
   */
  private cppCall(name: string): void {
    const back: string[] = [];
    for (const [k, v] of this.cppExternals(name).entries()) {
      const at = this.place({
        kind: "VariableExpression",
        name: v.name,
        subscripts: [],
        fieldAccess: [],
        isDereference: false,
        sourceSpan: v.d.sourceSpan,
      } as VariableExpression);
      const ptr = `self.${this.id(v.name)}__EXT`;
      if (at.k === "lv") {
        this.c.push(`    ${ptr} = &(${at.cpp});`);
        continue;
      }
      if (this.aggregate(v.t))
        throw new Unsupported(
          `C++ code: ${v.name} in VAR_EXTERNAL is ${v.t.k === "string" ? "a STRING" : "an array or structure"} at a direct address`,
        );
      const t = this.cppOf(v.t);
      this.c.push(
        `    ${t} ext_${k} = ${this.load(at)};`,
        `    const ${t} was_${k} = ext_${k};`,
        `    ${ptr} = &ext_${k};`,
      );
      if (!v.block.isConstant)
        back.push(
          `    if (ext_${k} != was_${k}) { ${this.store(at, `ext_${k}`)}; }`,
        );
    }
    this.c.push(`    ${this.fn(`${name}__cpp`)}(ctx, self_);`, ...back);
  }
  /** The empty body of a C++ POU's code, in its library's unit: the simulator's, where it cannot run the code. */
  private cppEmpty(name: string): void {
    const unit = this.unit;
    this.enter(this.cbUnit(name)!);
    this.beginBody(`${name}__cpp`, name, []);
    this.c.push(
      `void ${name}__cpp(plc::Ctx& ctx, void* self_) { (void)ctx; (void)self_; }`,
      "",
    );
    this.enter(unit);
  }
  private each(what: string, f: () => void): void {
    if (!this.survey) {
      f();
      return;
    }
    try {
      f();
    } catch (e) {
      if (e instanceof Unsupported)
        this.fail(`modbee writer: ${what}: ${e.message}`);
      else throw e;
    }
  }
  private instances: Inst[] = [];
  /** The block types an instance of which a task of its own runs: they hold TASKED__. */
  private taskedTypes = new Set<string>();
  private tasked: Tasked[] = [];
  /** Enumeration values written so far: VALUE and TYPE.VALUE. */
  private enumConsts = new Map<string, bigint>();

  // ----------------------------------------------------------------------------------------------------- output

  write(): ModbeeOutput {
    const tasks: ModbeeTask[] = [];
    let recursion: ModbeeOutput["recursion"] = { bodies: [], tasks: {} };
    this.stackUse = { calls: {}, groups: [] };
    let cppBlocks: ModbeeOutput["cppBlocks"] = [];
    const ruleErrors = new Rules(this.ast, {
      sizeOf: (r) => {
        try {
          return this.sizeOf(this.resolve(r));
        } catch {
          return undefined;
        }
      },
      holdsBlock: (r) => {
        try {
          const has = (t: T): boolean =>
            t.k === "fb" || (t.k === "array" && has(t.of));
          return has(this.resolve(r));
        } catch {
          return false;
        }
      },
    }).check();
    if (ruleErrors.length)
      return {
        header: "",
        sites: [],
        layoutNames: [],
        typed: [],
        typeNumbers: {},
        units: [],
        link: [],
        vt: [],
        linkSource: "",
        leaves: [],
        tasks,
        warnings: [],
        recursion,
        stack: this.stackUse,
        cppBlocks: [],
        errors: [],
        ruleErrors,
      };
    this.hoistStatics();
    let linked: { link: string[]; vt: number[]; linkSource: string } = {
      link: [],
      vt: [],
      linkSource: "",
    };
    try {
      for (const b of this.allGlobalBlocks())
        if (b.isConstant)
          for (const d of b.declarations)
            if (d.initialValue)
              for (const n of d.names)
                this.constants.set(n.toUpperCase(), d.initialValue);
      this.h.push(
        "// Generated by STruC++ (target modbee). Do not edit.",
        "#pragma once",
        '#include "modbee_plc.h"',
        '#include "modbee_str.h"',
        '#include "modbee_helpers.h"',
        "",
      );
      for (const c of this.model?.configurations ?? [])
        for (const res of c.resources)
          for (const t of res.tasks)
            for (const b of t.blocks ?? [])
              this.taskedTypes.add(b.fbType.toUpperCase());
      this.writeTypes();
      this.writeFbStructs();
      this.writeProgramStructs();
      const instances = this.programInstances();
      for (const p of this.ast.programs) {
        const name = p.name.toUpperCase();
        if (!instances.some((i) => i.type === name))
          instances.push({
            inst: name,
            type: name,
            cpp: this.instanceId(name),
          });
      }
      this.instances = instances;
      this.findDynamic();
      const taskList = this.taskList(instances);
      this.writeImage(instances);
      this.writePrototypes();
      // the bytes the controller gives the data image (the bytecode's 'data size n exceeds m')
      if (this.limits.dataBytes !== undefined)
        this.h.push(
          `static_assert(sizeof(Image) <= ${this.limits.dataBytes}u, "data size exceeds ${this.limits.dataBytes}");`,
          "",
        );
      this.h.push(
        "#define IMG (*reinterpret_cast<Image*>(ctx.ram))",
        "",
        "void plc_no_method(plc::Ctx& ctx);",
        "void image_init(plc::Ctx& ctx);",
        ...HOOKS.filter(() => this.hookedImage()).map(
          (w) => `void image_${w}(plc::Ctx& ctx);`,
        ),
        ...(this.dynamicExits().length ? [`${DYNAMIC_EXIT};`] : []),
        ...taskList.flatMap((t) => [
          `void ${t.fn}(plc::Ctx& ctx);`,
          ...(t.kind === "event"
            ? [`uint8_t ${t.fn}__event(plc::Ctx& ctx);`]
            : []),
        ]),
        "extern void* const plc_link[];",
        "extern const uint16_t plc_vt[];",
        "",
      );
      this.registerEntries(taskList);
      for (const f of this.ast.functions)
        this.each(`function ${f.name}`, () => {
          this.enter(f.name.toUpperCase());
          this.at = f.sourceSpan;
          this.writeFunction(f);
        });
      for (const f of this.ast.functionBlocks)
        this.each(`block ${f.name}`, () => {
          this.enter(f.name.toUpperCase());
          this.at = f.sourceSpan;
          this.writeFb(f);
        });
      for (const p of this.ast.programs)
        this.each(`program ${p.name}`, () => {
          this.enter(p.name.toUpperCase());
          this.at = p.sourceSpan;
          this.writeProgram(p);
        });
      this.enter("CONFIG");
      // a method no instance's type has (never reached: the types are checked); slot 0
      this.c.push(
        "void plc_no_method(plc::Ctx& ctx) { plc::fault(ctx, plc::NULL_REF, 0); }",
        "",
      );
      this.body = undefined;
      this.writeImageInit(instances);
      for (const w of HOOKS)
        if (this.hookedImage()) this.writeImageHook(instances, w);
      this.writeDynamicExit();
      for (const t of taskList) {
        const task: ModbeeTask = {
          name: t.name,
          fn: t.fn,
          kind: t.kind,
          intervalUs: t.intervalUs,
          priority: t.priority,
        };
        if (t.kind === "event") task.event = `${t.fn}__event`;
        if (t.core !== undefined) task.core = t.core;
        if (t.stack !== undefined) task.stack = t.stack;
        if (t.stopOnStuck !== undefined) task.stopOnStuck = t.stopOnStuck;
        if (t.restartOnFault !== undefined)
          task.restartOnFault = t.restartOnFault;
        tasks.push(task);
        this.writeTask(t);
      }
      this.body = undefined;
      this.inputEvents(taskList);
      recursion = this.recursion(taskList.map((t) => t.fn));
      this.enter("LAYOUT");
      this.writeLeafTable();
      this.writeAccess();
      this.writeLayoutTable();
      this.callHelpers();
      linked = this.writeLink();
      cppBlocks = this.writeCppBindings();
    } catch (e) {
      if (e instanceof Unsupported) this.fail(`modbee writer: ${e.message}`);
      else if (e instanceof Refused) this.fail(e.message);
      else throw e;
    }
    if (this.anyDescs.length) {
      const any = this.anyDescs
        .filter((l) => l.startsWith("extern const plc::AnyDesc "))
        .map((l) => `${l.slice(0, l.indexOf(" = {"))};`);
      this.h.push(
        "// the descriptors of the values given to ANY, in the unit TYPES",
        ...any,
        "",
      );
      this.units.set("TYPES", [
        "// Generated by STruC++ (target modbee). Do not edit.",
        '#include "program.h"',
        "",
        "// the descriptors of the values given to ANY (ModBee's codegen.ts describe), once for the program",
        ...this.anyDescs,
        "",
      ]);
    }
    return {
      header: this.h.join("\n") + "\n",
      sites: this.sites,
      layoutNames: this.layoutNames,
      typed: [...this.typeIds.keys()].filter((n) =>
        this.layoutNames.includes(n),
      ),
      typeNumbers: Object.fromEntries(
        [...this.typeIds].filter(([n]) => this.layoutNames.includes(n)),
      ),
      warnings: this.warnings,
      recursion,
      stack: this.stackUse,
      cppBlocks,
      ...(this.dynamic && {
        dynamic: {
          bytes: this.dynamicBytes(),
          types: [...this.dynamic.values()],
        },
      }),
      units: [...this.units].map(([name, lines]) => ({
        name,
        source: lines.join("\n") + "\n",
      })),
      ...linked,
      leaves: this.leaves,
      tasks,
      errors: this.errors,
      ruleErrors: [],
    };
  }

  /**
   * VAR_STAT (CODESYS "Variable: VAR_STAT"): one for the POU, whatever instance is called, set once when the program is
   * loaded. So each is a global no program can name, `POU.NAME` in the controller; the POU's own bodies find it here.
   */
  private statics = new Map<VarBlock, string>();
  private hoistStatics(): void {
    const hoist = (blocks: VarBlock[], path: string[], seen = blocks): void => {
      for (const b of blocks) {
        if (b.blockType !== "VAR_STAT") continue;
        const own = `__STAT__${path.join("__")}__`.toUpperCase();
        this.statics.set(b, own);
        this.ast.globalVarBlocks.push({
          ...b,
          blockType: "VAR_GLOBAL",
          declarations: b.declarations.flatMap((d) =>
            d.names.map((n, i) => ({
              ...d,
              names: [`${own}${n.toUpperCase()}`],
              declaredNames: [
                [...path, d.declaredNames?.[i] ?? n].join(".").toUpperCase(),
              ],
              ...(d.initialValue && {
                initialValue: withConstants(d.initialValue, seen),
              }),
              ofMethod: true as const,
            })),
          ),
        });
      }
    };
    for (const f of this.ast.functions) hoist(f.varBlocks, [f.name]);
    for (const fb of this.ast.functionBlocks) {
      if (!fb.ofProgram)
        hoist(fb.varBlocks, [fb.name], this.allBlocks(fb.name.toUpperCase()));
      for (const m of fb.methods)
        hoist(
          m.varBlocks,
          [fb.name, m.name],
          [...m.varBlocks, ...this.allBlocks(fb.name.toUpperCase())],
        );
    }
    // a program's instance is the only one, as in CODESYS: its own variables; more instances share them
    for (const p of this.ast.programs)
      if (
        this.programInstances().filter((i) => i.type === p.name.toUpperCase())
          .length > 1
      )
        hoist(p.varBlocks, [p.name]);
  }

  private allGlobalBlocks(): VarBlock[] {
    // a configuration's or resource's globals may also be among the unit's (lowered there): each block once
    return [
      ...new Set([
        ...this.ast.globalVarBlocks,
        ...this.ast.configurations.flatMap((c) => [
          ...c.varBlocks,
          ...c.resources.flatMap(
            (r) => (r as { varBlocks?: VarBlock[] }).varBlocks ?? [],
          ),
        ]),
      ]),
    ];
  }

  private writeTypes(): void {
    // every structure and block declared first: a reference or in-out may name one written later
    for (const td of this.ast.types)
      if (td.definition.kind === "StructDefinition")
        this.h.push(
          `${td.definition.union ? "union" : "struct"} ${td.name.toUpperCase()};`,
        );
    for (const f of this.ast.functionBlocks)
      if (!f.ofProgram) this.h.push(`struct ${f.name.toUpperCase()};`);
    for (const p of this.ast.programs)
      this.h.push(`struct ${p.name.toUpperCase()};`);
    this.h.push("");
    // enumerations first, as constants; then the structures in an order where each follows those it holds
    for (const td of this.ast.types) {
      const d = td.definition;
      if (d.kind !== "EnumDefinition") continue;
      const base =
        ELEM[d.baseType?.name.toUpperCase() ?? "INT"]?.cpp ?? "int16_t";
      let next = 0n;
      for (const m of d.members) {
        const v = m.value ? this.constValue(m.value) : next;
        if (v === undefined)
          throw new Unsupported(`enumeration value ${td.name}.${m.name}`);
        this.h.push(
          `constexpr ${base} ${td.name.toUpperCase()}__${m.name.toUpperCase()} = ${v};`,
        );
        this.enumConsts.set(m.name.toUpperCase(), v);
        this.enumConsts.set(
          `${td.name.toUpperCase()}.${m.name.toUpperCase()}`,
          v,
        );
        next = v + 1n;
      }
    }
    for (const td of this.ast.types)
      this.each(`type ${td.name}`, () =>
        this.writeStruct(td.name.toUpperCase()),
      );
  }

  /** Structures and blocks, each after those it holds. */
  private written = new Set<string>();
  private writeDep(name: string): void {
    const fb = this.fbs.get(name);
    if (fb) this.writeFbStruct(fb);
    else if (this.types.has(name)) this.writeStruct(name);
  }

  private writeStruct(name: string): void {
    {
      if (this.written.has(name)) return;
      this.written.add(name);
      const td = this.types.get(name)!;
      if (td.definition.kind !== "StructDefinition") return;
      if (td.definition.overlap && !this.relLayout(name))
        throw new Unsupported(`OVERLAP ${name}`);
      for (const f of td.definition.fields)
        this.depsOf(this.resolve(f.type)).forEach((n) => this.writeDep(n));
      const lay = this.relLayout(name);
      if (lay) {
        // its bytes, each member at its own place in them
        const n = lay.extra.length
          ? `plc::max_of(${[String(lay.size), ...lay.extra].join(", ")})`
          : String(lay.size);
        this.h.push(
          `struct ${name} { ${lay.holdsBlock ? "alignas(8) " : ""}uint8_t raw[${n}]; };`,
          "",
        );
        return;
      }
      // a structure that EXTENDS another: a C++ struct derived from it, so it is one wherever its base is wanted
      const base = td.definition.extends?.toUpperCase();
      if (base) this.writeDep(base);
      // a UNION (CODESYS): its members share one memory, as large as the largest (C++'s union, its size and alignment)
      this.h.push(
        td.definition.union
          ? `union ${name} {`
          : base
            ? `struct ${name} : ::${base} {`
            : `struct ${name} {`,
      );
      for (const f of td.definition.fields) {
        if (base && f.inheritedFrom) continue;
        if (f.addressKind === "partly") {
          for (const n of f.names)
            this.h.push(`    uint32_t ${this.id(n.toUpperCase())}__AT;`);
          continue;
        }
        // a member at a direct address (CODESYS "AT Declaration": every variable of the type uses the same memory):
        // outside the structure, at its address (directMember)
        if (f.addressKind === "direct") continue;
        if (f.address) throw new Unsupported(`relative location in ${name}`);
        for (const n of f.names)
          this.h.push(`    ${this.decl(this.resolve(f.type), this.id(n))};`);
      }
      this.h.push("};", "");
    }
  }

  private depsOf(t: T): string[] {
    if (t.k === "struct" || t.k === "fb") return [t.name];
    if (t.k === "array") return this.depsOf(t.of);
    return [];
  }

  /** Members declared, the constants noted. A VAR_INPUT CONSTANT is the caller's to set: not one of them. */
  private members(
    type: string,
    vars: { d: VarDeclaration; name: string; t: T; block: VarBlock }[],
  ): string[] {
    return vars
      .filter((v) => !v.d.address)
      .map((v) => {
        const id = this.id(v.name);
        if (v.block.isConstant && v.block.blockType !== "VAR_INPUT")
          this.constMembers.add(`${type}.${id}`);
        return `    ${this.decl(v.t, id)};`;
      });
  }

  private varsOf(
    blocks: VarBlock[],
    kinds?: string[],
  ): { d: VarDeclaration; name: string; t: T; block: VarBlock }[] {
    const out: { d: VarDeclaration; name: string; t: T; block: VarBlock }[] =
      [];
    for (const b of blocks) {
      if (kinds && (!kinds.includes(b.blockType) || this.statics.has(b)))
        continue; // (a static variable is in no instance)
      for (const d of b.declarations)
        for (const n of d.names)
          out.push({
            d,
            name: n.toUpperCase(),
            t: this.resolve(d.type),
            block: b,
          });
    }
    return out;
  }

  private writeFbStructs(): void {
    for (const fb of this.ast.functionBlocks)
      if (!fb.ofProgram)
        this.each(`block ${fb.name}`, () => this.writeFbStruct(fb));
  }

  private writeFbStruct(fb: FunctionBlockDeclaration): void {
    {
      const name = fb.name.toUpperCase();
      if (this.written.has(name)) return;
      this.written.add(name);
      const base = this.baseOf(name);
      if (base) this.writeDep(base);
      const vars = this.varsOf(fb.varBlocks, [
        "VAR_INPUT",
        "VAR_OUTPUT",
        "VAR",
        "VAR_STAT",
      ]);
      for (const v of vars)
        for (const dep of this.depsOf(v.t)) this.writeDep(dep);
      // a numbered type's root holds the number, first: what a dispatcher reads through any reference to it
      const typeNo =
        this.typeIds.has(name) && !base ? ["    uint16_t TYPE__;"] : [];
      const tasked =
        this.taskedTypes.has(name) &&
        !this.chain(name)
          .slice(1)
          .some((q) => this.taskedTypes.has(q.name.toUpperCase()))
          ? ["    uint8_t TASKED__;"]
          : [];
      this.h.push(
        `struct ${name}${base ? ` : ::${base}` : ""} {`,
        ...typeNo,
        ...this.members(name, vars),
        ...this.partlyMembers(vars),
        ...this.inOutMembers(fb.varBlocks),
        ...this.edgeMembers(fb.varBlocks),
        ...tasked,
        ...this.cppMembers(name),
        "};",
        "",
      );
    }
  }

  private writeProgramStructs(): void {
    for (const p of this.ast.programs)
      this.each(`program ${p.name}`, () => {
        const name = p.name.toUpperCase();
        const all = this.varsOf(p.varBlocks, [
          "VAR_INPUT",
          "VAR_OUTPUT",
          "VAR",
          "VAR_TEMP",
          "VAR_STAT",
        ]);
        this.h.push(
          `struct ${name} {`,
          ...this.members(name, all),
          ...this.partlyMembers(all),
          ...this.inOutMembers(p.varBlocks),
          ...this.edgeMembers(p.varBlocks),
          ...this.cppMembers(name),
          "};",
          "",
        );
      });
  }

  /** A variable AT %I*, %Q*, %M*: the address VAR_CONFIG gives this instance's (plc::at_bit has the form). */
  private partlyMembers(vars: { d: VarDeclaration; name: string }[]): string[] {
    return vars
      .filter((v) => v.d.addressKind === "partly")
      .map((v) => `    uint32_t ${this.id(v.name)}__AT;`);
  }

  /** A block's or structure's member declared AT %I*, %Q*, %M*: its declaration. */
  private partlyMember(t: T, name: string): VarDeclaration | undefined {
    if (t.k === "fb")
      return this.varsOf(this.allBlocks(t.name)).find(
        (v) => v.name === name && v.d.addressKind === "partly",
      )?.d;
    if (t.k !== "struct") return undefined;
    const td = this.types.get(t.name);
    if (td?.definition.kind !== "StructDefinition") return undefined;
    return td.definition.fields.find(
      (f) =>
        f.addressKind === "partly" &&
        f.names.some((n) => n.toUpperCase() === name),
    );
  }

  /** A structure's member at a direct address (CODESYS "AT Declaration"): its place, which every variable of the type shares. */
  private directMember(t: T, name: string): Place | undefined {
    if (t.k !== "struct") return undefined;
    const td = this.types.get(t.name);
    if (td?.definition.kind !== "StructDefinition") return undefined;
    const f = td.definition.fields.find(
      (x) =>
        x.addressKind === "direct" &&
        x.names.some((n) => n.toUpperCase() === name),
    );
    return f ? this.located(f.address!, this.resolve(f.type)) : undefined;
  }

  /** The variable at the address in `at` (a uint32_t: a byte's offset, or 0x80000000 | byte * 8 + bit). */
  private partlyPlace(at: string, t: T): Place {
    if (t.k !== "elem" && t.k !== "enum")
      throw new Unsupported(`a ${t.k} at a partly specified location`);
    if (isBoolT(t))
      return {
        k: "prop",
        get: `plc::at_bit(ctx, ${at})`,
        set: (v) => `plc::at_bit_set(ctx, ${at}, (uint8_t)((${v}) != 0))`,
        t,
      };
    return { k: "raw", ptr: `(ctx.ram + ${at})`, t };
  }

  /**
   * VAR_CONFIG (IEC 61131-3 6.8.1): each path from a program instance; an address for a variable AT %I*, %Q*, %M*
   * (6.5.5.4), its initial value at that address; an initial value for any other. Every variable AT %I*, %Q*, %M* of
   * the instances needs one (6.5.5.4: "It is an error if any of the full specifications ... is missing").
   */
  private writeVarConfig(): void {
    const entries = [
      ...new Set([
        ...(this.ast.varConfigBlocks ?? []),
        ...this.ast.configurations.flatMap((c) => c.varConfigBlocks ?? []),
      ]),
    ].flatMap((b) => b.entries);
    const resources = new Set(this.instances.map((i) => i.res));
    const configured = new Set<string>();
    // the entries without an address that give an initial value (Main.b : Box := (h := ...)), by path
    const given: { key: string; init: Expression }[] = [];
    const resolved = entries.map((e) => {
      this.at = e.sourceSpan;
      let steps = e.path;
      const nm = (k: number) => {
        const x = steps[k];
        return x && "name" in x ? x.name.toUpperCase() : undefined;
      };
      const n0 = nm(0),
        n1 = nm(1);
      let inst = n1
        ? this.instances.find((i) => i.inst === `${n0}.${n1}`)
        : undefined;
      if (inst) steps = steps.slice(2);
      else if ((inst = this.instances.find((i) => i.inst === n0)))
        steps = steps.slice(1);
      else if (
        n1 &&
        resources.has(n0) &&
        (inst = this.instances.find((i) => i.inst === n1))
      )
        steps = steps.slice(2);
      // the program's name for its one instance, as CODESYS writes the path (PLC_PRG.v.open)
      else if (this.instances.filter((i) => i.type === n0).length === 1) {
        inst = this.instances.find((i) => i.type === n0)!;
        steps = steps.slice(1);
      } else
        throw new Refused(
          `VAR_CONFIG: ${n0} is not a program instance of the tasks`,
        );
      let cpp = `IMG.${inst.cpp}`,
        key = inst.inst,
        t: T = { k: "fb", name: inst.type },
        partly: VarDeclaration | undefined;
      // each level's declaration on the way, with the names after it (an initializer there may give the member's value)
      const decls: {
        init: Expression | undefined;
        key: string;
        names: (string | undefined)[];
      }[] = [];
      const names = steps.map((s) =>
        "name" in s ? s.name.toUpperCase() : undefined,
      );
      // RETAIN on the way down (the bytecode's layout walk: the instance's, then each level's own section)
      let retain = !!inst.retain;
      // the path so far as the IDE shows it: the instance, then the names as written
      let sh = inst.inst;
      for (const [k, s] of steps.entries()) {
        if (!("name" in s)) {
          // vs[0, 1] or vs[0][1]: as many dimensions as it gives
          if (t.k !== "array")
            throw new Refused(`VAR_CONFIG: ${sh} is not an array`);
          if (s.subscripts.length > t.dims.length)
            throw new Unsupported("VAR_CONFIG: a subscript");
          sh += `[${s.subscripts.map((x) => this.constInt(x)).join(", ")}]`;
          const at: Extract<T, { k: "array" }> = t;
          s.subscripts.forEach((x, j) => {
            const i = this.constInt(x);
            cpp += `[${i - at.dims[j]!.lo}]`;
            key += `[${i}]`;
          });
          t =
            s.subscripts.length === at.dims.length
              ? at.of
              : {
                  k: "array",
                  dims: at.dims.slice(s.subscripts.length),
                  of: at.of,
                };
          continue;
        }
        const f = s.name.toUpperCase();
        if (
          t.k === "fb" &&
          !this.varsOf(this.allBlocks(t.name)).some((v) => v.name === f)
        )
          throw new Refused(
            `VAR_CONFIG: ${sh} has no variable ${s.declaredName}`,
          );
        if (t.k !== "fb" && t.k !== "struct")
          throw new Refused(
            `VAR_CONFIG: ${sh} is ${this.typeShown(t)}, which has no ${s.declaredName}`,
          );
        const pd = this.partlyMember(t, f);
        if (pd && k === steps.length - 1) partly = pd;
        const rest = names.slice(k + 1);
        const ownVar =
          t.k === "fb"
            ? this.varsOf(this.allBlocks(t.name)).find((v) => v.name === f)
            : undefined;
        if (ownVar?.block.isRetain) retain = true;
        const own =
          t.k === "fb"
            ? ownVar?.d
            : t.k === "struct"
              ? (() => {
                  const td = this.types.get(t.name);
                  return td?.definition.kind === "StructDefinition"
                    ? td.definition.fields.find((x) =>
                        x.names.some((n) => n.toUpperCase() === f),
                      )
                    : undefined;
                })()
              : undefined;
        t = this.memberT(t, f);
        cpp += `.${this.id(f)}`;
        key += `.${f}`;
        sh += `.${s.declaredName}`;
        decls.push({ init: own?.initialValue, key, names: rest });
      }
      const d = e.declaration;
      if (!partly && !d.address && d.initialValue)
        given.push({ key, init: d.initialValue });
      // the path as written (Main.v.open), for the messages
      const shown = e.path
        .map((x) =>
          "name" in x
            ? x.declaredName
            : `[${x.subscripts.map((y) => this.constInt(y)).join(", ")}]`,
        )
        .join(".")
        .replace(/\.\[/g, "[");
      return { e, cpp, key, t, partly, decls, shown, retain };
    });
    // the rules of VAR_CONFIG (IEC 61131-3 6.8.1, 6.5.5.4), as the IDE checks them
    const seen = new Set<string>();
    for (const { e, key, t, partly, shown } of resolved) {
      this.at = e.sourceSpan;
      const d = e.declaration;
      if (seen.has(key)) throw new Refused(`VAR_CONFIG gives ${shown} twice`);
      seen.add(key);
      // "the data type declared for a variable in a VAR_CONFIG ... the same as the data type declared for the variable"
      const given = this.resolve(d.type);
      if (this.decl(given, "").trim() !== this.decl(t, "").trim())
        throw new Refused(
          `${shown} is ${this.typeShown(t)}, not ${this.typeShown(given)}`,
        );
      if (!partly || !d.address) continue;
      const area = partly.address?.replace(/\s+/g, "")[1]?.toUpperCase();
      const at = d.address.replace(/\s+/g, "").toUpperCase();
      if (area && at[1] !== area)
        throw new Refused(
          `${shown} is declared AT %${area}*: its address is an %${area} address, not ${d.address}`,
        );
      this.inArea(at, t);
      if (at[1] === "I") {
        if (
          !this.zeroInit(d.initialValue) ||
          !this.zeroInit(partly.initialValue)
        )
          throw new Refused(
            `${at} is an input, read from the hardware every cycle: ${shown} has no initial value`,
          );
        if (this.retainOf(partly))
          throw new Refused(
            `${at} is an input, read from the hardware every cycle: ${shown} cannot be RETAIN`,
          );
      }
    }
    // the initializers first (a variable's whole value), then the addresses and the values at them
    for (const { e, cpp, key, t, partly, decls, retain } of [
      ...resolved.filter((r) => !r.partly),
      ...resolved.filter((r) => r.partly),
    ]) {
      this.at = e.sourceSpan;
      const d = e.declaration;
      if (partly) {
        if (!d.address)
          throw new Refused(
            `VAR_CONFIG: ${key} is declared AT %${partly.address?.[1] ?? ""}*: give it an address`,
          );
        const loc = this.located(d.address, t);
        const enc =
          loc.k === "bit"
            ? `(uint32_t)(0x80000000u | ((${loc.at}) * 8 + ${loc.bit}))`
            : `(uint32_t)(${(loc as { at: string }).at})`;
        this.c.push(`    ${cpp}__AT = ${enc};`);
        configured.add(key);
        this.addLeaves(key, t, null, loc, retain && !/^%I/i.test(d.address));
        // the most specific initial value (IEC 61131-3 6.8.1): this entry's; else, from the outermost level in, the
        // initializer of each variable that holds it (VAR_CONFIG's for it, else its declaration's): one that names the
        // next member gives that member whole, its members not named at their type's values; else its type's
        const levelInit = (k: number) =>
          given.find((g) => g.key === decls[k]!.key)?.init ?? decls[k]!.init;
        let init: Expression | undefined = d.initialValue;
        if (!init) {
          let found = false;
          for (let k = 0; k < decls.length - 1 && !found; k++) {
            let x = levelInit(k);
            if (x?.kind !== "StructInitializerExpression") continue;
            for (const [j, n] of decls[k]!.names.entries()) {
              const el: Expression | undefined =
                n && x?.kind === "StructInitializerExpression"
                  ? x.elements.find((y) => y.name.toUpperCase() === n)?.value
                  : undefined;
              if (!el) {
                if (j > 0) x = undefined;
                break;
              }
              x = el;
              found = true;
            }
            if (found)
              init =
                x === undefined || x.kind === "StructInitializerExpression"
                  ? undefined
                  : x;
          }
          init ??= partly.initialValue;
        }
        if (init && !/^%I/i.test(d.address)) this.assignInit("    ", loc, init);
        continue;
      }
      if (d.address)
        throw new Refused(
          `VAR_CONFIG: ${key} AT ${d.address}: VAR_CONFIG gives a location only to a variable declared AT %I*, %Q* or %M* (IEC 61131-3 6.5.5.4)`,
        );
      // (an instance is not built twice: FB_Init has run)
      if (
        t.k === "fb" &&
        d.initialValue?.kind === "StructInitializerExpression" &&
        this.chain(t.name).some((q) => ownMethod(q, FB_INIT))
      )
        this.initMembers("    ", { k: "lv", cpp, t }, d.initialValue);
      else if (d.initialValue)
        this.assignInit("    ", { k: "lv", cpp, t }, d.initialValue);
    }
    // every variable AT %I*, %Q*, %M* of the instances has its address
    const missing = new Map<VarDeclaration, string[]>();
    const lacks = (d: VarDeclaration, k: string): void => {
      missing.set(d, [...(missing.get(d) ?? []), `${k} AT ${d.address}`]);
    };
    const walk = (t: T, key: string, depth: number): void => {
      if (depth > 32) return;
      if (t.k === "array") {
        const at = t;
        const each = (j: number, k: string): void => {
          if (j === at.dims.length) {
            walk(at.of, k, depth + 1);
            return;
          }
          for (let i = at.dims[j]!.lo; i <= at.dims[j]!.hi; i++)
            each(j + 1, `${k}[${i}]`);
        };
        each(0, key);
        return;
      }
      if (t.k === "struct") {
        const td = this.types.get(t.name);
        if (td?.definition.kind !== "StructDefinition") return;
        for (const f of td.definition.fields)
          for (const n of f.names) {
            const k = `${key}.${n.toUpperCase()}`;
            if (f.addressKind === "partly") {
              if (!configured.has(k)) lacks(f, k);
            } else if (!f.address) walk(this.resolve(f.type), k, depth + 1);
          }
        return;
      }
      if (t.k !== "fb") return;
      for (const v of this.varsOf(this.allBlocks(t.name), [
        "VAR",
        "VAR_INPUT",
        "VAR_OUTPUT",
      ])) {
        if (v.d.addressKind === "partly") {
          if (!configured.has(`${key}.${v.name}`))
            lacks(v.d, `${key}.${v.name}`);
          continue;
        }
        if (!v.d.address) walk(v.t, `${key}.${v.name}`, depth + 1);
      }
    };
    for (const i of this.instances) walk({ k: "fb", name: i.type }, i.inst, 0);
    // each at the member's declaration
    const at = this.at;
    for (const [d, paths] of missing) {
      this.at = d.sourceSpan;
      this.fail(
        `VAR_CONFIG gives no address to ${paths.join(", ")}: every instance needs one (IEC 61131-3 6.5.5.4)`,
      );
    }
    this.at = at;
  }

  /** A block's or program's VAR_IN_OUT: the address of the variable its last call gave, NULL before (a fault). */
  private inOutMembers(blocks: VarBlock[]): string[] {
    return this.varsOf(blocks, ["VAR_IN_OUT"]).map(
      (v) =>
        `    ${this.decl(v.t, v.t.k === "open" ? this.id(v.name) : `(*${this.id(v.name)})`)};`,
    );
  }

  /** A program instance's member of the image; a global variable may have its name. */
  private instanceId(inst: string): string {
    const global = this.allGlobalBlocks().some((b) =>
      b.declarations.some((d) => d.names.some((n) => n.toUpperCase() === inst)),
    );
    return this.id(inst).replace(/\./g, "__") + (global ? "__INSTANCE" : "");
  }
  private programInstances(): Inst[] {
    const all = (this.model?.configurations ?? []).flatMap((c) =>
      c.resources.flatMap((r) =>
        r.tasks.flatMap((t) => t.programInstances.map((p) => ({ r, t, p }))),
      ),
    );
    const count = new Map<string, number>();
    for (const { p } of all)
      count.set(
        p.instanceName.toUpperCase(),
        (count.get(p.instanceName.toUpperCase()) ?? 0) + 1,
      );
    return all.map(({ r, t, p }) => {
      // Figure 28's STATION_1.P1 and STATION_2.P1: the resource's name tells them apart
      const n = p.instanceName.toUpperCase(),
        inst = (count.get(n) ?? 0) > 1 ? `${r.name.toUpperCase()}.${n}` : n;
      return {
        inst,
        type: p.programType.toUpperCase(),
        task: t.name.toUpperCase(),
        cpp: this.instanceId(inst),
        res: r.name.toUpperCase(),
        ...(p.connections?.length ? { conns: p.connections } : {}),
        ...(p.retain ? { retain: true } : {}),
      };
    });
  }

  private taskList(instances: Inst[]): ListedTask[] {
    const out: ListedTask[] = [];
    // each resource's tasks in their order, the freewheeling task (the programs without WITH) after every other
    const listed = (this.model?.configurations ?? []).flatMap((c) =>
      c.resources.flatMap((r) => r.tasks.map((t) => ({ r, t }))),
    );
    const free = (x: { t: TaskDecl }) => (x.t.kind === "freewheeling" ? 1 : 0);
    for (const { r, t } of [...listed].sort((a, b) => free(a) - free(b))) {
      this.checkInterval(t);
      for (const b of t.blocks ?? [])
        this.addTasked(t.name.toUpperCase(), r.name.toUpperCase(), b);
      const kind = t.kind ?? "cyclic";
      out.push({
        name: t.name.toUpperCase(),
        written: t.name,
        fn: `task_${this.id(t.name.toUpperCase())}`,
        kind,
        intervalUs:
          kind === "freewheeling"
            ? 0
            : Math.round((t.interval?.nanoseconds ?? 0) / 1000),
        priority: t.priority ?? (kind === "freewheeling" ? 255 : out.length),
        ...(t.core !== undefined ? { core: t.core } : {}),
        ...(t.stack !== undefined ? { stack: t.stack } : {}),
        ...(t.stopOnStuck !== undefined ? { stopOnStuck: t.stopOnStuck } : {}),
        ...(t.restartOnFault !== undefined
          ? { restartOnFault: t.restartOnFault }
          : {}),
        programs: instances.filter((i) => i.task === t.name.toUpperCase()),
        ...(t.single ? { single: t.single } : {}),
      });
    }
    return out;
  }

  /** A task's interval: whole µs, from the controller's shortest to an hour (the controllers count it in µs in 32
   *  bits); an event task may have none, a freewheeling task has none (the bytecode's genTasks). */
  private checkInterval(t: TaskDecl): void {
    const kind = t.kind ?? "cyclic",
      ns = t.interval?.nanoseconds ?? 0;
    if (kind === "freewheeling" || (kind === "event" && ns === 0)) return;
    const min = this.limits.minIntervalUs ?? 1000,
      us = ns / 1000;
    if (Number.isInteger(us) && us >= min && us <= 3_600_000_000) return;
    const shown = (x: number) => (x < 1000 ? `${x} µs` : `${x / 1000} ms`);
    throw new Refused(
      `task ${t.name}: its interval must be ${shown(min)} to 1 hour on this controller${min >= 1000 ? " (a Linux controller: from 100 µs)" : ""}`,
    );
  }

  /** The data image: the %I, %Q, %M areas, then the globals and the program instances (design 6.3; a stable place
   *  per variable across changes is the IDE's layout planner's, later). */
  /** `P2 : G(FB1 WITH SLOW_1)`: the instance and its three copies. */
  private addTasked(task: string, res: string, b: TaskedBlock): void {
    const cands = this.instances.filter(
      (i) => i.inst === b.program || i.inst.endsWith(`.${b.program}`),
    );
    const inst = cands.find((i) => i.res === res) ?? cands[0];
    if (!inst) throw new Unsupported(`no program instance ${b.program}`);
    const fb = b.fbType.toUpperCase(),
      n = this.id(b.instance.toUpperCase());
    const copy = (what: string) => `IMG.${inst.cpp}__${what}_${n}`;
    this.tasked.push({
      task,
      inst,
      fb,
      at: `IMG.${inst.cpp}.${n}`,
      run: copy("RUN"),
      inbox: copy("INBOX"),
      outbox: copy("OUTBOX"),
      inputs: b.inputs.map((x) => this.id(x.toUpperCase())),
    });
  }

  /**
   * A task: each program with its connections (Table 62 8a to 9b: the inputs set before its run, the outputs copied
   * after), and the copies of the instances tasks of their own run; then the instances this task runs (6.8.2 e, g), as
   * the bytecode's genTasks: before the program, the outbox into its instance but the inputs; after it, the inputs to
   * the inbox; the block's task takes the inputs from the inbox, runs its copy and puts it whole in the outbox.
   */
  private writeTask(t: ListedTask): void {
    this.scope = { pou: "", kind: "init", vars: new Map() };
    // an event's BOOL is named by its address, which 0 cannot be (the bytecode's compiler.ts single)
    if (t.single?.kind === "VariableExpression") {
      let pl: Place | undefined;
      try {
        pl = this.place(t.single);
      } catch {
        pl = undefined;
      }
      if (
        pl?.k === "mem" &&
        /^0x0$/i.test(pl.at.trim()) &&
        canon(pl.t) === "BOOL"
      )
        throw new Refused(
          `task ${t.name}: SINGLE: a BOOL AT %IB0 is the whole byte at address 0, which an event cannot name (0 is the null reference); declare it AT %IX0.0, one bit`,
        );
    }
    this.beginBody(t.fn, t.name, []);
    this.c.push(`void ${t.fn}(plc::Ctx& ctx) {`, `    //@calls ${t.fn}`);
    const inputs = (b: Tasked, to: string, from: string) =>
      b.inputs.map(
        (n) => `    plc::copy(&${to}.${n}, &${from}.${n}, sizeof ${to}.${n});`,
      );
    for (const p of t.programs) {
      const mine = this.tasked.filter((b) => b.inst === p);
      for (const b of mine)
        this.c.push(
          `    { const ::${b.fb} keep_ = ${b.at}; ${b.at} = ${b.outbox};`,
          ...inputs(b, b.at, "keep_"),
          `    ${b.at}.TASKED__ = 1; }`,
        );
      for (const c of (p.conns ?? []).filter((x) => x.direction === "input"))
        this.connect(p, c);
      this.c.push(`    ${this.fn(`${p.type}__body`)}(ctx, &IMG.${p.cpp});`);
      for (const b of mine) this.c.push(...inputs(b, b.inbox, b.at));
      for (const c of (p.conns ?? []).filter((x) => x.direction === "output"))
        this.connect(p, c);
    }
    for (const b of this.tasked.filter((x) => x.task === t.name))
      this.c.push(
        ...inputs(b, b.run, b.inbox),
        `    ${this.fn(`${b.fb}__body`)}(ctx, &${b.run});`,
        `    ${b.outbox} = ${b.run};`,
      );
    this.c.push("}", "");
    // an event task's SINGLE as the scheduler samples it (IEC 61131-3 Annex A, Data_Source); none: FALSE, never an edge
    if (t.kind === "event")
      this.c.push(
        `uint8_t ${t.fn}__event(plc::Ctx& ctx) {`,
        `    (void)ctx; return ${t.single ? this.cond(t.single) : "0"} ? 1 : 0;`,
        "}",
        "",
      );
  }

  /** `x1 := %IX1.1` (set before the program's run), `OUT1 => w` (copied after it). */
  private connect(p: Inst, c: ProgramConnection): void {
    const name = c.name.toUpperCase();
    const v = this.varsOf(this.programs.get(p.type)!.varBlocks, [
      c.direction === "input" ? "VAR_INPUT" : "VAR_OUTPUT",
    ]).find((x) => x.name === name);
    if (!v) throw new Unsupported(`connection ${name}`);
    if (v.t.k !== "elem" && v.t.k !== "enum")
      throw new Unsupported(`a connection of ${v.t.k}`);
    const self: Place = {
      k: "lv",
      cpp: `IMG.${p.cpp}.${this.id(name)}`,
      t: v.t,
    };
    if (c.direction === "input")
      this.c.push(`    ${this.store(self, this.expr(c.value, v.t))};`);
    else {
      const to = this.place(c.value);
      this.c.push(`    ${this.store(to, this.load(self))};`);
    }
  }

  private writeImage(instances: Inst[]): void {
    this.h.push("struct Image {", `    uint8_t io[${DATA_BASE}];`);
    for (const b of this.allGlobalBlocks()) {
      for (const d of b.declarations) {
        for (const n of d.names) {
          const name = n.toUpperCase(),
            t = this.resolve(d.type);
          if (this.globals.has(name)) continue; // declared again where it is lowered: one variable
          if (b.isRetain) this.retainGlobals.add(name);
          if (d.address) {
            this.globals.set(name, {
              cpp: "",
              t,
              located: this.located(d.address, t),
            });
            continue;
          }
          this.globals.set(name, { cpp: `IMG.${this.id(name)}`, t });
          if (b.isConstant) this.constMembers.add(`Image.${this.id(name)}`);
          this.h.push(`    ${this.decl(t, this.id(name))};`);
        }
      }
    }
    for (const i of instances) this.h.push(`    ::${i.type} ${i.cpp};`);
    for (const b of this.tasked)
      for (const x of [b.run, b.inbox, b.outbox])
        this.h.push(`    ::${b.fb} ${x.slice(4)};`);
    if (this.dynamic)
      this.h.push(`    alignas(8) uint8_t HEAP__[${this.dynamicBytes()}];`);
    this.h.push("};", "");
    // the leaves: globals, then each instance's variables
    const staticPath = new Map(
      this.ast.globalVarBlocks.flatMap((b) =>
        b.declarations
          .filter((d) => d.ofMethod)
          .flatMap((d) =>
            d.names.map(
              (n, i) => [n, d.declaredNames![i]!.toUpperCase()] as const,
            ),
          ),
      ),
    );
    for (const [name, g] of this.globals)
      this.addLeaves(
        staticPath.get(name) ?? name,
        g.t,
        g.located ? null : this.id(name),
        g.located,
        this.retainGlobals.has(name),
      );
    for (const i of instances) {
      const p = this.programs.get(i.type)!;
      for (const v of this.varsOf(p.varBlocks, [
        "VAR_INPUT",
        "VAR_OUTPUT",
        "VAR",
        "VAR_STAT",
        "VAR_TEMP",
      ])) {
        if (v.d.addressKind === "partly") continue; // its leaf is VAR_CONFIG's
        const retain = this.memberRetain(!!i.retain, v);
        if (v.d.address) {
          this.addLeaves(
            `${i.inst}.${v.name}`,
            v.t,
            null,
            this.located(v.d.address, v.t),
            retain && !/^%I/i.test(v.d.address),
          );
          continue;
        }
        this.addLeaves(
          `${i.inst}.${v.name}`,
          v.t,
          `${i.cpp}.${this.id(v.name)}`,
          undefined,
          retain,
        );
      }
    }
  }

  /** The globals declared VAR_GLOBAL RETAIN. */
  private retainGlobals = new Set<string>();
  /**
   * Whether a member of a block or program instance is RETAIN: its own section's RETAIN; else the instance's, unless the
   * member is declared NON_RETAIN or is a block instance (or an array of them), which keeps its own declarations (IEC
   * 61131-3 6.5.6.2; the bytecode's KEEP_OWN).
   */
  private memberRetain(outer: boolean, v: { t: T; block: VarBlock }): boolean {
    const instance = (t: T): boolean =>
      t.k === "array"
        ? instance(t.of)
        : t.k === "fb" && !this.programs.has(t.name);
    if (v.block.isRetain) return true;
    return outer && !v.block.isNonRetain && !instance(v.t);
  }

  private addLeaves(
    path: string,
    t: T,
    access: string | null,
    located?: Place,
    retain = false,
  ): void {
    // a RETAIN leaf, a single bit (AT %MX0.3 : BOOL) as well
    const r = retain ? { retain: true as const } : {};
    if (located?.k === "mem" && this.holdsRel(t)) {
      this.rawLeaves(
        path,
        t,
        (off) => `mem:${located.at} + ${off}`,
        (off, bit) => `bit:${located.at} + ${off}:${bit}`,
        0,
        retain,
      );
      return;
    }
    if (located) {
      if (located.k === "bit")
        this.leaves.push({
          path,
          type: "BOOL",
          access: `bit:${located.at}:${located.bit}`,
          ...r,
        });
      else if (t.k === "elem" && located.k === "mem")
        this.leaves.push({
          path,
          type: LEAF_NAME[t.name] ?? t.name,
          access: `mem:${located.at}`,
          ...r,
        });
      else if (located.k === "mem")
        this.locatedLeaves(path, t, `(${located.at})`, retain);
      return;
    }
    if (access === null) return;
    switch (t.k) {
      case "elem":
        this.leaves.push({
          path,
          type: LEAF_NAME[t.name] ?? t.name,
          access,
          ...r,
        });
        return;
      case "enum":
        this.leaves.push({ path, type: t.base, access, ...r });
        return;
      case "string":
        this.leaves.push({
          path,
          type: t.wide ? "WSTRING" : "STRING",
          access,
          len: t.n,
          ...r,
        });
        return;
      case "array": {
        const start = this.leaves.length,
          runs = this.arrayRuns.length;
        const walk = (k: number, p: string, a: string) => {
          if (k === t.dims.length) {
            this.addLeaves(p, t.of, a, undefined, retain);
            return;
          }
          const d = t.dims[k]!;
          for (let i = d.lo; i <= d.hi; i++)
            walk(k + 1, `${p}[${i}]`, `${a}[${i - d.lo}]`);
        };
        walk(0, path, access);
        // one row for the array when its element's leaves all move with it (not at a fixed address)
        const fixed = this.leaves
          .slice(start)
          .some((l) => /^(bit:|mem:|at\|)/.test(l.access));
        if (this.leaves.length > start && !fixed)
          this.arrayRuns.splice(runs, 0, {
            start,
            end: this.leaves.length,
            path,
            dims: t.dims.map((d) => [d.lo, d.hi] as [number, number]),
            first: access + t.dims.map(() => "[0]").join(""),
          });
        return;
      }
      case "struct": {
        if (this.relLayout(t.name)) {
          this.rawLeaves(
            path,
            t,
            (off) => `raw:${access}.raw:${off}:-1`,
            (off, bit) => `raw:${access}.raw:${off}:${bit}`,
            0,
            retain,
          );
          return;
        }
        const td = this.types.get(t.name)!;
        if (td.definition.kind === "StructDefinition")
          for (const f of td.definition.fields)
            for (const n of f.names) {
              if (f.addressKind === "direct")
                this.addLeaves(
                  `${path}.${n.toUpperCase()}`,
                  this.resolve(f.type),
                  null,
                  this.located(f.address!, this.resolve(f.type)),
                );
              else if (f.addressKind !== "partly")
                this.addLeaves(
                  `${path}.${n.toUpperCase()}`,
                  this.resolve(f.type),
                  `${access}.${this.id(n.toUpperCase())}`,
                  undefined,
                  retain,
                );
            }
        return;
      }
      case "fb": {
        for (const v of this.varsOf(this.allBlocks(t.name), [
          "VAR_INPUT",
          "VAR_OUTPUT",
          "VAR",
          "VAR_STAT",
        ]))
          if (!v.d.address)
            this.addLeaves(
              `${path}.${v.d.ofMethod ? v.d.declaredNames![0]!.toUpperCase() : v.name}`,
              v.t,
              `${access}.${this.id(v.name)}`,
              undefined,
              this.memberRetain(retain, v),
            );
        return;
      }
    }
  }

  /** The leaves of a variable at a byte address (AT %MB0 : STRING, a structure, an array): each at the address plus
   *  its C++ offset, as the variable's own type lays it out there. */
  private locatedLeaves(path: string, t: T, at: string, retain: boolean): void {
    const r = retain ? { retain: true as const } : {};
    const size = (x: T) => `(uint32_t)sizeof(${this.decl(x, "").trim()})`;
    switch (t.k) {
      case "elem":
        this.leaves.push({
          path,
          type: LEAF_NAME[t.name] ?? t.name,
          access: `at|${at}|${size(t)}`,
          ...r,
        });
        return;
      case "enum":
        this.leaves.push({
          path,
          type: t.base,
          access: `at|${at}|${size(t)}`,
          ...r,
        });
        return;
      case "string":
        this.leaves.push({
          path,
          type: t.wide ? "WSTRING" : "STRING",
          access: `at|${at}|${size(t)}`,
          len: t.n,
          ...r,
        });
        return;
      case "array": {
        const walk = (k: number, p: string, off: string) => {
          if (k === t.dims.length) {
            this.locatedLeaves(p, t.of, off, retain);
            return;
          }
          const d = t.dims[k]!,
            inner = t.dims
              .slice(k + 1)
              .reduce((a, x) => a * (x.hi - x.lo + 1), 1);
          for (let i = d.lo; i <= d.hi; i++)
            walk(
              k + 1,
              `${p}[${i}]`,
              `${off} + ${(i - d.lo) * inner} * ${size(t.of)}`,
            );
        };
        walk(0, path, at);
        return;
      }
      case "struct": {
        const td = this.types.get(t.name)!;
        const cpp = this.decl(t, "").trim();
        if (td.definition.kind === "StructDefinition")
          for (const f of td.definition.fields)
            for (const n of f.names)
              if (f.addressKind === "direct")
                this.addLeaves(
                  `${path}.${n.toUpperCase()}`,
                  this.resolve(f.type),
                  null,
                  this.located(f.address!, this.resolve(f.type)),
                );
              else if (f.addressKind !== "partly")
                this.locatedLeaves(
                  `${path}.${n.toUpperCase()}`,
                  this.resolve(f.type),
                  `${at} + (uint32_t)__builtin_offsetof(${cpp}, ${this.id(n.toUpperCase())})`,
                  retain,
                );
        return;
      }
      default:
        throw new Unsupported(`a ${t.k} at a byte address in the leaf table`);
    }
  }

  /** The leaves of a structure with relative locations (or an array of them): each member at its byte or bit. */
  /** A structure with relative locations given to an ANY: one with a bit member is refused (as the bytecode refuses
   *  it); the others the bytecode describes and this writer does not yet. */
  private relDesc(name: string): never {
    if (
      [...this.relLayout(name)!.members.values()].some(
        (m) => m.bit !== undefined,
      )
    )
      throw new Refused(
        `${name} has a member that is one bit of a byte (AT %Xn.b), which an ANY input's type description cannot give`,
      );
    throw new Unsupported(
      `${name} has members at relative locations, which an ANY's type description cannot give yet`,
    );
  }

  private rawLeaves(
    path: string,
    t: T,
    byte: (off: number) => string,
    bitAt: (off: number, bit: number) => string,
    base: number,
    retain = false,
  ): void {
    if (t.k === "array") {
      const size = this.sizeOf(t.of);
      const walk = (k: number, p: string, off: number) => {
        if (k === t.dims.length) {
          this.rawLeaves(p, t.of, byte, bitAt, off, retain);
          return;
        }
        const d = t.dims[k]!,
          inner = t.dims
            .slice(k + 1)
            .reduce((a, x) => a * (x.hi - x.lo + 1), 1);
        for (let i = d.lo; i <= d.hi; i++)
          walk(k + 1, `${p}[${i}]`, off + (i - d.lo) * inner * size);
      };
      walk(0, path, base);
      return;
    }
    if (t.k === "struct" && this.relLayout(t.name)) {
      for (const [n, m] of this.relLayout(t.name)!.members) {
        if (m.bit !== undefined)
          this.leaves.push({
            path: `${path}.${n}`,
            type: "BOOL",
            access: bitAt(base + m.off, m.bit),
            ...(retain ? { retain: true as const } : {}),
          });
        else
          this.rawLeaves(
            `${path}.${n}`,
            m.t,
            byte,
            bitAt,
            base + m.off,
            retain,
          );
      }
      return;
    }
    if (t.k === "elem")
      this.leaves.push({
        path,
        type: LEAF_NAME[t.name] ?? t.name,
        access: byte(base),
        ...(retain ? { retain: true as const } : {}),
      });
  }

  /** One leaf's row of plc_leaves, its path after `prefix` (its array element's). */
  private leafRow(l: ModbeeLeaf, prefix: string): string {
    const path = l.path.slice(prefix.length);
    if (l.access.startsWith("raw:")) {
      const [, member, off, bit] = l.access.split(":");
      return `    {"${path}", "${l.type}", (uint32_t)__builtin_offsetof(Image, ${member}) + ${off}, ${bit === "-1" ? (ELEM[l.type]?.size ?? 1) : 1}, ${bit}, ${l.retain ? 1 : 0}},`;
    }
    // at|<offset>|<size>: C++ expressions, which hold "::"
    if (l.access.startsWith("at|")) {
      const [, at, size] = l.access.split("|");
      return `    {"${path}", "${l.type}", (uint32_t)(${at}), ${size}, -1, ${l.retain ? 1 : 0}},`;
    }
    const [kind, at, bit] = l.access.split(":");
    if (kind === "bit")
      return `    {"${path}", "${l.type}", ${at}, 1, ${bit}, ${l.retain ? 1 : 0}},`;
    if (kind === "mem")
      return `    {"${path}", "${l.type}", ${at}, ${ELEM[l.type]?.size ?? 1}, -1, ${l.retain ? 1 : 0}},`;
    return `    {"${path}", "${l.type}", (uint32_t)__builtin_offsetof(Image, ${l.access}), (uint32_t)sizeof(((Image*)0)->${l.access}), -1, ${l.retain ? 1 : 0}},`;
  }

  private writeLeafTable(): void {
    this.c.push("const plc_leaf plc_leaves[] = {");
    const rows: string[] = [];
    // an array's run first, then those of its first element's arrays (which start where it does)
    const runsAt = new Map<number, ArrayRun[]>();
    for (const r of this.arrayRuns)
      runsAt.set(r.start, [...(runsAt.get(r.start) ?? []), r]);
    const open = new Set<ArrayRun>();
    // the leaves from `from` to `to`, their paths after `prefix`; an array once, its first element's rows after it
    const emit = (from: number, to: number, prefix: string): void => {
      for (let i = from; i < to; ) {
        // not an array being expanded: one of a single element ends where its element does
        const run = runsAt.get(i)?.find((r) => !open.has(r) && r.end <= to);
        if (!run) {
          rows.push(this.leafRow(this.leaves[i]!, prefix));
          i++;
          continue;
        }
        const element = `${run.path}${run.dims.map(([lo]) => `[${lo}]`).join("")}`;
        const count = run.dims.reduce((n, [lo, hi]) => n * (hi - lo + 1), 1);
        const per = (run.end - run.start) / count;
        const at = rows.length;
        rows.push("");
        open.add(run);
        emit(run.start, run.start + per, element);
        open.delete(run);
        rows[at] =
          `    {"${run.path.slice(prefix.length)}", "${run.dims.map(([lo, hi]) => `[${lo}..${hi}]`).join("")}", (uint32_t)__builtin_offsetof(Image, ${run.first}), (uint32_t)sizeof(((Image*)0)->${run.first}), ${rows.length - at - 1}, 0},`;
        i = run.end;
      }
    };
    emit(0, this.leaves.length, "");
    this.c.push(...rows);
    this.c.push(`};`, `const uint32_t plc_leaf_count = ${rows.length};`, "");
    this.h.push(
      "// path, type, offset and size in the image, bit (-1: none), RETAIN (kept by path, type and size: IEC 61131-3 6.5.6).",
      "// An array is one row: type its index ranges (\"[1..3][0..1]\"), offset its first element's, size an element's,",
      "// bit the number of rows after it that are its first element's leaves (paths after the element's, offsets its",
      "// own); element k (in index order) has them at offset + k * size.",
      "struct plc_leaf { const char* path; const char* type; uint32_t offset, size; int bit; uint8_t retain; };",
      "extern const plc_leaf plc_leaves[];",
      "extern const uint32_t plc_leaf_count;",
      "",
    );
  }

  /**
   * VAR_ACCESS (IEC 61131-3 6.8.1; Table 47 9 in a PROGRAM, Table 62 10a to 10i in a CONFIGURATION): the names which
   * "some of the communication services specified in IEC 61131-5" reach variables by, as the IDE's declare.ts
   * accessPaths resolves and checks them. Each goes to plc_access: its name, type, place in the image (or, for a
   * constant, its value), and whether the services may write it (READ_ONLY when no direction is given, and always for
   * a CONSTANT). An access path names a directly represented variable, a global variable, or "any input, output, or
   * internal variable of a program or function block", an element of a structure or array; not VAR_TEMP,
   * VAR_EXTERNAL or VAR_IN_OUT; its declared type is the variable's (NOTE 2).
   */
  private writeAccess(): void {
    type Entry = { e: VarAccessEntry; resources: string[]; program?: string };
    const all: Entry[] = [
      ...this.ast.configurations.flatMap((c) =>
        (c.varAccessBlocks ?? []).flatMap((b) =>
          b.entries.map((e) => ({
            e,
            // a resource written without RESOURCE (Single_Resource_Decl) has no name a path begins with
            resources: c.resources
              .filter((r) => !r.implicit)
              .map((r) => r.name.toUpperCase()),
          })),
        ),
      ),
      ...this.ast.programs.flatMap((p) =>
        (p.varAccessBlocks ?? []).flatMap((b) =>
          b.entries.map((e) => ({
            e,
            resources: this.ast.configurations.flatMap((c) =>
              c.resources
                .filter((r) => !r.implicit)
                .map((r) => r.name.toUpperCase()),
            ),
            program: p.name.toUpperCase(),
          })),
        ),
      ),
    ];
    const rows: string[] = [],
      refused: [string, typeof this.at][] = [];
    const seen = new Set<string>();
    for (const { e, resources, program } of all)
      try {
        this.at = e.sourceSpan;
        const where = `VAR_ACCESS ${e.declaredName}`;
        if (seen.has(e.name.toUpperCase()))
          throw new Refused(`VAR_ACCESS: ${e.declaredName} is declared twice`);
        seen.add(e.name.toUpperCase());
        if (this.programs.has(e.type.name.toUpperCase()))
          throw new Refused(
            `${where}: a program instance is not a variable an access path names (IEC 61131-3 Data_Type_Access has no program or function block types)`,
          );
        const declared = this.resolve(e.type);
        if (declared.k === "fb")
          throw new Refused(
            `${where}: ${this.programs.has(declared.name) ? "a program" : "a function block"} instance is not a variable an access path names (IEC 61131-3 Data_Type_Access has no program or function block types)`,
          );
        const at = this.accessTarget(e, declared, resources, program, where);
        if (!at) continue;
        if (this.typeShown(at.t) !== this.typeShown(declared))
          throw new Refused(
            `${where}: ${at.shown} is ${this.typeShown(at.t)}, not ${this.typeShown(declared)} (IEC 61131-3 6.8.1 NOTE 2: the type is the one declared for the variable)`,
          );
        const rw = e.direction === "READ_WRITE";
        if (at.constant && rw)
          throw new Refused(
            `${where}: ${at.shown} is CONSTANT; its access path is READ_ONLY (IEC 61131-3 6.8.1)`,
          );
        const type = this.typeShown(at.t),
          name = e.declaredName;
        const pl = at.place;
        if (pl.k === "bit")
          rows.push(
            `    {"${name}", "${type}", ${pl.at}, 1, ${pl.bit}, ${rw ? 1 : 0}},`,
          );
        else if (pl.k === "mem")
          rows.push(
            `    {"${name}", "${type}", ${pl.at}, (uint32_t)sizeof(${this.decl(pl.t, "").trim()}), -1, ${rw ? 1 : 0}},`,
          );
        else if (pl.k === "lv") {
          const path = pl.cpp.replace(/^IMG\./, "");
          rows.push(
            `    {"${name}", "${type}", (uint32_t)__builtin_offsetof(Image, ${path}), (uint32_t)sizeof(((Image*)0)->${path}), -1, ${rw ? 1 : 0}},`,
          );
        } else if (pl.k === "part" && pl.of.k === "lv") {
          const path = pl.of.cpp.replace(/^IMG\./, "");
          const off = `(uint32_t)__builtin_offsetof(Image, ${path}) + ${Math.floor(pl.shift / 8)}`;
          rows.push(
            pl.width === 1
              ? `    {"${name}", "${type}", ${off}, 1, ${pl.shift % 8}, ${rw ? 1 : 0}},`
              : `    {"${name}", "${type}", ${off}, ${pl.width / 8}, -1, ${rw ? 1 : 0}},`,
          );
        } else
          throw new Unsupported(
            `VAR_ACCESS ${e.declaredName}: a place of kind ${pl.k}`,
          );
      } catch (x) {
        // each access path's error is shown, as ModBee's checker shows them
        if (x instanceof Refused) refused.push([x.message, e.sourceSpan]);
        else throw x;
      }
    if (refused.length) {
      for (const [message, at] of refused.slice(0, -1)) {
        this.at = at;
        this.fail(message);
      }
      this.at = refused[refused.length - 1]![1];
      throw new Refused(refused[refused.length - 1]![0]);
    }
    this.c.push(
      "const plc_access_path plc_access[] = {",
      ...rows,
      ...(rows.length ? [] : ["    {nullptr, nullptr, 0, 0, -1, 0},"]),
      "};",
      `const uint32_t plc_access_count = ${rows.length};`,
      "",
    );
    this.h.push(
      "// VAR_ACCESS: name, type, offset and size in the image, bit (-1: none), writable by the communication services",
      "struct plc_access_path { const char* name; const char* type; uint32_t offset, size; int bit; uint8_t writable; };",
      "extern const plc_access_path plc_access[];",
      "extern const uint32_t plc_access_count;",
      "",
    );
  }

  /** The variable an access path names: its place, type, whether it is a constant, the path as messages show it. */
  private accessTarget(
    e: VarAccessEntry,
    declared: T,
    resources: string[],
    program: string | undefined,
    where: string,
  ): { place: Place; t: T; constant: boolean; shown: string } | undefined {
    let steps = [...e.path];
    const nameOf = (x: AccessPathStep | undefined) =>
      x && "name" in x ? x.name.toUpperCase() : undefined;
    const instOf = (n: string) =>
      this.instances.find((i) => i.inst === n) ??
      (() => {
        const of = this.instances.filter((i) => i.type === n);
        return of.length === 1 && !this.instances.some((i) => i.inst === n)
          ? of[0]
          : undefined;
      })();
    const prog = program
      ? this.ast.programs.find((p) => p.name.toUpperCase() === program)
      : undefined;
    const ownVar = (n: string) =>
      !!prog &&
      prog.varBlocks.some((b) =>
        b.declarations.some((d) => d.names.some((x) => x.toUpperCase() === n)),
      );
    const known = (n: string) =>
      !!instOf(n) || this.globals.has(n) || ownVar(n);
    // a resource's name first (Access_Path), and STATION_1.P1 where two resources tell their instances apart
    const n0 = nameOf(steps[0]),
      n1 = nameOf(steps[1]);
    let head: Inst | undefined;
    if (n0 && n1 && this.instances.some((i) => i.inst === `${n0}.${n1}`)) {
      head = this.instances.find((i) => i.inst === `${n0}.${n1}`);
      steps = steps.slice(2);
    } else if (n0 && steps.length > 1 && resources.includes(n0) && !known(n0))
      steps = steps.slice(1);
    const first = steps[0]!;
    // a directly represented variable (Table 62 10b): the whole path
    if (!head && "direct" in first) {
      const addr = first.direct.replace(/\s+/g, "").toUpperCase();
      const m = /^%([IQM])([XBWDL]?)/.exec(addr)!;
      const width = (
        { "": 0, X: 0, B: 1, W: 2, D: 4, L: 8 } as Record<string, number>
      )[m[2]!]!;
      if (!width && this.typeShown(declared) !== "BOOL")
        throw new Refused(
          `${addr} is a bit address; the variable must be BOOL`,
        );
      if (width && (declared.k !== "elem" || declared.e.size !== width))
        throw new Refused(
          `${where}: ${addr} is ${width * 8} bits; ${this.typeShown(declared)} is not (IEC 61131-3 Table 16: the size prefix gives the size)`,
        );
      const place = this.located(addr, declared);
      // a variable declared at that address, of that size: its type (NOTE 2)
      if (width) {
        const at = (place as { at: string }).at;
        const other = this.leaves.find(
          (l) =>
            l.access === `mem:${at}` &&
            (ELEM[l.type]?.size ?? 0) === width &&
            l.type !== this.typeShown(declared),
        );
        if (other)
          throw new Refused(
            `${where}: ${addr} is declared ${other.type} (${other.path}), not ${this.typeShown(declared)} (IEC 61131-3 6.8.1 NOTE 2)`,
          );
      }
      return { place, t: declared, constant: false, shown: addr };
    }
    let place: Place,
      t: T,
      shown: string,
      constant = false,
      key: string | undefined;
    let rest = steps.slice(1);
    const hn = nameOf(first);
    if (head) {
      place = {
        k: "lv",
        cpp: `IMG.${head.cpp}`,
        t: { k: "fb", name: head.type },
      };
      t = place.t;
      shown = (e.path[1] as { declaredName: string }).declaredName;
      key = head.inst;
      rest = steps;
    } else if (hn && ownVar(hn)) {
      // the program's own variable (Prog_Access_Decl): in its instance, which must be one
      const insts = this.instances.filter(
        (i) => i.type === program && i.task !== undefined,
      );
      if (!insts.length) {
        this.warnings.push({
          message: `${where}: no task runs PROGRAM ${prog!.name}, so ${(first as { declaredName: string }).declaredName} names nothing`,
          line: e.sourceSpan?.startLine ?? 0,
          column: e.sourceSpan?.startCol ?? 0,
          ...(e.sourceSpan?.file ? { file: e.sourceSpan.file } : {}),
        });
        return undefined;
      }
      if (insts.length > 1)
        throw new Refused(
          `${where} in PROGRAM ${prog!.name}: the program runs as ${insts.map((i) => i.inst).join(", ")}, and the access name names one variable; declare it in the CONFIGURATION with the instance in its path`,
        );
      place = {
        k: "lv",
        cpp: `IMG.${insts[0]!.cpp}`,
        t: { k: "fb", name: insts[0]!.type },
      };
      t = place.t;
      shown = insts[0]!.inst;
      key = insts[0]!.inst;
      rest = steps;
    } else if (hn && instOf(hn)) {
      const inst = instOf(hn)!;
      if (!rest.length)
        throw new Refused(
          `${where}: ${inst.inst} is a program instance, not a variable`,
        );
      place = {
        k: "lv",
        cpp: `IMG.${inst.cpp}`,
        t: { k: "fb", name: inst.type },
      };
      t = place.t;
      shown = inst.inst;
      key = inst.inst;
    } else {
      const g = hn ? this.globals.get(hn) : undefined;
      if (!g || !hn) {
        const declaredHead =
          (first as { declaredName?: string }).declaredName ?? hn ?? "";
        if (hn && this.programs.has(hn))
          throw new Refused(
            `${where}: no task runs program ${declaredHead} (a path begins with a program instance of the tasks)`,
          );
        throw new Refused(
          `${where}: ${declaredHead} is not a program instance of the tasks${prog ? `, a variable of ${prog.name}` : ""} or a global variable${resources.length ? ` (a resource ${resources.join(" or ")} may come first)` : ""}`,
        );
      }
      shown = (first as { declaredName: string }).declaredName;
      place = g.located ?? { k: "lv", cpp: g.cpp, t: g.t };
      t = g.t;
      constant = this.allGlobalBlocks().some(
        (b) =>
          b.isConstant &&
          b.declarations.some((d) =>
            d.names.some((n) => n.toUpperCase() === hn),
          ),
      );
    }
    for (const [i, s] of rest.entries()) {
      if ("direct" in s)
        throw new Refused(
          `${where}: a direct address comes first in an access path`,
        );
      if ("partial" in s) {
        // a partial access (Multibit_Part_Access, Table 17): the last step
        if (i !== rest.length - 1)
          throw new Refused(`${where}: a partial access ends an access path`);
        if (
          t.k !== "elem" ||
          isFloatT(t) ||
          isTemporalT(t) ||
          isBoolT(t) ||
          place.k === "bit"
        )
          throw new Refused(
            `${where}: a partial access needs an ANY_BIT or integer variable, not ${this.typeShown(t)}`,
          );
        const m = /^(?:%([XBWDL]))?(\d+)$/i.exec(s.partial)!;
        const kind = (m[1] ?? "X").toUpperCase(),
          n = Number(m[2]),
          size = t.e.size;
        if (kind === "X" && n >= size * 8)
          throw new Refused(
            `${where}: ${shown} has bits 0 to ${size * 8 - 1}, not ${n}`,
          );
        const w = (
          { X: 1, B: 8, W: 16, D: 32, L: 64 } as Record<string, number>
        )[kind]!;
        if (kind !== "X" && (n + 1) * w > size * 8)
          throw new Refused(
            `${where}: ${shown} is ${this.typeShown(t)}; it has no ${({ 8: "byte", 16: "word", 32: "double word", 64: "long word" } as Record<number, string>)[w]} ${n}`,
          );
        const pt =
          kind === "X"
            ? elemT("BOOL")
            : elemT(
                (
                  { 8: "BYTE", 16: "WORD", 32: "DWORD", 64: "LWORD" } as Record<
                    number,
                    string
                  >
                )[w]!,
              );
        return {
          place: { k: "part", of: place, shift: n * w, width: w, t: pt },
          t: pt,
          constant,
          shown: `${shown}.%${kind}${n}`,
        };
      }
      if (!("name" in s)) {
        for (const x of s.subscripts) {
          if (t.k !== "array")
            throw new Refused(`${where}: ${shown} is not an array`);
          const ix = this.constInt(x),
            d = t.dims[0]!;
          if (ix < d.lo || ix > d.hi)
            throw new Refused(
              `${where}: ${shown}[${ix}] is outside ${shown}'s bounds ${d.lo}..${d.hi}`,
            );
          const of: T =
            t.dims.length > 1
              ? { k: "array", dims: t.dims.slice(1), of: t.of }
              : t.of;
          if (place.k !== "lv")
            throw new Unsupported(`${where}: an element of a located array`);
          place = { k: "lv", cpp: `${place.cpp}[${ix - d.lo}]`, t: of };
          t = of;
          shown += `[${ix}]`;
          key &&= `${key}[${ix}]`;
        }
        continue;
      }
      const f = s.name.toUpperCase();
      if (t.k !== "struct" && t.k !== "fb")
        throw new Refused(
          `${where}: ${shown} is ${this.typeShown(t)}, which has no ${s.declaredName}`,
        );
      if (place.k !== "lv")
        throw new Unsupported(`${where}: a member of a located variable`);
      const next = `${shown}.${s.declaredName}`;
      if (t.k === "fb") {
        const all = this.varsOf(this.allBlocks(t.name));
        const v = all.find((x) => x.name === f);
        if (!v)
          throw new Refused(
            `${where}: ${shown} has no variable ${s.declaredName}`,
          );
        if (
          v.block.blockType === "VAR_TEMP" ||
          v.block.blockType === "VAR_EXTERNAL"
        )
          throw new Refused(
            `${where}: ${next} is in ${v.block.blockType}, which an access path does not name (IEC 61131-3 6.8.1)`,
          );
        if (v.block.blockType === "VAR_IN_OUT")
          throw new Refused(
            `${where}: ${next} is VAR_IN_OUT, which an access path does not name (IEC 61131-3 6.8.1)`,
          );
        if (v.block.isConstant) constant = true;
        if (v.d.addressKind === "partly") {
          const k = key && `${key}.${f}`;
          const leaf = k ? this.leaves.find((l) => l.path === k) : undefined;
          if (!leaf)
            throw new Refused(
              `${where}: ${next} is declared AT ${v.d.address}, and VAR_CONFIG gives it no address`,
            );
          const [kind, at, bit] = leaf.access.split(":");
          place =
            kind === "bit"
              ? { k: "bit", at: at!, bit: Number(bit), t: v.t }
              : { k: "mem", at: at!, t: v.t };
          t = v.t;
          shown = next;
          key = undefined;
          continue;
        }
        if (v.d.address) {
          place = this.located(v.d.address, v.t);
          t = v.t;
          shown = next;
          key = undefined;
          continue;
        }
        place = { k: "lv", cpp: `${place.cpp}.${this.id(f)}`, t: v.t };
        t = v.t;
      } else {
        const dm = this.directMember(t, f);
        if (dm) {
          place = dm;
          t = dm.t;
          shown = next;
          key = undefined;
          continue;
        }
        const mt = (() => {
          try {
            return this.memberT(t, f);
          } catch {
            return undefined;
          }
        })();
        if (!mt)
          throw new Refused(
            `${where}: ${shown} has no variable ${s.declaredName}`,
          );
        place = { k: "lv", cpp: `${place.cpp}.${this.id(f)}`, t: mt };
        t = mt;
      }
      shown = next;
      key &&= `${key}.${f}`;
    }
    return { place, t, constant, shown };
  }

  private located(address: string, t: T): Place {
    const m = /^%([IQM])([XBWDL]?)(\d+)(?:\.(\d+))?$/.exec(
      address.replace(/\s+/g, "").toUpperCase(),
    );
    if (!m) throw new Unsupported(`location ${address}`);
    const base = AREA[m[1]!]!;
    let byte = Number(m[3]);
    if (!m[2] || m[2] === "X") {
      const bit = m[4] === undefined ? byte % 8 : Number(m[4]);
      if (m[4] === undefined) byte = Math.floor(byte / 8);
      return { k: "bit", at: `0x${(base + byte).toString(16)}`, bit, t };
    }
    return { k: "mem", at: `0x${(base + byte).toString(16)}`, t };
  }

  /** A located variable's bytes are in its area (each 64 bytes: %I, %Q, %M). */
  private inArea(address: string, t: T): void {
    const m = /^%([IQM])([XBWDL]?)(\d+)(?:\.(\d+))?$/.exec(address);
    if (!m) return;
    const byte = Number(m[3]),
      bit = !m[2] || m[2] === "X";
    const size = bit
      ? 1
      : (() => {
          try {
            return this.plainData(t) ? this.dataLayout(t).size : this.sizeOf(t);
          } catch {
            return 1;
          }
        })();
    const first = bit && m[4] === undefined ? Math.floor(byte / 8) : byte;
    if (bit && m[4] !== undefined && Number(m[4]) > 7)
      throw new Refused(
        `Bit index ${m[4]} out of range (0-7) in address '${address}'`,
      );
    if (first + size > 64)
      throw new Refused(
        bit
          ? `${address} out of range: the %${m[1]} area has 64 bytes`
          : `${address} out of range: ${this.typeShown(t)} takes ${size} bytes, the %${m[1]} area 64`,
      );
  }
  /** An initial value that is none, 0 or FALSE (what an input starts from anyway). */
  private zeroInit(e: Expression | undefined): boolean {
    if (!e) return true;
    if (e.kind === "ParenthesizedExpression")
      return this.zeroInit(e.expression);
    return (
      e.kind === "LiteralExpression" &&
      (e.value === 0 ||
        e.value === false ||
        /^(\w+#)?(0+(\.0*)?|FALSE)$/i.test(e.rawValue))
    );
  }
  /** Whether a declaration is in a RETAIN block. */
  private retainOf(d: VarDeclaration): boolean {
    const blocks = [
      ...this.ast.programs.flatMap((p) => p.varBlocks),
      ...this.ast.functionBlocks.flatMap((f) => f.varBlocks),
    ];
    return blocks.some((b) => b.isRetain && b.declarations.includes(d));
  }
  /** A type as a message names it. */
  /** One type, as the bytecode's sameType: a STRING of any length, an array of the same bounds and elements. */
  private sameT(a: T, b: T): boolean {
    const flat = (t: T): { dims: string; leaf: T } => {
      let dims = "";
      while (t.k === "array") {
        dims += t.dims.map((d) => `${d.lo}..${d.hi},`).join("");
        t = t.of;
      }
      return { dims, leaf: t };
    };
    if (a.k === "array" || b.k === "array") {
      const x = flat(a),
        y = flat(b);
      return a.k === b.k && x.dims === y.dims && this.sameT(x.leaf, y.leaf);
    }
    if (a.k !== b.k) return false;
    if (a.k === "string") return a.wide === (b as typeof a).wide;
    if (a.k === "ref") return this.sameT(a.to, (b as typeof a).to);
    if (a.k === "open") return this.sameT(a.of, (b as typeof a).of);
    return this.typeShown(a) === this.typeShown(b);
  }
  private typeShown(t: T): string {
    switch (t.k) {
      case "elem":
        return t.name;
      case "enum":
      case "struct":
      case "fb":
      case "iface":
        return t.name;
      case "string":
        return `${t.wide ? "WSTRING" : "STRING"}${t.n === 254 ? "" : `[${t.n}]`}`;
      // an array of n dimensions as the IDE shows it: an array of arrays
      case "array":
        return (
          t.dims.map((d) => `ARRAY[${d.lo}..${d.hi}] OF `).join("") +
          this.typeShown(t.of)
        );
      case "ref":
        return `${t.ptr ? "POINTER" : "REFERENCE"} TO ${this.typeShown(t.to)}`;
      default:
        return t.k.toUpperCase();
    }
  }

  private aggregate(t: T): boolean {
    return t.k === "string" || t.k === "struct" || t.k === "array";
  }
  /** Whether the result of a function, method or property has a name of its own, SYM__R: one in the caller's place, and
   *  a pointer whose type is no plain word. */
  private namedRet(t: T | undefined): t is T {
    return !!t && (this.aggregate(t) || this.cppOf(t).includes("("));
  }
  private retOf(t: T | undefined, sym: string): string {
    return !t ? "void" : this.namedRet(t) ? `${sym}__R` : this.cppOf(t);
  }
  private retType(t: T | undefined, sym: string): void {
    if (this.namedRet(t)) this.h.push(`typedef ${this.decl(t, `${sym}__R`)};`);
  }

  private writePrototypes(): void {
    for (const f of this.ast.functions) {
      const ret =
        f.returnType && f.returnType.name.toUpperCase() !== "VOID"
          ? this.resolve(f.returnType)
          : undefined;
      this.retType(ret, f.name.toUpperCase());
      this.h.push(`${this.fnSignature(f)};`);
    }
    // an interface method's STRING, structure or array result: its type, which a call through the interface names
    for (const i of this.ifaces.values()) {
      const n = i.name.toUpperCase();
      for (const m of i.methods)
        this.retType(this.methodRet(m), `${n}__${m.name.toUpperCase()}`);
      for (const pr of i.properties)
        this.retType(this.resolve(pr.type), `${n}__${pr.name.toUpperCase()}`);
    }
    for (const f of this.ast.functionBlocks) {
      const n = f.name.toUpperCase();
      if (!f.ofProgram)
        this.h.push(
          `void ${n}__body(plc::Ctx& ctx, void* self_);`,
          `void ${n}__init(plc::Ctx& ctx, void* self_);`,
          ...HOOKS.filter((w) => this.hooked({ k: "fb", name: n }, w)).map(
            (w) => this.hookProto(n, w),
          ),
        );
      if (this.cppExternals(n).length)
        this.h.push(`void ${n}__cpp(plc::Ctx& ctx, void* self_);`);
      for (const m of f.methods) {
        this.retType(this.methodRet(m), `${n}__${m.name.toUpperCase()}`);
        if (!m.isAbstract) this.h.push(`${this.methodSignature(n, m)};`);
      }
      for (const pr of f.properties) {
        this.retType(this.resolve(pr.type), `${n}__${pr.name.toUpperCase()}`);
        if (pr.getter) this.h.push(`${this.propSignature(n, pr, "GET")};`);
        if (pr.setter) this.h.push(`${this.propSignature(n, pr, "SET")};`);
      }
    }
    for (const p of this.ast.programs)
      this.h.push(
        ...(this.cppBlocks.has(p.name.toUpperCase())
          ? [`void ${p.name.toUpperCase()}__cpp(plc::Ctx& ctx, void* self_);`]
          : []),
        `void ${p.name.toUpperCase()}__body(plc::Ctx& ctx, void* self_);`,
        `void ${p.name.toUpperCase()}__init(plc::Ctx& ctx, void* self_);`,
        ...HOOKS.filter(
          (w) => this.hookedParts(p.name.toUpperCase(), w).length,
        ).map((w) => this.hookProto(p.name.toUpperCase(), w)),
      );
    this.h.push("");
  }

  private fnParams(
    f: FunctionDeclaration,
  ): { name: string; t: T; dir: "in" | "out" | "inout"; d: VarDeclaration }[] {
    return this.paramsOf(f.varBlocks);
  }
  private paramDecl(p: {
    name: string;
    t: T;
    dir: "in" | "out" | "inout";
  }): string {
    if (p.t.k === "open" || p.t.k === "any")
      return this.decl(p.t, this.id(p.name)); // a view: by value, whatever its direction
    // an input of STRING, structure, array or block: the caller's value, copied into the callee's own on entry (copyIn)
    if (p.dir === "in" && p.t.k === "string")
      return `const ${p.t.wide ? "uint16_t" : "char"}* ${this.id(p.name)}__IN`;
    if (
      p.dir === "in" &&
      (p.t.k === "struct" || p.t.k === "array" || p.t.k === "fb")
    )
      return `const ${this.decl(p.t, `(&${this.id(p.name)}__IN)`)}`;
    // an in-out STRING(n): the caller's string, which may be longer (read whole, written at most n characters)
    if (p.dir === "inout" && p.t.k === "string")
      return `${p.t.wide ? "uint16_t" : "char"}* ${this.id(p.name)}`;
    return p.dir === "in"
      ? this.decl(p.t, this.id(p.name))
      : this.decl(p.t, `(&${this.id(p.name)})`);
  }
  /** A function's or method's own copy of each input of STRING, structure, array or block (IEC 61131-3: by value). */
  private copyIn(
    params: { name: string; t: T; dir: "in" | "out" | "inout" }[],
  ): void {
    for (const p of params) {
      if (p.dir !== "in") continue;
      const n = this.id(p.name);
      if (p.t.k === "string")
        this.c.push(
          `    ${this.decl(p.t, n)}; plc::str::assign<${p.t.wide ? "uint16_t" : "char"}>(${n}, ${p.t.n}, ${n}__IN);`,
        );
      else if (p.t.k === "struct" || p.t.k === "fb")
        this.c.push(`    ${this.decl(p.t, n)} = ${n}__IN;`);
      else if (p.t.k === "array")
        this.c.push(
          `    ${this.decl(p.t, n)}; __builtin_memcpy(&${n}, &${n}__IN, sizeof ${n});`,
        );
    }
  }
  private paramsOf(
    blocks: VarBlock[],
  ): { name: string; t: T; dir: "in" | "out" | "inout"; d: VarDeclaration }[] {
    const out: {
      name: string;
      t: T;
      dir: "in" | "out" | "inout";
      d: VarDeclaration;
    }[] = [];
    for (const b of blocks) {
      const dir =
        b.blockType === "VAR_INPUT"
          ? "in"
          : b.blockType === "VAR_OUTPUT"
            ? "out"
            : b.blockType === "VAR_IN_OUT"
              ? "inout"
              : undefined;
      if (!dir) continue;
      for (const d of b.declarations)
        for (const n of d.names)
          out.push({ name: n.toUpperCase(), t: this.resolve(d.type), dir, d });
    }
    return out;
  }

  private fnSignature(f: FunctionDeclaration): string {
    const name = f.name.toUpperCase();
    const ret =
      f.returnType && f.returnType.name.toUpperCase() !== "VOID"
        ? this.resolve(f.returnType)
        : undefined;
    if (
      ret &&
      ret.k !== "elem" &&
      ret.k !== "enum" &&
      ret.k !== "ref" &&
      ret.k !== "iface" &&
      !this.aggregate(ret)
    )
      throw new Unsupported(`FUNCTION ${name} returning ${ret.k}`);
    const ps = this.fnParams(f).map((p) => this.paramDecl(p));
    // a STRING, structure or array result: in the caller's place (F__R, the type), given first
    if (ret && this.aggregate(ret))
      return `${name}__R& ${name}(plc::Ctx& ctx, ${name}__R& ${this.id(name)}__result${ps.map((p) => `, ${p}`).join("")})`;
    return `${this.retOf(ret, name)} ${name}(plc::Ctx& ctx${ps.map((p) => `, ${p}`).join("")})`;
  }

  // ------------------------------------------------------------------------------------------------------ POUs

  private bodyScope(
    pou: string,
    kind: Scope["kind"],
    blocks: VarBlock[],
    self: string,
  ): Scope {
    const vars = new Map<string, ScopeVar>();
    for (const v of this.varsOf(blocks)) {
      if (v.block.blockType === "VAR_EXTERNAL") continue; // the global of that name
      const shared = this.statics.get(v.block);
      if (shared !== undefined) {
        const cpp = `IMG.${this.id(`${shared}${v.name}`)}`;
        vars.set(v.name, { cpp, t: v.t });
        continue;
      }
      if (v.d.addressKind === "partly") {
        vars.set(v.name, {
          cpp: "",
          t: v.t,
          located: this.partlyPlace(`${self}${this.id(v.name)}__AT`, v.t),
        });
        continue;
      }
      if (v.d.address) {
        vars.set(v.name, {
          cpp: "",
          t: v.t,
          located: this.located(v.d.address, v.t),
        });
        continue;
      }
      // the body reads an edge input as its edge
      // a block's VAR_TEMP is the body's own, set up again at each call
      if (v.block.blockType === "VAR_TEMP" && kind === "fb") {
        vars.set(v.name, { cpp: this.id(v.name), t: v.t });
        continue;
      }
      if (v.block.blockType === "VAR_IN_OUT" && v.t.k === "open") {
        vars.set(v.name, { cpp: `${self}${this.id(v.name)}`, t: v.t });
        continue;
      }
      if (v.block.blockType === "VAR_IN_OUT" && kind !== "function") {
        vars.set(v.name, {
          cpp: `(*plc::deref(ctx, ${self}${this.id(v.name)}, ${this.site()}))`,
          t: v.t,
          dyn: true,
          bound: `${self}${this.id(v.name)}`,
        });
        continue;
      }
      // a function's or method's in-out STRING is a char* (paramDecl): the string it points to, as an array of its length
      if (v.block.blockType === "VAR_IN_OUT" && v.t.k === "string") {
        vars.set(v.name, {
          cpp: `(*reinterpret_cast<${this.decl(v.t, "(*)")}>(${self}${this.id(v.name)}))`,
          t: v.t,
          dyn: true,
        });
        continue;
      }
      if (v.block.blockType === "VAR_IN_OUT") {
        vars.set(v.name, {
          cpp: `${self}${this.id(v.name)}`,
          t: v.t,
          dyn: true,
        });
        continue;
      }
      const edge =
        v.d.edge &&
        v.block.blockType === "VAR_INPUT" &&
        (kind === "fb" || kind === "program");
      vars.set(v.name, {
        cpp: `${self}${this.id(v.name)}${edge ? "__EDGE" : ""}`,
        t: v.t,
      });
    }
    return { pou, kind, vars };
  }

  /** The scope of a block's body, method or property: its members (its bases' too), THIS, SUPER and its properties. */
  private fbScope(
    fb: string,
    pou: string,
    kind: Scope["kind"],
    own: VarBlock[] = [],
  ): Scope {
    const sc = this.bodyScope(
      fb,
      kind === "function" ? "fb" : kind,
      this.allBlocks(fb),
      "self.",
    );
    if (kind === "function")
      for (const [n, v] of sc.vars) if (v.cpp === this.id(n)) sc.vars.delete(n); // the body's VAR_TEMP
    sc.vars.set("THIS", { cpp: "self", t: { k: "fb", name: fb }, dyn: true });
    const base = this.baseOf(fb);
    if (base)
      sc.vars.set("SUPER", {
        cpp: `static_cast<::${base}&>(self)`,
        t: { k: "fb", name: base },
      });
    for (const q of this.chain(fb))
      for (const pr of q.properties) {
        const n = pr.name.toUpperCase();
        if (!sc.vars.has(n))
          sc.vars.set(n, {
            cpp: "",
            t: this.resolve(pr.type),
            located: this.propPlace("self", fb, n, true),
          });
      }
    const mine = this.bodyScope(pou, kind, own, "");
    for (const [n, v] of mine.vars) sc.vars.set(n, v);
    return { pou, kind, vars: sc.vars, fb };
  }

  /** A property of an instance: exact for an instance named as such, else through the dispatcher. */
  private propPlace(
    obj: string,
    type: string,
    name: string,
    dyn: boolean,
    from?: Expression,
  ): Place {
    const pr = this.propOf(type, name)!,
      t = this.resolve(pr.decl.type);
    // `get` is written when it is read: a scope names every property of its block, and only a read is a call (the
    // call graph of the recursion check takes each call written)
    const agg = this.aggregate(t);
    const into = agg ? [`plc::Tmp<${pr.owner}__${name}__R>().ref()`] : [];
    const place = (read: () => string, set: (v: string) => string): Place =>
      agg
        ? {
            k: "lv",
            t,
            get cpp() {
              return read();
            },
            set,
          }
        : {
            k: "prop",
            t,
            get get() {
              return read();
            },
            set,
          };
    if ((dyn && this.typeIds.has(type)) || this.ifaces.has(type)) {
      const ptr = this.ifaces.has(type) ? obj : `&(${obj})`;
      return place(
        () => this.dispatchCall(type, `${name}__GET`, ptr, into, from),
        (v) => this.dispatchCall(type, `${name}__SET`, ptr, [v], from),
      );
    }
    const self = `static_cast<::${pr.owner}*>(&(${obj}))`;
    return place(
      () =>
        `${this.fn(`${pr.owner}__${name}__GET`)}(${["ctx", self, ...into].join(", ")})`,
      (v) => `${this.fn(`${pr.owner}__${name}__SET`)}(ctx, ${self}, ${v})`,
    );
  }

  /** A name with dots as the variable it names (inst.member). */
  private nameExpr(name: string): Expression {
    const [head, ...rest] = name.split(".");
    return {
      kind: "VariableExpression",
      name: head,
      subscripts: [],
      fieldAccess: rest,
      isDereference: false,
    } as unknown as Expression;
  }

  /**
   * `obj.M(...)`, `M(...)` in a block, `SUPER.M(...)`: the method's C++ call, or undefined when the call is no
   * method's. Exact where the instance is named as such, else through the dispatcher (the bytecode's genMethod).
   */
  private methodCall(
    e: FunctionCallExpression | MethodCallExpression,
  ): { text: string; ret?: T | undefined } | undefined {
    let obj: Expression | undefined, m: string;
    if (e.kind === "MethodCallExpression") {
      obj = e.object;
      m = e.methodName.toUpperCase();
    } else {
      const name = e.functionName.toUpperCase();
      const dot = name.lastIndexOf(".");
      m = name.slice(dot + 1);
      if (dot < 0) {
        if (
          !this.scope.fb ||
          this.functions.has(name) ||
          !this.methodOf(this.scope.fb, m)
        )
          return undefined;
        obj = this.nameExpr("THIS");
      } else obj = this.nameExpr(name.slice(0, dot));
    }
    let pl: Place;
    try {
      pl = this.place(obj);
    } catch (x) {
      if (x instanceof Unsupported) return undefined;
      throw x;
    }
    let type: string, ptr: string | undefined, self: string | undefined;
    if (pl.t.k === "fb" && pl.k === "lv") {
      type = pl.t.name;
      self = pl.cpp;
    } else if (pl.t.k === "iface") {
      type = pl.t.name;
      ptr = this.load(pl);
    } else if (pl.t.k === "ref" && pl.t.to.k === "fb") {
      type = pl.t.to.name;
      ptr = this.load(pl);
    } else return undefined;
    const found = this.methodOf(type, m);
    if (!found) return undefined;
    const ret =
      found.decl.returnType &&
      found.decl.returnType.name.toUpperCase() !== "VOID"
        ? this.resolve(found.decl.returnType)
        : undefined;
    const args = this.callArgs(
      this.paramsOf(found.decl.varBlocks),
      e.arguments,
      `${type}.${m}`,
    );
    if (ret && this.aggregate(ret))
      args.unshift(`plc::Tmp<${found.owner}__${m}__R>().ref()`);
    const isSuper =
      obj.kind === "VariableExpression" &&
      obj.name.toUpperCase() === "SUPER" &&
      !obj.fieldAccess.length;
    // an ABSTRACT method has no body of its own: always the instance's type's (none: a fault, as the bytecode's TRAP)
    const dyn =
      found.decl.isAbstract ||
      (!isSuper &&
        this.typeIds.has(type) &&
        (ptr !== undefined || (pl.k === "lv" && pl.dyn === true)));
    if (ptr === undefined && !dyn)
      return {
        text: `${this.fn(`${found.owner}__${m}`)}(ctx, static_cast<::${found.owner}*>(&(${self}))${args.map((x) => `, ${x}`).join("")})`,
        ret,
      };
    return {
      text: this.dispatchCall(type, m, ptr ?? `&(${self})`, args, obj),
      ret,
    };
  }

  private writeFunction(f: FunctionDeclaration): void {
    const name = f.name.toUpperCase();
    const ret =
      f.returnType && f.returnType.name.toUpperCase() !== "VOID"
        ? this.resolve(f.returnType)
        : undefined;
    this.scope = this.bodyScope(name, "function", f.varBlocks, "");
    if (ret) this.scope.result = { cpp: `${this.id(name)}__result`, t: ret };
    this.beginBody(
      name,
      name,
      this.ownSizes(f.varBlocks, ["VAR", "VAR_TEMP"], ret),
      f.attributes,
      f.sourceSpan,
    );
    this.c.push(`${this.fnSignature(f)} {`);
    this.level();
    if (ret && this.aggregate(ret)) {
      this.c.push(
        `    plc::zero(&${this.id(name)}__result, sizeof ${this.id(name)}__result);`,
      );
      this.typeDefaults("    ", `${this.id(name)}__result`, ret);
    } else if (ret)
      this.c.push(`    ${this.cppOf(ret)} ${this.id(name)}__result = 0;`);
    for (const v of this.varsOf(f.varBlocks, ["VAR", "VAR_TEMP"])) {
      if (v.d.address) continue;
      this.c.push(`    ${this.decl(v.t, this.id(v.name))} = {};`);
      this.initVar(`    `, { k: "lv", cpp: this.id(v.name), t: v.t }, v.d);
    }
    this.copyIn(this.fnParams(f));
    for (const v of this.fnParams(f))
      if (v.dir === "out") this.outStart("    ", this.id(v.name), v.t, v.d);
    this.c.push("    plc::loop_point(ctx);");
    this.stmts(f.body, "    ");
    this.c.push(
      `fn_end:`,
      ...this.localExits(f.varBlocks, ["VAR", "VAR_TEMP"]),
      ret ? `    return ${this.id(name)}__result;` : "    return;",
      "}",
      "",
    );
  }

  /** A function's or method's output at the start of a call (IEC 61131-3 6.6.2.1): its initial value; an ARRAY[*]'s
   *  elements, their type's. */
  private outStart(ind: string, cpp: string, t: T, d: VarDeclaration): void {
    if (t.k !== "open") {
      this.initVar(ind, { k: "lv", cpp, t }, d);
      return;
    }
    const own = d.elementInitialValue; // the element type's own initial value (the front end's type-defaults)
    const i = `i${this.tmpNo++}`,
      n = Array.from(
        { length: t.dims },
        (_, k) => `((${cpp}).b[${2 * k + 1}] - (${cpp}).b[${2 * k}] + 1)`,
      ).join(" * ");
    this.c.push(`${ind}for (int32_t ${i} = 0; ${i} < ${n}; ${i}++) {`);
    const el: Place = { k: "lv", cpp: `(${cpp}).p[${i}]`, t: t.of };
    if (own) this.assignInit(ind + "    ", el, own);
    else this.typeDefaults(ind + "    ", el.cpp, t.of);
    this.c.push(`${ind}}`);
  }

  private writeFb(fb: FunctionBlockDeclaration): void {
    const name = fb.name.toUpperCase(),
      cb = this.cbUnit(name);
    if (fb.ofProgram) return this.writeMembers(fb);
    if (cb && (fb.properties.length || this.baseOf(name)))
      throw new Unsupported(
        `C++ block ${fb.name}: a C++ block has no properties and extends no block`,
      );
    const externals = this.cppExternals(name).length > 0;
    if (externals && fb.methods.length)
      throw new Unsupported(
        `C++ block ${fb.name}: a C++ block with methods has no VAR_EXTERNAL: hand it the variable as VAR_IN_OUT`,
      );
    if (externals) this.cppEmpty(name);
    if (cb && !externals) this.enter(cb);
    this.scope = this.fbScope(name, name, "fb");
    this.c.push(
      `void ${name}__body(plc::Ctx& ctx, void* self_) {`,
      `    ::${name}& self = *static_cast<::${name}*>(self_);`,
    );
    this.beginBody(
      `${name}__body`,
      name,
      this.ownSizes([], []).concat(
        this.varsOf(fb.varBlocks, ["VAR_TEMP"])
          .filter((v) => !v.d.address)
          .map((v) => this.frameSize(v.t)),
      ),
      fb.attributes,
      fb.sourceSpan,
    );
    this.level();
    this.c.push("    plc::loop_point(ctx);");
    this.edgeEntry(fb.varBlocks);
    for (const v of this.varsOf(fb.varBlocks, ["VAR_TEMP"])) {
      if (v.d.address) continue;
      this.c.push(`    ${this.decl(v.t, this.id(v.name))} = {};`);
      this.initVar("    ", { k: "lv", cpp: this.id(v.name), t: v.t }, v.d);
    }
    if (externals) this.cppCall(name);
    this.stmts(fb.body, "    ");
    this.c.push(
      "fn_end:;",
      ...this.localExits(fb.varBlocks, ["VAR_TEMP"]),
      "}",
      "",
    );
    if (cb) this.enter(name);
    const base = this.baseOf(name),
      id = this.typeIds.get(name);
    this.writeInit(
      name,
      fb.varBlocks,
      ["VAR_INPUT", "VAR_OUTPUT", "VAR", "VAR_STAT"],
      [
        ...(base
          ? [
              `    ${this.fn(`${base}__init`)}(ctx, static_cast<::${base}*>(&self));`,
            ]
          : []),
        ...(id !== undefined ? [`    self.TYPE__ = ${id};`] : []),
      ],
    );
    for (const w of HOOKS)
      if (this.hooked({ k: "fb", name }, w)) this.writeHook(name, w);
    if (cb) this.enter(cb);
    this.writeMembers(fb);
  }
  private writeMembers(fb: FunctionBlockDeclaration): void {
    const name = fb.name.toUpperCase();
    for (const m of fb.methods) if (!m.isAbstract) this.writeMethod(name, m);
    for (const pr of fb.properties) this.writeProperty(name, pr);
  }

  private methodRet(m: MethodDeclaration): T | undefined {
    return m.returnType && m.returnType.name.toUpperCase() !== "VOID"
      ? this.resolve(m.returnType)
      : undefined;
  }
  private methodSignature(fb: string, m: MethodDeclaration): string {
    const ret = this.methodRet(m),
      name = m.name.toUpperCase();
    if (
      ret &&
      ret.k !== "elem" &&
      ret.k !== "enum" &&
      ret.k !== "ref" &&
      ret.k !== "iface" &&
      !this.aggregate(ret)
    )
      throw new Unsupported(`METHOD ${fb}.${m.name} returning ${ret.k}`);
    const ps = this.paramsOf(m.varBlocks)
      .map((x) => `, ${this.paramDecl(x)}`)
      .join("");
    // a STRING, structure or array result: in the caller's place, given first (as a function's)
    if (ret && this.aggregate(ret))
      return `${fb}__${name}__R& ${fb}__${name}(plc::Ctx& ctx, void* self_, ${fb}__${name}__R& ${this.id(name)}__result${ps})`;
    return `${this.retOf(ret, `${fb}__${name}`)} ${fb}__${name}(plc::Ctx& ctx, void* self_${ps})`;
  }
  /** A property's GET or SET: a STRING, structure or array goes through a place of the caller's, as a method's result. */
  private propSignature(
    fb: string,
    pr: PropertyDeclaration,
    which: "GET" | "SET",
  ): string {
    const name = pr.name.toUpperCase(),
      t = this.resolve(pr.type),
      sym = `${fb}__${name}`,
      agg = this.aggregate(t);
    const self = `plc::Ctx& ctx, void* self_`;
    if (which === "GET")
      return agg
        ? `${sym}__R& ${sym}__GET(${self}, ${sym}__R& ${this.id(name)}__result)`
        : `${this.retOf(t, sym)} ${sym}__GET(${self})`;
    return `void ${sym}__SET(${self}, ${agg ? `${sym}__R&` : this.cppOf(t)} ${this.id(name)})`;
  }

  /** A method: a function of the instance; its own variables start again at each call (IEC 61131-3 6.6.5.4). */
  private writeMethod(fb: string, m: MethodDeclaration): void {
    const name = m.name.toUpperCase();
    const ret =
      m.returnType && m.returnType.name.toUpperCase() !== "VOID"
        ? this.resolve(m.returnType)
        : undefined;
    this.scope = this.fbScope(fb, name, "function", m.varBlocks);
    if (ret) this.scope.result = { cpp: `${this.id(name)}__result`, t: ret };
    this.c.push(
      `${this.methodSignature(fb, m)} {`,
      `    ::${fb}& self = *static_cast<::${fb}*>(self_); (void)self;`,
    );
    this.beginBody(
      `${fb}__${name}`,
      `${fb}.${name}`,
      this.ownSizes(m.varBlocks, ["VAR", "VAR_TEMP"], ret),
      m.attributes,
      m.sourceSpan,
    );
    this.level();
    if (ret && this.aggregate(ret)) {
      this.c.push(
        `    plc::zero(&${this.id(name)}__result, sizeof ${this.id(name)}__result);`,
      );
      this.typeDefaults("    ", `${this.id(name)}__result`, ret);
    } else if (ret)
      this.c.push(`    ${this.cppOf(ret)} ${this.id(name)}__result = {};`);
    for (const v of this.varsOf(m.varBlocks, ["VAR", "VAR_TEMP"])) {
      if (v.d.address) continue;
      this.c.push(`    ${this.decl(v.t, this.id(v.name))} = {};`);
      this.initVar("    ", { k: "lv", cpp: this.id(v.name), t: v.t }, v.d);
    }
    this.copyIn(this.paramsOf(m.varBlocks));
    for (const v of this.paramsOf(m.varBlocks))
      if (v.dir === "out") this.outStart("    ", this.id(v.name), v.t, v.d);
    this.c.push("    plc::loop_point(ctx);");
    this.stmts(m.body, "    ");
    this.c.push(
      `fn_end:`,
      ...this.localExits(m.varBlocks, ["VAR", "VAR_TEMP"]),
      ret ? `    return ${this.id(name)}__result;` : "    return;",
      "}",
      "",
    );
  }

  /** A property's GET (its name the result) and SET (its name the value given). */
  private writeProperty(fb: string, pr: PropertyDeclaration): void {
    const name = pr.name.toUpperCase(),
      t = this.resolve(pr.type);
    if (pr.getter) {
      this.scope = this.fbScope(fb, name, "function");
      this.scope.vars.delete(name);
      this.scope.result = { cpp: `${this.id(name)}__result`, t };
      this.beginBody(`${fb}__${name}__GET`, `${fb}.${name}`, [
        this.frameSize(t),
      ]);
      this.c.push(
        `${this.propSignature(fb, pr, "GET")} {`,
        `    ::${fb}& self = *static_cast<::${fb}*>(self_); (void)self;`,
      );
      this.level();
      const result = `${this.id(name)}__result`;
      if (this.aggregate(t)) {
        this.c.push(`    plc::zero(&${result}, sizeof ${result});`);
        this.typeDefaults("    ", result, t);
      } else this.c.push(`    ${this.cppOf(t)} ${result} = {};`);
      this.stmts(pr.getter, "    ");
      this.c.push("fn_end:", `    return ${this.id(name)}__result;`, "}", "");
    }
    if (pr.setter) {
      this.scope = this.fbScope(fb, name, "function");
      this.scope.vars.set(name, { cpp: this.id(name), t });
      this.beginBody(`${fb}__${name}__SET`, `${fb}.${name}`, [
        this.frameSize(t),
      ]);
      this.c.push(
        `${this.propSignature(fb, pr, "SET")} {`,
        `    ::${fb}& self = *static_cast<::${fb}*>(self_); (void)self;`,
      );
      this.level();
      this.stmts(pr.setter, "    ");
      this.c.push("fn_end:;", "}", "");
    }
  }

  private writeProgram(p: ProgramDeclaration): void {
    const name = p.name.toUpperCase(),
      cpp = this.cppBlocks.has(name);
    if (cpp) this.cppEmpty(name);
    this.scope = this.bodyScope(name, "program", p.varBlocks, "self.");
    this.beginBody(`${name}__body`, name, []);
    this.c.push(
      `void ${name}__body(plc::Ctx& ctx, void* self_) {`,
      `    ::${name}& self = *static_cast<::${name}*>(self_); (void)self;`,
    );
    this.edgeEntry(p.varBlocks);
    for (const v of this.varsOf(p.varBlocks, ["VAR_TEMP"]))
      this.initVar(
        "    ",
        { k: "lv", cpp: `self.${this.id(v.name)}`, t: v.t },
        v.d,
      );
    if (cpp) this.cppCall(name);
    this.stmts(p.body, "    ");
    this.c.push(
      "fn_end:;",
      ...this.localExits(p.varBlocks, ["VAR_TEMP"], "self."),
      "}",
      "",
    );
    this.writeInit(name, p.varBlocks, [
      "VAR_INPUT",
      "VAR_OUTPUT",
      "VAR",
      "VAR_STAT",
      "VAR_TEMP",
    ]);
    for (const w of HOOKS)
      if (this.hookedParts(name, w).length) this.writeHook(name, w);
  }

  /** `NAME__init`: every variable at its initial value (the image starts zeroed). */
  private writeInit(
    name: string,
    blocks: VarBlock[],
    kinds: string[],
    first: string[] = [],
  ): void {
    this.scope = {
      // a block's: an initial value or an argument of FB_Init may name a variable of its base, or THIS
      ...(this.fbs.has(name) && !this.programs.has(name)
        ? this.fbScope(name, name, "init")
        : this.bodyScope(name, "init", blocks, "self.")),
      kind: "init",
    };
    this.beginBody(`${name}__init`, name, []);
    this.c.push(
      `void ${name}__init(plc::Ctx& ctx, void* self_) {`,
      `    ::${name}& self = *static_cast<::${name}*>(self_);`,
      "    (void)ctx; (void)self;",
      ...first,
    );
    for (const v of this.varsOf(blocks, kinds)) {
      if (v.d.addressKind === "partly") continue; // VAR_CONFIG's (writeVarConfig)
      if (v.d.address) {
        if (v.d.initialValue || this.holdsRel(v.t) || this.hasDefaults(v.t))
          this.initVar("    ", this.located(v.d.address, v.t), v.d);
        continue;
      }
      this.initVar(
        "    ",
        { k: "lv", cpp: `self.${this.id(v.name)}`, t: v.t },
        v.d,
      );
    }
    // an F_EDGE input's last value starts TRUE, as ModBee's F_TRIG's (CODESYS): a first call with FALSE is no edge
    for (const v of this.edges(blocks))
      if (v.d.edge === "F_EDGE")
        this.c.push(`    self.${this.id(v.name)}__LAST = 1;`);
    this.c.push("}", "");
  }

  /** The R_EDGE and F_EDGE inputs (IEC 61131-3 Table 40 6, Table 47 6). */
  private edges(blocks: VarBlock[]): { d: VarDeclaration; name: string }[] {
    return this.varsOf(blocks, ["VAR_INPUT"]).filter((v) => v.d.edge);
  }

  /** An edge input's implicit R_TRIG or F_TRIG: the edge the body reads, and what it last saw. */
  private edgeMembers(blocks: VarBlock[]): string[] {
    return this.edges(blocks).flatMap((v) => [
      `    uint8_t ${this.id(v.name)}__EDGE;`,
      `    uint8_t ${this.id(v.name)}__LAST;`,
    ]);
  }

  /** At each call, the edge of each edge input (an F_EDGE input's as NOT the input), as the bytecode's prologue. */
  private edgeEntry(blocks: VarBlock[]): void {
    for (const v of this.edges(blocks)) {
      const x = `self.${this.id(v.name)}`;
      this.c.push(
        `    { const uint8_t v_ = ${v.d.edge === "F_EDGE" ? `!${x}` : `(uint8_t)(${x} != 0)`}; ${x}__EDGE = v_ > ${x}__LAST; ${x}__LAST = v_; }`,
      );
    }
  }

  private writeImageInit(instances: Inst[]): void {
    this.scope = { pou: "", kind: "init", vars: new Map() };
    this.beginBody("image_init", "image_init", []);
    this.c.push(
      "void image_init(plc::Ctx& ctx) {",
      "    plc::zero(ctx.ram, sizeof(Image));",
    );
    // a structure's members at direct addresses: each initial value at its address, once (as the IDE writes them)
    for (const td of this.ast.types)
      if (td.definition.kind === "StructDefinition")
        for (const f of td.definition.fields)
          if (f.addressKind === "direct" && !/^%I/i.test(f.address ?? ""))
            this.initVar(
              "    ",
              this.located(f.address!, this.resolve(f.type)),
              f,
            );
    for (const b of this.allGlobalBlocks())
      for (const d of b.declarations)
        for (const n of d.names) {
          const g = this.globals.get(n.toUpperCase())!;
          this.initVar("    ", g.located ?? { k: "lv", cpp: g.cpp, t: g.t }, d);
        }
    for (const i of instances)
      this.c.push(`    ${this.fn(`${i.type}__init`)}(ctx, &IMG.${i.cpp});`);
    this.writeVarConfig();
    // the copies of an instance a task of its own runs start as it does; only it has TASKED__ set
    for (const b of this.tasked)
      this.c.push(
        `    ${b.run} = ${b.at}; ${b.inbox} = ${b.at}; ${b.outbox} = ${b.at}; ${b.at}.TASKED__ = 1;`,
      );
    this.c.push("}", "");
  }

  /** A variable's initial value, or its type's (a block's own init, a structure's members' defaults). */
  private initVar(ind: string, p: Place, d: VarDeclaration): void {
    const from = this.c.length;
    this.initPlace(ind, p, d);
    if (p.k === "lv" && (p.t.k === "array" || p.t.k === "struct"))
      this.constInit(ind, p, from);
  }

  /**
   * An array's or structure's initial values that are known now, as constant data and one copy, where that is smaller
   * than the statements (this.c from `from` on) that set them: the C++ compiler runs those in a constexpr object. What
   * is not known (an address, a call) is set after the copy, as is what is set over it.
   */
  private constInit(ind: string, p: Place & { k: "lv" }, from: number): void {
    if (!this.plainData(p.t)) return;
    const lines = this.c.slice(from);
    const split = splitConst(lines, p.cpp);
    if (split.code <= this.dataLayout(p.t).size + CONST_COPY) return;
    const n = this.tmpNo++;
    this.c.length = from;
    this.c.push(
      `${ind}{`,
      `${ind}    struct K${n} { ${this.decl(p.t, "v")}; };`,
      `${ind}    static constexpr K${n} k${n} = [] {`,
      `${ind}        K${n} k{};`,
      ...split.known.map((x) => `        ${x}`),
      `${ind}        return k;`,
      `${ind}    }();`,
      `${ind}    plc::copy(&${p.cpp}, &k${n}, sizeof k${n});`,
      `${ind}}`,
      ...split.rest,
    );
  }
  /** What a value of such a type takes on a controller (an address: 4 bytes), and its alignment. */
  private dataLayout(t: T): { size: number; align: number } {
    if (t.k === "array") {
      const of = this.dataLayout(t.of);
      const n = t.dims.reduce((a, d) => a * (d.hi - d.lo + 1), 1);
      return { size: n * of.size, align: of.align };
    }
    if (t.k !== "struct") {
      const size = t.k === "ref" || t.k === "iface" ? 4 : this.sizeOf(t);
      return { size, align: t.k === "string" ? (t.wide ? 2 : 1) : size };
    }
    const all = { size: 0, align: 1 };
    const up = (n: number, to: number) => Math.ceil(n / to) * to;
    for (const f of (this.types.get(t.name)!.definition as StructDefinition)
      .fields) {
      const m = this.dataLayout(this.resolve(f.type));
      for (let i = 0; i < f.names.length; i++)
        all.size = up(all.size, m.align) + m.size;
      all.align = Math.max(all.align, m.align);
    }
    return { size: up(all.size, all.align), align: all.align };
  }
  /** Whether a type's C++ can be made in a constexpr object: no block, no UNION, no relative location in it. */
  private plainData(t: T): boolean {
    if (t.k === "array") return this.plainData(t.of);
    if (t.k !== "struct") return t.k !== "fb" && t.k !== "open";
    const td = this.types.get(t.name);
    return (
      td?.definition.kind === "StructDefinition" &&
      !td.definition.union &&
      !this.relLayout(t.name) &&
      td.definition.fields.every((f) => this.plainData(this.resolve(f.type)))
    );
  }

  private initPlace(ind: string, p: Place, d: VarDeclaration): void {
    if (d.sourceSpan?.startLine) this.at = d.sourceSpan;
    const t = p.t;
    if (t.k === "fb" && p.k === "lv" && d.initArguments?.length) {
      this.newInstance(ind, p.cpp, t.name, d.initArguments);
      if (d.initialValue?.kind === "StructInitializerExpression")
        this.initMembers(ind, p, d.initialValue);
      return;
    }
    if (d.initialValue) {
      this.assignInit(ind, p, d.initialValue);
      return;
    }
    if (p.k === "mem") {
      this.rawDefaults(ind, `(ctx.ram + (${p.at}))`, t);
      return;
    }
    if (p.k !== "lv") return;
    this.typeDefaults(ind, p.cpp, t);
  }

  /**
   * A block's instance as it starts: its variables at their initial values, then each FB_Init of the block and of those
   * it extends, the base's first, with the declaration's arguments (CODESYS "Method: FB_Init, FB_Reinit"); bInitRetains
   * TRUE and bInCopyCode FALSE, but for the new data of an online change, FALSE and TRUE (ctx.starting). A run that only
   * asks for the outputs' initial values makes no instance and calls none.
   */
  private newInstance(
    ind: string,
    cpp: string,
    type: string,
    args: Argument[] = [],
  ): void {
    this.c.push(`${ind}${this.fn(`${type}__init`)}(ctx, &(${cpp}));`);
    // a derived block's FB_Init repeats its base's inputs: the base is given their values too
    const own = this.chain(type).flatMap((q) => {
      const m = ownMethod(q, FB_INIT);
      return m ? [{ owner: q.name.toUpperCase(), m }] : [];
    });
    if (!own.length) return;
    const values = this.callArgs(
      this.paramsOf(own[0]!.m.varBlocks),
      args,
      `${type}.FB_Init`,
    );
    const image = this.scope.kind === "init"; // else a function's own instance, new at each call
    values.splice(
      0,
      FB_INIT_SYSTEM_INPUTS,
      ...(image ? ["!ctx.starting", "ctx.starting"] : ["1", "0"]),
    );
    for (const { owner, m } of own.reverse()) {
      const given = values.slice(0, this.paramsOf(m.varBlocks).length);
      this.c.push(
        `${ind}${image ? "if (ctx.starting < 2) " : ""}${this.fn(`${owner}__${FB_INIT}`)}(ctx, static_cast<::${owner}*>(&(${cpp})), ${given.join(", ")});`,
      );
    }
  }

  /** Whether a value of the type holds a block that has the method, itself, by its base or in a part. */
  private hooked(t: T, w: Hook): boolean {
    if (t.k === "array") return this.hooked(t.of, w);
    if (t.k === "struct") {
      const td = this.types.get(t.name);
      return (
        td?.definition.kind === "StructDefinition" &&
        !td.definition.union &&
        td.definition.fields.some((f) => this.hooked(this.resolve(f.type), w))
      );
    }
    if (t.k !== "fb") return false;
    const key = `${t.name} ${w}`;
    let v = this.hookedTypes.get(key);
    if (v === undefined) {
      this.hookedTypes.set(key, false); // a block does not hold itself; one that does is an error elsewhere
      v =
        this.chain(t.name).some((q) => ownMethod(q, HOOK_METHOD[w])) ||
        this.hookedParts(t.name, w).length > 0;
      this.hookedTypes.set(key, v);
    }
    return v;
  }
  private hookedTypes = new Map<string, boolean>();
  /** The variables of a block (its bases' first) or program that `hooked` says yes to. */
  private hookedParts(n: string, w: Hook): { name: string; t: T }[] {
    const blocks = this.programs.has(n)
      ? this.programs.get(n)!.varBlocks
      : this.chain(n)
          .reverse()
          .flatMap((q) => q.varBlocks);
    return this.varsOf(blocks, [
      "VAR_INPUT",
      "VAR_OUTPUT",
      "VAR",
      "VAR_STAT",
    ]).filter((v) => !v.d.address && this.hooked(v.t, w));
  }
  /** Whether the program has an instance with either: then it has both functions, in fixed slots. */
  private hookedImage(): boolean {
    return HOOKS.some(
      (w) =>
        this.instances.some((i) => this.hookedParts(i.type, w).length > 0) ||
        [...this.globals.values()].some(
          (g) => !g.located && this.hooked(g.t, w),
        ),
    );
  }
  private hookProto(n: string, w: Hook): string {
    return `void ${n}__${w}(plc::Ctx& ctx, void* self_, plc::Steps& s, uint8_t copy);`;
  }

  /** The `T__exit` (the last element first) or `T__reinit` of each instance in a variable. */
  private hookCalls(ind: string, cpp: string, t: T, w: Hook): string[] {
    if (!this.hooked(t, w)) return [];
    if (t.k === "fb")
      return [`${ind}${this.fn(`${t.name}__${w}`)}(ctx, &(${cpp}), s, copy);`];
    if (t.k === "array") {
      const i = `i${this.tmpNo++}`,
        n = t.dims.reduce((a, d) => a * (d.hi - d.lo + 1), 1);
      return [
        `${ind}for (int ${i} = ${w === "exit" ? `${n}; ${i}-- > 0;` : `0; ${i} < ${n}; ${i}++`}) {`,
        ...this.hookCalls(
          ind + "    ",
          `(&${cpp}${"[0]".repeat(t.dims.length)})[${i}]`,
          t.of,
          w,
        ),
        `${ind}}`,
      ];
    }
    if (t.k !== "struct") return [];
    const rel = this.relLayout(t.name);
    const members = rel
      ? [...rel.members].flatMap(([n]) => {
          const pl = this.rawMember(`(${cpp}).raw`, t, n);
          return pl?.k === "lv" ? [pl] : [];
        })
      : (this.types.get(t.name)!.definition as StructDefinition).fields.flatMap(
          (f) =>
            f.names.map((n) => ({
              cpp: `${cpp}.${this.id(n.toUpperCase())}`,
              t: this.resolve(f.type),
            })),
        );
    if (w === "exit") members.reverse();
    return members.flatMap((m) => this.hookCalls(ind, m.cpp, m.t, w));
  }

  /**
   * `NAME__exit`: FB_Exit of the block, then of those it extends, then of its parts, the reverse of FB_Init's order.
   * `NAME__reinit`: its parts', then the block's own FB_Reinit, or its nearest base's (one FB_Reinit calls another
   * itself: CODESYS "Method: FB_Init, FB_Reinit"). After a fault the runtime calls again: a step done is not repeated.
   */
  private writeHook(name: string, w: Hook): void {
    this.scope = { pou: name, kind: "init", vars: new Map() };
    this.beginBody(`${name}__${w}`, name, []);
    this.c.push(
      `${this.hookProto(name, w).slice(0, -1)} {`,
      `    ::${name}& self = *static_cast<::${name}*>(self_); (void)copy;`,
    );
    const parts = this.hookedParts(name, w),
      all = this.chain(name).filter((q) => ownMethod(q, HOOK_METHOD[w]));
    if (w === "exit") parts.reverse();
    const own = (w === "exit" ? all : all.slice(0, 1)).map((q) => {
      const o = q.name.toUpperCase();
      return `    if (plc::step(s)) ${this.fn(`${o}__${HOOK_METHOD[w]}`)}(ctx, static_cast<::${o}*>(&self)${w === "exit" ? ", copy" : ""});`;
    });
    const inner = parts.flatMap((v) =>
      this.hookCalls("    ", `self.${this.id(v.name)}`, v.t, w),
    );
    this.c.push(
      ...(w === "exit" ? [...own, ...inner] : [...inner, ...own]),
      "}",
      "",
    );
  }

  /** `image_exit`, `image_reinit`: every instance of the program, for the runtime (slots after image_init's). */
  private writeImageHook(instances: Inst[], w: Hook): void {
    this.scope = { pou: "", kind: "init", vars: new Map() };
    this.beginBody(`image_${w}`, `image_${w}`, []);
    // an instance a task of its own runs: its copy there is the latest, and takes what the call changed
    const tasked = this.tasked.filter((b) =>
      this.hooked({ k: "fb", name: b.fb }, w),
    );
    const lines = [
      ...[...this.globals.values()]
        .filter((g) => !g.located)
        .map((g) => this.hookCalls("    ", g.cpp, g.t, w)),
      ...instances
        .filter((i) => this.hookedParts(i.type, w).length)
        .map((i) => [
          `    ${this.fn(`${i.type}__${w}`)}(ctx, &IMG.${i.cpp}, s, copy);`,
        ]),
    ];
    if (w === "exit") lines.reverse();
    this.c.push(
      `void image_${w}(plc::Ctx& ctx) {`,
      "    plc::Steps s{0, ctx.done}; const uint8_t copy = ctx.starting; (void)s; (void)copy;",
      ...tasked.map(
        (b) =>
          `    if (!ctx.done) { ${b.at} = ${b.run}; ${b.at}.TASKED__ = 1; }`,
      ),
      ...lines.flat(),
      ...tasked.map((b) => `    ${b.run} = ${b.at}; ${b.outbox} = ${b.at};`),
      "}",
      "",
    );
  }

  /**
   * The memory of __NEW and __DELETE (CODESYS "Operator: __NEW": of the size the application is given), in a program that
   * uses them: each block and type that may be made there, by the number its places carry. Undefined: no such memory.
   */
  private dynamic: Map<number, string> | undefined;
  private dynamicBytes(): number {
    return Math.ceil((this.limits.dynamicBytes ?? DYNAMIC_BYTES) / 8) * 8;
  }
  private findDynamic(): void {
    const names = new Set<string>();
    let used = false;
    walkAST(this.ast, (n) => {
      if (n.kind === "DeleteStatement") used = true;
      if (n.kind !== "NewExpression") return;
      used = true;
      const t = this.resolve((n as NewExpression).allocationType);
      if (t.k === "fb" || t.k === "struct") names.add(t.name);
    });
    if (!used) return;
    // one that may be made stays known when the program makes none any more
    for (const d of [...this.ast.functionBlocks, ...this.ast.types])
      if (
        hasAttribute(d, "enable_dynamic_creation") &&
        !(d.kind === "FunctionBlockDeclaration" && d.isAbstract)
      ) {
        const t = this.resolve({
          kind: "TypeReference",
          sourceSpan: d.sourceSpan,
          name: d.name,
          isReference: false,
          referenceKind: "none",
        });
        if (t.k === "fb" || t.k === "struct") names.add(t.name);
      }
    this.dynamic = new Map();
    for (const name of [...names].sort()) {
      let no = 0;
      for (const c of name) no = (no * 31 + c.charCodeAt(0)) & 0xffff;
      while (no < 2 || no === 0xffff || this.dynamic.has(no))
        no = (no + 1) & 0xffff;
      this.dynamic.set(no, name);
    }
  }
  /** Those of them that have an FB_Exit in them. */
  private dynamicExits(): { no: number; t: T }[] {
    return [...(this.dynamic ?? [])]
      .map(([no, name]) => ({
        no,
        t: { k: this.fbs.has(name) ? "fb" : "struct", name } as T,
      }))
      .filter(({ t }) => this.hooked(t, "exit"));
  }
  /** `dynamic_exit`: FB_Exit of what __DELETE frees, by the number its place carries, the last element first. */
  private writeDynamicExit(): void {
    const all = this.dynamicExits();
    if (!all.length) return;
    this.scope = { pou: "", kind: "init", vars: new Map() };
    this.beginBody("dynamic_exit", "__DELETE", []);
    this.body = undefined; // which FB_Exit it calls each __DELETE says (exitsOf)
    this.c.push(
      `${DYNAMIC_EXIT} {`,
      "    uint32_t done = 0; plc::Steps s{0, done}; const uint8_t copy = 0;",
      "    switch (no) {",
      ...all.flatMap(({ no, t }) => {
        const type = this.decl(t, "").trim();
        return [
          `    case ${no}: for (uint32_t i = bytes / (uint32_t)sizeof(${type}); i-- > 0;) {`,
          ...this.hookCalls(
            "        ",
            `static_cast<${this.decl(t, "*")}>(at)[i]`,
            t,
            "exit",
          ),
          "        } break;",
        ];
      }),
      "    default: break;",
      "    }",
      "}",
      "",
    );
  }

  /** The `T__exit` a __DELETE of a pointer to `to` calls: of `to` and what extends it. */
  private exitsOf(to: T): string[] {
    if (to.k !== "fb" && to.k !== "struct") return [];
    const blocks = (t: T): string[] =>
      !this.hooked(t, "exit")
        ? []
        : t.k === "fb"
          ? [`${t.name}__exit`]
          : t.k === "array"
            ? blocks(t.of)
            : t.k === "struct"
              ? (
                  this.types.get(t.name)!.definition as StructDefinition
                ).fields.flatMap((f) => blocks(this.resolve(f.type)))
              : [];
    const is = (name: string) => {
      for (
        let n: string | undefined = name, i = 0;
        n !== undefined && i < 64;
        i++
      ) {
        if (n === to.name) return true;
        n = (
          this.fbs.get(n)?.extends ?? this.types.get(n)?.extends
        )?.toUpperCase();
      }
      return false;
    };
    return this.dynamicExits().flatMap(({ t }) =>
      is((t as { name: string }).name) ? blocks(t) : [],
    );
  }

  /** `p := __NEW(T)`, `__NEW(T, n)`: n of them at their initial values, a block after its FB_Init; 0 without room. */
  private newStmt(target: Expression, e: NewExpression, ind: string): void {
    const p = this.place(target);
    if (p.k !== "lv" || p.set || p.t.k !== "ref")
      throw new Unsupported("__NEW into this variable");
    const t = this.resolve(e.allocationType),
      type = this.decl(t, "").trim(),
      n = this.tmpNo++,
      m = `new${n}`,
      name = t.k === "fb" || t.k === "struct" ? t.name : undefined,
      no = [...this.dynamic!].find(([, x]) => x === name)?.[0] ?? 1;
    const count = e.arraySize
      ? this.expr(e.arraySize, elemT("LINT"))
      : undefined;
    this.c.push(
      `${ind}{`,
      ...(count
        ? [`${ind}    const int64_t n${n} = (int64_t)(${count});`]
        : []),
      `${ind}    ${this.decl(t, `(*${m})`)} = static_cast<${this.decl(t, "(*)")}>(plc_m_new(IMG.HEAP__, sizeof IMG.HEAP__, ${count ? `n${n}` : 1}, sizeof(${type}), ${no}));`,
    );
    if (t.k === "fb" || this.hasDefaults(t)) {
      if (count) {
        this.c.push(
          `${ind}    for (int64_t i${n} = 0; ${m} && i${n} < n${n}; i${n}++) {`,
        );
        this.typeDefaults(`${ind}        `, `${m}[i${n}]`, t);
      } else {
        this.c.push(`${ind}    if (${m}) {`);
        this.typeDefaults(`${ind}        `, `(*${m})`, t);
      }
      this.c.push(`${ind}    }`);
    }
    this.c.push(
      `${ind}    ${p.cpp} = reinterpret_cast<decltype(+${p.cpp})>(${m});`,
      `${ind}}`,
    );
  }

  /** `__DELETE(p)`: FB_Exit, then p is 0 and its place free; an address __NEW did not give is a fault, 0 nothing. */
  private deleteStmt(pointer: Expression, ind: string): void {
    const p = this.place(pointer);
    if (p.k !== "lv" || p.set || p.t.k !== "ref")
      throw new Unsupported("__DELETE of this");
    const exits = this.dynamicExits().length > 0;
    for (const x of this.exitsOf(p.t.to)) this.edge(x);
    this.c.push(
      `${ind}if (${p.cpp}) {`,
      `${ind}    void* const at = (void*)${p.cpp}; uint32_t bytes = 0;`,
      `${ind}    const uint32_t no = plc_m_drop(IMG.HEAP__, sizeof IMG.HEAP__, at, &bytes);`,
      `${ind}    if (!no) plc::fault(ctx, plc::NULL_REF, ${this.site()});`,
      ...(exits
        ? [
            `${ind}    if (no > 1) ${this.fn("dynamic_exit")}(ctx, no, at, bytes);`,
          ]
        : []),
      `${ind}    ${p.cpp} = nullptr;`,
      `${ind}    plc_m_free(IMG.HEAP__, at);`,
      `${ind}}`,
    );
  }

  /** FB_Exit of a function's, a method's or a body's own instances, as a call ends (as the C++ backend's destructor). */
  private localExits(blocks: VarBlock[], kinds: string[], at = ""): string[] {
    const calls = this.varsOf(blocks, kinds)
      .filter((v) => !v.d.address)
      .reverse()
      .flatMap((v) =>
        this.hookCalls("        ", `${at}${this.id(v.name)}`, v.t, "exit"),
      );
    return calls.length
      ? [
          "    {",
          "        uint32_t done = 0; plc::Steps s{0, done}; const uint8_t copy = 0;",
          ...calls,
          "    }",
        ]
      : [];
  }

  private typeDefaults(ind: string, cpp: string, t: T): void {
    if (t.k === "fb") {
      this.newInstance(ind, cpp, t.name);
      return;
    }
    if (t.k === "elem" || t.k === "string") {
      if (this.scope.kind !== "init")
        this.c.push(`${ind}plc::zero(&${cpp}, sizeof ${cpp});`);
      return;
    }
    if (t.k === "enum") {
      const td = this.types.get(t.name);
      const first =
        td?.definition.kind === "EnumDefinition"
          ? td.definition.members[0]
          : undefined;
      if (first)
        this.c.push(`${ind}${cpp} = ${t.name}__${first.name.toUpperCase()};`);
      return;
    }
    if (t.k === "array") {
      if (!this.hasDefaults(t.of)) {
        if (this.scope.kind !== "init")
          this.c.push(`${ind}plc::zero(&${cpp}, sizeof ${cpp});`);
        return;
      }
      const iv = `i${this.tmpNo++}`;
      const n = t.dims.reduce((a, d) => a * (d.hi - d.lo + 1), 1);
      this.c.push(`${ind}for (int ${iv} = 0; ${iv} < ${n}; ${iv}++) {`);
      this.typeDefaults(ind + "    ", flatAt(cpp, t.dims.length, iv), t.of);
      this.c.push(`${ind}}`);
      return;
    }
    if (t.k === "struct" && this.relLayout(t.name)) {
      this.rawDefaults(ind, `(${cpp}).raw`, t);
      return;
    }
    if (t.k === "struct") {
      const td = this.types.get(t.name)!;
      if (td.definition.kind !== "StructDefinition") return;
      // a UNION: zero, then only the members with an initial value (in order; each over the bytes it shares)
      if (td.definition.union) {
        if (this.scope.kind !== "init")
          this.c.push(`${ind}plc::zero(&${cpp}, sizeof ${cpp});`);
        for (const f of td.definition.fields)
          for (const n of f.names)
            if (f.initialValue)
              this.assignInit(
                ind,
                {
                  k: "lv",
                  cpp: `${cpp}.${this.id(n.toUpperCase())}`,
                  t: this.resolve(f.type),
                },
                f.initialValue,
              );
        return;
      }
      for (const f of td.definition.fields)
        for (const n of f.names) {
          if (f.addressKind === "partly") continue; // at its address, VAR_CONFIG's (writeVarConfig)
          if (f.addressKind === "direct") continue; // at its address, once (image_init)
          const ft = this.resolve(f.type),
            m = `${cpp}.${this.id(n.toUpperCase())}`;
          if (f.initialValue)
            this.assignInit(ind, { k: "lv", cpp: m, t: ft }, f.initialValue);
          else this.typeDefaults(ind, m, ft);
        }
    }
  }

  private hasDefaults(t: T): boolean {
    if (t.k === "fb" || t.k === "enum") return true;
    if (t.k === "array") return this.hasDefaults(t.of);
    if (t.k === "struct") {
      const td = this.types.get(t.name)!;
      return (
        td.definition.kind === "StructDefinition" &&
        td.definition.fields.some(
          (f) =>
            f.addressKind !== "direct" &&
            (f.initialValue || this.hasDefaults(this.resolve(f.type))),
        )
      );
    }
    return false;
  }

  private assignInit(ind: string, p: Place, e: Expression): void {
    const t = p.t;
    const bytes = p.k === "lv" ? undefined : this.rawPtr(p);
    if (bytes !== undefined && this.bytesInit(ind, bytes, t, e)) return;
    if (t.k === "array" && e.kind === "ArrayLiteralExpression") {
      this.arrayInit(ind, p, e);
      return;
    }
    if (
      (t.k === "struct" || t.k === "fb") &&
      e.kind === "StructInitializerExpression"
    ) {
      this.structInit(ind, p, e);
      return;
    }
    if (t.k === "array" || t.k === "struct" || t.k === "fb") {
      if (p.k === "lv") this.typeDefaults(ind, p.cpp, t);
      else this.rawDefaults(ind, this.rawPtr(p)!, t);
      return;
    }
    if (t.k === "string") {
      this.c.push(`${ind}${this.strInto(this.strLv(p).cpp, t.n, t.wide, e)};`);
      return;
    }
    // `r : REFERENCE TO T REF= x`, `:= x`: what it refers to, not a value
    if (
      t.k === "ref" &&
      t.auto &&
      p.k === "lv" &&
      !this.isAddress(e) &&
      e.kind !== "LiteralExpression"
    ) {
      this.c.push(`${ind}${p.cpp} = ${this.refAddr(e)};`);
      return;
    }
    this.c.push(`${ind}${this.store(p, this.expr(e, t))};`);
  }
  /** ADR(..), REF(..). */
  private isAddress(e: Expression): boolean {
    return (
      e.kind === "RefExpression" ||
      (e.kind === "FunctionCallExpression" &&
        e.functionName.toUpperCase() === "ADR")
    );
  }

  /**
   * The elements of an array's initial value, in order. A multi-dimensional array given row by row
   * ([[1, 2, 3], [4, 5, 6]]): a short row's rest at their defaults.
   */
  private flatElements(
    dims: { lo: number; hi: number }[],
    e: ArrayLiteralExpression,
  ): Expression[] {
    if (
      dims.length <= 1 ||
      !e.elements.length ||
      !e.elements.every((x) => x.kind === "ArrayLiteralExpression")
    )
      return e.elements;
    const dflt = { kind: "DefaultValueExpression" } as unknown as Expression;
    const rows = (
      xs: Expression[],
      dims: { lo: number; hi: number }[],
    ): Expression[] => {
      const lists = xs.filter(
        (x): x is ArrayLiteralExpression => x.kind === "ArrayLiteralExpression",
      );
      if (dims.length <= 1 || lists.length !== xs.length) return xs;
      const inner = dims.slice(1),
        size = inner.reduce((a, d) => a * (d.hi - d.lo + 1), 1);
      return lists.flatMap((r) => {
        const f = rows(r.elements, inner).slice(0, size);
        return [...f, ...Array<Expression>(size - f.length).fill(dflt)];
      });
    };
    return rows(e.elements, dims);
  }

  /** The initial value of an array or a structure at `ptr`, in bytes (a direct address); false when it is another. */
  private bytesInit(ind: string, ptr: string, t: T, e: Expression): boolean {
    if (t.k === "array" && e.kind === "ArrayLiteralExpression") {
      const n = t.dims.reduce((a, d) => a * (d.hi - d.lo + 1), 1),
        size = this.stride(t.of),
        elements = this.flatElements(t.dims, e);
      for (let i = 0; i < n; i++) {
        const at = `(${ptr} + ${i} * ${size})`,
          x = elements[i];
        if (x === undefined || x.kind === "DefaultValueExpression")
          this.rawDefaults(ind, at, t.of);
        else this.assignInit(ind, { k: "raw", ptr: at, t: t.of }, x);
      }
      return true;
    }
    if (t.k !== "struct" || e.kind !== "StructInitializerExpression")
      return false;
    this.rawDefaults(ind, ptr, t);
    for (const el of e.elements) {
      const m = this.bytesMember(ptr, t, el.name.toUpperCase());
      if (m) this.assignInit(ind, m, el.value);
    }
    return true;
  }

  private arrayInit(ind: string, p: Place, e: ArrayLiteralExpression): void {
    if (p.k !== "lv" || p.t.k !== "array")
      throw new Unsupported("array initial value");
    const t = p.t,
      n = t.dims.reduce((a, d) => a * (d.hi - d.lo + 1), 1);
    const flat = (i: number) => flatAt(p.cpp, t.dims.length, `${i}`);
    const elements = this.flatElements(t.dims, e);
    elements.slice(0, n).forEach((x, i) => {
      const el: Place = { k: "lv", cpp: flat(i), t: t.of };
      if (x.kind === "DefaultValueExpression")
        this.typeDefaults(ind, el.cpp, t.of);
      else this.assignInit(ind, el, x);
    });
    for (let i = elements.length; i < n; i++)
      this.typeDefaults(ind, flat(i), t.of);
  }

  private structInit(
    ind: string,
    p: Place,
    e: StructInitializerExpression,
  ): void {
    if (p.k !== "lv") throw new Unsupported("structure initial value");
    const t = p.t;
    if (t.k === "fb") this.newInstance(ind, p.cpp, t.name);
    else {
      // the members it does not name at their type's values (a VAR_CONFIG initializer replaces a value already set)
      if (this.scope.kind === "init")
        this.c.push(`${ind}plc::zero(&${p.cpp}, sizeof ${p.cpp});`);
      this.typeDefaults(ind, p.cpp, t);
    }
    this.initMembers(ind, p, e);
  }
  private initMembers(
    ind: string,
    p: Place & { k: "lv" },
    e: StructInitializerExpression,
  ): void {
    const t = p.t;
    for (const el of e.elements) {
      // a member AT %I*, %Q*, %M*: at the address VAR_CONFIG gives it, which also takes this value (writeVarConfig)
      if (this.partlyMember(t, el.name.toUpperCase())) continue;
      if (t.k === "struct" && this.relLayout(t.name)) {
        const m = this.rawMember(`(${p.cpp}).raw`, t, el.name.toUpperCase());
        if (m) this.assignInit(ind, m, el.value);
        continue;
      }
      const ft = this.memberT(t, el.name.toUpperCase());
      this.assignInit(
        ind,
        { k: "lv", cpp: `${p.cpp}.${this.id(el.name.toUpperCase())}`, t: ft },
        el.value,
      );
    }
  }

  private memberT(t: T, name: string): T {
    if (t.k === "struct") {
      const td = this.types.get(t.name)!;
      if (td.definition.kind === "StructDefinition")
        for (const f of td.definition.fields)
          if (f.names.some((n) => n.toUpperCase() === name))
            return this.resolve(f.type);
    }
    if (t.k === "fb") {
      for (const v of this.varsOf(this.allBlocks(t.name)))
        if (v.name === name) return v.t;
    }
    throw new Unsupported(`member ${name} of ${t.k}`);
  }

  // ------------------------------------------------------------------------------------------------- statements

  private stmts(list: Statement[], ind: string): void {
    for (const s of list) if (!this.enEno(s, ind)) this.stmt(s, ind);
  }

  /**
   * A statement whose call has EN or ENO the called POU does not declare itself: IF en THEN statement; eno := TRUE;
   * ELSE eno := FALSE; END_IF (IEC 61131-3 6.6.1.5, Example 4), as ModBee's front end has it (ide/src/core/strucpp.ts).
   * An EN or ENO the POU declares is an ordinary parameter (Example 3).
   */
  private enEno(s: Statement, ind: string): boolean {
    const call =
      s.kind === "FunctionCallStatement"
        ? s.call
        : s.kind === "AssignmentStatement"
          ? s.value
          : undefined;
    if (!call || call.kind !== "FunctionCallExpression") return false;
    const arg = (n: string) =>
      call.arguments.find((a) => a.name?.toUpperCase() === n);
    if (!arg("EN") && !arg("ENO")) return false;
    const own = this.declaredEnEno(call);
    const en = own.en ? undefined : arg("EN"),
      eno = own.eno || arg("ENO")?.blank ? undefined : arg("ENO");
    if (!en && !eno) return false;
    const plain = {
      ...call,
      arguments: call.arguments.filter((a) => a !== en && a !== eno),
    } as FunctionCallExpression;
    const run = (
      s.kind === "FunctionCallStatement"
        ? { ...s, call: plain }
        : { ...s, value: plain }
    ) as Statement;
    const done = (v: boolean, at: string) => {
      if (!eno) return;
      const value = {
        kind: "LiteralExpression",
        literalType: "BOOL",
        value: eno.negated ? !v : v,
        rawValue: String(eno.negated ? !v : v).toUpperCase(),
      } as unknown as Expression;
      this.assign(eno.value, value, at);
    };
    this.c.push(`${ind}if (${en ? this.cond(en.value) : "1"}) {`);
    this.stmt(run, ind + "    ");
    done(true, ind + "    ");
    if (en && eno) {
      this.c.push(`${ind}} else {`);
      done(false, ind + "    ");
    }
    this.c.push(`${ind}}`);
    return true;
  }

  /** Whether the function or block a call runs declares EN as an input and ENO as an output of its own. */
  private declaredEnEno(call: FunctionCallExpression): {
    en: boolean;
    eno: boolean;
  } {
    const name = call.functionName.toUpperCase();
    let blocks = this.functions.get(name)?.varBlocks;
    if (!blocks) {
      const t = this.fbInstance(call)?.t;
      if (t)
        blocks = (this.fbs.get(t.name) ?? this.programs.get(t.name))?.varBlocks;
    }
    // a method (b.M(EN := ...), or M(...) inside its block): its own parameters
    if (!blocks) {
      const dot = name.lastIndexOf("."),
        m = name.slice(dot + 1);
      let type: string | undefined;
      if (dot < 0)
        type =
          this.scope?.fb && !this.functions.has(name)
            ? this.scope.fb
            : undefined;
      else {
        try {
          const pl = this.place(this.nameExpr(name.slice(0, dot)));
          type =
            pl.t.k === "fb" || pl.t.k === "iface"
              ? pl.t.name
              : pl.t.k === "ref" && pl.t.to.k === "fb"
                ? pl.t.to.name
                : undefined;
        } catch {
          type = undefined;
        }
      }
      blocks = type ? this.methodOf(type, m)?.decl.varBlocks : undefined;
    }
    if (!blocks) return { en: false, eno: false };
    const has = (kind: string, n: string) =>
      this.varsOf(blocks, [kind]).some((v) => v.name.toUpperCase() === n);
    return { en: has("VAR_INPUT", "EN"), eno: has("VAR_OUTPUT", "ENO") };
  }

  private stmt(s: Statement, ind: string): void {
    if (s.sourceSpan) {
      this.line = s.sourceSpan.startLine;
      this.at = s.sourceSpan;
    }
    switch (s.kind) {
      case "AssignmentStatement":
        if (s.value.kind === "NewExpression")
          this.newStmt(s.target, s.value, ind);
        else this.assign(s.target, s.value, ind);
        return;
      case "DeleteStatement":
        this.deleteStmt(s.pointer, ind);
        return;
      case "RefAssignStatement": {
        const to = this.refPlace(s.target);
        if (to.k !== "lv" || to.t.k !== "ref" || !to.t.auto)
          throw new Unsupported("REF= to a non-reference");
        this.c.push(`${ind}${to.cpp} = ${this.refAddr(s.source)};`);
        return;
      }
      case "IfStatement": {
        this.c.push(`${ind}if (${this.cond(s.condition)}) {`);
        this.stmts(s.thenStatements, ind + "    ");
        for (const e of s.elsifClauses) {
          this.c.push(`${ind}} else if (${this.cond(e.condition)}) {`);
          this.stmts(e.statements, ind + "    ");
        }
        if (s.elseStatements.length) {
          this.c.push(`${ind}} else {`);
          this.stmts(s.elseStatements, ind + "    ");
        }
        this.c.push(`${ind}}`);
        return;
      }
      case "CaseStatement":
        this.caseStmt(s, ind);
        return;
      case "TryStatement":
        this.tryStmt(s, ind);
        return;
      case "ForStatement":
        this.forStmt(s, ind);
        return;
      case "WhileStatement":
        this.c.push(`${ind}while (${this.cond(s.condition)}) {`);
        this.loopBody(s.body, ind);
        this.c.push(`${ind}}`);
        return;
      case "RepeatStatement":
        // REPEAT ... UNTIL _SFC_ACTION_END: the body of an SFC action (ModBee's SFC lowering); its RETURN leaves the
        // action, not the POU (CODESYS calls an action), as the bytecode's 'scope'
        if (
          s.condition.kind === "VariableExpression" &&
          s.condition.name.toUpperCase() === "_SFC_ACTION_END" &&
          !s.condition.fieldAccess.length
        ) {
          const outer = this.leave,
            end = `action_end${this.tmpNo++}`;
          this.leave = { ...outer, ret: () => `goto ${end};` };
          try {
            this.c.push(`${ind}{`);
            this.stmts(s.body, ind + "    ");
            this.c.push(`${ind}}`, `${ind}${end}:;`);
          } finally {
            this.leave = outer;
          }
          return;
        }
        this.c.push(`${ind}do {`);
        this.loopBody(s.body, ind);
        this.c.push(`${ind}} while (!(${this.cond(s.condition)}));`);
        return;
      case "ExitStatement":
        this.c.push(`${ind}${this.leave.exit()}`);
        return;
      case "ContinueStatement":
        this.c.push(`${ind}${this.leave.next()}`);
        return;
      case "AssignmentAttemptStatement":
        this.c.push(`${ind}(void)${this.attempt(s.target, s.source)};`);
        return;
      case "ReturnStatement":
        this.c.push(`${ind}${this.leave.ret()}`);
        return;
      case "FunctionCallStatement": {
        const call = s.call;
        if (call.kind === "MethodCallExpression") {
          const mc = this.methodCall(call);
          if (!mc) {
            // p.c[1].Cooling(IN := TRUE): a block instance that is a member of a structure, called (not a method)
            const obj = call.object;
            if (obj.kind === "VariableExpression") {
              const step = { kind: "field" as const, name: call.methodName };
              const instance = (
                obj.accessChain
                  ? { ...obj, accessChain: [...obj.accessChain, step] }
                  : {
                      ...obj,
                      fieldAccess: [...obj.fieldAccess, call.methodName],
                    }
              ) as VariableExpression;
              const fc = {
                kind: "FunctionCallExpression",
                sourceSpan: call.sourceSpan,
                functionName: call.methodName,
                arguments: call.arguments,
                instance,
              } as unknown as FunctionCallExpression;
              if (this.fbInstance(fc)) {
                this.fbCall(fc, ind);
                return;
              }
            }
            throw new Unsupported(`method ${call.methodName}`);
          }
          this.c.push(`${ind}(void)(${mc.text});`);
          return;
        }
        if (this.fbInstance(call)) {
          this.fbCall(call, ind);
          return;
        }
        this.c.push(`${ind}(void)(${this.call(call, elemT("LINT"))});`);
        return;
      }
    }
    throw new Unsupported(`statement ${s.kind}`);
  }

  private loopBody(body: Statement[], ind: string): void {
    this.loopDepth++;
    const outer = this.leave;
    this.leave = { ...outer, exit: () => "break;", next: () => "continue;" };
    this.c.push(`${ind}    plc::loop_point(ctx);`);
    this.stmts(body, ind + "    ");
    this.leave = outer;
    this.loopDepth--;
  }

  /**
   * __TRY: its statements are a function of their own (a lambda), which the runtime calls and comes back from after a
   * fault (the service `guard`). RETURN, EXIT and CONTINUE in it end that function with a number and are done after
   * __FINALLY. __CATCH and __FINALLY are outside it: a fault there is that of the __TRY around, or the task's.
   */
  private tryStmt(s: TryStatement, ind: string): void {
    const n = this.tmpNo++,
      outer = this.leave;
    // the ways out that are taken, and whether one is from __CATCH
    const taken = new Set<number>();
    let caught = false;
    const by = (text: (k: number) => string): Leave => {
      const way = (k: number) => () => (taken.add(k), text(k));
      return { ret: way(1), exit: way(2), next: way(3) };
    };
    const inner = ind + "    ";
    this.c.push(
      `${ind}{`,
      `${inner}uint8_t left${n} = 0;`,
      `${inner}auto try${n} = [&]() -> uint8_t {`,
    );
    this.leave = by((k) => `return ${k};`);
    this.stmts(s.body, inner + "    ");
    this.c.push(
      `${inner}    return 0;`,
      `${inner}};`,
      `${inner}const uint32_t fault${n} = plc::guard(ctx, try${n}, left${n});`,
      `${inner}if (fault${n}) {`,
    );
    // what leaves __CATCH runs __FINALLY first
    if (s.finalizer.length)
      this.leave = by((k) => {
        caught = true;
        return `{ left${n} = ${k}; goto finally${n}; }`;
      });
    else this.leave = outer;
    if (s.exception)
      this.c.push(
        `${inner}    ${this.store(this.place(s.exception), `plc::exception_code(fault${n})`)};`,
      );
    this.stmts(s.handler, inner + "    ");
    this.leave = outer;
    this.c.push(`${inner}}`);
    if (caught) this.c.push(`${ind}finally${n}:;`);
    this.stmts(s.finalizer, inner);
    [outer.ret, outer.exit, outer.next].forEach((way, i) => {
      if (taken.has(i + 1))
        this.c.push(`${inner}if (left${n} == ${i + 1}) ${way()}`);
    });
    this.c.push(`${ind}}`);
  }

  /** A CASE label's value, when it is a constant (an enumerated value as its number, a character as its code). */
  private caseLabel(e: Expression): bigint | undefined {
    const v = this.constValue(e);
    if (v !== undefined) return v;
    try {
      const t = this.typed(e).t;
      if (t.k !== "enum" && t.k !== "elem") return undefined;
      const x = this.expr(e, t);
      return /^-?\d+$/.test(x.replace(/[()]|\(u?int\d+_t\)|u?l*$/gi, ""))
        ? BigInt(x.replace(/[()]|\(u?int\d+_t\)|u?l*$/gi, ""))
        : undefined;
    } catch {
      return undefined;
    }
  }
  private caseStmt(s: CaseStatement, ind: string): void {
    const sel = `sel${this.tmpNo++}`;
    const st = this.exprT(s.selector.resolvedType, elemT("DINT"));
    this.c.push(
      `${ind}{`,
      `${ind}    const ${st.k === "elem" || st.k === "enum" ? this.cppOf(st) : "int64_t"} ${sel} = ${this.expr(s.selector, st)};`,
    );
    // IEC 61131-3 7.3.3.3.3 runs the first group whose labels hold the value, so labels may overlap; CODESYS refuses
    // that (C0216, C0217, C0219), so it is worth a warning
    const labels = s.cases.flatMap((c) =>
      c.labels.map((l) => ({
        lo: this.caseLabel(l.start),
        hi: l.end ? this.caseLabel(l.end) : undefined,
        range: !!l.end,
      })),
    );
    labels.forEach((l, k) => {
      const hi = (x: typeof l) => (x.range ? x.hi : x.lo);
      if (l.lo === undefined || hi(l) === undefined) return;
      const prev = labels
        .slice(0, k)
        .find(
          (p) =>
            p.lo !== undefined &&
            hi(p) !== undefined &&
            p.lo <= hi(l)! &&
            l.lo! <= hi(p)!,
        );
      const text = (x: typeof l) => (x.range ? `${x.lo}..${x.hi}` : `${x.lo}`);
      if (prev)
        this.warnings.push({
          message: `CASE label ${text(l)} overlaps the earlier label ${text(prev)}; the first one is used (CODESYS refuses this)`,
          line: s.sourceSpan?.startLine ?? 0,
          column: s.sourceSpan?.startCol ?? 0,
          ...(s.sourceSpan?.file ? { file: s.sourceSpan.file } : {}),
        });
    });
    s.cases.forEach((c, i) => {
      const tests = c.labels.map((l) =>
        l.end
          ? `(${sel} >= ${this.expr(l.start, st)} && ${sel} <= ${this.expr(l.end, st)})`
          : `${sel} == ${this.expr(l.start, st)}`,
      );
      this.c.push(
        `${ind}    ${i ? "} else " : ""}if (${tests.join(" || ")}) {`,
      );
      this.stmts(c.statements, ind + "        ");
    });
    if (s.elseStatements.length) {
      this.c.push(s.cases.length ? `${ind}    } else {` : `${ind}    {`);
      this.stmts(s.elseStatements, ind + "        ");
    }
    if (s.cases.length || s.elseStatements.length) this.c.push(`${ind}    }`);
    this.c.push(`${ind}}`);
  }

  /** IEC 61131-3 7.3.3.4.2, as ModBee's VM runs it: end and step evaluated once; each next value is the variable
   *  plus the step in 64 bits, stored wrapped, and that 64-bit value is tested, so the loop never wraps round. A
   *  variable of 16 bits or fewer with a constant step (or none) holds its sum in 32 bits as well: the same loop,
   *  without 64-bit arithmetic on a 32-bit CPU. */
  private forStmt(s: ForStatement, ind: string): void {
    const v = this.varPlace({
      kind: "VariableExpression",
      name: s.controlVariable,
      subscripts: [],
      fieldAccess: [],
      isDereference: false,
      sourceSpan: s.sourceSpan,
    } as VariableExpression);
    if (v.t.k !== "elem") throw new Unsupported("FOR variable");
    const u = v.t.name === "ULINT" || v.t.name === "LWORD";
    const n = this.tmpNo++;
    const by = s.step ? this.constValue(s.step) : 1n;
    const narrow =
      v.t.e.size <= 2 &&
      by !== undefined &&
      by > -(1n << 30n) &&
      by < 1n << 30n;
    const w = narrow ? "int32_t" : u ? "uint64_t" : "int64_t";
    this.c.push(`${ind}{`);
    this.c.push(
      `${ind}    const ${w} end${n} = (${w})(${this.expr(s.end, v.t)});`,
    );
    const bw = narrow ? "int32_t" : "int64_t";
    this.c.push(
      `${ind}    const ${bw} by${n} = (${bw})(${s.step ? this.expr(s.step, this.exprT(s.step.resolvedType, elemT("DINT"))) : "1"});`,
    );
    this.c.push(
      `${ind}    ${w} next${n} = (${w})(${this.expr(s.start, v.t)});`,
    );
    this.c.push(`${ind}    ${this.store(v, `next${n}`)};`);
    const test =
      by !== undefined
        ? by < 0n
          ? `next${n} >= end${n}`
          : `next${n} <= end${n}`
        : `(by${n} < 0 ? next${n} >= end${n} : next${n} <= end${n})`;
    this.c.push(
      `${ind}    for (; ${test}; next${n} = (${w})(${this.load(v)}) + (${w})by${n}, ${this.store(v, `next${n}`)}) {`,
    );
    this.loopBody(s.body, ind + "    ");
    this.c.push(`${ind}    }`, `${ind}}`);
  }

  private cond(e: Expression): string {
    return `(${this.expr(e, elemT("BOOL"))}) != 0`;
  }

  private assign(target: Expression, value: Expression, ind: string): void {
    if (value.kind === "ArrayLiteralExpression")
      throw new Refused(ARRAY_LITERAL);
    const p = this.place(target);
    if (p.k === "lv" && p.set) {
      // a property of a STRING, structure or array type: the value made in a place of its own, then given to SET
      const v = `prop${this.tmpNo++}`;
      this.c.push(`${ind}{`, `${ind}    ${this.decl(p.t, v)} = {};`);
      this.assignTo({ k: "lv", cpp: v, t: p.t }, value, `${ind}    `);
      this.c.push(`${ind}    ${p.set(v)};`, `${ind}}`);
    } else this.assignTo(p, value, ind);
  }
  private assignTo(p: Place, value: Expression, ind: string): void {
    if (p.t.k === "string") {
      this.c.push(
        `${ind}${this.strInto(this.strLv(p).cpp, p.t.n, p.t.wide, value)};`,
      );
      return;
    }
    if (p.t.k === "array" || p.t.k === "struct" || p.t.k === "fb") {
      const pt = this.partlyIn(p.t);
      if (pt)
        throw new Refused(
          `${pt} has variables at partly specified locations (AT %I*, %Q*, %M*), each at the address VAR_CONFIG gives that variable: it is not copied as a whole; copy its members`,
        );
      const dst =
        p.k === "lv"
          ? `&${p.cpp}`
          : p.k === "mem"
            ? `(ctx.ram + (${p.at}))`
            : p.k === "raw" && p.bit === undefined
              ? p.ptr
              : undefined;
      if (!dst) throw new Unsupported("an aggregate at a bit");
      const size =
        p.k === "lv"
          ? `sizeof ${p.cpp}`
          : `sizeof(${this.decl(p.t, "").trim()})`;
      // TO_BIG_ENDIAN of a structure or an array (the bytecode's genAddr): a copy, each element of it turned around
      let v: Expression = value;
      while (v.kind === "ParenthesizedExpression") v = v.expression;
      const fn =
        v.kind === "FunctionCallExpression" ? v.functionName.toUpperCase() : "";
      if (
        v.kind === "FunctionCallExpression" &&
        ENDIAN_FNS.includes(fn) &&
        !this.functions.has(fn)
      ) {
        this.c.push(
          `${ind}plc::copy(${dst}, ${this.aggSource(this.args(v)[0]!, p.t, ind)}, ${size});`,
        );
        if (fn.includes("BIG") && this.overlaps(p.t))
          throw new Refused(
            `${fn}: ${p.t.k === "struct" || p.t.k === "fb" ? p.t.name : "the array"} holds an overlapped structure (STRUCT OVERLAP), whose members share bytes and so have no one byte order`,
          );
        if (fn.includes("BIG"))
          this.swapInPlace(
            ind,
            p.k === "lv" ? p : { k: "raw", ptr: dst, t: p.t },
            p.t,
          );
        return;
      }
      if (
        !(
          v.kind === "FunctionCallExpression" &&
          ["MOVE", "SEL", "MUX"].includes(fn) &&
          !this.functions.has(fn)
        )
      ) {
        const from = this.typed(value).t;
        if (!this.sameT(from, p.t))
          throw new Refused(
            `type mismatch: ${this.typeShown(from)} to ${this.typeShown(p.t)}`,
          );
      }
      this.c.push(
        `${ind}plc::copy(${dst}, ${this.aggSource(value, p.t, ind)}, ${size});`,
      );
      return;
    }
    this.c.push(`${ind}${this.store(p, this.expr(value, p.t))};`);
  }

  /** The address of a structure's, array's or block's value: a variable, or the input MOVE, SEL or MUX chooses (Table
   *  30: ANY; only the one chosen is evaluated). An input a formal call leaves out: its type's initial values. */
  private aggSource(value: Expression, t: T, ind: string): string {
    const std = (n: string) =>
      value.kind === "FunctionCallExpression" &&
      value.functionName.toUpperCase() === n &&
      !this.functions.has(n);
    if (
      value.kind === "FunctionCallExpression" &&
      (std("MOVE") || std("SEL") || std("MUX"))
    ) {
      const ins = value.arguments.filter((a) => !a.isOutput);
      const input = (name: string, i: number) =>
        ins.find((a) => a.name?.toUpperCase() === name) ??
        (ins[i]?.name ? undefined : ins[i]);
      const src = (
        a: FunctionCallExpression["arguments"][number] | undefined,
      ): string => {
        if (a && !a.defaulted) {
          // Table 30: the inputs are one type, the one the result goes to (the bytecode's genSelectAddr)
          const xt =
            a.value.kind === "FunctionCallExpression"
              ? t
              : this.typed(a.value).t;
          if (!this.sameT(xt, t))
            throw new Refused(
              `${value.functionName.toUpperCase()}: a ${this.typeShown(xt)} where its other inputs are ${this.typeShown(t)}`,
            );
          return this.aggSource(a.value, t, ind);
        }
        const tmp = `dflt${this.tmpNo++}`;
        // no initializer: a RETURN before it jumps over it
        this.c.push(
          `${ind}${this.decl(t, tmp)};`,
          `${ind}plc::zero(&${tmp}, sizeof ${tmp});`,
        );
        this.typeDefaults(ind, tmp, t);
        return `(const void*)&${tmp}`;
      };
      if (std("MOVE")) return src(input("IN", 0));
      if (std("SEL")) {
        const g = input("G", 0);
        if (!g) throw new Unsupported("SEL without G");
        return `((${this.expr(g.value, elemT("BOOL"))}) ? ${src(input("IN1", 2))} : ${src(input("IN0", 1))})`;
      }
      const k = input("K", 0),
        alts = ins.filter((a) => a !== k);
      if (!k || !alts.length) throw new Unsupported("MUX without K or inputs");
      // K outside 0..n-1 gives the last input (CODESYS), as the scalar MUX
      const srcs = alts.map((a) => src(a));
      return `[&]() -> const void* { switch ((int64_t)(${this.expr(k.value, elemT("LINT"))})) { ${srcs
        .slice(0, -1)
        .map((x, i) => `case ${i}: return ${x}; `)
        .join("")}default: return ${srcs[srcs.length - 1]}; } }()`;
    }
    const src = this.place(value);
    if (src.k === "mem") return `(const void*)(ctx.ram + (${src.at}))`;
    if (src.k === "raw" && src.bit === undefined)
      return `(const void*)(${src.ptr})`;
    if (src.k !== "lv") throw new Unsupported("located aggregate");
    return `(const void*)&${src.cpp}`;
  }

  /** The type in t that has variables AT %I*, %Q*, %M* (a copy of t would copy their addresses), or undefined. */
  private partlyIn(t: T, seen = new Set<string>()): string | undefined {
    if (t.k === "array") return this.partlyIn(t.of, seen);
    if (t.k !== "struct" && t.k !== "fb") return undefined;
    if (seen.has(t.name)) return undefined;
    seen.add(t.name);
    if (t.k === "fb") {
      const vs = this.varsOf(this.allBlocks(t.name));
      if (vs.some((v) => v.d.addressKind === "partly")) return t.name;
      for (const v of vs)
        if (
          v.block.blockType !== "VAR_IN_OUT" &&
          v.block.blockType !== "VAR_EXTERNAL"
        ) {
          const x = this.partlyIn(v.t, seen);
          if (x) return x;
        }
      return undefined;
    }
    const td = this.types.get(t.name);
    if (td?.definition.kind !== "StructDefinition") return undefined;
    if (td.definition.fields.some((f) => f.addressKind === "partly"))
      return t.name;
    for (const f of td.definition.fields) {
      const x = this.partlyIn(this.resolve(f.type), seen);
      if (x) return x;
    }
    return undefined;
  }

  /** Whether a value of t holds a STRUCT OVERLAP, whose members have no one byte order. */
  private overlaps(t: T): boolean {
    if (t.k === "array") return this.overlaps(t.of);
    if (t.k !== "struct") return false;
    const td = this.types.get(t.name);
    if (td?.definition.kind !== "StructDefinition") return false;
    return (
      !!td.definition.overlap ||
      td.definition.fields.some((f) => this.overlaps(this.resolve(f.type)))
    );
  }

  /** Each element of a structure or array turned around (TO_BIG_ENDIAN; the bytecode's swapInPlace): a bit member,
   *  a STRING and a one-byte value stay as they are. */
  private swapInPlace(ind: string, pl: Place, t: T): void {
    if (t.k === "elem") {
      if (turnsAround(t))
        this.c.push(
          `${ind}${this.store(pl, `plc::bswap<${t.e.cpp}>(${this.load(pl)})`)};`,
        );
      return;
    }
    if (t.k === "struct") {
      const ptr = this.rawPtr(pl),
        lay = this.relLayout(t.name);
      if (lay) {
        for (const [n, m] of lay.members)
          if (m.bit === undefined)
            this.swapInPlace(ind, this.rawMember(ptr!, t, n)!, m.t);
        return;
      }
      const td = this.types.get(t.name);
      if (td?.definition.kind !== "StructDefinition") return;
      for (const f of td.definition.fields) {
        if (f.address || f.addressKind === "partly") continue;
        for (const n of f.names) {
          const ft = this.resolve(f.type);
          const m =
            pl.k === "lv"
              ? {
                  k: "lv" as const,
                  cpp: `${pl.cpp}.${this.id(n.toUpperCase())}`,
                  t: ft,
                }
              : this.bytesMember(ptr!, t, n.toUpperCase());
          if (m) this.swapInPlace(ind, m, ft);
        }
      }
      return;
    }
    if (t.k !== "array") return;
    const n = t.dims.reduce((a, d) => a * (d.hi - d.lo + 1), 1),
      i = `i${this.tmpNo++}`;
    const el: Place =
      pl.k === "lv"
        ? {
            k: "lv",
            cpp: `(&${pl.cpp}${"[0]".repeat(t.dims.length)})[${i}]`,
            t: t.of,
          }
        : {
            k: "raw",
            ptr: `(${this.rawPtr(pl)} + ${i} * sizeof(${this.decl(t.of, "").trim()}))`,
            t: t.of,
          };
    this.c.push(`${ind}for (int32_t ${i} = 0; ${i} < ${n}; ${i}++) {`);
    this.swapInPlace(ind + "    ", el, t.of);
    this.c.push(`${ind}}`);
  }

  private store(p: Place, v: string): string {
    if (p.k === "raw" && p.bit !== undefined)
      return `[&] { uint8_t* b_ = ${p.ptr}; *b_ = (uint8_t)(((${v}) != 0) ? (*b_ | ${1 << p.bit}) : (*b_ & ${0xff & ~(1 << p.bit)})); }()`;
    const cpp = this.cppOf(p.t);
    if (p.k === "raw")
      return `[&] { ${cpp} v_ = (${cpp})(${v}); plc::copy(${p.ptr}, &v_, sizeof v_); }()`;
    if (p.k === "prop") return p.set(`(${cpp})(${v})`);
    if (p.k === "part") {
      const bt = this.cppOf(p.of.t),
        mask = p.width === 64 ? "~0ULL" : `${(1n << BigInt(p.width)) - 1n}ULL`;
      const part =
        p.width === 1
          ? `(uint64_t)((${v}) != 0)`
          : `((uint64_t)(${v}) & ${mask})`;
      return this.store(
        p.of,
        `(${bt})(((uint64_t)(${this.load(p.of)}) & ~(${mask} << ${p.shift})) | (${part} << ${p.shift}))`,
      );
    }
    if (p.k === "lv") return `${p.cpp} = (${cpp})(${v})`;
    if (p.k === "bit")
      return `ctx.ram[${p.at}] = (uint8_t)(((${v}) != 0) ? (ctx.ram[${p.at}] | ${1 << p.bit}) : (ctx.ram[${p.at}] & ${0xff & ~(1 << p.bit)}))`;
    return `[&] { ${cpp} v_ = (${cpp})(${v}); plc::copy(ctx.ram + ${p.at}, &v_, sizeof v_); }()`;
  }

  private load(p: Place): string {
    if (p.k === "lv") return p.cpp;
    if (p.k === "raw") {
      if (p.bit !== undefined)
        return `(uint8_t)((*(${p.ptr}) >> ${p.bit}) & 1)`;
      const cpp = this.cppOf(p.t);
      return `[&] { ${cpp} v_; plc::copy(&v_, ${p.ptr}, sizeof v_); return v_; }()`;
    }
    if (p.k === "prop") return p.get;
    if (p.k === "part") {
      const mask =
        p.width === 64 ? "~0ULL" : `${(1n << BigInt(p.width)) - 1n}ULL`;
      return `(${this.cppOf(p.t)})(((uint64_t)(${this.load(p.of)}) >> ${p.shift}) & ${mask})`;
    }
    if (p.k === "bit") return `(uint8_t)((ctx.ram[${p.at}] >> ${p.bit}) & 1)`;
    const cpp = this.cppOf(p.t);
    return `[&] { ${cpp} v_; plc::copy(&v_, ctx.ram + ${p.at}, sizeof v_); return v_; }()`;
  }

  // ------------------------------------------------------------------------------------------------ expressions

  /**
   * A fault's site: one number per POU and source line (design 4.3: "one 32-bit number the IDE maps to POU and
   * line"), the table in `sites`. Checks of one line share it, so the compiler may merge checks that are the same.
   */
  private site(): number {
    const key = `${this.scope?.pou ?? ""}:${this.line}`;
    let n = this.siteOf.get(key);
    if (n === undefined) {
      n = this.sites.length;
      this.sites.push({ pou: this.scope?.pou ?? "", line: this.line });
      this.siteOf.set(key, n);
    }
    return n;
  }
  private line = 0;
  /** The controller's limits (CompileOptions.modbeeLimits). */
  limits: {
    minIntervalUs?: number;
    dataBytes?: number;
    dynamicBytes?: number;
  } = {};

  // ---- recursion (IEC 61131-3 6.6.1.1: "The recursive call of POUs and methods is Implementer specific.")
  /** The entry point being written (a body, method, property, task), and the entry points it calls: `?TYPE?KEY` for
   *  a call by the instance's type (any implementation of KEY in TYPE or a type derived from it or implementing it). */
  private body: string | undefined;
  private calls = new Map<string, Set<string>>();
  /** Each body's frame estimate in bytes, its {attribute 'estimated-stack-usage'}, and where it is declared. */
  private frames = new Map<
    string,
    { bytes: number; usage?: number; shown: string; at?: SourceSpan }
  >();
  private edge(to: string): void {
    let s = this.calls.get(this.body!);
    if (!s) this.calls.set(this.body!, (s = new Set()));
    s.add(to);
  }
  /** Start writing an entry point; `sizes` the bytes of its own variables (its frame: a VAR_IN_OUT is an address),
   *  `attrs` its attributes. */
  private beginBody(
    sym: string,
    shown: string,
    sizes: number[],
    attrs?: { name: string; value?: string }[],
    at?: SourceSpan,
  ): void {
    this.body = sym;
    let bytes = 0;
    for (const n of sizes) {
      const a = n >= 8 ? 8 : n >= 4 ? 4 : n >= 2 ? 2 : 1;
      bytes = Math.ceil(bytes / a) * a + n;
    }
    const u = attrs?.find(
      (a) => a.name.toLowerCase() === "estimated-stack-usage",
    )?.value;
    this.frames.set(sym, {
      bytes: Math.ceil(bytes / 8) * 8,
      ...(u !== undefined && /^\s*\d+\s*$/.test(u) ? { usage: Number(u) } : {}),
      shown,
      ...(at ? { at } : {}),
    });
  }
  /** The bytes of a body's own variables: its parameters (a VAR_IN_OUT an address), `kinds` of its other blocks,
   *  and its result. */
  private ownSizes(blocks: VarBlock[], kinds: string[], ret?: T): number[] {
    return [
      ...this.paramsOf(blocks).map((v) =>
        v.dir === "inout" ? 4 : this.frameSize(v.t),
      ),
      ...this.varsOf(blocks, kinds)
        .filter((v) => !v.d.address)
        .map((v) => this.frameSize(v.t)),
      ...(ret ? [this.frameSize(ret)] : []),
    ];
  }
  /** A variable's bytes in a frame: its size; a reference, an interface, an ANY or an open array an address and its
   *  description (8). */
  private frameSize(t: T): number {
    try {
      return this.sizeOf(t);
    } catch {
      return 8;
    }
  }
  private warnings: RuleError[] = [];
  /**
   * The inputs (%I) are read at the start of each task's cycle. An event on an input with no task that runs on its
   * own (cyclic, freewheeling, or an event task with an INTERVAL) never sees the input change, so it never starts:
   * CODESYS has the same rule ("there must be at least one task that is not event-triggered", WAGO's CODESYS help).
   */
  private inputEvents(tasks: ListedTask[]): void {
    if (tasks.some((t) => t.kind !== "event" || t.intervalUs > 0)) return;
    this.scope = { pou: "", kind: "init", vars: new Map() };
    for (const t of tasks) {
      if (t.kind !== "event" || t.single?.kind !== "VariableExpression")
        continue;
      let pl: Place | undefined;
      try {
        pl = this.place(t.single);
      } catch {
        pl = undefined;
      }
      const at = pl && (pl.k === "bit" || pl.k === "mem") ? Number(pl.at) : NaN;
      if (!(at < AREA.Q!)) continue;
      const sp = t.single.sourceSpan;
      this.warnings.push({
        message: `task ${t.written}: its event is an input (%I), and inputs are read only when a task runs; with every task an event task without an INTERVAL, the input is never read and the task never starts: add a cyclic or freewheeling task, or give it an INTERVAL`,
        line: sp?.startLine ?? 0,
        column: sp?.startCol ?? 0,
        ...(sp?.file ? { file: sp.file } : {}),
      });
    }
  }
  /**
   * The recursions: groups of bodies that call each other in a cycle (directly, through others, or through a method
   * or body chosen by the instance's type: of the blocks that ever get there, instances.ts). As CODESYS: a function
   * must not be recursive (C0224 "Call Recursion"); a method or block body may, and so may a function that is called
   * again only through an interface or a reference, whose instance may be another one. For these, and without {attribute 'estimated-stack-usage' := '<bytes>'} a warning says the stack
   * is not known (C0298). A group gets room for as many trips round it (each trip all its bodies' frames, at least 8
   * bytes) as the attribute's bytes hold, at least one, else RECURSION_LEVELS. A task's room is the most calls of
   * recursive bodies on any of its paths; each such body counts its calls (plc::Level) and faults CALL_DEPTH past it.
   * Writes the counts into the units (the `//@level` and `//@calls` marks).
   */
  private stackUse: ModbeeOutput["stack"] = { calls: {}, groups: [] };
  private recursion(taskFns: string[]): ModbeeOutput["recursion"] {
    let instances: Instances | undefined;
    // the calls of each body, and those that are certain: of a function, or of one method whatever the instance
    const all = new Map<string, string[]>(),
      certain = new Map<string, string[]>();
    for (const [n, to] of this.calls) {
      const out = new Set<string>(),
        sure = new Set<string>();
      for (const x of to) {
        const d = /^\?(\w+)\?(\w+)\?(\d*)$/.exec(x);
        if (!d) {
          out.add(x);
          sure.add(x);
          continue;
        }
        const from = d[3] ? this.asked[Number(d[3])] : undefined;
        instances ??= new Instances({
          ast: this.ast,
          functions: this.functions,
          fbs: this.fbs,
          programs: this.programs,
          ifaces: this.ifaces,
          types: this.types,
          globals: this.allGlobalBlocks(),
          resolve: (r) => this.resolve(r),
          chain: (b) => this.chain(b),
          candidates: (t) => this.candidates(t),
          methodOf: (t, m) => this.methodOf(t, m),
          propOf: (t, q) => this.propOf(t, q),
        });
        const may = from && instances.of(from.body, from.obj);
        const fs = new Set<string>();
        for (const c of this.candidates(d[1]!)) {
          const f = !may || may.has(c) ? this.implOf(c, d[2]!) : undefined;
          if (f) fs.add(f);
        }
        for (const f of fs) out.add(f);
        const own =
          from?.obj.kind === "VariableExpression" &&
          from.obj.name.toUpperCase() === "THIS";
        if (own && fs.size === 1) sure.add([...fs][0]!);
      }
      all.set(n, [...out]);
      certain.set(n, [...sure]);
    }
    const next = (n: string): string[] => all.get(n) ?? [];
    const nodes = [...new Set([...this.frames.keys(), ...this.calls.keys()])];
    // strongly connected components (Tarjan), in the order they close: callees before callers
    const index = new Map<string, number>(),
      low = new Map<string, number>(),
      stack: string[] = [],
      on = new Set<string>();
    const groupOf = new Map<string, number>(),
      groups: string[][] = [];
    const visit = (v: string): void => {
      index.set(v, index.size);
      low.set(v, index.get(v)!);
      stack.push(v);
      on.add(v);
      for (const w of next(v)) {
        if (!index.has(w)) {
          visit(w);
          low.set(v, Math.min(low.get(v)!, low.get(w)!));
        } else if (on.has(w)) low.set(v, Math.min(low.get(v)!, index.get(w)!));
      }
      if (low.get(v) !== index.get(v)) return;
      const g: string[] = [];
      for (let w = ""; w !== v; ) {
        w = stack.pop()!;
        on.delete(w);
        groupOf.set(w, groups.length);
        g.push(w);
      }
      groups.push(g);
    };
    for (const n of nodes) if (!index.has(n)) visit(n);
    const levels = new Map<number, number>();
    const fnNames = new Set(
      this.ast.functions.map((f) => f.name.toUpperCase()),
    );
    groups.forEach((members, g) => {
      if (members.length === 1 && !next(members[0]!).includes(members[0]!))
        return;
      const own = members
        .map((m) => ({ m, f: this.frames.get(m) }))
        .filter((x) => x.f)
        .sort(
          (a, b) =>
            (a.f!.at?.file ?? "").localeCompare(b.f!.at?.file ?? "") ||
            (a.f!.at?.startLine ?? 0) - (b.f!.at?.startLine ?? 0) ||
            (a.f!.at?.startCol ?? 0) - (b.f!.at?.startCol ?? 0),
        );
      // the way round from a function back to it
      const round = (
        from: string,
        calls: Map<string, string[]>,
      ): string | undefined => {
        const path = [from],
          seen = new Set(path);
        const find = (l: string): boolean => {
          for (const n of calls.get(l) ?? []) {
            if (n === from) return true;
            if (groupOf.get(n) !== g || seen.has(n)) continue;
            seen.add(n);
            path.push(n);
            if (find(n)) return true;
            path.pop();
          }
          return false;
        };
        return find(from)
          ? [...path, from]
              .map((n) => this.frames.get(n)?.shown ?? n)
              .join(" -> ")
          : undefined;
      };
      const fns = own.filter((x) => fnNames.has(x.m));
      const fn = fns.find((x) => round(x.m, certain));
      if (fn) {
        this.errors.push({
          message: `Call Recursion: ${round(fn.m, certain)} (a function must not call itself, directly or through other calls)`,
          line: fn.f!.at?.startLine ?? 0,
          ...(fn.f!.at?.file ? { file: fn.f!.at.file } : {}),
        });
        return;
      }
      const usage = own.flatMap((x) =>
        x.f!.usage !== undefined ? [x.f!.usage] : [],
      );
      const trip = Math.max(
        8,
        own.reduce((n, x) => n + x.f!.bytes, 0),
      );
      levels.set(
        g,
        usage.length
          ? Math.max(1, Math.floor(Math.max(...usage) / trip))
          : RECURSION_LEVELS,
      );
      const at = own[0];
      if (!usage.length && at)
        this.warnings.push({
          message: `Calculation of stack usage incomplete because of recursive calls, starting at '${at.f!.shown}': room is kept for ${RECURSION_LEVELS} levels; {attribute 'estimated-stack-usage' := '<bytes>'} on it gives the bytes the recursion needs${fns[0] ? ` (a function may be called again through an interface or a reference: ${round(fns[0].m, all)})` : ""}`,
          line: at.f!.at?.startLine ?? 0,
          column: at.f!.at?.startCol ?? 0,
          ...(at.f!.at?.file ? { file: at.f!.at.file } : {}),
        });
    });
    // the most calls of recursive bodies on a path from a body
    const memo = new Map<number, number>();
    const calls = (g: number): number => {
      const known = memo.get(g);
      if (known !== undefined) return known;
      let most = 0;
      for (const m of groups[g]!)
        for (const c of next(m))
          if (groupOf.get(c) !== g)
            most = Math.max(most, calls(groupOf.get(c)!));
      const r = most + (levels.get(g) ?? 0) * groups[g]!.length;
      memo.set(g, r);
      return r;
    };
    const bodies = [...levels.keys()].flatMap((g) => groups[g]!);
    const recursive = new Set(bodies);
    const tasks: Record<string, number> = {};
    for (const t of taskFns)
      tasks[t] = groupOf.has(t) ? calls(groupOf.get(t)!) : 0;
    for (const lines of this.units.values())
      for (let i = lines.length - 1; i >= 0; i--) {
        const l = /^ {4}\/\/@(level|calls) (\w+)(?: (\d+))?$/.exec(lines[i]!);
        if (!l) continue;
        if (l[1] === "level" && recursive.has(l[2]!))
          lines[i] = `    plc::Level level_(ctx, ${l[3]}u);`;
        else if (
          l[1] === "level" &&
          (this.frames.get(l[2]!)?.bytes ?? 0) >= LARGE_FRAME
        )
          lines[i] = `    plc::stack_room(ctx, ${l[3]}u);`;
        else if (l[1] === "calls" && recursive.size)
          lines[i] = `    ctx.calls_left = ${tasks[l[2]!] ?? 0}u;`;
        else lines.splice(i, 1);
      }
    this.stackUse = {
      calls: Object.fromEntries(
        nodes
          .map((n) => [n, [...new Set(next(n))].sort()] as const)
          .filter((x) => x[1].length),
      ),
      groups: [...levels].map(([g, trips]) => ({ bodies: groups[g]!, trips })),
    };
    return { bodies, tasks };
  }
  /** A body's count of its calls (plc::Level) at its start, kept where the body is in a recursion; where it has
   *  large variables of its own, a check of the stack's room (resolved in
   *  write()). */
  private level(): void {
    this.c.push(`    //@level ${this.body} ${this.site()}`);
  }
  private siteOf = new Map<string, number>();
  private sites: { pou: string; line: number }[] = [{ pou: "", line: 0 }];

  /** An array index checked against its bounds (BOUNDS); in 32 bits where the index's type and the bounds fit. */
  /** NOT o => v: a BOOL output into a BOOL variable only (IEC 61131-3 6.6.1.4.3 rule 9: negation of Boolean signals). */
  private negatable(name: string, out: T, to: T): void {
    if (!isBoolT(out) || !isBoolT(to))
      throw new Refused(
        `NOT ${name.toUpperCase()} => : only a BOOL output into a BOOL variable is negated, not ${this.typeShown(out)} into ${this.typeShown(to)}`,
      );
  }
  private indexOf(ix: Expression, lo: number, hi: number): string {
    const fits = (x: number) => x >= -(2 ** 31) && x < 2 ** 31;
    const k = this.constValue(ix),
      t = this.typed(ix).t;
    // a constant index outside the bounds: refused where it is written (the bytecode's element())
    if (k !== undefined && (k < BigInt(lo) || k > BigInt(hi)))
      throw new Refused(`index ${k} out of bounds ${lo}..${hi}`);
    const narrow =
      fits(lo) &&
      fits(hi) &&
      (k !== undefined
        ? k >= -(1n << 31n) && k < 1n << 31n
        : ["SINT", "INT", "DINT", "USINT", "UINT", "BYTE", "WORD"].includes(
            canon(t),
          ));
    if (narrow)
      return `plc::index32(ctx, (int32_t)(${k !== undefined ? `${k}` : this.expr(ix, t)}), ${lo}, ${hi}, ${this.site()})`;
    return `plc::index(ctx, (int64_t)(${this.expr(ix, elemT("LINT"))}), ${lo}, ${hi}, ${this.site()})`;
  }

  /**
   * An expression's value as type `want` (the C++ type of the place it goes to, or of the operation): converted from
   * the type it has as the bytecode does it (genExpr, convert): a REAL toward zero into an integer, a number into a
   * BOOL TRUE when not 0, an integer into a REAL through the double.
   */
  private expr(e: Expression, want: T): string {
    if (want.k === "iface") {
      const t = this.typed(e).t;
      if (t.k === "fb") {
        const pl = this.place(e);
        if (pl.k === "lv") return `(void*)&(${pl.cpp})`;
      }
      if (t.k === "ref" || t.k === "iface")
        return `(void*)(${this.value(e, t)})`;
    }
    // a pointer from another pointer or an address (CODESYS: pt := ADR(x), pt := dw), and back into a number
    if (want.k === "ref" && !want.auto) {
      const f = this.typed(e).t;
      if (
        f.k === "ref" &&
        (f.ptr || want.ptr) &&
        this.cppOf(f) !== this.cppOf(want)
      )
        return `reinterpret_cast<${this.cppOf(want)}>(${this.value(e, f)})`;
      if (want.ptr && f.k === "elem" && isIntT(f))
        return `reinterpret_cast<${this.cppOf(want)}>((uintptr_t)(${this.value(e, f)}))`;
    }
    if (want.k === "elem" && isIntT(want)) {
      const f = this.typed(e).t;
      if (f.k === "ref" && f.ptr)
        return `(${this.cppOf(want)})(uintptr_t)(${this.value(e, f)})`;
    }
    const v = this.value(e, want);
    if (want.k !== "elem" && want.k !== "enum") return v;
    const from = this.resultT(e, want);
    if (
      isBoolT(want) &&
      !isBoolT(from) &&
      (from.k === "elem" || from.k === "enum")
    )
      return `(uint8_t)((${v}) != 0)`;
    if (isIntT(want) && isFloatT(from))
      return this.floatToInt(v, want.name, false);
    if (isTemporalT(want) && isTemporalT(from) && canon(want) !== canon(from))
      return temporalStep(`(int64_t)(${v})`, canon(from), canon(want));
    if (canon(want) === "REAL" && isIntT(from) && sizeT(from) === 8)
      return `(float)(double)(${v})`;
    return `(${this.cppOf(want)})(${v})`;
  }

  /** The operation type of an expression as STruC++ resolved it, else `fallback`. */
  private opT(e: Expression, fallback: T): T {
    const rt = (e as { resolvedType?: IECType }).resolvedType;
    try {
      return this.exprT(rt, fallback);
    } catch {
      return fallback;
    }
  }

  /** An expression's type by ModBee's rules (the bytecode writer's typeOf). */
  private typed(e: Expression): Typed {
    if ((e.kind as string) === "__As")
      return { t: elemT((e as unknown as AsExpression).type) };
    switch (e.kind) {
      case "LiteralExpression": {
        const pre = e.typePrefix?.toUpperCase();
        if (e.literalType === "INT")
          return pre
            ? { t: ELEM[pre] ? elemT(pre) : this.opT(e, elemT("DINT")) }
            : { t: literalType(intLiteral(e)), lit: "int" };
        if (e.literalType === "REAL")
          return pre && ELEM[pre]
            ? { t: elemT(pre) }
            : { t: elemT("LREAL"), lit: "real" };
        if (e.literalType === "BOOL") return { t: elemT("BOOL") };
        if (e.literalType === "NULL")
          return { t: { k: "ref", to: elemT("BYTE") } };
        if (pre === "CHAR" || pre === "WCHAR") return { t: elemT(pre) };
        if (e.literalType === "STRING" || e.literalType === "WSTRING")
          return {
            t: {
              k: "string",
              n: Math.max(
                1,
                characterCount(e.rawValue.replace(/^[A-Z_]+#/i, "")),
              ),
              wide: e.literalType === "WSTRING",
            },
          };
        const tl = temporalLiteral(e.rawValue);
        return { t: tl ? elemT(tl.type) : this.opT(e, elemT("TIME")) };
      }
      case "ParenthesizedExpression":
        return this.typed(e.expression);
      case "RefExpression":
        return { t: { k: "ref", to: this.place(e.operand).t } };
      case "UnaryExpression": {
        const x = this.negLiteral(e);
        if (x) return { t: literalType(x.v), lit: "int" };
        return this.typed(e.operand);
      }
      case "VariableExpression": {
        if (this.enumValue(e))
          return { t: this.opT(e, elemT("INT")), lit: "int" };
        try {
          return { t: this.place(e).t };
        } catch {
          return { t: this.opT(e, elemT("LINT")) };
        }
      }
      case "BinaryExpression": {
        if (CMP.includes(e.operator) || SHORT_CIRCUIT[e.operator])
          return { t: elemT("BOOL") };
        const a = this.typed(e.left),
          b = this.typed(e.right);
        const pa = this.pointerOp(e.operator, a.t, b.t);
        if (pa) return { t: pa };
        if (isTemporalT(a.t) || isTemporalT(b.t))
          return {
            t: temporalResult(e.operator, a.t, b.t) ?? this.opT(e, a.t),
          };
        return unify(a, b);
      }
      case "MethodCallExpression": {
        const mc = this.methodCall(e);
        return { t: mc?.ret ?? this.opT(e, elemT("LINT")) };
      }
      case "FunctionCallExpression": {
        if (e.operation) return this.typed(e.operation);
        if (e.functionName.includes(".") || this.scope?.fb) {
          const mc = this.methodCall(e);
          if (mc) return { t: mc.ret ?? elemT("LINT") };
        }
        e = this.typedCall(e);
        const name = e.functionName.toUpperCase();
        const t = this.callT(name, e) ?? this.opT(e, elemT("LINT"));
        if (!SELECT_FNS.includes(name) || this.functions.has(name))
          return { t };
        const args = this.args(e),
          values = (
            name === "SEL" || name === "MUX" ? args.slice(1) : args
          ).map((a) => this.typed(a).lit);
        return values.length && values.every(Boolean)
          ? { t, lit: values.includes("real") ? "real" : "int" }
          : { t };
      }
    }
    return { t: this.opT(e, elemT("LINT")) };
  }

  /** The type an expression's value has where it is wanted as `want`: an untyped literal takes `want`. */
  private resultT(e: Expression, want: T): T {
    if (e.kind === "ParenthesizedExpression")
      return this.resultT(e.expression, want);
    if (
      e.kind === "UnaryExpression" &&
      e.operator === "-" &&
      !this.negLiteral(e) &&
      want.k === "elem" &&
      !isBoolT(want)
    )
      return want;
    const ty = this.typed(e);
    if (ty.lit === "int")
      return (want.k === "elem" || want.k === "enum") && !isBoolT(want)
        ? want
        : ty.t;
    if (ty.lit === "real") return isFloatT(want) ? want : elemT("LREAL");
    return ty.t;
  }

  /** -literal: the literal negated (the bytecode reads it as one literal). */
  private negLiteral(e: Expression): { v: bigint } | undefined {
    if (e.kind !== "UnaryExpression" || e.operator !== "-") return undefined;
    const o =
      e.operand.kind === "ParenthesizedExpression" ? undefined : e.operand;
    return o?.kind === "LiteralExpression" &&
      o.literalType === "INT" &&
      !o.typePrefix
      ? { v: -intLiteral(o) }
      : undefined;
  }

  private value(e: Expression, want: T): string {
    if ((e.kind as string) === "__As") {
      const x = e as unknown as AsExpression;
      return this.expr(x.expr, elemT(x.type));
    }
    switch (e.kind) {
      case "LiteralExpression":
        return this.literal(e, want);
      case "ParenthesizedExpression":
        return `(${this.value(e.expression, want)})`;
      case "VariableExpression": {
        const en = this.enumValue(e);
        if (en) return en;
        return this.load(this.place(e));
      }
      case "UnaryExpression": {
        const neg = this.negLiteral(e);
        if (neg) return this.intText(neg.v, this.resultT(e, want));
        if (e.operator === "NOT") {
          const t = this.typed(e.operand).t;
          if (isBoolT(t)) return `(uint8_t)(!(${this.expr(e.operand, t)}))`;
          return `(${this.cppOf(t)})(~(${this.expr(e.operand, t)}))`;
        }
        if (
          e.operand.kind === "LiteralExpression" &&
          e.operand.literalType === "REAL" &&
          e.operator === "-"
        )
          return `(-${this.literal(e.operand, want)})`;
        const t =
          want.k === "elem" && !isBoolT(want) ? want : this.typed(e.operand).t;
        if (e.operator === "-")
          return `(${this.cppOf(t)})(-(${this.expr(e.operand, t)}))`;
        return this.expr(e.operand, t);
      }
      case "BinaryExpression":
        return this.binary(e, want);
      case "FunctionCallExpression":
        return this.call(e, want);
      case "MethodCallExpression": {
        const mc = this.methodCall(e);
        if (!mc) throw new Unsupported(`method ${e.methodName}`);
        return mc.text;
      }
      case "RefExpression": {
        const at = this.place(e.operand);
        if (at.k === "lv") return `(&(${at.cpp}))`;
        if (at.k === "mem")
          return `reinterpret_cast<${this.decl(at.t, "(*)")}>(ctx.ram + ${at.at})`;
        throw new Unsupported("REF of a bit");
      }
    }
    if (e.kind === "ArrayLiteralExpression") throw new Refused(ARRAY_LITERAL);
    throw new Unsupported(`expression ${e.kind}`);
  }

  /** An integer as C++ text of type `t` (wrapped into it, as the bytecode's wrapConst); a REAL or LREAL as one. */
  private intText(v: bigint, t: T): string {
    if (isFloatT(t))
      return canon(t) === "REAL"
        ? `(float)(double)(${this.intText(v, elemT("LINT"))})`
        : `(double)(${this.intText(v, elemT("LINT"))})`;
    if (t.k === "elem" && !isBoolT(t) && t.e.size < 8)
      v = t.e.signed
        ? BigInt.asIntN(t.e.size * 8, v)
        : BigInt.asUintN(t.e.size * 8, v);
    else if (t.k === "elem" && t.e.size === 8 && !t.e.signed)
      v = BigInt.asUintN(64, v);
    return v > 0x7fffffffffffffffn
      ? `${v}ULL`
      : v < -0x7fffffffffffffffn
        ? `(-${-v - 1n}LL - 1)`
        : `${v}LL`;
  }

  private literal(e: LiteralExpression, want: T): string {
    // 'A' where a CHAR or WCHAR is wanted (or CHAR#'A'): the code of its character
    if (e.literalType === "STRING" || e.literalType === "WSTRING") {
      const wide =
        e.literalType === "WSTRING" ||
        canon(want) === "WCHAR" ||
        e.typePrefix?.toUpperCase() === "WCHAR";
      return String(iecChars(e.rawValue, wide)[0] ?? 0);
    }
    switch (e.literalType) {
      case "BOOL":
        return e.value === true || String(e.value).toUpperCase() === "TRUE"
          ? "1"
          : "0";
      case "NULL":
        return "nullptr";
      case "INT":
        return this.intText(intLiteral(e), this.resultT(e, want));
      case "REAL": {
        // the double, as JavaScript reads it (shortest text that reads back the same); a REAL takes it rounded once
        const n = Number(e.value);
        const s = !Number.isFinite(n)
          ? Number.isNaN(n)
            ? '__builtin_nan("")'
            : n > 0
              ? "__builtin_inf()"
              : "(-__builtin_inf())"
          : /[.e]/.test(String(n))
            ? String(n)
            : `${n}.0`;
        return canon(this.resultT(e, want)) === "REAL" ? `(float)(${s})` : s;
      }
      case "TIME":
      case "TIME_OF_DAY":
      case "DATE_AND_TIME":
      case "DATE": {
        const ns = this.temporalNs(e);
        return `${ns}LL`;
      }
    }
    throw new Unsupported(`literal ${String(e.literalType)}`);
  }

  private temporalNs(e: LiteralExpression): bigint {
    const t = temporalLiteral(e.rawValue);
    if (!t) throw new Unsupported(`${e.literalType} literal ${e.rawValue}`);
    return t.value;
  }

  private enumValue(e: VariableExpression): string | undefined {
    if (e.subscripts.length) return undefined;
    // __SYSTEM.TYPE_CLASS.TYPE_INT: a DWORD constant
    if (
      e.name.toUpperCase() === "__SYSTEM" &&
      e.fieldAccess.length === 2 &&
      e.fieldAccess[0]!.toUpperCase() === "TYPE_CLASS"
    ) {
      const i = SYSTEM_TYPE_CLASS.indexOf(e.fieldAccess[1]!.toUpperCase());
      if (i < 0)
        throw new Unsupported(`__SYSTEM.TYPE_CLASS.${e.fieldAccess[1]}`);
      return `(uint32_t)${i}u`;
    }
    // TYPE#VALUE or TYPE.VALUE: the type's name, then the value
    const typeName = e.name.toUpperCase();
    const td = this.types.get(typeName);
    // (TYPE#VALUE is the value even where a variable has the type's name; TYPE.VALUE is that variable's member)
    // (a variable of an enumeration type has no members: E.B where a variable e : E is the value too)
    const v = this.scope.vars.get(typeName) ?? this.globals.get(typeName);
    if (
      td?.definition.kind === "EnumDefinition" &&
      e.fieldAccess.length === 1 &&
      ((e as { typedLiteral?: boolean }).typedLiteral || !v || v.t.k === "enum")
    ) {
      const member = e.fieldAccess[0]!.toUpperCase();
      if (td.definition.members.some((m) => m.name.toUpperCase() === member))
        return `${typeName}__${member}`;
    }
    if (e.fieldAccess.length) return undefined;
    const rt = e.resolvedType;
    const name = e.name.toUpperCase();
    const member = name.includes("#") ? name.split("#")[1]! : name;
    // (its own name in a function, a method or a property is the result or the value given)
    if (
      (this.scope.result && name === this.scope.pou) ||
      this.scope.vars.has(name) ||
      this.globals.has(name)
    )
      return undefined;
    // a bare value: the one enumeration without {attribute 'qualified_only'} that has it
    const bare = [...this.types.values()].filter(
      (td) =>
        td.definition.kind === "EnumDefinition" &&
        !td.attributes?.some(
          (a) => a.name.toLowerCase() === "qualified_only",
        ) &&
        td.definition.members.some((m) => m.name.toUpperCase() === member),
    );
    if (rt?.typeKind === "enum") {
      const en = rt as unknown as { name: string; values: string[] };
      const own = this.types.get(en.name.toUpperCase());
      if (
        en.values.some((v) => v.toUpperCase() === member) &&
        !(
          name === member &&
          own?.attributes?.some(
            (a) => a.name.toLowerCase() === "qualified_only",
          ) &&
          bare.length === 1
        )
      )
        return `${en.name.toUpperCase()}__${member}`;
    }
    if (name === member && bare.length === 1)
      return `${bare[0]!.name.toUpperCase()}__${member}`;
    return undefined;
  }

  /** + - * / MOD AND OR XOR and comparisons, as the bytecode's genBinary: in the operands' work type (workType). */
  /** A STRING's place as a C++ char array: a STRING at a direct address (or a member of one) is one wherever it is
   *  (chars have no alignment); a WSTRING only at an even address. */
  private strLv(p: Place): { k: "lv"; cpp: string; t: T } {
    if (p.k === "lv") return p;
    const t = p.t;
    if (
      t.k !== "string" ||
      (p.k !== "mem" && !(p.k === "raw" && p.bit === undefined))
    )
      throw new Unsupported("located STRING");
    const at = p.k === "mem" ? `ctx.ram + (${p.at})` : p.ptr;
    if (
      t.wide &&
      !(
        p.k === "mem" &&
        /^(0x[0-9a-f]+|\d+)$/i.test(p.at.trim()) &&
        Number(p.at.trim()) % 2 === 0
      )
    )
      throw new Unsupported("a WSTRING at an odd or computed address");
    return {
      k: "lv",
      cpp: `(*reinterpret_cast<${this.decl(t, "(*)")}>(${at}))`,
      t,
    };
  }

  /**
   * A whole-byte part of a variable (wo.%B1, dw.%W1) as a place of its own: its bytes inside the variable's, as the
   * controllers lay them out (little-endian: %B0 is the low byte). Only a part at a multiple of its own size, so it
   * is aligned as its type wants.
   */
  private partLv(p: Place): Place {
    if (p.k !== "part" || p.shift % 8 || p.width % 8 || p.shift % p.width)
      return p;
    const of = this.partLv(p.of);
    if (of.k !== "lv") return p;
    return {
      k: "lv",
      cpp: `(*reinterpret_cast<${this.decl(p.t, "(*)")}>(reinterpret_cast<uint8_t*>(&(${of.cpp})) + ${p.shift / 8}))`,
      t: p.t,
    };
  }

  /** A one-bit place's byte and bit, as plc::BitIo's arguments, or undefined. */
  private bitPtr(p: Place): string | undefined {
    if (p.k === "bit") return `ctx.ram + (${p.at}), ${p.bit}`;
    if (p.k === "raw" && p.bit !== undefined) return `${p.ptr}, ${p.bit}`;
    return undefined;
  }

  /** ADR(x): a POINTER TO x's type. */
  private adrT(x: Expression): T {
    if (
      x.kind === "LiteralExpression" &&
      (x.literalType === "STRING" || x.literalType === "WSTRING")
    ) {
      const t = this.typed(x).t;
      return {
        k: "ref",
        to:
          t.k === "string"
            ? t
            : { k: "string", n: 254, wide: x.literalType === "WSTRING" },
        ptr: true,
      };
    }
    return { k: "ref", to: this.place(x).t, ptr: true };
  }

  /** + and - on a POINTER TO (CODESYS: an address counted in bytes): its type, a number for two addresses' difference. */
  private pointerOp(op: string, l: T, r: T): T | undefined {
    const lp = l.k === "ref" && !!l.ptr,
      rp = r.k === "ref" && !!r.ptr,
      int = (t: T) => t.k === "elem" && isIntT(t);
    if (op === "+" && lp && int(r)) return l;
    if (op === "+" && rp && int(l)) return r;
    if (op === "-" && lp && int(r)) return l;
    if (op === "-" && lp && rp) return elemT("LINT");
    return undefined;
  }

  /** The type an integer operation is worked out in (binary's workType: INT * INT in DINT), or undefined. */
  private workOf(x: Expression): T | undefined {
    while (x.kind === "ParenthesizedExpression") x = x.expression;
    if (
      x.kind !== "BinaryExpression" ||
      !["+", "-", "*", "/", "MOD"].includes(x.operator)
    )
      return undefined;
    const lt = this.typed(x.left),
      rt = this.typed(x.right);
    if (
      isTemporalT(lt.t) ||
      isTemporalT(rt.t) ||
      lt.t.k !== "elem" ||
      rt.t.k !== "elem"
    )
      return undefined;
    const t = unify(lt, rt).t;
    return t.k === "elem"
      ? workType(t, lt.lit ? t : lt.t, rt.lit ? t : rt.t)
      : undefined;
  }

  private binary(
    e: Expression & { kind: "BinaryExpression" },
    want: T,
  ): string {
    const op = e.operator,
      isCmp = CMP.includes(op);
    if (SHORT_CIRCUIT[op]) {
      const side = (x: Expression) => this.expr(x, elemT("BOOL"));
      return `(uint8_t)(${side(e.left)} ${SHORT_CIRCUIT[op]} ${side(e.right)})`;
    }
    const lt0 = this.typed(e.left).t,
      rt0 = this.typed(e.right).t;
    if (
      (lt0.k === "struct" ||
        lt0.k === "array" ||
        rt0.k === "struct" ||
        rt0.k === "array") &&
      op !== "=" &&
      op !== "<>"
    )
      throw new Refused(
        `operator ${op} is not defined for ${this.typeShown(lt0.k === "struct" || lt0.k === "array" ? lt0 : rt0)}: = and <> compare structures and arrays element by element (IEC 61131-3 7.3.3.2.2)`,
      );
    if (
      (lt0.k === "struct" || lt0.k === "array") &&
      (op === "=" || op === "<>")
    ) {
      // 7.3.3.2.2: structures and arrays of one type, element by element
      const a = this.place(e.left),
        b = this.place(e.right);
      if (a.k !== "lv" || b.k !== "lv")
        throw new Unsupported("= of a located structure or array");
      const eq = this.eqText(lt0, a.cpp, b.cpp);
      return op === "=" ? `(uint8_t)(${eq})` : `(uint8_t)!(${eq})`;
    }
    // arithmetic on BOOL or a character: none (the bytecode's genBinary); AND, OR, XOR are bit operations
    if (
      !isCmp &&
      !["AND", "OR", "XOR"].includes(op) &&
      lt0.k === "elem" &&
      rt0.k === "elem"
    ) {
      const ch = [lt0, rt0].find(
        (x) => canon(x) === "CHAR" || canon(x) === "WCHAR",
      );
      if (canon(lt0) === "BOOL" || canon(rt0) === "BOOL")
        throw new Refused(`operator ${op} is not defined for BOOL`);
      if (ch)
        throw new Refused(
          `operator ${op} is not defined for ${canon(ch)}; convert it, e.g. CHAR_TO_BYTE`,
        );
    }
    const pt = this.pointerOp(op, lt0, rt0);
    if (pt) {
      // an address and a number of bytes (CODESYS): p + n, n + p, p - n; two addresses: p - q in bytes
      const addr = (x: Expression, t: T) =>
        t.k === "ref"
          ? `(uintptr_t)(${this.value(x, t)})`
          : `(uintptr_t)(intptr_t)(${this.expr(x, elemT("LINT"))})`;
      const v = `(${addr(e.left, lt0)} ${op} ${addr(e.right, rt0)})`;
      return pt.k === "ref"
        ? `reinterpret_cast<${this.cppOf(pt)}>(${v})`
        : `(int64_t)(intptr_t)${v}`;
    }
    if ((lt0.k === "ref" && lt0.ptr) || (rt0.k === "ref" && rt0.ptr)) {
      if (!CMP.includes(op))
        throw new Unsupported(`operator ${op} on pointers`);
      const addr = (x: Expression, t: T) =>
        t.k === "ref"
          ? `(uintptr_t)(${this.value(x, t)})`
          : `(uintptr_t)(intptr_t)(${this.expr(x, elemT("LINT"))})`;
      return `(uint8_t)(${addr(e.left, lt0)} ${op === "=" ? "==" : op === "<>" ? "!=" : op} ${addr(e.right, rt0)})`;
    }
    if (
      lt0.k === "ref" ||
      rt0.k === "ref" ||
      lt0.k === "iface" ||
      rt0.k === "iface"
    ) {
      if (op !== "=" && op !== "<>")
        throw new Unsupported(`operator ${op} on references`);
      return `(uint8_t)((const void*)(${this.value(e.left, lt0)}) ${op === "=" ? "==" : "!="} (const void*)(${this.value(e.right, rt0)}))`;
    }
    const cop = op === "=" ? "==" : op === "<>" ? "!=" : op;
    const lt = this.typed(e.left),
      rt = this.typed(e.right);
    if (lt.t.k === "string" || rt.t.k === "string") {
      if (!isCmp) throw new Unsupported(`operator ${op} on STRING`);
      const w = this.argsWide([e.left, e.right]);
      return `(uint8_t)(plc::str::cmp<${this.chT(w)}>(${this.strExpr(e.left, w)}, ${this.strExpr(e.right, w)}) ${cop} 0)`;
    }
    if (isTemporalT(lt.t) || isTemporalT(rt.t))
      return this.temporalBinary(e, want);
    let ot = unify(lt, rt);
    if (ot.lit && !isCmp && want.k === "elem" && !isBoolT(want))
      ot = { t: want };
    const t = ot.t;
    if (t.k !== "elem" && t.k !== "enum")
      throw new Unsupported(`operator ${op} on ${t.k}`);
    if (op === "AND" || op === "OR" || op === "XOR") {
      const c = op === "AND" ? "&" : op === "OR" ? "|" : "^";
      return `(${this.cppOf(t)})(${this.expr(e.left, t)} ${c} ${this.expr(e.right, t)})`;
    }
    const ct = workType(t, lt.lit ? t : lt.t, rt.lit ? t : rt.t);
    const cpp = this.cppOf(ct);
    const a = this.expr(e.left, ct),
      b = this.expr(e.right, ct);
    if (isCmp) return `(uint8_t)(${a} ${cop} ${b})`;
    if (isFloatT(ct)) {
      if (op === "**")
        return `(${cpp})plc_m_pow_l((double)(${a}), (double)(${b}))`;
      if (!["+", "-", "*", "/"].includes(op))
        throw new Unsupported(`operator ${op} on ${canon(ct)}`);
      return `(${cpp})(${a} ${op} ${b})`;
    }
    switch (op) {
      case "+":
      case "-":
      case "*":
        return `(${cpp})(${a} ${op} ${b})`;
      case "/":
        return `plc::div<${cpp}>(ctx, ${a}, ${b}, ${this.site()})`;
      // IN1 MOD 0 is 0 (IEC 61131-3 Table 29 e)
      case "MOD":
        return `plc::mod0<${cpp}>(${a}, ${b})`;
      case "**":
        return `(${cpp})plc_m_pow_l((double)(${a}), (double)(${b}))`;
    }
    throw new Unsupported(`operator ${op}`);
  }

  /** A time or date operand (milestone 1: the same type on both sides, or a duration times a number), in 64 bits. */
  /** + - * / MOD with a time or date, and their comparisons (the bytecode's temporalResult and genTemporal). */
  private temporalBinary(
    e: Expression & { kind: "BinaryExpression" },
    want: T,
  ): string {
    const op = e.operator,
      cop = op === "=" ? "==" : op === "<>" ? "!=" : op;
    const lt = this.typed(e.left).t,
      rt = this.typed(e.right).t;
    if (CMP.includes(op)) {
      const t = unify(this.typed(e.left), this.typed(e.right)).t;
      return `(uint8_t)(${this.expr(e.left, t)} ${cop} ${this.expr(e.right, t)})`;
    }
    const result = temporalResult(op, lt, rt);
    if (!result)
      throw new Refused(
        `operator ${op} is not defined for ${canon(lt)} and ${canon(rt)}`,
      );
    if (op === "+" || op === "-" || op === "MOD") {
      // a DATE is days: in nanoseconds for the sum
      const side = (x: Expression, t: T) =>
        canon(t) === "DATE"
          ? `((int64_t)(${this.expr(x, t)}) * plc::str::kNsDay)`
          : `(int64_t)(${this.expr(x, t)})`;
      const a = side(e.left, lt),
        b = side(e.right, rt);
      const v =
        op === "MOD"
          ? `plc::mod<int64_t>(ctx, ${a}, ${b}, ${this.site()})`
          : `(int64_t)(${a} ${op} ${b})`;
      return canon(result) === "DATE"
        ? `plc::floordiv(${v}, plc::str::kNsDay)`
        : v;
    }
    void want;
    const [time, factor] = isTemporalT(lt)
      ? [e.left, e.right]
      : [e.right, e.left];
    const tv = this.expr(time, elemT("TIME"));
    if (isFloatT(this.typed(factor).t))
      return `plc::f2i((double)(${tv}) ${op} (double)(${this.expr(factor, elemT("LREAL"))}), false)`;
    const fv = this.expr(factor, elemT("LINT"));
    return op === "*"
      ? `(int64_t)(${tv} * ${fv})`
      : `plc::div<int64_t>(ctx, ${tv}, ${fv}, ${this.site()})`;
  }

  // ------------------------------------------------------------------------------------------------ strings
  // As the bytecode's genStrAddr, genStrFn, strCap and charText, with the VM's string services in modbee_str.h.

  private chT(wide: boolean): string {
    return wide ? "uint16_t" : "char";
  }

  /** Whether a call's text is WSTRING: that of its first argument that is not a literal, else of any (argsWide). */
  private argsWide(xs: Expression[]): boolean {
    const strs = xs.filter((x) => this.typed(x).t.k === "string");
    const wide = (x: Expression) =>
      (this.typed(x).t as { wide?: boolean }).wide === true;
    const fixed = strs.find((x) => !this.litOnly(x));
    return fixed ? wide(fixed) : strs.some(wide);
  }

  private litOnly(e: Expression): boolean {
    if (e.kind === "ParenthesizedExpression") return this.litOnly(e.expression);
    return e.kind === "LiteralExpression";
  }

  /** The characters a string a call makes can hold: its inputs' summed (CONCAT, INSERT, REPLACE) or longest. */
  private strCap(e: Expression): number {
    if (e.kind === "ParenthesizedExpression") return this.strCap(e.expression);
    if (e.kind === "LiteralExpression")
      return Math.max(1, characterCount(e.rawValue.replace(/^[A-Z_]+#/i, "")));
    if (
      e.kind !== "FunctionCallExpression" ||
      this.functions.has(e.functionName.toUpperCase()) ||
      /TO_W?STRING$/i.test(e.functionName)
    ) {
      const t = this.typed(e).t;
      return t.k === "string" ? t.n : 1;
    }
    const name = e.functionName.toUpperCase(),
      xs = this.args(e);
    const caps = xs.map((x) => {
      const xt = this.typed(x).t;
      return xt.k === "string"
        ? this.strCap(x)
        : canon(xt) === "CHAR" || canon(xt) === "WCHAR"
          ? 1
          : 0;
    });
    const sum = ["CONCAT", "INSERT", "REPLACE"].includes(name);
    return Math.min(
      this.argsWide(xs) ? 32767 : 65534,
      Math.max(1, sum ? caps.reduce((a, b) => a + b, 0) : Math.max(...caps)),
    );
  }

  /** The text of a string expression, a `const C*` (C: char, or uint16_t for a WSTRING), as `wide` wants it. */
  private strExpr(e: Expression, wide?: boolean): string {
    if (e.kind === "ParenthesizedExpression")
      return this.strExpr(e.expression, wide);
    const t = this.typed(e).t;
    const w = wide ?? (t.k === "string" ? t.wide : canon(t) === "WCHAR");
    if (canon(t) === "CHAR" || canon(t) === "WCHAR") return this.charText(e, w);
    if (
      e.kind === "LiteralExpression" &&
      (e.literalType === "STRING" || e.literalType === "WSTRING")
    ) {
      const inner = e.rawValue.replace(/^[A-Z_]+#/i, "").slice(1, -1);
      if (!w)
        return e.literalType === "STRING"
          ? `"${translateIECString(inner)}"`
          : `"${iecChars(e.rawValue, false)
              .map((c) => `\\${c.toString(8).padStart(3, "0")}`)
              .join("")}"`;
      return `reinterpret_cast<const uint16_t*>(u"${iecChars(e.rawValue, true)
        .map((c) => `\\x${c.toString(16).padStart(4, "0")}`)
        .join("")}")`;
    }
    if (t.k !== "string")
      throw new Unsupported(`a STRING from ${t.k === "elem" ? t.name : t.k}`);
    if (t.wide !== w && !this.litOnly(e))
      throw new Refused(
        w
          ? "a STRING where a WSTRING is wanted: convert it with STRING_TO_WSTRING"
          : "a WSTRING where a STRING is wanted: convert it with WSTRING_TO_STRING",
      );
    if (
      e.kind === "FunctionCallExpression" &&
      !e.operation &&
      !this.methodString(e)
    ) {
      const n = this.strCap(e);
      return this.strCall(e, `plc::Buf<${this.chT(w)}, ${n}>().s`, n, w);
    }
    return this.strLv(this.place(e)).cpp;
  }

  /** A method's STRING result written as a call (obj.M(...), or M(...) in the block): the caller's temporary. */
  private methodString(e: FunctionCallExpression): string | undefined {
    if (this.functions.has(e.functionName.toUpperCase())) return undefined;
    const mc =
      e.functionName.includes(".") || this.scope?.fb
        ? this.methodCall(e)
        : undefined;
    return mc?.ret?.k === "string" ? mc.text : undefined;
  }

  /** A CHAR as a STRING of one character, a WCHAR as a WSTRING; the other width through Windows-1252. */
  private charText(e: Expression, wide: boolean): string {
    const cw = canon(this.typed(e).t) === "WCHAR";
    let v = this.expr(e, elemT(cw ? "WCHAR" : "CHAR"));
    if (cw && !wide) v = `plc::str::narrowChar(${v})`;
    if (!cw && wide) v = `plc::str::wideChar(${v})`;
    return `plc::str::chr<${this.chT(wide)}>(plc::Buf<${this.chT(wide)}, 1>().s, ${v})`;
  }

  /** `d` (room for `cap` characters) := e; a call that reads `d` itself makes its text in a buffer of its own first. */
  private strInto(
    d: string,
    cap: number,
    wide: boolean,
    e: Expression,
  ): string {
    const C = this.chT(wide);
    const inner = e.kind === "ParenthesizedExpression" ? e.expression : e;
    // texts are joined with CONCAT (the bytecode: "operator + is not defined for STRING")
    if (inner.kind === "BinaryExpression" && !CMP.includes(inner.operator))
      throw new Refused(
        `operator ${inner.operator} is not defined for ${wide ? "WSTRING" : "STRING"} (use CONCAT)`,
      );
    if (
      inner.kind === "FunctionCallExpression" &&
      !inner.operation &&
      this.typed(inner).t.k === "string" &&
      !this.reads(inner, d)
    )
      return this.strCall(inner, d, cap, wide);
    return `plc::str::assign<${C}>(${d}, ${cap}, ${this.strExpr(e, wide)})`;
  }

  /** Whether an expression may read the variable whose C++ is `d` (its root name: a[i] and a[j] may be the same). */
  private reads(e: Expression, d: string): boolean {
    const root = (x: string) => x.split(/[[]/)[0]!;
    let hit = false;
    const visit = (x: unknown): void => {
      if (hit || !x || typeof x !== "object") return;
      if (Array.isArray(x)) {
        x.forEach(visit);
        return;
      }
      const n = x as { kind?: string };
      if (n.kind === "VariableExpression") {
        try {
          const p = this.place(n as Expression);
          if (p.k === "lv" && root(p.cpp) === root(d)) hit = true;
        } catch {
          /* not a place */
        }
      }
      for (const [k, v] of Object.entries(n))
        if (k !== "resolvedType" && k !== "sourceSpan") visit(v);
    };
    visit(e);
    return hit;
  }

  /** A call that makes a string, written into `d` (room for `cap` characters); its value is `d`. */
  private strCall(
    e: FunctionCallExpression,
    d: string,
    cap: number,
    wide: boolean,
  ): string {
    const C = this.chT(wide),
      name = e.functionName.toUpperCase();
    const user = this.functions.get(name);
    if (user)
      return `plc::str::assign<${C}>(${d}, ${cap}, ${this.userCall(user, e)})`;
    const ms = this.methodString(e);
    if (ms) return `plc::str::assign<${C}>(${d}, ${cap}, ${ms})`;
    const xs = this.args(e);
    const w = this.argsWide(xs);
    const txt = (x: Expression) => this.strExpr(x, w);
    const int = (x: Expression) => this.expr(x, elemT("LINT"));
    const arg = (n: string, i: number) => this.stdArg(e, n, i);
    // conversions into a STRING or WSTRING
    const conv = /^(?:([A-Z_]+)_)?TO_(W?STRING)$/.exec(name);
    if (conv && xs.length === 1)
      return this.toText(xs[0]!, conv[1], d, cap, wide);
    switch (name) {
      case "CONCAT": {
        // a third input onwards: what is joined so far in a buffer of the summed length
        let acc = txt(xs[0]!),
          n = this.strCap(xs[0]!);
        for (const x of xs.slice(1, -1)) {
          n = Math.min(w ? 32767 : 65534, n + this.strCap(x));
          acc = `plc::str::concat<${C}>(plc::Buf<${C}, ${n}>().s, ${n}, ${acc}, ${txt(x)})`;
        }
        return `plc::str::concat<${C}>(${d}, ${cap}, ${acc}, ${txt(xs[xs.length - 1]!)})`;
      }
      case "LEFT":
      case "RIGHT":
        return `plc::str::${name.toLowerCase()}<${C}>(${d}, ${cap}, ${txt(arg("IN", 0))}, ${int(arg("L", 1))})`;
      case "MID":
        return `plc::str::mid<${C}>(${d}, ${cap}, ${txt(arg("IN", 0))}, ${int(arg("L", 1))}, ${int(arg("P", 2))})`;
      case "INSERT":
        return `plc::str::insert<${C}>(${d}, ${cap}, ${txt(arg("IN1", 0))}, ${txt(arg("IN2", 1))}, ${int(arg("P", 2))})`;
      case "DELETE":
        return `plc::str::del<${C}>(${d}, ${cap}, ${txt(arg("IN", 0))}, ${int(arg("L", 1))}, ${int(arg("P", 2))})`;
      case "REPLACE":
        return `plc::str::replace<${C}>(${d}, ${cap}, ${txt(arg("IN1", 0))}, ${txt(arg("IN2", 1))}, ${int(arg("L", 2))}, ${int(arg("P", 3))})`;
      case "MOVE":
        return `plc::str::assign<${C}>(${d}, ${cap}, ${txt(xs[0]!)})`;
      case "SEL":
        return `plc::str::assign<${C}>(${d}, ${cap}, (${this.cond(arg("G", 0))}) ? ${txt(arg("IN1", 2))} : ${txt(arg("IN0", 1))})`;
      case "MUX": {
        const ins = xs.slice(1);
        const pick = `([&]() -> const ${C}* { const int64_t k_ = ${int(xs[0]!)}; ${ins
          .slice(0, -1)
          .map((x, i) => `if (k_ == ${i}) return ${txt(x)}; `)
          .join("")}return ${txt(ins[ins.length - 1]!)}; }())`;
        return `plc::str::assign<${C}>(${d}, ${cap}, ${pick})`;
      }
      case "MIN":
      case "MAX":
        return `plc::str::assign<${C}>(${d}, ${cap}, ${xs.map(txt).reduce((a, b) => `plc::str::s${name.toLowerCase()}<${C}>(${a}, ${b})`)})`;
    }
    throw new Unsupported(`standard function ${name} giving a STRING`);
  }

  /** <T>_TO_STRING, TO_STRING, ..._TO_WSTRING: the value as text (the bytecode's genStrFn, conversion part). */
  private toText(
    x: Expression,
    fromName: string | undefined,
    d: string,
    cap: number,
    wide: boolean,
  ): string {
    const C = this.chT(wide);
    const xt = this.typed(x).t;
    const from =
      fromName ??
      (xt.k === "string"
        ? xt.wide
          ? "WSTRING"
          : "STRING"
        : canon(this.resultT(x, elemT("DINT"))));
    if (from === "STRING" || from === "WSTRING") {
      const fw = from === "WSTRING";
      if (fw === wide)
        return `plc::str::assign<${C}>(${d}, ${cap}, ${this.strExpr(x, fw)})`;
      return wide
        ? `plc::str::widen(${d}, ${cap}, ${this.strExpr(x, false)})`
        : `plc::str::narrow(${d}, ${cap}, ${this.strExpr(x, true)})`;
    }
    if (from === "CHAR" || from === "WCHAR")
      return `plc::str::assign<${C}>(${d}, ${cap}, ${this.charText(x, wide)})`;
    // a number as text: into a STRING, and from there into the WSTRING
    const into = wide ? "plc::Buf<char, 40>().s" : d,
      n = wide ? 40 : cap;
    let s: string;
    const t = elemT(from);
    if (!ELEM[from]) throw new Unsupported(`${from}_TO_STRING`);
    const v = this.expr(x, t);
    if (from === "BOOL")
      s = `plc::str::assign<char>(${into}, ${n}, (${v}) ? "TRUE" : "FALSE")`;
    else if (from === "REAL" || from === "LREAL")
      s = `plc::str::from_real(${into}, ${n}, ${v}, ${from === "REAL" ? 7 : 15})`;
    else if (from === "LDATE")
      s = `plc::str::from_temporal(${into}, ${n}, plc::str::DATE, plc::floordiv(${v}, plc::str::kNsDay))`;
    else if (isTemporalT(t))
      s = `plc::str::from_temporal(${into}, ${n}, plc::str::${canon(t)}, ${v})`;
    else if (from === "ULINT" || from === "LWORD")
      s = `plc::str::from_uint(${into}, ${n}, ${v})`;
    else s = `plc::str::from_int(${into}, ${n}, ${v})`;
    return wide ? `plc::str::widen(${d}, ${cap}, ${s})` : s;
  }

  /** STRING_TO_<T>, WSTRING_TO_<T>: the text's value (a WSTRING read as a STRING first). */
  private fromText(x: Expression, fromWide: boolean, to: string): string {
    let s = this.strExpr(x, fromWide);
    if (fromWide) {
      const n = this.strCap(x);
      s = `plc::str::narrow(plc::Buf<char, ${n}>().s, ${n}, ${s})`;
    }
    if (to === "CHAR" || to === "WCHAR")
      return `(${ELEM[to]!.cpp})(${this.strExpr(x, to === "WCHAR")}[0])`;
    if (to === "BOOL") return `plc::str::to_bool(${s})`;
    if (to === "REAL") return `(float)plc::str::to_real(${s})`;
    if (to === "LREAL") return `plc::str::to_real(${s})`;
    if (to === "LDATE")
      return `(int64_t)(plc::str::to_temporal(${s}, plc::str::DATE) * plc::str::kNsDay)`;
    if (isTemporalT(elemT(to)))
      return `plc::str::to_temporal(${s}, plc::str::${canon(elemT(to))})`;
    return `(${ELEM[to]!.cpp})plc::str::to_int(${s})`;
  }

  // ------------------------------------------------------------------------------------------------- places

  /** What a reference, pointer or interface given by a call is as a place: a REFERENCE TO what it names. */
  private namedBy(call: string, t: T, keepRef: boolean): Place {
    return t.k === "ref" && t.auto && !keepRef
      ? {
          k: "lv",
          cpp: `(*plc::deref(ctx, ${call}, ${this.site()}))`,
          t: t.to,
          dyn: true,
        }
      : { k: "lv", cpp: call, t };
  }
  private place(e: Expression): Place {
    if (e.kind === "ParenthesizedExpression") return this.place(e.expression);
    const keepRef = this.keepRef;
    if (e.kind !== "VariableExpression") this.keepRef = false; // not for the arguments of a call
    if (e.kind === "FunctionCallExpression" && !e.operation) {
      // a function's STRING, structure or array result: the caller's temporary
      const f = this.functions.get(e.functionName.toUpperCase());
      const ret =
        f?.returnType && f.returnType.name.toUpperCase() !== "VOID"
          ? this.resolve(f.returnType)
          : undefined;
      if (f && ret && this.aggregate(ret))
        return { k: "lv", cpp: this.userCall(f, e), t: ret };
      if (f && ret && (ret.k === "ref" || ret.k === "iface"))
        return this.namedBy(this.userCall(f, e), ret, keepRef);
    }
    if (
      e.kind === "MethodCallExpression" ||
      (e.kind === "FunctionCallExpression" &&
        !e.operation &&
        !this.functions.has(e.functionName.toUpperCase()))
    ) {
      const mc = this.methodCall(e);
      if (mc?.ret && this.aggregate(mc.ret))
        return { k: "lv", cpp: mc.text, t: mc.ret };
      // what the call gives names an instance: a.Next().M()
      if (mc?.ret && (mc.ret.k === "ref" || mc.ret.k === "iface"))
        return this.namedBy(mc.text, mc.ret, keepRef);
    }
    if (e.kind === "ArrayLiteralExpression") throw new Refused(ARRAY_LITERAL);
    if (e.kind !== "VariableExpression")
      throw new Unsupported(`a place of ${e.kind}`);
    return this.varPlace(e);
  }

  private varPlace(e: VariableExpression, from?: Place): Place {
    // refPlace: a REFERENCE TO at the end of the path is the reference itself, not what it names
    const keepRef = this.keepRef;
    this.keepRef = false;
    const name = e.name.toUpperCase();
    // THIS^ (CODESYS): the instance itself, which THIS already stands for here
    const self =
      (name === "THIS" || name === "SUPER") && !!this.scope?.vars.get(name);
    if (self && e.accessChain?.[0]?.kind === "dereference")
      e = { ...e, accessChain: e.accessChain.slice(1), isDereference: false };
    else if (self) e = { ...e, isDereference: false };
    if (
      e.isDereference &&
      !e.accessChain?.some((x) => x.kind === "dereference")
    )
      throw new Unsupported("dereference");
    let base: ScopeVar | undefined;
    if (this.scope.result && name === this.scope.pou) base = this.scope.result;
    if (from?.k === "lv") base = { cpp: from.cpp, t: from.t };
    else if (from) base = { cpp: "", t: from.t, located: from };
    base ??= this.scope.vars.get(name) ?? this.globals.get(name);
    if (!base) {
      const pi = this.instances.find((i) => i.inst === name);
      if (pi) base = { cpp: `IMG.${pi.cpp}`, t: { k: "fb", name: pi.type } };
    }
    if (!base && this.programs.has(name)) {
      const inst = this.instances.filter((i) => i.type === name);
      const one =
        inst.find((i) => i.inst === name) ??
        (inst.length === 1 ? inst[0] : undefined);
      if (one) base = { cpp: `IMG.${one.cpp}`, t: { k: "fb", name } };
    }
    if (!base) throw new Unsupported(`name ${name}`);
    if (base.located) {
      // a located variable: only partial accesses of it
      let pl: Place = base.located;
      const steps = e.accessChain ?? [
        ...(e.subscripts.length
          ? [{ kind: "subscript" as const, indices: e.subscripts }]
          : []),
        ...e.fieldAccess.map((f) => ({ kind: "field" as const, name: f })),
      ];
      for (const step of steps) {
        if (
          step.kind === "subscript" &&
          pl.k === "mem" &&
          pl.t.k === "array" &&
          pl.t.of.k === "elem"
        ) {
          // an element of an array at an address: its bytes in the image, row by row
          const at = pl.t,
            size = at.of.k === "elem" ? at.of.e.size : 0;
          let off = "0";
          step.indices.forEach((ix, k) => {
            const d = at.dims[k]!,
              inner = at.dims
                .slice(k + 1)
                .reduce((acc, x) => acc * (x.hi - x.lo + 1), 1);
            off = `${off} + ${this.indexOf(ix, d.lo, d.hi)} * ${inner * size}`;
          });
          if (step.indices.length !== at.dims.length)
            throw new Unsupported("a row of a located array");
          pl = { k: "mem", at: `${pl.at} + ${off}`, t: at.of };
          continue;
        }
        if (step.kind === "field") {
          const dm = this.directMember(pl.t, step.name.toUpperCase());
          if (dm) {
            pl = dm;
            continue;
          }
          const ptr = this.rawPtr(pl);
          const m =
            ptr &&
            (pl.k === "lv"
              ? this.rawMember(ptr, pl.t, step.name.toUpperCase())
              : this.bytesMember(ptr, pl.t, step.name.toUpperCase()));
          if (m) {
            pl = m;
            continue;
          }
        }
        if (
          step.kind === "subscript" &&
          (pl.k === "raw" || pl.k === "mem") &&
          pl.t.k === "array" &&
          step.indices.length === pl.t.dims.length
        ) {
          pl = this.rawElement(pl, step.indices);
          continue;
        }
        if (pl.k === "lv")
          return this.varPlace(
            {
              ...e,
              name: "__LV__",
              accessChain: steps.slice(steps.indexOf(step)),
            } as VariableExpression,
            pl,
          );
        const part =
          step.kind === "field" ? this.partOf(pl.t, step.name) : undefined;
        if (!part) throw new Unsupported("a member of a located variable");
        pl = { k: "part", of: pl, ...part };
      }
      return pl;
    }
    let cpp = base.cpp,
      t = base.t,
      dyn = base.dyn === true;
    const chain = e.accessChain ?? [
      ...(e.subscripts.length
        ? [{ kind: "subscript" as const, indices: e.subscripts }]
        : []),
      ...e.fieldAccess.map((f) => ({ kind: "field" as const, name: f })),
    ];
    let part: Place | undefined;
    // a REFERENCE TO is what it names wherever it is used (NULL a fault, as the bytecode's CHKREF)
    const follow = (last: boolean) => {
      if (t.k === "ref" && t.auto && !(last && keepRef)) {
        cpp = `(*plc::deref(ctx, ${cpp}, ${this.site()}))`;
        t = t.to;
        dyn = true;
      }
    };
    follow(!chain.length);
    for (const [si, step] of chain.entries()) {
      if (si) follow(false);
      const derived = dyn;
      dyn = step.kind === "dereference";
      if (part) {
        // a part of a part (d.%W1.%B1)
        const p2 =
          step.kind === "field" ? this.partOf(part.t, step.name) : undefined;
        if (!p2) throw new Unsupported("a member of a partial access");
        part = { k: "part", of: part, ...p2 };
        continue;
      }
      if (step.kind === "field") {
        const f = step.name.toUpperCase();
        const p = this.partOf(t, f);
        if (p) {
          part = { k: "part", of: { k: "lv", cpp, t }, ...p };
          continue;
        }
        const rm = this.rawMember(`(${cpp}).raw`, t, f);
        if (rm) {
          // a member of a structure with relative locations: its bytes; on from there
          const rest = chain.slice(chain.indexOf(step) + 1);
          if (rm.k === "lv") {
            if (!rest.length) return rm;
            return this.varPlace(
              { ...e, name: "__LV__", accessChain: rest } as VariableExpression,
              rm,
            );
          }
          let pl: Place = rm;
          for (const st of rest) {
            const ptr = this.rawPtr(pl);
            if (st.kind === "field" && ptr) {
              const m = this.bytesMember(ptr, pl.t, st.name.toUpperCase());
              if (m) {
                pl = m;
                continue;
              }
            }
            if (
              st.kind === "subscript" &&
              pl.k === "raw" &&
              pl.t.k === "array"
            ) {
              pl = this.rawElement(pl, st.indices);
              continue;
            }
            const pp =
              st.kind === "field" ? this.partOf(pl.t, st.name) : undefined;
            if (!pp)
              throw new Unsupported(
                "a member of a structure with relative locations",
              );
            pl = { k: "part", of: pl, ...pp };
          }
          return pl;
        }
        // a property of a block or of an interface
        const owner =
          t.k === "fb" || t.k === "iface"
            ? t.name
            : t.k === "ref" && t.to.k === "fb"
              ? t.to.name
              : undefined;
        if (
          owner &&
          this.propOf(owner, f) &&
          !(
            t.k === "fb" &&
            this.varsOf(this.allBlocks(owner)).some((v) => v.name === f)
          )
        ) {
          const obj =
            t.k === "ref" ? `(*plc::deref(ctx, ${cpp}, ${this.site()}))` : cpp;
          part = this.propPlace(
            t.k === "iface" ? `plc::deref(ctx, ${cpp}, ${this.site()})` : obj,
            owner,
            f,
            t.k === "ref" || derived,
            name === "__LV__"
              ? undefined
              : {
                  ...e,
                  accessChain: chain.slice(0, si),
                  subscripts: [],
                  fieldAccess: [],
                },
          );
          if (part.k === "lv") {
            if (si === chain.length - 1) return part;
            ({ cpp, t } = part);
            part = undefined;
          }
          continue;
        }
        const dm = this.directMember(t, f);
        if (dm) {
          const rest = chain.slice(chain.indexOf(step) + 1);
          return rest.length
            ? this.varPlace(
                {
                  ...e,
                  name: "__LV__",
                  accessChain: rest,
                } as VariableExpression,
                dm,
              )
            : dm;
        }
        // the block's own VAR_IN_OUT, which a variable of the method hides (THIS^.io)
        if (
          name === "THIS" &&
          si === 0 &&
          t.k === "fb" &&
          this.varsOf(this.allBlocks(t.name), ["VAR_IN_OUT"]).some(
            (v) => v.name === f,
          )
        ) {
          const to = this.memberT(t, f);
          cpp =
            to.k === "open"
              ? `${cpp}.${this.id(f)}`
              : `(*plc::deref(ctx, ${cpp}.${this.id(f)}, ${this.site()}))`;
          t = to;
          dyn = true;
          continue;
        }
        const pd = this.partlyMember(t, f);
        if (pd) {
          if (chain.indexOf(step) !== chain.length - 1)
            throw new Unsupported(
              "a part of a variable at a partly specified location",
            );
          return this.partlyPlace(
            `${cpp}.${this.id(f)}__AT`,
            this.memberT(t, f),
          );
        }
        // CODESYS's __SYSTEM.AnyType (the bytecode's ANY_MEMBERS): pValue the address, TypeClass and diSize in the descriptor
        if (t.k === "any") {
          if (f === "PVALUE") {
            cpp = `(*reinterpret_cast<uint8_t**>(&(${cpp}).p))`;
            t = { k: "ref", to: elemT("BYTE"), ptr: true };
            continue;
          }
          if (f === "TYPECLASS") {
            cpp = `(${cpp}).d->cls`;
            t = elemT("DWORD");
            continue;
          }
          if (f === "DISIZE") {
            cpp = `(*reinterpret_cast<const int32_t*>(&(${cpp}).d->size))`;
            t = elemT("DINT");
            continue;
          }
          throw new Refused(
            `ANY has no member '${f}' (TypeClass, pValue, diSize)`,
          );
        }
        const shared =
          t.k === "fb" &&
          this.varsOf(this.allBlocks(t.name)).find(
            (v) => v.name === f && this.statics.has(v.block),
          );
        t = this.memberT(t, f);
        cpp = shared
          ? `IMG.${this.id(`${this.statics.get(shared.block)}${f}`)}`
          : `${cpp}.${this.id(f)}`;
      } else if (step.kind === "subscript") {
        if (t.k === "ref" && t.ptr) {
          // p[i]: what lies i of its type after what p names, (p + i * SIZEOF(type))^ (CODESYS "Index access to pointers")
          if (step.indices.length !== 1)
            throw new Refused("a POINTER takes one index");
          const ix = this.expr(step.indices[0]!, elemT("LINT"));
          cpp = `plc::deref(ctx, ${cpp}, ${this.site()})[(ptrdiff_t)(${ix})]`;
          t = t.to;
          dyn = true;
          continue;
        }
        if (t.k === "string") {
          // a STRING as an ARRAY[0..n] OF BYTE, a WSTRING of WORD (the bytecode's asBytes)
          if (step.indices.length !== 1)
            throw new Unsupported("a STRING with more than one index");
          const ix = this.indexOf(step.indices[0]!, 0, t.n);
          cpp = t.wide
            ? `(${cpp})[${ix}]`
            : `reinterpret_cast<uint8_t*>(${cpp})[${ix}]`;
          t = elemT(t.wide ? "WORD" : "BYTE");
          continue;
        }
        if (t.k === "open") {
          // row by row through the view's bounds
          if (step.indices.length !== t.dims)
            throw new Unsupported(
              "an ARRAY[*] with fewer indices than dimensions",
            );
          const v = cpp;
          let flat = "";
          step.indices.forEach((ix, k) => {
            const i = `plc::index(ctx, (int64_t)(${this.expr(ix, elemT("LINT"))}), (${v}).b[${2 * k}], (${v}).b[${2 * k + 1}], ${this.site()})`;
            flat =
              k === 0
                ? i
                : `(${flat}) * (size_t)((${v}).b[${2 * k + 1}] - (${v}).b[${2 * k}] + 1) + ${i}`;
          });
          cpp = `(${v}).p[${flat}]`;
          t = t.of;
          continue;
        }
        if (t.k !== "array")
          throw new Unsupported("a subscript of a non-array");
        const at = t;
        step.indices.forEach((ix, k) => {
          const d = at.dims[k]!;
          cpp = `${cpp}[${this.indexOf(ix, d.lo, d.hi)}]`;
        });
        // fewer indices than dimensions: a row, an array of the dimensions left
        t =
          step.indices.length < at.dims.length
            ? {
                k: "array",
                dims: at.dims.slice(step.indices.length),
                of: at.of,
              }
            : at.of;
      } else {
        // r^: what the reference names; NULL is a fault (the bytecode's CHKREF)
        if (t.k !== "ref")
          throw new Unsupported("a dereference of a non-reference");
        cpp = `(*plc::deref(ctx, ${cpp}, ${this.site()}))`;
        t = t.to;
      }
    }
    if (chain.length && !part) follow(true);
    return part ?? { k: "lv", cpp, t, dyn };
  }

  /**
   * A partial access of a variable of type t (the bytecode's part): `x.3` or `x.%X3` a bit, `x.%B1` a byte, `x.%W1`
   * a word, `x.%D1` a double word, `x.%L0` a long word, 0 the least significant; `x.K` with K an integer constant.
   */
  private partOf(
    t: T,
    name: string,
  ): { shift: number; width: number; t: T } | undefined {
    if (t.k !== "elem" || isFloatT(t) || isTemporalT(t) || isBoolT(t))
      return undefined;
    let width = 1,
      index: number;
    const m = /^(?:%([XBWDL]))?(\d+)$/i.exec(name);
    if (m) {
      width = ({ X: 1, B: 8, W: 16, D: 32, L: 64 } as Record<string, number>)[
        (m[1] ?? "X").toUpperCase()
      ]!;
      index = Number(m[2]);
    } else {
      const g = this.constants.get(name.toUpperCase());
      const v = g && this.constValue(g);
      if (v === undefined || v === null) return undefined;
      index = Number(v);
    }
    const bits = t.e.size * 8;
    if (width > bits || index < 0 || (index + 1) * width > bits)
      throw new Unsupported(`part ${name} of ${t.name}`);
    const pt =
      width === 1
        ? "BOOL"
        : (
            { 8: "BYTE", 16: "WORD", 32: "DWORD", 64: "LWORD" } as Record<
              number,
              string
            >
          )[width]!;
    return { shift: index * width, width, t: elemT(pt) };
  }

  // -------------------------------------------------------------------------------------------------- calls

  /** The block instance a call runs: by name, a member (C.COOLING) or an array element (units[i]); a program by its name. */
  private fbInstance(
    call: FunctionCallExpression,
  ): { cpp: string; t: { k: "fb"; name: string }; dyn?: boolean } | undefined {
    let pl: Place;
    try {
      if (call.instance) pl = this.place(call.instance);
      else {
        const [head, ...rest] = call.functionName.split(".");
        pl = this.varPlace({
          ...call,
          kind: "VariableExpression",
          name: head,
          subscripts: [],
          fieldAccess: rest,
          isDereference: false,
        } as unknown as VariableExpression);
      }
    } catch (e) {
      if (e instanceof Unsupported) return undefined;
      throw e;
    }
    if (pl.t.k !== "fb") return undefined;
    if (pl.k !== "lv") throw new Unsupported("located block");
    return { cpp: pl.cpp, t: pl.t, dyn: pl.dyn === true };
  }

  private fbCall(call: FunctionCallExpression, ind: string): void {
    const { cpp: instCpp, t, dyn } = this.fbInstance(call)!;
    const inst = { cpp: instCpp };
    // the address of a computed instance (t[i]) is worked out once, as the bytecode's genBlockCall
    const once = instCpp.includes("[");
    const blocks = this.allBlocks(t.name);
    // an ANY input given a value without a place of its own: a temporary that lives through the call
    const anyIn = call.arguments.some(
      (a) =>
        !a.isOutput &&
        a.name &&
        this.memberT(t, a.name.toUpperCase()).k === "any",
    );
    // a bit given to an in-out: a byte of its own through the call (plc::BitIo, written back at the closing brace)
    const bitIn = call.arguments.some(
      (a) =>
        !a.isOutput &&
        a.name &&
        this.varsOf(blocks, ["VAR_IN_OUT"]).some(
          (v) => v.name === a.name!.toUpperCase(),
        ) &&
        (() => {
          try {
            return !!this.bitPtr(this.place(a.value));
          } catch {
            return false;
          }
        })(),
    );
    const braced = once || anyIn || bitIn;
    if (once) inst.cpp = `inst${this.tmpNo++}`;
    if (braced)
      this.c.push(
        `${ind}{${once ? ` ::${t.name}& ${inst.cpp} = ${instCpp};` : ""}`,
      );
    const inputs = this.varsOf(blocks, ["VAR_INPUT", "VAR_IN_OUT"]);
    const inOuts = new Set(
      this.varsOf(blocks, ["VAR_IN_OUT"]).map((v) => v.name),
    );
    const outs: string[] = [];
    let pos = 0;
    for (const a of call.arguments) {
      if (a.defaulted) continue;
      if (a.isOutput) {
        if (!a.name || a.blank) continue;
        const ft = this.memberT(t, a.name.toUpperCase());
        const target = this.place(a.value);
        if (a.negated) this.negatable(a.name, ft, target.t);
        const v = `${inst.cpp}.${this.id(a.name.toUpperCase())}`;
        if (target.k === "lv" && target.set) {
          const n = `prop${this.tmpNo++}`;
          const text = target.t.k === "string" ? target.t : undefined;
          outs.push(
            `${ind}{`,
            `${ind}    ${this.decl(target.t, n)} = {};`,
            text
              ? `${ind}    plc::str::assign<${this.chT(text.wide)}>(${n}, ${text.n}, ${v});`
              : `${ind}    plc::copy(&${n}, &${v}, sizeof ${n});`,
            `${ind}    ${target.set(n)};`,
            `${ind}}`,
          );
          continue;
        }
        if (target.t.k === "struct" || target.t.k === "array") {
          if (!this.sameT(ft, target.t))
            throw new Refused(
              `type mismatch: ${this.typeShown(ft)} to ${this.typeShown(target.t)}`,
            );
          if (target.k !== "lv")
            throw new Unsupported(`an output of ${ft.k} into a location`);
          outs.push(
            `${ind}plc::copy(&${target.cpp}, &${v}, sizeof ${target.cpp});`,
          );
          continue;
        }
        if (target.t.k === "string") {
          outs.push(
            `${ind}plc::str::assign<${this.chT(target.t.wide)}>(${this.strLv(target).cpp}, ${target.t.n}, ${v});`,
          );
          continue;
        }
        outs.push(`${ind}${this.store(target, a.negated ? `!(${v})` : v)};`);
        void ft;
        continue;
      }
      const name = a.name?.toUpperCase() ?? inputs[pos++]?.name;
      if (!name) throw new Unsupported("an argument without a parameter");
      const ft = this.memberT(t, name);
      if (inOuts.has(name) && ft.k === "open") {
        this.c.push(
          `${ind}${inst.cpp}.${this.id(name)} = ${this.openOf(a.value, ft)};`,
        );
        continue;
      }
      if (ft.k === "ref" && ft.auto) {
        this.c.push(
          `${ind}${inst.cpp}.${this.id(name)} = ${this.refAddr(a.value)};`,
        );
        continue;
      }
      if (ft.k === "any") {
        const v = this.anyOf(a.value, (vt, fill) => {
          const n = `any${this.tmpNo++}`;
          this.c.push(`${ind}${this.decl(vt, n)}{}; ${fill(n)};`);
          return `(void*)&(${n})`;
        });
        this.c.push(`${ind}${inst.cpp}.${this.id(name)} = ${v};`);
        continue;
      }
      // VAR_IN_OUT CONSTANT given a literal: the block keeps the address after the call, and a literal's lives as long
      // as the program (a STRING's text read whole)
      if (inOuts.has(name) && a.value.kind === "LiteralExpression") {
        if (ft.k === "string")
          this.c.push(
            `${ind}${inst.cpp}.${this.id(name)} = reinterpret_cast<${this.decl(ft, "(*)")}>(const_cast<${ft.wide ? "uint16_t" : "char"}*>(${this.strExpr(a.value, ft.wide)}));`,
          );
        else if (ft.k === "elem" || ft.k === "enum")
          this.c.push(
            `${ind}${inst.cpp}.${this.id(name)} = []() { static ${this.cppOf(ft)} v_ = ${this.expr(a.value, ft)}; return &v_; }();`,
          );
        else throw new Unsupported(`a ${ft.k} in-out from a literal`);
        continue;
      }
      if (inOuts.has(name)) {
        const at = this.partLv(this.place(a.value));
        const bp = this.bitPtr(at);
        if (bp) {
          const b = `bit${this.tmpNo++}`;
          this.c.push(
            `${ind}plc::BitIo ${b}(${bp}); ${inst.cpp}.${this.id(name)} = &${b}.ref();`,
          );
          continue;
        }
        if (
          at.k === "bit" ||
          at.k === "part" ||
          at.k === "prop" ||
          (at.k === "raw" && at.bit !== undefined)
        )
          throw new Unsupported("a part or property as an in-out");
        // an in-out STRING(n) given a longer STRING: its place as the block's type (read whole, written at most n)
        const longer =
          ft.k === "string" && at.t.k === "string" && at.t.n !== ft.n;
        const addr =
          at.k === "lv"
            ? longer
              ? `reinterpret_cast<${this.decl(ft, "(*)")}>(&(${at.cpp}))`
              : `&(${at.cpp})`
            : at.k === "mem"
              ? `reinterpret_cast<${this.decl(at.t, "(*)")}>(ctx.ram + ${at.at})`
              : `reinterpret_cast<${this.decl(at.t, "(*)")}>(${at.ptr})`;
        this.c.push(`${ind}${inst.cpp}.${this.id(name)} = ${addr};`);
        continue;
      }
      if (ft.k === "string") {
        this.c.push(
          `${ind}${this.strInto(`${inst.cpp}.${this.id(name)}`, ft.n, ft.wide, a.value)};`,
        );
        continue;
      }
      if (ft.k === "array" || ft.k === "struct" || ft.k === "fb") {
        const from = this.place(a.value);
        if (from.k !== "lv")
          throw new Unsupported(`an input of ${ft.k} from a location`);
        this.c.push(
          `${ind}plc::copy(&${inst.cpp}.${this.id(name)}, &(${from.cpp}), sizeof ${inst.cpp}.${this.id(name)});`,
        );
        continue;
      }
      if (
        ft.k !== "elem" &&
        ft.k !== "enum" &&
        ft.k !== "ref" &&
        ft.k !== "iface"
      )
        throw new Unsupported("an input of this type");
      this.c.push(
        `${ind}${inst.cpp}.${this.id(name)} = ${this.expr(a.value, ft)};`,
      );
    }
    const named = call.instance ?? this.nameExpr(call.functionName);
    const body =
      this.typeIds.has(t.name) && dyn
        ? this.dispatchCall(t.name, "", `&(${inst.cpp})`, [], named)
        : `${this.fn(`${t.name}__body`)}(ctx, &(${inst.cpp}))`;
    // an instance a task of its own runs: the program's call passes its inputs only (6.8.2 e)
    const tasked = this.chain(t.name).some((q) =>
      this.taskedTypes.has(q.name.toUpperCase()),
    );
    this.c.push(
      `${ind}${tasked ? `if (!${inst.cpp}.TASKED__) ` : ""}${body};`,
      ...outs,
      ...(braced ? [`${ind}}`] : []),
    );
  }

  private call(e: FunctionCallExpression, want: T): string {
    if (e.operation) return this.value(e.operation, want);
    const mc = this.methodCall(e);
    if (mc) return mc.text;
    const name = e.functionName.toUpperCase();
    const user = this.functions.get(name);
    if (user) return this.userCall(user, e);
    if (MODBEE_FNS.has(name)) return this.standard(name, e, want);
    const typedForm = this.typedCall(e);
    return this.standard(typedForm.functionName.toUpperCase(), typedForm, want);
  }

  /** ADD_INT(a, b) and the other typed forms (the bytecode's stdCall): the function, its inputs converted to the type. */
  private typedCall(e: FunctionCallExpression): FunctionCallExpression {
    const name = e.functionName.toUpperCase();
    if (this.functions.has(name) || TEMPORAL_FNS[name] || name.includes("_TO_"))
      return e;
    const mux = /^MUX_([A-Z]+)_([A-Z_]+)$/.exec(name),
      muxType = mux && (CANON[mux[2]!] ?? mux[2]!);
    if (mux && INT_NAMES.includes(mux[1]!) && muxType && ELEM[muxType]) {
      let i = 0;
      return {
        ...e,
        functionName: "MUX",
        arguments: e.arguments.map((a) =>
          a.isOutput
            ? a
            : {
                ...a,
                value: asE(
                  a.value,
                  (a.name ? a.name.toUpperCase() === "K" : i++ === 0)
                    ? mux[1]!
                    : muxType,
                ),
              },
        ),
      };
    }
    const m = /^([A-Z0-9]+)_([A-Z_]+)$/.exec(name),
      type = m && (CANON[m[2]!] ?? m[2]!);
    if (!m || !TYPED_BASES.has(m[1]!) || !type || !ELEM[type]) return e;
    const keep = KEEP_INPUT[m[1]!];
    let i = 0;
    return {
      ...e,
      functionName: m[1]!,
      arguments: e.arguments.map((a) => {
        if (a.isOutput) return a;
        const at = i++;
        return (a.name ? a.name.toUpperCase() === keep?.[0] : at === keep?.[1])
          ? a
          : { ...a, value: asE(a.value, type) };
      }),
    };
  }

  /** A standard function's result type by ModBee's rules (the bytecode's callType), where it differs from STruC++'s. */
  private callT(name: string, e: FunctionCallExpression): T | undefined {
    const f = this.functions.get(name);
    if (f)
      return f.returnType && f.returnType.name.toUpperCase() !== "VOID"
        ? this.resolve(f.returnType)
        : undefined;
    const unit = unitFn(name);
    if (unit)
      return unit.to ? elemT(unit.real ? "LREAL" : "LINT") : elemT("TIME");
    const tr = /^(?:(REAL|LREAL)_)?TRUNC_(\w+)$/.exec(name);
    if (tr && INT_NAMES.includes(tr[2]!)) return elemT(tr[2]!);
    const bcd = bcdFn(name);
    if (bcd) return elemT(bcd.to);
    if (CONCAT_FNS[name]) return elemT(CONCAT_FNS[name].to);
    if (SPLIT_FNS[name]) return elemT("BOOL");
    const a = this.args(e);
    if (ENDIAN_FNS.includes(name)) return a[0] && this.typed(a[0]).t;
    const bin = (op: string, l: Expression, r: Expression): Expression =>
      ({
        kind: "BinaryExpression",
        operator: op,
        left: l,
        right: r,
      }) as unknown as Expression;
    if (TEMPORAL_FNS[name] && a.length === 2)
      return this.typed(bin(TEMPORAL_FNS[name], a[0]!, a[1]!)).t;
    if (name === "REF" && a[0]) return { k: "ref", to: this.place(a[0]).t };
    if (name === "ADR" && a[0]) return this.adrT(a[0]);
    // STRING results (the bytecode's callType): the length strCap gives
    const toStr = /^(?:([A-Z_]+)_)?TO_(W?STRING)$/.exec(name);
    if (toStr && a[0]) {
      const ft = this.typed(a[0]).t;
      return {
        k: "string",
        n: ft.k === "string" ? this.strCap(a[0]) : 40,
        wide: toStr[2] === "WSTRING",
      };
    }
    if (
      [
        "CONCAT",
        "LEFT",
        "RIGHT",
        "MID",
        "INSERT",
        "DELETE",
        "REPLACE",
      ].includes(name)
    )
      return { k: "string", n: this.strCap(e), wide: this.argsWide(a) };
    if (["MOVE", "SEL", "MUX", "MIN", "MAX"].includes(name)) {
      const vs = name === "SEL" || name === "MUX" ? a.slice(1) : a;
      if (vs[0] && this.typed(vs[0]).t.k === "string")
        return { k: "string", n: this.strCap(e), wide: this.argsWide(vs) };
    }
    const ty = a.map((x) => this.typed(x));
    switch (name) {
      case "LEN":
      case "FIND":
        return elemT("INT");
      case "TIME_MS":
        return elemT("LINT");
      case "CURRENT_DT":
        return elemT("DT");
      case "FIRST_SCAN":
      case "SOE_LOG":
        return elemT("BOOL");
      case "TRUNC":
      case "ROUND":
      case "LOWER_BOUND":
      case "UPPER_BOUND":
        return elemT("DINT");
      case "SIZEOF":
      case "MEMCPY":
        return elemT("UDINT");
      case "__ISVALIDREF":
        return elemT("BOOL");
      case "SHL":
      case "SHR":
      case "ROL":
      case "ROR":
        return (a[0] && constantBits(a[0])) ?? ty[0]?.t;
      case "ABS":
      case "NEG":
      case "MOVE":
      case "NOT":
        return ty[0]?.t;
      case "SQRT":
      case "LN":
      case "LOG":
      case "EXP":
      case "SIN":
      case "COS":
      case "TAN":
      case "ASIN":
      case "ACOS":
      case "ATAN":
      case "EXPT":
      case "ATAN2":
        return ty.some((x) => canon(x.t) === "LREAL")
          ? elemT("LREAL")
          : elemT("REAL");
      case "MIN":
      case "MAX":
      case "ADD":
      case "MUL":
      case "SUB":
      case "DIV":
      case "MOD":
      case "AND":
      case "OR":
      case "XOR": {
        if (!ty.length || ty.some((x) => x.t.k !== "elem" && x.t.k !== "enum"))
          return undefined;
        const op = OPERATORS[name];
        return ty.slice(1).reduce((acc, x) => {
          const t = op && temporalResult(op, acc.t, x.t);
          return t ? { t } : unify(acc, x);
        }, ty[0]!).t;
      }
      case "LIMIT":
        return ty.length === 3
          ? unify(unify(ty[0]!, ty[1]!), ty[2]!).t
          : undefined;
      case "SEL":
        return ty.length === 3 && ty[1]!.t.k === "elem"
          ? unify(ty[1]!, ty[2]!).t
          : undefined;
      case "MUX":
        return ty.length >= 3 && ty[1]!.t.k === "elem"
          ? ty.slice(2).reduce((acc, x) => unify(acc, x), ty[1]!).t
          : undefined;
      case "CONCAT_DATE_TOD":
      case "CONCAT_DATE_LTOD":
        return elemT("DT");
      case "DAY_OF_WEEK":
        return elemT("USINT");
      case "DATE_OF_DT":
      case "ADD_DATE":
      case "SUB_DATE":
        return elemT("DATE");
      case "TOD_OF_DT":
        return elemT("TOD");
      case "GT":
      case "GE":
      case "EQ":
      case "LE":
      case "LT":
      case "NE":
      case "IS_VALID":
      case "IS_VALID_BCD":
        return elemT("BOOL");
    }
    return undefined;
  }

  private userCall(f: FunctionDeclaration, e: FunctionCallExpression): string {
    const list = this.callArgs(this.fnParams(f), e.arguments, f.name);
    const ret =
      f.returnType && f.returnType.name.toUpperCase() !== "VOID"
        ? this.resolve(f.returnType)
        : undefined;
    if (ret && this.aggregate(ret))
      list.unshift(`plc::Tmp<${f.name.toUpperCase()}__R>().ref()`);
    return `${this.fn(f.name.toUpperCase())}(ctx${list.map((x) => `, ${x}`).join("")})`;
  }

  /** The C++ arguments of a call of a function or method, in its parameters' order. */
  private callArgs(
    params: {
      name: string;
      t: T;
      dir: "in" | "out" | "inout";
      d: VarDeclaration;
    }[],
    given: FunctionCallExpression["arguments"],
    what: string,
  ): string[] {
    const args = new Map<string, string>();
    let pos = 0;
    for (const a of given) {
      const p = a.name
        ? params.find((x) => x.name === a.name!.toUpperCase())
        : params[pos++];
      if (!p) throw new Unsupported(`argument of ${what}`);
      if (a.defaulted || a.blank) continue;
      if (p.t.k === "open") args.set(p.name, this.openOf(a.value, p.t));
      // a value without a place: a temporary that lives to the end of the call's statement
      else if (p.t.k === "any")
        args.set(
          p.name,
          this.anyOf(a.value, (vt, fill) => {
            // a STRING's text in the buffer its expression is made in, which lives to the end of the statement
            if (vt.k === "string")
              return `(void*)(${this.strExpr(a.value, vt.wide)})`;
            return `(void*)&(plc::Tmp<${this.cppOf(vt)}>{${fill("")}}.ref())`;
          }),
        );
      else if (p.t.k === "ref" && p.t.auto)
        args.set(p.name, this.refAddr(a.value));
      else if (p.dir === "in" && p.t.k === "string")
        args.set(p.name, this.strExpr(a.value, p.t.wide));
      else if (
        p.dir === "in" &&
        (p.t.k === "struct" || p.t.k === "array" || p.t.k === "fb")
      ) {
        const pl = this.place(a.value);
        if (pl.k !== "lv")
          throw new Unsupported(`a ${p.t.k} input from a location`);
        args.set(p.name, pl.cpp);
      } else if (p.dir === "in") args.set(p.name, this.expr(a.value, p.t));
      else {
        // VAR_IN_OUT CONSTANT given a literal or an expression: a STRING's text read whole, another type's value in a
        // temporary that lives to the end of the statement (the front end refuses these for a plain VAR_IN_OUT)
        let v = a.value;
        while (v.kind === "ParenthesizedExpression") v = v.expression;
        if (p.dir === "inout" && v.kind !== "VariableExpression") {
          if (p.t.k === "string")
            args.set(
              p.name,
              `const_cast<${p.t.wide ? "uint16_t" : "char"}*>(${this.strExpr(a.value, p.t.wide)})`,
            );
          else if (p.t.k === "elem" || p.t.k === "enum")
            args.set(
              p.name,
              `plc::Tmp<${this.cppOf(p.t)}>{${this.expr(a.value, p.t)}}.ref()`,
            );
          else throw new Unsupported(`a ${p.t.k} in-out from an expression`);
          continue;
        }
        const pl = this.partLv(this.place(a.value));
        if (a.negated) this.negatable(a.name ?? p.name, p.t, pl.t);
        const bp = p.dir === "inout" ? this.bitPtr(pl) : undefined;
        if (bp) {
          args.set(p.name, `plc::BitIo(${bp}).ref()`);
          continue;
        }
        if (pl.k !== "lv")
          throw new Unsupported("a located variable passed to an output");
        // a STRING of another length: the callee's own buffer, its value the caller's when the statement ends
        if (
          p.dir === "out" &&
          p.t.k === "string" &&
          pl.t.k === "string" &&
          pl.t.n !== p.t.n &&
          pl.t.wide === p.t.wide
        )
          args.set(
            p.name,
            `plc::str::StrOut<${p.t.wide ? "uint16_t" : "char"}, ${p.t.n}>(${pl.cpp}, ${pl.t.n}, false).ref()`,
          );
        // NOT Q => x: the callee's own BOOL, its negation the caller's when the statement ends
        else if (a.negated) args.set(p.name, `plc::NotOut(&(${pl.cpp})).ref()`);
        else args.set(p.name, pl.cpp);
      }
    }
    return params.map((p) => {
      if (args.has(p.name)) return args.get(p.name)!;
      // an input left out: its initial value, else its type's ('' for a STRING)
      if (p.dir === "in" && p.t.k === "string")
        return p.d.initialValue
          ? this.strExpr(p.d.initialValue, p.t.wide)
          : p.t.wide
            ? `reinterpret_cast<const uint16_t*>(u"")`
            : `""`;
      if (
        p.dir === "in" &&
        (p.t.k === "struct" || p.t.k === "array" || p.t.k === "fb")
      ) {
        if (p.d.initialValue || this.hasDefaults(p.t))
          throw new Unsupported(
            `a ${p.t.k} input with initial values left out`,
          );
        return `plc::Tmp<${this.decl(p.t, "").trim()}>().ref()`;
      }
      if (p.dir === "in")
        return p.d.initialValue ? this.expr(p.d.initialValue, p.t) : "0";
      // an output left out: a place in the call itself, as no RETURN before it can jump over a variable's start, and
      // the condition of ELSIF or UNTIL would not see one
      return `plc::Tmp<${this.decl(p.t, "").trim()}>().ref()`;
    });
  }

  private args(e: FunctionCallExpression): Expression[] {
    return e.arguments
      .filter((a) => !a.isOutput)
      .map((a) =>
        a.defaulted
          ? this.leftOut(this.leftOutType(e, a.defaultType))
          : a.value,
      );
  }

  /** The type of an input left out: a generic one (SEL's, MAX's ANY) takes the type the call's other inputs give it,
   *  a derived type's name kept (the front end's resolvedType). */
  private leftOutType(
    e: FunctionCallExpression,
    type?: string,
  ): string | undefined {
    if (type && (!/^ANY/.test(type) || type === "ANY_STRING")) return type;
    const fn = e.functionName.toUpperCase(),
      sel = fn === "SEL" || fn === "MUX";
    const ins = e.arguments.filter((a) => !a.isOutput);
    const peers = ins.filter(
      (a, i) =>
        !a.defaulted &&
        !(
          sel && (a.name ? ["G", "K"].includes(a.name.toUpperCase()) : i === 0)
        ),
    );
    return (
      peers
        .map(
          (a) =>
            (a.value as { resolvedType?: { name?: string } }).resolvedType
              ?.name,
        )
        .find((n) => !!n) ?? type
    );
  }

  /** An input a formal call leaves out: its type's initial value (IEC 61131-3 6.6.1.4.2): 0, FALSE or '', a derived
   *  type's own, an enumeration's first value (or the one it declares). */
  private leftOut(type?: string): Expression {
    const zero = (t?: string): Expression => {
      const td = t ? this.types.get(t.toUpperCase()) : undefined;
      if (td?.defaultValue) return td.defaultValue;
      if (td?.definition.kind === "EnumDefinition") {
        const m = td.definition.defaultValue ?? td.definition.members[0]?.name;
        if (m)
          return {
            kind: "VariableExpression",
            name: td.name,
            subscripts: [],
            fieldAccess: [m],
            isDereference: false,
          } as unknown as Expression;
      }
      return plain(t);
    };
    const plain = (t?: string): Expression =>
      (/STRING/.test(t ?? "")
        ? {
            kind: "LiteralExpression",
            literalType: "STRING",
            value: "",
            rawValue: "''",
          }
        : {
            kind: "LiteralExpression",
            literalType: "INT",
            value: 0,
            rawValue: "0",
          }) as unknown as Expression;
    return zero(type);
  }

  /** A standard function's input by its formal name, else by its place (the bytecode's `named`). */
  private stdArg(
    e: FunctionCallExpression,
    name: string,
    i: number,
  ): Expression {
    const a = e.arguments.filter((x) => !x.isOutput);
    const x = a.find((y) => y.name?.toUpperCase() === name) ?? a[i];
    if (!x) throw new Unsupported(`${e.functionName} without ${name}`);
    return x.defaulted
      ? this.leftOut(this.leftOutType(e, x.defaultType))
      : x.value;
  }

  /** The standard functions written inline, as the bytecode's genCallExpr has them. */
  private standard(name: string, e: FunctionCallExpression, want: T): string {
    const a = this.args(e);
    const trunc = /^(?:(REAL|LREAL)_)?TRUNC_(\w+)$/.exec(name);
    if (trunc && ELEM[trunc[2]!])
      return this.floatToInt(
        this.expr(a[0]!, elemT(trunc[1] ?? "LREAL")),
        trunc[2]!,
        false,
      );
    const conv = /^(?:([A-Z]+)_)?TO_([A-Z]+)$/.exec(name);
    if (conv && ELEM[conv[2]!] && a[0]) {
      const at = this.typed(a[0]).t;
      if (
        conv[1] === "STRING" ||
        conv[1] === "WSTRING" ||
        (!conv[1] && at.k === "string")
      )
        return this.fromText(
          a[0],
          conv[1] ? conv[1] === "WSTRING" : (at as { wide: boolean }).wide,
          conv[2]!,
        );
      const cf = conv[1] ?? canon(at);
      if (cf === "CHAR" && conv[2] === "WCHAR")
        return `plc::str::wideChar(${this.expr(a[0], elemT("CHAR"))})`;
      if (cf === "WCHAR" && conv[2] === "CHAR")
        return `plc::str::narrowChar(${this.expr(a[0], elemT("WCHAR"))})`;
    }
    // an enumeration's name stands for its base type, on either side (the bytecode's conversion: E_Mode_TO_UINT)
    const elemOf = (n: string | undefined) => {
      if (!n) return undefined;
      if (ELEM[n]) return n;
      const d = this.types.get(n)?.definition;
      return d?.kind === "EnumDefinition"
        ? (d.baseType?.name.toUpperCase() ?? "INT")
        : undefined;
    };
    const isEnum = (n: string | undefined) =>
      !!n && this.types.get(n)?.definition.kind === "EnumDefinition";
    const named = /^(\w+)_TO_(\w+)$/.exec(name),
      toEnum = /^TO_(\w+)$/.exec(name);
    const ec =
      named && (isEnum(named[1]) || isEnum(named[2]))
        ? named
        : toEnum && isEnum(toEnum[1])
          ? ([toEnum[0], undefined, toEnum[1]] as unknown as RegExpExecArray)
          : conv;
    const convTo = elemOf(ec?.[2]),
      convFrom = elemOf(ec?.[1]);
    if (ec && convTo && (!ec[1] || convFrom) && a[0]) {
      const from = convFrom ?? canon(this.resultT(a[0], elemT("LINT")));
      if (ELEM[from]) return this.convert(a[0], from, convTo);
    }
    const bin = (o: string, l: Expression, r: Expression): Expression =>
      ({
        kind: "BinaryExpression",
        operator: o,
        left: l,
        right: r,
      }) as unknown as Expression;
    if (TEMPORAL_FNS[name] && a.length === 2)
      return this.binary(bin(TEMPORAL_FNS[name], a[0]!, a[1]!) as never, want);
    const special = this.timeAndBits(name, e, a);
    if (special !== undefined) return special;
    // ADD, MUL, ... and GT, GE, ...: the operator, extensible (comparisons: each neighbouring pair)
    const op = OPERATORS[name];
    if (op && a.length >= 2) {
      const bin = (l: Expression, r: Expression): Expression =>
        ({
          kind: "BinaryExpression",
          operator: op,
          left: l,
          right: r,
        }) as unknown as Expression;
      if (CMP.includes(op))
        return a
          .slice(1)
          .map((x, i) => this.binary(bin(a[i]!, x) as never, want))
          .reduce((x, y) => `(uint8_t)(${x} && ${y})`);
      return this.binary(
        a.slice(2).reduce((acc, x) => bin(acc, x), bin(a[0]!, a[1]!)) as never,
        want,
      );
    }
    // a call with literals only takes the type it is used as
    const literal = (xs: Expression[]) =>
      xs.length > 0 && xs.every((x) => this.typed(x).lit);
    const sel = name === "SEL" || name === "MUX";
    let rt = this.opT(e, elemT("LINT"));
    if (["MIN", "MAX", "LIMIT", "SEL", "MUX"].includes(name)) {
      const ty = a.map((x) => this.typed(x));
      rt =
        name === "LIMIT"
          ? unify(unify(ty[0]!, ty[1]!), ty[2]!).t
          : (sel ? ty.slice(2) : ty.slice(1)).reduce(
              (acc, x) => unify(acc, x),
              sel ? ty[1]! : ty[0]!,
            ).t;
      if (want.k === "elem" && !isBoolT(want) && literal(sel ? a.slice(1) : a))
        rt = want;
    }
    const num = (x: Expression) => this.expr(x, rt);
    const cpp = () => this.cppOf(rt);
    switch (name) {
      // the time at the start of the task's cycle, as the bytecode's TIME_NS: the same all through one cycle
      case "TIME":
        if (!a.length) return "ctx.svc->cycle_time_ns(ctx)";
        break;
      case "TIME_MS":
        return "(ctx.svc->cycle_time_ns(ctx) / 1000000)";
      case "FIRST_SCAN":
        return "ctx.svc->first_scan(ctx)";
      case "CURRENT_DT":
        return "([&]() -> int64_t { int64_t v_ = 0; ctx.svc->rtc_get(&v_); return v_; }())";
      case "SOE_LOG":
        return `(ctx.svc->soe_log(ctx, ${this.expr(this.stdArg(e, "ID", 0), elemT("UINT"))}, ${this.expr(this.stdArg(e, "VALUE", 1), elemT("INT"))}), (uint8_t)1)`;
      case "LEN": {
        const w = this.argsWide(a);
        return `(int64_t)plc::str::len<${this.chT(w)}>(${this.strExpr(this.stdArg(e, "IN", 0), w)})`;
      }
      case "FIND": {
        const w = this.argsWide(a);
        return `plc::str::find<${this.chT(w)}>(${this.strExpr(this.stdArg(e, "IN1", 0), w)}, ${this.strExpr(this.stdArg(e, "IN2", 1), w)})`;
      }
      case "ABS": {
        const t = this.resultT(a[0]!, want);
        const v = this.expr(a[0]!, t);
        return `plc::abs<${this.cppOf(t)}>(${v})`;
      }
      case "MIN":
      case "MAX":
        return a
          .map(num)
          .reduce((x, y) => `plc::${name.toLowerCase()}<${cpp()}>(${x}, ${y})`);
      case "LIMIT":
        return `plc::min<${cpp()}>(plc::max<${cpp()}>(${num(this.stdArg(e, "IN", 1))}, ${num(this.stdArg(e, "MN", 0))}), ${num(this.stdArg(e, "MX", 2))})`;
      case "SEL":
        return `((${this.expr(this.stdArg(e, "G", 0), elemT("BOOL"))}) ? (${num(this.stdArg(e, "IN1", 2))}) : (${num(this.stdArg(e, "IN0", 1))}))`;
      case "MUX": {
        // K outside 0..n-1 gives the last input (CODESYS); only the input chosen is evaluated
        const ins = a.slice(1);
        const k = this.expr(a[0]!, elemT("LINT"));
        return `([&]() -> ${cpp()} { const int64_t k_ = ${k}; ${ins
          .slice(0, -1)
          .map((x, i) => `if (k_ == ${i}) return ${num(x)}; `)
          .join("")}return ${num(ins[ins.length - 1]!)}; }())`;
      }
      case "MOVE": {
        const t = this.resultT(a[0]!, want);
        return this.expr(a[0]!, t);
      }
      case "NOT": {
        const t = this.typed(a[0]!).t;
        return isBoolT(t)
          ? `(uint8_t)(!(${this.expr(a[0]!, t)}))`
          : `(${this.cppOf(t)})(~(${this.expr(a[0]!, t)}))`;
      }
      case "TRUNC":
      case "ROUND":
        return `(int32_t)plc::f2i(${this.expr(a[0]!, elemT("LREAL"))}, ${name === "ROUND"})`;
      case "SHL":
      case "SHR":
      case "ROL":
      case "ROR": {
        // the width is the input's: an untyped literal's the smallest bit string that holds it; else where it goes
        const inp = this.stdArg(e, "IN", 0);
        const allLit = a.every(
          (x) => x.kind === "LiteralExpression" || this.negLiteral(x),
        );
        const t =
          constantBits(inp) ??
          (!allLit && want.k === "elem" && !isBoolT(want)
            ? want
            : this.typed(inp).t);
        return `plc::${name.toLowerCase()}<${this.cppOf(t)}>(${this.expr(inp, t)}, (uint64_t)(${this.expr(this.stdArg(e, "N", 1), elemT("LINT"))}))`;
      }
      case "SQRT":
      case "SIN":
      case "COS":
      case "TAN":
      case "ASIN":
      case "ACOS":
      case "ATAN":
      case "EXP":
      case "LN":
      case "LOG":
      case "EXPT":
      case "ATAN2": {
        let t: T = a.some((x) => canon(this.typed(x).t) === "LREAL")
          ? elemT("LREAL")
          : elemT("REAL");
        if (isFloatT(want) && literal(a)) t = want;
        const f =
          name === "LN"
            ? "log"
            : name === "LOG"
              ? "log10"
              : name === "EXPT"
                ? "pow"
                : name.toLowerCase();
        // the helper unit's (design 6.4); a REAL one computes in double and rounds to REAL, as the VM
        return `plc_m_${f}_${canon(t) === "REAL" ? "r" : "l"}(${a.map((x) => this.expr(x, t)).join(", ")})`;
      }
    }
    throw new Unsupported(`standard function ${name}`);
  }

  /**
   * Durations in units, BCD, the parts of dates and times, byte order, SIZEOF and array bounds (the bytecode's
   * genCallExpr, genBcd, genConcatTime, genSplitTime, swapValue); undefined for any other function.
   */
  private timeAndBits(
    name: string,
    e: FunctionCallExpression,
    a: Expression[],
  ): string | undefined {
    const unit = unitFn(name);
    if (unit) {
      if (unit.to) {
        const v = this.expr(a[0]!, elemT("TIME"));
        return unit.real
          ? `((double)(${v}) / ${unit.ns}.0)`
          : `(int64_t)((${v}) / ${unit.ns}LL)`;
      }
      const t = this.typed(a[0]!).t;
      if (isFloatT(t))
        return `plc::f2i((double)(${this.expr(a[0]!, t)}) * ${unit.ns}.0, false)`;
      return `(int64_t)((uint64_t)(int64_t)(${this.expr(a[0]!, this.resultT(a[0]!, elemT("LINT")))}) * ${unit.ns}ULL)`;
    }
    const bcd = bcdFn(name);
    if (bcd) {
      const x = a[0]!,
        xt = this.typed(x);
      let from = bcd.from ?? canon(xt.t);
      if (!bcd.from && bcd.decode && xt.lit) {
        // a number: the smallest bit string that holds it
        const v = this.constValue(x) ?? 0n;
        from =
          v <= 0xffn
            ? "BYTE"
            : v <= 0xffffn
              ? "WORD"
              : v <= 0xffffffffn
                ? "DWORD"
                : "LWORD";
      }
      if (
        bcd.decode
          ? !BCD_NAMES.includes(from)
          : !(INT_NAMES.includes(from) || BCD_NAMES.includes(from))
      )
        throw new Unsupported(`${name} of ${from}`);
      const digits = 2 * ELEM[bcd.decode ? from : bcd.to]!.size;
      const v = this.expr(x, elemT(from));
      return bcd.decode
        ? `(${ELEM[bcd.to]!.cpp})plc::bcd_decode((uint64_t)(${v}), ${digits})`
        : `(${ELEM[bcd.to]!.cpp})plc::bcd_encode((int64_t)(${v}), ${digits})`;
    }
    const lint = (x: Expression) =>
      this.convert(x, canon(this.resultT(x, elemT("LINT"))) || "LINT", "LINT");
    if (CONCAT_FNS[name]) {
      const f = CONCAT_FNS[name];
      const parts = this.givenParts(e, f.parts).map(
        (x, i) =>
          x ??
          (() => {
            throw new Unsupported(`${name} without ${f.parts[i]}`);
          })(),
      );
      const v = parts.map(lint);
      const tod = (h: string, mi: string, sec: string, ms: string) =>
        `((((${h}) * 60 + (${mi})) * 60 + (${sec})) * 1000000000LL + (${ms}) * 1000000LL)`;
      const lam = (body: string) =>
        `([&]() -> int64_t { ${v.map((x, i) => `const int64_t p${i}_ = ${x}; `).join("")}return ${body}; }())`;
      if (f.to === "DATE") return lam("plc::days_from_civil(p0_, p1_, p2_)");
      if (f.to === "TOD") return lam(tod("p0_", "p1_", "p2_", "p3_"));
      return lam(
        `plc::days_from_civil(p0_, p1_, p2_) * plc::str::kNsDay + ${tod("p3_", "p4_", "p5_", "p6_")}`,
      );
    }
    if (SPLIT_FNS[name]) {
      const f = SPLIT_FNS[name];
      const [input, ...outs] = this.givenParts(e, ["IN", ...f.parts]);
      if (!input) throw new Unsupported(`${name} without IN`);
      const body: string[] = [
        `const int64_t raw_ = (int64_t)(${this.expr(input, elemT(f.from))});`,
        "int64_t tod_ = raw_, y_ = 0, mo_ = 0, d_ = 0;",
      ];
      if (f.from === "DATE")
        body.push("plc::civil_from_days(raw_, y_, mo_, d_);");
      if (f.from === "DT")
        body.push(
          "{ const int64_t days_ = raw_ / plc::str::kNsDay - (raw_ % plc::str::kNsDay < 0); tod_ = raw_ - days_ * plc::str::kNsDay; plc::civil_from_days(days_, y_, mo_, d_); }",
        );
      const time = [
        "tod_ / 3600000000000LL",
        "(tod_ / 60000000000LL) % 60",
        "(tod_ / 1000000000LL) % 60",
        "(tod_ / 1000000LL) % 1000",
      ];
      const values =
        f.from === "DATE"
          ? ["y_", "mo_", "d_"]
          : f.from === "TOD"
            ? time
            : ["y_", "mo_", "d_", ...time];
      values.forEach((x, i) => {
        const o = outs[i];
        if (o) body.push(`${this.store(this.place(o), x)};`);
      });
      return `([&]() -> uint8_t { ${body.join(" ")} return 1; }())`;
    }
    if (ENDIAN_FNS.includes(name)) {
      const t = this.typed(a[0]!).t;
      if (t.k !== "elem") throw new Unsupported(`${name} of ${t.k}`);
      const v = this.expr(a[0]!, t),
        n = canon(t);
      void n;
      return name.includes("BIG") && turnsAround(t)
        ? `plc::bswap<${t.e.cpp}>(${v})`
        : v;
    }
    switch (name) {
      // MEMCPY(DEST, SRC, N): N bytes from address to address, as the bytecode's MEMCPY_N (its result 0)
      case "MEMCPY": {
        const addr = (x: Expression) => {
          const t = this.typed(x).t;
          return t.k === "ref"
            ? `(void*)(${this.value(x, t)})`
            : `(void*)(uintptr_t)(${this.expr(x, elemT("ULINT"))})`;
        };
        return `(__builtin_memmove(${addr(this.stdArg(e, "DEST", 0))}, ${addr(this.stdArg(e, "SRC", 1))}, (size_t)(${this.expr(this.stdArg(e, "N", 2), elemT("ULINT"))})), (uint32_t)0)`;
      }
      case "ADR": {
        // a STRING literal's address: its text, read only (CODESYS keeps it in the program's constants)
        const x = a[0]!,
          t = this.adrT(x);
        if (x.kind === "LiteralExpression")
          return `reinterpret_cast<${this.cppOf(t)}>(const_cast<${t.k === "ref" && t.to.k === "string" && t.to.wide ? "uint16_t" : "char"}*>(${this.strExpr(x, t.k === "ref" && t.to.k === "string" && t.to.wide)}))`;
        const at = this.partLv(this.place(x));
        if (at.k === "lv") return `(&(${at.cpp}))`;
        if (at.k === "mem")
          return `reinterpret_cast<${this.decl(at.t, "(*)")}>(ctx.ram + ${at.at})`;
        throw new Unsupported("ADR of a bit");
      }
      case "REF": {
        const at = this.partLv(this.place(a[0]!));
        if (at.k === "lv") return `(&(${at.cpp}))`;
        if (at.k === "mem")
          return `reinterpret_cast<${this.decl(at.t, "(*)")}>(ctx.ram + ${at.at})`;
        throw new Unsupported("REF of a bit");
      }
      case "__QUERYINTERFACE":
      case "__QUERYPOINTER":
        return this.attempt(a[1]!, a[0]!);
      case "DAY_OF_WEEK":
        return `(uint8_t)(((int64_t)(${this.expr(a[0]!, elemT("DATE"))}) % 7 + 11) % 7)`;
      case "DATE_OF_DT":
      case "TOD_OF_DT":
        return temporalStep(
          `(int64_t)(${this.expr(a[0]!, elemT("DT"))})`,
          "DT",
          name === "DATE_OF_DT" ? "DATE" : "TOD",
        );
      case "CONCAT_DATE_TOD":
      case "CONCAT_DATE_LTOD":
        return `((int64_t)(${this.expr(a[0]!, elemT("DATE"))}) * plc::str::kNsDay + (int64_t)(${this.expr(a[1]!, elemT("TOD"))}))`;
      case "ADD_DATE":
      case "SUB_DATE":
        return `(int64_t)(${this.expr(a[0]!, elemT("DATE"))} ${name === "ADD_DATE" ? "+" : "-"} ${this.expr(a[1]!, elemT("LINT"))})`;
      case "IS_VALID": {
        const t = this.typed(a[0]!).t;
        if (!isFloatT(t)) throw new Refused("IS_VALID needs a REAL or LREAL");
        return `(uint8_t)__builtin_isfinite(${this.expr(a[0]!, t)})`;
      }
      case "IS_VALID_BCD": {
        const t = this.typed(a[0]!).t;
        if (!BCD_NAMES.includes(canon(t)))
          throw new Refused("IS_VALID_BCD needs a BYTE, WORD, DWORD or LWORD");
        return `(uint8_t)plc::bcd_ok((uint64_t)(${this.expr(a[0]!, t)}), ${sizeT(t)})`;
      }
      case "__ISVALIDREF": {
        const v = a[0]!;
        const inOut =
          v.kind === "VariableExpression" && !v.accessChain?.length
            ? this.scope.vars.get(v.name.toUpperCase())?.bound
            : undefined;
        if (inOut) return `(uint8_t)(${inOut} != nullptr)`;
        const pl = this.refPlace(a[0]!);
        if (pl.k !== "lv" || pl.t.k !== "ref")
          throw new Unsupported("__ISVALIDREF of a non-reference");
        return `(uint8_t)((${pl.cpp}) != nullptr)`;
      }
      case "SIZEOF": {
        const t = this.typeOrValue(a[0]!);
        if (t.k === "open") {
          const pl = this.place(a[0]!) as { cpp: string };
          const stride = `sizeof(${this.decl(t.of, "").trim()})`;
          return `(uint32_t)(${stride}${Array.from({ length: t.dims }, (_, k) => ` * ((${pl.cpp}).b[${2 * k + 1}] - (${pl.cpp}).b[${2 * k}] + 1)`).join("")})`;
        }
        // the bytes it takes in this program's memory (CODESYS: SIZEOF is the size of the data), so that
        // MEMCPY(..., SIZEOF(x)) and ADR(a) + i * SIZEOF(T) agree with the C++ layout
        return `(uint32_t)sizeof(${this.decl(t, "").trim()})`;
      }
      case "LOWER_BOUND":
      case "UPPER_BOUND": {
        const arr = this.stdArg(e, "ARR", 0),
          dim = this.constInt(this.stdArg(e, "DIM", 1));
        const pl = this.place(arr),
          t = pl.t;
        if (t.k === "open" && pl.k === "lv") {
          if (dim < 1 || dim > t.dims)
            throw new Unsupported(`${name}: no dimension ${dim}`);
          return `(int32_t)(${pl.cpp}).b[${2 * (dim - 1) + (name === "LOWER_BOUND" ? 0 : 1)}]`;
        }
        if (t.k !== "array") throw new Unsupported(`${name} of a non-array`);
        const d = t.dims[dim - 1];
        if (!d) throw new Unsupported(`${name}: no dimension ${dim}`);
        return `(int32_t)${name === "LOWER_BOUND" ? d.lo : d.hi}`;
      }
    }
    return undefined;
  }

  /**
   * `to ?= from` and __QUERYINTERFACE(from, to) (the bytecode's genQuery): `to` names the instance when its type is the
   * interface or block `to` is of (or one derived from it), else NULL. TRUE when it does.
   */
  private attempt(to: Expression, from: Expression): string {
    const pl = this.place(to);
    const target =
      pl.t.k === "iface"
        ? pl.t.name
        : pl.t.k === "ref" && pl.t.to.k === "fb"
          ? pl.t.to.name
          : undefined;
    if (!target)
      throw new Unsupported(
        "?= to a variable that is no interface or reference to a block",
      );
    const ids = this.candidates(target).map((n) => this.typeIds.get(n)!);
    const src = this.expr(from, { k: "iface", name: "" });
    const ok = ids.length
      ? `p_ && (${ids.map((i) => `id_ == ${i}`).join(" || ")})`
      : "false";
    return `([&]() -> uint8_t { void* p_ = ${src}; const uint16_t id_ = p_ ? *static_cast<uint16_t*>(p_) : 0; (void)id_; const bool ok_ = ${ok}; ${this.store(pl, "ok_ ? p_ : nullptr")}; return ok_; }())`;
  }

  /** Whether two values of type t are equal, element by element (strings by their characters, REAL NaN never). */
  private eqText(t: T, a: string, b: string): string {
    switch (t.k) {
      case "elem":
      case "enum":
      case "ref":
      case "iface":
        return `((${a}) == (${b}))`;
      case "string":
        return `(plc::str::cmp<${this.chT(t.wide)}>(${a}, ${b}) == 0)`;
      case "array": {
        const n = t.dims.reduce((x, d) => x * (d.hi - d.lo + 1), 1),
          i = `i${this.tmpNo++}`,
          z = "[0]".repeat(t.dims.length);
        return `[&]() -> bool { for (size_t ${i} = 0; ${i} < ${n}; ${i}++) if (!${this.eqText(t.of, `(&(${a})${z})[${i}]`, `(&(${b})${z})[${i}]`)}) return false; return true; }()`;
      }
      case "struct": {
        const lay = this.relLayout(t.name);
        if (lay) {
          const parts = [...lay.members.keys()].map((n) => {
            const pa = this.rawMember(`(${a}).raw`, t, n)!,
              pb = this.rawMember(`(${b}).raw`, t, n)!;
            if (pa.k === "lv" && pb.k === "lv")
              return this.eqText(pa.t, pa.cpp, pb.cpp);
            if (pa.t.k !== "elem")
              throw new Unsupported(
                "= of a structure with relative locations holding aggregates",
              );
            return `((${this.load(pa)}) == (${this.load(pb)}))`;
          });
          return parts.length ? `(${parts.join(" && ")})` : "true";
        }
        const td = this.types.get(t.name)!;
        if (td.definition.kind !== "StructDefinition")
          throw new Unsupported(`= of ${t.name}`);
        const parts = td.definition.fields
          .filter((f) => f.addressKind !== "direct")
          .flatMap((f) =>
            f.names.map((n) => {
              const ft = this.resolve(f.type),
                m = this.id(n.toUpperCase());
              // a component at a partly specified location: the values at the two addresses
              if (f.addressKind === "partly")
                return `((${this.load(this.partlyPlace(`(${a}).${m}__AT`, ft))}) == (${this.load(this.partlyPlace(`(${b}).${m}__AT`, ft))}))`;
              return this.eqText(ft, `(${a}).${m}`, `(${b}).${m}`);
            }),
          );
        return parts.length ? `(${parts.join(" && ")})` : "true";
      }
    }
    throw new Unsupported(`= of ${t.k}`);
  }

  // ---------------------------------------------------------------------------------------------- ANY

  private anyDescs: string[] = [];
  private anyDescOf = new Map<string, string>();
  private typeDescOf = new Map<string, string>();

  /**
   * A value given to an ANY (ModBee's codegen.ts genAny): its address and its descriptor. An ANY passed on is the same
   * value and descriptor; a value without a place of its own gets one from `hold` (the fill writes the value into the
   * C++ name given, or gives the value itself for "").
   */
  private anyOf(
    x: Expression,
    hold: (t: T, fill: (into: string) => string) => string,
  ): string {
    const t = this.typed(x).t;
    const temp = (): string =>
      hold(t, (into) =>
        t.k === "string"
          ? this.strInto(into, t.n, t.wide, x)
          : into
            ? `${into} = ${this.expr(x, t)}`
            : this.expr(x, t),
      );
    let addr: string | undefined;
    // a STRING literal: its text, which lives as long as the program
    const lit =
      x.kind === "LiteralExpression" &&
      (x.literalType === "STRING" || x.literalType === "WSTRING");
    if (lit && t.k === "string") addr = `(void*)(${this.strExpr(x, t.wide)})`;
    const placed =
      (x.kind === "VariableExpression" &&
        !(x.kind === "VariableExpression" && this.enumValue(x))) ||
      x.kind === "ParenthesizedExpression";
    if (placed && !addr) {
      const pl = this.place(x);
      if (pl.t.k === "any" && pl.k === "lv") return pl.cpp;
      if (pl.k === "lv") addr = `(void*)&(${pl.cpp})`;
      else if (pl.k === "mem") addr = `(void*)(ctx.ram + ${pl.at})`;
      else if (pl.k === "raw" && pl.bit === undefined)
        addr = `(void*)(${pl.ptr})`;
    } else if (x.kind === "FunctionCallExpression" && this.aggregate(t)) {
      addr = `(void*)&(${(this.place(x) as { cpp: string }).cpp})`;
    }
    if (t.k === "struct" && this.relLayout(t.name)) this.relDesc(t.name);
    const d = this.anyDesc(this.declaredText(x), t);
    return `plc::Any{${addr ?? temp()}, plc::data<plc::AnyDesc>(ctx, ${d}__SLOT)}`;
  }

  private typeClass(t: T): number {
    switch (t.k) {
      case "elem":
        return TYPE_CLASS[t.name] ?? 0;
      case "enum":
        return TYPE_CLASS.ENUM!;
      case "string":
        return TYPE_CLASS[t.wide ? "WSTRING" : "STRING"]!;
      case "array":
        return TYPE_CLASS.ARRAY!;
      case "ref":
        return TYPE_CLASS[t.auto ? "REFERENCE" : "POINTER"]!;
      default:
        return TYPE_CLASS.USERDEF!;
    }
  }

  /** The type as it was declared (ModBee's declaredType): ARRAY OF E_Mode, STRING, ST_Motor. */
  private declaredType(t: T): string {
    if (t.k === "array") return `ARRAY OF ${this.declaredType(innermost(t))}`;
    if (t.k === "string") return t.wide ? "WSTRING" : "STRING";
    if (t.k === "struct" || t.k === "enum")
      return this.types.get(t.name)?.declaredName ?? t.name;
    return t.k === "elem" ? t.name : t.k === "fb" ? t.name : "";
  }

  /** The variable as the call writes it: motor.speedRpm, profile[2]. */
  private declaredText(x: Expression): string {
    if (x.kind === "ParenthesizedExpression")
      return this.declaredText(x.expression);
    if (x.kind !== "VariableExpression") return "";
    const sub = (i: Expression) => {
      try {
        return String(this.constInt(i));
      } catch {
        return this.declaredText(i);
      }
    };
    if (x.accessChain?.length)
      return (
        x.name +
        x.accessChain
          .map((s) =>
            s.kind === "field"
              ? `.${s.name}`
              : s.kind === "subscript"
                ? `[${s.indices.map(sub).join()}]`
                : "^",
          )
          .join("")
      );
    return (
      x.name +
      (x.subscripts.length ? `[${x.subscripts.map(sub).join()}]` : "") +
      x.fieldAccess.map((f) => `.${f}`).join("")
    );
  }

  private cStr(s: string): string {
    return JSON.stringify(s);
  }

  /** The descriptor of a value given to an ANY: class, size, elements, stride, class of the elements, type, name, type name. */
  private anyDesc(name: string, t: T): string {
    const key = `${name}|${this.declaredType(t)}|${this.decl(t, "").trim()}`;
    const known = this.anyDescOf.get(key);
    if (known) return known;
    const el = innermost(t),
      ct = this.decl(t, "").trim(),
      ce = this.decl(el, "").trim();
    const type = this.typeDesc(el);
    const sym = `plc_any_${this.anyDescOf.size}`;
    this.anyDescOf.set(key, sym);
    // one copy in the unit TYPES, reached through its link slot as a helper is (design 6.4), not one per unit
    this.entries.set(sym, { unit: "TYPES", slot: this.entries.size + 1 });
    this.anyDescs.push(
      `extern const plc::AnyDesc ${sym} = { ${this.typeClass(t)}, (uint32_t)sizeof(${ct}), ${t.k === "array" ? `(uint32_t)(sizeof(${ct}) / sizeof(${ce}))` : "1"}, (uint32_t)sizeof(${t.k === "array" ? ce : ct}), ${this.typeClass(el)}, ${type}, ${this.cStr(name)}, ${this.cStr(this.declaredType(t))} };`,
    );
    return sym;
  }

  /**
   * A structure's members (name, type name, type, offset, elements, size, element size, stride, class | element class << 8
   * | capacity << 16), or an enumeration's values and texts when it has attribute 'to_string'; else none (nullptr).
   */
  private typeDesc(t: T): string {
    if (t.k !== "struct" && t.k !== "enum") return "nullptr";
    const known = this.typeDescOf.get(t.name);
    if (known) return known;
    const td = this.types.get(t.name)!,
      sym = `plc_type_${this.typeDescOf.size}`;
    this.typeDescOf.set(t.name, "nullptr"); // a structure that holds itself has no descriptor to point to yet
    if (td.definition.kind === "StructDefinition") {
      if (this.relLayout(t.name)) this.relDesc(t.name);
      const members: string[] = [];
      for (const f of td.definition.fields) {
        // what the bytecode's type description cannot give either (codegen.ts genAny): refused as it refuses them
        if (f.addressKind === "partly")
          throw new Refused(
            `${t.name} has a variable at a partly specified location (AT %I*, %Q*, %M*), whose address VAR_CONFIG gives each variable, which an ANY input's type description cannot give`,
          );
        if (f.addressKind === "direct")
          throw new Refused(
            `${t.name} has a member at a direct address, outside the structure, which an ANY input's type description cannot give`,
          );
        const ft = this.resolve(f.type),
          el = innermost(ft),
          cm = this.decl(ft, "").trim(),
          ce = this.decl(el, "").trim();
        f.names.forEach((n, i) => {
          members.push(
            `{ ${this.cStr(f.declaredNames?.[i] ?? n)}, ${this.cStr(this.declaredType(ft))}, ${this.typeDesc(el)}, (uint32_t)__builtin_offsetof(::${t.name}, ${this.id(n)}), ${ft.k === "array" ? `(uint32_t)(sizeof(${cm}) / sizeof(${ce}))` : "1"}, (uint32_t)sizeof(${cm}), (uint32_t)sizeof(${ce}), (uint32_t)sizeof(${ce}), ${this.typeClass(ft) | (this.typeClass(el) << 8) | ((el.k === "string" ? el.n : 0) << 16)} }`,
          );
        });
      }
      this.anyDescs.push(
        `static const plc::MemberDesc ${sym}_m[] = {`,
        ...members.map((m) => `    ${m},`),
        "};",
        `static const plc::TypeDesc ${sym} = { ${this.cStr(this.declaredType(t))}, (uint32_t)sizeof(::${t.name}), ${members.length}, 0, ${sym}_m, nullptr };`,
      );
    } else if (
      td.definition.kind === "EnumDefinition" &&
      td.attributes?.some((a) => a.name.toLowerCase() === "to_string")
    ) {
      const vals = td.definition.members.map(
        (m) =>
          `{ (int64_t)${t.name}__${m.name.toUpperCase()}, ${this.cStr(m.declaredName ?? m.name)} }`,
      );
      this.anyDescs.push(
        `static const plc::EnumText ${sym}_e[] = { ${vals.join(", ")} };`,
        `static const plc::TypeDesc ${sym} = { ${this.cStr(this.declaredType(t))}, (uint32_t)sizeof(${this.cppOf(t)}), 0, ${vals.length}, nullptr, ${sym}_e };`,
      );
    } else return "nullptr";
    this.typeDescOf.set(t.name, `&${sym}`);
    return `&${sym}`;
  }

  /** An array given to an ARRAY[*] parameter: a view of it, or the view a caller was given. */
  private openOf(
    x: Expression,
    ot: { k: "open"; dims: number; of: T },
  ): string {
    const pl = this.place(x);
    if (pl.k !== "lv")
      throw new Unsupported("a located array given to an ARRAY[*]");
    if (pl.t.k === "open") return pl.cpp;
    if (pl.t.k !== "array" || pl.t.dims.length !== ot.dims)
      throw new Unsupported(
        `an ARRAY[*] of ${ot.dims} dimension(s) from ${pl.t.k}`,
      );
    return `${this.cppOf(ot)}{&(${pl.cpp})${"[0]".repeat(ot.dims)}, {${pl.t.dims.map((d) => `${d.lo}, ${d.hi}`).join(", ")}}}`;
  }

  /** The inputs of CONCAT_* and the outputs of SPLIT_*, each by its name, else by its place. */
  private givenParts(
    e: FunctionCallExpression,
    names: string[],
  ): (Expression | undefined)[] {
    const xs = e.arguments;
    // an output a formal call leaves out (the front end gives it a default) is connected to nothing
    return names.map((n, i) => {
      const x =
        xs.find((y) => y.name?.toUpperCase() === n) ??
        (xs[i]?.name ? undefined : xs[i]);
      return x?.blank ? undefined : x?.value;
    });
  }

  /** SIZEOF's argument: a variable's type, or a type named. */
  private typeOrValue(x: Expression): T {
    if (
      x.kind === "VariableExpression" &&
      !x.fieldAccess.length &&
      !x.subscripts.length
    ) {
      const n = x.name.toUpperCase();
      if (
        !this.scope.vars.has(n) &&
        !this.globals.has(n) &&
        !(this.scope.result && n === this.scope.pou)
      )
        return this.named(n);
    }
    return this.typed(x).t;
  }

  /** Bytes a value of t takes, as ModBee lays it out (the IDE's sizeOf: a structure rounded up to 8). */
  private sizeOf(t: T): number {
    const align = (u: T): number =>
      u.k === "elem"
        ? u.e.size
        : u.k === "enum"
          ? (ELEM[u.base]?.size ?? 2)
          : u.k === "string"
            ? u.wide
              ? 2
              : 1
            : u.k === "array"
              ? align(u.of)
              : u.k === "struct" &&
                  this.relLayout(u.name) &&
                  !this.relLayout(u.name)!.holdsBlock
                ? 1
                : 8;
    const up = (n: number, a: number) => Math.ceil(n / a) * a;
    switch (t.k) {
      case "elem":
        return t.e.size;
      case "enum":
        return ELEM[t.base]?.size ?? 2;
      case "string":
        return (t.n + 1) * (t.wide ? 2 : 1);
      case "array": {
        // ARRAY[a..b, c..d] is an array of arrays
        const inner: T =
          t.dims.length > 1
            ? { k: "array", dims: t.dims.slice(1), of: t.of }
            : t.of;
        return (
          up(this.sizeOf(inner), align(inner)) *
          (t.dims[0]!.hi - t.dims[0]!.lo + 1)
        );
      }
      case "struct": {
        const lay = this.relLayout(t.name);
        if (lay && !lay.holdsBlock) return lay.size;
        const td = this.types.get(t.name)!;
        if (td.definition.kind !== "StructDefinition" || td.definition.overlap)
          throw new Unsupported(`SIZEOF ${t.name}`);
        if (td.definition.union)
          return up(
            Math.max(
              1,
              ...td.definition.fields.map((f) =>
                this.sizeOf(this.resolve(f.type)),
              ),
            ),
            8,
          );
        let off = 0;
        for (const f of td.definition.fields) {
          if (f.addressKind === "direct") continue;
          if (f.address) throw new Unsupported(`SIZEOF ${t.name}`);
          const ft = this.resolve(f.type);
          for (const _ of f.names) {
            off = up(off, align(ft)) + this.sizeOf(ft);
            void _;
          }
        }
        return up(Math.max(off, 1), 8);
      }
    }
    throw new Unsupported(`SIZEOF of ${t.k}`);
  }

  /** <A>_TO_<B>: integer and floating conversions. */
  private convert(x: Expression, from: string, to: string): string {
    const fromRaw = from,
      toRaw = to;
    from = CANON[from] ?? from;
    to = CANON[to] ?? to;
    const te = ELEM[to]!;
    const fe = ELEM[from];
    if (isTemporalT(elemT(to)) || isTemporalT(elemT(from)))
      return this.temporalConvert(x, fromRaw, toRaw);
    // the argument at its own width when that is a wider integer (INT_TO_REAL(a * b) of INTs: the product whole, as the
    // bytecode works out a * b in DINT before it converts)
    const own = fe ? this.workOf(x) : undefined;
    const wider =
      !!fe &&
      !fe.float &&
      own?.k === "elem" &&
      !own.e.float &&
      INT_NAMES.includes(canon(own)) &&
      own.e.size > fe.size;
    let v = this.expr(
      x,
      wider ? own : fe ? elemT(from) : this.opT(x, elemT("LREAL")),
    );
    if (to === "BOOL") return `(uint8_t)((${v}) != 0)`;
    if (fe?.float && !te.float) return this.floatToInt(v, to, true);
    // IEC 61131-3 6.6.2.5.5: a signed number into a wider bit string fills the rightmost bytes, the others zero
    if (fe && te.bits && !fe.float && fe.signed && te.size > fe.size)
      v = `(uint${fe.size * 8}_t)(${v})`;
    return `(${te.cpp})(${v})`;
  }

  /**
   * A conversion with a time or date (the bytecode's conversion and genConversion): TIME and TOD count milliseconds as
   * numbers, DT seconds, a DATE seconds (CODESYS), the L forms nanoseconds; between times and dates temporalStep.
   */
  private temporalConvert(
    x: Expression,
    fromRaw: string,
    toRaw: string,
  ): string {
    const from = CANON[fromRaw] ?? fromRaw,
      to = CANON[toRaw] ?? toRaw;
    const ft = elemT(from),
      tt = elemT(to);
    const v = this.expr(x, ft);
    if (isTemporalT(ft) && isTemporalT(tt))
      return temporalStep(`(int64_t)(${v})`, from, to);
    const UNIT: Record<string, number> = {
      TIME: 1000000,
      TOD: 1000000,
      TIME_OF_DAY: 1000000,
      DT: 1000000000,
      DATE_AND_TIME: 1000000000,
    };
    const unit = UNIT[isTemporalT(ft) ? fromRaw : toRaw];
    const day = (isTemporalT(ft) ? from : to) === "DATE";
    if (isTemporalT(ft)) {
      const n = day
        ? `((int64_t)(${v}) * 86400)`
        : unit
          ? `((int64_t)(${v}) / ${unit})`
          : `(int64_t)(${v})`;
      if (to === "BOOL") return `(uint8_t)(${n} != 0)`;
      if (isFloatT(tt)) return `(${this.cppOf(tt)})(double)(${n})`;
      return `(${this.cppOf(tt)})(${n})`;
    }
    if (isFloatT(ft) && !day)
      return `plc::f2i((double)(${v})${unit ? ` * ${unit}.0` : ""}, false)`;
    const n = isFloatT(ft) ? `plc::f2i(${v}, true)` : `(int64_t)(${v})`;
    return day
      ? `plc::floordiv(${n}, 86400)`
      : unit
        ? `(int64_t)((uint64_t)(${n}) * ${unit}u)`
        : n;
  }

  /** A REAL or LREAL to an integer or bit string type: rounded (an explicit conversion) or toward zero. */
  private floatToInt(v: string, to: string, round: boolean): string {
    const te = ELEM[to]!;
    if (to === "ULINT" || to === "LWORD")
      return `(uint64_t)plc::f2u(${v}, ${round})`;
    return `(${te.cpp})plc::f2i(${v}, ${round})`;
  }

  /**
   * A structure whose members have relative locations (IEC 61131-3 6.4.4.7; the bytecode's relativeLayout): each
   * member at its byte, or at one bit of it; as long as its last member reaches; on a multiple of 8 when it holds a
   * block. Undefined for any other structure.
   */
  private relLayout(name: string):
    | {
        members: Map<
          string,
          { off: number; bit?: number; t: T; d: VarDeclaration }
        >;
        size: number;
        holdsBlock: boolean;
        extra: string[];
      }
    | undefined {
    const td = this.types.get(name);
    if (
      td?.definition.kind !== "StructDefinition" ||
      !td.definition.fields.some((f) => f.addressKind === "relative")
    )
      return undefined;
    const members = new Map<
      string,
      { off: number; bit?: number; t: T; d: VarDeclaration }
    >();
    let end = 0,
      holdsBlock = false;
    const extra: string[] = [];
    const blockIn = (t: T): boolean =>
      t.k === "fb" || (t.k === "array" && blockIn(t.of));
    for (const f of td.definition.fields) {
      const m = /^%([XB])(\d+)(?:\.(\d+))?$/i.exec(
        (f.address ?? "").replace(/\s+/g, ""),
      );
      if (!m || f.addressKind !== "relative")
        throw new Unsupported(
          `member location ${f.address ?? "(none)"} in ${name}`,
        );
      const t = this.resolve(f.type),
        off = Number(m[2]),
        bit = m[1]!.toUpperCase() === "X" ? Number(m[3] ?? 0) : undefined;
      for (const n of f.names)
        members.set(n.toUpperCase(), {
          off,
          ...(bit !== undefined && { bit }),
          t,
          d: f,
        });
      if (blockIn(t)) {
        holdsBlock = true;
        extra.push(`${off} + sizeof(${this.decl(t, "").trim()})`);
      } else
        end = Math.max(end, off + (bit !== undefined ? 1 : this.sizeOf(t)));
    }
    return { members, size: Math.max(end, 1), holdsBlock, extra };
  }

  private holdsRel(t: T): boolean {
    return (
      (t.k === "struct" && !!this.relLayout(t.name)) ||
      (t.k === "array" && this.holdsRel(t.of))
    );
  }

  /** An element of an array held as bytes (at an address, or in a structure with relative locations). */
  /** The bytes from one element to the next of an array read by bytes, as C++ lays it out. */
  private stride(of: T): string {
    return of.k === "struct" && !this.relLayout(of.name)
      ? `sizeof(${this.decl(of, "").trim()})`
      : `${this.sizeOf(of)}`;
  }

  private rawElement(pl: Place, indices: Expression[]): Place {
    const at = pl.t as {
      k: "array";
      dims: { lo: number; hi: number }[];
      of: T;
    };
    const size = this.stride(at.of);
    let off = "0";
    indices.forEach((ix, k) => {
      const d = at.dims[k]!,
        inner = at.dims
          .slice(k + 1)
          .reduce((acc, x) => acc * (x.hi - x.lo + 1), 1);
      off = `${off} + ${this.indexOf(ix, d.lo, d.hi)} * ${inner === 1 ? size : `${inner} * ${size}`}`;
    });
    if (pl.k === "mem") return { k: "mem", at: `${pl.at} + ${off}`, t: at.of };
    return {
      k: "raw",
      ptr: `(${(pl as { ptr: string }).ptr} + ${off})`,
      t: at.of,
    };
  }

  /** A member of a structure with relative locations, at `ptr`, its first byte. */
  private rawMember(ptr: string, t: T, name: string): Place | undefined {
    if (t.k !== "struct") return undefined;
    const lay = this.relLayout(t.name);
    const m = lay?.members.get(name);
    if (!m) return undefined;
    const at = `(${ptr} + ${m.off})`;
    if (m.bit !== undefined) return { k: "raw", ptr: at, bit: m.bit, t: m.t };
    if (m.t.k === "fb" || (m.t.k === "struct" && !this.relLayout(m.t.name)))
      return {
        k: "lv",
        cpp: `(*reinterpret_cast<${this.decl(m.t, "").trim()}*>(${at}))`,
        t: m.t,
      };
    return { k: "raw", ptr: at, t: m.t };
  }

  /** A member of a structure in bytes (at a direct address, or inside one): a relative location's, else the member at
   *  its C++ offset, read and written by bytes. */
  private bytesMember(ptr: string, t: T, name: string): Place | undefined {
    if (t.k !== "struct") return undefined;
    if (this.relLayout(t.name)) return this.rawMember(ptr, t, name);
    const td = this.types.get(t.name),
      f =
        td?.definition.kind === "StructDefinition"
          ? td.definition.fields.find((x) =>
              x.names.some((n) => n.toUpperCase() === name),
            )
          : undefined;
    if (!f || f.address || f.addressKind === "partly") return undefined;
    const ft = this.resolve(f.type),
      at = `(${ptr} + __builtin_offsetof(::${t.name}, ${this.id(name)}))`;
    return ft.k === "fb"
      ? {
          k: "lv",
          cpp: `(*reinterpret_cast<${this.decl(ft, "").trim()}*>(${at}))`,
          t: ft,
        }
      : { k: "raw", ptr: at, t: ft };
  }

  /** The first byte of a place that holds a structure with relative locations. */
  private rawPtr(p: Place): string | undefined {
    if (p.k === "lv") return `(${p.cpp}).raw`;
    if (p.k === "mem") return `(ctx.ram + (${p.at}))`;
    if (p.k === "raw" && p.bit === undefined) return p.ptr;
    return undefined;
  }

  /** The initial values of a structure with relative locations at ptr: its members', their types' (in an OVERLAP, in their order). */
  private rawDefaults(ind: string, ptr: string, t: T): void {
    if (t.k === "struct" && this.relLayout(t.name)) {
      for (const [n, m] of this.relLayout(t.name)!.members) {
        const pl = this.rawMember(ptr, t, n)!;
        if (m.d.initialValue) this.assignInit(ind, pl, m.d.initialValue);
        else if (pl.k === "lv") this.typeDefaults(ind, pl.cpp, pl.t);
        else if (pl.k === "raw" && pl.bit === undefined)
          this.rawDefaults(ind, pl.ptr, pl.t);
      }
      return;
    }
    if (t.k === "array" && t.of.k === "struct" && this.relLayout(t.of.name)) {
      const size = this.sizeOf(t.of),
        n = t.dims.reduce((a, d) => a * (d.hi - d.lo + 1), 1);
      for (let i = 0; i < n; i++)
        this.rawDefaults(ind, `(${ptr} + ${i * size})`, t.of);
      return;
    }
    // at a direct address: only what has an initial value is written, so a variable it overlaps keeps the rest
    if (t.k === "enum") {
      const td = this.types.get(t.name),
        d =
          td?.definition.kind === "EnumDefinition" ? td.definition : undefined;
      const m = d?.defaultValue ?? d?.members[0]?.name;
      if (m)
        this.c.push(
          `${ind}${this.store({ k: "raw", ptr, t }, `${t.name}__${m.toUpperCase()}`)};`,
        );
      return;
    }
    if (t.k === "array" && this.hasDefaults(t.of)) {
      const n = t.dims.reduce((a, d) => a * (d.hi - d.lo + 1), 1),
        el = `sizeof(${this.decl(t.of, "").trim()})`;
      for (let i = 0; i < n; i++)
        this.rawDefaults(ind, `(${ptr} + ${i} * ${el})`, t.of);
      return;
    }
    if (t.k === "struct") {
      const td = this.types.get(t.name);
      if (td?.definition.kind !== "StructDefinition") return;
      for (const f of td.definition.fields)
        for (const n of f.names) {
          if (f.addressKind === "direct" || f.addressKind === "partly")
            continue;
          const ft = this.resolve(f.type),
            at: Place = {
              k: "raw",
              ptr: `(${ptr} + __builtin_offsetof(::${t.name}, ${this.id(n.toUpperCase())}))`,
              t: ft,
            };
          if (f.initialValue) this.assignInit(ind, at, f.initialValue);
          else if (this.hasDefaults(ft)) this.rawDefaults(ind, at.ptr, ft);
        }
    }
  }

  /** A C++ name for an IEC name: as written (upper case), `_x` as `st_X` (C++ reserves `_X`). */
  // ------------------------------------------------------------------------------------- C++ blocks of libraries

  /**
   * Each library's C++ blocks as one C++ source (OpenPLC compiles a library's blocks as one translation unit, in file
   * order: a block may call functions another defines). Its names are the STruC++ runtime's (strucpp::IECVar,
   * IECStringVar, IEC_ANY: modbee_blocks.h) on the writer's plain data: a view of each block, structure and enumeration
   * the blocks use, laid out as the writer's (checked against the layout the CPU's compiler made of the program:
   * `MBL__TYPE__MEMBER` from the IDE's modbee_layout.h). Each block's variables are its names in its code, setup() runs
   * at the first call of its body or of a method, then loop() at each call of its body; `TYPE__body` and each method
   * `TYPE__M` have the writer's signatures, in the place of the empty ones of the unit CB_<LIBRARY>.
   */
  private writeCppBindings(): ModbeeOutput["cppBlocks"] {
    const libs = new Map<string, string[]>();
    for (const f of [...this.ast.functionBlocks, ...this.ast.programs]) {
      const n = f.name.toUpperCase(),
        b = this.cppBlocks.get(n);
      if (!b || ("ofProgram" in f && f.ofProgram)) continue;
      if (!libs.has(b.library)) libs.set(b.library, []);
      libs.get(b.library)!.push(n);
    }
    const out: ModbeeOutput["cppBlocks"] = [];
    for (const [library, names] of libs) {
      names.sort((a, b) => {
        const x = this.cppBlocks.get(a)!.file,
          y = this.cppBlocks.get(b)!.file;
        return x < y ? -1 : x > y ? 1 : 0;
      });
      out.push({
        library,
        unit: this.cbUnit(names[0]!)!,
        ...this.cppBinding(names),
        entries: names.flatMap((n) => [
          this.cppEntry(n),
          ...this.methodsOf(n)
            .filter((m) => !m.isAbstract)
            .map((m) => `${n}__${m.name.toUpperCase()}`),
        ]),
      });
    }
    return out;
  }

  private methodsOf(n: string): MethodDeclaration[] {
    return this.fbs.get(n)?.methods ?? [];
  }
  /** A name of a C++ block's declaration as written there (the parser keeps it upper case; C++ is not). */
  private writtenName(fb: string, upper: string): string {
    const d = this.cppBlocks
      .get(fb)
      ?.declaration.replace(
        /\(\*[\s\S]*?\*\)|\/\/[^\n]*|\/\*[\s\S]*?\*\//g,
        " ",
      );
    const m = d
      ? new RegExp(`(?<![\\w])(${upper})(?=\\s*[,:])`, "i").exec(d)
      : null;
    return m ? m[1]! : upper;
  }
  private cppBinding(blocks: string[]): { source: string; types: string[] } {
    const types: string[] = [],
      viewed = new Set<string>(),
      checks: string[] = [],
      undefs = new Set<string>(),
      usings: string[] = [],
      laid: string[] = [];
    const fail = (what: string) => {
      throw new Unsupported(`C++ block: ${what}`);
    };
    const useEnum = (name: string): void => {
      if (viewed.has(name)) return;
      viewed.add(name);
      const td = this.types.get(name);
      if (td?.definition.kind !== "EnumDefinition") fail(`enumeration ${name}`);
      const d = td!.definition as Extract<
        TypeDeclaration["definition"],
        { kind: "EnumDefinition" }
      >;
      const base =
        ELEM[d.baseType?.name.toUpperCase() ?? "INT"]?.cpp ?? "int16_t";
      let next = 0n;
      const values = d.members.map((m) => {
        const v = m.value ? this.constValue(m.value) : next;
        if (v === undefined) fail(`enumeration value ${name}.${m.name}`);
        next = v! + 1n;
        undefs.add(m.name.toUpperCase());
        undefs.add(m.name);
        return `${m.name.toUpperCase()} = ${v}`;
      });
      types.push(
        `enum class ${name} : ${base} { ${values.join(", ")} };`,
        `using IEC_${name} = IEC_ENUM_Var<${name}>;`,
      );
      usings.push(`using ${name} = strucpp::${name};`);
    };
    // a member's type in a view: the STruC++ runtime's for it, of the same size and alignment as the writer's
    const view = (t: T, where: string): string => {
      switch (t.k) {
        case "elem": {
          const n = LEAF_NAME[t.name] ?? t.name;
          return COMPAT_ELEM.has(n)
            ? `strucpp::IEC_${n}`
            : `strucpp::IECVar<${t.e.cpp}>`;
        }
        case "enum":
          useEnum(t.name);
          return `strucpp::IEC_ENUM_Var<strucpp::${t.name}>`;
        case "string":
          if (t.wide) fail(`${where}: WSTRING`);
          return `strucpp::IECStringVar<${t.n}>`;
        case "array": {
          let s = view(t.of, where);
          for (const d of [...t.dims].reverse())
            s = `strucpp::Array1D<${s}, ${d.lo}, ${d.hi}>`;
          return s;
        }
        case "struct":
          useStruct(t.name);
          return `strucpp::${t.name}`;
        case "fb":
          if (!this.cppBlocks.has(t.name))
            fail(
              `${where}: block ${t.name} (only C++ blocks are seen by C++ blocks)`,
            );
          useFb(t.name);
          return `strucpp::${t.name}`;
        case "ref":
          return `${view(t.to, where)}*`;
        default:
          return fail(`${where}: ${t.k}`);
      }
    };
    const check = (type: string, members: string[]) => {
      laid.push(type);
      checks.push(
        `static_assert(sizeof(strucpp::${type}) == MBL__${type}, "${type}: its size is not the program's");`,
        ...members.map(
          (m) =>
            `static_assert(offsetof(strucpp::${type}, ${m}) == MBL__${type}__${m}, "${type}.${m}: its place is not the program's");`,
        ),
      );
    };
    const useStruct = (name: string): void => {
      if (viewed.has(name)) return;
      viewed.add(name);
      const td = this.types.get(name);
      if (td?.definition.kind !== "StructDefinition")
        return void fail(`type ${name}`);
      const d = td.definition;
      if (d.union || d.overlap || d.extends || this.relLayout(name))
        fail(
          `structure ${name} (a UNION, OVERLAP, EXTENDS or members at chosen places)`,
        );
      const lines: string[] = [],
        members: string[] = [];
      for (const f of d.fields) {
        if (f.addressKind) fail(`${name}: a member at an address`);
        const ft = this.resolve(f.type);
        for (const n of f.names) {
          const m = this.id(n);
          lines.push(`    ${view(ft, `${name}.${n}`)} ${m};`);
          members.push(m);
          undefs.add(m);
        }
      }
      types.push(`struct ${name} {`, ...lines, "};");
      usings.push(`using ${name} = strucpp::${name};`);
      check(name, members);
    };
    // a block: its members as the writer's (writeFbStruct), the hidden ones as they are
    const own = new Map<
      string,
      { names: { declared: string; m: string; t: T; dir: string }[] }
    >();
    const useFb = (name: string): void => {
      if (viewed.has(name)) return;
      viewed.add(name);
      const fb = (this.fbs.get(name) ?? this.programs.get(name))!;
      if (
        this.programs.has(name) &&
        fb.varBlocks.some((b) => b.blockType === "VAR_TEMP")
      )
        fail(`${name}: VAR_TEMP (a variable of the C++ code does that)`);
      const lines: string[] = [],
        members: string[] = [],
        names: { declared: string; m: string; t: T; dir: string }[] = [];
      if (this.typeIds.has(name)) lines.push("    uint16_t TYPE__;");
      for (const b of fb.varBlocks) {
        if (this.statics.has(b))
          fail(
            `${name}: VAR_STAT (a static variable of the C++ code does that)`,
          );
        if (
          !["VAR_INPUT", "VAR_OUTPUT", "VAR", "VAR_STAT"].includes(b.blockType)
        )
          continue;
        for (const d of b.declarations) {
          const t = this.resolve(d.type);
          for (const n of d.names) {
            if (d.address)
              fail(
                `${name}.${n}: a variable at an address (declare a global variable there, and name it in VAR_EXTERNAL)`,
              );
            const m = this.id(n);
            lines.push(
              t.k === "any" || t.k === "open"
                ? `    ${this.rawView(t, view, `${name}.${n}`)} ${m};`
                : `    ${view(t, `${name}.${n}`)} ${m};`,
            );
            members.push(m);
            undefs.add(m);
            names.push({
              declared: this.writtenName(name, n.toUpperCase()),
              m,
              t,
              dir: b.blockType,
            });
          }
        }
      }
      for (const v of this.varsOf(fb.varBlocks, ["VAR_IN_OUT"])) {
        const m = this.id(v.name),
          declared = this.writtenName(name, v.name);
        lines.push(
          v.t.k === "open"
            ? `    ${this.rawView(v.t, view, `${name}.${v.name}`)} ${m};`
            : `    ${view(v.t, `${name}.${v.name}`)}* ${m};`,
        );
        members.push(m);
        undefs.add(m);
        names.push({ declared, m, t: v.t, dir: "VAR_IN_OUT" });
      }
      if (this.edges(fb.varBlocks).length)
        fail(`${name}: R_EDGE or F_EDGE inputs`);
      if (this.taskedTypes.has(name)) lines.push("    uint8_t TASKED__;");
      for (const v of this.cppExternals(name)) {
        const m = `${this.id(v.name)}__EXT`;
        lines.push(`    ${view(v.t, `${name}.${v.name}`)}* ${m};`);
        members.push(m);
        undefs.add(this.id(v.name));
        names.push({
          declared: this.writtenName(name, v.name),
          m,
          t: v.t,
          dir: "VAR_EXTERNAL",
        });
      }
      lines.push("    uint8_t SETUP__;");
      members.push("SETUP__");
      types.push(`struct ${name} {`, ...lines, "};");
      usings.push(`using ${name} = strucpp::${name};`);
      own.set(name, { names });
      check(name, members);
    };
    for (const b of blocks) useFb(b);

    const code: string[] = [];
    for (const name of blocks) {
      const fb = (this.fbs.get(name) ?? this.programs.get(name))!,
        src = this.cppBlocks.get(name)!,
        id = name.toLowerCase(),
        vars = own.get(name)!.names;
      this.at = fb.sourceSpan;
      // the ANY and ARRAY[*] members: as the STruC++ runtime's IEC_ANY and ArrayView1D, made at each call
      const views = vars.filter((v) => v.t.k === "any" || v.t.k === "open");
      const viewType = (v: { t: T; declared: string }) =>
        v.t.k === "any"
          ? "strucpp::IEC_ANY"
          : `strucpp::ArrayView1D<${this.openElem(v.t, view, `${name}.${v.declared}`)}>`;
      const viewOf = (v: { t: T; m: string }, from: string) =>
        v.t.k === "any"
          ? `modbee_blocks::any(ctx, ${from})`
          : `strucpp::ArrayView1D<${this.openElem(v.t, view, "")}>(reinterpret_cast<${this.openElem(v.t, view, "")}*>(${from}.p), ${from}.b[0], ${from}.b[1])`;
      code.push(
        `// ---------------------------------------------------------------- ${fb.name}`,
        `struct ${id}_views {${views.map((v) => ` ${viewType(v)} ${v.m};`).join("")} };`,
        `static void ${id}_setup(strucpp::${name}* self_, ${id}_views* v_);`,
        `static void ${id}_loop(strucpp::${name}* self_, ${id}_views* v_);`,
      );
      let text = src.code
        .replace(
          /\bvoid\s+setup\s*\(\s*(?:void)?\s*\)/g,
          `static void ${id}_setup(strucpp::${name}* self_, ${id}_views* v_)`,
        )
        .replace(
          /\bvoid\s+loop\s*\(\s*(?:void)?\s*\)/g,
          `static void ${id}_loop(strucpp::${name}* self_, ${id}_views* v_)`,
        );
      const wrappers: string[] = [];
      const enter = `    auto* s = static_cast<strucpp::${name}*>(self_);\n    ${id}_views v{${views.map((v) => viewOf(v, `s->${v.m}`)).join(", ")}};\n    if (!s->SETUP__) { ${id}_setup(s, &v); s->SETUP__ = 1; }`;
      for (const m of this.methodsOf(name)) {
        if (m.isAbstract) continue;
        const M = m.name.toUpperCase(),
          fn = `${id}__${M.toLowerCase()}`,
          ret = this.methodRet(m),
          params = this.paramsOf(m.varBlocks);
        const declared = (p: string) => this.writtenName(name, p);
        for (const p of params)
          if (vars.some((v) => v.m === p.name))
            fail(
              `${fb.name}.${m.name}: parameter ${declared(p.name)} has the name of a variable of the block`,
            );
        const result = !ret
          ? "void"
          : ret.k === "enum"
            ? (useEnum(ret.name), `strucpp::${ret.name}`)
            : view(ret, `${fb.name}.${m.name}`);
        const ps = params.map((p) => {
          const cpp =
            p.t.k === "any"
              ? "strucpp::IEC_ANY"
              : p.t.k === "open"
                ? `strucpp::ArrayView1D<${this.openElem(p.t, view, `${fb.name}.${m.name}`)}>`
                : view(p.t, `${fb.name}.${m.name}.${p.name}`);
          return { ...p, cpp, name: declared(p.name), id: this.id(p.name) };
        });
        const found = new RegExp(
          `^[ \\t]*(?:[\\w:<>,]+[ \\t]+)+${m.name}\\s*\\(\\s*(?:void)?\\s*\\)\\s*\\{`,
          "im",
        ).exec(text);
        if (!found)
          fail(
            `${fb.name}.${m.name} has no C++ definition (${m.name}() { ... })`,
          );
        const head = `static ${result} ${fn}(strucpp::${name}* self_, ${id}_views* v_${ps.map((p) => `, ${p.cpp}${p.t.k === "open" ? "*" : "&"} ${p.name}`).join("")})`;
        code.push(`${head};`);
        text = `${text.slice(0, found!.index)}${head} { (void)self_; (void)v_;${"\n".repeat((found![0].match(/\n/g) ?? []).length)}${text.slice(found!.index + found![0].length)}`;
        // the writer's parameters as the code's: copies of inputs, the caller's outputs and in-outs in place
        const bind = ps.map((p) => {
          const n = p.id;
          if (p.t.k === "any")
            return `    strucpp::IEC_ANY a_${n} = modbee_blocks::any(ctx, ${n});`;
          if (p.t.k === "open")
            return `    ${p.cpp} a_${n}(reinterpret_cast<${this.openElem(p.t, view, "")}*>(${n}.p), ${n}.b[0], ${n}.b[1]);`;
          if (p.dir === "in") {
            if (p.t.k === "string") return `    ${p.cpp} a_${n}(${n}__IN);`;
            if (p.t.k === "struct" || p.t.k === "array" || p.t.k === "fb")
              return `    ${p.cpp} a_${n}; std::memcpy(static_cast<void*>(&a_${n}), &${n}__IN, sizeof a_${n});`;
            if (p.t.k === "enum")
              return `    ${p.cpp} a_${n}(static_cast<strucpp::${p.t.name}>(${n}));`;
            if (p.t.k === "elem" && p.t.name === "BOOL")
              return `    ${p.cpp} a_${n}(${n} != 0);`;
            if (p.t.k === "ref")
              return `    ${p.cpp} a_${n}(reinterpret_cast<${p.cpp}>(${n}));`;
            return `    ${p.cpp} a_${n}(${n});`;
          }
          if (p.t.k === "string")
            return `    auto& a_${n} = *reinterpret_cast<${p.cpp}*>(&${n}[0]);`;
          return `    auto& a_${n} = *reinterpret_cast<${p.cpp}*>(&${n});`;
        });
        const call = `${fn}(s, &v${ps.map((p) => `, ${p.t.k === "open" ? "&" : ""}a_${p.id}`).join("")})`;
        const sig = this.methodSignature(name, m);
        let body: string;
        if (!ret) body = `    ${call};`;
        else if (this.aggregate(ret))
          body = `    const auto r_ = ${call};\n    std::memcpy(&${this.id(M)}__result, &r_, sizeof ${this.id(M)}__result);\n    return ${this.id(M)}__result;`;
        else body = `    return (${this.cppOf(ret)})(${call});`;
        wrappers.push(
          `${sig} {\n    (void)ctx;\n${enter}\n${bind.join("\n")}${bind.length ? "\n" : ""}${body}\n}`,
        );
      }
      const defines = vars.map((v) =>
        v.t.k === "any"
          ? `#define ${v.declared} (v_->${v.m})`
          : v.t.k === "open"
            ? `#define ${v.declared} (&v_->${v.m})`
            : v.dir === "VAR_IN_OUT" || v.dir === "VAR_EXTERNAL"
              ? `#define ${v.declared} (*self_->${v.m})`
              : `#define ${v.declared} (self_->${v.m})`,
      );
      code.push(
        ...defines,
        `#line ${src.codeLine} "${src.file}"`,
        text,
        `#line 1 "${fb.name} (binding)"`,
        ...vars.map((v) => `#undef ${v.declared}`),
        `void ${this.cppEntry(name)}(plc::Ctx& ctx, void* self_) {\n    (void)ctx;\n${enter}\n    ${id}_loop(s, &v);\n}`,
        ...wrappers,
        "",
      );
    }
    // a method's STRING, structure or array result: its type as the program's (methodSignature)
    const results: string[] = [];
    for (const name of blocks)
      for (const m of this.methodsOf(name)) {
        const r = this.methodRet(m);
        if (r && this.aggregate(r))
          results.push(
            `typedef ${this.decl(r, `${name}__${m.name.toUpperCase()}__R`)};`,
          );
      }
    const source = [
      "// Generated by STruC++ (target modbee): the C++ blocks of a library. Do not edit.",
      "#include <cstddef>",
      "#include <cstdint>",
      "#include <cstring>",
      "#include <new>",
      "#ifdef ARDUINO",
      "#include <Arduino.h>",
      "#endif",
      '#include "modbee_plc.h"',
      '#include "modbee_blocks.h"',
      '#include "modbee_layout.h"',
      ...CPP_BLOCK_MACROS.map((m) => `#undef ${m}`),
      ...[...undefs].sort().map((m) => `#undef ${m}`),
      "",
      "namespace strucpp {",
      ...types,
      "}  // namespace strucpp",
      "",
      ...usings,
      ...Object.entries(ELEM)
        .filter(([n]) => COMPAT_ELEM.has(n))
        .map(([n, e]) => `typedef ${e.cpp} IEC_${n};`),
      ...results,
      ...checks,
      "",
      ...code,
    ].join("\n");
    return { source: source + "\n", types: laid };
  }
  /** An ANY or ARRAY[*] member as the writer's (plc::Any, plc::Open), with the view's element type (the same layout). */
  private rawView(
    t: T,
    view: (t: T, where: string) => string,
    where: string,
  ): string {
    return t.k === "open"
      ? `plc::Open<${this.openElem(t, view, where)}, 1>`
      : "plc::Any";
  }
  /** The element of an ARRAY[*] (one dimension) as a view. */
  private openElem(
    t: T,
    view: (t: T, where: string) => string,
    where: string,
  ): string {
    if (t.k !== "open" || t.dims !== 1)
      throw new Unsupported(
        `C++ block: ${where}: an ARRAY[*] of more than one dimension`,
      );
    return view(t.of, where);
  }

  private id(name: string): string {
    return /^_[A-Za-z]/.test(name)
      ? `st${name.toUpperCase()}`
      : name.toUpperCase();
  }
}
