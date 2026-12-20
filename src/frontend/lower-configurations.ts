// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/**
 * Configurations and resources (IEC 61131-3 6.8.1, Table 62), lowered once
 * after parsing.
 *
 * A configuration declares either RESOURCEs or the tasks and programs of its
 * one resource directly (Config_Decl: `Single_Resource_Decl | Resource_Decl +`;
 * 6.8.1 NOTE 1: "The RESOURCE...ON...END_RESOURCE construction is not required
 * in a configuration with a single resource"), never both.
 *
 * A resource's VAR_GLOBAL (Table 62 4, 12a) is moved to its configuration's
 * globals. IEC 61131-3 limits its scope to the resource ("The scope of a
 * VAR_GLOBAL declaration shall be limited to the configuration or resource in
 * which it is declared"); here all resources of a configuration share one name
 * space, so the same name declared in two of them, or in one and in the
 * configuration, is refused (declared twice). Each program then binds its
 * VAR_EXTERNALs once, whichever resource runs it.
 *
 * A resource's VAR_EXTERNAL (Table 62 13a 13b) names a global of its
 * configuration and is checked against it as any VAR_EXTERNAL is (analyzer);
 * a resource holds no other sections.
 */

import type { CompilationUnit, VarBlock } from "./ast.js";
import type { CompileError, SourceSpan } from "../types.js";

export function lowerConfigurations(ast: CompilationUnit): CompileError[] {
  const errors: CompileError[] = [];
  const fail = (span: SourceSpan, message: string): void => {
    errors.push({
      message,
      line: span.startLine,
      column: span.startCol,
      severity: "error",
      ...(span.file ? { file: span.file } : {}),
    });
  };

  for (const config of ast.configurations) {
    const implicit = config.resources.find((r) => r.implicit);
    if (implicit && config.resources.length > 1) {
      fail(
        implicit.sourceSpan,
        `CONFIGURATION '${config.name}' declares TASKs or PROGRAMs outside its RESOURCEs: a configuration has ` +
          `either RESOURCEs or the tasks and programs of its one resource (IEC 61131-3 6.8.1, Config_Decl)`,
      );
    }
    // one name, one global, in the configuration and all its resources; a
    // name declared again is reported here and left out, so that no later
    // check reports it once more
    const where = new Map<string, string>();
    const dropped = new Map<VarBlock["declarations"][number], number[]>();
    const declare = (blocks: readonly VarBlock[], owner: string): void => {
      for (const block of blocks) {
        if (block.blockType !== "VAR_GLOBAL") continue;
        for (const decl of block.declarations) {
          if (decl.anonymousAt) continue;
          for (const [i, upper] of decl.names.entries()) {
            const name = decl.declaredNames?.[i] ?? upper;
            const first = where.get(upper.toUpperCase());
            if (first === undefined) {
              where.set(upper.toUpperCase(), owner);
              continue;
            }
            dropped.set(decl, [...(dropped.get(decl) ?? []), i]);
            fail(
              decl.sourceSpan,
              first === owner
                ? `The global variable '${name}' is declared twice in ${owner}`
                : `The global variable '${name}' is declared in ${first} and in ${owner}: the resources of a ` +
                    `configuration share one name space for their globals here (IEC 61131-3 6.8.1 lets each ` +
                    `resource have its own); give one of them another name`,
            );
          }
        }
      }
    };
    declare(config.varBlocks, `CONFIGURATION '${config.name}'`);
    for (const resource of config.resources)
      declare(resource.varBlocks, `RESOURCE '${resource.name}'`);
    for (const [decl, indices] of dropped) {
      const keep = (_: unknown, i: number): boolean => !indices.includes(i);
      decl.names = decl.names.filter(keep);
      if (decl.declaredNames)
        decl.declaredNames = decl.declaredNames.filter(keep);
    }
    for (const block of [
      ...config.varBlocks,
      ...config.resources.flatMap((r) => r.varBlocks),
    ])
      block.declarations = block.declarations.filter(
        (d) => d.anonymousAt || d.names.length > 0,
      );

    for (const resource of config.resources) {
      const moved: VarBlock[] = [];
      const kept: VarBlock[] = [];
      for (const block of resource.varBlocks) {
        if (block.blockType === "VAR_GLOBAL") moved.push(block);
        else if (block.blockType === "VAR_EXTERNAL") kept.push(block);
        else
          fail(
            block.sourceSpan,
            `RESOURCE '${resource.name}' has a ${block.blockType} section: a resource declares VAR_GLOBAL and ` +
              `VAR_EXTERNAL only (IEC 61131-3 Table 62, 4, 12a, 13a, 13b)`,
          );
      }
      config.varBlocks.push(...moved);
      resource.varBlocks = kept;
    }
  }
  return errors;
}
