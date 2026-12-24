// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/**
 * Global variable lists with names (CODESYS "Operator: Namespace for Global
 * Variable Lists"): `GVL.x` is the `x` of the list `GVL`, "possible to use
 * variables with the same name in different global variable lists". The host
 * says which source is which list (CompileOptions.globalLists).
 *
 * `GVL.x` becomes `x`; where a POU that names it so has an `x` of its own, the
 * global's name becomes `GVL__X`. Where another list has an `x` too, each is
 * `LIST__X`, found in the controller as `LIST.x`, and the bare name is an error ("declared in several global variable lists without referencing the
 * prepended list name"), as is that of a list with `{attribute
 * 'qualified_only'}`. A variable of the POU hides a list of its name.
 */

import type { CompileError, SourceSpan } from "../types.js";
import type {
  CompilationUnit,
  FunctionBlockDeclaration,
  VarBlock,
} from "./ast.js";
import { hasAttribute } from "./ast.js";

interface Global {
  list?: string;
  /** Its name from here on. */
  name: string;
  /** A POU with a variable of this name uses it, as `GVL.x`. */
  hidden?: true;
  qualifiedOnly: boolean;
}

const fold = (s: string): string => s.toUpperCase();
const namesOf = (blocks: readonly VarBlock[]): string[] =>
  blocks.flatMap((b) => b.declarations.flatMap((d) => d.names.map(fold)));

export function lowerGlobalLists(
  unit: CompilationUnit,
  lists: Record<string, string>,
): CompileError[] {
  const errors: CompileError[] = [];
  const fail = (span: SourceSpan, message: string): void => {
    if (!rewriting) return;
    errors.push({
      message,
      line: span.startLine,
      column: span.startCol,
      severity: "error",
      ...(span.file ? { file: span.file } : {}),
    });
  };

  const listOf = (b: VarBlock): string | undefined =>
    b.namespace === undefined ? lists[b.sourceSpan.file] : undefined;
  const byName = new Map<string, Global[]>();
  const byList = new Map<string, Map<string, Global>>();
  for (const list of Object.values(lists)) byList.set(fold(list), new Map());
  const blocks = [
    ...unit.globalVarBlocks,
    ...unit.configurations.flatMap((c) =>
      c.varBlocks.filter((b) => b.blockType === "VAR_GLOBAL"),
    ),
  ];
  for (const b of blocks) {
    if (b.namespace !== undefined) continue;
    const list = listOf(b);
    for (const name of namesOf([b])) {
      const g: Global = {
        name,
        qualifiedOnly: list !== undefined && hasAttribute(b, "qualified_only"),
        ...(list !== undefined && { list }),
      };
      byName.set(name, [...(byName.get(name) ?? []), g]);
      if (list !== undefined) byList.get(fold(list))!.set(name, g);
    }
  }
  const inSeveral = (name: string): boolean =>
    new Set(byName.get(name)?.map((g) => fold(g.list ?? ""))).size > 1;
  /** The variable a path names, and how many of its parts that takes. */
  const resolve = (
    path: string[],
    locals: ReadonlySet<string>,
    own: string | undefined,
    span: SourceSpan,
  ): { name: string; used: number } | undefined => {
    const first = fold(path[0]!);
    if (locals.has(first)) return undefined;
    const list = byList.get(first);
    if (list !== undefined && path.length > 1) {
      const g = list.get(fold(path[1]!));
      if (g && locals.has(fold(path[1]!))) g.hidden = true;
      if (g) return { name: g.name, used: 2 };
      if (!byName.has(first) && !others.has(first)) {
        fail(
          span,
          `'${path[1]}' is not a variable of the global variable list '${path[0]}'`,
        );
        return undefined;
      }
    }
    const found = byName.get(first);
    if (!found) return undefined;
    // within a list its own variables need no name before them
    const mine = own && byList.get(fold(own))?.get(first);
    if (mine) return { name: mine.name, used: 1 };
    const named = found.filter((g) => g.list !== undefined);
    const shown = named.map((g) => `${g.list}.${path[0]}`).join(" or ");
    if (inSeveral(first))
      fail(
        span,
        `'${path[0]}' is declared in several global variable lists: write ${shown}`,
      );
    else if (found[0]!.qualifiedOnly)
      fail(
        span,
        `'${path[0]}' is of a global variable list with {attribute 'qualified_only'}: write ${shown}`,
      );
    else return { name: found[0]!.name, used: 1 };
    return undefined;
  };
  // what else a path may begin with: a type (`E.v`) or a program (`Prg.x`)
  const others = new Set(
    [...unit.types, ...unit.programs].map((d) => fold(d.name)),
  );

  type Node = Record<string, unknown> & { kind?: string };
  const lower = (
    node: unknown,
    locals: ReadonlySet<string>,
    own?: string,
  ): void => {
    if (Array.isArray(node) || node instanceof Map) {
      for (const n of node.values()) lower(n, locals, own);
      return;
    }
    if (typeof node !== "object" || node === null) return;
    const o = node as Node;
    const span = o.sourceSpan as SourceSpan;
    if (o.kind === "VariableExpression" && o.typedLiteral === undefined) {
      const chain = o.accessChain as
        | { kind: string; name?: string }[]
        | undefined;
      const fields = o.fieldAccess as string[];
      const next =
        chain !== undefined
          ? chain[0]?.kind === "field"
            ? chain[0].name
            : undefined
          : (o.subscripts as unknown[]).length === 0
            ? fields[0]
            : undefined;
      const r = resolve(
        [o.name as string, ...(next !== undefined ? [next] : [])],
        locals,
        own,
        span,
      );
      if (r && rewriting) {
        o.name = r.name;
        if (r.used === 2) {
          o.fieldAccess = fields.slice(1);
          if (chain) o.accessChain = chain.slice(1);
        }
      }
    } else if (o.kind === "FunctionCallExpression") {
      const path = (o.functionName as string).split(".");
      if (path.length > 1 || byName.has(fold(path[0]!))) {
        const r = resolve(path, locals, own, span);
        if (r && rewriting)
          o.functionName = [r.name, ...path.slice(r.used)].join(".");
      }
    } else if (o.kind === "MethodCallExpression") {
      // `GVL.fb1(...)` parses as a method of `GVL`
      const object = o.object as Node;
      const name = object.name as string;
      if (
        object.kind === "VariableExpression" &&
        (object.fieldAccess as string[]).length === 0 &&
        ((object.accessChain as unknown[] | undefined)?.length ?? 0) === 0 &&
        byList.has(fold(name)) &&
        !locals.has(fold(name))
      ) {
        const r = resolve([name, o.methodName as string], locals, own, span);
        if (r?.used === 2 && rewriting) {
          o.kind = "FunctionCallExpression";
          o.functionName = r.name;
          delete o.object;
          delete o.methodName;
        }
      }
    } else if (o.kind === "ForStatement") {
      const r = resolve([o.controlVariable as string], locals, own, span);
      if (r && rewriting) o.controlVariable = r.name;
    }
    for (const [key, v] of Object.entries(o))
      if (key !== "sourceSpan") lower(v, locals, own);
  };

  const fbs = new Map(unit.functionBlocks.map((f) => [fold(f.name), f]));
  const lineage = (
    fb: FunctionBlockDeclaration,
  ): FunctionBlockDeclaration[] => {
    const out: FunctionBlockDeclaration[] = [];
    let at: FunctionBlockDeclaration | undefined = fb;
    while (at && !out.includes(at)) {
      out.push(at);
      at = at.extends ? fbs.get(fold(at.extends)) : undefined;
    }
    return out;
  };

  // first where a global needs another name, then each use of it
  let rewriting = false;
  eachPou();
  const renamed = new Set<string>();
  for (const b of unit.globalVarBlocks) {
    const list = listOf(b);
    if (list === undefined) continue;
    const globals = byList.get(fold(list))!;
    for (const d of b.declarations) {
      if (
        !d.names.some((n) => inSeveral(fold(n)) || globals.get(fold(n))?.hidden)
      )
        continue;
      const written = d.names.map((n, i) => d.declaredNames?.[i] ?? n);
      d.declaredNames = d.names.map((n, i) =>
        inSeveral(fold(n)) ? `${list}.${written[i]}` : written[i]!,
      );
      d.names = d.names.map((n) => {
        const g = globals.get(fold(n))!;
        g.name = `${fold(list)}__${fold(n)}`;
        renamed.add(fold(n));
        return g.name;
      });
      // its path in the controller is its declared name
      d.ofMethod = true;
    }
  }
  // a VAR_EXTERNAL names the global itself: one with another name goes, and
  // its uses are of the global
  if (renamed.size > 0)
    for (const pou of [
      ...unit.programs,
      ...unit.functions,
      ...unit.functionBlocks,
      ...unit.functionBlocks.flatMap((f) => f.methods),
    ])
      for (const b of pou.varBlocks)
        if (b.blockType === "VAR_EXTERNAL")
          b.declarations = b.declarations.filter(
            (d) => !d.names.some((n) => renamed.has(fold(n))),
          );
  rewriting = true;
  eachPou();
  return errors;

  function eachPou(): void {
    for (const p of [...unit.programs, ...unit.functions])
      lower(p, new Set([...namesOf(p.varBlocks), fold(p.name)]));
    for (const fb of unit.functionBlocks) {
      const chain = lineage(fb);
      const own = new Set([
        ...chain.flatMap((f) => [
          ...namesOf(f.varBlocks),
          ...[...f.methods, ...f.properties].map((m) => fold(m.name)),
        ]),
        ...["THIS", "SUPER"],
      ]);
      const { methods, ...rest } = fb;
      lower(Object.values(rest), own);
      for (const m of methods)
        lower(m, new Set([...own, ...namesOf(m.varBlocks)]));
    }
    for (const t of unit.types) lower(t, new Set());
    for (const b of blocks) lower(b.declarations, new Set(), listOf(b));
    for (const c of unit.configurations) lower(c.resources, new Set());
  }
}
