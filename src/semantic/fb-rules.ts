// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2025 Autonomy / OpenPLC Project
/**
 * Function block rules checked on the AST (IEC 61131-3 Ed.3):
 *
 * - inheritance: EXTENDS, SUPER(), OVERRIDE, ABSTRACT, access specifiers
 *   (6.6.5.5 - 6.6.5.10, 6.6.7.2.5 - 6.6.7.2.11, 6.6.8.3);
 * - edge inputs `BOOL R_EDGE` / `BOOL F_EDGE` (6.6.3.2 item 13, Annex A
 *   `Edge_Decl`);
 * - temporaries, which live for one call only (6.5.2.1, 6.6.3.2 item 17,
 *   6.6.7.2.3 rule 4).
 *
 * A base block that is not in the compilation unit (one from a library
 * archive) is opaque here: rules that would need its declaration are skipped.
 */

import type {
  CompilationUnit,
  Expression,
  FunctionBlockDeclaration,
  FunctionCallExpression,
  MethodCallExpression,
  MethodDeclaration,
  PropertyDeclaration,
  Statement,
  VarBlock,
  VarDeclaration,
  VariableExpression,
  Visibility,
} from "../frontend/ast.js";
import { blockKeyword, walkAST } from "../ast-utils.js";
import type { SourceSpan } from "../types.js";
import { fbInterfaces, interfacePrototypes } from "./interface-utils.js";

export interface FbRuleError {
  message: string;
  span: SourceSpan;
  /**
   * A rule of the standard that CODESYS does not apply (it overrides without
   * the OVERRIDE keyword): reported as a warning so such programs still build.
   */
  warning?: true;
}

/** A variable of a block, with the section and block that declare it. */
interface DeclaredVar {
  owner: FunctionBlockDeclaration;
  block: VarBlock;
  decl: VarDeclaration;
}

/** Where a body runs: which block it belongs to, and as what. */
interface BodyContext {
  pou: "program" | "function" | "body" | "method" | "property";
  /** The block a body, method or property belongs to. */
  fb?: FunctionBlockDeclaration;
  method?: MethodDeclaration;
  stmts: Statement[];
  /** Names declared by the body itself (a method's or function's own variables). */
  own: Map<string, VarDeclaration>;
  /** Declared type of every name in reach, upper case. */
  types: Map<string, string>;
  /** The program whose body this is, upper case. */
  program?: string;
  /** The namespace the body is declared in, outermost first (absent: the global namespace). */
  namespace?: string[];
  /** Declared in a source no access specifier stops (CompileOptions.seesInside). */
  inside: boolean;
}

const LOOPS = new Set(["ForStatement", "WhileStatement", "RepeatStatement"]);

class Family {
  private readonly fbs = new Map<string, FunctionBlockDeclaration>();
  /** The blocks a linked library declares (from its manifest). */
  readonly fromLibrary = new Set<FunctionBlockDeclaration>();

  constructor(ast: CompilationUnit, programsByName = false) {
    for (const fb of ast.functionBlocks)
      this.fbs.set(fb.name.toUpperCase(), fb);
    // A program reached by its name (CODESYS, TwinCAT: `Prg.out`) is one
    // instance of itself, with a block's access rules for its variables.
    if (programsByName) {
      for (const prog of ast.programs) {
        if (this.fbs.has(prog.name.toUpperCase())) continue;
        this.fbs.set(prog.name.toUpperCase(), {
          ...prog,
          kind: "FunctionBlockDeclaration",
          methods: [],
          properties: [],
        } as unknown as FunctionBlockDeclaration);
      }
    }
    for (const fb of ast.libraryFunctionBlocks ?? []) {
      if (this.fbs.has(fb.name.toUpperCase())) continue;
      this.fbs.set(fb.name.toUpperCase(), fb);
      this.fromLibrary.add(fb);
    }
  }

  get(name: string | undefined): FunctionBlockDeclaration | undefined {
    return name === undefined ? undefined : this.fbs.get(name.toUpperCase());
  }

  /** The block followed by the blocks it EXTENDS that are known, nearest first. */
  lineage(fb: FunctionBlockDeclaration): FunctionBlockDeclaration[] {
    const out: FunctionBlockDeclaration[] = [];
    let current: FunctionBlockDeclaration | undefined = fb;
    while (current && !out.includes(current)) {
      out.push(current);
      current = this.get(current.extends);
    }
    return out;
  }

  bases(fb: FunctionBlockDeclaration): FunctionBlockDeclaration[] {
    return this.lineage(fb).slice(1);
  }

  /** Whether `fb` is `ancestor` or derives from it. */
  isOrDerives(
    fb: FunctionBlockDeclaration,
    ancestor: FunctionBlockDeclaration,
  ): boolean {
    return this.lineage(fb).includes(ancestor);
  }

  findVar(fb: FunctionBlockDeclaration, name: string): DeclaredVar | undefined {
    const upper = name.toUpperCase();
    for (const owner of this.lineage(fb)) {
      for (const block of owner.varBlocks) {
        for (const decl of block.declarations) {
          if (decl.names.some((n) => n.toUpperCase() === upper)) {
            return { owner, block, decl };
          }
        }
      }
    }
    return undefined;
  }

  findProperty(
    fb: FunctionBlockDeclaration,
    name: string,
  ):
    | { owner: FunctionBlockDeclaration; prop: PropertyDeclaration }
    | undefined {
    const upper = name.toUpperCase();
    for (const owner of this.lineage(fb)) {
      const prop = owner.properties.find((p) => p.name.toUpperCase() === upper);
      if (prop) return { owner, prop };
    }
    return undefined;
  }

  findMethod(
    fb: FunctionBlockDeclaration,
    name: string,
  ):
    | { owner: FunctionBlockDeclaration; method: MethodDeclaration }
    | undefined {
    const upper = name.toUpperCase();
    for (const owner of this.lineage(fb)) {
      const method = owner.methods.find((m) => m.name.toUpperCase() === upper);
      if (method) return { owner, method };
    }
    return undefined;
  }
}

/**
 * Whether code in namespace `from` reaches an INTERNAL member of `owner`:
 * "only accessible from within the NAMESPACE, in which the class is declared"
 * (IEC 61131-3 6.6.5.9, 6.6.5.10), a namespace nested in it included. A
 * library is a namespace of its own (CODESYS "Visibility Control": INTERNAL
 * is "limited to the namespace (library)"), so its INTERNAL members are out
 * of reach of a program.
 */
function internalReach(
  family: Family,
  owner: FunctionBlockDeclaration,
  from: readonly string[] | undefined,
): boolean {
  if (family.fromLibrary.has(owner)) return false;
  const own = (owner.declaredIn ?? []).map((n) => n.toUpperCase());
  const at = (from ?? []).map((n) => n.toUpperCase());
  return own.every((n, i) => at[i] === n);
}

/** A block's name as written, `N.FB` for one of a namespace, for messages. */
function shown(fb: FunctionBlockDeclaration): string {
  // A block of a namespace is lowered to N__C; an IEC identifier never holds
  // two underscores in a row (6.1.2), so the dotted name is unambiguous.
  return fb.name.split("__").join(".");
}

function addNames(map: Map<string, string>, blocks: readonly VarBlock[]): void {
  for (const block of blocks) {
    for (const decl of block.declarations) {
      // An array is reached through its elements (`arr[1].M()`).
      const type =
        decl.type.arrayDimensions !== undefined &&
        decl.type.elementTypeName !== undefined
          ? decl.type.elementTypeName
          : decl.type.name;
      for (const n of decl.names) map.set(n.toUpperCase(), type.toUpperCase());
    }
  }
}

function ownNames(blocks: readonly VarBlock[]): Map<string, VarDeclaration> {
  const map = new Map<string, VarDeclaration>();
  for (const block of blocks) {
    for (const decl of block.declarations) {
      for (const n of decl.names) map.set(n.toUpperCase(), decl);
    }
  }
  return map;
}

function bodies(
  ast: CompilationUnit,
  family: Family,
  programsByName = false,
  seesInside?: ReadonlySet<string>,
  programInstances: ReadonlyMap<string, string> = new Map(),
): BodyContext[] {
  const out: BodyContext[] = [];
  const isInside = (pou: { sourceSpan: SourceSpan }): boolean =>
    seesInside?.has(pou.sourceSpan.file) === true;
  // the programs, each the type of its own name, unless a variable takes it
  const named = (): Map<string, string> =>
    new Map(
      programsByName
        ? [
            ...ast.programs.map((p): [string, string] => [
              p.name.toUpperCase(),
              p.name.toUpperCase(),
            ]),
            ...programInstances,
          ]
        : ast.functionBlocks
            .filter((f) => f.ofProgram)
            .map((f): [string, string] => [
              f.name.toUpperCase(),
              f.name.toUpperCase(),
            ]),
    );
  for (const prog of ast.programs) {
    const types = named();
    addNames(types, prog.varBlocks);
    out.push({
      pou: "program",
      stmts: prog.body,
      own: ownNames(prog.varBlocks),
      types,
      program: prog.name.toUpperCase(),
      inside: isInside(prog),
      ...(prog.declaredIn ? { namespace: prog.declaredIn } : {}),
    });
  }
  for (const func of ast.functions) {
    const types = named();
    addNames(types, func.varBlocks);
    out.push({
      pou: "function",
      stmts: func.body,
      own: ownNames(func.varBlocks),
      types,
      inside: isInside(func),
      ...(func.declaredIn ? { namespace: func.declaredIn } : {}),
    });
  }
  for (const fb of ast.functionBlocks) {
    const fbTypes = named();
    for (const owner of family.lineage(fb).reverse())
      addNames(fbTypes, owner.varBlocks);
    const ns = {
      inside: isInside(fb),
      ...(fb.declaredIn ? { namespace: fb.declaredIn } : {}),
    };
    out.push({
      pou: "body",
      fb,
      stmts: fb.body,
      own: ownNames(fb.varBlocks),
      types: fbTypes,
      ...ns,
    });
    for (const method of fb.methods) {
      const types = new Map(fbTypes);
      addNames(types, method.varBlocks);
      out.push({
        pou: "method",
        fb,
        method,
        stmts: method.body,
        own: ownNames(method.varBlocks),
        types,
        ...ns,
      });
    }
    for (const prop of fb.properties) {
      for (const stmts of [prop.getter, prop.setter]) {
        if (stmts) {
          out.push({
            pou: "property",
            fb,
            stmts,
            own: new Map(),
            types: fbTypes,
            ...ns,
          });
        }
      }
    }
  }
  return out;
}

/** Each SUPER() body call in `stmts`, and whether it sits inside a loop. */
function superBodyCalls(
  stmts: readonly Statement[],
): Array<{ call: FunctionCallExpression; inLoop: boolean }> {
  const found: Array<{ call: FunctionCallExpression; inLoop: boolean }> = [];
  const visit = (node: Statement | Expression, inLoop: boolean): void => {
    walkAST(node, (n) => {
      if (n !== node && LOOPS.has(n.kind)) {
        visit(n as Statement, true);
        return false;
      }
      if (
        n.kind === "FunctionCallExpression" &&
        (n as FunctionCallExpression).functionName.toUpperCase() === "SUPER"
      ) {
        found.push({ call: n as FunctionCallExpression, inLoop });
      }
      return undefined;
    });
  };
  for (const stmt of stmts) visit(stmt, LOOPS.has(stmt.kind));
  return found;
}

/** Each `SUPER.member` / `SUPER.method()` use in `stmts`. */
const superMemberUses = (stmts: readonly Statement[]): SourceSpan[] =>
  pathsFrom("SUPER", stmts);

/** The calls and variables that begin with `root`: `THIS^.a`, `SUPER^.M()`. */
function pathsFrom(root: string, stmts: readonly Statement[]): SourceSpan[] {
  const spans: SourceSpan[] = [];
  for (const stmt of stmts) {
    walkAST(stmt, (n) => {
      if (
        n.kind === "FunctionCallExpression" &&
        (n as FunctionCallExpression).functionName
          .toUpperCase()
          .startsWith(`${root}.`)
      ) {
        spans.push(n.sourceSpan);
      } else if (
        n.kind === "VariableExpression" &&
        (n as VariableExpression).name.toUpperCase() === root
      ) {
        spans.push(n.sourceSpan);
      }
      return undefined;
    });
  }
  return spans;
}

const accessName = (v: Visibility): string => v;

export function checkFunctionBlockRules(
  ast: CompilationUnit,
  isFunctionBlockType: (name: string) => boolean,
  programsByName = false,
  seesInside?: ReadonlySet<string>,
  /** Instances of programs that the sources of `seesInside` reach by their names, with their programs' names. */
  programInstances: ReadonlyMap<string, string> = new Map(),
  codesys = false,
): FbRuleError[] {
  const errors: FbRuleError[] = [];
  const err = (message: string, span: SourceSpan, warning?: true): void => {
    errors.push(warning ? { message, span, warning } : { message, span });
  };
  const family = new Family(ast, programsByName);
  const contexts = bodies(
    ast,
    family,
    programsByName,
    seesInside,
    programInstances,
  );

  checkSectionQualifiers(ast, err);
  checkExtendsCycles(ast, family, err);
  checkClasses(ast, family, contexts, err);
  checkInstanceInitializers(ast, family, seesInside, err);
  checkDeclarations(ast, family, isFunctionBlockType, err);
  checkSuper(contexts, err);
  checkProperties(ast, family, err);
  checkProgramMembers(contexts, err);
  // whose local variables the others read (CODESYS "Variable: VAR")
  const programs = codesys ? ast.programs.map((p) => p.name.toUpperCase()) : [];
  checkMemberAccess(contexts, family, programInstances, new Set(programs), err);
  return errors;
}

/**
 * "The derived class is derived from its own base class, whether directly or
 * indirectly, i.e. recursion is not permitted" (IEC 61131-3 6.6.5.5.5 rule 3;
 * a function block's inheritance "is like the inheritance of classes",
 * 6.6.7.2.8).
 */
function checkExtendsCycles(
  ast: CompilationUnit,
  family: Family,
  err: (message: string, span: SourceSpan) => void,
): void {
  for (const fb of ast.functionBlocks) {
    const seen = new Set<FunctionBlockDeclaration>([fb]);
    let current = family.get(fb.extends);
    while (current !== undefined) {
      if (current === fb) {
        err(
          `${blockKeyword(fb)} '${fb.name}' is its own base, directly or indirectly: recursion is not permitted (IEC 61131-3 6.6.5.5.5 rule 3)`,
          fb.sourceSpan,
        );
        break;
      }
      if (seen.has(current)) break; // a cycle further up, reported there
      seen.add(current);
      current = family.get(current.extends);
    }
  }
}

/**
 * What makes a CLASS other than a function block (IEC 61131-3 6.6.5.2):
 * "Variables are only declared in the VAR section. The sections VAR_INPUT,
 * VAR_OUTPUT, VAR_IN_OUT, and VAR_TEMP are not allowed" (VAR_EXTERNAL is
 * Table 48 4a 4b); "A class has no body. A class may define only methods";
 * "A call of an instance of a class is not possible. Only the methods of a
 * class can be called"; and a class extends a class only (Table 48 6: "NOTE:
 * no inheritance from FB").
 */
function checkClasses(
  ast: CompilationUnit,
  family: Family,
  contexts: readonly BodyContext[],
  err: (message: string, span: SourceSpan) => void,
): void {
  for (const cls of ast.functionBlocks) {
    if (cls.isClass !== true) continue;
    for (const block of cls.varBlocks) {
      if (block.blockType === "VAR" || block.blockType === "VAR_EXTERNAL")
        continue;
      err(
        `CLASS '${cls.name}' declares variables in VAR and VAR_EXTERNAL sections only, not in ${block.blockType} (IEC 61131-3 6.6.5.2)`,
        block.sourceSpan,
      );
    }
    const first = cls.body[0];
    if (first !== undefined) {
      err(
        `CLASS '${cls.name}' has no body: a class defines only methods (IEC 61131-3 6.6.5.2)`,
        first.sourceSpan,
      );
    }
    for (const prop of cls.properties) {
      err(
        `CLASS '${cls.name}' defines only methods, not the property '${prop.name}' (IEC 61131-3 6.6.5.2)`,
        prop.sourceSpan,
      );
    }
    const base = family.get(cls.extends);
    if (base !== undefined && base.isClass !== true) {
      err(
        `CLASS '${cls.name}' extends a class only, not the FUNCTION_BLOCK '${base.name}' (IEC 61131-3 Table 48 6)`,
        cls.sourceSpan,
      );
    }
  }

  // No call of a class instance, in any body.
  const globals = new Map<string, string>();
  addNames(globals, ast.globalVarBlocks);
  for (const ctx of contexts) {
    const typeOf = (name: string): string | undefined =>
      ctx.types.get(name) ?? globals.get(name);
    for (const stmt of ctx.stmts) {
      walkAST(stmt, (n) => {
        if (n.kind !== "FunctionCallExpression") return;
        const call = n as FunctionCallExpression;
        const parts = call.functionName.toUpperCase().split(".");
        const head = parts[0] ?? "";
        let target: FunctionBlockDeclaration | undefined =
          head === "THIS"
            ? ctx.fb
            : head === "SUPER"
              ? family.get(ctx.fb?.extends)
              : family.get(typeOf(head));
        if (head === "THIS" || head === "SUPER") {
          // THIS() and SUPER() are the body calls checkSuper reports.
          if (parts.length === 1) return;
        }
        for (const member of parts.slice(1)) {
          if (target === undefined) return;
          const hit = family.findVar(target, member);
          // a method call (`inst.M()`) is no instance call
          if (hit === undefined) return;
          target = family.get(
            hit.decl.type.arrayDimensions !== undefined
              ? hit.decl.type.elementTypeName
              : hit.decl.type.name,
          );
        }
        if (target?.isClass === true) {
          err(
            `'${call.functionName}' is an instance of CLASS '${target.name}': a class instance is not called, only its methods are (IEC 61131-3 6.6.5.2)`,
            call.sourceSpan,
          );
        }
      });
    }
  }
}

/**
 * The initialization list of a function block or class instance names "the
 * inputs, outputs or public variables of the function block instance"
 * (IEC 61131-3 6.6.3.3, Table 41 2) and "the public variables of the class
 * instance" (6.6.5.3, Table 49 2): a variable the declaring POU could not
 * reach as `instance.name` has no initial value there either.
 */
function checkInstanceInitializers(
  ast: CompilationUnit,
  family: Family,
  seesInside: ReadonlySet<string> | undefined,
  err: (message: string, span: SourceSpan) => void,
): void {
  const reachable = (
    caller: FunctionBlockDeclaration | undefined,
    hit: DeclaredVar,
    from: readonly string[] | undefined,
    inside: boolean,
  ): boolean => {
    const t = hit.block.blockType;
    if (t === "VAR_INPUT" || t === "VAR_OUTPUT") return true;
    if (t !== "VAR") return false;
    const access = hit.block.access ?? "PROTECTED";
    if (access === "PUBLIC" || inside) return true;
    if (access === "INTERNAL") return internalReach(family, hit.owner, from);
    if (caller === undefined) return false;
    if (access === "PRIVATE") return caller === hit.owner;
    return family.isOrDerives(caller, hit.owner);
  };
  const visit = (
    caller: FunctionBlockDeclaration | undefined,
    from: readonly string[] | undefined,
    typeName: string | undefined,
    init: Expression | undefined,
    depth: number,
  ): void => {
    if (init === undefined || depth > 16) return;
    if (init.kind === "ArrayLiteralExpression") {
      for (const e of init.elements)
        visit(caller, from, typeName, e, depth + 1);
      return;
    }
    if (init.kind !== "StructInitializerExpression") return;
    const target = family.get(typeName);
    if (target === undefined || family.fromLibrary.has(target)) return;
    for (const element of init.elements) {
      const hit = family.findVar(target, element.name);
      if (hit === undefined) continue; // an unknown name is reported elsewhere
      if (
        reachable(
          caller,
          hit,
          from,
          seesInside?.has(element.sourceSpan.file) === true,
        )
      ) {
        visit(
          caller,
          from,
          hit.decl.type.arrayDimensions !== undefined
            ? hit.decl.type.elementTypeName
            : hit.decl.type.name,
          element.value,
          depth + 1,
        );
        continue;
      }
      const what =
        hit.block.blockType === "VAR"
          ? `a ${hit.block.access ?? "PROTECTED"}${hit.block.access === undefined ? " (the default)" : ""} variable`
          : `a ${hit.block.blockType} variable`;
      err(
        `'${element.name}' is ${what} of ${blockKeyword(hit.owner)} '${hit.owner.name}': an instance's initialization list gives initial values to its inputs, outputs and public variables only (IEC 61131-3 6.6.3.3, 6.6.5.3)`,
        element.sourceSpan,
      );
    }
  };
  const visitBlocks = (
    caller: FunctionBlockDeclaration | undefined,
    from: readonly string[] | undefined,
    blocks: readonly VarBlock[],
  ): void => {
    for (const block of blocks) {
      for (const decl of block.declarations) {
        if ((decl.type.referenceKind ?? "none") !== "none") continue;
        visit(
          caller,
          from,
          decl.type.arrayDimensions !== undefined
            ? decl.type.elementTypeName
            : decl.type.name,
          decl.initialValue,
          0,
        );
      }
    }
  };
  for (const prog of ast.programs)
    visitBlocks(undefined, prog.declaredIn, prog.varBlocks);
  for (const func of ast.functions)
    visitBlocks(undefined, func.declaredIn, func.varBlocks);
  for (const fb of ast.functionBlocks) {
    visitBlocks(fb, fb.declaredIn, fb.varBlocks);
    for (const m of fb.methods) visitBlocks(fb, fb.declaredIn, m.varBlocks);
  }
  for (const block of ast.globalVarBlocks)
    visitBlocks(undefined, block.declaredIn, [block]);
}

/** Access specifiers and edge qualifiers on declarations. */
function checkSectionQualifiers(
  ast: CompilationUnit,
  err: (message: string, span: SourceSpan) => void,
): void {
  const fbBlocks = new Set<VarBlock>();
  for (const fb of ast.functionBlocks)
    for (const b of fb.varBlocks) fbBlocks.add(b);

  const visitBlocks = (
    blocks: readonly VarBlock[],
    where: "function" | "method" | "program" | "fb" | "global",
  ): void => {
    for (const block of blocks) {
      if (block.access !== undefined) {
        if (block.blockType !== "VAR" || !fbBlocks.has(block)) {
          err(
            `Access specifier ${accessName(block.access)} is allowed only on a VAR section of a FUNCTION_BLOCK or CLASS, not on ${block.blockType}` +
              (where === "fb" ? "" : ` of a ${where.toUpperCase()}`) +
              ` (IEC 61131-3 6.6.5.10, 6.6.7.2.6)`,
            block.sourceSpan,
          );
        }
      }
      for (const decl of block.declarations) {
        if (decl.edge === undefined) continue;
        const span = decl.edgeSpan ?? decl.sourceSpan;
        if (block.blockType !== "VAR_INPUT") {
          err(
            `${decl.edge} qualifies an input only; '${decl.names.join(", ")}' is in ${block.blockType} (IEC 61131-3 Annex A Edge_Decl)`,
            span,
          );
        } else if (
          decl.type.name.toUpperCase() !== "BOOL" ||
          decl.type.arrayDimensions !== undefined ||
          (decl.type.referenceKind !== undefined &&
            decl.type.referenceKind !== "none")
        ) {
          err(
            `${decl.edge} applies to a BOOL input only; '${decl.names.join(", ")}' is ${decl.type.name} (IEC 61131-3 Annex A Edge_Decl)`,
            span,
          );
        } else if (decl.initialValue !== undefined) {
          err(
            `An ${decl.edge} input takes no initial value (IEC 61131-3 Annex A Edge_Decl); the edge memory starts as R_TRIG's and F_TRIG's M`,
            span,
          );
        } else if (where !== "fb" && where !== "program") {
          err(
            `${decl.edge} declares an implicit ${decl.edge === "R_EDGE" ? "R_TRIG" : "F_TRIG"} instance, which only a FUNCTION_BLOCK or a PROGRAM holds (IEC 61131-3 6.6.3.2 item 13, Table 47 6a 6b)`,
            span,
          );
        }
      }
    }
  };

  for (const prog of ast.programs) visitBlocks(prog.varBlocks, "program");
  for (const func of ast.functions) visitBlocks(func.varBlocks, "function");
  for (const fb of ast.functionBlocks) {
    visitBlocks(fb.varBlocks, "fb");
    for (const m of fb.methods) visitBlocks(m.varBlocks, "method");
  }
  for (const iface of ast.interfaces) {
    for (const m of iface.methods) visitBlocks(m.varBlocks, "method");
  }
  visitBlocks(ast.globalVarBlocks, "global");
}

/** Declaration rules of a block against the blocks it EXTENDS. */
function checkDeclarations(
  ast: CompilationUnit,
  family: Family,
  isFunctionBlockType: (name: string) => boolean,
  err: (message: string, span: SourceSpan, warning?: true) => void,
): void {
  for (const fb of ast.functionBlocks) {
    // 6.6.3.2 item 17: no function block instance among the temporaries.
    for (const block of fb.varBlocks) {
      if (block.blockType !== "VAR_TEMP") continue;
      for (const decl of block.declarations) {
        if (isFunctionBlockType(decl.type.elementTypeName ?? decl.type.name)) {
          err(
            `Function block instance '${decl.names.join(", ")}' cannot be declared in VAR_TEMP (IEC 61131-3 6.6.3.2 item 17): a temporary exists for one call only`,
            decl.sourceSpan,
          );
        }
      }
    }

    const bases = family.bases(fb);
    if (bases.length === 0) continue;

    // 6.6.7.2.9 rule 3: variable names unique across the block and its bases.
    for (const block of fb.varBlocks) {
      for (const decl of block.declarations) {
        for (const name of decl.names) {
          for (const base of bases) {
            const hit = family.findVar(base, name);
            if (hit && hit.owner === base) {
              err(
                `'${name}' is already a variable of base '${base.name}': the names of the variables in a base and a derived function block shall be unique (IEC 61131-3 6.6.7.2.9 rule 3)`,
                decl.sourceSpan,
              );
              break;
            }
          }
        }
      }
    }

    const ownAbstract = fb.isAbstract;
    for (const method of fb.methods) {
      // 6.6.5.5.5 rule 2: no method with the name of a base variable.
      const asVar = bases
        .map((b) => family.findVar(b, method.name))
        .find((v) => v !== undefined);
      if (asVar) {
        err(
          `Method '${method.name}' has the name of variable '${method.name}' of base '${asVar.owner.name}' (IEC 61131-3 6.6.5.5.5 rule 2)`,
          method.sourceSpan,
        );
      }
      const libraryBase = bases.find(
        (b) =>
          family.fromLibrary.has(b) &&
          (b.libraryVariables ?? []).includes(method.name.toUpperCase()),
      );
      if (!asVar && libraryBase !== undefined) {
        err(
          `Method '${method.name}' has the name of variable '${method.name}' of base '${libraryBase.name.toUpperCase()}' (IEC 61131-3 6.6.5.5.5 rule 2)`,
          method.sourceSpan,
        );
      }

      const inherited = bases
        .map((b) => family.findMethod(b, method.name))
        .find((m) => m !== undefined);

      if (method.isAbstract && method.isOverride) {
        err(
          `Method '${method.name}': ABSTRACT shall not be used with OVERRIDE (IEC 61131-3 6.6.5.8.3)`,
          method.sourceSpan,
        );
      }
      if (!inherited) continue;
      // Every block's FB_Init and FB_Exit runs, and FB_Reinit is the system's
      // to call: none is an override to be marked
      // (CODESYS "Method: FB_Init, FB_Reinit, FB_Exit"), see fb-lifecycle.ts.
      const upperName = method.name.toUpperCase();
      if (["FB_INIT", "FB_EXIT", "FB_REINIT"].includes(upperName)) continue;
      const base = inherited.method;
      if (base.visibility === "PRIVATE") {
        // 6.6.5.5.2 rule 1: a PRIVATE method is not inherited. A method of the
        // name would still take its place in the base's own calls (C++
        // virtual dispatch), so it is refused either way.
        err(
          method.isOverride
            ? `Method '${method.name}' of '${fb.name}' is marked OVERRIDE, but '${method.name}' of '${inherited.owner.name}' is PRIVATE and not inherited (IEC 61131-3 6.6.5.5.2 rule 1)`
            : `Method '${method.name}' in '${fb.name}' cannot override PRIVATE method '${method.name}' of '${inherited.owner.name.toUpperCase()}'.`,
          method.sourceSpan,
        );
        continue;
      }
      if (
        base.visibility === "INTERNAL" &&
        !internalReach(family, inherited.owner, fb.declaredIn)
      ) {
        // 6.6.5.5.2 rule 1: "INTERNAL methods are not inherited outside the
        // namespace", and one of its name would take its place.
        err(
          `Method '${method.name}' in '${fb.name}' cannot override INTERNAL method '${method.name}' of '${inherited.owner.name.toUpperCase()}' from outside its namespace (IEC 61131-3 6.6.5.5.2 rule 1).`,
          method.sourceSpan,
        );
        continue;
      }
      if (!method.isOverride && !base.isAbstract) {
        err(
          `Method '${method.name}' of '${fb.name}' replaces the method of '${inherited.owner.name}' without OVERRIDE; IEC 61131-3 6.6.5.5.3 rule 2 requires METHOD OVERRIDE`,
          method.sourceSpan,
          true,
        );
      }
      if (method.visibility !== base.visibility) {
        // An error, as CODESYS refuses the change too.
        err(
          `Method '${method.name}' of '${fb.name}' is ${method.visibility}, but the method it replaces in '${inherited.owner.name}' is ${base.visibility}; IEC 61131-3 6.6.5.5.3 rule 2 requires the same access specifier`,
          method.sourceSpan,
        );
      }
    }

    if (ownAbstract) continue;
    // 6.6.5.8.2: a non-abstract derived block implements every inherited
    // ABSTRACT method.
    const reported = new Set<string>();
    for (const base of bases) {
      for (const m of base.methods) {
        if (!m.isAbstract) continue;
        const impl = family.findMethod(fb, m.name);
        if (impl && !impl.method.isAbstract) continue;
        const key = m.name.toUpperCase();
        if (reported.has(key)) continue;
        reported.add(key);
        err(
          `${blockKeyword(fb)} '${fb.name}' does not implement ABSTRACT method '${m.name}' of '${base.name}' (IEC 61131-3 6.6.5.8.2)`,
          fb.sourceSpan,
        );
      }
    }
    // 6.6.5.8.3 / 6.6.6.4: the prototypes of an interface a base implements
    // (those the block names itself are checked with IMPLEMENTS).
    const own = new Set((fb.implements ?? []).map((n) => n.toUpperCase()));
    for (const iface of fbInterfaces(ast, fb.name)) {
      if (own.has(iface)) continue;
      for (const proto of interfacePrototypes(ast, iface)) {
        const impl = family.findMethod(fb, proto.method.name);
        if (impl && !impl.method.isAbstract) continue;
        const key = proto.method.name.toUpperCase();
        if (reported.has(key)) continue;
        reported.add(key);
        err(
          `${blockKeyword(fb)} '${fb.name}' does not implement method '${proto.method.name}' of INTERFACE '${proto.owner}', which it inherits (IEC 61131-3 6.6.5.8.3)`,
          fb.sourceSpan,
        );
      }
    }
  }
}

/**
 * PROPERTY ABSTRACT and FINAL (CODESYS "Object: Property": ABSTRACT "has a
 * missing implementation, and the implementation is provided by the derived
 * FB"; TwinCAT: FINAL "cannot be overwritten"), as those of a method
 * (IEC 61131-3 6.6.5.8.2, 6.6.5.5.4); and the variables a GET or SET may have
 * ("additional local variables", but no "additional input variables" or
 * "additional output variables").
 */
function checkProperties(
  ast: CompilationUnit,
  family: Family,
  err: (message: string, span: SourceSpan) => void,
): void {
  for (const fb of ast.functionBlocks) {
    const bases = family.lineage(fb).slice(1);
    for (const p of fb.properties) {
      const shown = `PROPERTY '${p.name}'`;
      if (p.isAbstract) {
        if (!fb.isAbstract)
          err(
            `${shown} is ABSTRACT but ${blockKeyword(fb)} '${fb.name}' is not: only an ABSTRACT function block has ABSTRACT properties`,
            p.sourceSpan,
          );
        if (p.isFinal)
          err(
            `${shown} of '${fb.name}' cannot be both ABSTRACT and FINAL`,
            p.sourceSpan,
          );
        const code = p.getter?.[0] ?? p.setter?.[0];
        if (code)
          err(
            `${shown} of '${fb.name}' is ABSTRACT and has no code of its own: a derived function block gives it`,
            code.sourceSpan,
          );
      }
      const final = bases.find((b) =>
        b.properties.some((q) => q.isFinal && sameName(q, p)),
      );
      if (final)
        err(
          `Cannot override FINAL property '${p.name}' of '${final.name}'`,
          p.sourceSpan,
        );
    }
    for (const m of fb.methods) {
      if (!m.accessorOf) continue;
      for (const b of m.varBlocks) {
        if (b.sourceSpan === m.sourceSpan) continue; // the value SET is given
        if (["VAR", "VAR_TEMP", "VAR_STAT"].includes(b.blockType)) continue;
        err(
          `The ${m.accessorOf} has no ${b.blockType}: only variables of its own, under VAR, VAR_TEMP or VAR_STAT`,
          b.sourceSpan,
        );
      }
    }
    if (fb.isAbstract) continue;
    const lineage = [fb, ...bases];
    const reported = new Set<string>();
    for (const base of bases)
      for (const p of base.properties) {
        const key = p.name.toUpperCase();
        if (!p.isAbstract || reported.has(key)) continue;
        const nearest = lineage
          .flatMap((b) => b.properties)
          .find((q) => sameName(q, p));
        if (!nearest?.isAbstract) continue;
        reported.add(key);
        err(
          `${blockKeyword(fb)} '${fb.name}' does not implement ABSTRACT property '${p.name}' of '${base.name}'`,
          fb.sourceSpan,
        );
      }
  }
}

const sameName = (a: { name: string }, b: { name: string }): boolean =>
  a.name.toUpperCase() === b.name.toUpperCase();

/** THIS "is available to all function blocks" (CODESYS "THIS"): a program's methods have none. */
function checkProgramMembers(
  contexts: readonly BodyContext[],
  err: (message: string, span: SourceSpan) => void,
): void {
  for (const ctx of contexts) {
    if (!ctx.fb?.ofProgram) continue;
    for (const span of pathsFrom("THIS", ctx.stmts))
      err(
        `THIS is the instance of a FUNCTION_BLOCK; a method or property of PROGRAM '${ctx.fb.name}' names its variables and methods directly`,
        span,
      );
  }
}

/** SUPER() and SUPER.member (6.6.5.7.3, 6.6.7.2.9). */
function checkSuper(
  contexts: readonly BodyContext[],
  err: (message: string, span: SourceSpan) => void,
): void {
  for (const ctx of contexts) {
    const calls = superBodyCalls(ctx.stmts);
    if (ctx.pou !== "body") {
      for (const { call } of calls) {
        err(
          ctx.pou === "method" || ctx.pou === "property"
            ? `SUPER() may only be called in the function block body, not in a method (IEC 61131-3 6.6.7.2.9 rule 5)`
            : `SUPER() calls the body of a base function block and is allowed only in the body of a derived FUNCTION_BLOCK (IEC 61131-3 6.6.7.2.9)`,
          call.sourceSpan,
        );
      }
    } else {
      calls.forEach(({ call, inLoop }, i) => {
        if (!ctx.fb?.extends) {
          err(
            `SUPER() needs a base: '${ctx.fb?.name ?? ""}' does not EXTEND a function block (IEC 61131-3 6.6.7.2.9)`,
            call.sourceSpan,
          );
          return;
        }
        if (call.arguments.length > 0) {
          err(
            `The call of SUPER() has no parameters (IEC 61131-3 6.6.7.2.9 rule 2)`,
            call.sourceSpan,
          );
        }
        if (inLoop) {
          err(
            `SUPER() shall not be in a loop (IEC 61131-3 6.6.7.2.9 rule 2)`,
            call.sourceSpan,
          );
        } else if (i > 0) {
          err(
            `SUPER() shall occur once in the function block body (IEC 61131-3 6.6.7.2.9 rule 2)`,
            call.sourceSpan,
          );
        }
      });
    }
    if (!ctx.fb?.extends) {
      for (const span of superMemberUses(ctx.stmts)) {
        err(
          ctx.fb
            ? `SUPER needs a base: '${ctx.fb.name}' does not EXTEND a function block (IEC 61131-3 6.6.5.7.3)`
            : `SUPER is available only in a derived FUNCTION_BLOCK (IEC 61131-3 6.6.5.7.3)`,
          span,
        );
      }
    }
  }
}

/**
 * Who may reach a variable or method: the access specifiers (6.6.5.9,
 * 6.6.5.10), the temporaries of a call (6.5.2.1, 6.6.7.2.3 rule 4) and the
 * edge inputs (6.6.7.2.3 rule 3).
 */
function checkMemberAccess(
  contexts: readonly BodyContext[],
  family: Family,
  programInstances: ReadonlyMap<string, string>,
  readable: ReadonlySet<string>,
  err: (message: string, span: SourceSpan) => void,
): void {
  const allowed = (
    caller: FunctionBlockDeclaration | undefined,
    owner: FunctionBlockDeclaration,
    access: Visibility | undefined,
    from: readonly string[] | undefined,
  ): boolean => {
    if (access === undefined || access === "PUBLIC") return true;
    if (access === "INTERNAL") return internalReach(family, owner, from);
    if (!caller) return false;
    if (access === "PRIVATE") return caller === owner;
    return family.isOrDerives(caller, owner);
  };

  for (const ctx of contexts) {
    // a program's body is inside it for its own methods and properties
    const own = ctx.program ? family.get(ctx.program) : undefined;
    const caller = ctx.fb ?? (own?.ofProgram ? own : undefined);
    const reportVar = (
      hit: DeclaredVar,
      name: string,
      span: SourceSpan,
      fromOutside: boolean,
    ): void => {
      if (hit.block.blockType === "VAR_TEMP") {
        if (fromOutside) {
          err(
            `'${name}' is a VAR_TEMP of '${hit.owner.name}': a temporary exists only during a call of the block and cannot be reached from outside (IEC 61131-3 6.5.2.1)`,
            span,
          );
        } else if (ctx.pou === "method" || ctx.pou === "property") {
          err(
            `'${name}' is a VAR_TEMP of the function block and is not available in a method (IEC 61131-3 6.6.7.2.3 rule 4)`,
            span,
          );
        } else if (caller !== hit.owner) {
          err(
            `'${name}' is a VAR_TEMP of base '${hit.owner.name}': it exists only during that block's own body (IEC 61131-3 6.5.2.1)`,
            span,
          );
        }
        return;
      }
      if (hit.decl.edge !== undefined && !fromOutside) {
        if (ctx.pou === "method" || ctx.pou === "property") {
          err(
            `'${name}' is a BOOL ${hit.decl.edge} input: a method has no access to an edge input (IEC 61131-3 6.6.7.2.3 rule 3)`,
            span,
          );
        } else if (caller !== hit.owner) {
          err(
            `'${name}' is a BOOL ${hit.decl.edge} input of base '${hit.owner.name}': its edge is detected in that block's body, so read it there (IEC 61131-3 6.6.3.2 item 13)`,
            span,
          );
        }
        return;
      }
      // A VAR section without an access specifier is PROTECTED (IEC 61131-3
      // 6.6.5.10; 6.6.7.2.6 for function blocks): only inputs and outputs
      // are reachable from outside the block.
      const access = hit.block.access ?? "PROTECTED";
      if (
        hit.block.blockType === "VAR" &&
        !ctx.inside &&
        !allowed(caller, hit.owner, access, ctx.namespace) &&
        // a program's own variables by its own name, in its body
        hit.owner.name.toUpperCase() !== ctx.program &&
        // another's: checkProgramLocals (analyzer.ts) reports what is not a read
        !(
          hit.block.access === undefined &&
          readable.has(hit.owner.name.toUpperCase())
        )
      ) {
        err(
          `'${name}' is ${access === "INTERNAL" ? "an" : "a"} ${access}${hit.block.access === undefined ? " (the default)" : ""} variable of '${shown(hit.owner)}' and cannot be accessed from ${caller ? `'${caller.name}'` : "here"} (IEC 61131-3 6.6.5.10)`,
          span,
        );
      }
    };

    const memberOf = (base: string): FunctionBlockDeclaration | undefined => {
      const upper = base.toUpperCase();
      if (upper === "THIS") return caller;
      if (upper === "SUPER") return family.get(caller?.extends);
      return family.get(ctx.types.get(upper));
    };

    // An instance's name is one for the sources of seesInside only.
    const nameless = (written: string, span: SourceSpan): boolean => {
      const upper = written.toUpperCase();
      if (
        ctx.inside ||
        ctx.types.get(upper) !== programInstances.get(upper) ||
        ctx.own.has(upper) ||
        !programInstances.has(upper)
      )
        return false;
      err(`Undeclared variable '${written}'`, span);
      return true;
    };

    for (const stmt of ctx.stmts) {
      walkAST(stmt, (n) => {
        if (
          n.kind === "FunctionCallExpression" &&
          nameless(
            (n as FunctionCallExpression).functionName.split(".")[0]!,
            n.sourceSpan,
          )
        )
          return undefined;
        if (n.kind === "VariableExpression") {
          const v = n as VariableExpression;
          const upper = v.name.toUpperCase();
          if (nameless(v.name, v.sourceSpan)) return undefined;
          const field = v.fieldAccess[0];
          if (field !== undefined) {
            const target = memberOf(v.name);
            if (target) {
              const hit = family.findVar(target, field);
              const outside = upper !== "THIS" && upper !== "SUPER";
              if (hit)
                reportVar(hit, `${v.name}.${field}`, v.sourceSpan, outside);
              // Further down the path (`o.mm.sub`): each member of a block is
              // reached from outside that block.
              let at = hit;
              let path = `${v.name}.${field}`;
              for (const next of v.fieldAccess.slice(1)) {
                if (at === undefined) break;
                const t = at.decl.type;
                const owner = family.get(
                  t.arrayDimensions !== undefined && t.elementTypeName
                    ? t.elementTypeName
                    : t.name,
                );
                if (owner === undefined) break;
                at = family.findVar(owner, next);
                path = `${path}.${next}`;
                if (at) reportVar(at, path, v.sourceSpan, true);
              }
              // A property's access specifier (6.6.5.9 applies to it as to
              // a method): read and written through its accessors.
              const found = hit
                ? undefined
                : family.findProperty(target, field);
              if (
                found !== undefined &&
                !ctx.inside &&
                !allowed(
                  caller,
                  found.owner,
                  found.prop.visibility,
                  ctx.namespace,
                )
              ) {
                const name = found.prop.name.toUpperCase();
                const owner = shown(found.owner).toUpperCase();
                err(
                  found.prop.visibility === "PRIVATE"
                    ? `Cannot access PRIVATE property '${name}' of '${owner}' from outside '${owner}'.`
                    : found.prop.visibility === "INTERNAL"
                      ? `Cannot access INTERNAL property '${name}' of '${owner}' from outside its namespace (IEC 61131-3 6.6.5.9).`
                      : `Cannot access PROTECTED property '${name}' of '${owner}' from '${caller ? caller.name.toUpperCase() : "PROGRAM"}'.`,
                  v.sourceSpan,
                );
              }
            }
          }
          if (
            caller &&
            upper !== "THIS" &&
            upper !== "SUPER" &&
            !ctx.own.has(upper)
          ) {
            const hit = family.findVar(caller, v.name);
            if (hit) reportVar(hit, v.name, v.sourceSpan, false);
          }
          return undefined;
        }
        let objName: string | undefined;
        let methodName: string | undefined;
        // `a.b.c(...)`: the block a member path reaches, each member on the
        // way reached from outside its block
        let reached: FunctionBlockDeclaration | undefined;
        if (n.kind === "FunctionCallExpression") {
          const fn = (n as FunctionCallExpression).functionName;
          const dot = fn.indexOf(".");
          if (dot > 0 && fn.indexOf(".", dot + 1) < 0) {
            objName = fn.substring(0, dot);
            methodName = fn.substring(dot + 1);
          } else if (dot > 0) {
            const parts = fn.split(".");
            let at = memberOf(parts[0]!);
            let path = parts[0]!;
            let outside =
              parts[0]!.toUpperCase() !== "THIS" &&
              parts[0]!.toUpperCase() !== "SUPER";
            for (const part of parts.slice(1, -1)) {
              if (at === undefined) break;
              const hit = family.findVar(at, part);
              path = `${path}.${part}`;
              if (hit === undefined) {
                at = undefined;
                break;
              }
              reportVar(hit, path, n.sourceSpan, outside);
              outside = true;
              const t = hit.decl.type;
              at = family.get(
                t.arrayDimensions !== undefined && t.elementTypeName
                  ? t.elementTypeName
                  : t.name,
              );
            }
            if (at !== undefined) {
              reached = at;
              objName = path;
              methodName = parts[parts.length - 1];
            }
          } else if (
            dot < 0 &&
            caller !== undefined &&
            family.findMethod(caller, fn) !== undefined
          ) {
            // A bare call of a method of the own block or a base.
            objName = "THIS";
            methodName = fn;
          } else if (
            caller !== undefined &&
            (n as FunctionCallExpression).instance === undefined &&
            !ctx.own.has(fn.toUpperCase())
          ) {
            // `t(...)`: an instance of the block or a base
            const hit = family.findVar(caller, fn);
            if (hit) reportVar(hit, fn, n.sourceSpan, false);
          }
        } else if (n.kind === "MethodCallExpression") {
          const mc = n as MethodCallExpression;
          if (
            mc.object.kind === "VariableExpression" &&
            mc.object.fieldAccess.length === 0 &&
            !mc.object.isDereference
          ) {
            objName = mc.object.name;
            methodName = mc.methodName;
          } else if (
            mc.object.kind === "VariableExpression" &&
            !mc.object.isDereference
          ) {
            // `a.b[1].c(...)`: the members on the way are judged as the
            // object, a VariableExpression of its own
            let at = memberOf(mc.object.name);
            for (const field of mc.object.fieldAccess) {
              const t = at && family.findVar(at, field)?.decl.type;
              at = family.get(
                t?.arrayDimensions !== undefined && t.elementTypeName
                  ? t.elementTypeName
                  : t?.name,
              );
            }
            if (at !== undefined) {
              reached = at;
              objName = [mc.object.name, ...mc.object.fieldAccess].join(".");
              methodName = mc.methodName;
            }
          }
        }
        if (objName === undefined || methodName === undefined) return undefined;
        const target = reached ?? memberOf(objName);
        if (!target) return undefined;
        const found = family.findMethod(target, methodName);
        if (found && ctx.inside) return undefined;
        if (!found) {
          // `o.t(...)`: a member of the block that is itself a block instance,
          // called; reached from outside as a read of it would be
          const hit = family.findVar(target, methodName);
          if (hit) {
            const outside =
              reached !== undefined ||
              (objName.toUpperCase() !== "THIS" &&
                objName.toUpperCase() !== "SUPER");
            reportVar(hit, `${objName}.${methodName}`, n.sourceSpan, outside);
          }
          return undefined;
        }
        const { owner, method } = found;
        // Through another instance (not THIS or SUPER), a PROTECTED method is
        // the caller's only on an instance of its own block or one derived
        // from it: an instance of a base is outside (IEC 61131-3 6.6.5.9, as
        // C++ protected access, which the generated call is).
        const viaOther =
          reached !== undefined ||
          (objName.toUpperCase() !== "THIS" &&
            objName.toUpperCase() !== "SUPER");
        const protectedViaBase =
          method.visibility === "PROTECTED" &&
          viaOther &&
          caller !== undefined &&
          !family.isOrDerives(target, caller);
        if (
          !protectedViaBase &&
          allowed(caller, owner, method.visibility, ctx.namespace)
        ) {
          return undefined;
        }
        err(
          method.visibility === "PRIVATE"
            ? `Cannot call PRIVATE method '${methodName.toUpperCase()}' of '${shown(owner).toUpperCase()}' from outside '${shown(owner).toUpperCase()}'.`
            : method.visibility === "INTERNAL"
              ? `Cannot call INTERNAL method '${methodName.toUpperCase()}' of '${shown(owner).toUpperCase()}' from outside its namespace (IEC 61131-3 6.6.5.9).`
              : `Cannot call PROTECTED method '${methodName.toUpperCase()}' of '${shown(owner).toUpperCase()}' from '${caller ? caller.name.toUpperCase() : "PROGRAM"}'.`,
          n.sourceSpan,
        );
        return undefined;
      });
    }
  }
}
