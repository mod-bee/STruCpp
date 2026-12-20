// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Autonomy / OpenPLC Project
/**
 * Partly specified locations and VAR_CONFIG, as IEC 61131-3 has them:
 *
 *   FUNCTION_BLOCK Valve
 *     VAR open AT %Q* : BOOL; END_VAR        // Table 16 11, 6.5.5.4
 *   END_FUNCTION_BLOCK
 *   TYPE HW_COMP : STRUCT
 *     IN  AT %I* : BOOL;                     // Table 11 10, 6.4.4.8
 *     VAL AT %I* : DWORD;
 *   END_STRUCT; END_TYPE
 *   VAR_CONFIG                               // Table 62 11a 11b
 *     STATION_1.P1.V1.open AT %QX0.3 : BOOL;
 *   END_VAR
 *
 * - "an asterisk shall be used in place of the size prefix and the unsigned
 *   integer(s)": `%I*`, `%Q*`, `%M*` (Loc_Partly_Var);
 * - declared in the `VAR` of a program or a function block type
 *   (Loc_Partly_Var_Decl), or for a component of a structure; "Variables of
 *   this type shall not be used in a VAR_INPUT, VAR_IN_OUT, or VAR_TEMP
 *   section";
 * - VAR_CONFIG gives the location "for every instance of the containing type",
 *   through a path from a program instance (Config_Inst_Init). A variable
 *   nothing reaches through such a path (a global, a function's, a method's,
 *   VAR_STAT) could never be given one, so a type holding such a location is
 *   refused there too.
 *
 * The paths themselves name the program instances of the tasks, which the code
 * generator knows: it resolves them, places each variable and reports the
 * instances VAR_CONFIG leaves without a location (6.5.5.4: "It is an error if
 * any of the full specifications ... is missing").
 */

import type {
  CompilationUnit,
  FunctionBlockDeclaration,
  TypeDeclaration,
  TypeReference,
  VarBlock,
  VarDeclaration,
} from "../frontend/ast.js";
import type { SourceSpan } from "../types.js";

export interface PartlyLocatedError {
  message: string;
  span: SourceSpan;
}

const VARIABLE = "IEC 61131-3 6.5.5.4";
const COMPONENT = "IEC 61131-3 6.4.4.8";

export function checkPartlyLocated(
  ast: CompilationUnit,
  lookupType: (name: string) => TypeDeclaration | undefined,
  externalCodegen: boolean,
): PartlyLocatedError[] {
  const errors: PartlyLocatedError[] = [];
  const report = (message: string, span: SourceSpan): void => {
    errors.push({ message, span });
  };
  const declared = (d: VarDeclaration): string =>
    d.declaredNames?.join(", ") ?? d.names.join(", ");

  const blocks = new Map<string, FunctionBlockDeclaration>();
  for (const fb of [...ast.functionBlocks]) {
    blocks.set(fb.name.toUpperCase(), fb);
    if (fb.namespace)
      blocks.set([...fb.namespace, fb.name].join(".").toUpperCase(), fb);
  }

  // The types that hold a partly specified location, and where.
  const holds = new Map<string, string | undefined>();
  const typeHolds = (name: string): string | undefined => {
    const key = name.toUpperCase();
    if (holds.has(key)) return holds.get(key);
    holds.set(key, undefined); // a cycle holds nothing more
    let found: string | undefined;
    const fb = blocks.get(key);
    if (fb) {
      for (const b of fb.varBlocks) {
        if (
          b.isConstant ||
          (b.blockType !== "VAR" && b.blockType !== "VAR_OUTPUT")
        )
          continue;
        for (const d of b.declarations) {
          if (d.addressKind === "partly") found ??= d.names[0];
          else if (refHolds(d.type)) found ??= d.names[0];
        }
      }
    } else {
      const td = lookupType(name);
      const def = td?.definition;
      if (def?.kind === "StructDefinition") {
        for (const f of def.fields) {
          if (f.addressKind === "partly") found ??= f.names[0];
          else if (refHolds(f.type)) found ??= f.names[0];
        }
      } else if (def?.kind === "ArrayDefinition") {
        if (refHolds(def.elementType)) found = name;
      } else if (def?.kind === "TypeReference") {
        if (refHolds(def)) found = name;
      }
    }
    holds.set(key, found);
    return found;
  };
  const refHolds = (t: TypeReference): string | undefined => {
    if (t.referenceKind !== "none") return undefined;
    if (t.arrayDimensions && t.elementTypeName) {
      if (t.elementReferenceChain?.length) return undefined;
      return typeHolds(t.elementTypeName);
    }
    return typeHolds(t.name);
  };
  const typeText = (t: TypeReference): string =>
    t.arrayDimensions && t.elementTypeName
      ? `ARRAY OF ${t.elementTypeName}`
      : t.name;

  // ---- structure components (Table 11 10)
  for (const td of ast.types) {
    const def = td.definition;
    if (def.kind !== "StructDefinition") continue;
    for (const f of def.fields) {
      if (f.inheritedFrom !== undefined || f.addressKind !== "partly") continue;
      if (f.names.length > 1)
        report(
          `${declared(f)}: a partly specified location places one component; declare each on its own (${COMPONENT})`,
          f.sourceSpan,
        );
      if (!externalCodegen)
        report(
          `${declared(f)} AT ${f.address}: partly specified locations (${COMPONENT}) are not supported by the C++ code generator`,
          f.sourceSpan,
        );
      typeOfLocated(f, COMPONENT);
    }
  }

  // A located variable's type: an elementary type, an array, a structure or a
  // string (Var_Spec), not an instance or a reference.
  function typeOfLocated(d: VarDeclaration, iec: string): void {
    if (d.type.referenceKind !== "none") {
      report(
        `${declared(d)} AT ${d.address}: a reference or pointer has no location (${iec}, Var_Spec)`,
        d.sourceSpan,
      );
    } else if (blocks.has(d.type.name.toUpperCase())) {
      report(
        `${declared(d)} AT ${d.address}: a function block instance has no location (${iec}, Var_Spec); declare the variables of ${d.type.name} that need one AT ${d.address}`,
        d.sourceSpan,
      );
    }
  }

  // ---- variables of the POUs and globals
  type Owner =
    | { kind: "instance"; what: string } // a PROGRAM's or FUNCTION_BLOCK's own
    | { kind: "other"; what: string }; // a function, a method, a global
  const checkBlocks = (list: VarBlock[], owner: Owner): void => {
    for (const b of list) {
      for (const d of b.declarations) {
        if (d.addressKind === "partly") {
          const where = `${declared(d) || `AT ${d.address}`} AT ${d.address}`;
          if (d.names.length === 0) {
            report(
              `AT ${d.address} : ${d.type.name}: a partly specified location needs a variable to give it to (${VARIABLE}, Loc_Partly_Var)`,
              d.sourceSpan,
            );
          } else if (d.names.length > 1) {
            report(
              `${where}: a partly specified location places one variable; declare each on its own (${VARIABLE}, Loc_Partly_Var)`,
              d.sourceSpan,
            );
          }
          if (b.blockType === "VAR_INPUT" || b.blockType === "VAR_IN_OUT") {
            report(
              `${where}: a variable with a partly specified location "shall not be used in the VAR_INPUT and VAR_IN_OUT section" (${VARIABLE})`,
              d.sourceSpan,
            );
          } else if (b.blockType === "VAR_GLOBAL") {
            report(
              `${where}: a global variable is not part of an instance, so VAR_CONFIG cannot give it a place; declare it at its full address, such as ${d.address!.slice(0, 2)}X0.0 (${VARIABLE})`,
              d.sourceSpan,
            );
          } else if (owner.kind === "other" || b.blockType !== "VAR") {
            report(
              `${where}: a partly specified location is declared in the VAR of a PROGRAM or a FUNCTION_BLOCK, whose instances VAR_CONFIG reaches (${VARIABLE}, Loc_Partly_Var_Decl), not in ${b.blockType} of ${owner.what}`,
              d.sourceSpan,
            );
          } else if (b.isConstant) {
            report(
              `${where}: a constant has no location (${VARIABLE}, Loc_Partly_Var_Decl)`,
              d.sourceSpan,
            );
          } else if (!externalCodegen) {
            report(
              `${where}: partly specified locations (${VARIABLE}) are not supported by the C++ code generator`,
              d.sourceSpan,
            );
          }
          typeOfLocated(d, VARIABLE);
          continue;
        }
        const inner = refHolds(d.type);
        if (inner === undefined) continue;
        const isBlock = blocks.has(
          (d.type.arrayDimensions && d.type.elementTypeName
            ? d.type.elementTypeName
            : d.type.name
          ).toUpperCase(),
        );
        const subject = `${declared(d)} : ${typeText(d.type)}`;
        const why = `${typeText(d.type)} has ${inner} at a partly specified location (AT %I*, %Q*, %M*), which VAR_CONFIG gives each variable through its program instance`;
        if (
          b.blockType === "VAR_TEMP" ||
          b.blockType === "VAR_INPUT" ||
          (b.blockType === "VAR_IN_OUT" && !isBlock)
        ) {
          report(
            `${subject}: variables of a type with partly specified locations "shall not be used in a VAR_INPUT, VAR_IN_OUT, or VAR_TEMP section" (${COMPONENT}); ${why}`,
            d.sourceSpan,
          );
        } else if (
          b.blockType === "VAR_IN_OUT" ||
          b.blockType === "VAR_EXTERNAL"
        ) {
          // by reference: the instance's own locations travel with it
        } else if (
          owner.kind === "other" ||
          (b.blockType !== "VAR" && b.blockType !== "VAR_OUTPUT")
        ) {
          report(
            `${subject}: ${why}, and VAR_CONFIG reaches no variable in ${b.blockType} of ${owner.what} (${VARIABLE})`,
            d.sourceSpan,
          );
        }
      }
    }
  };

  for (const p of ast.programs)
    checkBlocks(p.varBlocks, { kind: "instance", what: `PROGRAM ${p.name}` });
  for (const fb of ast.functionBlocks) {
    checkBlocks(fb.varBlocks, {
      kind: "instance",
      what: `FUNCTION_BLOCK ${fb.name}`,
    });
    for (const m of fb.methods) {
      checkBlocks(m.varBlocks, {
        kind: "other",
        what: `METHOD ${fb.name}.${m.name}`,
      });
      const inner = m.returnType && refHolds(m.returnType);
      if (m.returnType && inner !== undefined)
        report(
          `METHOD ${fb.name}.${m.name} : ${typeText(m.returnType)}: ${typeText(m.returnType)} has ${inner} at a partly specified location, which VAR_CONFIG gives each variable through its program instance; a method's result has none (${VARIABLE})`,
          m.sourceSpan,
        );
    }
  }
  for (const f of ast.functions) {
    checkBlocks(f.varBlocks, { kind: "other", what: `FUNCTION ${f.name}` });
    const inner = refHolds(f.returnType);
    if (inner !== undefined)
      report(
        `FUNCTION ${f.name} : ${typeText(f.returnType)}: ${typeText(f.returnType)} has ${inner} at a partly specified location, which VAR_CONFIG gives each variable through its program instance; a function's result has none (${VARIABLE})`,
        f.sourceSpan,
      );
  }
  checkBlocks(ast.globalVarBlocks, {
    kind: "other",
    what: "a global variable list",
  });
  for (const c of ast.configurations)
    checkBlocks(c.varBlocks, {
      kind: "other",
      what: `CONFIGURATION ${c.name}`,
    });

  // ---- VAR_CONFIG entries: a full address, if any
  const configs = [
    ...(ast.varConfigBlocks ?? []),
    ...ast.configurations.flatMap((c) => c.varConfigBlocks ?? []),
  ];
  for (const block of configs) {
    if (!externalCodegen)
      report(
        `VAR_CONFIG (IEC 61131-3 6.8.1, Table 62 11) is not supported by the C++ code generator`,
        block.sourceSpan,
      );
    for (const e of block.entries) {
      const d = e.declaration;
      if (d.address !== undefined && d.addressKind !== "direct")
        report(
          `AT ${d.address}: VAR_CONFIG gives a variable its full address, such as %IX1.0 or %QB25 (IEC 61131-3 6.8.1, Config_Inst_Init)`,
          d.addressSpan ?? d.sourceSpan,
        );
    }
  }
  return errors;
}
