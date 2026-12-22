/**
 * ModBee's rules for a program the modbee writer builds: the checks the IDE's own front end makes (IEC 61131-3 with
 * the CODESYS extensions ModBee takes), so a program the IDE refuses is refused here too, with the same message. Each
 * rule reports where it was broken and goes on, so one build lists them all.
 */
import { walkAST } from "../../ast-utils.js";
import type {
  ASTNode,
  CompilationUnit,
  Expression,
  FunctionBlockDeclaration,
  FunctionDeclaration,
  LiteralExpression,
  MethodDeclaration,
  Statement,
  TypeReference,
  VarBlock,
  VarDeclaration,
} from "../../frontend/ast.js";

/** IEC 61131-3's standard blocks, for a program that uses them from a library the unit does not hold. */
const STANDARD_FBS =
  /^(L?(TON|TOF|TP)(_L?TIME)?|(CTU|CTD|CTUD)(_\w+)?|R_TRIG|F_TRIG|SR|RS|RTC|SEMA|LCTU|LCTD|LCTUD)$/;

/** A constant initial value that is 0 or FALSE (an input may have that one: it is what it would start from). */
function zero(e: Expression | undefined): boolean {
  if (!e) return true;
  if (e.kind === "ParenthesizedExpression") return zero(e.expression);
  if (e.kind !== "LiteralExpression") return false;
  return (
    e.value === 0 ||
    e.value === false ||
    e.value === "0" ||
    /^(\w+#)?(0+(\.0*)?|FALSE)$/i.test(e.rawValue)
  );
}

export interface RuleError {
  message: string;
  line: number;
  column: number;
  file?: string;
}

/** The program's POUs, by upper-case name. */
interface Pous {
  functions: Map<string, FunctionDeclaration>;
  fbs: Map<string, FunctionBlockDeclaration>;
  programs: Map<string, string>;
}

/** What the rules ask of the writer's types: a type's bytes as ModBee lays it out, whether it holds a block. */
export interface RulesTypes {
  sizeOf(t: TypeReference): number | undefined;
  holdsBlock(t: TypeReference): boolean;
}

export class Rules {
  readonly errors: RuleError[] = [];
  private pous: Pous;

  constructor(
    private ast: CompilationUnit,
    private types: RulesTypes,
  ) {
    this.pous = {
      functions: new Map(ast.functions.map((f) => [f.name.toUpperCase(), f])),
      fbs: new Map(ast.functionBlocks.map((f) => [f.name.toUpperCase(), f])),
      programs: new Map(
        ast.programs.map((p) => [p.name.toUpperCase(), p.name]),
      ),
    };
  }

  error(
    message: string,
    at?: {
      sourceSpan?: { startLine: number; startCol?: number; file?: string };
    },
  ): void {
    const s = at?.sourceSpan;
    this.errors.push({
      message,
      line: s?.startLine ?? 0,
      column: s?.startCol ?? 0,
      ...(s?.file ? { file: s.file } : {}),
    });
  }

  /** Every rule of this file. */
  check(): RuleError[] {
    this.exits();
    this.literals();
    this.stringLengths();
    this.stackUsage();
    this.recursion();
    this.calls();
    this.located();
    this.relative();
    this.initialValues();
    this.addressInits();
    return this.errors;
  }

  /**
   * An address as an initial value (REF(v), and ADR(v) as CODESYS takes it) is written into the data image when the
   * program is loaded, as ModBee's declare.ts writeInit does, so v needs a fixed place: a global, or a variable of a
   * program or block that is not VAR_TEMP. A function's or method's own variables live only during its call.
   */
  private addressInits(): void {
    const target = (e: Expression): string | undefined => {
      const x =
        e.kind === "RefExpression"
          ? e.operand
          : e.kind === "FunctionCallExpression" &&
              e.functionName.toUpperCase() === "ADR" &&
              e.arguments.length === 1
            ? e.arguments[0]!.value
            : undefined;
      return x?.kind === "VariableExpression"
        ? x.name.toUpperCase()
        : undefined;
    };
    const check = (blocks: VarBlock[], fixed: (b: VarBlock) => boolean) => {
      for (const b of blocks)
        for (const d of b.declarations) {
          const n = d.initialValue && target(d.initialValue);
          if (!n) continue;
          const owner = blocks.find((o) =>
            o.declarations.some((x) =>
              x.names.some((y) => y.toUpperCase() === n),
            ),
          );
          if (owner && !fixed(owner))
            this.error(
              "the initial value must be the address of a variable with a fixed place",
              d.initialValue,
            );
        }
    };
    const notTemp = (b: VarBlock) => b.blockType !== "VAR_TEMP";
    for (const p of this.ast.programs) check(p.varBlocks, notTemp);
    for (const fb of this.ast.functionBlocks) {
      check(fb.varBlocks, notTemp);
      for (const m of fb.methods) check(m.varBlocks, () => false);
    }
    for (const f of this.ast.functions) check(f.varBlocks, () => false);
  }

  /** Every body: its statements, and where it is (for its variables). */
  private bodies(): {
    body: Statement[];
    kind: "PROGRAM" | "FUNCTION" | "FUNCTION_BLOCK" | "METHOD";
    name: string;
    fb?: FunctionBlockDeclaration;
    method?: MethodDeclaration;
    blocks: VarBlock[];
  }[] {
    const out: ReturnType<Rules["bodies"]> = [];
    for (const p of this.ast.programs)
      out.push({
        body: p.body,
        kind: "PROGRAM",
        name: p.name.toUpperCase(),
        blocks: p.varBlocks,
      });
    for (const f of this.ast.functions)
      out.push({
        body: f.body,
        kind: "FUNCTION",
        name: f.name.toUpperCase(),
        blocks: f.varBlocks,
      });
    for (const fb of this.ast.functionBlocks) {
      out.push({
        body: fb.body,
        kind: "FUNCTION_BLOCK",
        name: fb.name.toUpperCase(),
        fb,
        blocks: fb.varBlocks,
      });
      for (const m of fb.methods)
        out.push({
          body: m.body,
          kind: "METHOD",
          name: `${fb.name.toUpperCase()}.${m.name.toUpperCase()}`,
          fb,
          method: m,
          blocks: [...fb.varBlocks, ...m.varBlocks],
        });
    }
    return out;
  }

  /** EXIT leaves the loop it is in; outside one it has no meaning (IEC 61131-3 7.3.3.4). An SFC action's body is
   *  lowered into a REPEAT ... UNTIL _SFC_ACTION_END, which is not a loop the program wrote. */
  private exits(): void {
    const walk = (stmts: Statement[], inLoop: boolean): void => {
      for (const s of stmts) {
        switch (s.kind) {
          case "ExitStatement":
            if (!inLoop) this.error("EXIT outside a loop", s);
            break;
          case "ForStatement":
          case "WhileStatement":
            walk(s.body, true);
            break;
          case "RepeatStatement": {
            const sfc =
              s.condition.kind === "VariableExpression" &&
              /^_SFC_ACTION_END/i.test(s.condition.name);
            // an action's body is its own: the lowering's FOR around it is not a loop the action is in
            walk(s.body, !sfc);
            break;
          }
          case "IfStatement":
            walk(s.thenStatements, inLoop);
            for (const e of s.elsifClauses) walk(e.statements, inLoop);
            walk(s.elseStatements, inLoop);
            break;
          case "CaseStatement":
            for (const c of s.cases) walk(c.statements, inLoop);
            walk(s.elseStatements, inLoop);
            break;
          default:
            break;
        }
      }
    };
    for (const b of this.bodies()) walk(b.body, false);
  }

  /** A DATE or DT literal names a day of the calendar (D#2026-02-30 does not). */
  private literals(): void {
    walkAST(this.ast, (n: ASTNode) => {
      if (n.kind !== "LiteralExpression") return;
      const l = n as LiteralExpression;
      if (l.literalType !== "DATE" && l.literalType !== "DATE_AND_TIME") return;
      const m = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(l.rawValue);
      if (!m) return;
      const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
      const days = new Date(Date.UTC(y, mo, 0)).getUTCDate();
      if (mo < 1 || mo > 12 || d < 1 || d > days)
        this.error(
          `bad ${l.literalType === "DATE" ? "DATE" : "DT"} literal '${m[0]}'`,
          l,
        );
    });
  }

  /** A STRING holds 1 to 65534 characters, a WSTRING 1 to 32767 (the controller's string functions count in UINT). */
  private stringLengths(): void {
    walkAST(this.ast, (n: ASTNode) => {
      if (n.kind !== "TypeReference") return;
      const t = n as TypeReference;
      const name = t.name.toUpperCase(),
        len = typeof t.maxLength === "number" ? t.maxLength : undefined;
      if (len === undefined || len > 65535) return; // a constant's name, or past the front end's own limit
      if (name === "STRING" && (len < 1 || len > 65534))
        this.error("STRING length must be 1..65534", t);
      if (name === "WSTRING" && (len < 1 || len > 32767))
        this.error("WSTRING length must be 1..32767", t);
    });
  }

  /** {attribute 'estimated-stack-usage' := '<bytes>'}: a number of bytes, as CODESYS writes it. */
  private stackUsage(): void {
    const one = (
      attrs: { name: string; value?: string }[] | undefined,
      at: ASTNode,
    ) => {
      for (const a of attrs ?? [])
        if (
          a.name.toLowerCase() === "estimated-stack-usage" &&
          !/^\s*\d+\s*$/.test(a.value ?? "")
        )
          this.error(
            "attribute 'estimated-stack-usage' needs a number of bytes, e.g. {attribute 'estimated-stack-usage' := '200'}",
            at,
          );
    };
    for (const fb of this.ast.functionBlocks) {
      one(fb.attributes, fb);
      for (const m of fb.methods) one(m.attributes, m);
    }
    for (const f of this.ast.functions) one(f.attributes, f);
  }

  /** The variable `name` of a body, and its type's name (upper case). */
  private varType(blocks: VarBlock[], name: string): string | undefined {
    for (const b of blocks)
      for (const d of b.declarations)
        if (d.names.some((n) => n.toUpperCase() === name))
          return d.type.name.toUpperCase();
    return undefined;
  }

  /** The block types that are `fb` or derive from it (a method call through it may run any of their methods). */
  private derivedOf(fb: string): string[] {
    const out = [fb];
    for (let i = 0; i < out.length; i++)
      for (const [n, f] of this.pous.fbs)
        if (f.extends?.toUpperCase() === out[i] && !out.includes(n))
          out.push(n);
    return out;
  }

  /**
   * A FUNCTION must not call itself, directly or through other calls (CODESYS C0224 "Call Recursion"); methods and
   * block bodies may (their room: the IDE's, CompileResult.recursion). The calls: of functions, of block instances
   * (the block's body), of methods (each type's own, an instance's type or a derived one).
   */
  private recursion(): void {
    const edges = new Map<string, Set<string>>();
    const bodies = this.bodies();
    for (const b of bodies) {
      const to = new Set<string>();
      const methodsOf = (type: string, m: string) => {
        for (const t of this.derivedOf(type)) {
          let cur: string | undefined = t;
          // the method the type has, its own or inherited
          while (cur) {
            const f = this.pous.fbs.get(cur);
            if (!f) break;
            if (f.methods.some((x) => x.name.toUpperCase() === m)) {
              to.add(`${cur}.${m}`);
              break;
            }
            cur = f.extends?.toUpperCase();
          }
        }
      };
      for (const s of b.body)
        walkAST(s, (n: ASTNode) => {
          if (n.kind === "FunctionCallExpression") {
            const c = n as Expression & { functionName: string };
            const name = c.functionName.toUpperCase();
            if (this.pous.functions.has(name)) to.add(name);
            const vt = this.varType(b.blocks, name);
            if (vt && this.pous.fbs.has(vt)) to.add(vt);
          } else if (n.kind === "MethodCallExpression") {
            const c = n as Expression & {
              object: Expression;
              methodName: string;
            };
            const o = c.object;
            const m = c.methodName.toUpperCase();
            if (o.kind === "VariableExpression" && !o.fieldAccess.length) {
              const on = o.name.toUpperCase();
              const t =
                on === "THIS" && b.fb
                  ? b.fb.name.toUpperCase()
                  : on === "SUPER" && b.fb?.extends
                    ? b.fb.extends.toUpperCase()
                    : this.varType(b.blocks, on);
              if (t && this.pous.fbs.has(t)) methodsOf(t, m);
            }
          }
        });
      edges.set(b.name, to);
    }
    // each function on a cycle: the way round from it back to it (a cycle once, from its first function)
    const reported = new Set<string>();
    for (const [name, f] of this.pous.functions) {
      if (reported.has(name)) continue;
      const path = [name],
        seen = new Set(path);
      const find = (n: string): boolean => {
        for (const x of edges.get(n) ?? []) {
          if (x === name) return true;
          if (seen.has(x)) continue;
          seen.add(x);
          path.push(x);
          if (find(x)) return true;
          path.pop();
        }
        return false;
      };
      if (!find(name)) continue;
      path.forEach((n) => reported.add(n));
      const shown = (n: string) => this.pous.functions.get(n)?.name ?? n;
      this.error(
        `Call Recursion: ${[...path, name].map(shown).join(" -> ")} (a function must not call itself, directly or through other calls)`,
        f,
      );
    }
  }

  /** Every variable block, with the kind of POU it is in (undefined: a global list). */
  private varBlocks(): {
    block: VarBlock;
    pou?: "PROGRAM" | "FUNCTION" | "FUNCTION_BLOCK" | "METHOD";
  }[] {
    const out: {
      block: VarBlock;
      pou?: "PROGRAM" | "FUNCTION" | "FUNCTION_BLOCK" | "METHOD";
    }[] = [];
    const globals = new Set([
      ...this.ast.globalVarBlocks,
      ...this.ast.configurations.flatMap((c) => [
        ...c.varBlocks,
        ...c.resources.flatMap(
          (r) => (r as { varBlocks?: VarBlock[] }).varBlocks ?? [],
        ),
      ]),
    ]);
    for (const block of globals) out.push({ block });
    for (const p of this.ast.programs)
      for (const block of p.varBlocks) out.push({ block, pou: "PROGRAM" });
    for (const f of this.ast.functions)
      for (const block of f.varBlocks) out.push({ block, pou: "FUNCTION" });
    for (const fb of this.ast.functionBlocks) {
      for (const block of fb.varBlocks)
        out.push({ block, pou: "FUNCTION_BLOCK" });
      for (const m of fb.methods)
        for (const block of m.varBlocks) out.push({ block, pou: "METHOD" });
    }
    return out;
  }

  /**
   * An initial value is a constant expression (IEC 61131-3 6.6.1.2.4: literals, constants, enumerated values,
   * operators; the IDE's constValue also takes SIZEOF, LOWER_BOUND and UPPER_BOUND): not a variable, not a call. A
   * reference's, pointer's or interface's initial value names a variable, and is not one of these.
   */
  private initialValues(): void {
    const CALLS = new Set(["SIZEOF", "LOWER_BOUND", "UPPER_BOUND"]);
    const ifaces = new Set(
      (this.ast.interfaces ?? []).map((i) => i.name.toUpperCase()),
    );
    type Names = { consts: Set<string>; vars: Set<string> };
    const add = (into: Names, blocks: VarBlock[]) => {
      for (const b of blocks)
        for (const d of b.declarations)
          for (const n of d.names)
            (b.isConstant ? into.consts : into.vars).add(n.toUpperCase());
    };
    const globals: Names = { consts: new Set(), vars: new Set() };
    add(
      globals,
      this.varBlocks()
        .filter((x) => !x.pou)
        .map((x) => x.block),
    );
    const constant = (e: Expression, own: Names): boolean => {
      switch (e.kind) {
        case "ParenthesizedExpression":
          return constant(e.expression, own);
        case "UnaryExpression":
          return constant(e.operand, own);
        case "BinaryExpression":
          return constant(e.left, own) && constant(e.right, own);
        case "ArrayLiteralExpression":
          return e.elements.every((x) => constant(x, own));
        case "StructInitializerExpression":
          return e.elements.every((x) => constant(x.value, own));
        case "FunctionCallExpression":
          return CALLS.has(e.functionName.toUpperCase());
        case "MethodCallExpression":
          return false;
        case "VariableExpression": {
          if (e.fieldAccess.length || e.subscripts.length) return true;
          const n = e.name.toUpperCase();
          if (own.consts.has(n)) return true;
          return (
            !own.vars.has(n) && (globals.consts.has(n) || !globals.vars.has(n))
          );
        }
        default:
          return true;
      }
    };
    const check = (blocks: VarBlock[], own: Names) => {
      for (const b of blocks)
        for (const d of b.declarations) {
          const t = d.type;
          if (
            !d.initialValue ||
            (t.referenceKind && t.referenceKind !== "none") ||
            /^(POINTER|REFERENCE|REF_TO)\b/i.test(t.name) ||
            ifaces.has(t.name.toUpperCase())
          )
            continue;
          if (!constant(d.initialValue, own))
            this.error(
              "initial value must be a constant expression",
              d.initialValue,
            );
        }
    };
    const scope = (...blocks: VarBlock[][]): Names => {
      const n: Names = { consts: new Set(), vars: new Set() };
      for (const b of blocks) add(n, b);
      return n;
    };
    check(
      this.varBlocks()
        .filter((x) => !x.pou)
        .map((x) => x.block),
      globals,
    );
    for (const p of this.ast.programs) check(p.varBlocks, scope(p.varBlocks));
    for (const f of this.ast.functions) check(f.varBlocks, scope(f.varBlocks));
    for (const fb of this.ast.functionBlocks) {
      check(fb.varBlocks, scope(fb.varBlocks));
      for (const m of fb.methods)
        check(m.varBlocks, scope(fb.varBlocks, m.varBlocks));
    }
    for (const td of this.ast.types)
      if (td.definition.kind === "StructDefinition")
        check(
          [
            {
              declarations: td.definition.fields,
              isConstant: false,
            } as unknown as VarBlock,
          ],
          globals,
        );
  }

  /** A structure type's members at direct addresses (CODESYS "AT Declaration"), by upper-case name. */
  private directMembers(type: string): Map<string, VarDeclaration> | undefined {
    const td = this.ast.types.find((t) => t.name.toUpperCase() === type);
    if (td?.definition.kind !== "StructDefinition") return undefined;
    const out = new Map<string, VarDeclaration>();
    for (const f of td.definition.fields)
      if (f.addressKind === "direct")
        f.names.forEach((n, i) =>
          out.set(n.toUpperCase(), {
            ...f,
            names: [f.declaredNames?.[i] ?? n],
          }),
        );
    return out.size ? out : undefined;
  }

  /**
   * Located variables (IEC 61131-3 6.5.5, 6.5.6): only where they mean one place (not in a FUNCTION or METHOD, whose
   * variables live for a call); an input is read from the hardware every cycle, so it takes no initial value but 0
   * and is not RETAIN; a bit number only on a bit address; not a block instance or an interface. A structure's member
   * at a direct address is shared by every variable of the type: its initial value is its declaration's.
   */
  private located(): void {
    const blockTypes = new Set([
      ...this.ast.functionBlocks.map((f) => f.name.toUpperCase()),
      ...(this.ast.interfaces ?? []).map((i) => i.name.toUpperCase()),
    ]);
    const input = (d: VarDeclaration, retain: boolean, shown: string) => {
      if (!/^%I/i.test(d.address ?? "")) return;
      if (!zero(d.initialValue))
        this.error(
          `${shown} is an input, read from the hardware every cycle: it has no initial value`,
          d,
        );
      if (retain)
        this.error(
          `${shown} is an input, read from the hardware every cycle: it cannot be RETAIN`,
          d,
        );
    };
    for (const { block, pou } of this.varBlocks()) {
      // the global a VAR_EXTERNAL names (an address written in a body is one: lower-direct-addresses) is checked there
      if (block.blockType === "VAR_EXTERNAL") continue;
      for (const d of block.declarations) {
        const struct = this.directMembers(d.type.name.toUpperCase());
        if (struct && d.initialValue?.kind === "StructInitializerExpression")
          for (const el of d.initialValue.elements)
            if (struct.has(el.name.toUpperCase()))
              this.error(
                `${struct.get(el.name.toUpperCase())!.names[0]} is at a direct address that every variable of ${d.type.name.toUpperCase()} shares: its initial value is the one its declaration gives`,
                el,
              );
        if (d.addressKind !== "direct" || !d.address) continue;
        const addr = d.address.replace(/\s+/g, "").toUpperCase();
        if (pou === "FUNCTION" || pou === "METHOD") {
          this.error(`AT is not allowed in a ${pou}`, d);
          continue;
        }
        input(d, block.isRetain, addr);
        const m = /^%([IQM])([BWDL])\d+\.\d+$/.exec(addr);
        if (m)
          this.error(
            `${addr}: only a bit address (%${m[1]}X) has a bit number`,
            d,
          );
        const t = d.type.name.toUpperCase();
        if (
          d.type.referenceKind === "none" &&
          (blockTypes.has(t) || STANDARD_FBS.test(t))
        )
          this.error(
            `a located variable cannot be a function block instance or an interface (${d.type.name})`,
            d,
          );
      }
    }
    for (const td of this.ast.types)
      if (td.definition.kind === "StructDefinition")
        for (const f of td.definition.fields)
          if (f.addressKind === "direct")
            input(
              f,
              false,
              (f.address ?? "").replace(/\s+/g, "").toUpperCase(),
            );
  }

  /**
   * A structure with relative locations (IEC 61131-3 6.4.4.7): its members share memory only in a STRUCT OVERLAP; a
   * block instance in it starts on a multiple of 8 bytes, as every instance does here.
   */
  private relative(): void {
    for (const td of this.ast.types) {
      const def = td.definition;
      if (
        def.kind !== "StructDefinition" ||
        !def.fields.some((f) => f.addressKind === "relative")
      )
        continue;
      type M = {
        name: string;
        byte: number;
        bit?: number;
        size: number;
        at: ASTNode;
      };
      const placed: M[] = [];
      const range = (m: M): [number, number] =>
        m.bit !== undefined
          ? [m.byte * 8 + m.bit, m.byte * 8 + m.bit + 1]
          : [m.byte * 8, (m.byte + m.size) * 8];
      const where = (m: M) =>
        m.bit !== undefined
          ? `%X${m.byte}.${m.bit}`
          : m.size > 1
            ? `%B${m.byte} to ${m.byte + m.size - 1}`
            : `%B${m.byte}`;
      for (const f of def.fields) {
        const a = /^%([XB])(\d+)(?:\.(\d+))?$/i.exec(
          (f.address ?? "").replace(/\s+/g, ""),
        );
        if (!a) continue;
        const byte = Number(a[2]),
          bit = a[1]!.toUpperCase() === "X" ? Number(a[3] ?? 0) : undefined;
        const size = this.types.sizeOf(f.type);
        f.names.forEach((n, i) => {
          const m: M = {
            name: f.declaredNames?.[i] ?? n,
            byte,
            ...(bit !== undefined && { bit }),
            size: size ?? 1,
            at: f,
          };
          if (this.types.holdsBlock(f.type) && byte % 8)
            this.error(
              `${m.name} AT %B${byte}: a function block instance starts on a multiple of 8 bytes here (%B0, %B8, %B16, ...)`,
              f,
            );
          if (!def.overlap && size !== undefined) {
            const [a0, a1] = range(m);
            const g = placed.find((x) => {
              const [b0, b1] = range(x);
              return a0 < b1 && b0 < a1;
            });
            if (g)
              this.error(
                `${td.name}: ${m.name} (${where(m)}) and ${g.name} (${where(g)}) overlap; members share memory only in a STRUCT OVERLAP (IEC 61131-3 6.4.4.7)`,
                f,
              );
          }
          placed.push(m);
        });
      }
    }
  }

  /** Calls that name what cannot be called there: a method's own name in its body is its result (CODESYS, Object:
   *  Method); a function cannot call a program (CODESYS, TwinCAT). */
  private calls(): void {
    for (const b of this.bodies()) {
      for (const s of b.body)
        walkAST(s, (n: ASTNode) => {
          if (n.kind !== "FunctionCallExpression") return;
          const c = n as Expression & { functionName: string };
          const name = c.functionName.toUpperCase();
          if (
            b.method &&
            name === b.method.name.toUpperCase() &&
            !this.varType(b.blocks, name) &&
            !this.pous.functions.has(name)
          )
            this.error(
              `Program name, function or function block instance expected instead of '${b.method.name}' (a method calls itself through THIS^.${b.method.name} or an instance)`,
              n,
            );
          if (
            b.kind === "FUNCTION" &&
            this.pous.programs.has(name) &&
            !this.varType(b.blocks, name)
          )
            this.error(
              `a function cannot call program ${this.pous.programs.get(name)}: programs and function blocks can (CODESYS, TwinCAT)`,
              n,
            );
        });
    }
  }
}
