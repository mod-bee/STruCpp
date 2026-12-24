/**
 * Which blocks an interface variable or a reference to a block can name, over the whole program and without regard to
 * order: each such variable collects the block types of the instances ever given to it. The recursion check needs it: a
 * block that asks its part for an interface it implements itself does not call itself, unless one of its own type can
 * be the part.
 *
 * A variable is one for all instances of its block or structure, and for all calls of its function; a method's
 * parameters are one for all methods of that name, since a call may run any of them. Whatever is not followed here
 * (address arithmetic, an address of the variable itself, C++ code) makes the variable name any block of its type. A
 * structure overwritten through a pointer to another type (MEMCPY from bytes) is not seen.
 */
import { walkAST } from "../../ast-utils.js";
import type {
  ASTNode,
  Argument,
  Attribute,
  CompilationUnit,
  Expression,
  FunctionBlockDeclaration,
  FunctionCallExpression,
  FunctionDeclaration,
  InterfaceDeclaration,
  MethodCallExpression,
  MethodDeclaration,
  ProgramDeclaration,
  PropertyDeclaration,
  Statement,
  TypeDeclaration,
  TypeReference,
  VarBlock,
  VarDeclaration,
  VariableExpression,
} from "../../frontend/ast.js";
import { FB_INIT, ownMethod } from "../../semantic/fb-lifecycle.js";
import type { T } from "./writer.js";

/** What the writer knows of the program. */
export interface Program {
  ast: CompilationUnit;
  functions: Map<string, FunctionDeclaration>;
  fbs: Map<string, FunctionBlockDeclaration>;
  programs: Map<string, ProgramDeclaration>;
  ifaces: Map<string, InterfaceDeclaration>;
  types: Map<string, TypeDeclaration>;
  globals: VarBlock[];
  resolve(r: TypeReference): T;
  /** A block and those it extends. */
  chain(fb: string): FunctionBlockDeclaration[];
  /** The blocks an instance named as `target` (a block or an interface) may be. */
  candidates(target: string): string[];
  methodOf(type: string, m: string): { decl: MethodDeclaration } | undefined;
  propOf(type: string, p: string): { decl: PropertyDeclaration } | undefined;
}

/** `=B` an instance of B itself, `*` any block, else the variable whose instances it names. */
type Source = string;
const ANY: Source = "*";

interface Variable {
  t: T;
  key: string;
  /** A VAR_IN_OUT: its instance is the caller's, of a derived block too. */
  inout?: boolean;
}
interface Body {
  fb?: string;
  vars: Map<string, Variable>;
}
/** A place: its type, its variable (none: not followed), and of a block reached through a reference, the instances. */
interface Place {
  t: T;
  key?: string | undefined;
  inst?: Source[];
}
interface Param extends Variable {
  name: string;
  dir: "in" | "out" | "inout";
}

const DIRS: Record<string, Param["dir"]> = {
  VAR_INPUT: "in",
  VAR_OUTPUT: "out",
  VAR_IN_OUT: "inout",
};
/** Functions that keep no argument's address and give none back. */
const READS = new Set(["__ISVALIDREF", "SIZEOF", "SEL", "MUX", "MOVE"]);

const elementOf = (t: T): T =>
  t.k === "array" || t.k === "open" ? elementOf(t.of) : t;
const tracked = (t: T): boolean => {
  const e = elementOf(t);
  return e.k === "iface" || (e.k === "ref" && e.to.k === "fb");
};

export class Instances {
  private bodies = new Map<string, Body>();
  private given = new Map<string, Set<Source>>();
  private sets = new Map<string, Set<string>>();
  private unknown = false;

  constructor(private p: Program) {
    this.collect();
    this.solve();
  }

  /** The block types `e`, an expression of the body `sym`, can name; undefined: any its type allows. */
  of(sym: string, e: Expression): Set<string> | undefined {
    const b = this.bodies.get(sym);
    if (!b || this.unknown) return undefined;
    const out = new Set<string>();
    for (const s of this.sources(e, b)) {
      if (s.startsWith("=")) out.add(s.slice(1));
      else
        for (const n of s === ANY ? [ANY] : (this.sets.get(s) ?? []))
          out.add(n);
    }
    return out.has(ANY) ? undefined : out;
  }

  // ------------------------------------------------------------------------------------------------- variables

  private typeOf(r: TypeReference): T | undefined {
    try {
      return this.p.resolve(r);
    } catch {
      return undefined; // a type the writer has no form for: it says so where it writes it
    }
  }
  private declared(
    blocks: VarBlock[],
    key: (n: string, b: VarBlock) => string,
    vars = new Map<string, Variable>(),
  ): Map<string, Variable> {
    for (const b of blocks)
      for (const d of b.declarations)
        for (const written of d.names) {
          const n = written.toUpperCase(),
            t = this.typeOf(d.type);
          if (t)
            vars.set(n, {
              t,
              key: b.blockType === "VAR_EXTERNAL" ? `@.${n}` : key(n, b),
              inout: b.blockType === "VAR_IN_OUT",
            });
        }
    return vars;
  }
  private params(blocks: VarBlock[], key: (n: string) => string): Param[] {
    return blocks.flatMap((b) => {
      const dir = DIRS[b.blockType];
      if (!dir) return [];
      return b.declarations.flatMap((d) =>
        d.names.flatMap((written) => {
          const name = written.toUpperCase(),
            t = this.typeOf(d.type);
          return t ? [{ name, t, dir, key: key(name) }] : [];
        }),
      );
    });
  }
  private member(t: T, name: string): Variable | undefined {
    if (t.k === "struct") {
      const d = this.p.types.get(t.name)?.definition;
      if (d?.kind !== "StructDefinition") return undefined;
      const f = d.fields.find((x) =>
        x.names.some((n) => n.toUpperCase() === name),
      );
      const ft = f && this.typeOf(f.type);
      if (!ft) return undefined;
      const key = `${(f.inheritedFrom ?? t.name).toUpperCase()}.${name}`;
      // members that share memory
      if (d.union || d.overlap || f.address) this.give(key, [ANY]);
      return { t: ft, key };
    }
    if (t.k === "iface") return this.property(t.name, name);
    if (t.k !== "fb") return undefined;
    const own = this.p.programs.get(t.name);
    for (const q of own ? [own] : this.p.chain(t.name)) {
      const owner = q.name.toUpperCase();
      const v = this.declared(q.varBlocks, (n) => `${owner}.${n}`).get(name);
      if (v) return v;
    }
    return this.property(t.name, name);
  }
  private property(type: string, name: string): Variable | undefined {
    const pr = this.p.propOf(type, name),
      t = pr && this.typeOf(pr.decl.type);
    return t && { t, key: `?.${name}` };
  }

  /** A reference followed: what it names. */
  private follow(at: Place): Place {
    if (at.t.k !== "ref") return at;
    return at.t.to.k === "fb"
      ? { t: at.t.to, inst: [at.key ?? ANY] }
      : { t: at.t.to };
  }

  private place(e: Expression, b: Body): Place | undefined {
    if (e.kind === "ParenthesizedExpression")
      return this.place(e.expression, b);
    if (e.kind === "DrefExpression") {
      const at = this.place(e.operand, b);
      return at && this.follow(at);
    }
    if (
      e.kind === "FunctionCallExpression" ||
      e.kind === "MethodCallExpression"
    )
      return this.callee(e, b)?.result;
    if (e.kind !== "VariableExpression") return undefined;
    const name = e.name.toUpperCase();
    let steps = e.accessChain ?? [
      ...(e.subscripts.length
        ? [{ kind: "subscript" as const, indices: e.subscripts }]
        : []),
      ...e.fieldAccess.map((f) => ({ kind: "field" as const, name: f })),
    ];
    let at: Place | undefined;
    if ((name === "THIS" || name === "SUPER") && b.fb) {
      at = {
        t: { k: "fb", name: b.fb },
        inst: this.p.candidates(b.fb).map((n) => `=${n}`),
      };
      if (steps[0]?.kind === "dereference") steps = steps.slice(1);
    } else {
      const v = b.vars.get(name) ?? this.outside(name, b);
      at =
        v && "inout" in v && v.inout && v.t.k === "fb"
          ? { t: v.t, inst: [v.key] }
          : v;
    }
    for (const s of steps) {
      if (!at) return undefined;
      if (s.kind === "dereference") {
        if (at.t.k !== "ref") return undefined;
        at = this.follow(at);
      } else if (s.kind === "field")
        at = this.member(this.follow(at).t, s.name.toUpperCase());
      else if (at.t.k === "ref" && !at.t.auto)
        // p[i]: the instance it names, or one after it, of the type it is declared to
        at =
          at.t.to.k === "fb"
            ? { t: at.t.to, inst: [at.key ?? ANY, `=${at.t.to.name}`] }
            : { t: at.t.to };
      else {
        at = this.follow(at);
        if (at.t.k === "open") at = { ...at, t: at.t.of };
        else if (at.t.k === "array") {
          const dims = at.t.dims.slice(s.indices.length);
          at = { ...at, t: dims.length ? { ...at.t, dims } : at.t.of };
        } else return undefined;
      }
    }
    return at;
  }
  /** A name that is not of the body: of its block, a global, a program's instance. */
  private outside(name: string, b: Body): Place | undefined {
    const own = b.fb && this.member({ k: "fb", name: b.fb }, name);
    if (own) return own;
    const g = this.globals.get(name);
    if (g) return g;
    if (this.p.programs.has(name)) return { t: { k: "fb", name } };
    const pi = this.p.ast.configurations
      .flatMap((c) => c.resources.flatMap((r) => r.programInstances))
      .find((i) => i.instanceName.toUpperCase() === name);
    return pi && { t: { k: "fb", name: pi.programType.toUpperCase() } };
  }
  private globals = new Map<string, Variable>();

  /** What a value names: the instances of a block, those its variable has, or any. */
  private sources(e: Expression, b: Body): Source[] {
    if (e.kind === "ParenthesizedExpression")
      return this.sources(e.expression, b);
    if (e.kind === "LiteralExpression")
      return e.literalType === "NULL" || Number(e.value) === 0 ? [] : [ANY];
    if (e.kind === "DefaultValueExpression") return [];
    if (e.kind === "RefExpression") return this.addressed(e.operand, b);
    if (e.kind === "FunctionCallExpression") {
      const n = e.functionName.toUpperCase();
      if ((n === "ADR" || n === "REF") && e.arguments[0])
        return this.addressed(e.arguments[0].value, b);
      if (n === "SEL" || n === "MUX" || n === "MOVE")
        return e.arguments
          .filter((a) => {
            const at = this.place(a.value, b);
            return at && (tracked(at.t) || at.t.k === "fb");
          })
          .flatMap((a) => this.sources(a.value, b));
    }
    const at = this.place(e, b);
    if (!at) return [ANY];
    if (at.t.k === "fb") return at.inst ?? [`=${at.t.name}`];
    return tracked(at.t) ? [at.key ?? ANY] : [ANY];
  }
  private addressed(e: Expression, b: Body): Source[] {
    const at = this.place(e, b);
    if (!at) return [ANY];
    const el = elementOf(at.t);
    if (el.k === "fb") return at.inst ?? [`=${el.name}`];
    // a REFERENCE TO: the address of what it names
    return el.k === "ref" && el.auto && el.to.k === "fb"
      ? [at.key ?? ANY]
      : [ANY];
  }

  // ----------------------------------------------------------------------------------------------- assignments

  private give(key: string, from: Source[]): void {
    let s = this.given.get(key);
    if (!s) this.given.set(key, (s = new Set()));
    for (const x of from) s.add(x);
  }
  /** The variable's address is taken: anything may be written there. */
  private expose(e: Expression, b: Body): void {
    const at = this.place(e, b);
    if (at?.key && tracked(at.t)) this.give(at.key, [ANY]);
  }
  /** Every variable of a type C++ code reaches. */
  private exposeAll(t: T, key: string, seen = new Set<string>()): void {
    const e = elementOf(t);
    if (tracked(e)) this.give(key, [ANY]);
    if (e.k === "ref") return this.exposeAll(e.to, key, seen);
    if ((e.k !== "struct" && e.k !== "fb") || seen.has(e.name)) return;
    seen.add(e.name);
    const d = this.p.types.get(e.name)?.definition;
    const names =
      e.k === "fb"
        ? this.p
            .chain(e.name)
            .flatMap((q) => q.varBlocks.flatMap((x) => x.declarations))
        : d?.kind === "StructDefinition"
          ? d.fields
          : [];
    for (const n of names.flatMap((x) => x.names)) {
      const m = this.member(e, n.toUpperCase());
      if (m) this.exposeAll(m.t, m.key, seen);
    }
  }

  /** `e` stored in a variable of type `t`. */
  private store(t: T, key: string | undefined, e: Expression, b: Body): void {
    if (e.kind === "ParenthesizedExpression")
      return this.store(t, key, e.expression, b);
    if (e.kind === "StructInitializerExpression") {
      for (const x of e.elements) {
        const m = this.member(t, x.name.toUpperCase());
        if (m) this.store(m.t, m.key, x.value, b);
      }
      return;
    }
    if (e.kind === "ArrayLiteralExpression") {
      const of = t.k === "array" || t.k === "open" ? t.of : t;
      for (const x of e.elements) this.store(of, key, x, b);
      return;
    }
    if (tracked(t)) {
      if (key) this.give(key, this.sources(e, b));
    } else if (t.k === "any" || (t.k === "ref" && t.auto)) this.expose(e, b);
  }
  private assign(target: Expression, value: Expression, b: Body): void {
    const at = this.place(target, b);
    if (at) this.store(at.t, at.key, value, b);
  }

  /** What a call runs: its parameters, and its result. */
  private callee(
    e: FunctionCallExpression | MethodCallExpression,
    b: Body,
  ): { params: Param[]; result?: Place } | undefined {
    if (e.kind === "MethodCallExpression")
      return this.method(e.object, e.methodName.toUpperCase(), b);
    const name = e.functionName.toUpperCase();
    const f = this.p.functions.get(name);
    if (f) {
      const t = f.returnType && this.typeOf(f.returnType);
      return {
        params: this.params(f.varBlocks, (n) => `${name}.${n}`),
        ...(t ? { result: { t, key: `${name}.` } } : {}),
      };
    }
    const dot = name.lastIndexOf("."),
      named = (n: string): VariableExpression => {
        const [first, ...rest] = n.split(".");
        return {
          kind: "VariableExpression",
          name: first!,
          subscripts: [],
          fieldAccess: rest,
          isDereference: false,
          sourceSpan: e.sourceSpan,
        };
      };
    const at = this.place(e.instance ?? named(name), b);
    const fb = at && this.follow(at).t;
    if (fb?.k === "fb") {
      const own = this.p.programs.get(fb.name);
      return {
        // (without names: the inputs and in-outs in their order)
        params: (own ? [own] : [...this.p.chain(fb.name)].reverse())
          .flatMap((q) =>
            this.params(q.varBlocks, (n) => `${q.name.toUpperCase()}.${n}`),
          )
          .sort((x, y) => Number(x.dir === "out") - Number(y.dir === "out")),
      };
    }
    return this.method(
      named(dot < 0 ? "THIS" : name.slice(0, dot)),
      name.slice(dot + 1),
      b,
    );
  }
  private method(
    object: Expression,
    m: string,
    b: Body,
  ): { params: Param[]; result?: Place } | undefined {
    const at = this.place(object, b),
      t = at && this.follow(at).t;
    if (t?.k !== "fb" && t?.k !== "iface") return undefined;
    const d = this.p.methodOf(t.name, m)?.decl;
    if (!d) return undefined;
    const ret = d.returnType && this.typeOf(d.returnType);
    return {
      params: this.params(d.varBlocks, (n) => `?${m}.${n}`),
      ...(ret ? { result: { t: ret, key: `?${m}.` } } : {}),
    };
  }
  private pass(args: Argument[], params: Param[], b: Body): void {
    let pos = 0;
    for (const a of args) {
      const p = a.name
        ? params.find((x) => x.name === a.name!.toUpperCase())
        : params[pos++];
      if (!p) {
        this.expose(a.value, b);
        continue;
      }
      if (p.dir !== "out") this.store(p.t, p.key, a.value, b);
      if (p.dir === "inout" && p.t.k === "fb")
        this.give(p.key, this.sources(a.value, b));
      if (p.dir === "in") continue;
      const at = this.place(a.value, b);
      if (at?.key && tracked(at.t)) this.give(at.key, [p.key]);
    }
  }

  private statement(n: ASTNode, b: Body): void {
    const x = n as Statement | Expression;
    switch (x.kind) {
      case "AssignmentStatement":
        this.assign(x.target, x.value, b);
        break;
      case "RefAssignStatement":
      case "AssignmentAttemptStatement":
        this.assign(x.target, x.source, b);
        break;
      case "RefExpression":
        this.expose(x.operand, b);
        break;
      case "ExternalCodePragma":
        for (const v of b.vars.values()) this.exposeAll(v.t, v.key);
        if (b.fb) this.exposeAll({ k: "fb", name: b.fb }, "");
        break;
      case "MethodCallExpression":
      case "FunctionCallExpression": {
        const c = this.callee(x, b);
        const [from, to] = x.arguments;
        const name =
          x.kind === "FunctionCallExpression"
            ? x.functionName.toUpperCase()
            : "";
        if (c) this.pass(x.arguments, c.params, b);
        else if (/^__QUERY(INTERFACE|POINTER)$/.test(name) && from && to)
          this.assign(to.value, from.value, b);
        else if (!READS.has(name))
          for (const a of x.arguments) this.expose(a.value, b);
      }
    }
  }

  // ------------------------------------------------------------------------------------------------- the program

  private body(
    sym: string,
    b: Body,
    stmts: Statement[],
    attributes?: Attribute[],
  ): void {
    this.bodies.set(sym, b);
    this.later.push(() => {
      for (const s of stmts) walkAST(s, (n) => this.statement(n, b));
      // a body the project gives in C++ (ModBee's {attribute 'modbee.core'})
      if (attributes?.some((a) => a.name.toLowerCase() === "modbee.core")) {
        for (const v of b.vars.values()) this.exposeAll(v.t, v.key);
        if (b.fb) this.exposeAll({ k: "fb", name: b.fb }, "");
      }
    });
  }
  private later: (() => void)[] = [];
  /** The initial values of declarations. */
  private initial(
    ds: VarDeclaration[],
    at: (n: string) => Variable | undefined,
    b: Body,
  ): void {
    for (const d of ds)
      for (const n of d.names) {
        const v = at(n.toUpperCase());
        if (!v) continue;
        if (d.address && tracked(v.t)) this.give(v.key, [ANY]);
        // the arguments of FB_Init, each block's of the chain
        if (d.initArguments?.length && v.t.k === "fb")
          for (const q of this.p.chain(v.t.name)) {
            const m = ownMethod(q, FB_INIT);
            if (!m) continue;
            const params = this.params(m.varBlocks, (x) => `?${FB_INIT}.${x}`);
            const mine = d.initArguments.filter((a) =>
              params.some((x) => x.name === a.name?.toUpperCase()),
            );
            this.pass(mine, params, b);
          }
        if (d.initialValue) this.store(v.t, v.key, d.initialValue, b);
      }
  }

  private collect(): void {
    const { ast } = this.p;
    this.declared(this.p.globals, (n) => `@.${n}`, this.globals);
    const inits = (blocks: VarBlock[], b: Body) =>
      this.later.push(() => {
        for (const x of blocks)
          if (x.blockType !== "VAR_EXTERNAL")
            this.initial(x.declarations, (n) => b.vars.get(n), b);
      });
    inits(this.p.globals, { vars: this.globals });
    for (const f of ast.functions) {
      const name = f.name.toUpperCase();
      const vars = this.declared(f.varBlocks, (n) => `${name}.${n}`);
      const t = f.returnType && this.typeOf(f.returnType);
      if (t) vars.set(name, { t, key: `${name}.` });
      this.body(name, { vars }, f.body, f.attributes);
      inits(f.varBlocks, { vars });
    }
    for (const p of ast.programs) {
      const name = p.name.toUpperCase();
      const vars = this.declared(p.varBlocks, (n) => `${name}.${n}`);
      this.body(`${name}__body`, { vars }, p.body);
      inits(p.varBlocks, { vars });
    }
    for (const fb of ast.functionBlocks) {
      const name = fb.name.toUpperCase();
      const own: Body = {
        fb: name,
        vars: this.declared(fb.varBlocks, (n) => `${name}.${n}`),
      };
      if (!fb.ofProgram) {
        this.body(`${name}__body`, own, fb.body, fb.attributes);
        inits(fb.varBlocks, own);
      }
      for (const m of fb.methods) {
        const mn = m.name.toUpperCase();
        const vars = this.declared(m.varBlocks, (n, b) =>
          DIRS[b.blockType] ? `?${mn}.${n}` : `${name}.${mn}.${n}`,
        );
        const t = m.returnType && this.typeOf(m.returnType);
        if (t) vars.set(mn, { t, key: `?${mn}.` });
        this.body(`${name}__${mn}`, { fb: name, vars }, m.body, fb.attributes);
        inits(m.varBlocks, { fb: name, vars });
      }
      for (const pr of fb.properties) {
        const pn = pr.name.toUpperCase(),
          t = this.typeOf(pr.type);
        const b: Body = {
          fb: name,
          vars: new Map(t ? [[pn, { t, key: `?.${pn}` }]] : []),
        };
        this.body(`${name}__${pn}__GET`, b, pr.getter ?? [], fb.attributes);
        this.body(`${name}__${pn}__SET`, b, pr.setter ?? [], fb.attributes);
      }
    }
    for (const td of ast.types) {
      const d = td.definition;
      const t: T = { k: "struct", name: td.name.toUpperCase() };
      if (d.kind === "StructDefinition")
        this.later.push(() =>
          this.initial(d.fields, (n) => this.member(t, n), { vars: new Map() }),
        );
    }
    for (const c of ast.configurations)
      for (const pi of c.resources.flatMap((r) => r.programInstances))
        for (const x of pi.connections ?? []) {
          const type = pi.programType.toUpperCase();
          this.later.push(() => {
            const v = this.member(
              { k: "fb", name: type },
              x.name.toUpperCase(),
            );
            if (v) this.exposeAll(v.t, v.key);
            if (v?.inout) this.give(v.key, [ANY]);
            this.expose(x.value, { vars: new Map() });
          });
        }
    // VAR_CONFIG gives a variable by its path an initial value
    this.unknown = [
      ...(ast.varConfigBlocks ?? []),
      ...ast.configurations.flatMap((c) => c.varConfigBlocks ?? []),
    ].some((c) =>
      c.entries.some((x) => {
        const t = this.typeOf(x.declaration.type);
        return x.declaration.initialValue && t && tracked(t);
      }),
    );
    for (const f of this.later) f();
  }

  private solve(): void {
    for (const k of this.given.keys()) this.sets.set(k, new Set());
    for (let more = true; more; ) {
      more = false;
      for (const [k, from] of this.given) {
        const s = this.sets.get(k)!,
          n = s.size;
        for (const x of from)
          if (x === ANY) s.add(ANY);
          else if (x.startsWith("=")) s.add(x.slice(1));
          else for (const y of this.sets.get(x) ?? []) s.add(y);
        if (s.size !== n) more = true;
      }
    }
  }
}
