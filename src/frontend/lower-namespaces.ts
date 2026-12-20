// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 Autonomy / OpenPLC Project
/**
 * Namespaces (IEC 61131-3 6.9), lowered once after parsing: every language
 * element declared in a namespace gets one name of its own, its namespace's
 * path and its name joined by `__` (`COM.Open` is `COM__OPEN`; an identifier
 * cannot hold two underscores in a row, 6.1.2, so no declared name is one),
 * and every reference to it is rewritten to that name. Everything after this
 * pass sees a program without namespaces. `declaredName` keeps the qualified
 * name as written (`COM.Open`), for messages and display.
 *
 * Lookup of a name as written, from a POU in namespace N (6.9.1, 6.9.3,
 * 6.9.4): the POU's own variables; then N, the namespace that encloses N and
 * so on out to the global namespace, the first that holds the name (a
 * qualified name `A.B.X` starts at a namespace `A` found that way); then the
 * namespaces the USING directives in scope name, their own members only
 * (not those of namespaces nested in them), and two of them holding the name
 * is an error. A member of a namespace declared INTERNAL is reachable only
 * from within the namespace one level above it (Table 64, 1b).
 *
 * A namespace may also hold VAR_GLOBAL, an extension that gives CODESYS's
 * library global variable lists their qualified names
 * (`COM.CAA_Parameter_Constants.udiPort`).
 */

import type {
  CompilationUnit,
  FunctionBlockDeclaration,
  MethodDeclaration,
  NamespaceScoped,
  VarBlock,
} from "./ast.js";
import type { CompileError, SourceSpan } from "../types.js";

/** The separator of a lowered name's parts. */
export const NAMESPACE_SEPARATOR = "__";

type MemberKind = "pou" | "type" | "variable";

interface Member {
  kind: MemberKind;
  /** The lowered name. */
  name: string;
  /** The qualified name as written, for messages. */
  written: string;
  internalTo?: string[];
}

interface NamespaceNode {
  path: string[];
  members: Map<string, Member>;
  children: Map<string, NamespaceNode>;
}

interface Scope {
  ns: string[];
  usings: string[][];
  /** The POU's own variables, folded. */
  locals: Set<string>;
  span: SourceSpan;
}

const fold = (s: string): string => s.toUpperCase();

/** Lower the unit's namespaces; the errors are names that do not resolve or resolve twice, and INTERNAL members used from outside. */
export function lowerNamespaces(unit: CompilationUnit): CompileError[] {
  const scoped: NamespaceScoped[] = [
    ...unit.programs,
    ...unit.functions,
    ...unit.functionBlocks,
    ...unit.interfaces,
    ...unit.types,
    ...unit.globalVarBlocks,
    ...unit.functionBlocks.flatMap((fb) => fb.methods),
  ];
  if (!scoped.some((d) => d.namespace || d.usings)) return [];

  const errors: CompileError[] = [];
  const reported = new Set<string>();
  const fail = (span: SourceSpan, message: string): void => {
    const key = `${span.file ?? ""}:${span.startLine}:${span.startCol}:${message}`;
    if (reported.has(key)) return;
    reported.add(key);
    errors.push({
      message,
      line: span.startLine,
      column: span.startCol,
      severity: "error",
      ...(span.file ? { file: span.file } : {}),
    });
  };

  // The namespace tree and its members.
  const root: NamespaceNode = {
    path: [],
    members: new Map(),
    children: new Map(),
  };
  const nodeAt = (
    path: string[],
    create: boolean,
  ): NamespaceNode | undefined => {
    let node = root;
    for (const part of path) {
      let next = node.children.get(fold(part));
      if (!next) {
        if (!create) return undefined;
        next = {
          path: [...node.path, fold(part)],
          members: new Map(),
          children: new Map(),
        };
        node.children.set(fold(part), next);
      }
      node = next;
    }
    return node;
  };
  const lowered = (path: string[], name: string): string =>
    [...path, name].map(fold).join(NAMESPACE_SEPARATOR);
  const declare = (
    decl: NamespaceScoped & {
      name: string;
      declaredName?: string;
      sourceSpan: SourceSpan;
    },
    kind: MemberKind,
  ): void => {
    if (!decl.namespace) return;
    const node = nodeAt(decl.namespace, true)!;
    const key = fold(decl.name);
    const written = [...decl.namespace, decl.declaredName ?? decl.name].join(
      ".",
    );
    if (node.members.has(key)) {
      fail(decl.sourceSpan, `'${written}' is declared twice`);
      return;
    }
    const member: Member = {
      kind,
      name: lowered(decl.namespace, decl.name),
      written,
    };
    if (decl.internalTo) member.internalTo = decl.internalTo;
    node.members.set(key, member);
    decl.name = member.name;
    decl.declaredName = written;
  };
  for (const p of unit.programs) declare(p, "pou");
  for (const f of unit.functions) declare(f, "pou");
  for (const fb of unit.functionBlocks) declare(fb, "pou");
  for (const i of unit.interfaces) declare(i, "pou");
  for (const t of unit.types) declare(t, "type");
  for (const vb of unit.globalVarBlocks) {
    if (!vb.namespace) continue;
    for (const v of vb.declarations) {
      v.names = v.names.map((n, i) => {
        const spelled = v.declaredNames?.[i] ?? n;
        const pseudo = {
          name: n,
          declaredName: spelled,
          sourceSpan: v.sourceSpan,
          namespace: vb.namespace!,
          ...(vb.internalTo ? { internalTo: vb.internalTo } : {}),
        };
        declare(pseudo, "variable");
        if (v.declaredNames) v.declaredNames[i] = pseudo.declaredName;
        return pseudo.name;
      });
    }
  }

  // Global (non-namespace) variables and POUs: at the global step a name that is one of them is left alone.
  const globals = new Set<string>();
  for (const vb of unit.globalVarBlocks) {
    if (vb.namespace) continue;
    for (const v of vb.declarations)
      for (const n of v.names) globals.add(fold(n));
  }
  for (const d of [
    ...unit.programs,
    ...unit.functions,
    ...unit.functionBlocks,
    ...unit.interfaces,
    ...unit.types,
  ]) {
    if (!d.namespace) globals.add(fold(d.name));
  }

  const usingNodes = (scope: Scope): NamespaceNode[] => {
    const found: NamespaceNode[] = [];
    for (const u of scope.usings) {
      // Fully qualified (6.9.4); else relative to the enclosing namespaces.
      let node = nodeAt(u, false);
      for (let depth = scope.ns.length; !node && depth > 0; depth--) {
        node = nodeAt([...scope.ns.slice(0, depth), ...u], false);
      }
      if (!node) {
        fail(scope.span, `USING ${u.join(".")}: no such namespace`);
        continue;
      }
      if (!found.includes(node)) found.push(node);
    }
    return found;
  };

  const startsWith = (path: string[], prefix: string[]): boolean =>
    prefix.length <= path.length &&
    prefix.every((p, i) => fold(p) === fold(path[i]!));

  /**
   * Resolve a name as written (its parts): the member and how many parts it
   * takes, or undefined for a name this pass leaves alone.
   */
  const resolve = (
    parts: string[],
    scope: Scope,
    span: SourceSpan,
    want?: MemberKind[],
  ): { member: Member; used: number } | undefined => {
    const first = fold(parts[0]!);
    if (scope.locals.has(first)) return undefined;
    const check = (m: Member, used: number) => {
      if (want && !want.includes(m.kind)) return undefined;
      if (m.internalTo && !startsWith(scope.ns, m.internalTo)) {
        fail(span, `'${m.written}' is INTERNAL to its namespace`);
      }
      return { member: m, used };
    };
    const walk = (
      start: NamespaceNode,
    ): { member: Member; used: number } | undefined => {
      let node = start;
      for (let i = 0; i < parts.length; i++) {
        const key = fold(parts[i]!);
        const m = node.members.get(key);
        if (m) return check(m, i + 1);
        const child = node.children.get(key);
        if (!child) return undefined;
        node = child;
      }
      return undefined;
    };
    // The enclosing namespaces, innermost first; then USING; then global.
    for (let depth = scope.ns.length; depth > 0; depth--) {
      const node = nodeAt(scope.ns.slice(0, depth), false);
      const r = node && walk(node);
      if (r) return r;
    }
    const viaUsing = usingNodes(scope)
      .map((n) => n.members.get(first))
      .filter(
        (m): m is Member => m !== undefined && (!want || want.includes(m.kind)),
      );
    if (viaUsing.length > 1) {
      fail(
        span,
        `'${parts[0]}' is in more than one namespace in USING: ${viaUsing.map((m) => m.written).join(", ")}`,
      );
    }
    if (viaUsing[0]) return check(viaUsing[0], 1);
    if (globals.has(first)) return undefined;
    return walk(root);
  };

  /** A type name as written (`COM.PARAMETER`, `PARAMETER` inside COM): its lowered name. */
  const typeName = (name: string, scope: Scope, span: SourceSpan): string => {
    const parts = name.split(".");
    const r = resolve(parts, { ...scope, locals: new Set() }, span, [
      "type",
      "pou",
    ]);
    if (!r) {
      if (
        parts.length > 1 &&
        fold(parts[0]!) !== "__SYSTEM" &&
        nodeAt([parts[0]!], false)
      ) {
        fail(span, `'${name}' is not declared`);
      }
      return name;
    }
    if (r.used !== parts.length) {
      fail(
        span,
        `'${name}': '${r.member.written}' has no member '${parts[r.used]}'`,
      );
    }
    return r.member.name;
  };

  type Obj = Record<string, unknown> & {
    kind?: string;
    sourceSpan?: SourceSpan;
  };

  /** Rewrite the names in an expression or statement tree; returns the node to put in its place. */
  const rewrite = (node: unknown, scope: Scope): unknown => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) node[i] = rewrite(node[i], scope);
      return node;
    }
    if (!node || typeof node !== "object") return node;
    const o = node as Obj;
    const span = o.sourceSpan ?? scope.span;
    switch (o.kind) {
      case "TypeReference": {
        o.name = typeName(o.name as string, scope, span);
        if (typeof o.elementTypeName === "string") {
          const written = o.elementTypeName;
          const qualified = typeName(written, scope, span);
          o.elementTypeName = qualified;
          // An inline array is named after its element type (`__INLINE_ARRAY_<T>`), which the type checker reads
          // back: it names the qualified type too.
          const inline = "__INLINE_ARRAY_";
          if (
            typeof o.name === "string" &&
            o.name.toUpperCase() === inline + written.toUpperCase()
          ) {
            o.name = inline + qualified;
          }
        }
        break;
      }
      case "VariableExpression": {
        const chain =
          (o.accessChain as { kind: string; name?: string }[] | undefined) ??
          [];
        const lead: string[] = [];
        for (const step of chain) {
          if (step.kind !== "field") break;
          lead.push(step.name!);
        }
        // `E#v` names a data type, whatever variable shares its name (IEC
        // 61131-3 6.4.4.2): only a type answers, and no variable hides it.
        const r = o.typedLiteral
          ? resolve([o.name as string], { ...scope, locals: new Set() }, span, [
              "type",
            ])
          : resolve([o.name as string, ...lead], scope, span);
        const head = fold(o.name as string);
        if (
          !r &&
          lead.length > 0 &&
          !scope.locals.has(head) &&
          !globals.has(head) &&
          root.children.has(head)
        ) {
          fail(span, `'${[o.name, ...lead].join(".")}' is not declared`);
        }
        if (r) {
          o.name = r.member.name;
          const drop = r.used - 1;
          if (drop > 0) {
            o.accessChain = chain.slice(drop);
            o.fieldAccess = (o.fieldAccess as string[]).slice(drop);
          }
        }
        break;
      }
      case "FunctionCallExpression": {
        const name = o.functionName as string;
        const parts = name.split(".");
        const r = resolve(parts, scope, span);
        if (r && r.used === parts.length) o.functionName = r.member.name;
        else if (!r && parts.length === 1) {
          // A conversion naming a type of a namespace in scope (CODESYS):
          // TO_<E>, <E>_TO_<T>, <T>_TO_<E>, written inside the namespace or
          // under USING. Each _TO_ in the name is tried as the split.
          const asType = (t: string): string | undefined => {
            const m = resolve([t], { ...scope, locals: new Set() }, span, [
              "type",
            ]);
            return m && m.used === 1 ? m.member.name : undefined;
          };
          const upper = name.toUpperCase();
          if (upper.startsWith("TO_")) {
            const t = asType(name.slice(3));
            if (t) o.functionName = `TO_${t}`;
          } else {
            for (
              let i = upper.indexOf("_TO_");
              i > 0;
              i = upper.indexOf("_TO_", i + 1)
            ) {
              const from = name.slice(0, i),
                to = name.slice(i + 4);
              const f = asType(from),
                t = asType(to);
              if (f || t) {
                o.functionName = `${f ?? from}_TO_${t ?? to}`;
                break;
              }
            }
          }
        }
        const head = fold(parts[0]!);
        if (
          !r &&
          parts.length > 1 &&
          !scope.locals.has(head) &&
          !globals.has(head) &&
          root.children.has(head)
        ) {
          fail(span, `'${name}' is not declared`);
        }
        break;
      }
      case "MethodCallExpression": {
        // `NS.Fn(...)` parses as a method call on `NS`: a function in a namespace.
        const object = o.object as Obj;
        if (
          object.kind === "VariableExpression" &&
          !(object.accessChain as { kind: string }[] | undefined)?.some(
            (s) => s.kind !== "field",
          )
        ) {
          const parts = [
            object.name as string,
            ...((object.fieldAccess as string[]) ?? []),
            o.methodName as string,
          ];
          const r = resolve(parts, scope, span, ["pou", "variable"]);
          if (r && r.used === parts.length) {
            const call: Obj = {
              kind: "FunctionCallExpression",
              sourceSpan: span,
              functionName: r.member.name,
              arguments: rewrite(o.arguments, scope),
            };
            return call;
          }
          const head = fold(parts[0]!);
          if (
            !r &&
            !scope.locals.has(head) &&
            !globals.has(head) &&
            root.children.has(head)
          ) {
            fail(span, `'${parts.join(".")}' is not declared`);
          }
        }
        break;
      }
    }
    for (const key of Object.keys(o)) {
      if (key === "sourceSpan" || key === "inlineDefinition") continue;
      const v = o[key];
      if (v && typeof v === "object") o[key] = rewrite(v, scope);
    }
    return o;
  };

  const localsOf = (blocks: VarBlock[]): Set<string> => {
    const s = new Set<string>();
    for (const b of blocks)
      for (const v of b.declarations) for (const n of v.names) s.add(fold(n));
    return s;
  };
  const scopeOf = (
    d: NamespaceScoped & { sourceSpan: SourceSpan },
    locals: Set<string>,
    extraUsings: string[][] = [],
  ): Scope => ({
    ns: d.namespace ?? [],
    usings: [...(d.usings ?? []), ...extraUsings],
    locals,
    span: d.sourceSpan,
  });
  const single = (name: string, scope: Scope): string =>
    typeName(name, scope, scope.span);

  // Every USING names a namespace, used or not.
  for (const d of scoped) {
    const span = (d as { sourceSpan: SourceSpan }).sourceSpan;
    if (d.usings)
      usingNodes({
        ns: d.namespace ?? [],
        usings: d.usings,
        locals: new Set(),
        span,
      });
  }

  for (const p of [...unit.programs, ...unit.functions]) {
    const scope = scopeOf(p, localsOf(p.varBlocks));
    rewrite(p, scope);
  }
  for (const fb of unit.functionBlocks) {
    const locals = localsOf(fb.varBlocks);
    const scope = scopeOf(fb, locals);
    if (fb.extends) fb.extends = single(fb.extends, scope);
    if (fb.implements)
      fb.implements = fb.implements.map((n) => single(n, scope));
    const methods: MethodDeclaration[] = fb.methods;
    for (const m of methods) {
      const mLocals = new Set([
        ...locals,
        ...localsOf(m.varBlocks),
        fold(m.name),
      ]);
      rewrite(m, {
        ...scopeOf(fb, mLocals),
        usings: [...scope.usings, ...(m.usings ?? [])],
      });
      delete m.usings;
    }
    rewriteExcept(fb, scope, ["methods"]);
  }
  for (const i of unit.interfaces) {
    const scope = scopeOf(i, new Set());
    if (i.extends) i.extends = i.extends.map((n) => single(n, scope));
    rewrite(i, scope);
  }
  for (const t of unit.types) {
    const scope = scopeOf(t, new Set());
    if (t.extends) t.extends = single(t.extends, scope);
    rewrite(t.definition, scope);
    if (t.defaultValue)
      t.defaultValue = rewrite(t.defaultValue, scope) as typeof t.defaultValue;
  }
  for (const vb of unit.globalVarBlocks)
    rewrite(vb.declarations, scopeOf(vb, new Set()));
  for (const c of unit.configurations) {
    const scope = {
      ns: [],
      usings: [],
      locals: new Set<string>(),
      span: c.sourceSpan,
    };
    rewrite(c, scope);
    // a program's type by a qualified name (Prog_Type_Access)
    for (const r of c.resources)
      for (const pi of r.programInstances)
        if (pi.programType.includes("."))
          pi.programType = single(pi.programType, {
            ...scope,
            span: pi.sourceSpan,
          });
  }

  for (const d of scoped) {
    if (d.namespace !== undefined && d.namespace.length > 0)
      d.declaredIn = d.namespace;
    delete d.namespace;
    delete d.usings;
    delete d.internalTo;
  }
  return errors;

  function rewriteExcept(
    fb: FunctionBlockDeclaration,
    scope: Scope,
    skip: string[],
  ): void {
    const o = fb as unknown as Obj;
    for (const key of Object.keys(o)) {
      if (key === "sourceSpan" || skip.includes(key)) continue;
      const v = o[key];
      if (v && typeof v === "object") o[key] = rewrite(v, scope);
    }
  }
}
