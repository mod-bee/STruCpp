// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Autonomy / OpenPLC Project
/**
 * Relative locations of structure members and `STRUCT OVERLAP`, as IEC 61131-3
 * 6.4.4.7 has them (Table 11, features 8a, 8b, 9a, 9b):
 *
 *   TYPE Com1_data : STRUCT
 *     head   AT %B0   : INT;
 *     length AT %B2   : USINT := 26;
 *     flag1  AT %X3.0 : BOOL;
 *     end    AT %B25  : BYTE;      // a gap: bytes 4..24
 *   END_STRUCT; END_TYPE
 *
 * - "the name of each component of this structure shall be followed by the
 *   keyword AT and a relative location": all members or none;
 * - a relative location is a byte offset (`%B2`) or a byte and a bit 0..7
 *   (`%X3.0`), no other qualifier;
 * - members do not overlap unless the structure is `STRUCT OVERLAP` (which
 *   needs member sizes, so the code generator that lays the structure out
 *   checks it);
 * - "Overlapped structures cannot be initialized explicitly" (6.4.4.7.2): no
 *   initial value on a member of one, and no initializer of a variable, member,
 *   element or type that reaches into one.
 *
 * CODESYS documents neither feature; a UNION is its way of sharing memory, and
 * a structure that EXTENDS another has members the derived declaration cannot
 * place, so neither takes relative locations.
 */

import type {
  CompilationUnit,
  Expression,
  StructDefinition,
  TypeDeclaration,
  TypeReference,
  VarDeclaration,
} from "../frontend/ast.js";
import { walkAST } from "../ast-utils.js";
import type { SourceSpan } from "../types.js";

export interface StructLayoutError {
  message: string;
  span: SourceSpan;
}

/** A relative location: `%B2` (no bit) or `%X3.0`. */
export function parseRelativeLocation(
  address: string,
): { size: "B" | "X"; byte: number; bit?: number } | undefined {
  const m = /^%([XB])(\d+)(?:\.(\d+))?$/i.exec(address);
  if (!m) return undefined;
  return {
    size: m[1]!.toUpperCase() as "B" | "X",
    byte: parseInt(m[2]!, 10),
    ...(m[3] !== undefined ? { bit: parseInt(m[3], 10) } : {}),
  };
}

const IEC = "IEC 61131-3 6.4.4.7";

export function checkStructLayouts(
  ast: CompilationUnit,
  lookupType: (name: string) => TypeDeclaration | undefined,
  externalCodegen: boolean,
): StructLayoutError[] {
  const errors: StructLayoutError[] = [];
  const report = (message: string, span: SourceSpan): void => {
    errors.push({ message, span });
  };
  // A type's own initial value is copied onto the declarations of the type
  // that have none (applyTypeDefaults): report it once, at the type.
  const typeDefaults = new Set<Expression>();
  for (const td of ast.types)
    if (td.defaultValue) typeDefaults.add(td.defaultValue);

  const name = (d: VarDeclaration): string =>
    d.declaredNames?.join(", ") ?? d.names.join(", ");

  for (const td of ast.types) {
    const def = td.definition;
    if (def.kind !== "StructDefinition") continue;
    const own = def.fields.filter((f) => f.inheritedFrom === undefined);
    const located = own.filter((f) => f.addressKind === "relative");
    // A member at a direct address (CODESYS "AT Declaration": "If you use AT
    // declarations for structure members ..., then all instances use the same
    // memory"): the C++ code generator would leave the address out.
    if (!externalCodegen) {
      for (const f of own) {
        if (f.addressKind !== "direct") continue;
        report(
          `${name(f)} AT ${f.address}: a structure member at a direct address is not supported by the C++ code generator`,
          f.sourceSpan,
        );
      }
    }
    if (located.length > 0) {
      if (def.union) {
        report(
          `UNION ${td.name}: every member of a UNION starts at its beginning; relative locations (AT %Bn, AT %Xn.b) place the members of a STRUCT (${IEC})`,
          td.sourceSpan,
        );
      } else if (td.extends !== undefined) {
        report(
          `${td.name} EXTENDS ${td.extends}: a structure with relative locations places each of its members (${IEC}), and the members of ${td.extends} have no place in it`,
          td.sourceSpan,
        );
      } else if (!externalCodegen) {
        report(
          `${td.name}: relative locations of structure members (${IEC}) are not supported by the C++ code generator`,
          td.sourceSpan,
        );
      }
      for (const f of own) {
        if (f.addressKind === "relative") continue;
        report(
          `${name(f)}: in a structure with relative locations every member needs one, AT %Bn or AT %Xn.b (${IEC}: "the name of each component of this structure shall be followed by the keyword AT and a relative location")`,
          f.sourceSpan,
        );
      }
    }
    for (const f of located) {
      const loc = parseRelativeLocation(f.address!);
      if (f.names.length > 1) {
        report(
          `${name(f)}: a relative location places one member; declare each on its own (${IEC}, Struct_Elem_Decl)`,
          f.sourceSpan,
        );
      }
      if (!loc) {
        report(
          `${f.address}: a relative location is a byte, %Bn, or a bit, %Xn.b (${IEC})`,
          f.sourceSpan,
        );
        continue;
      }
      if (loc.size === "B" && loc.bit !== undefined) {
        report(
          `${f.address}: a byte location has no bit; a bit is %X${loc.byte}.${loc.bit} (${IEC})`,
          f.sourceSpan,
        );
      }
      if (loc.size === "X") {
        if (loc.bit === undefined) {
          report(
            `${f.address} is a bit location and needs its bit: ${f.address}.0 to ${f.address}.7 (${IEC})`,
            f.sourceSpan,
          );
        } else if (loc.bit > 7) {
          report(
            `${f.address}: the bit offset is 0 to 7 (${IEC})`,
            f.sourceSpan,
          );
        }
        const t = f.type;
        if (
          t.name.toUpperCase() !== "BOOL" ||
          (t.referenceKind !== undefined && t.referenceKind !== "none") ||
          t.arrayDimensions !== undefined
        ) {
          report(
            `${name(f)}: ${f.address} is a bit location; the member must be BOOL`,
            f.sourceSpan,
          );
        }
      }
    }
    if (def.overlap) {
      for (const f of own) {
        if (f.initialValue === undefined || typeDefaults.has(f.initialValue))
          continue;
        report(
          `${name(f)}: ${td.name} is an overlapped structure (STRUCT OVERLAP), which cannot be initialized explicitly (IEC 61131-3 6.4.4.7.2)`,
          f.sourceSpan,
        );
      }
    }
  }

  // Initializers that reach into an overlapped structure.
  const overlapIn = (
    type: TypeReference | string,
    expr: Expression,
    depth: number,
  ): string | undefined => {
    // a type's own initial value inside another initializer is reported at that type
    if (depth > 64 || (depth > 0 && typeDefaults.has(expr))) return undefined;
    if (typeof type !== "string") {
      if (type.referenceKind !== undefined && type.referenceKind !== "none")
        return undefined;
      if (type.arrayDimensions && type.elementTypeName)
        return elements(type.elementTypeName, expr, depth);
      type = type.name;
    }
    const td = lookupType(type);
    if (!td) return undefined;
    const def = td.definition;
    switch (def.kind) {
      case "StructDefinition":
        return struct(td.name, def, expr, depth);
      case "ArrayDefinition":
        return elements(def.elementType, expr, depth);
      case "TypeReference":
        return overlapIn(def, expr, depth + 1);
      default:
        return undefined;
    }
  };
  const struct = (
    typeName: string,
    def: StructDefinition,
    expr: Expression,
    depth: number,
  ): string | undefined => {
    if (def.overlap) return typeName;
    if (expr.kind !== "StructInitializerExpression") return undefined;
    for (const el of expr.elements) {
      const key = el.name.toUpperCase();
      const f = def.fields.find((x) =>
        x.names.some((n) => n.toUpperCase() === key),
      );
      const hit = f && overlapIn(f.type, el.value, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  };
  const elements = (
    type: TypeReference | string,
    expr: Expression,
    depth: number,
  ): string | undefined => {
    if (expr.kind !== "ArrayLiteralExpression")
      return overlapIn(type, expr, depth + 1);
    for (const e of expr.elements) {
      if (e.kind === "DefaultValueExpression") continue;
      const hit = elements(type, e, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  };

  const seen = new Set<Expression>();
  const check = (
    type: TypeReference,
    expr: Expression | undefined,
    what: string,
    span: SourceSpan,
  ): void => {
    if (!expr || seen.has(expr)) return;
    seen.add(expr);
    const hit = overlapIn(type, expr, 0);
    if (hit) {
      report(
        `${what}: ${hit} is an overlapped structure (STRUCT OVERLAP), which cannot be initialized explicitly (IEC 61131-3 6.4.4.7.2)`,
        span,
      );
    }
  };
  for (const td of ast.types) {
    if (
      td.definition.kind === "TypeReference" ||
      td.definition.kind === "ArrayDefinition"
    ) {
      const ref =
        td.definition.kind === "TypeReference" ? td.definition : undefined;
      if (ref) check(ref, td.defaultValue, `TYPE ${td.name}`, td.sourceSpan);
      else if (td.definition.kind === "ArrayDefinition" && td.defaultValue) {
        const hit = elements(td.definition.elementType, td.defaultValue, 0);
        if (hit) {
          seen.add(td.defaultValue);
          report(
            `TYPE ${td.name}: ${hit} is an overlapped structure (STRUCT OVERLAP), which cannot be initialized explicitly (IEC 61131-3 6.4.4.7.2)`,
            td.sourceSpan,
          );
        }
      }
    }
  }
  walkAST(ast, (node) => {
    if (node.kind !== "VarDeclaration") return;
    const d = node as VarDeclaration;
    if (d.initialValue && !typeDefaults.has(d.initialValue))
      check(d.type, d.initialValue, name(d), d.sourceSpan);
  });
  return errors;
}
