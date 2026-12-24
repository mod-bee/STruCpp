// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * CODESYS's conditional pragmas: {define}, {undefine}, {IF}, {ELSIF}, {ELSE} and {END_IF} (CODESYS online help
 * "Conditional Pragmas"; TwinCAT "Conditional pragmas"). They are worked out on the text before anything else reads it:
 * what a condition leaves out is overwritten with spaces, so every line and column stays, and code that is left out
 * need not be valid ST.
 *
 * As in TwinCAT they are taken in the declaration part too, there with `defined(name)` and `hasvalue(name, 'v')` only:
 * the other operators ask about declarations, which a condition in a declaration would itself decide.
 */
import type { CompileError } from "../types.js";
import { matchExternalPragma, matchPragma } from "./lexer.js";

/** What a program's libraries declare, by upper-case name. */
export interface KnownNames {
  pous: ReadonlySet<string>;
  types: ReadonlySet<string>;
}

interface Variable {
  type: string;
  init: string;
  attributes: string[];
}

/** What the sources declare, by upper-case name; a method as `FB.METHOD`, a global variable in the scope "". */
interface Index {
  pous: Map<string, { attributes: string[]; base?: string }>;
  types: Set<string>;
  variables: Map<string, Map<string, Variable>>;
}

/** A condition that asks about declarations, met while they are still being collected. */
class Unknown extends Error {}
class Malformed extends Error {}

const PRAGMA = /^\{\s*(define|undefine|IF|ELSIF|ELSE|END_IF)\b([\s\S]*)\}$/i;
const ATTRIBUTE = /^\{\s*attribute\s*'([^']*)'/i;
const DEFINE = /^([A-Za-z_]\w*)(?:\s*(?::=)?\s*(?:'([^']*)'|([^\s']+)))?$/;
const TOKEN =
  /\(\*|\/\*|\/\/[^\n]*|'(?:[^'$]|\$[\s\S])*'?|"(?:[^"$]|\$[\s\S])*"?|\{|[A-Za-z_]\w*|\s+|[\s\S]/y;
const POU =
  /^(?:FUNCTION_BLOCK|FUNCTION|PROGRAM|METHOD|PROPERTY|INTERFACE|ACTION)$/;
const MODIFIER =
  /^(?:PUBLIC|PRIVATE|PROTECTED|INTERNAL|ABSTRACT|FINAL|OVERRIDE)$/;
const ELEMENTARY =
  /^(?:BOOL|BYTE|WORD|DWORD|LWORD|U?[SDL]?INT|L?REAL|W?STRING|L?TIME|L?DATE|L?TOD|L?DT|TIME_OF_DAY|DATE_AND_TIME|W?CHAR)$/;

const NAME = /\s+(?:[A-Za-z_]|\{|\(\*|\/[/*])/y;

const hasConditional = (text: string): boolean =>
  /\{\s*(?:define|undefine|IF|ELSIF|ELSE|END_IF)\b/i.test(text);

export interface ConditionalResult {
  /** The sources with what the conditions leave out overwritten with spaces. */
  sources: string[];
  /** The errors, each with the index of its source. */
  errors: (CompileError & { source: number })[];
}

/** Works out the conditional pragmas of these sources; `defines` hold for all of them (upper or lower case alike). */
export function resolveConditionals(
  sources: readonly string[],
  defines: Readonly<Record<string, string>>,
  known: () => KnownNames,
): ConditionalResult {
  if (!sources.some(hasConditional))
    return { sources: [...sources], errors: [] };
  const given = new Map(
    Object.entries(defines).map(([k, v]) => [k.toUpperCase(), v]),
  );
  const index: Index = {
    pous: new Map(),
    types: new Set(),
    variables: new Map([["", new Map<string, Variable>()]]),
  };
  const names = known();
  for (const n of names.pous) index.pous.set(n, { attributes: [] });
  for (const n of names.types) index.types.add(n);
  // first what is declared, then the conditions that ask for it
  for (const text of sources) new Walk(text, given, index, true).run();
  const errors: ConditionalResult["errors"] = [];
  const out = sources.map((text, source) => {
    if (!hasConditional(text)) return text;
    const w = new Walk(text, given, index, false);
    const result = w.run();
    errors.push(...w.errors.map((e) => ({ ...e, source })));
    return result;
  });
  return { sources: out, errors };
}

/** One {IF}: whether its present part is kept, one was already, and what is around it. */
interface Branch {
  kept: boolean;
  done: boolean;
  outer: boolean;
  elseSeen: boolean;
  at: number;
}

class Walk {
  readonly errors: CompileError[] = [];
  private out: string[] = [];
  private branches: Branch[] = [];
  /** The POUs around this place, the innermost last, each with the names defined up to it. */
  private pous: { name: string; outerDefines: Map<string, string> }[] = [];
  private defines: Map<string, string>;
  private section: "VAR" | "TYPE" | "CONFIGURATION" | undefined;

  constructor(
    private text: string,
    given: ReadonlyMap<string, string>,
    private index: Index,
    private collecting: boolean,
  ) {
    this.defines = new Map(given);
  }

  run(): string {
    let i = 0;
    while (i < this.text.length) {
      TOKEN.lastIndex = i;
      let image = TOKEN.exec(this.text)![0];
      if (image === "(*" || image === "/*")
        image = this.text.slice(i, this.commentEnd(i));
      else if (image === "{")
        image =
          (matchExternalPragma(this.text, i) ??
            matchPragma(this.text, i))?.[0] ?? image;
      const pragma = image.length > 1 && image[0] === "{" && PRAGMA.exec(image);
      if (pragma) {
        this.pragma(pragma[1]!.toUpperCase(), pragma[2]!.trim(), i);
        this.leaveOut(image);
      } else if (this.kept) {
        this.out.push(image);
        this.word(image, i + image.length);
      } else this.leaveOut(image);
      i += image.length;
    }
    for (const b of this.branches) this.fail("{IF} without {END_IF}", b.at);
    return this.out.join("");
  }

  private get kept(): boolean {
    return this.branches[this.branches.length - 1]?.kept ?? true;
  }
  private leaveOut(image: string): void {
    this.out.push(image.replace(/[^\r\n]/g, " "));
  }
  private commentEnd(from: number): number {
    const nested = this.text[from] === "(";
    if (!nested) {
      const end = this.text.indexOf("*/", from + 2);
      return end < 0 ? this.text.length : end + 2;
    }
    let depth = 0;
    for (let i = from; i < this.text.length; i++) {
      const two = this.text.substr(i, 2);
      if (two === "(*") depth++;
      else if (two === "*)") depth--;
      else continue;
      i++;
      if (depth === 0) return i + 1;
    }
    return this.text.length;
  }
  private fail(message: string, at: number): void {
    if (this.collecting) return;
    const before = this.text.slice(0, at).split("\n");
    this.errors.push({
      message,
      line: before.length,
      column: before[before.length - 1]!.length + 1,
      severity: "error",
    });
  }

  // ------------------------------------------------------------ the pragmas
  private pragma(kind: string, rest: string, at: number): void {
    const branch = this.branches[this.branches.length - 1];
    if (kind === "DEFINE" || kind === "UNDEFINE") {
      if (!this.kept) return;
      const m = DEFINE.exec(rest);
      if (!m) this.fail(`{${kind.toLowerCase()}} takes a name`, at);
      else if (kind === "DEFINE")
        this.defines.set(m[1]!.toUpperCase(), m[2] ?? m[3] ?? "");
      else this.defines.delete(m[1]!.toUpperCase());
    } else if (kind === "IF") {
      const outer = this.kept;
      const b: Branch = {
        kept: false,
        done: false,
        outer,
        elseSeen: false,
        at,
      };
      this.branches.push(b);
      if (outer) this.decide(b, rest, at);
    } else if (!branch) this.fail(`{${kind}} without {IF}`, at);
    else if (kind === "END_IF") this.branches.pop();
    else {
      if (branch.elseSeen) this.fail(`{${kind}} after {ELSE}`, at);
      branch.kept = false;
      if (kind === "ELSE") {
        branch.elseSeen = true;
        branch.kept = branch.outer && !branch.done;
        branch.done = true;
      } else if (branch.outer && !branch.done) this.decide(branch, rest, at);
    }
  }

  private decide(b: Branch, condition: string, at: number): void {
    try {
      b.kept = new Condition(condition, (op, args) =>
        this.operator(op, args),
      ).value();
      b.done = b.kept;
    } catch (e) {
      // neither part is kept
      b.done = true;
      if (e instanceof Malformed) this.fail(e.message, at);
      else if (!(e instanceof Unknown)) throw e;
    }
  }

  /** The value of `op(args)` here. */
  private operator(op: string, args: string[]): boolean {
    const name = (args[0] ?? "").toUpperCase();
    const [, kind, of] = /^(\w+)\s*:\s*([\w.]+)$/.exec(name) ?? [];
    if (op === "defined" && args.length === 1 && /^\w+$/.test(name))
      return (
        this.defines.has(name) ||
        // every controller is one, and calculates a REAL in its floating point unit
        name === "ISLITTLEENDIAN" ||
        name === "ISFPUSUPPORTED"
      );
    if (op === "hasvalue" && args.length === 2 && /^\w+$/.test(name))
      return this.defines.get(name) === text(args[1]!);
    const spec =
      (op === "defined" && args.length === 1) ||
      (op === "hasattribute" && args.length === 2)
        ? kind
        : op === "hastype" && args.length === 2 && kind === "VARIABLE"
          ? kind
          : op === "hasconstantvalue" && args.length === 3
            ? "CONSTANT"
            : undefined;
    if (
      !spec ||
      !["VARIABLE", "TYPE", "POU", "CONSTANT"].includes(spec) ||
      (op === "hasattribute" && spec === "TYPE")
    )
      throw new Malformed(
        `${op}(${args.join(", ")}) is not a condition that is known here`,
      );
    if (this.section || !this.pous.length)
      throw new Malformed(
        `${op}(${args.join(", ")}) asks about declarations, so it is for the implementation part only; a declaration takes defined(name) and hasvalue(name, 'value')`,
      );
    if (this.collecting) throw new Unknown();
    if (spec === "TYPE") return this.index.types.has(of!);
    if (spec === "POU") {
      const pou = this.index.pous.get(of!);
      return op === "defined"
        ? pou !== undefined
        : !!pou?.attributes.includes(text(args[1]!).toLowerCase());
    }
    if (op === "hasconstantvalue") {
      const compare: Record<string, (d: number) => boolean> = {
        "=": (d) => d === 0,
        "<>": (d) => d !== 0,
        "<": (d) => d < 0,
        "<=": (d) => d <= 0,
        ">": (d) => d > 0,
        ">=": (d) => d >= 0,
      };
      const by = compare[args[2]!];
      if (!by) throw new Malformed(`${args[2]} is not a comparison`);
      const x = this.constant(args[0]!),
        y = this.constant(args[1]!);
      return by(x < y ? -1 : x > y ? 1 : 0);
    }
    const v = this.variable(of!);
    if (op === "defined") return v !== undefined;
    if (op === "hasattribute")
      return !!v?.attributes.includes(text(args[1]!).toLowerCase());
    const type = args[1]!.toUpperCase();
    if (!ELEMENTARY.test(type))
      throw new Malformed(`hastype takes an elementary type, not ${args[1]}`);
    return v?.type === type;
  }

  /** A variable as this place sees it: the method's, the block's, its bases', a global one. */
  private variable(name: string): Variable | undefined {
    const scopes = this.pous.map((p) => p.name).reverse();
    for (let k = 0; k < scopes.length && k < 64; k++) {
      const base = this.index.pous.get(scopes[k]!)?.base;
      if (base && !scopes.includes(base)) scopes.push(base);
    }
    for (const s of [...scopes, ""]) {
      const v = this.index.variables.get(s)?.get(name);
      if (v) return v;
    }
    return undefined;
  }
  /** A literal, or the literal a constant is declared with. */
  private constant(written: string, depth = 0): number | string {
    const t = written.trim().replace(/^[A-Za-z_]+#(?=[^#]*$)/, "");
    if (/^'.*'$/s.test(t)) return t.slice(1, -1);
    if (/^TRUE$/i.test(t)) return 1;
    if (/^FALSE$/i.test(t)) return 0;
    const based = /^([+-]?)(\d+)#([0-9A-Fa-f_]+)$/.exec(t);
    const n = based
      ? parseInt(based[3]!.replace(/_/g, ""), Number(based[2])) *
        (based[1] === "-" ? -1 : 1)
      : /^[+-]?\d/.test(t)
        ? Number(t.replace(/_/g, ""))
        : NaN;
    if (!Number.isNaN(n)) return n;
    const v = depth < 16 ? this.variable(t.toUpperCase()) : undefined;
    if (!v?.init)
      throw new Malformed(
        `the value of '${written}' is not known here: hasconstantvalue takes literals and constants declared with one`,
      );
    return this.constant(v.init, depth + 1);
  }

  // ------------------------------------------------------------ what is declared
  /** The words since the last ';' or keyword, and the attributes before them. */
  private statement: string[] = [];
  private attributes: string[] = [];
  private depth = 0;
  /** A POU's keyword was read and its name is to come. */
  private opening: { attributes: string[] } | undefined;
  private extending = false;

  private word(image: string, after: number): void {
    if (/^(?:\s|\/\/|\(\*|\/\*)/.test(image)) return;
    const w = image.toUpperCase();
    if (image[0] === "{") {
      const a = ATTRIBUTE.exec(image);
      if (a) this.attributes.push(a[1]!.trim().toLowerCase());
      return;
    }
    if (this.opening) {
      if (MODIFIER.test(w) || w === ".") return;
      this.open(w, this.opening.attributes);
      this.opening = undefined;
      return;
    }
    if (this.section === "CONFIGURATION") {
      // its `PROGRAM name WITH task : Type` is no POU
      if (w === "END_CONFIGURATION") this.section = undefined;
      return;
    }
    if (this.section) {
      this.declaration(image, w);
      return;
    }
    if (this.extending) {
      const pou = this.index.pous.get(this.pous[this.pous.length - 1]!.name);
      if (pou && this.collecting) pou.base = w;
      this.extending = false;
    } else if (POU.test(w) && this.nameFollows(after))
      this.opening = { attributes: this.take() };
    else if (/^END_/.test(w) && POU.test(w.slice(4))) {
      const p = this.pous.pop();
      if (p) this.defines = p.outerDefines;
    } else if (w === "EXTENDS" && this.pous.length) this.extending = true;
    else if (w === "TYPE" || w === "CONFIGURATION") this.begin(w);
    else if (/^VAR(?:_[A-Z_]+)?$/.test(w)) this.begin("VAR");
    if (w === ";") this.attributes = [];
  }
  /** `METHOD Run`, not a variable `method := 1`. */
  private nameFollows(at: number): boolean {
    NAME.lastIndex = at;
    return NAME.test(this.text);
  }
  private take(): string[] {
    const a = this.attributes;
    this.attributes = [];
    return a;
  }
  private begin(section: "VAR" | "TYPE" | "CONFIGURATION"): void {
    this.section = section;
    this.statement = [];
    this.depth = 0;
    this.attributes = [];
  }
  private open(name: string, attributes: string[]): void {
    const outer = this.pous[this.pous.length - 1]?.name;
    const path = outer ? `${outer}.${name}` : name;
    this.pous.push({ name: path, outerDefines: new Map(this.defines) });
    if (!this.collecting) return;
    this.index.pous.set(path, { attributes });
    if (!this.index.variables.has(path))
      this.index.variables.set(path, new Map());
  }

  /** One word of a VAR section or a TYPE. */
  private declaration(image: string, w: string): void {
    if (w === "END_VAR" || w === "END_TYPE") {
      this.section = undefined;
      return;
    }
    if (w === "STRUCT" || w === "UNION") this.depth++;
    if (w === "END_STRUCT" || w === "END_UNION") {
      this.depth--;
      if (this.depth === 0) this.statement = [];
      return;
    }
    if (this.depth > 0) return;
    if (this.section === "TYPE") {
      if (w === ";") this.statement = [];
      else if (!MODIFIER.test(w)) {
        this.statement.push(w);
        if (this.collecting && this.statement.length === 1)
          this.index.types.add(w);
      }
      return;
    }
    if (w !== ";") {
      this.statement.push(image);
      return;
    }
    const colon = this.statement.indexOf(":");
    const attributes = this.take();
    if (this.collecting && colon > 0) {
      const scope = this.pous[this.pous.length - 1]?.name ?? "";
      const variables = this.index.variables.get(scope)!;
      const assign = this.statement.indexOf("=", colon);
      const init = assign < 0 ? "" : this.statement.slice(assign + 1).join("");
      const at = this.statement.findIndex((x) => /^AT$/i.test(x));
      const names = this.statement.slice(0, at > 0 && at < colon ? at : colon);
      for (const n of names)
        if (/^[A-Za-z_]\w*$/.test(n))
          variables.set(n.toUpperCase(), {
            type: (this.statement[colon + 1] ?? "").toUpperCase(),
            init,
            attributes,
          });
    }
    this.statement = [];
  }
}

const text = (quoted: string): string => quoted.replace(/^'([\s\S]*)'$/, "$1");

/** `NOT`, `AND`, `OR`, parentheses and the operators of a condition. */
class Condition {
  private t: string[];
  private i = 0;
  constructor(
    source: string,
    private operator: (op: string, args: string[]) => boolean,
  ) {
    this.t = source.match(/'(?:[^'$]|\$[\s\S])*'|\w+|<>|<=|>=|\S/g) ?? [];
  }
  value(): boolean {
    if (!this.t.length)
      throw new Malformed("a condition is missing, as in {IF defined(name)}");
    const v = this.or();
    if (this.i < this.t.length)
      throw new Malformed(`'${this.t[this.i]}' is not expected in a condition`);
    return v;
  }
  private accept(word: string): boolean {
    if (this.t[this.i]?.toUpperCase() !== word) return false;
    this.i++;
    return true;
  }
  private expect(word: string): void {
    if (!this.accept(word))
      throw new Malformed(
        `'${word}' is expected in a condition${this.t[this.i] === undefined ? "" : `, not '${this.t[this.i]}'`}`,
      );
  }
  private or(): boolean {
    let v = this.and();
    while (this.accept("OR")) v = this.and() || v;
    return v;
  }
  private and(): boolean {
    let v = this.not();
    while (this.accept("AND")) v = this.not() && v;
    return v;
  }
  private not(): boolean {
    if (this.accept("NOT")) return !this.not();
    if (this.accept("(")) {
      const v = this.or();
      this.expect(")");
      return v;
    }
    const op = this.t[this.i++] ?? "";
    if (
      !/^(?:defined|hasvalue|hasattribute|hastype|hasconstantvalue)$/i.test(op)
    )
      throw new Malformed(
        `'${op}' is not a condition; one is defined(name), hasvalue(name, 'value'), hasattribute(..), hastype(..) or hasconstantvalue(..)`,
      );
    this.expect("(");
    const args: string[] = [];
    let arg = "";
    for (; this.t[this.i] !== ")"; this.i++) {
      const t = this.t[this.i];
      if (t === undefined) this.expect(")");
      if (t === ",") {
        args.push(arg);
        arg = "";
      } else arg += t;
    }
    args.push(arg);
    this.i++;
    return this.operator(op.toLowerCase(), args);
  }
}
