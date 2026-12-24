// SPDX-License-Identifier: GPL-3.0-only
/**
 * `__SYSTEM.ExceptionCode` (CODESYS and TwinCAT "__TRY, __CATCH, __FINALLY,
 * __ENDTRY"): the enumerated type of what `__CATCH(exc)` gives. A program that
 * names it gets it as a type of its own, `ExceptionCode`, and the names with
 * `__SYSTEM.` before them become that type's. `__SYSTEM.TYPE_CLASS`, an
 * enumeration over DWORD whose members the outputs know, is a DWORD as the type
 * of a variable.
 */
import type {
  CompilationUnit,
  EnumMember,
  Expression,
  TypeDeclaration,
  VariableExpression,
} from "./ast.js";
import type { CompileError } from "../types.js";
import { walkAST } from "../ast-utils.js";

const NAME = "EXCEPTIONCODE";
const QUALIFIED = `__SYSTEM.${NAME}`;

/** The members and values of the CODESYS and TwinCAT type (Beckhoff infosys "Data type __SYSTEM.ExceptionCode"). */
const CODES: Record<string, number> = {
  NOEXCEPTION: 0,
  WATCHDOG: 0x10,
  HARDWAREWATCHDOG: 0x11,
  IO_CONFIG_ERROR: 0x12,
  PROGRAMCHECKSUM: 0x13,
  FIELDBUS_ERROR: 0x14,
  IOUPDATE_ERROR: 0x15,
  CYCLE_TIME_EXCEED: 0x16,
  ONLCHANGE_PROGRAM_EXCEEDED: 0x17,
  UNRESOLVED_EXTREFS: 0x18,
  DOWNLOAD_REJECTED: 0x19,
  BOOTPROJECT_REJECTED_DUE_RETAIN_ERROR: 0x1a,
  LOADBOOTPROJECT_FAILED: 0x1b,
  OUT_OF_MEMORY: 0x1c,
  RETAIN_MEMORY_ERROR: 0x1d,
  BOOTPROJECT_CRASH: 0x1e,
  BOOTPROJECTTARGETMISMATCH: 0x21,
  SCHEDULEERROR: 0x22,
  FILE_CHECKSUM_ERR: 0x23,
  RETAIN_IDENTITY_MISMATCH: 0x24,
  IEC_TASK_CONFIG_ERROR: 0x25,
  APP_TARGET_MISMATCH: 0x26,
  ILLEGAL_INSTRUCTION: 0x50,
  ACCESS_VIOLATION: 0x51,
  PRIV_INSTRUCTION: 0x52,
  IN_PAGE_ERROR: 0x53,
  STACK_OVERFLOW: 0x54,
  INVALID_DISPOSITION: 0x55,
  INVALID_HANDLE: 0x56,
  GUARD_PAGE: 0x57,
  DOUBLE_FAULT: 0x58,
  INVALID_OPCODE: 0x59,
  MISALIGNMENT: 0x100,
  ARRAYBOUNDS: 0x101,
  DIVIDEBYZERO: 0x102,
  OVERFLOW: 0x103,
  NONCONTINUABLE: 0x104,
  PROCESSORLOAD_WATCHDOG: 0x105,
  FPU_ERROR: 0x150,
  FPU_DENORMAL_OPERAND: 0x151,
  FPU_DIVIDEBYZERO: 0x152,
  FPU_INEXACT_RESULT: 0x153,
  FPU_INVALID_OPERATION: 0x154,
  FPU_OVERFLOW: 0x155,
  FPU_STACK_CHECK: 0x156,
  FPU_UNDERFLOW: 0x157,
  VENDOR_EXCEPTION_BASE: 0x2000,
  USER_EXCEPTION_BASE: 0x10000,
  UNKNOWN: 0xffffffff,
};

export function lowerSystemTypes(unit: CompilationUnit): CompileError[] {
  const errors: CompileError[] = [];
  let used = false;
  const seen = new Set<object>();
  // types stand in the tree as names in more places than TypeReference (an array's element type)
  const rename = (n: object): void => {
    if (seen.has(n)) return;
    seen.add(n);
    for (const [k, v] of Object.entries(n)) {
      if (typeof v === "string") {
        if (k === "value" || k === "rawValue") continue;
        const type = v.toUpperCase();
        if (type === "__SYSTEM.TYPE_CLASS")
          (n as Record<string, unknown>)[k] = "DWORD";
        if (type !== QUALIFIED) continue;
        (n as Record<string, unknown>)[k] = NAME;
        used = true;
      } else if (typeof v === "object" && v !== null) rename(v as object);
    }
  };
  rename(unit);
  walkAST(unit, (node) => {
    if (node.kind !== "VariableExpression") return;
    const v = node as VariableExpression;
    if (v.name.toUpperCase() !== "__SYSTEM") return;
    if (v.fieldAccess[0]?.toUpperCase() !== NAME) return;
    v.name = v.fieldAccess.shift()!;
    if (v.accessChain) v.accessChain.shift();
    used = true;
  });
  if (!used) return errors;
  const own = unit.types.find((t) => t.name.toUpperCase() === NAME);
  if (own) {
    errors.push({
      message: `The type '${own.declaredName ?? own.name}' has the name of __SYSTEM.ExceptionCode, which this program uses too; rename it`,
      line: own.sourceSpan.startLine,
      column: own.sourceSpan.startCol,
      severity: "error",
      ...(own.sourceSpan.file ? { file: own.sourceSpan.file } : {}),
    });
    return errors;
  }
  const sourceSpan = {
    file: "",
    startLine: 0,
    startCol: 0,
    endLine: 0,
    endCol: 0,
  };
  const members = Object.entries(CODES).map(
    ([name, value]): EnumMember => ({
      kind: "EnumMember",
      sourceSpan,
      name: `RTSEXCPT_${name}`,
      value: {
        kind: "LiteralExpression",
        sourceSpan,
        literalType: "INT",
        value,
        rawValue: String(value),
      } as Expression,
    }),
  );
  unit.types.unshift({
    kind: "TypeDeclaration",
    sourceSpan,
    name: NAME,
    declaredName: "ExceptionCode",
    attributes: [{ name: "qualified_only" }],
    definition: {
      kind: "EnumDefinition",
      sourceSpan,
      baseType: {
        kind: "TypeReference",
        sourceSpan,
        name: "UDINT",
        isReference: false,
        referenceKind: "none",
      },
      members,
    },
  } as unknown as TypeDeclaration);
  return errors;
}
