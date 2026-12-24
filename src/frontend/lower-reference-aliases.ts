// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/**
 * A TYPE that is a REFERENCE TO, or a POINTER TO an array written in place, stands for what it names wherever it is
 * used (`TYPE RI : REFERENCE TO INT; END_TYPE`, CODESYS "Data Type: Alias"): its uses become that type before the
 * analysis, which then knows them for references.
 */
import type { CompilationUnit, ReferenceKind, TypeReference } from "./ast.js";

const levels = (t: TypeReference): ReferenceKind[] =>
  t.referenceChain ?? (t.referenceKind === "none" ? [] : [t.referenceKind]);

export function lowerReferenceAliases(unit: CompilationUnit): void {
  const aliases = new Map<string, TypeReference>();
  for (const t of unit.types) {
    const d = t.definition;
    if (
      d.kind === "TypeReference" &&
      (levels(d).includes("reference_to") ||
        (levels(d).length > 0 && d.arrayDimensions))
    )
      aliases.set(t.name.toUpperCase(), d);
  }
  if (!aliases.size) return;
  const expand = (t: TypeReference, depth = 0): void => {
    const d = aliases.get(t.name.toUpperCase());
    if (!d || d === t || t.arrayDimensions || depth > 32) return;
    const chain = [...levels(t), ...levels(d)];
    const { sourceSpan, ...rest } = d;
    void sourceSpan;
    Object.assign(t, rest, {
      isReference: true,
      referenceKind: chain[0]!,
      ...(chain.length > 1 ? { referenceChain: chain } : {}),
    });
    expand(t, depth + 1);
  };
  const seen = new Set<object>();
  const walk = (n: unknown): void => {
    if (typeof n !== "object" || n === null || seen.has(n)) return;
    seen.add(n);
    for (const x of Object.values(n)) walk(x);
    if ((n as { kind?: string }).kind === "TypeReference")
      expand(n as TypeReference);
  };
  walk(unit);
}
