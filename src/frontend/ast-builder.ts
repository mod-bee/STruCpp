// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ CST to AST Builder
 *
 * This module converts the Chevrotain Concrete Syntax Tree (CST) produced by
 * the parser into the Abstract Syntax Tree (AST) defined in ast.ts.
 */

import { walkAST } from "../ast-utils.js";
import { directAddressName, normaliseDirectAddress } from "./direct-address.js";
import type { CstNode, IToken } from "chevrotain";
import type {
  NamespaceScoped,
  CompilationUnit,
  ProgramDeclaration,
  FunctionDeclaration,
  FunctionBlockDeclaration,
  InterfaceDeclaration,
  MethodDeclaration,
  PropertyDeclaration,
  Visibility,
  TypeDeclaration,
  TypeDefinition,
  StructDefinition,
  EnumDefinition,
  EnumMember,
  ArrayDefinition,
  ArrayDimension,
  SubrangeDefinition,
  ConfigurationDeclaration,
  VarConfigBlock,
  VarAccessBlock,
  VarAccessEntry,
  AccessPathStep,
  VarConfigEntry,
  VarConfigStep,
  ResourceDeclaration,
  TaskDeclaration,
  ProgramInstance,
  FbTaskAssociation,
  ProgramConnection,
  VarBlock,
  VarBlockType,
  VarDeclaration,
  TypeReference,
  ReferenceKind,
  Statement,
  Expression,
  LiteralExpression,
  VariableExpression,
  AccessStep,
  AssignmentStatement,
  RefAssignStatement,
  AssignmentAttemptStatement,
  RefExpression,
  DrefExpression,
  NewExpression,
  DeleteStatement,
  ArrayLiteralExpression,
  StructInitializerExpression,
  StructElementInitializer,
  FunctionCallExpression,
  MethodCallExpression,
  FunctionCallStatement,
  Argument,
  ASTNode,
  IfStatement,
  ElsifClause,
  ForStatement,
  WhileStatement,
  RepeatStatement,
  TryStatement,
  CaseStatement,
  CaseElement,
  CaseLabel,
  ExitStatement,
  ContinueStatement,
  ReturnStatement,
  ExternalCodePragma,
  BinaryOperator,
  UnaryOperator,
} from "./ast.js";
import { declaredImageOf } from "./lexer.js";
import { applyTypeDefaults, expandStringAliases } from "./type-defaults.js";
import type { SourceSpan } from "../types.js";

// =============================================================================
// CST Node Types (from Chevrotain parser)
// =============================================================================

interface CstChildren {
  [key: string]: (CstNode | IToken)[];
}

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Create a source span from a token.
 */
function tokenToSourceSpan(token: IToken): SourceSpan {
  return {
    file: "",
    startLine: token.startLine ?? 0,
    endLine: token.endLine ?? 0,
    startCol: token.startColumn ?? 0,
    endCol: token.endColumn ?? 0,
  };
}

/**
 * Create a source span from a CST node.
 */
function nodeToSourceSpan(node: CstNode): SourceSpan {
  return { ...cstSpan(node) };
}

/** Spans already computed, by CST node; callers get copies, since spans are changed later. */
const cstSpans = new WeakMap<CstNode, SourceSpan>();

/** The span of a CST node, computed once per node. */
function cstSpan(node: CstNode): SourceSpan {
  const known = cstSpans.get(node);
  if (known) return known;
  const span = computeCstSpan(node);
  cstSpans.set(node, span);
  return span;
}

function computeCstSpan(node: CstNode): SourceSpan {
  const children = node.children as CstChildren;
  let startLine = Number.MAX_SAFE_INTEGER;
  let endLine = 0;
  let startCol = Number.MAX_SAFE_INTEGER;
  let endCol = 0;

  for (const key of Object.keys(children)) {
    const childArray = children[key];
    if (!childArray) continue;
    for (const child of childArray) {
      if ("image" in child) {
        // It's a token
        const sl = child.startLine;
        const sc = child.startColumn ?? 0;
        if (
          sl !== undefined &&
          (sl < startLine || (sl === startLine && sc < startCol))
        ) {
          startLine = sl;
          startCol = sc;
        }
        const el = child.endLine;
        const ec = child.endColumn ?? 0;
        if (
          el !== undefined &&
          (el > endLine || (el === endLine && ec > endCol))
        ) {
          endLine = el;
          endCol = ec;
        }
      } else {
        // It's a CstNode — recurse to find nested tokens
        const subSpan = cstSpan(child);
        if (
          subSpan.startLine > 0 &&
          (subSpan.startLine < startLine ||
            (subSpan.startLine === startLine && subSpan.startCol < startCol))
        ) {
          startLine = subSpan.startLine;
          startCol = subSpan.startCol;
        }
        if (
          subSpan.endLine > endLine ||
          (subSpan.endLine === endLine && subSpan.endCol > endCol)
        ) {
          endLine = subSpan.endLine;
          endCol = subSpan.endCol;
        }
      }
    }
  }

  return {
    file: "",
    startLine: startLine === Number.MAX_SAFE_INTEGER ? 0 : startLine,
    endLine,
    startCol: startCol === Number.MAX_SAFE_INTEGER ? 0 : startCol,
    endCol,
  };
}

/** Type name of an anonymous enumeration until `lowerInlineTypes` names it. */
export const INLINE_ENUM_PLACEHOLDER = "__INLINE_ENUM";

/**
 * Widen a span so it starts at `token`.
 *
 * A type's prefix keywords (`POINTER TO`) are consumed by the enclosing rule,
 * not by the type's own rule, so the span built from the type's CST node alone
 * starts after them. Consumers slice the source by this span to read the type
 * as written, so the prefix must be inside it.
 */
function spanStartingAt(token: IToken, span: SourceSpan): SourceSpan {
  const line = token.startLine ?? 0;
  const col = token.startColumn ?? 0;
  const tokenFirst =
    line < span.startLine || (line === span.startLine && col < span.startCol);
  return tokenFirst ? { ...span, startLine: line, startCol: col } : span;
}

/**
 * Get the first token from a CST node children array.
 */
function getFirstToken(
  items: (CstNode | IToken)[] | undefined,
): IToken | undefined {
  if (!items || items.length === 0) return undefined;
  const first = items[0];
  if (first && "image" in first) return first;
  return undefined;
}

/**
 * Get the first CST node from a children array.
 */
/** The access specifier written on a VAR section (IEC 61131-3 §6.6.5.10). */
function varBlockAccess(children: CstChildren): Visibility | undefined {
  if (children.PUBLIC) return "PUBLIC";
  if (children.PRIVATE) return "PRIVATE";
  if (children.PROTECTED) return "PROTECTED";
  if (children.INTERNAL) return "INTERNAL";
  return undefined;
}

function getFirstNode(
  items: (CstNode | IToken)[] | undefined,
): CstNode | undefined {
  if (!items || items.length === 0) return undefined;
  const first = items[0];
  if (first && "children" in first) return first;
  return undefined;
}

/**
 * Get all CST nodes from a children array.
 */
function getAllNodes(items: (CstNode | IToken)[] | undefined): CstNode[] {
  if (!items) return [];
  return items.filter((item): item is CstNode => "children" in item);
}

/**
 * Get all tokens from a children array.
 */
function getAllTokens(items: (CstNode | IToken)[] | undefined): IToken[] {
  if (!items) return [];
  return items.filter((item): item is IToken => "image" in item);
}

/**
 * The written name of a `dataType` node, keeping the one qualifier the parser
 * admits — `__SYSTEM.AnyType`. Gated on `__SYSTEM` so a second Identifier from
 * anywhere else, like the length in `STRING(MAX_LEN)`, is left alone.
 */
/** The identifiers of a `qualifiedIdentifier` node, in order (`Standard.Timers` is ["Standard", "Timers"]). */
function qualifiedIdentifierNames(node: CstNode): string[] {
  return getAllTokens((node.children as CstChildren).Identifier)
    .sort((a, b) => a.startOffset - b.startOffset)
    .map((t) => t.image);
}

/** The words of `abstractOrFinal` or `methodModifier` nodes, upper-cased. */
function modifiersOf(
  nodes: CstChildren[string] | undefined,
): ReadonlySet<string> {
  return new Set(
    getAllNodes(nodes).flatMap((n) => Object.keys(n.children as CstChildren)),
  );
}

/** A method's or property's access specifier, PUBLIC when none is written. */
function memberVisibility(children: CstChildren): Visibility {
  const access = getFirstNode(children.memberAccess);
  const word = access && Object.keys(access.children as CstChildren)[0];
  return (word as Visibility | undefined) ?? "PUBLIC";
}

/** Whether a declaration's access specifier is INTERNAL (`FUNCTION INTERNAL f`, IEC 61131-3 6.9.2). */
function elementInternal(node: CstNode): boolean {
  const access = getAllNodes((node.children as CstChildren).elementAccess)[0];
  return !!access && !!(access.children as CstChildren).INTERNAL;
}

/** The namespaces a USING directive names, each split at its dots. */
function usingDirectiveNames(node: CstNode): string[][] {
  return getAllNodes((node.children as CstChildren).qualifiedIdentifier).map(
    qualifiedIdentifierNames,
  );
}

/** The tokens of a node, joined. */
function textOf(node: CstNode | undefined): string {
  const tokens: IToken[] = [];
  const visit = (n: CstNode): void => {
    for (const child of Object.values(n.children).flat())
      if ("image" in child) tokens.push(child);
      else visit(child);
  };
  if (node) visit(node);
  return tokens
    .sort((a, b) => a.startOffset - b.startOffset)
    .map((t) => t.image)
    .join("_");
}

/**
 * The written name of a `dataType` node with its qualifiers: one more
 * identifier for each Dot (`Standard.Timers.TON`, `__SYSTEM.AnyType`). The
 * identifiers after them, like the length in `STRING(MAX_LEN)`, are not part
 * of it.
 */
function qualifiedTypeName(children: CstChildren): string | undefined {
  const names = getAllTokens(children.Identifier).sort(
    (a, b) => a.startOffset - b.startOffset,
  );
  if (!names[0]) return undefined;
  const dots = getAllTokens(children.Dot).length;
  return names
    .slice(0, dots + 1)
    .map((t) => t.image)
    .join(".");
}

/**
 * Get the start offset of a CST node by finding its earliest token.
 */
function getNodeStartOffset(node: CstNode): number {
  const children = node.children as CstChildren;
  let minOffset = Number.MAX_SAFE_INTEGER;
  for (const key of Object.keys(children)) {
    const childArray = children[key];
    if (!childArray) continue;
    for (const child of childArray) {
      if ("image" in child) {
        // It's a token
        if (child.startOffset < minOffset) minOffset = child.startOffset;
      } else if ("children" in child) {
        // It's a CST node — recurse
        const childOffset = getNodeStartOffset(child);
        if (childOffset < minOffset) minOffset = childOffset;
      }
    }
  }
  return minOffset;
}

/**
 * Extract the identifier string from an identifierOrKeyword CST node.
 * The node contains either an Identifier token or one of the contextual keyword tokens
 * (SET, GET, ON, OVERRIDE, ABSTRACT, FINAL, the operator words, NULL).
 */
/** The token types an `identifierOrKeyword` node can hold, in check order. */
const IDENTIFIER_OR_KEYWORD_TOKENS = [
  "Identifier", // by far the most common, so checked first
  "SET",
  "GET",
  "ON",
  "OVERRIDE",
  "ABSTRACT",
  "FINAL",
  "AND",
  "OR",
  "AND_THEN",
  "OR_ELSE",
  "XOR",
  "NOT",
  "MOD",
  "NULL", // an enumeration member, e.g. CODESYS JSON Utilities' JSONType.NULL
] as const;

/** The token an `identifierOrKeyword` node holds, or undefined if malformed. */
function getIdentifierOrKeywordToken(node: CstNode): IToken | undefined {
  const children = node.children as CstChildren;
  for (const key of IDENTIFIER_OR_KEYWORD_TOKENS) {
    const token = getFirstToken(children[key]);
    if (token) return token;
  }
  return undefined;
}

function getIdentifierOrKeywordImage(node: CstNode): string {
  return getIdentifierOrKeywordToken(node)?.image ?? "";
}

/**
 * The spelling this identifier was given in source. Every name the compiler
 * matches on is folded (IEC 61131-3 §6.1.2); this is kept alongside for the
 * descriptor strings in `iec_typedesc.hpp`, which report a declared name.
 */
function getIdentifierOrKeywordDeclared(node: CstNode): string {
  const token = getIdentifierOrKeywordToken(node);
  return token ? declaredImageOf(token) : "";
}

/**
 * Extract all identifier strings from an array of identifierOrKeyword CST nodes.
 */
function getAllIdentifierOrKeywordImages(
  items: (CstNode | IToken)[] | undefined,
): string[] {
  if (!items) return [];
  const nodes = items.filter((item): item is CstNode => "children" in item);
  return nodes.map(getIdentifierOrKeywordImage);
}

/** As `getAllIdentifierOrKeywordImages`, but keeping the declared spelling. */
function getAllIdentifierOrKeywordDeclared(
  items: (CstNode | IToken)[] | undefined,
): string[] {
  if (!items) return [];
  const nodes = items.filter((item): item is CstNode => "children" in item);
  return nodes.map(getIdentifierOrKeywordDeclared);
}

/**
 * Span of every `identifierOrKeyword` node, positionally matching
 * {@link getAllIdentifierOrKeywordImages}.
 *
 * The lexer folds identifier case, so the AST's name is not the spelling the
 * user typed. A consumer that writes the declaration back out — the OpenPLC
 * Editor does — needs the span to read the original from the source.
 */
function getAllIdentifierOrKeywordSpans(
  items: (CstNode | IToken)[] | undefined,
): SourceSpan[] {
  if (!items) return [];
  return items
    .filter((item): item is CstNode => "children" in item)
    .map(nodeToSourceSpan);
}

/**
 * Upper bound on an array repetition count (`[N(value)]`).
 *
 * Repetition groups are expanded element by element, so the count directly sizes
 * the AST and the generated initialiser list. The limit is far above any
 * practical PLC array and exists only so a typo cannot exhaust memory.
 */
const MAX_ARRAY_REPETITION = 65536;

/**
 * True when an `arrayInitialElements` node is a repetition group `count(value)`
 * rather than a single value.
 */
function isRepetitionGroup(entry: CstNode): boolean {
  return (
    getFirstToken((entry.children as CstChildren).IntegerLiteral) !== undefined
  );
}

/**
 * Parse an IEC 61131-3 integer literal that may use based notation (16#FF, 8#77, 2#1010).
 */
function parseIECInteger(raw: string): number {
  const upper = raw.toUpperCase().replace(/_/g, "");
  if (upper.startsWith("16#")) return parseInt(upper.slice(3), 16);
  if (upper.startsWith("8#")) return parseInt(upper.slice(2), 8);
  if (upper.startsWith("2#")) return parseInt(upper.slice(2), 2);
  return parseInt(upper, 10);
}

/**
 * Parse an IEC 61131-3 numeric literal (integer or real) that may use based notation.
 * Handles 16#FF, 8#77, 2#1010, plain integers, and real literals (1.5, 1.5E10).
 */
function parseIECNumeric(raw: string): number {
  if (raw.includes(".") || /[eE]/.test(raw)) {
    return parseFloat(raw.replace(/_/g, ""));
  }
  return parseIECInteger(raw);
}

// =============================================================================
// AST Builder Class
// =============================================================================

/** `F(a := , b := 1)`: `a` is left out of the call. */
function omitEmptyInputs(root: ASTNode): void {
  walkAST(root, (n) => {
    if (
      n.kind !== "FunctionCallExpression" &&
      n.kind !== "MethodCallExpression"
    )
      return;
    const call = n as FunctionCallExpression | MethodCallExpression;
    const empty = (a: Argument): boolean => a.blank === true && !a.isOutput;
    if (!call.arguments.some(empty)) return;
    call.omitted = call.arguments.filter(empty);
    call.arguments = call.arguments.filter((a) => !empty(a));
  });
}

/** The target of an assignment: a variable, or a path from THIS or SUPER. */
function targetNodeOf(children: CstChildren): CstNode | undefined {
  return getFirstNode(children.variable) ?? getFirstNode(children.selfPlace);
}

/**
 * Builds an AST from a Chevrotain CST.
 */
export class ASTBuilder {
  /** `enumsAreInts`: see {@link collectGlobalConstants}. */
  constructor(private readonly enumsAreInts = false) {}

  /**
   * Map of constant names to their integer values, populated per POU.
   * Used by extractIntegerFromExpression to resolve array dimension bounds
   * that reference VAR CONSTANT declarations (e.g., ARRAY[0..n] where n is a constant).
   * Global constants (from compile options) are seeded first and persist across POUs.
   */
  private currentConstantMap: Map<string, number> = new Map();

  /** Global constants that persist across POU scans (never cleared). */
  private globalConstantMap: Map<string, number> = new Map();

  /** Seed a global constant for dimension resolution. */
  setGlobalConstant(name: string, value: number): void {
    this.globalConstantMap.set(name.toUpperCase(), value);
  }

  /**
   * Make the constants declared in raw CST varBlock nodes, and the global
   * ones, available in currentConstantMap.
   */
  private scanVarBlocksForConstants(varBlockNodes: CstNode[]): void {
    this.currentConstantMap = new Map(this.globalConstantMap);
    this.localConstants = new Set();
    this.addLocalConstants(varBlockNodes);
  }

  private addLocalConstants(varBlockNodes: CstNode[]): void {
    for (const [name, value] of this.integerConstants(varBlockNodes)) {
      this.currentConstantMap.set(name, value);
      this.localConstants.add(name);
    }
  }

  /** Integer values of the VAR ... CONSTANT declarations; each may use the ones before it. */
  private integerConstants(varBlockNodes: CstNode[]): Map<string, number> {
    const found = new Map<string, number>();
    for (const vbNode of varBlockNodes) {
      const vbChildren = vbNode.children as CstChildren;
      if (!vbChildren.CONSTANT) continue;
      for (const declNode of getAllNodes(vbChildren.varDeclaration)) {
        const declChildren = declNode.children as CstChildren;
        const names = getAllIdentifierOrKeywordImages(
          declChildren.identifierOrKeyword,
        );
        const initExprNode = getFirstNode(declChildren.initializerExpression);
        if (!initExprNode || names.length === 0) continue;
        const initChildren = initExprNode.children as CstChildren;
        // Only a lone scalar initialiser can be a dimension constant; a list or
        // a repetition group is an array initialiser.
        const entryNodes = getAllNodes(initChildren.arrayInitialElements);
        if (entryNodes.length !== 1 || isRepetitionGroup(entryNodes[0]!)) {
          continue;
        }
        const valueNode = getFirstNode(
          (entryNodes[0]!.children as CstChildren).expression,
        );
        if (!valueNode) continue;
        try {
          const expr = this.buildExpression(valueNode);
          const val = expr && this.evaluateConstantExpr(expr);
          if (val === undefined) continue;
          for (const name of names) {
            found.set(name.toUpperCase(), val);
            this.currentConstantMap.set(name.toUpperCase(), val);
          }
        } catch {
          // Skip unparseable initializers
        }
      }
    }
    return found;
  }

  /** The integer constants a source declares globally: top-level and CONFIGURATION VAR_GLOBAL CONSTANT. */
  collectGlobalConstants(cst: CstNode): Map<string, number> {
    const children = cst.children as CstChildren;
    const found = new Map<string, number>();
    // The file's, then each NAMESPACE's (IEC 61131-3 6.9), as NS.NAME: a
    // constant of a namespace may use the others of it unqualified.
    const walk = (
      scope: CstChildren,
      ns: string[],
      outer: string[][],
    ): void => {
      const usings = [
        ...outer,
        ...getAllNodes(scope.usingDirective).flatMap(usingDirectiveNames),
      ];
      this.constantScope = { ns, usings };
      this.currentConstantMap = new Map(this.globalConstantMap);
      this.localConstants = new Set();
      const prefix = ns.length ? `${ns.join(".").toUpperCase()}.` : "";
      const blocks = [
        ...getAllNodes(scope.varBlock),
        ...(ns.length
          ? []
          : getAllNodes(scope.configurationDeclaration).flatMap((c) =>
              getAllNodes((c.children as CstChildren).varBlock),
            )),
      ];
      for (const [name, value] of this.integerConstants(blocks)) {
        found.set(prefix + name, value);
      }
      for (const [name, value] of this.namedValueConstants(
        getAllNodes(scope.typeDeclaration),
      )) {
        found.set(prefix + name, value);
      }
      for (const node of getAllNodes(scope.namespaceDeclaration)) {
        const c = node.children as CstChildren;
        const qualified = getAllNodes(c.qualifiedIdentifier)[0];
        walk(
          c,
          [...ns, ...(qualified ? qualifiedIdentifierNames(qualified) : [])],
          usings,
        );
      }
    };
    walk(children, [], []);
    this.constantScope = { ns: [], usings: [] };
    return found;
  }

  /**
   * The values of the data types with named values (IEC 61131-3 6.4.4.3: `T : INT (A := 1, B)`), as `T.A`: they
   * are constants of their base type, so an array bound may be one. An enumeration without a base type has no
   * numeric value (6.4.4.2) and gives none, but with `enumsAreInts` (CODESYS: its base is INT) it does.
   */
  private namedValueConstants(typeNodes: CstNode[]): Map<string, number> {
    const found = new Map<string, number>();
    for (const node of typeNodes) {
      let decls: TypeDeclaration[];
      try {
        decls = this.buildTypeDeclarationBlock(node);
      } catch {
        continue;
      }
      for (const decl of decls) {
        const def = decl.definition;
        if (
          def.kind !== "EnumDefinition" ||
          (def.baseType === undefined && !this.enumsAreInts)
        )
          continue;
        let next = 0;
        for (const member of def.members) {
          const value =
            member.value !== undefined
              ? this.evaluateConstantExpr(member.value)
              : next;
          if (value === undefined) break;
          found.set(
            `${decl.name.toUpperCase()}.${member.name.toUpperCase()}`,
            value,
          );
          next = value + 1;
        }
      }
    }
    return found;
  }

  /**
   * Build a CompilationUnit from the root CST node.
   */
  buildCompilationUnit(cst: CstNode): CompilationUnit {
    const children = cst.children as CstChildren;
    const programs: ProgramDeclaration[] = [];
    const functions: FunctionDeclaration[] = [];
    const functionBlocks: FunctionBlockDeclaration[] = [];
    const interfaces: InterfaceDeclaration[] = [];
    const types: TypeDeclaration[] = [];
    const configurations: ConfigurationDeclaration[] = [];
    const globalVarBlocks: VarBlock[] = [];

    // The file, then each NAMESPACE in it (IEC 61131-3 6.9): a namespace's
    // members are tagged with its path and the USING directives in scope.
    const visit = (
      scope: CstChildren,
      ns: string[] | undefined,
      outerUsings: string[][],
      internalTo: string[] | undefined,
    ): void => {
      const usings = [
        ...outerUsings,
        ...getAllNodes(scope.usingDirective).flatMap(usingDirectiveNames),
      ];
      // The constants a declaration's array bounds and string lengths name
      // are looked up from where it is, with its own USING directives too.
      const at = <T>(node: CstNode | undefined, build: () => T): T => {
        this.constantScope = {
          ns: ns ?? [],
          usings: [
            ...usings,
            ...(node
              ? getAllNodes(
                  (node.children as CstChildren).usingDirective,
                ).flatMap(usingDirectiveNames)
              : []),
          ],
        };
        try {
          return build();
        } finally {
          this.constantScope = { ns: [], usings: [] };
        }
      };
      const tag = <T extends NamespaceScoped>(decl: T, node?: CstNode): T => {
        const all = [
          ...usings,
          ...(node
            ? getAllNodes(
                (node.children as CstChildren).usingDirective,
              ).flatMap(usingDirectiveNames)
            : []),
        ];
        if (ns) decl.namespace = ns;
        if (all.length > 0) decl.usings = all;
        // an element declared INTERNAL (IEC 61131-3 6.9.2, Figure 29): only
        // from within its own namespace; within an INTERNAL namespace the
        // stricter of the two limits holds ("the outside namespace can
        // additionally restrict the access")
        const own = node && ns && elementInternal(node) ? ns : undefined;
        const limit =
          own && (!internalTo || own.length > internalTo.length)
            ? own
            : internalTo;
        if (limit) decl.internalTo = limit;
        return decl;
      };

      for (const node of getAllNodes(scope.programDeclaration)) {
        programs.push(
          tag(
            at(node, () => this.buildProgramDeclaration(node)),
            node,
          ),
        );
      }
      for (const node of getAllNodes(scope.functionDeclaration)) {
        functions.push(
          tag(
            at(node, () => this.buildFunctionDeclaration(node)),
            node,
          ),
        );
      }
      for (const node of [
        ...getAllNodes(scope.functionBlockDeclaration),
        ...getAllNodes(scope.classDeclaration),
      ]) {
        functionBlocks.push(
          tag(
            at(node, () => this.buildFunctionBlockDeclaration(node)),
            node,
          ),
        );
      }
      for (const node of getAllNodes(scope.interfaceDeclaration)) {
        interfaces.push(
          tag(
            at(node, () => this.buildInterfaceDeclaration(node)),
            node,
          ),
        );
      }

      // Outside a POU only the global constants are visible.
      this.scanVarBlocksForConstants([]);

      // TYPE...END_TYPE blocks can contain multiple types
      for (const node of getAllNodes(scope.typeDeclaration)) {
        types.push(
          ...at(undefined, () => this.buildTypeDeclarationBlock(node)).map(
            (t) => tag(t, node),
          ),
        );
      }

      // Top-level VAR_GLOBAL blocks (GVL files)
      for (const node of getAllNodes(scope.varBlock)) {
        globalVarBlocks.push(
          tag(at(undefined, () => this.buildVarBlock(node))),
        );
      }

      for (const node of getAllNodes(scope.namespaceDeclaration)) {
        const c = node.children as CstChildren;
        const qualified = getAllNodes(c.qualifiedIdentifier)[0];
        // as written (`Standard.Timers`): every comparison of paths folds case
        const path = [
          ...(ns ?? []),
          ...(qualified
            ? getAllTokens((qualified.children as CstChildren).Identifier)
                .sort((x, y) => x.startOffset - y.startOffset)
                .map(declaredImageOf)
            : []),
        ];
        // An INTERNAL namespace's members are accessible in the namespace one
        // level above it (Table 64, 1b); the deepest such limit holds.
        const limit = c.INTERNAL ? path.slice(0, -1) : undefined;
        visit(
          c,
          path,
          usings,
          limit && (!internalTo || limit.length > internalTo.length)
            ? limit
            : internalTo,
        );
      }
    };
    visit(children, undefined, [], undefined);

    // Process configuration declarations
    for (const node of getAllNodes(children.configurationDeclaration)) {
      configurations.push(this.buildConfigurationDeclaration(node));
    }
    const varConfigBlocks = getAllNodes(children.varConfigBlock).map((n) =>
      this.buildVarConfigBlock(n),
    );

    const unit: CompilationUnit = {
      kind: "CompilationUnit",
      sourceSpan: nodeToSourceSpan(cst),
      programs,
      functions,
      functionBlocks,
      interfaces,
      types,
      configurations,
      globalVarBlocks,
      ...(varConfigBlocks.length > 0 ? { varConfigBlocks } : {}),
    };
    applyTypeDefaults(unit);
    expandStringAliases(unit);
    return unit;
  }

  /** VAR_CONFIG ... END_VAR. */
  buildVarConfigBlock(node: CstNode, configuration?: string): VarConfigBlock {
    const children = node.children as CstChildren;
    return {
      kind: "VarConfigBlock",
      sourceSpan: nodeToSourceSpan(node),
      entries: getAllNodes(children.varConfigEntry).map((e) =>
        this.buildVarConfigEntry(e),
      ),
      ...(configuration !== undefined ? { configuration } : {}),
    };
  }

  private buildVarConfigEntry(node: CstNode): VarConfigEntry {
    const children = node.children as CstChildren;
    const pathNode = getFirstNode(children.configPath)!;
    const pc = pathNode.children as CstChildren;
    const at = (s: SourceSpan): number => s.startLine * 1_000_000 + s.startCol;
    const steps: { pos: number; step: VarConfigStep }[] = [];
    for (const n of getAllNodes(pc.identifierOrKeyword)) {
      const sourceSpan = nodeToSourceSpan(n);
      steps.push({
        pos: at(sourceSpan),
        step: {
          name: getIdentifierOrKeywordImage(n),
          declaredName: getIdentifierOrKeywordDeclared(n),
          sourceSpan,
        },
      });
    }
    // The subscripts of each [ ... ]: the expressions between it and its ].
    const opens = getAllTokens(pc.LBracket);
    const closes = getAllTokens(pc.RBracket);
    const exprs = getAllNodes(pc.expression).map((n) => ({
      n,
      pos: at(nodeToSourceSpan(n)),
    }));
    opens.forEach((open, i) => {
      const close = closes[i]!;
      const from = at(tokenToSourceSpan(open));
      const to = at(tokenToSourceSpan(close));
      steps.push({
        pos: from,
        step: {
          subscripts: exprs
            .filter((e) => e.pos > from && e.pos < to)
            .map((e) => this.buildExpression(e.n))
            .filter((x): x is Expression => x !== undefined),
          sourceSpan: spanStartingAt(open, tokenToSourceSpan(close)),
        },
      });
    });
    steps.sort((a, b) => a.pos - b.pos);
    const declaration = this.buildVarDeclaration(
      getFirstNode(children.varDeclaration)!,
    );
    // The declaration has no names of its own; a direct address does not name
    // it (6.5.5.3's `AT %IB12 : REAL;` form is a declaration, not this).
    delete declaration.anonymousAt;
    declaration.names = [];
    declaration.declaredNames = [];
    return {
      kind: "VarConfigEntry",
      sourceSpan: nodeToSourceSpan(node),
      path: steps.map((s) => s.step),
      declaration,
    };
  }

  /** VAR_ACCESS ... END_VAR. */
  buildVarAccessBlock(node: CstNode): VarAccessBlock {
    const children = node.children as CstChildren;
    return {
      kind: "VarAccessBlock",
      sourceSpan: nodeToSourceSpan(node),
      entries: getAllNodes(children.varAccessEntry).map((e) =>
        this.buildVarAccessEntry(e),
      ),
    };
  }

  private buildVarAccessEntry(node: CstNode): VarAccessEntry {
    const children = node.children as CstChildren;
    const nameNode = getFirstNode(children.identifierOrKeyword)!;
    const pc = getFirstNode(children.accessPath)!.children as CstChildren;
    const at = (s: SourceSpan): number => s.startLine * 1_000_000 + s.startCol;
    const steps: { pos: number; step: AccessPathStep }[] = [];
    for (const n of getAllNodes(pc.identifierOrKeyword)) {
      const sourceSpan = nodeToSourceSpan(n);
      steps.push({
        pos: at(sourceSpan),
        step: {
          name: getIdentifierOrKeywordImage(n),
          declaredName: getIdentifierOrKeywordDeclared(n),
          sourceSpan,
        },
      });
    }
    for (const t of getAllTokens(pc.DirectAddress)) {
      const sourceSpan = tokenToSourceSpan(t);
      steps.push({
        pos: at(sourceSpan),
        step: { direct: t.image, sourceSpan },
      });
    }
    for (const t of [
      ...getAllTokens(pc.PartialAccess),
      ...getAllTokens(pc.IntegerLiteral),
    ]) {
      const sourceSpan = tokenToSourceSpan(t);
      steps.push({
        pos: at(sourceSpan),
        step: { partial: t.image, sourceSpan },
      });
    }
    // The subscripts of each [ ... ]: the expressions between it and its ].
    const opens = getAllTokens(pc.LBracket);
    const closes = getAllTokens(pc.RBracket);
    const exprs = getAllNodes(pc.expression).map((n) => ({
      n,
      pos: at(nodeToSourceSpan(n)),
    }));
    opens.forEach((open, i) => {
      const close = closes[i]!;
      const from = at(tokenToSourceSpan(open));
      const to = at(tokenToSourceSpan(close));
      steps.push({
        pos: from,
        step: {
          subscripts: exprs
            .filter((e) => e.pos > from && e.pos < to)
            .map((e) => this.buildExpression(e.n))
            .filter((x): x is Expression => x !== undefined),
          sourceSpan: spanStartingAt(open, tokenToSourceSpan(close)),
        },
      });
    });
    steps.sort((a, b) => a.pos - b.pos);
    const direction = getAllTokens(children.READ_WRITE).length
      ? "READ_WRITE"
      : getAllTokens(children.READ_ONLY).length
        ? "READ_ONLY"
        : undefined;
    return {
      kind: "VarAccessEntry",
      sourceSpan: nodeToSourceSpan(node),
      name: getIdentifierOrKeywordImage(nameNode),
      declaredName: getIdentifierOrKeywordDeclared(nameNode),
      path: steps.map((s) => s.step),
      type: this.buildTypeReference(getFirstNode(children.dataType)!),
      ...(direction ? { direction } : {}),
    };
  }

  /**
   * Build a ProgramDeclaration from a CST node.
   */
  buildProgramDeclaration(node: CstNode): ProgramDeclaration {
    return this.buildProgramDeclarationBody(node);
  }

  private buildProgramDeclarationBody(node: CstNode): ProgramDeclaration {
    const children = node.children as CstChildren;
    const nameToken = getAllTokens(children.Identifier)[0];
    const name = nameToken?.image ?? "";
    const declaredName = nameToken ? declaredImageOf(nameToken) : "";

    // Scan for constants before building var blocks (for array dimension resolution)
    this.scanVarBlocksForConstants(getAllNodes(children.varBlock));

    const varBlocks: VarBlock[] = [];
    for (const varBlockNode of getAllNodes(children.varBlock)) {
      varBlocks.push(this.buildVarBlock(varBlockNode));
    }
    const varAccessBlocks = getAllNodes(children.varAccessBlock).map((n) =>
      this.buildVarAccessBlock(n),
    );
    const { methods, properties } = this.buildMembers(children, name);

    const body: Statement[] = [];
    // Statements are wrapped in a statementList node
    const stmtListNode = getFirstNode(children.statementList);
    if (stmtListNode) {
      const stmtListChildren = stmtListNode.children as CstChildren;
      for (const stmtNode of getAllNodes(stmtListChildren.statement)) {
        const stmt = this.buildStatement(stmtNode);
        if (stmt) body.push(...(Array.isArray(stmt) ? stmt : [stmt]));
      }
    }

    return {
      kind: "ProgramDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      declaredName,
      varBlocks,
      ...(varAccessBlocks.length > 0 ? { varAccessBlocks } : {}),
      ...(methods.length > 0 || properties.length > 0
        ? { methods, properties }
        : {}),
      body,
    };
  }

  /**
   * Build a FunctionDeclaration from a CST node.
   */
  buildFunctionDeclaration(node: CstNode): FunctionDeclaration {
    return this.buildFunctionDeclarationBody(node);
  }

  private buildFunctionDeclarationBody(node: CstNode): FunctionDeclaration {
    const children = node.children as CstChildren;
    // Function name comes from identifierOrKeyword (allows OVERRIDE etc. as names)
    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);
    const name = idOrKwNodes[0]
      ? getIdentifierOrKeywordImage(idOrKwNodes[0])
      : "";
    const declaredName = idOrKwNodes[0]
      ? getIdentifierOrKeywordDeclared(idOrKwNodes[0])
      : "";

    // VOID if no return type specified
    const returnType: TypeReference = this.writtenType(children) ?? {
      kind: "TypeReference",
      sourceSpan: nodeToSourceSpan(node),
      name: "VOID",
      isReference: false,
      referenceKind: "none",
    };

    // Scan for constants before building var blocks (for array dimension resolution)
    this.scanVarBlocksForConstants(getAllNodes(children.varBlock));

    const varBlocks: VarBlock[] = [];
    for (const varBlockNode of getAllNodes(children.varBlock)) {
      varBlocks.push(this.buildVarBlock(varBlockNode));
    }

    const body: Statement[] = [];
    // Statements are wrapped in a statementList node
    const stmtListNode = getFirstNode(children.statementList);
    if (stmtListNode) {
      const stmtListChildren = stmtListNode.children as CstChildren;
      for (const stmtNode of getAllNodes(stmtListChildren.statement)) {
        const stmt = this.buildStatement(stmtNode);
        if (stmt) body.push(...(Array.isArray(stmt) ? stmt : [stmt]));
      }
    }

    return {
      kind: "FunctionDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      declaredName,
      returnType,
      varBlocks,
      body,
    };
  }

  /**
   * Build a FunctionBlockDeclaration from a CST node.
   */
  buildFunctionBlockDeclaration(node: CstNode): FunctionBlockDeclaration {
    return this.buildFunctionBlockDeclarationBody(node);
  }

  private buildFunctionBlockDeclarationBody(
    node: CstNode,
  ): FunctionBlockDeclaration {
    const children = node.children as CstChildren;

    // FB name comes from identifierOrKeyword subrule (allows contextual keywords as names)
    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);
    const name = idOrKwNodes[0]
      ? getIdentifierOrKeywordImage(idOrKwNodes[0])
      : "";
    const declaredName = idOrKwNodes[0]
      ? getIdentifierOrKeywordDeclared(idOrKwNodes[0])
      : "";

    // Check for ABSTRACT/FINAL modifiers
    const modifiers = modifiersOf(children.abstractOrFinal);
    const isAbstract = modifiers.has("ABSTRACT");
    const isFinal = modifiers.has("FINAL");

    // EXTENDS and IMPLEMENTS name blocks and interfaces, qualified or not
    const dotted = (n: CstNode): string =>
      qualifiedIdentifierNames(n).join(".");
    let extendsName: string | undefined;
    const extendsNode = getAllNodes(children.extendsName)[0];
    if (extendsNode) extendsName = dotted(extendsNode);

    let implementsList: string[] | undefined;
    if (children.IMPLEMENTS) {
      const implNames = getAllNodes(children.implementsName).map(dotted);
      if (implNames.length > 0) {
        implementsList = implNames;
      }
    }

    // Scan for constants before building var blocks (for array dimension resolution)
    this.scanVarBlocksForConstants(getAllNodes(children.varBlock));

    const varBlocks: VarBlock[] = [];
    for (const varBlockNode of getAllNodes(children.varBlock)) {
      varBlocks.push(this.buildVarBlock(varBlockNode));
    }

    const { methods, properties } = this.buildMembers(children, name);

    const body: Statement[] = [];
    // Statements are wrapped in a statementList node
    const stmtListNode = getFirstNode(children.statementList);
    if (stmtListNode) {
      const stmtListChildren = stmtListNode.children as CstChildren;
      for (const stmtNode of getAllNodes(stmtListChildren.statement)) {
        const stmt = this.buildStatement(stmtNode);
        if (stmt) body.push(...(Array.isArray(stmt) ? stmt : [stmt]));
      }
    }

    return {
      kind: "FunctionBlockDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      declaredName,
      ...(children.CLASS !== undefined ? { isClass: true } : {}),
      isAbstract,
      isFinal,
      varBlocks,
      methods,
      properties,
      body,
      ...(extendsName !== undefined ? { extends: extendsName } : {}),
      ...(implementsList !== undefined ? { implements: implementsList } : {}),
    };
  }

  /**
   * Build an InterfaceDeclaration from a CST node.
   */
  buildInterfaceDeclaration(node: CstNode): InterfaceDeclaration {
    return this.buildInterfaceDeclarationBody(node);
  }

  private buildInterfaceDeclarationBody(node: CstNode): InterfaceDeclaration {
    const children = node.children as CstChildren;
    const allIdentifiers = getAllTokens(children.Identifier);
    const name = allIdentifiers[0]?.image ?? "";
    const declaredName = allIdentifiers[0]
      ? declaredImageOf(allIdentifiers[0])
      : "";

    // An interface has no constants of its own: only the global ones are visible.
    this.scanVarBlocksForConstants([]);

    // Check for EXTENDS clause
    let extendsList: string[] | undefined;
    if (children.EXTENDS) {
      // `__SYSTEM.IQueryInterface` adds nothing: every interface is queryable.
      const extNames = getAllNodes(children.interfaceBase)
        .map((n) => qualifiedIdentifierNames(n).join("."))
        .filter((n) => n.toUpperCase() !== "__SYSTEM.IQUERYINTERFACE");

      if (extNames.length > 0) {
        extendsList = extNames;
      }
    }

    // Build interface methods
    const methods: MethodDeclaration[] = [];
    for (const methodNode of getAllNodes(children.interfaceMethodDeclaration)) {
      methods.push(this.buildInterfaceMethodDeclaration(methodNode));
    }

    // Property prototypes: with neither GET nor SET written, both (CODESYS
    // creates an interface property with both accessors).
    const properties = getAllNodes(children.propertyDeclaration).map((p) => {
      const prop = this.buildPropertyDeclaration(p);
      if (prop.getter === undefined && prop.setter === undefined) {
        return { ...prop, getter: [], setter: [] };
      }
      return prop;
    });

    return {
      kind: "InterfaceDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      declaredName,
      methods,
      ...(extendsList !== undefined ? { extends: extendsList } : {}),
      properties,
    };
  }

  /**
   * Build a MethodDeclaration from an interface method CST node.
   * Interface methods are implicitly public and abstract.
   */
  buildInterfaceMethodDeclaration(node: CstNode): MethodDeclaration {
    return this.buildInterfaceMethodDeclarationBody(node);
  }

  private buildInterfaceMethodDeclarationBody(
    node: CstNode,
  ): MethodDeclaration {
    const children = node.children as CstChildren;
    const nameToken = getAllTokens(children.methodName)[0];
    const name = nameToken?.image ?? "";
    const declaredName = nameToken ? declaredImageOf(nameToken) : "";

    // Optional return type
    const returnType = this.writtenType(children);

    // VAR blocks (VAR_INPUT)
    const varBlocks: VarBlock[] = [];
    for (const varBlockNode of getAllNodes(children.varBlock)) {
      varBlocks.push(this.buildVarBlock(varBlockNode));
    }

    return {
      kind: "MethodDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      declaredName,
      visibility: "PUBLIC",
      isAbstract: true,
      isFinal: false,
      isOverride: false,
      varBlocks,
      body: [],
      ...(returnType !== undefined ? { returnType } : {}),
    };
  }

  /**
   * Build a MethodDeclaration from a methodDeclaration CST node.
   */
  buildMethodDeclaration(node: CstNode): MethodDeclaration {
    // a method's own constants, over its block's
    const saved = [this.currentConstantMap, this.localConstants] as const;
    this.currentConstantMap = new Map(this.currentConstantMap);
    this.localConstants = new Set(this.localConstants);
    this.addLocalConstants(
      getAllNodes((node.children as CstChildren).methodVarBlock),
    );
    const method = this.buildMethodDeclarationBody(node);
    [this.currentConstantMap, this.localConstants] = saved;
    const usings = getAllNodes(
      (node.children as CstChildren).usingDirective,
    ).flatMap(usingDirectiveNames);
    if (usings.length > 0) method.usings = usings;
    return method;
  }

  private buildMethodDeclarationBody(node: CstNode): MethodDeclaration {
    const children = node.children as CstChildren;
    const nameToken = getAllTokens(children.methodName)[0];
    const name = nameToken?.image ?? "";
    const declaredName = nameToken ? declaredImageOf(nameToken) : "";

    // Access specifier: PUBLIC when none is written, as in CODESYS and
    // TwinCAT ("Object: Method": "PUBLIC ... corresponds to having no access
    // modifier"); IEC 61131-3 6.6.5.9 makes it PROTECTED.
    const visibility = memberVisibility(children);

    // Modifiers
    const modifiers = modifiersOf(children.methodModifier);
    const isAbstract = modifiers.has("ABSTRACT");
    const isFinal = modifiers.has("FINAL");
    const isOverride = modifiers.has("OVERRIDE");

    // Optional return type
    const returnType = this.writtenType(children);

    // VAR blocks (uses methodVarBlock which supports VAR_INST)
    const varBlocks: VarBlock[] = [];
    for (const varBlockNode of getAllNodes(children.methodVarBlock)) {
      varBlocks.push(this.buildMethodVarBlock(varBlockNode));
    }

    // Method body
    const body: Statement[] = [];
    const stmtListNode = getFirstNode(children.statementList);
    if (stmtListNode) {
      const stmtListChildren = stmtListNode.children as CstChildren;
      for (const stmtNode of getAllNodes(stmtListChildren.statement)) {
        const stmt = this.buildStatement(stmtNode);
        if (stmt) body.push(...(Array.isArray(stmt) ? stmt : [stmt]));
      }
    }

    return {
      kind: "MethodDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      declaredName,
      visibility,
      isAbstract,
      isFinal,
      isOverride,
      varBlocks,
      body,
      ...(returnType !== undefined ? { returnType } : {}),
    };
  }

  /**
   * Build a VarBlock from a methodVarBlock CST node (supports VAR_INST).
   */
  buildMethodVarBlock(node: CstNode): VarBlock {
    return this.buildMethodVarBlockBody(node);
  }

  private buildMethodVarBlockBody(node: CstNode): VarBlock {
    const children = node.children as CstChildren;

    let blockType: VarBlockType = "VAR";
    if (children.VAR_INPUT) blockType = "VAR_INPUT";
    else if (children.VAR_OUTPUT) blockType = "VAR_OUTPUT";
    else if (children.VAR_IN_OUT) blockType = "VAR_IN_OUT";
    else if (children.VAR_TEMP) blockType = "VAR_TEMP";
    else if (children.VAR_INST) blockType = "VAR_INST";
    else if (children.VAR_STAT) blockType = "VAR_STAT";

    const isConstant = !!children.CONSTANT;
    // PERSISTENT is RETAIN here — see the note on `VarBlock.isRetain`.
    const isRetain = !!children.RETAIN || !!children.PERSISTENT;
    const isNonRetain = !!children.NON_RETAIN;
    const access = varBlockAccess(children);

    const declarations: VarDeclaration[] = [];
    for (const declNode of getAllNodes(children.varDeclaration)) {
      declarations.push(this.buildVarDeclaration(declNode));
    }

    return {
      kind: "VarBlock",
      sourceSpan: nodeToSourceSpan(node),
      blockType,
      isConstant,
      isRetain,
      isNonRetain,
      ...(access !== undefined ? { access } : {}),
      declarations,
    };
  }

  /** The methods and properties of a block or program. */
  private buildMembers(
    children: CstChildren,
    owner: string,
  ): { methods: MethodDeclaration[]; properties: PropertyDeclaration[] } {
    const methods = getAllNodes(children.methodDeclaration).map((n) =>
      this.buildMethodDeclaration(n),
    );
    const properties = getAllNodes(children.propertyDeclaration).map((n) => {
      const built = this.buildPropertyDeclaration(n);
      const c = n.children as CstChildren;
      // `PROPERTY ABSTRACT P : INT END_PROPERTY`: both accessors, as on an interface
      const p =
        built.isAbstract && !built.getter && !built.setter
          ? { ...built, getter: [], setter: [] }
          : built;
      this.accessorMethod(
        owner,
        p,
        "GET",
        getFirstNode(c.propertyGetter),
        methods,
      );
      this.accessorMethod(
        owner,
        p,
        "SET",
        getFirstNode(c.propertySetter),
        methods,
      );
      return p;
    });
    return { methods, properties };
  }

  /**
   * A GET or SET with variables of its own (CODESYS "Object: Property": "the
   * code can contain additional local variables") becomes a private method of
   * the block, which the accessor calls: `P := __B__P__GET__BODY();` and
   * `__B__P__SET__BODY(P := P);`. Everything about a method's variables then holds
   * for them. The block's name in it keeps a derived block's apart.
   */
  private accessorMethod(
    owner: string,
    p: PropertyDeclaration,
    which: "GET" | "SET",
    node: CstNode | undefined,
    methods: MethodDeclaration[],
  ): void {
    const sections = node
      ? getAllNodes((node.children as CstChildren).methodVarBlock)
      : [];
    const body = which === "GET" ? p.getter : p.setter;
    if (!node || sections.length === 0 || !body) return;
    const saved = [this.currentConstantMap, this.localConstants] as const;
    this.currentConstantMap = new Map(this.currentConstantMap);
    this.localConstants = new Set(this.localConstants);
    this.addLocalConstants(sections);
    const varBlocks = sections.map((v) => this.buildMethodVarBlock(v));
    // (built again: a constant of its own may stand in them)
    const statements = this.extractStatementsFromList(
      getFirstNode((node.children as CstChildren).statementList),
    );
    [this.currentConstantMap, this.localConstants] = saved;

    const name = `__${owner}__${p.name}__${which}__BODY`;
    const sourceSpan = nodeToSourceSpan(node);
    const variable = (): VariableExpression => ({
      kind: "VariableExpression",
      sourceSpan,
      name: p.name,
      subscripts: [],
      fieldAccess: [],
      isDereference: false,
    });
    const call: FunctionCallExpression = {
      kind: "FunctionCallExpression",
      sourceSpan,
      functionName: name,
      arguments:
        which === "GET"
          ? []
          : [
              {
                kind: "Argument",
                sourceSpan,
                name: p.name,
                value: variable(),
                isOutput: false,
              },
            ],
    };
    if (which === "GET") {
      // the property's name is the result: the method's here
      for (const s of statements)
        walkAST(s, (n) => {
          const v = n as VariableExpression;
          if (
            v.kind === "VariableExpression" &&
            v.name.toUpperCase() === p.name.toUpperCase()
          )
            v.name = name;
        });
      p.getter = [
        {
          kind: "AssignmentStatement",
          sourceSpan,
          target: variable(),
          value: call,
        },
      ];
    } else p.setter = [{ kind: "FunctionCallStatement", sourceSpan, call }];
    methods.push({
      kind: "MethodDeclaration",
      sourceSpan,
      name,
      declaredName: name,
      accessorOf: `${which} of PROPERTY '${p.declaredName ?? p.name}'`,
      visibility: "PRIVATE",
      isAbstract: false,
      isFinal: false,
      isOverride: false,
      varBlocks: [
        ...varBlocks,
        ...(which === "SET"
          ? [
              {
                kind: "VarBlock" as const,
                sourceSpan,
                blockType: "VAR_INPUT" as const,
                isConstant: false,
                isRetain: false,
                isNonRetain: false,
                declarations: [
                  {
                    kind: "VarDeclaration" as const,
                    sourceSpan,
                    names: [p.name],
                    type: p.type,
                  },
                ],
              },
            ]
          : []),
      ],
      body: statements,
      ...(which === "GET" ? { returnType: p.type } : {}),
    });
  }

  /**
   * Build a PropertyDeclaration from a propertyDeclaration CST node.
   */
  buildPropertyDeclaration(node: CstNode): PropertyDeclaration {
    return this.buildPropertyDeclarationBody(node);
  }

  private buildPropertyDeclarationBody(node: CstNode): PropertyDeclaration {
    const children = node.children as CstChildren;
    const nameToken = getAllTokens(children.Identifier)[0];
    const name = nameToken?.image ?? "";

    const visibility = memberVisibility(children);
    const modifiers = modifiersOf(children.abstractOrFinal);

    // Property type
    const type: TypeReference = this.writtenType(children) ?? {
      kind: "TypeReference",
      sourceSpan: nodeToSourceSpan(node),
      name: "INT",
      isReference: false,
      referenceKind: "none",
    };

    // GET block
    let getter: Statement[] | undefined;
    const getterNode = getFirstNode(children.propertyGetter);
    if (getterNode) {
      const getterChildren = getterNode.children as CstChildren;
      const getterStmtList = getFirstNode(getterChildren.statementList);
      getter = this.extractStatementsFromList(getterStmtList);
    }

    // SET block
    let setter: Statement[] | undefined;
    const setterNode = getFirstNode(children.propertySetter);
    if (setterNode) {
      const setterChildren = setterNode.children as CstChildren;
      const setterStmtList = getFirstNode(setterChildren.statementList);
      setter = this.extractStatementsFromList(setterStmtList);
    }

    return {
      kind: "PropertyDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      ...(nameToken !== undefined && declaredImageOf(nameToken) !== name
        ? { declaredName: declaredImageOf(nameToken) }
        : {}),
      type,
      visibility,
      ...(modifiers.has("ABSTRACT") ? { isAbstract: true as const } : {}),
      ...(modifiers.has("FINAL") ? { isFinal: true as const } : {}),
      ...(getter !== undefined ? { getter } : {}),
      ...(setter !== undefined ? { setter } : {}),
    };
  }

  /**
   * Build TypeDeclarations from a TYPE...END_TYPE block CST node.
   * A single TYPE block can contain multiple type declarations.
   */
  buildTypeDeclarationBlock(node: CstNode): TypeDeclaration[] {
    const children = node.children as CstChildren;
    const types: TypeDeclaration[] = [];

    for (const singleTypeNode of getAllNodes(children.singleTypeDeclaration)) {
      types.push(this.buildSingleTypeDeclaration(singleTypeNode));
    }

    return types;
  }

  /**
   * Build a single TypeDeclaration from a singleTypeDeclaration CST node.
   */
  buildSingleTypeDeclaration(node: CstNode): TypeDeclaration {
    return this.buildSingleTypeDeclarationBody(node);
  }

  private buildSingleTypeDeclarationBody(node: CstNode): TypeDeclaration {
    const children = node.children as CstChildren;
    const nameToken = getAllTokens(children.Identifier)[0];
    const name = nameToken?.image ?? "";
    const declaredName = nameToken ? declaredImageOf(nameToken) : "";

    const definition = this.buildTypeDefinition(node);
    // `TYPE D EXTENDS B : STRUCT` (checked in lower-struct-extends.ts)
    const baseNode = getAllNodes(children.structBase)[0];
    const baseName = baseNode
      ? qualifiedIdentifierNames(baseNode).join(".")
      : undefined;

    // Default value carried by the type itself (IEC 61131-3 Annex B.1.3.3
    // `initialized_*_type_declaration`). Simple enums keep their `:= MEMBER`
    // default inside the simpleEnumType rule, so look there too.
    const defaultValue =
      this.buildInitializerExpression(
        getFirstNode(children.initializerExpression),
      ) ?? this.buildSimpleEnumDefault(getFirstNode(children.simpleEnumType));

    return {
      kind: "TypeDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      declaredName,
      definition,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(baseName !== undefined ? { extends: baseName } : {}),
    };
  }

  /**
   * Extract the `:= MEMBER` default of a simple enum type, if any.
   * `TYPE Light : (RED, GREEN) := GREEN; END_TYPE`
   */
  private buildSimpleEnumDefault(
    simpleEnumNode: CstNode | undefined,
  ): Expression | undefined {
    if (!simpleEnumNode) return undefined;
    const children = simpleEnumNode.children as CstChildren;
    if (!children.Assign) return undefined;
    // The enum members are Identifier tokens too; the default is the last one,
    // the only Identifier that follows the Assign token.
    const assign = getFirstToken(children.Assign);
    const idents = getAllTokens(children.Identifier);
    const defaultToken = assign
      ? idents.find((t) => t.startOffset > assign.startOffset)
      : undefined;
    if (!defaultToken) return undefined;
    return {
      kind: "VariableExpression",
      sourceSpan: tokenToSourceSpan(defaultToken),
      name: defaultToken.image,
      subscripts: [],
      fieldAccess: [],
      isDereference: false,
    };
  }

  /**
   * Build a TypeDefinition from a singleTypeDeclaration CST node.
   * Handles struct, enum (simple or typed), array, subrange, and alias types.
   */
  buildTypeDefinition(node: CstNode): TypeDefinition {
    const children = node.children as CstChildren;

    // Check for struct type
    const structNode = getFirstNode(children.structType);
    if (structNode) {
      return this.buildStructDefinition(structNode);
    }

    // Check for simple enum type: (RED, YELLOW, GREEN)
    const simpleEnumNode = getFirstNode(children.simpleEnumType);
    if (simpleEnumNode) {
      return this.buildSimpleEnumDefinition(simpleEnumNode);
    }

    // Check for array type (may include POINTER TO prefix from singleTypeDeclaration)
    const arrayNode = getFirstNode(children.arrayType);
    if (arrayNode) {
      // After POINTER TO / REFERENCE TO: a TypeReference with arrayDimensions
      if (children.POINTER ?? children.REFERENCE_TO)
        return this.withReferencePrefixes(
          this.buildPointerToArrayTypeReference(arrayNode),
          children,
        );
      return this.buildArrayDefinition(arrayNode);
    }

    // Check for typed enum, subrange, or alias
    const typedEnumOrSubrangeNode = getFirstNode(
      children.typedEnumOrSubrangeOrAlias,
    );
    if (typedEnumOrSubrangeNode) {
      return this.buildTypedEnumOrSubrangeOrAlias(typedEnumOrSubrangeNode);
    }

    // Fallback to a simple type reference
    return {
      kind: "TypeReference",
      sourceSpan: nodeToSourceSpan(node),
      name: "INT",
      isReference: false,
      referenceKind: "none",
    };
  }

  /**
   * Build a StructDefinition from a structType CST node.
   */
  buildStructDefinition(node: CstNode): StructDefinition {
    const children = node.children as CstChildren;
    const fields: VarDeclaration[] = [];

    for (const varDeclNode of getAllNodes(children.varDeclaration)) {
      fields.push(this.buildVarDeclaration(varDeclNode));
    }
    const union = children.UNION !== undefined;
    const overlap = children.overlap !== undefined;

    return {
      kind: "StructDefinition",
      sourceSpan: nodeToSourceSpan(node),
      fields,
      ...(union && { union }),
      ...(overlap && { overlap: true as const }),
    };
  }

  /**
   * Build an EnumDefinition from a simpleEnumType CST node.
   * Handles: (RED, YELLOW, GREEN) or (A := 0, B := 1)
   */
  buildSimpleEnumDefinition(node: CstNode): EnumDefinition {
    const children = node.children as CstChildren;
    const members: EnumMember[] = [];

    for (const memberNode of getAllNodes(children.enumMember)) {
      members.push(this.buildEnumMember(memberNode));
    }

    // Check for default value: := DefaultValue
    let defaultValue: string | undefined;
    const identifiers = getAllTokens(children.Identifier);
    if (identifiers.length > 0) {
      defaultValue = identifiers[0]?.image;
    }

    const baseNode = getFirstNode(children.dataType);
    return {
      kind: "EnumDefinition",
      sourceSpan: nodeToSourceSpan(node),
      ...(baseNode ? { baseType: this.buildTypeReference(baseNode) } : {}),
      members,
      ...(defaultValue !== undefined ? { defaultValue } : {}),
    };
  }

  /**
   * Build an EnumMember from an enumMember CST node.
   */
  buildEnumMember(node: CstNode): EnumMember {
    const children = node.children as CstChildren;
    const nameNode = getFirstNode(children.identifierOrKeyword);
    const name = nameNode ? getIdentifierOrKeywordImage(nameNode) : "";
    const declaredName = nameNode
      ? getIdentifierOrKeywordDeclared(nameNode)
      : "";

    // Check for explicit value: := expression
    let value: Expression | undefined;
    const exprNode = getFirstNode(children.expression);
    if (exprNode) {
      const expr = this.buildExpression(exprNode);
      if (expr) {
        value = expr;
      }
    }

    return {
      kind: "EnumMember",
      sourceSpan: nodeToSourceSpan(node),
      name,
      declaredName,
      ...(value !== undefined ? { value } : {}),
    };
  }

  /**
   * Build an ArrayDefinition from an arrayType CST node.
   */
  buildArrayDefinition(node: CstNode): ArrayDefinition {
    const children = node.children as CstChildren;
    const dimensions: ArrayDimension[] = [];

    for (const dimNode of getAllNodes(children.arrayDimension)) {
      dimensions.push(this.buildArrayDimension(dimNode));
    }

    const elementType = this.writtenType(children) ?? {
      kind: "TypeReference",
      sourceSpan: nodeToSourceSpan(node),
      name: "INT",
      isReference: false,
      referenceKind: "none",
    };

    return {
      kind: "ArrayDefinition",
      sourceSpan: nodeToSourceSpan(node),
      dimensions,
      elementType,
    };
  }

  /** The type of a typeOrArray: a data type, or an array or a subrange written there, named after its bounds. */
  private writtenType(parent: CstChildren): TypeReference | undefined {
    const node = getFirstNode(parent.typeOrArray);
    if (!node) return undefined;
    const children = node.children as CstChildren;
    const bound = (e: Expression | undefined, node: CstNode | undefined) => {
      const value = node && this.extractIntegerFromExpression(node);
      if (value === undefined || !e) return { e, text: textOf(node) };
      const literal: Expression = {
        kind: "LiteralExpression",
        sourceSpan: e.sourceSpan,
        literalType: "INT",
        value,
        rawValue: String(value),
      };
      return { e: literal, text: String(value) };
    };
    const named = (parts: (string | number | undefined)[]): string =>
      parts
        .filter((x) => x !== undefined)
        .join("_")
        .replace(/-/g, "M")
        .replace(/\W/g, "_")
        .toUpperCase();
    const dataTypeNode = getFirstNode(children.dataType);
    if (dataTypeNode) {
      const type = this.buildTypeReference(dataTypeNode);
      const range = getFirstNode(children.subrangeBounds);
      if (!range) return type;
      const definition = this.buildSubrangeDefinition(range, { ...type });
      const [lo, hi] = getAllNodes((range.children as CstChildren).expression);
      const start = bound(definition.lowerBound, lo),
        end = bound(definition.upperBound, hi);
      const name = named(["__SUBRANGE", start.text, end.text, "OF", type.name]);
      return { ...type, name, elementArray: { name, definition } };
    }
    const arrayNode = getFirstNode(children.arrayType);
    if (!arrayNode) return undefined;
    const array = this.buildArrayDefinition(arrayNode);
    const dims = getAllNodes(
      (arrayNode.children as CstChildren).arrayDimension,
    );
    const parts = array.dimensions.map((d, i) => {
      if (d.isVariableLength) return "ANY";
      const [lo, hi] = getAllNodes(
        (dims[i]!.children as CstChildren).expression,
      );
      const start = bound(d.start, lo),
        end = bound(d.end, hi);
      if (start.e) d.start = start.e;
      if (end.e) d.end = end.e;
      return `${start.text}_${end.text}`;
    });
    const of = array.elementType;
    const chain =
      of.referenceChain ??
      (of.referenceKind === "none" ? [] : [of.referenceKind]);
    const name = named([
      "__ARRAY",
      ...parts,
      "OF",
      ...chain,
      of.name,
      of.maxLength,
    ]);
    return this.withReferencePrefixes(
      {
        kind: "TypeReference",
        sourceSpan: nodeToSourceSpan(arrayNode),
        name,
        isReference: false,
        referenceKind: "none",
        elementArray: { name, definition: array },
      },
      children,
    );
  }

  /**
   * Build a TypeReference for the array of POINTER TO / REFERENCE TO ARRAY[...]
   * OF T in TYPE declarations: a TypeReference with arrayDimensions,
   * matching the representation used by varDeclaration for inline array types.
   */
  buildPointerToArrayTypeReference(arrayNode: CstNode): TypeReference {
    const arrayChildren = arrayNode.children as CstChildren;

    // The element's type, with its own declared length — `STRING(23)` in
    // `ARRAY [0..3] OF STRING(23)`. The array's bounds are a different node.
    const element = this.writtenType(arrayChildren);
    const elementTypeName = element?.name ?? "INT";
    const elementMaxLength = element?.maxLength;

    // Extract integer bounds from dimensions
    const dimNodes = getAllNodes(arrayChildren.arrayDimension);
    const arrayDimensions: Array<{ start: number; end: number }> = [];
    for (const dimNode of dimNodes) {
      const dimChildren = dimNode.children as CstChildren;
      const exprNodes = getAllNodes(dimChildren.expression);
      if (exprNodes.length >= 2) {
        const startVal = this.extractIntegerFromExpression(exprNodes[0]!);
        const endVal = this.extractIntegerFromExpression(exprNodes[1]!);
        if (startVal !== undefined && endVal !== undefined) {
          arrayDimensions.push({ start: startVal, end: endVal });
        }
      }
    }

    const result: TypeReference = {
      kind: "TypeReference",
      sourceSpan: nodeToSourceSpan(arrayNode),
      name: elementTypeName,
      isReference: false,
      referenceKind: "none",
    };
    if (arrayDimensions.length < dimNodes.length) {
      // A bound without a constant value: reported by checkArrayBounds.
      result.name = `__INLINE_ARRAY_${elementTypeName}`;
    } else {
      result.arrayDimensions = arrayDimensions;
      result.elementTypeName = elementTypeName;
      if (elementMaxLength !== undefined) {
        result.elementMaxLength = elementMaxLength;
      }
      const elementChain = this.elementReferenceChain(element);
      if (elementChain) result.elementReferenceChain = elementChain;
    }
    if (element?.elementArray) result.elementArray = element.elementArray;
    return result;
  }

  /**
   * Build an ArrayDimension from an arrayDimension CST node.
   */
  buildArrayDimension(node: CstNode): ArrayDimension {
    const children = node.children as CstChildren;

    // Check for variable-length dimension: ARRAY[*]
    const starTokens = getAllTokens(children.Star);
    if (starTokens.length > 0) {
      return {
        kind: "ArrayDimension",
        sourceSpan: nodeToSourceSpan(node),
        isVariableLength: true,
      };
    }

    // Fixed bounds: start..end
    const expressions = getAllNodes(children.expression);
    const startExpr = expressions[0]
      ? this.buildExpression(expressions[0])
      : undefined;
    const endExpr = expressions[1]
      ? this.buildExpression(expressions[1])
      : undefined;

    return {
      kind: "ArrayDimension",
      sourceSpan: nodeToSourceSpan(node),
      isVariableLength: false,
      start: this.foldBound(startExpr ?? this.createDummyLiteral(node)),
      end: this.foldBound(endExpr ?? this.createDummyLiteral(node)),
    };
  }

  /** A bound that names constants becomes its value; any other is returned as it is. */
  private foldBound(bound: Expression): Expression {
    if (bound.kind === "LiteralExpression") return bound;
    const value = this.evaluateConstantExpr(bound);
    if (value === undefined) return bound;
    return {
      kind: "LiteralExpression",
      sourceSpan: bound.sourceSpan,
      literalType: "INT",
      value,
      rawValue: String(value),
    };
  }

  /** Where the declarations being built are: their namespace and the USING directives in scope (IEC 61131-3 6.9). */
  private constantScope: { ns: string[]; usings: string[][] } = {
    ns: [],
    usings: [],
  };
  /** The constants a POU declares itself: they hide those of the namespaces. */
  private localConstants = new Set<string>();

  /**
   * The value of an integer constant (or a named value T.A) as written, also qualified: the POU's own first, then
   * those of its namespace and each one around it, the global ones, then those of the namespaces of USING.
   */
  private lookupConstant(written: string): number | undefined {
    const name = written.toUpperCase();
    if (this.localConstants.has(name)) return this.currentConstantMap.get(name);
    const { ns, usings } = this.constantScope;
    for (let i = ns.length; i >= 0; i--) {
      const prefix = ns.slice(0, i).join(".").toUpperCase();
      const value = this.currentConstantMap.get(
        prefix ? `${prefix}.${name}` : name,
      );
      if (value !== undefined) return value;
    }
    for (const u of usings) {
      const value = this.currentConstantMap.get(
        `${u.join(".").toUpperCase()}.${name}`,
      );
      if (value !== undefined) return value;
    }
    return undefined;
  }

  /**
   * Build a TypeDefinition from a typedEnumOrSubrangeOrAlias CST node.
   * Handles:
   * - Typed enum: INT (IDLE := 0, RUNNING := 1)
   * - Subrange: INT(0..100)
   * - Alias: INT
   */
  buildTypedEnumOrSubrangeOrAlias(node: CstNode): TypeDefinition {
    const children = node.children as CstChildren;

    // Get the base type
    const dataTypeNode = getFirstNode(children.dataType);
    const baseType: TypeReference = dataTypeNode
      ? this.buildTypeReference(dataTypeNode)
      : {
          kind: "TypeReference",
          sourceSpan: nodeToSourceSpan(node),
          name: "INT",
          isReference: false,
          referenceKind: "none",
        };

    // Check for subrange bounds
    const subrangeBoundsNode = getFirstNode(children.subrangeBounds);
    if (subrangeBoundsNode) {
      // The definition is `INT (0..100)`, base type included, not only the
      // bounds the helper builds from.
      const subrange = this.buildSubrangeDefinition(
        subrangeBoundsNode,
        baseType,
      );
      subrange.sourceSpan = nodeToSourceSpan(node);
      return subrange;
    }

    // Check for typed enum members
    const enumMemberNodes = getAllNodes(children.enumMember);
    if (enumMemberNodes.length > 0) {
      const members: EnumMember[] = [];
      for (const memberNode of enumMemberNodes) {
        members.push(this.buildEnumMember(memberNode));
      }

      return {
        kind: "EnumDefinition",
        sourceSpan: nodeToSourceSpan(node),
        baseType,
        members,
      };
    }

    // Simple alias - just return the type reference
    return baseType;
  }

  /**
   * Build a SubrangeDefinition from a subrangeBounds CST node.
   */
  buildSubrangeDefinition(
    node: CstNode,
    baseType: TypeReference,
  ): SubrangeDefinition {
    const children = node.children as CstChildren;
    const expressions = getAllNodes(children.expression);

    const lowerExpr = expressions[0]
      ? this.buildExpression(expressions[0])
      : undefined;
    const upperExpr = expressions[1]
      ? this.buildExpression(expressions[1])
      : undefined;

    const lowerBound = lowerExpr ?? this.createDummyLiteral(node);
    const upperBound = upperExpr ?? this.createDummyLiteral(node);

    return {
      kind: "SubrangeDefinition",
      sourceSpan: nodeToSourceSpan(node),
      baseType,
      lowerBound,
      upperBound,
    };
  }

  /**
   * Build a ConfigurationDeclaration from a CST node.
   */
  buildConfigurationDeclaration(node: CstNode): ConfigurationDeclaration {
    const children = node.children as CstChildren;
    const nameToken = getAllTokens(children.Identifier)[0];
    const name = nameToken?.image ?? "";

    const varBlocks: VarBlock[] = [];
    for (const varBlockNode of getAllNodes(children.varBlock)) {
      varBlocks.push(this.buildVarBlock(varBlockNode));
    }

    const resources: ResourceDeclaration[] = [];
    for (const resourceNode of getAllNodes(children.resourceDeclaration)) {
      resources.push(this.buildResourceDeclaration(resourceNode));
    }
    // tasks and programs written without RESOURCE (Single_Resource_Decl): the
    // configuration's one resource (6.8.1 NOTE 1); with RESOURCEs as well an
    // error (lowerConfigurations)
    const tasks = getAllNodes(children.taskDeclaration).map((n) =>
      this.buildTaskDeclaration(n),
    );
    const programInstances = getAllNodes(children.programInstance).map((n) =>
      this.buildProgramInstance(n),
    );
    if (tasks.length > 0 || programInstances.length > 0) {
      resources.push({
        kind: "ResourceDeclaration",
        sourceSpan: nodeToSourceSpan(node),
        name,
        onType: "",
        varBlocks: [],
        tasks,
        programInstances,
        implicit: true,
      });
    }
    const varConfigBlocks = getAllNodes(children.varConfigBlock).map((n) =>
      this.buildVarConfigBlock(n, name),
    );
    const varAccessBlocks = getAllNodes(children.varAccessBlock).map((n) =>
      this.buildVarAccessBlock(n),
    );

    return {
      kind: "ConfigurationDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      varBlocks,
      resources,
      ...(varConfigBlocks.length > 0 ? { varConfigBlocks } : {}),
      ...(varAccessBlocks.length > 0 ? { varAccessBlocks } : {}),
    };
  }

  /**
   * Build a ResourceDeclaration from a CST node.
   */
  buildResourceDeclaration(node: CstNode): ResourceDeclaration {
    const children = node.children as CstChildren;
    const identifiers = getAllTokens(children.Identifier);
    const name = identifiers[0]?.image ?? "";
    const onType = identifiers[1]?.image ?? "PLC";
    const varBlocks = getAllNodes(children.varBlock).map((n) =>
      this.buildVarBlock(n),
    );

    const tasks: TaskDeclaration[] = [];
    for (const taskNode of getAllNodes(children.taskDeclaration)) {
      tasks.push(this.buildTaskDeclaration(taskNode));
    }

    const programInstances: ProgramInstance[] = [];
    for (const instanceNode of getAllNodes(children.programInstance)) {
      programInstances.push(this.buildProgramInstance(instanceNode));
    }

    return {
      kind: "ResourceDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      onType,
      varBlocks,
      tasks,
      programInstances,
    };
  }

  /**
   * Build a TaskDeclaration from a CST node.
   */
  buildTaskDeclaration(node: CstNode): TaskDeclaration {
    const children = node.children as CstChildren;
    const nameToken = getAllTokens(children.Identifier)[0];
    const name = nameToken?.image ?? "";

    // Parse task properties (INTERVAL, PRIORITY, etc.)
    const properties = new Map<string, Expression>();
    const propIdentifiers = getAllTokens(children.Identifier);
    const expressions = getAllNodes(children.expression);

    // Skip the first identifier (task name), then pair remaining identifiers with expressions
    for (
      let i = 1;
      i < propIdentifiers.length && i - 1 < expressions.length;
      i++
    ) {
      const propToken = propIdentifiers[i];
      const exprNode = expressions[i - 1];
      if (propToken && exprNode) {
        const propName = propToken.image;
        const expr = this.buildExpression(exprNode);
        if (expr) {
          properties.set(propName, expr);
        }
      }
    }

    const taskPragmas = getAllTokens(children.TaskPragma).map((t) => ({
      image: t.image,
      line: t.startLine ?? 0,
      column: t.startColumn ?? 0,
    }));

    return {
      kind: "TaskDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      name,
      properties,
      parameterNames: propIdentifiers.slice(1).map((t) => t.image),
      ...(taskPragmas.length > 0 ? { taskPragmas } : {}),
    };
  }

  /**
   * Build a ProgramInstance from a CST node.
   */
  buildProgramInstance(node: CstNode): ProgramInstance {
    const children = node.children as CstChildren;
    const identifiers = getAllTokens(children.Identifier);

    // PROGRAM [RETAIN | NON_RETAIN] instanceName [WITH taskName] : programType
    //   [( FB1 WITH task, x := source, y => sink )]
    const instanceName = identifiers[0]?.image ?? "";
    const taskName =
      getAllTokens(children.WITH).length > 0
        ? identifiers[1]?.image
        : undefined;
    const typeNode = getAllNodes(children.qualifiedIdentifier)[0];
    const programType = typeNode
      ? qualifiedIdentifierNames(typeNode).join(".")
      : "";
    const retain =
      getAllTokens(children.RETAIN).length > 0
        ? ("RETAIN" as const)
        : getAllTokens(children.NON_RETAIN).length > 0
          ? ("NON_RETAIN" as const)
          : undefined;
    const fbTasks: FbTaskAssociation[] = [];
    const connections: ProgramConnection[] = [];
    for (const e of getAllNodes(children.programConfElement)) {
      const c = e.children as CstChildren;
      const ids = getAllTokens(c.Identifier);
      const name = ids[0]?.image ?? "";
      const sourceSpan = nodeToSourceSpan(e);
      if (getAllTokens(c.WITH).length > 0) {
        fbTasks.push({
          kind: "FbTaskAssociation",
          sourceSpan,
          instanceName: name,
          taskName: ids[1]?.image ?? "",
        });
        continue;
      }
      const exprNode = getAllNodes(c.expression)[0];
      const value = exprNode ? this.buildExpression(exprNode) : undefined;
      if (!value) continue;
      connections.push({
        kind: "ProgramConnection",
        sourceSpan,
        name,
        direction: getAllTokens(c.OutputAssign).length > 0 ? "output" : "input",
        value,
      });
    }

    // Use conditional spreading for optional fields to comply with exactOptionalPropertyTypes
    return {
      kind: "ProgramInstance",
      sourceSpan: nodeToSourceSpan(node),
      instanceName,
      programType,
      ...(taskName !== undefined ? { taskName } : {}),
      ...(retain !== undefined ? { retain } : {}),
      ...(fbTasks.length > 0 ? { fbTasks } : {}),
      ...(connections.length > 0 ? { connections } : {}),
    };
  }

  /**
   * Build a VarBlock from a CST node.
   */
  buildVarBlock(node: CstNode): VarBlock {
    return this.buildVarBlockBody(node);
  }

  private buildVarBlockBody(node: CstNode): VarBlock {
    const children = node.children as CstChildren;

    // Determine block type from keywords
    let blockType: VarBlockType = "VAR";
    if (children.VAR_INPUT) blockType = "VAR_INPUT";
    else if (children.VAR_OUTPUT) blockType = "VAR_OUTPUT";
    else if (children.VAR_IN_OUT) blockType = "VAR_IN_OUT";
    else if (children.VAR_EXTERNAL) blockType = "VAR_EXTERNAL";
    else if (children.VAR_GLOBAL) blockType = "VAR_GLOBAL";
    else if (children.VAR_TEMP) blockType = "VAR_TEMP";
    else if (children.VAR_STAT) blockType = "VAR_STAT";

    const isConstant = !!children.CONSTANT;
    // PERSISTENT is RETAIN here — see the note on `VarBlock.isRetain`.
    const isRetain = !!children.RETAIN || !!children.PERSISTENT;
    const isNonRetain = !!children.NON_RETAIN;
    const access = varBlockAccess(children);

    const declarations: VarDeclaration[] = [];
    for (const declNode of getAllNodes(children.varDeclaration)) {
      declarations.push(this.buildVarDeclaration(declNode));
    }

    return {
      kind: "VarBlock",
      sourceSpan: nodeToSourceSpan(node),
      blockType,
      isConstant,
      isRetain,
      isNonRetain,
      ...(access !== undefined ? { access } : {}),
      declarations,
    };
  }

  /**
   * Build the expression behind an `initializerExpression` CST node.
   *
   * A single value is used as-is; the bracket-less comma-separated form
   * (`arr : ARRAY[0..3] OF INT := 0, 31, 59, 90;`) collapses into an
   * ArrayLiteralExpression, as does a lone repetition group (`:= 4(0)`).
   * Structure initializers need no special handling here — they are ordinary
   * primary expressions.
   *
   * Returns undefined when there is no initialiser.
   */
  private buildInitializerExpression(
    initExprNode: CstNode | undefined,
  ): Expression | undefined {
    if (!initExprNode) return undefined;
    const initChildren = initExprNode.children as CstChildren;
    const entryNodes = getAllNodes(initChildren.arrayInitialElements);
    const elements = this.buildArrayInitialElements(entryNodes);
    // A single plain value is the variable's initialiser, not a one-element
    // array. A repetition group always means an array, even on its own.
    if (
      elements.length === 1 &&
      entryNodes.length === 1 &&
      !isRepetitionGroup(entryNodes[0]!)
    ) {
      return elements[0];
    }
    if (elements.length === 0) return undefined;
    return {
      kind: "ArrayLiteralExpression",
      sourceSpan: nodeToSourceSpan(initExprNode),
      elements,
    };
  }

  /**
   * Expand a list of `arrayInitialElements` CST nodes into the element values
   * they stand for.
   *
   * A repetition group `count(value)` (IEC 61131-3 Annex B.1.4.3) contributes
   * `count` copies of the value. Expanding here keeps every consumer —
   * semantic analysis, the project model, codegen — working on a plain list of
   * element expressions, so the repetition form needs no support of its own
   * downstream.
   */
  private buildArrayInitialElements(entryNodes: CstNode[]): Expression[] {
    const elements: Expression[] = [];
    for (const entry of entryNodes) {
      const entryChildren = entry.children as CstChildren;
      const countToken = getFirstToken(entryChildren.IntegerLiteral);
      if (!countToken) {
        const valueNode = getFirstNode(entryChildren.expression);
        const value = valueNode && this.buildExpression(valueNode);
        if (value) elements.push(value);
        continue;
      }
      // The values one repetition stands for, built afresh for each copy.
      const inner = getAllNodes(entryChildren.arrayInitialElements);
      const one = (): Expression[] =>
        entryChildren.structElementInitializer
          ? [this.buildStructInitializerExpression(entry)]
          : inner.length
            ? this.buildArrayInitialElements(inner)
            : [
                {
                  kind: "DefaultValueExpression",
                  sourceSpan: nodeToSourceSpan(entry),
                },
              ];
      const count = parseIECInteger(countToken.image);
      if (!Number.isFinite(count) || count < 0) continue;
      if (count > MAX_ARRAY_REPETITION) {
        // Expansion is linear in the count, so a runaway count would exhaust
        // memory. Fail loudly rather than silently dropping the tail — the
        // compile driver turns this into a reported error.
        throw new Error(
          `Array repetition count ${count} exceeds the supported maximum of ${MAX_ARRAY_REPETITION}`,
        );
      }
      for (let i = 0; i < count; i++) {
        // Each repeat gets its own nodes: consumers may annotate elements
        // (resolvedType, and codegen's per-element lowering), and sharing one
        // object across positions would make those annotations collide.
        elements.push(...one());
        if (elements.length > MAX_ARRAY_REPETITION) {
          throw new Error(
            `Array initializer expands to more than ${MAX_ARRAY_REPETITION} values`,
          );
        }
      }
    }
    return elements;
  }

  /**
   * Build a VarDeclaration from a CST node.
   */
  buildVarDeclaration(node: CstNode): VarDeclaration {
    return this.buildVarDeclarationBody(node);
  }

  private buildVarDeclarationBody(node: CstNode): VarDeclaration {
    const children = node.children as CstChildren;
    // Variable names come from identifierOrKeyword subrule nodes (allows SET, ON, etc. as names)
    let names = getAllIdentifierOrKeywordImages(children.identifierOrKeyword);
    let declaredNames = getAllIdentifierOrKeywordDeclared(
      children.identifierOrKeyword,
    );
    const nameSpans = getAllIdentifierOrKeywordSpans(
      children.identifierOrKeyword,
    );

    // Check for inline array type first (ARRAY[...] OF type)
    const arrayTypeNode = getFirstNode(children.arrayType);
    const inlineEnumNode = getFirstNode(children.inlineEnumType);
    let type: TypeReference;
    if (arrayTypeNode) {
      type = this.buildInlineArrayTypeReference(arrayTypeNode);
    } else if (inlineEnumNode) {
      type = this.buildInlineEnumTypeReference(inlineEnumNode);
    } else {
      // Get type reference from the dataType subrule
      const dataTypeNode = getFirstNode(children.dataType);
      if (dataTypeNode) {
        type = this.buildTypeReference(dataTypeNode);
      } else {
        // Fallback: default to INT if no type found
        type = {
          kind: "TypeReference",
          sourceSpan: nodeToSourceSpan(node),
          name: "INT",
          isReference: false,
          referenceKind: "none",
        };
      }
      const boundsNode = getFirstNode(children.subrangeBounds);
      const closeParen = getAllTokens(children.RParen).at(-1);
      if (boundsNode && closeParen) {
        type = this.buildInlineSubrangeTypeReference(
          type,
          boundsNode,
          closeParen,
        );
      }
    }

    if (arrayTypeNode) this.withReferencePrefixes(type, children);

    // Get initial value if present (from initializerExpression rule)
    const refSource = getFirstNode(children.refSource);
    const initialValue = refSource
      ? this.buildExpression(refSource)
      : this.buildInitializerExpression(
          getFirstNode(children.initializerExpression),
        );

    // Get address if present (AT %IX0.0, or AT Motor_Start for an editor alias)
    let address: string | undefined;
    let addressKind: "direct" | "alias" | "relative" | "partly" | undefined;
    let addressSpan: SourceSpan | undefined;
    const atToken = getFirstToken(children.AT);
    if (atToken) {
      const directAddrToken = getFirstToken(children.DirectAddress);
      const relNode = getFirstNode(children.relativeLocation);
      if (relNode) {
        const rc = relNode.children as CstChildren;
        const part = getFirstToken(rc.PartialAccess)!;
        const bit = getFirstToken(rc.IntegerLiteral);
        address = (part.image + (bit ? `.${bit.image}` : "")).toUpperCase();
        addressKind = "relative";
        addressSpan = nodeToSourceSpan(relNode);
      } else if (directAddrToken?.image.endsWith("*")) {
        address = directAddrToken.image.toUpperCase();
        addressKind = "partly";
        addressSpan = tokenToSourceSpan(directAddrToken);
      } else if (directAddrToken) {
        address =
          normaliseDirectAddress(directAddrToken.image)?.text ??
          directAddrToken.image;
        addressKind = "direct";
        addressSpan = tokenToSourceSpan(directAddrToken);
      } else {
        // The alias form. `children.Identifier` also holds the declaration's
        // own name(s) when they were lexed as plain identifiers, so take the
        // LAST one: the names are consumed before the AT clause, so the alias
        // is always the most recent identifier in this rule.
        const identifierTokens = children.Identifier;
        if (Array.isArray(identifierTokens) && identifierTokens.length > 0) {
          const aliasToken = identifierTokens[identifierTokens.length - 1];
          if (aliasToken && "image" in aliasToken) {
            address = aliasToken.image;
            addressKind = "alias";
            addressSpan = tokenToSourceSpan(aliasToken);
          }
        }
      }
    }

    // `AT %IB12 : REAL;` without a name: the variable of the direct variable,
    // the one `%IB12` in a body names (IEC 61131-3 6.5.5.3).
    let anonymousAt = false;
    if (names.length === 0 && addressKind === "direct" && address) {
      const loc = normaliseDirectAddress(address);
      const name = directAddressName(loc?.text ?? address.toUpperCase());
      names = [name];
      declaredNames = [name];
      anonymousAt = true;
    }

    // FB_Init arguments: `fb : FB_T(p := 1);` (CODESYS "Method: FB_Init").
    let initArguments: Argument[] | undefined;
    if (children.initLParen) {
      initArguments = [];
      const argListNode = getFirstNode(children.initArgs);
      if (argListNode) {
        const argListChildren = argListNode.children as CstChildren;
        for (const argNode of getAllNodes(argListChildren.argument)) {
          initArguments.push(this.buildArgument(argNode));
        }
      }
    }

    const edgeToken = getFirstToken(children.edgeQualifier);
    const edge = edgeToken
      ? edgeToken.image.toUpperCase() === "F_EDGE"
        ? ("F_EDGE" as const)
        : ("R_EDGE" as const)
      : undefined;

    // Use conditional spreading for optional properties to comply with exactOptionalPropertyTypes
    return {
      kind: "VarDeclaration",
      sourceSpan: nodeToSourceSpan(node),
      names,
      declaredNames,
      type,
      ...(initialValue !== undefined ? { initialValue } : {}),
      ...(refSource ? { refInitialized: true as const } : {}),
      ...(initArguments !== undefined ? { initArguments } : {}),
      ...(address !== undefined ? { address } : {}),

      ...(addressKind !== undefined ? { addressKind } : {}),
      ...(addressSpan !== undefined ? { addressSpan } : {}),
      ...(anonymousAt ? { anonymousAt: true as const } : {}),
      ...(nameSpans.length > 0 ? { nameSpans } : {}),
      ...(edge !== undefined && edgeToken
        ? { edge, edgeSpan: tokenToSourceSpan(edgeToken) }
        : {}),
    };
  }

  /** An array's type after `POINTER TO` / `REFERENCE TO`, outermost first; its span starts at the first. */
  private withReferencePrefixes(
    type: TypeReference,
    children: CstChildren,
  ): TypeReference {
    const prefixes = [
      ...getAllTokens(children.POINTER).map(
        (t) => [t, "pointer_to"] as [IToken, ReferenceKind],
      ),
      ...getAllTokens(children.REFERENCE_TO).map(
        (t) => [t, "reference_to"] as [IToken, ReferenceKind],
      ),
    ].sort((a, b) => a[0].startOffset - b[0].startOffset);
    const first = prefixes[0];
    if (!first) return type;
    if (prefixes.length > 1) type.referenceChain = prefixes.map((p) => p[1]);
    type.referenceKind = first[1];
    type.isReference = true;
    type.sourceSpan = spanStartingAt(first[0], type.sourceSpan);
    return type;
  }

  /**
   * `(Idle, Running := 5)` written as a declaration's type. `name` is a
   * placeholder until `lowerInlineTypes` declares the enumeration and names it.
   */
  private buildInlineEnumTypeReference(node: CstNode): TypeReference {
    const children = node.children as CstChildren;
    const sourceSpan = nodeToSourceSpan(node);
    return {
      kind: "TypeReference",
      sourceSpan,
      name: INLINE_ENUM_PLACEHOLDER,
      isReference: false,
      referenceKind: "none",
      inlineDefinition: {
        kind: "EnumDefinition",
        sourceSpan,
        members: getAllNodes(children.enumMember).map((m) =>
          this.buildEnumMember(m),
        ),
      },
    };
  }

  /**
   * `INT(0..100)` written as a declaration's type. The reference keeps the
   * base type's name until `lowerInlineTypes` declares the subrange, and its
   * span covers the base type and the bounds.
   */
  private buildInlineSubrangeTypeReference(
    baseType: TypeReference,
    boundsNode: CstNode,
    closeParen: IToken,
  ): TypeReference {
    const sourceSpan: SourceSpan = {
      ...baseType.sourceSpan,
      endLine: closeParen.endLine ?? baseType.sourceSpan.endLine,
      endCol: closeParen.endColumn ?? baseType.sourceSpan.endCol,
    };
    const subrange = this.buildSubrangeDefinition(boundsNode, { ...baseType });
    subrange.sourceSpan = sourceSpan;
    return { ...baseType, sourceSpan, inlineDefinition: subrange };
  }

  /**
   * Build a TypeReference from a CST node.
   */
  buildTypeReference(node: CstNode): TypeReference {
    const children = node.children as CstChildren;

    // A qualified name (`COM.PARAMETER`, `__SYSTEM.AnyType`) arrives as
    // identifiers around Dots; the identifier after them is a STRING's length.
    const name = qualifiedTypeName(children) ?? "INT";

    // The prefixes in source order: CST children are grouped by token type,
    // so their relative order comes from the offsets.
    const prefixKinds: Array<[number, ReferenceKind]> = [
      ...getAllTokens(children.REF_TO).map((t): [number, ReferenceKind] => [
        t.startOffset,
        "ref_to",
      ]),
      ...getAllTokens(children.REFERENCE_TO).map(
        (t): [number, ReferenceKind] => [t.startOffset, "reference_to"],
      ),
      ...getAllTokens(children.POINTER).map((t): [number, ReferenceKind] => [
        t.startOffset,
        "pointer_to",
      ]),
    ];
    prefixKinds.sort((a, b) => a[0] - b[0]);
    const chain = prefixKinds.map(([, kind]) => kind);
    const referenceKind: ReferenceKind = chain[0] ?? "none";
    const isReference = referenceKind !== "none";

    // The length of STRING(n) / WSTRING(n): a constant expression, folded here
    // when its constants are known; a constant's name (also qualified) is
    // kept for later otherwise.
    let maxLength: number | string | undefined;
    const lengthNode = getFirstNode(children.expression);
    if (lengthNode) {
      const expr = this.buildExpression(lengthNode);
      const value = expr && this.evaluateConstantExpr(expr);
      if (value !== undefined) maxLength = value;
      else if (
        expr?.kind === "VariableExpression" &&
        expr.subscripts.length === 0
      ) {
        maxLength = [expr.name, ...expr.fieldAccess].join(".");
      } else maxLength = "(expression)"; // not constant: reported where it is used
    }

    const result: TypeReference = {
      kind: "TypeReference",
      sourceSpan: nodeToSourceSpan(node),
      name,
      isReference,
      referenceKind,
    };
    if (chain.length > 1) {
      result.referenceChain = chain;
    }
    if (maxLength !== undefined) {
      result.maxLength = maxLength;
    }
    return result;
  }

  /**
   * Build a TypeReference for an inline ARRAY type.
   * For VLA: ARRAY[*] OF INT → name "__VLA_1D_INT"
   * For fixed: ARRAY[1..10] OF INT → name "__INLINE_ARRAY_INT"
   */
  private buildInlineArrayTypeReference(arrayTypeNode: CstNode): TypeReference {
    const arrayChildren = arrayTypeNode.children as CstChildren;

    // Get dimensions to check for variable-length
    const dimNodes = getAllNodes(arrayChildren.arrayDimension);
    const ndims = dimNodes.length;
    let isVLA = false;
    for (const dimNode of dimNodes) {
      const dimChildren = dimNode.children as CstChildren;
      if (getAllTokens(dimChildren.Star).length > 0) {
        isVLA = true;
      }
    }

    // The element's type, with its own declared length — `STRING(23)` in
    // `ARRAY [0..3] OF STRING(23)`. The array's bounds are a different node.
    const element = this.writtenType(arrayChildren);
    const elementTypeName = element?.name ?? "INT";
    const elementMaxLength = element?.maxLength;

    // Create synthetic name based on whether it's VLA or fixed
    const dimSuffix = ndims > 1 ? `${ndims}D` : "1D";
    const name = isVLA
      ? `__VLA_${dimSuffix}_${elementTypeName}`
      : `__INLINE_ARRAY_${elementTypeName}`;

    // For fixed arrays, extract integer bounds from dimension expressions
    let arrayDimensions: Array<{ start: number; end: number }> | undefined;
    if (!isVLA) {
      arrayDimensions = [];
      for (const dimNode of dimNodes) {
        const dimChildren = dimNode.children as CstChildren;
        const exprNodes = getAllNodes(dimChildren.expression);
        if (exprNodes.length >= 2) {
          const startVal = this.extractIntegerFromExpression(exprNodes[0]!);
          const endVal = this.extractIntegerFromExpression(exprNodes[1]!);
          if (startVal !== undefined && endVal !== undefined) {
            arrayDimensions.push({ start: startVal, end: endVal });
          }
        }
      }
      // A bound without a constant value: reported by checkArrayBounds.
      if (arrayDimensions.length < ndims) {
        arrayDimensions = undefined;
      }
    }

    const result: TypeReference = {
      kind: "TypeReference",
      // The ARRAY type's own span, not the declaration's. It used to take the
      // parent, so `a : ARRAY [0..3] OF INT;` reported a type spanning the
      // whole line — a caller slicing the source by this span got back the
      // declaration instead of the type. Every other TypeReference spans just
      // the type, so this was also inconsistent with itself.
      sourceSpan: nodeToSourceSpan(arrayTypeNode),
      name,
      isReference: false,
      referenceKind: "none",
    };
    if (arrayDimensions) {
      result.arrayDimensions = arrayDimensions;
      result.elementTypeName = elementTypeName;
    }
    // An ARRAY[*] OF STRING(n) keeps its element's length too: the element
    // type is in its name only, its length nowhere else.
    if ((arrayDimensions || isVLA) && elementMaxLength !== undefined) {
      result.elementMaxLength = elementMaxLength;
    }
    // Also on an ARRAY[*], whose element type is otherwise only in its name.
    const elementChain = this.elementReferenceChain(element);
    if (elementChain) result.elementReferenceChain = elementChain;
    if (element?.elementArray) result.elementArray = element.elementArray;
    return result;
  }

  /**
   * The reference levels of an array's element type (`POINTER TO INT` in
   * `ARRAY[0..3] OF POINTER TO INT`), or undefined for a plain element.
   */
  private elementReferenceChain(
    element: TypeReference | undefined,
  ): ReferenceKind[] | undefined {
    if (!element || element.referenceKind === "none") return undefined;
    return element.referenceChain ?? [element.referenceKind];
  }

  /**
   * Build a Statement from a CST node.
   */
  buildStatement(node: CstNode): Statement | Statement[] | undefined {
    const children = node.children as CstChildren;

    // Check for different statement types
    if (children.refAssignStatement) {
      return this.buildRefAssignStatement(
        getFirstNode(children.refAssignStatement)!,
      );
    }
    if (children.setResetStatement) {
      return this.buildSetResetStatement(
        getFirstNode(children.setResetStatement)!,
      );
    }
    if (children.assignAttemptStatement) {
      return this.buildAssignAttemptStatement(
        getFirstNode(children.assignAttemptStatement)!,
      );
    }
    if (children.assignmentStatement) {
      // A chained assignment desugars into multiple statements; a plain one
      // returns a single node so existing single-statement callers still work.
      const stmts = this.buildAssignmentStatement(
        getFirstNode(children.assignmentStatement)!,
      );
      return stmts.length === 1 ? stmts[0] : stmts;
    }
    if (children.ifStatement) {
      return this.buildIfStatement(getFirstNode(children.ifStatement)!);
    }
    if (children.forStatement) {
      return this.buildForStatement(getFirstNode(children.forStatement)!);
    }
    if (children.whileStatement) {
      return this.buildWhileStatement(getFirstNode(children.whileStatement)!);
    }
    if (children.repeatStatement) {
      return this.buildRepeatStatement(getFirstNode(children.repeatStatement)!);
    }
    if (children.tryStatement) {
      return this.buildTryStatement(getFirstNode(children.tryStatement)!);
    }
    if (children.caseStatement) {
      return this.buildCaseStatement(getFirstNode(children.caseStatement)!);
    }
    if (children.continueStatement) {
      return {
        kind: "ContinueStatement",
        sourceSpan: nodeToSourceSpan(getFirstNode(children.continueStatement)!),
      } satisfies ContinueStatement;
    }
    if (children.exitStatement) {
      return this.buildExitStatement(getFirstNode(children.exitStatement)!);
    }
    if (children.continueStatement) {
      return this.buildContinueStatement(
        getFirstNode(children.continueStatement)!,
      );
    }
    if (children.returnStatement) {
      return this.buildReturnStatement(getFirstNode(children.returnStatement)!);
    }
    if (children.externalCodePragma) {
      return this.buildExternalCodePragma(
        getFirstNode(children.externalCodePragma)!,
      );
    }
    if (children.deleteStatement) {
      return this.buildDeleteStatement(getFirstNode(children.deleteStatement)!);
    }
    if (children.functionCallStatement) {
      return this.buildFunctionCallStatement(
        getFirstNode(children.functionCallStatement)!,
      );
    }
    if (children.instanceCallStatement) {
      return this.buildInstanceCallStatement(
        getFirstNode(children.instanceCallStatement)!,
      );
    }
    if (children.methodCallStatement) {
      return this.buildMethodCallStatement(
        getFirstNode(children.methodCallStatement)!,
      );
    }
    if (children.thisStatement) {
      return this.buildThisStatement(getFirstNode(children.thisStatement)!);
    }
    if (children.superCallStatement) {
      return this.buildSuperCallStatement(
        getFirstNode(children.superCallStatement)!,
      );
    }
    if (children.assertCall) {
      return this.buildAssertCall(getFirstNode(children.assertCall)!);
    }

    return undefined;
  }

  /**
   * `x S= operand;` as `IF operand THEN x := TRUE; END_IF`, R= with FALSE. In
   * a chain "all assignments refer to the operands at the end of the code
   * line" (CODESYS), so it stands there once; a `:=` in it takes its value.
   */
  private buildSetResetStatement(node: CstNode): IfStatement {
    const children = node.children as CstChildren;
    const sourceSpan = nodeToSourceSpan(node);
    const operand = getFirstNode(children.expression);
    const statement: IfStatement = {
      kind: "IfStatement",
      sourceSpan,
      condition:
        (operand ? this.buildExpression(operand) : undefined) ??
        this.createDummyLiteral(node),
      thenStatements: [],
      elsifClauses: [],
      elseStatements: [],
      setReset: true,
    };
    for (const tail of getAllNodes(children.setResetTail).reverse()) {
      const c = tail.children as CstChildren;
      const target = targetNodeOf(c);
      const operator = getFirstToken(c.Identifier)?.image.toUpperCase();
      const assign = (value: boolean): AssignmentStatement => ({
        kind: "AssignmentStatement",
        sourceSpan: nodeToSourceSpan(tail),
        target: target
          ? this.buildVariableExpression(target)
          : this.createDummyVariable(node),
        value: {
          kind: "LiteralExpression",
          sourceSpan: nodeToSourceSpan(tail),
          literalType: "BOOL",
          value,
          rawValue: value ? "TRUE" : "FALSE",
        },
      });
      statement.thenStatements.push(assign(operator !== "R"));
      if (operator === undefined) statement.elseStatements.push(assign(false));
    }
    return statement;
  }

  /** Build an AssignmentAttemptStatement (`target ?= source;`). */
  buildAssignAttemptStatement(node: CstNode): AssignmentAttemptStatement {
    const children = node.children as CstChildren;
    const targetNode = targetNodeOf(children);
    const sourceNode = getFirstNode(children.expression);
    return {
      kind: "AssignmentAttemptStatement",
      sourceSpan: nodeToSourceSpan(node),
      target: targetNode
        ? this.buildVariableExpression(targetNode)
        : this.createDummyVariable(node),
      source:
        (sourceNode ? this.buildExpression(sourceNode) : undefined) ??
        this.createDummyVariable(node),
    };
  }

  /**
   * Build a RefAssignStatement from a CST node.
   */
  buildRefAssignStatement(node: CstNode): RefAssignStatement {
    const children = node.children as CstChildren;
    const targetNode = targetNodeOf(children);
    const sourceNode = getFirstNode(children.expression);
    return {
      kind: "RefAssignStatement",
      sourceSpan: nodeToSourceSpan(node),
      target: targetNode
        ? this.buildVariableExpression(targetNode)
        : this.createDummyVariable(node),
      source:
        (sourceNode ? this.buildExpression(sourceNode) : undefined) ??
        this.createDummyVariable(node),
    };
  }

  /**
   * Build an AssignmentStatement from a CST node.
   */
  buildAssignmentStatement(node: CstNode): AssignmentStatement[] {
    const children = node.children as CstChildren;
    const exprNode = getFirstNode(children.expression);
    const value =
      (exprNode ? this.buildExpression(exprNode) : undefined) ??
      this.createDummyLiteral(node);

    // Targets in source order: the leading `variable`, then each chained
    // `assignTargetTail`'s `variable` (CODESYS `a := b := expr;`).
    const firstVar = targetNodeOf(children);
    const targetNodes: (CstNode | undefined)[] = [firstVar];
    for (const tail of getAllNodes(children.assignTargetTail)) {
      targetNodes.push(targetNodeOf(tail.children as CstChildren));
    }
    const buildTarget = (n: CstNode | undefined): Expression =>
      (n ? this.buildVariableExpression(n) : undefined) ??
      this.createDummyVariable(node);

    // Single (non-chained) assignment — the common case.
    if (targetNodes.length === 1) {
      return [
        {
          kind: "AssignmentStatement",
          sourceSpan: nodeToSourceSpan(node),
          target: buildTarget(targetNodes[0]),
          value,
        },
      ];
    }

    // Desugar `t0 := t1 := … := tn := expr;` into sequential assignments,
    // evaluated right-to-left so every target ends up holding `expr`'s value:
    //   tn := expr;  t(n-1) := tn;  …  t0 := t1;
    // (each later target is read fresh as the RHS of the next-left assignment).
    const out: AssignmentStatement[] = [];
    for (let i = targetNodes.length - 1; i >= 0; i--) {
      out.push({
        kind: "AssignmentStatement",
        sourceSpan: nodeToSourceSpan(node),
        target: buildTarget(targetNodes[i]),
        value:
          i === targetNodes.length - 1
            ? value
            : buildTarget(targetNodes[i + 1]),
      });
    }
    return out;
  }

  /**
   * Build an IfStatement from a CST node.
   */
  buildIfStatement(node: CstNode): IfStatement {
    const children = node.children as CstChildren;

    // expressions: [0] = IF condition, [1..] = ELSIF conditions
    const expressions = getAllNodes(children.expression);
    const condition = expressions[0]
      ? this.buildExpression(expressions[0])
      : this.createDummyLiteral(node);

    // statementLists: [0] = THEN body, [1..n] = ELSIF bodies, [n+1] = ELSE body (if present)
    const statementLists = getAllNodes(children.statementList);
    const thenStatements = this.extractStatementsFromList(statementLists[0]);

    // ELSIF clauses
    const elsifTokens = getAllTokens(children.ELSIF);
    const elsifClauses: ElsifClause[] = [];
    for (let i = 0; i < elsifTokens.length; i++) {
      const elsifCondition =
        (expressions[i + 1]
          ? this.buildExpression(expressions[i + 1]!)
          : undefined) ?? this.createDummyLiteral(node);
      const elsifStatements = this.extractStatementsFromList(
        statementLists[i + 1],
      );
      elsifClauses.push({
        kind: "ElsifClause",
        sourceSpan: tokenToSourceSpan(elsifTokens[i]!),
        condition: elsifCondition,
        statements: elsifStatements,
      });
    }

    // ELSE body (last statementList if ELSE token is present)
    const elseTokens = getAllTokens(children.ELSE);
    const elseStatements =
      elseTokens.length > 0
        ? this.extractStatementsFromList(statementLists[elsifTokens.length + 1])
        : [];

    return {
      kind: "IfStatement",
      sourceSpan: nodeToSourceSpan(node),
      condition: condition!,
      thenStatements,
      elsifClauses,
      elseStatements,
    };
  }

  /**
   * Build a ForStatement from a CST node.
   */
  buildForStatement(node: CstNode): ForStatement {
    const children = node.children as CstChildren;
    const name = getFirstNode(children.identifierOrKeyword);
    const controlVariable = (name && getIdentifierOrKeywordImage(name)) || "i";

    const expressions = getAllNodes(children.expression);
    const startExpr = expressions[0]
      ? this.buildExpression(expressions[0])
      : undefined;
    const endExpr = expressions[1]
      ? this.buildExpression(expressions[1])
      : undefined;
    const stepExpr = expressions[2]
      ? this.buildExpression(expressions[2])
      : undefined;

    const stmtListNode = getFirstNode(children.statementList);
    const body = this.extractStatementsFromList(stmtListNode);

    // Use conditional spreading for optional step to comply with exactOptionalPropertyTypes
    return {
      kind: "ForStatement",
      sourceSpan: nodeToSourceSpan(node),
      controlVariable,
      start: startExpr ?? this.createDummyLiteral(node),
      end: endExpr ?? this.createDummyLiteral(node),
      body,
      ...(stepExpr !== undefined ? { step: stepExpr } : {}),
    };
  }

  /**
   * Build a WhileStatement from a CST node.
   */
  buildWhileStatement(node: CstNode): WhileStatement {
    const children = node.children as CstChildren;
    const exprNode = getFirstNode(children.expression);
    const condition = exprNode
      ? this.buildExpression(exprNode)
      : this.createDummyLiteral(node);

    const stmtListNode = getFirstNode(children.statementList);
    const body = this.extractStatementsFromList(stmtListNode);

    return {
      kind: "WhileStatement",
      sourceSpan: nodeToSourceSpan(node),
      condition: condition!,
      body,
    };
  }

  /**
   * Build a TryStatement from a CST node.
   */
  buildTryStatement(node: CstNode): TryStatement {
    const children = node.children as CstChildren;
    const lists = getAllNodes(children.statementList);
    const exception = getFirstNode(children.expression);
    return {
      kind: "TryStatement",
      sourceSpan: nodeToSourceSpan(node),
      body: this.extractStatementsFromList(lists[0]),
      ...(exception && { exception: this.buildExpression(exception)! }),
      handler: this.extractStatementsFromList(lists[1]),
      finalizer: this.extractStatementsFromList(lists[2]),
    };
  }

  /**
   * Build a RepeatStatement from a CST node.
   */
  buildRepeatStatement(node: CstNode): RepeatStatement {
    const children = node.children as CstChildren;
    const exprNode = getFirstNode(children.expression);
    const condition = exprNode
      ? this.buildExpression(exprNode)
      : this.createDummyLiteral(node);

    const stmtListNode = getFirstNode(children.statementList);
    const body = this.extractStatementsFromList(stmtListNode);

    return {
      kind: "RepeatStatement",
      sourceSpan: nodeToSourceSpan(node),
      body,
      condition: condition!,
    };
  }

  /**
   * Build a CaseStatement from a CST node.
   */
  buildCaseStatement(node: CstNode): CaseStatement {
    const children = node.children as CstChildren;
    const exprNode = getFirstNode(children.expression);
    const selector = exprNode
      ? this.buildExpression(exprNode)
      : this.createDummyLiteral(node);

    // Case elements
    const cases: CaseElement[] = [];
    for (const caseNode of getAllNodes(children.caseElement)) {
      cases.push(this.buildCaseElement(caseNode));
    }

    // ELSE body
    const elseTokens = getAllTokens(children.ELSE);
    let elseStatements: Statement[] = [];
    if (elseTokens.length > 0) {
      const stmtListNode = getFirstNode(children.statementList);
      elseStatements = this.extractStatementsFromList(stmtListNode);
    }

    return {
      kind: "CaseStatement",
      sourceSpan: nodeToSourceSpan(node),
      selector: selector!,
      cases,
      elseStatements,
    };
  }

  /**
   * Build a CaseElement from a CST node.
   */
  buildCaseElement(node: CstNode): CaseElement {
    const children = node.children as CstChildren;

    // Labels
    const labels: CaseLabel[] = [];
    for (const labelNode of getAllNodes(children.caseLabel)) {
      labels.push(this.buildCaseLabel(labelNode));
    }

    // Statements (uses caseStatementList rule which has GATE to stop at case labels)
    const stmtListNode =
      getFirstNode(children.caseStatementList) ??
      getFirstNode(children.statementList);
    const statements = this.extractStatementsFromList(stmtListNode);

    return {
      kind: "CaseElement",
      sourceSpan: nodeToSourceSpan(node),
      labels,
      statements,
    };
  }

  /**
   * Build a CaseLabel from a CST node.
   */
  buildCaseLabel(node: CstNode): CaseLabel {
    const children = node.children as CstChildren;
    const expressions = getAllNodes(children.expression);
    const start = expressions[0]
      ? this.buildExpression(expressions[0])
      : this.createDummyLiteral(node);
    const end = expressions[1]
      ? this.buildExpression(expressions[1])
      : undefined;

    return {
      kind: "CaseLabel",
      sourceSpan: nodeToSourceSpan(node),
      start: start!,
      ...(end !== undefined ? { end } : {}),
    };
  }

  /**
   * Build an ExitStatement from a CST node.
   */
  buildExitStatement(node: CstNode): ExitStatement {
    return {
      kind: "ExitStatement",
      sourceSpan: nodeToSourceSpan(node),
    };
  }

  /**
   * Build a ContinueStatement from a CST node.
   */
  buildContinueStatement(node: CstNode): ContinueStatement {
    return {
      kind: "ContinueStatement",
      sourceSpan: nodeToSourceSpan(node),
    };
  }

  /**
   * Build a ReturnStatement from a CST node.
   */
  buildReturnStatement(node: CstNode): ReturnStatement {
    return {
      kind: "ReturnStatement",
      sourceSpan: nodeToSourceSpan(node),
    };
  }

  /**
   * Build an ExternalCodePragma from a CST node.
   * Extracts the raw C/C++ code from the {external ...} pragma.
   */
  buildExternalCodePragma(node: CstNode): ExternalCodePragma {
    const children = node.children as CstChildren;
    const token = getFirstToken(children.ExternalPragma);

    // Extract code content from the pragma token
    // Token format: {external ... }
    let code = "";
    if (token) {
      const raw = token.image;
      // Find the position after "external" keyword and skip whitespace
      const externalKeywordEnd = raw.toLowerCase().indexOf("external") + 8;
      // Remove opening {external and closing }
      code = raw.substring(externalKeywordEnd, raw.length - 1).trim();
    }

    return {
      kind: "ExternalCodePragma",
      sourceSpan: token ? tokenToSourceSpan(token) : nodeToSourceSpan(node),
      code,
    };
  }

  /**
   * Build an Expression from a CST node.
   */
  buildExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    // Check for different expression types
    if (children.orExpression) {
      return this.buildOrExpression(getFirstNode(children.orExpression)!);
    }
    if (children.literal) {
      return this.buildLiteralExpression(getFirstNode(children.literal)!);
    }
    if (children.variable) {
      return this.buildVariableExpression(getFirstNode(children.variable)!);
    }

    // Try to build from the node itself
    return this.buildOrExpression(node);
  }

  /**
   * Build an OR expression (handles binary operators).
   */
  buildOrExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    // Check for XOR expressions
    const xorExprs = getAllNodes(children.xorExpression);
    if (xorExprs.length === 0) {
      // Try other expression types
      return this.buildXorExpression(node);
    }

    const firstXorExpr = xorExprs[0];
    if (!firstXorExpr) return undefined;
    let left = this.buildXorExpression(firstXorExpr);
    if (!left) return undefined;
    const operators = this.operatorsInOrder(children, {
      OR: "OR",
      OR_ELSE: "OR_ELSE",
    });

    for (let i = 1; i < xorExprs.length; i++) {
      const xorExpr = xorExprs[i];
      if (!xorExpr) continue;
      const right = this.buildXorExpression(xorExpr);
      if (!right) continue;

      left = {
        kind: "BinaryExpression",
        sourceSpan: nodeToSourceSpan(node),
        operator: operators[i - 1] ?? "OR",
        left,
        right,
      };
    }

    return left;
  }

  /** The operators of one level of precedence, in the order written. */
  private operatorsInOrder(
    children: CstChildren,
    operators: Record<string, BinaryOperator>,
  ): BinaryOperator[] {
    return Object.entries(operators)
      .flatMap(([token, op]) =>
        getAllTokens(children[token]).map((t) => ({ at: t.startOffset, op })),
      )
      .sort((a, b) => a.at - b.at)
      .map((t) => t.op);
  }

  /**
   * Build an XOR expression.
   */
  buildXorExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    const andExprs = getAllNodes(children.andExpression);
    if (andExprs.length === 0) {
      return this.buildAndExpression(node);
    }

    const firstAndExpr = andExprs[0];
    if (!firstAndExpr) return undefined;
    let left = this.buildAndExpression(firstAndExpr);
    if (!left) return undefined;

    for (let i = 1; i < andExprs.length; i++) {
      const andExpr = andExprs[i];
      if (!andExpr) continue;
      const right = this.buildAndExpression(andExpr);
      if (!right) continue;

      left = {
        kind: "BinaryExpression",
        sourceSpan: nodeToSourceSpan(node),
        operator: "XOR" as BinaryOperator,
        left,
        right,
      };
    }

    return left;
  }

  /**
   * Build an AND expression.
   */
  buildAndExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    const compExprs = getAllNodes(children.comparisonExpression);
    if (compExprs.length === 0) {
      return this.buildComparisonExpression(node);
    }

    const firstCompExpr = compExprs[0];
    if (!firstCompExpr) return undefined;
    let left = this.buildComparisonExpression(firstCompExpr);
    if (!left) return undefined;
    const operators = this.operatorsInOrder(children, {
      AND: "AND",
      Ampersand: "AND",
      AND_THEN: "AND_THEN",
    });

    for (let i = 1; i < compExprs.length; i++) {
      const compExpr = compExprs[i];
      if (!compExpr) continue;
      const right = this.buildComparisonExpression(compExpr);
      if (!right) continue;

      left = {
        kind: "BinaryExpression",
        sourceSpan: nodeToSourceSpan(node),
        operator: operators[i - 1] ?? "AND",
        left,
        right,
      };
    }

    return left;
  }

  /**
   * Build a comparison expression.
   */
  buildComparisonExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    const addExprs = getAllNodes(children.addExpression);
    if (addExprs.length === 0) {
      return this.buildAddExpression(node);
    }

    const firstAddExpr = addExprs[0];
    if (!firstAddExpr) return undefined;
    let left = this.buildAddExpression(firstAddExpr);
    if (!left) return undefined;

    // Collect all comparison operator tokens with their operators, sorted by position
    const opTokens: Array<{ offset: number; op: BinaryOperator }> = [];
    for (const tok of getAllTokens(children.Equal)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "=" });
    }
    for (const tok of getAllTokens(children.NotEqual)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "<>" });
    }
    for (const tok of getAllTokens(children.Less)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "<" });
    }
    for (const tok of getAllTokens(children.Greater)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: ">" });
    }
    for (const tok of getAllTokens(children.LessEqual)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "<=" });
    }
    for (const tok of getAllTokens(children.GreaterEqual)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: ">=" });
    }
    opTokens.sort((a, b) => a.offset - b.offset);

    const compare = (
      operator: BinaryOperator,
      l: Expression,
      r: Expression,
    ): Expression => ({
      kind: "BinaryExpression",
      sourceSpan: nodeToSourceSpan(node),
      operator,
      left: l,
      right: r,
    });
    // `a < b = c < d` is `(a < b) = (c < d)`: `equality` waits for its right side.
    let equality: { left: Expression; op: BinaryOperator } | undefined;
    for (let i = 1; i < addExprs.length; i++) {
      const addExpr = addExprs[i];
      if (!addExpr) continue;
      const right = this.buildAddExpression(addExpr);
      if (!right) continue;

      const op = opTokens[i - 1]?.op ?? "=";
      if (op === "=" || op === "<>") {
        if (equality) left = compare(equality.op, equality.left, left);
        equality = { left, op };
        left = right;
      } else {
        left = compare(op, left, right);
      }
    }
    return equality ? compare(equality.op, equality.left, left) : left;
  }

  /**
   * Build an addition expression.
   */
  buildAddExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    const mulExprs = getAllNodes(children.mulExpression);
    if (mulExprs.length === 0) {
      return this.buildMulExpression(node);
    }

    const firstMulExpr = mulExprs[0];
    if (!firstMulExpr) return undefined;
    let left = this.buildMulExpression(firstMulExpr);
    if (!left) return undefined;

    // Collect all add/sub operator tokens, sorted by position
    const opTokens: Array<{ offset: number; op: BinaryOperator }> = [];
    for (const tok of getAllTokens(children.Plus)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "+" });
    }
    for (const tok of getAllTokens(children.Minus)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "-" });
    }
    opTokens.sort((a, b) => a.offset - b.offset);

    for (let i = 1; i < mulExprs.length; i++) {
      const mulExpr = mulExprs[i];
      if (!mulExpr) continue;
      const right = this.buildMulExpression(mulExpr);
      if (!right) continue;

      const op = opTokens[i - 1]?.op ?? "+";
      left = {
        kind: "BinaryExpression",
        sourceSpan: nodeToSourceSpan(node),
        operator: op,
        left,
        right,
      };
    }

    return left;
  }

  /**
   * Build a multiplication expression.
   */
  buildMulExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    const powerExprs = getAllNodes(children.powerExpression);
    if (powerExprs.length === 0) {
      return this.buildPowerExpression(node);
    }

    const firstPowerExpr = powerExprs[0];
    if (!firstPowerExpr) return undefined;
    let left = this.buildPowerExpression(firstPowerExpr);
    if (!left) return undefined;

    // Collect all mul/div/mod operator tokens, sorted by position
    const opTokens: Array<{ offset: number; op: BinaryOperator }> = [];
    for (const tok of getAllTokens(children.Star)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "*" });
    }
    for (const tok of getAllTokens(children.Slash)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "/" });
    }
    for (const tok of getAllTokens(children.MOD)) {
      opTokens.push({ offset: tok.startOffset ?? 0, op: "MOD" });
    }
    opTokens.sort((a, b) => a.offset - b.offset);

    for (let i = 1; i < powerExprs.length; i++) {
      const powerExpr = powerExprs[i];
      if (!powerExpr) continue;
      const right = this.buildPowerExpression(powerExpr);
      if (!right) continue;

      const op = opTokens[i - 1]?.op ?? "*";
      left = {
        kind: "BinaryExpression",
        sourceSpan: nodeToSourceSpan(node),
        operator: op,
        left,
        right,
      };
    }

    return left;
  }

  /**
   * Build a power expression.
   */
  buildPowerExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    const unaryExprs = getAllNodes(children.unaryExpression);
    if (unaryExprs.length === 0) {
      return this.buildUnaryExpression(node);
    }

    const firstUnaryExpr = unaryExprs[0];
    if (!firstUnaryExpr) return undefined;
    let left = this.buildUnaryExpression(firstUnaryExpr);
    if (!left) return undefined;

    for (let i = 1; i < unaryExprs.length; i++) {
      const unaryExpr = unaryExprs[i];
      if (!unaryExpr) continue;
      const right = this.buildUnaryExpression(unaryExpr);
      if (!right) continue;

      left = {
        kind: "BinaryExpression",
        sourceSpan: nodeToSourceSpan(node),
        operator: "**" as BinaryOperator,
        left,
        right,
      };
    }

    return left;
  }

  /**
   * Build a unary expression.
   */
  buildUnaryExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    // Check for unary operators
    if (children.NOT) {
      const operand = this.buildPrimaryExpression(node);
      if (operand) {
        return {
          kind: "UnaryExpression",
          sourceSpan: nodeToSourceSpan(node),
          operator: "NOT" as UnaryOperator,
          operand,
        };
      }
    }

    if (children.Minus) {
      const operand = this.buildPrimaryExpression(node);
      if (operand) {
        return {
          kind: "UnaryExpression",
          sourceSpan: nodeToSourceSpan(node),
          operator: "-" as UnaryOperator,
          operand,
        };
      }
    }

    if (children.Plus) {
      const operand = this.buildPrimaryExpression(node);
      if (operand) {
        return {
          kind: "UnaryExpression",
          sourceSpan: nodeToSourceSpan(node),
          operator: "+" as UnaryOperator,
          operand,
        };
      }
    }

    return this.buildPrimaryExpression(node);
  }

  /**
   * Build a primary expression.
   */
  buildPrimaryExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    const enumToken = getFirstToken(children.EnumLiteral);
    if (enumToken) {
      return this.buildEnumLiteralExpression(enumToken);
    }

    // Check for literal
    if (children.literal) {
      return this.buildLiteralExpression(getFirstNode(children.literal)!);
    }

    // Check for REF(variable) expression
    if (children.refExpression) {
      return this.buildRefExpression(getFirstNode(children.refExpression)!);
    }

    // Check for DREF(expression) expression
    if (children.drefExpression) {
      return this.buildDrefExpression(getFirstNode(children.drefExpression)!);
    }

    // Check for array literal [expr, expr, ...]
    if (children.arrayLiteral) {
      const litNode = getFirstNode(children.arrayLiteral)!;
      const litChildren = litNode.children as CstChildren;
      return {
        kind: "ArrayLiteralExpression",
        sourceSpan: nodeToSourceSpan(litNode),
        elements: this.buildArrayInitialElements(
          getAllNodes(litChildren.arrayInitialElements),
        ),
      } as ArrayLiteralExpression;
    }

    // Check for structure initializer (field := value, ...)
    if (children.structInitializer) {
      return this.buildStructInitializerExpression(
        getFirstNode(children.structInitializer)!,
      );
    }

    // Check for __NEW(type) or __NEW(type, size) expression
    if (children.newExpression) {
      return this.buildNewExpression(getFirstNode(children.newExpression)!);
    }

    // Check for THIS access expression
    if (children.selfPlace) {
      return this.buildVariableExpression(getFirstNode(children.selfPlace)!);
    }
    if (children.thisAccess) {
      return this.buildThisAccessExpression(getFirstNode(children.thisAccess)!);
    }

    // Check for SUPER access expression
    if (children.superAccess) {
      return this.buildSuperAccessExpression(
        getFirstNode(children.superAccess)!,
      );
    }

    // Check for method call expression: instance.method(args)
    if (children.methodCall) {
      return this.withResultPath(
        this.buildMethodCallExpression(getFirstNode(children.methodCall)!),
        children,
      );
    }

    // Check for function call (before variable - both start with Identifier, parser disambiguates)
    if (children.functionCall) {
      return this.withResultPath(
        this.withChainedCalls(
          this.buildFunctionCallExpression(
            getFirstNode(children.functionCall)!,
          ),
          node,
        ),
        children,
      );
    }

    // Check for a block instance called where it stands (`ts[1](IN := x)`)
    const callNode = getFirstNode(children.instanceArguments);
    if (children.variable && callNode) {
      return this.withResultPath(
        this.buildInstanceCall(
          node,
          getFirstNode(children.variable),
          callNode.children as CstChildren,
        ),
        callNode.children as CstChildren,
      );
    }

    // Check for variable
    if (children.variable) {
      return this.buildVariableExpression(getFirstNode(children.variable)!);
    }

    // Check for parenthesized expression
    if (children.expression) {
      const innerExpr = this.buildExpression(
        getFirstNode(children.expression)!,
      );
      if (innerExpr) {
        return {
          kind: "ParenthesizedExpression",
          sourceSpan: nodeToSourceSpan(node),
          expression: innerExpr,
        } as Expression;
      }
    }

    // Check for primary expression
    if (children.primaryExpression) {
      return this.buildPrimaryExpression(
        getFirstNode(children.primaryExpression)!,
      );
    }

    // Try to extract a literal or variable directly
    return this.tryBuildDirectExpression(node);
  }

  /**
   * Build a StructInitializerExpression from a structInitializer CST node.
   * Element order is preserved as written; codegen assigns element by element.
   */
  buildStructInitializerExpression(node: CstNode): StructInitializerExpression {
    const children = node.children as CstChildren;
    const elements: StructElementInitializer[] = [];

    for (const elemNode of getAllNodes(children.structElementInitializer)) {
      const elemChildren = elemNode.children as CstChildren;
      const nameNode = getFirstNode(elemChildren.identifierOrKeyword);
      const valueNode = getFirstNode(elemChildren.expression);
      if (!nameNode || !valueNode) continue;
      const value = this.buildExpression(valueNode);
      if (!value) continue;
      elements.push({
        kind: "StructElementInitializer",
        sourceSpan: nodeToSourceSpan(elemNode),
        name: getIdentifierOrKeywordImage(nameNode),
        value,
      });
    }

    return {
      kind: "StructInitializerExpression",
      sourceSpan: nodeToSourceSpan(node),
      elements,
    };
  }

  /**
   * Build a RefExpression from a CST node.
   */
  buildRefExpression(node: CstNode): RefExpression {
    const children = node.children as CstChildren;
    const variableNode = getFirstNode(children.variable);
    const operand = variableNode
      ? this.buildVariableExpression(variableNode)
      : this.createDummyVariable(node);

    return {
      kind: "RefExpression",
      sourceSpan: nodeToSourceSpan(node),
      operand,
    };
  }

  /**
   * Build a DrefExpression from a CST node.
   */
  buildDrefExpression(node: CstNode): DrefExpression {
    const children = node.children as CstChildren;
    const exprNode = getFirstNode(children.expression);
    const operand = exprNode
      ? this.buildExpression(exprNode)
      : this.createDummyVariable(node);

    return {
      kind: "DrefExpression",
      sourceSpan: nodeToSourceSpan(node),
      operand: operand!,
    };
  }

  /**
   * Build a NewExpression from a CST node.
   * Handles: __NEW(dataType) or __NEW(dataType, expression)
   */
  buildNewExpression(node: CstNode): NewExpression {
    const children = node.children as CstChildren;

    // Get the allocation type from dataType
    const dataTypeNode = getFirstNode(children.dataType);
    const allocationType: TypeReference = dataTypeNode
      ? this.buildTypeReference(dataTypeNode)
      : {
          kind: "TypeReference",
          sourceSpan: nodeToSourceSpan(node),
          name: "INT",
          isReference: false,
          referenceKind: "none",
        };

    // Get optional array size from expression
    let arraySize: Expression | undefined;
    const exprNode = getFirstNode(children.expression);
    if (exprNode) {
      const expr = this.buildExpression(exprNode);
      if (expr) {
        arraySize = expr;
      }
    }

    return {
      kind: "NewExpression",
      sourceSpan: nodeToSourceSpan(node),
      allocationType,
      ...(arraySize !== undefined ? { arraySize } : {}),
    };
  }

  /**
   * Build a DeleteStatement from a CST node.
   * Handles: __DELETE(expression)
   */
  buildDeleteStatement(node: CstNode): DeleteStatement {
    const children = node.children as CstChildren;
    const exprNode = getFirstNode(children.expression);
    const pointer = exprNode
      ? this.buildExpression(exprNode)
      : this.createDummyVariable(node);

    return {
      kind: "DeleteStatement",
      sourceSpan: nodeToSourceSpan(node),
      pointer: pointer!,
    };
  }

  /**
   * Try to build an expression directly from tokens.
   */
  tryBuildDirectExpression(node: CstNode): Expression | undefined {
    const children = node.children as CstChildren;

    // Check for integer literal
    if (children.IntegerLiteral) {
      const token = getFirstToken(children.IntegerLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "INT",
        value: parseIECInteger(token.image),
        rawValue: token.image,
      };
    }

    // Check for real literal
    if (children.RealLiteral) {
      const token = getFirstToken(children.RealLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "REAL",
        value: parseFloat(token.image.replace(/_/g, "")),
        rawValue: token.image,
      };
    }

    // Check for boolean literals
    if (children.TRUE) {
      const token = getFirstToken(children.TRUE)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "BOOL",
        value: true,
        rawValue: "TRUE",
      };
    }

    if (children.FALSE) {
      const token = getFirstToken(children.FALSE)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "BOOL",
        value: false,
        rawValue: "FALSE",
      };
    }

    // Check for time literal
    if (children.TimeLiteral) {
      const token = getFirstToken(children.TimeLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "TIME",
        value: token.image,
        rawValue: token.image,
      };
    }

    // Check for identifier (variable reference)
    if (children.Identifier) {
      const token = getFirstToken(children.Identifier)!;
      return {
        kind: "VariableExpression",
        sourceSpan: tokenToSourceSpan(token),
        name: token.image,
        subscripts: [],
        fieldAccess: [],
        isDereference: false,
      };
    }

    return undefined;
  }

  /**
   * Build a LiteralExpression from a CST node.
   */
  buildLiteralExpression(node: CstNode): LiteralExpression {
    const children = node.children as CstChildren;

    // Check for different literal types

    // Typed string literal: STRING#'abc', WSTRING#"abc". The value is the
    // quoted text, as for an untyped literal of the same kind.
    if (children.TypedStringLiteral) {
      const token = getFirstToken(children.TypedStringLiteral)!;
      const hash = token.image.indexOf("#");
      const prefix = token.image.substring(0, hash).toUpperCase();
      const quoted = token.image.substring(hash + 1);
      // WSTRING#'x' and WCHAR#'x' are double-byte, whichever quote they use
      const wide = quoted.startsWith('"') || prefix.startsWith("W");
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: wide ? "WSTRING" : "STRING",
        value: quoted,
        rawValue: quoted,
        ...(prefix.endsWith("CHAR") && { typePrefix: prefix }),
      };
    }

    // Typed literal: BYTE#255, DWORD#16#FF, INT#0, etc.
    if (children.TypedLiteral) {
      const token = getFirstToken(children.TypedLiteral)!;
      const raw = token.image;
      const hashIdx = raw.indexOf("#");
      const typePrefix = raw.substring(0, hashIdx).toUpperCase();
      const valuePart = raw.substring(hashIdx + 1);
      const numValue = parseIECNumeric(valuePart);
      const litType =
        typePrefix === "REAL" || typePrefix === "LREAL" ? "REAL" : "INT";
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: litType,
        value: numValue,
        rawValue: raw,
        typePrefix,
      };
    }

    if (children.IntegerLiteral) {
      const token = getFirstToken(children.IntegerLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "INT",
        value: parseIECInteger(token.image),
        rawValue: token.image,
      };
    }

    if (children.RealLiteral) {
      const token = getFirstToken(children.RealLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "REAL",
        value: parseFloat(token.image.replace(/_/g, "")),
        rawValue: token.image,
      };
    }

    if (children.TRUE) {
      const token = getFirstToken(children.TRUE)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "BOOL",
        value: true,
        rawValue: "TRUE",
      };
    }

    if (children.FALSE) {
      const token = getFirstToken(children.FALSE)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "BOOL",
        value: false,
        rawValue: "FALSE",
      };
    }

    if (children.StringLiteral) {
      const token = getFirstToken(children.StringLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "STRING",
        value: token.image,
        rawValue: token.image,
      };
    }

    if (children.WideStringLiteral) {
      const token = getFirstToken(children.WideStringLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "WSTRING",
        value: token.image,
        rawValue: token.image,
      };
    }

    if (children.TimeLiteral) {
      const token = getFirstToken(children.TimeLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "TIME",
        value: token.image,
        rawValue: token.image,
      };
    }

    if (children.DateLiteral) {
      const token = getFirstToken(children.DateLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "DATE",
        // Underscores in its numbers only aid reading (IEC 61131-3 Unsigned_Int)
        value: token.image.replace(/_/g, ""),
        rawValue: token.image,
      };
    }

    if (children.TimeOfDayLiteral) {
      const token = getFirstToken(children.TimeOfDayLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "TIME_OF_DAY",
        // Underscores in its numbers only aid reading (IEC 61131-3 Unsigned_Int)
        value: token.image.replace(/_/g, ""),
        rawValue: token.image,
      };
    }

    if (children.DateTimeLiteral) {
      const token = getFirstToken(children.DateTimeLiteral)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "DATE_AND_TIME",
        // Underscores in its numbers only aid reading (IEC 61131-3 Unsigned_Int)
        value: token.image.replace(/_/g, ""),
        rawValue: token.image,
      };
    }

    if (children.NULL) {
      const token = getFirstToken(children.NULL)!;
      return {
        kind: "LiteralExpression",
        sourceSpan: tokenToSourceSpan(token),
        literalType: "NULL",
        value: "NULL",
        rawValue: "NULL",
      };
    }

    // Default fallback
    return {
      kind: "LiteralExpression",
      sourceSpan: nodeToSourceSpan(node),
      literalType: "INT",
      value: 0,
      rawValue: "0",
    };
  }

  /**
   * `E_State#Idle`, the IEC type-qualified enumeration value, is the same
   * value as `E_State.Idle`, which semantics and codegen already resolve, so
   * it is built as that expression. `BOOL#TRUE` / `BOOL#FALSE` share the token
   * and are the boolean literals.
   */
  private buildEnumLiteralExpression(
    token: IToken,
  ): VariableExpression | LiteralExpression {
    const sourceSpan = tokenToSourceSpan(token);
    const hash = token.image.indexOf("#");
    const typeName = token.image.substring(0, hash);
    const member = token.image.substring(hash + 1);
    const upperMember = member.toUpperCase();
    if (
      typeName.toUpperCase() === "BOOL" &&
      (upperMember === "TRUE" || upperMember === "FALSE")
    ) {
      return {
        kind: "LiteralExpression",
        sourceSpan,
        literalType: "BOOL",
        value: upperMember === "TRUE",
        rawValue: upperMember,
      };
    }
    return {
      kind: "VariableExpression",
      sourceSpan,
      name: typeName,
      subscripts: [],
      fieldAccess: [member],
      isDereference: false,
      accessChain: [{ kind: "field", name: member }],
      typedLiteral: true,
    };
  }

  /**
   * Build a VariableExpression from a CST node.
   */
  buildVariableExpression(node: CstNode): VariableExpression {
    const children = node.children as CstChildren;
    // identifierOrKeyword subrule nodes: first is the variable name, rest are field accessors
    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);
    // A directly represented variable (`%QX0.0`) is the base when written;
    // every identifier after it is then a field step. So with THIS or SUPER
    // (a selfPlace), which stand for the instance with or without a caret.
    const selfToken = getFirstToken(children.THIS ?? children.SUPER);
    const directToken = getFirstToken(children.DirectAddress) ?? selfToken;
    const name = directToken
      ? directToken.image.toUpperCase()
      : idOrKwNodes[0]
        ? getIdentifierOrKeywordImage(idOrKwNodes[0])
        : "";
    const stepNodes = directToken ? idOrKwNodes : idOrKwNodes.slice(1);

    // Check for dereference operator (^)
    const isDereference = !!children.Caret;

    // Field access steps after the base name: struct members, bare bit
    // indices (`var.31`) and partial access (`var.%B3`). Sorted by source
    // offset so `s.field.%B1` keeps its written order; appending each kind in
    // turn would group by kind.
    const fieldAccess: string[] = [
      ...stepNodes.map((node) => ({
        offset: getNodeStartOffset(node),
        image: getIdentifierOrKeywordImage(node),
      })),
      ...getAllTokens(children.IntegerLiteral).map((t) => ({
        offset: t.startOffset,
        image: t.image,
      })),
      ...getAllTokens(children.PartialAccess).map((t) => ({
        offset: t.startOffset,
        image: t.image,
      })),
    ]
      .sort((a, b) => a.offset - b.offset)
      .map((step) => step.image);

    // Extract subscript expressions from array access: arr[i], arr[i,j], etc.
    const subscripts: Expression[] = [];
    for (const exprNode of getAllNodes(children.expression)) {
      const expr = this.buildExpression(exprNode);
      if (expr) subscripts.push(expr);
    }

    // Build ordered access chain by sorting markers by source position.
    // This preserves the interleaving of field accesses, subscripts, and dereferences.
    const accessChain = this.buildAccessChain(children);

    const varExpr: VariableExpression = {
      kind: "VariableExpression",
      sourceSpan: nodeToSourceSpan(node),
      name,
      subscripts,
      fieldAccess,
      isDereference,
    };
    if (accessChain.length > (selfToken ? 1 : 0)) {
      varExpr.accessChain = accessChain;
    }
    return varExpr;
  }

  /**
   * Build an ordered access chain from variable CST children.
   * Sorts Dot tokens, LBracket tokens, and Caret tokens by source offset
   * to reconstruct the correct interleaving order.
   */
  private buildAccessChain(children: CstChildren): AccessStep[] {
    type Marker =
      | { kind: "field"; offset: number; name: string }
      | { kind: "subscript"; offset: number; indices: Expression[] }
      | { kind: "dereference"; offset: number };

    const markers: Marker[] = [];

    // Collect field access markers (Dot tokens followed by identifierOrKeyword or IntegerLiteral)
    const dotTokens = getAllTokens(children.Dot);
    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);
    const intLiteralTokens = getAllTokens(children.IntegerLiteral);

    // Build a list of field targets sorted by offset: identifier and integer literal tokens after dots
    const fieldTargets: Array<{ offset: number; name: string }> = [];
    const first = getFirstToken(
      children.DirectAddress ?? children.THIS ?? children.SUPER,
    )
      ? 0
      : 1;
    for (let i = first; i < idOrKwNodes.length; i++) {
      const n = idOrKwNodes[i]!;
      fieldTargets.push({
        offset: getNodeStartOffset(n),
        name: getIdentifierOrKeywordImage(n),
      });
    }
    for (const t of intLiteralTokens) {
      fieldTargets.push({ offset: t.startOffset, name: t.image });
    }
    // Partial access steps (`var.%B3`) are field targets too.
    for (const t of getAllTokens(children.PartialAccess)) {
      fieldTargets.push({ offset: t.startOffset, name: t.image });
    }
    fieldTargets.sort((a, b) => a.offset - b.offset);

    // Each dot token corresponds to one field target (in order)
    const sortedDots = [...dotTokens].sort(
      (a, b) => a.startOffset - b.startOffset,
    );
    for (let i = 0; i < sortedDots.length && i < fieldTargets.length; i++) {
      markers.push({
        kind: "field",
        offset: sortedDots[i]!.startOffset,
        name: fieldTargets[i]!.name,
      });
    }

    // Collect subscript markers (LBracket tokens with their associated expressions)
    const lBracketTokens = getAllTokens(children.LBracket);
    const rBracketTokens = getAllTokens(children.RBracket);
    const exprNodes = getAllNodes(children.expression);
    const sortedLBrackets = [...lBracketTokens].sort(
      (a, b) => a.startOffset - b.startOffset,
    );
    const sortedRBrackets = [...rBracketTokens].sort(
      (a, b) => a.startOffset - b.startOffset,
    );

    // Build subscript groups: each [..] pair contains the expressions between them
    let exprIdx = 0;
    for (
      let bracketIdx = 0;
      bracketIdx < sortedLBrackets.length;
      bracketIdx++
    ) {
      const lb = sortedLBrackets[bracketIdx]!;
      const rb = sortedRBrackets[bracketIdx];
      const rbOffset = rb ? rb.startOffset : Infinity;

      const indices: Expression[] = [];
      while (exprIdx < exprNodes.length) {
        const exprOffset = getNodeStartOffset(exprNodes[exprIdx]!);
        if (exprOffset > rbOffset) break;
        if (exprOffset > lb.startOffset) {
          const expr = this.buildExpression(exprNodes[exprIdx]!);
          if (expr) indices.push(expr);
        }
        exprIdx++;
      }
      markers.push({
        kind: "subscript",
        offset: lb.startOffset,
        indices,
      });
    }

    // Collect dereference markers (Caret tokens)
    const caretTokens = getAllTokens(children.Caret);
    for (const c of caretTokens) {
      markers.push({ kind: "dereference", offset: c.startOffset });
    }

    // Sort all markers by source offset
    markers.sort((a, b) => a.offset - b.offset);

    // Convert to AccessStep array
    return markers.map((m): AccessStep => {
      switch (m.kind) {
        case "field":
          return { kind: "field", name: m.name };
        case "subscript":
          return { kind: "subscript", indices: m.indices };
        case "dereference":
          return { kind: "dereference" };
      }
    });
  }

  /**
   * The path of a THIS access longer than one member (IEC 61131-3
   * 6.6.5.7.2: THIS is the own instance and a member path follows it):
   * `THIS.s.n`, `THIS^.a[i]`, ending in `.M(` for a method call. Undefined
   * for `THIS.m` alone.
   */
  private buildThisPath(
    children: CstChildren,
    node: CstNode,
  ): { target: VariableExpression; method?: string } | undefined {
    const fieldNodes = getAllNodes(children.pathField);
    const indexNodes = getAllNodes(children.index);
    const carets = getAllTokens(children.pathCaret);
    const methodNode = getFirstNode(children.pathMethod);
    if (
      fieldNodes.length === 0 &&
      indexNodes.length === 0 &&
      carets.length === 0
    ) {
      // `THIS.m.M()` with nothing between: a method of member m.
      if (methodNode === undefined) return undefined;
    }
    const first = getFirstNode(children.identifierOrKeyword);
    const markers: Array<{ offset: number; step: AccessStep }> = [];
    if (first) {
      markers.push({
        offset: getNodeStartOffset(first),
        step: { kind: "field", name: getIdentifierOrKeywordImage(first) },
      });
    }
    for (const n of fieldNodes) {
      markers.push({
        offset: getNodeStartOffset(n),
        step: { kind: "field", name: getIdentifierOrKeywordImage(n) },
      });
    }
    // Each `[...]` holds the index expressions between its brackets.
    const lbs = getAllTokens(children.LBracket).sort(
      (a, b) => a.startOffset - b.startOffset,
    );
    const rbs = getAllTokens(children.RBracket).sort(
      (a, b) => a.startOffset - b.startOffset,
    );
    lbs.forEach((lb, i) => {
      const end = rbs[i]?.startOffset ?? Infinity;
      const indices = indexNodes
        .filter((e) => {
          const o = getNodeStartOffset(e);
          return o > lb.startOffset && o < end;
        })
        .map((e) => this.buildExpression(e))
        .filter((e): e is Expression => e !== undefined);
      markers.push({
        offset: lb.startOffset,
        step: { kind: "subscript", indices },
      });
    });
    for (const c of carets) {
      markers.push({ offset: c.startOffset, step: { kind: "dereference" } });
    }
    markers.sort((a, b) => a.offset - b.offset);
    const accessChain = markers.map((m) => m.step);
    const target: VariableExpression = {
      kind: "VariableExpression",
      sourceSpan: nodeToSourceSpan(node),
      name: "THIS",
      subscripts: accessChain.flatMap((s) =>
        s.kind === "subscript" ? s.indices : [],
      ),
      fieldAccess: accessChain.flatMap((s) =>
        s.kind === "field" ? [s.name] : [],
      ),
      isDereference: carets.length > 0,
      accessChain,
    };
    return methodNode !== undefined
      ? { target, method: getIdentifierOrKeywordImage(methodNode) }
      : { target };
  }

  /** The arguments of a THIS call (`THIS.m(...)`, `THIS.a.M(...)`). */
  private buildThisArguments(children: CstChildren): Argument[] {
    const args: Argument[] = [];
    const argListNode = getFirstNode(children.argumentList);
    if (argListNode) {
      const argListChildren = argListNode.children as CstChildren;
      for (const argNode of getAllNodes(argListChildren.argument)) {
        args.push(this.buildArgument(argNode));
      }
    }
    return args;
  }

  /**
   * Build a THIS access expression from a thisAccess CST node.
   * THIS.member -> VariableExpression { name: "THIS", fieldAccess: ["member"] }
   * THIS.method(args) -> FunctionCallExpression { functionName: "THIS.method", ... }
   */
  buildThisAccessExpression(node: CstNode): Expression {
    const children = node.children as CstChildren;

    // THIS^ (dereference - return self). A bare THIS (IEC 61131-3 §6.6.5.7.2)
    // names the same instance. `THIS^.x` is `THIS.x`.
    if (!children.Dot) {
      return {
        kind: "VariableExpression",
        sourceSpan: nodeToSourceSpan(node),
        name: "THIS",
        subscripts: [],
        fieldAccess: [],
        isDereference: true,
        ...(children.Caret ? {} : { bareThis: true as const }),
      };
    }

    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);
    const memberName =
      idOrKwNodes.length > 0
        ? getIdentifierOrKeywordImage(idOrKwNodes[0]!)
        : "";

    // A longer path from THIS: `THIS.s.n`, `THIS^.a[i]`, `THIS.inner.M()`.
    const path = this.buildThisPath(children, node);
    if (path !== undefined) {
      if (path.method === undefined) return path.target;
      return {
        kind: "MethodCallExpression",
        sourceSpan: nodeToSourceSpan(node),
        object: path.target,
        methodName: path.method,
        arguments: this.buildThisArguments(children),
      };
    }

    // If there's a LParen, it's a method call
    if (children.LParen) {
      const args: Argument[] = [];
      const argListNode = getFirstNode(children.argumentList);
      if (argListNode) {
        const argListChildren = argListNode.children as CstChildren;
        for (const argNode of getAllNodes(argListChildren.argument)) {
          args.push(this.buildArgument(argNode));
        }
      }
      return {
        kind: "FunctionCallExpression",
        sourceSpan: nodeToSourceSpan(node),
        functionName: `THIS.${memberName}`,
        arguments: args,
      };
    }

    // Otherwise it's member access
    return {
      kind: "VariableExpression",
      sourceSpan: nodeToSourceSpan(node),
      name: "THIS",
      subscripts: [],
      fieldAccess: [memberName],
      isDereference: false,
    };
  }

  /**
   * Build a SUPER access expression from a superAccess CST node.
   * SUPER.method(args) -> FunctionCallExpression { functionName: "SUPER.method", ... }
   * SUPER.member -> VariableExpression { name: "SUPER", fieldAccess: ["member"] }
   */
  buildSuperAccessExpression(node: CstNode): Expression {
    const children = node.children as CstChildren;
    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);

    // SUPER^() — parent body call (no method name)
    if (idOrKwNodes.length === 0) {
      const args: Argument[] = [];
      const argListNode = getFirstNode(children.argumentList);
      if (argListNode) {
        const argListChildren = argListNode.children as CstChildren;
        for (const argNode of getAllNodes(argListChildren.argument)) {
          args.push(this.buildArgument(argNode));
        }
      }
      return {
        kind: "FunctionCallExpression",
        sourceSpan: nodeToSourceSpan(node),
        functionName: "SUPER",
        arguments: args,
      };
    }

    const memberName = getIdentifierOrKeywordImage(idOrKwNodes[0]!);

    // SUPER^.method(args) — parent method call
    if (children.LParen) {
      const args: Argument[] = [];
      const argListNode = getFirstNode(children.argumentList);
      if (argListNode) {
        const argListChildren = argListNode.children as CstChildren;
        for (const argNode of getAllNodes(argListChildren.argument)) {
          args.push(this.buildArgument(argNode));
        }
      }
      return {
        kind: "FunctionCallExpression",
        sourceSpan: nodeToSourceSpan(node),
        functionName: `SUPER.${memberName}`,
        arguments: args,
      };
    }

    // SUPER^.member — parent member access
    return {
      kind: "VariableExpression",
      sourceSpan: nodeToSourceSpan(node),
      name: "SUPER",
      subscripts: [],
      fieldAccess: [memberName],
      isDereference: false,
    };
  }

  /**
   * Build a method call expression: instance.method(args)
   * Maps to FunctionCallExpression with functionName = "instance.method"
   */
  buildMethodCallExpression(
    node: CstNode,
  ): FunctionCallExpression | MethodCallExpression {
    return this.withChainedCalls(this.buildMethodCallBase(node), node);
  }

  /** `.M(a).N(b)` after a call: nested MethodCallExpression nodes. */
  private withChainedCalls(
    first: FunctionCallExpression | MethodCallExpression,
    node: CstNode,
  ): FunctionCallExpression | MethodCallExpression {
    let result = first;
    for (const chainNode of getAllNodes(
      (node.children as CstChildren).chainedMethodCall,
    ))
      result = this.buildChainedCall(chainNode, result, node);
    return result;
  }

  /**
   * The first call of a methodCall / methodCallStatement node. `inst.M(…)`
   * stays the dotted FunctionCallExpression "inst.M"; a method on a longer
   * path (`units[i].M(…)`, `a.b.M(…)`) is a MethodCallExpression on it.
   */
  private buildMethodCallBase(
    node: CstNode,
  ): FunctionCallExpression | MethodCallExpression {
    const children = node.children as CstChildren;
    const objectNode = getFirstNode(children.variable);
    const object = objectNode
      ? this.buildVariableExpression(objectNode)
      : this.createDummyVariable(node);
    const methodNode = getFirstNode(children.identifierOrKeyword);
    const methodName = methodNode
      ? getIdentifierOrKeywordImage(methodNode)
      : "";

    const args: Argument[] = [];
    const argListNode = getFirstNode(children.argumentList);
    if (argListNode) {
      const argListChildren = argListNode.children as CstChildren;
      for (const argNode of getAllNodes(argListChildren.argument)) {
        args.push(this.buildArgument(argNode));
      }
    }

    const isPlainName =
      object.subscripts.length === 0 &&
      object.fieldAccess.length === 0 &&
      !object.isDereference;
    if (isPlainName) {
      return {
        kind: "FunctionCallExpression",
        sourceSpan: nodeToSourceSpan(node),
        functionName: `${object.name}.${methodName}`,
        arguments: args,
      };
    }
    return {
      kind: "MethodCallExpression",
      sourceSpan: nodeToSourceSpan(node),
      object,
      methodName,
      arguments: args,
    };
  }

  /**
   * Build a FunctionCallExpression from a functionCall CST node.
   */
  buildFunctionCallExpression(node: CstNode): FunctionCallExpression {
    const children = node.children as CstChildren;
    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);
    const functionName = idOrKwNodes[0]
      ? getIdentifierOrKeywordImage(idOrKwNodes[0])
      : "";

    const args: Argument[] = [];
    const argListNode = getFirstNode(children.argumentList);
    if (argListNode) {
      const argListChildren = argListNode.children as CstChildren;
      for (const argNode of getAllNodes(argListChildren.argument)) {
        args.push(this.buildArgument(argNode));
      }
    }

    return {
      kind: "FunctionCallExpression",
      sourceSpan: nodeToSourceSpan(node),
      functionName,
      arguments: args,
    };
  }

  /**
   * Build a MethodCallExpression from a chainedMethodCall CST node.
   * Wraps the previous expression as the object of the chained call.
   */
  private buildChainedCall(
    chainNode: CstNode,
    objectExpr: Expression,
    parentNode: CstNode,
  ): MethodCallExpression {
    const chainChildren = chainNode.children as CstChildren;
    const chainIdOrKw = getAllNodes(chainChildren.identifierOrKeyword);
    const chainMethodName = chainIdOrKw[0]
      ? getIdentifierOrKeywordImage(chainIdOrKw[0])
      : "";

    const chainArgs: Argument[] = [];
    const chainArgList = getFirstNode(chainChildren.argumentList);
    if (chainArgList) {
      const chainArgListChildren = chainArgList.children as CstChildren;
      for (const argNode of getAllNodes(chainArgListChildren.argument)) {
        chainArgs.push(this.buildArgument(argNode));
      }
    }

    return {
      kind: "MethodCallExpression",
      sourceSpan: nodeToSourceSpan(parentNode),
      object: objectExpr,
      methodName: chainMethodName,
      arguments: chainArgs,
    };
  }

  /**
   * Build an Argument from an argument CST node.
   */
  buildArgument(node: CstNode): Argument {
    const children = node.children as CstChildren;

    let name: string | undefined;
    let isOutput = false;

    // Check for named argument: identifierOrKeyword (Assign | OutputAssign)
    // Named params can use contextual keywords like SET := TRUE
    const idOrKwNode = getFirstNode(children.identifierOrKeyword);
    if (idOrKwNode) {
      // Named argument - check if it's input (:=) or output (=>)
      if (children.Assign || children.OutputAssign) {
        name = getIdentifierOrKeywordImage(idOrKwNode);
        isOutput = !!children.OutputAssign;
      }
    }

    // Build the value expression
    const exprNode = getFirstNode(children.expression);
    const value = exprNode
      ? (this.buildExpression(exprNode) ?? this.createDummyLiteral(node))
      : this.createDummyLiteral(node);

    return {
      kind: "Argument",
      sourceSpan: nodeToSourceSpan(node),
      isOutput,
      value,
      ...(name !== undefined ? { name } : {}),
      ...(children.NOT ? { negated: true } : {}),
      ...(!exprNode ? { blank: true } : {}),
    };
  }

  /**
   * Build a FunctionCallStatement from a functionCallStatement CST node.
   */
  buildFunctionCallStatement(node: CstNode): FunctionCallStatement {
    const children = node.children as CstChildren;
    const callNode = getFirstNode(children.functionCall);
    const call = callNode
      ? this.withChainedCalls(this.buildFunctionCallExpression(callNode), node)
      : {
          kind: "FunctionCallExpression" as const,
          sourceSpan: nodeToSourceSpan(node),
          functionName: "",
          arguments: [] as Argument[],
        };

    return {
      kind: "FunctionCallStatement",
      sourceSpan: nodeToSourceSpan(node),
      call,
    };
  }

  /**
   * Build `units[0](args);` — invoking a function block instance held in an
   * array element.
   *
   * Reuses FunctionCallStatement: `functionName` is the base variable name, so
   * the declared type still resolves the usual way, and `instance` carries the
   * subscripted expression the invocation is emitted against.
   */
  buildInstanceCallStatement(node: CstNode): FunctionCallStatement {
    const children = node.children as CstChildren;
    return {
      kind: "FunctionCallStatement",
      sourceSpan: nodeToSourceSpan(node),
      call: this.buildInstanceCall(
        node,
        getFirstNode(children.variable),
        children,
      ),
    };
  }

  /** What an expression reads of a call where it stands: `.Q`, `[...]`, `^`. */
  private withResultPath<
    C extends FunctionCallExpression | MethodCallExpression,
  >(call: C, children: CstChildren): C {
    const path = getFirstNode(children.resultPath);
    if (!path) return call;
    const c = path.children as CstChildren;
    const steps = [
      ...getAllNodes(c.identifierOrKeyword).map((n) => ({
        at: nodeToSourceSpan(n),
        text: `.${getIdentifierOrKeywordImage(n)}`,
      })),
      ...[
        ...getAllTokens(c.IntegerLiteral),
        ...getAllTokens(c.PartialAccess),
      ].map((t) => ({ at: tokenToSourceSpan(t), text: `.${t.image}` })),
      ...getAllTokens(c.LBracket).map((t) => ({
        at: tokenToSourceSpan(t),
        text: "[...]",
      })),
      ...getAllTokens(c.Caret).map((t) => ({
        at: tokenToSourceSpan(t),
        text: "^",
      })),
    ];
    steps.sort(
      (a, b) =>
        a.at.startLine - b.at.startLine || a.at.startCol - b.at.startCol,
    );
    return { ...call, resultPath: steps.map((x) => x.text).join("") };
  }

  private buildInstanceCall(
    node: CstNode,
    variableNode: CstNode | undefined,
    children: CstChildren,
  ): FunctionCallExpression {
    const instance = variableNode
      ? this.buildVariableExpression(variableNode)
      : undefined;
    const args: Argument[] = [];
    const argListNode = getFirstNode(children.argumentList);
    if (argListNode) {
      const argListChildren = argListNode.children as CstChildren;
      for (const argNode of getAllNodes(argListChildren.argument)) {
        args.push(this.buildArgument(argNode));
      }
    }

    return {
      kind: "FunctionCallExpression",
      sourceSpan: nodeToSourceSpan(node),
      functionName: instance?.name ?? "",
      arguments: args,
      ...(instance !== undefined ? { instance } : {}),
    };
  }

  /**
   * Build a method call statement: instance.method(args);
   * Maps to FunctionCallStatement with functionName = "instance.method"
   */
  buildMethodCallStatement(node: CstNode): FunctionCallStatement {
    return {
      kind: "FunctionCallStatement",
      sourceSpan: nodeToSourceSpan(node),
      call: this.withChainedCalls(this.buildMethodCallBase(node), node),
    };
  }

  /**
   * Build a THIS statement, a call: THIS.method(args);, THIS.inst(args);
   */
  buildThisStatement(node: CstNode): Statement {
    const children = node.children as CstChildren;
    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);
    const memberName =
      idOrKwNodes.length > 0
        ? getIdentifierOrKeywordImage(idOrKwNodes[0]!)
        : "";

    // A longer path from THIS: `THIS.inner.M();`, `THIS.cs[0]();`.
    const path = this.buildThisPath(children, node);
    if (path !== undefined) {
      // `THIS^.cs[0](inc := 5)`: a call of the block instance at the path,
      // as `cs[0](inc := 5)` is (the path is the block's own member).
      const steps = path.target.accessChain ?? [];
      const first = steps[0];
      if (path.method === undefined && first?.kind === "field") {
        const rest = steps.slice(1);
        const instance: VariableExpression = {
          kind: "VariableExpression",
          sourceSpan: path.target.sourceSpan,
          name: first.name,
          subscripts: rest[0]?.kind === "subscript" ? [...rest[0].indices] : [],
          fieldAccess: rest.flatMap((st) =>
            st.kind === "field" ? [st.name] : [],
          ),
          isDereference: false,
          accessChain: rest,
        };
        return {
          kind: "FunctionCallStatement",
          sourceSpan: nodeToSourceSpan(node),
          call: {
            kind: "FunctionCallExpression",
            sourceSpan: nodeToSourceSpan(node),
            functionName: first.name,
            arguments: this.buildThisArguments(children),
            instance,
          },
        } as FunctionCallStatement;
      }
      const call: MethodCallExpression = {
        kind: "MethodCallExpression",
        sourceSpan: nodeToSourceSpan(node),
        object: path.target,
        methodName: path.method ?? "",
        arguments: this.buildThisArguments(children),
      };
      return {
        kind: "FunctionCallStatement",
        sourceSpan: nodeToSourceSpan(node),
        call,
      } as FunctionCallStatement;
    }

    const args: Argument[] = [];
    const argListNode = getFirstNode(children.argumentList);
    if (argListNode) {
      const argListChildren = argListNode.children as CstChildren;
      for (const argNode of getAllNodes(argListChildren.argument)) {
        args.push(this.buildArgument(argNode));
      }
    }

    return {
      kind: "FunctionCallStatement",
      sourceSpan: nodeToSourceSpan(node),
      call: {
        kind: "FunctionCallExpression",
        sourceSpan: nodeToSourceSpan(node),
        functionName: `THIS.${memberName}`,
        arguments: args,
      },
    } as FunctionCallStatement;
  }

  /**
   * Build a SUPER call statement: SUPER^(); or SUPER^.method(args);
   * Body call → functionName = "SUPER"; method call → functionName = "SUPER.method"
   */
  buildSuperCallStatement(node: CstNode): FunctionCallStatement {
    const children = node.children as CstChildren;
    const idOrKwNodes = getAllNodes(children.identifierOrKeyword);

    const args: Argument[] = [];
    const argListNode = getFirstNode(children.argumentList);
    if (argListNode) {
      const argListChildren = argListNode.children as CstChildren;
      for (const argNode of getAllNodes(argListChildren.argument)) {
        args.push(this.buildArgument(argNode));
      }
    }

    // SUPER^() — parent body call (no method name)
    if (idOrKwNodes.length === 0) {
      return {
        kind: "FunctionCallStatement",
        sourceSpan: nodeToSourceSpan(node),
        call: {
          kind: "FunctionCallExpression",
          sourceSpan: nodeToSourceSpan(node),
          functionName: "SUPER",
          arguments: args,
        },
      };
    }

    // SUPER^.method(args) — parent method call
    const methodName = getIdentifierOrKeywordImage(idOrKwNodes[0]!);
    return {
      kind: "FunctionCallStatement",
      sourceSpan: nodeToSourceSpan(node),
      call: {
        kind: "FunctionCallExpression",
        sourceSpan: nodeToSourceSpan(node),
        functionName: `SUPER.${methodName}`,
        arguments: args,
      },
    };
  }

  /**
   * Create a dummy variable expression for error recovery.
   */
  private createDummyVariable(node: CstNode): VariableExpression {
    return {
      kind: "VariableExpression",
      sourceSpan: nodeToSourceSpan(node),
      name: "_dummy",
      subscripts: [],
      fieldAccess: [],
      isDereference: false,
    };
  }

  /**
   * Try to extract an integer value from a simple expression CST node.
   * Handles integer literals and unary minus on integer literals.
   */
  private extractIntegerFromExpression(exprNode: CstNode): number | undefined {
    // Walk down expression → orExpression → xorExpression → ... → unaryExpression → primaryExpression → literal
    // Rather than tracing through every level, build the expression AST and check if it's a literal
    try {
      const expr = this.buildExpression(exprNode);
      if (!expr) return undefined;
      if (expr.kind === "LiteralExpression") {
        const val = Number(expr.value);
        if (!isNaN(val) && Number.isInteger(val)) return val;
      }
      if (
        expr.kind === "UnaryExpression" &&
        expr.operator === "-" &&
        expr.operand.kind === "LiteralExpression"
      ) {
        const val = -Number(expr.operand.value);
        if (!isNaN(val) && Number.isInteger(val)) return val;
      }
      // Resolve constant references (e.g., ARRAY[0..n] where n is VAR CONSTANT)
      if (
        expr.kind === "VariableExpression" &&
        expr.fieldAccess.length === 0 &&
        expr.subscripts.length === 0
      ) {
        const constVal = this.lookupConstant(expr.name);
        if (constVal !== undefined) return constVal;
      }
      // "constant - 1" (ARRAY[0..n-1]), a named value (ARRAY[T#A..T#B])
      const value = this.evaluateConstantExpr(expr);
      if (value !== undefined) return value;
    } catch {
      // Fall through
    }
    return undefined;
  }

  /**
   * Evaluate a constant expression that may reference VAR CONSTANT values.
   * Supports integer arithmetic (+, -, *, /, MOD) and parentheses.
   */
  private evaluateConstantExpr(expr: Expression): number | undefined {
    if (expr.kind === "LiteralExpression") {
      const val = Number(expr.value);
      if (!isNaN(val) && Number.isInteger(val)) return val;
      return undefined;
    }
    // a constant, a named value (T.A or T#A), each perhaps qualified (NS.C, NS.T.A)
    if (expr.kind === "VariableExpression" && expr.subscripts.length === 0) {
      return this.lookupConstant([expr.name, ...expr.fieldAccess].join("."));
    }
    if (expr.kind === "ParenthesizedExpression") {
      return this.evaluateConstantExpr(expr.expression);
    }
    if (expr.kind === "UnaryExpression" && expr.operator !== "NOT") {
      const val = this.evaluateConstantExpr(expr.operand);
      return val !== undefined && expr.operator === "-" ? 0 - val : val;
    }
    if (expr.kind === "BinaryExpression") {
      const left = this.evaluateConstantExpr(expr.left);
      const right = this.evaluateConstantExpr(expr.right);
      if (left === undefined || right === undefined) return undefined;
      switch (expr.operator) {
        case "+":
          return left + right;
        case "-":
          return left - right;
        case "*":
          return left * right;
        case "/":
          return right === 0 ? undefined : Math.trunc(left / right) + 0;
        case "MOD": // IN1 MOD 0 is 0 (IEC 61131-3 Table 29 e)
          return right === 0 ? 0 : (left % right) + 0;
        default:
          return undefined;
      }
    }
    return undefined;
  }

  /**
   * Extract statements from a statementList CST node.
   */
  private extractStatementsFromList(listNode?: CstNode): Statement[] {
    const stmts: Statement[] = [];
    if (listNode) {
      const listChildren = listNode.children as CstChildren;
      for (const stmtNode of getAllNodes(listChildren.statement)) {
        const stmt = this.buildStatement(stmtNode);
        if (stmt) stmts.push(...(Array.isArray(stmt) ? stmt : [stmt]));
      }
    }
    return stmts;
  }

  private createDummyLiteral(node: CstNode): LiteralExpression {
    return {
      kind: "LiteralExpression",
      sourceSpan: nodeToSourceSpan(node),
      literalType: "INT",
      value: 0,
      rawValue: "0",
    };
  }

  // ===========================================================================
  // Test File AST Building
  // ===========================================================================

  /**
   * Build a TestFile from the testFile CST node.
   */
  buildTestFile(cst: CstNode): import("./ast.js").TestFile {
    const children = cst.children as CstChildren;
    const testCases = getAllNodes(children.testCase).map((tc) =>
      this.buildTestCase(tc),
    );
    const result: import("./ast.js").TestFile = { fileName: "", testCases };
    const setupNode = getFirstNode(children.setupBlock);
    if (setupNode) {
      result.setup = this.buildSetupBlock(setupNode);
    }
    const teardownNode = getFirstNode(children.teardownBlock);
    if (teardownNode) {
      result.teardown = this.buildTeardownBlock(teardownNode);
    }
    return result;
  }

  /**
   * Build a SetupBlock from a setupBlock CST node.
   */
  buildSetupBlock(cst: CstNode): import("./ast.js").SetupBlock {
    const children = cst.children as CstChildren;
    const varBlocks = getAllNodes(children.varBlock).map((vb) =>
      this.buildVarBlock(vb),
    );
    const body = this.buildTestStatementList(
      getFirstNode(children.testStatementList)!,
    );
    return { varBlocks, body, sourceSpan: nodeToSourceSpan(cst) };
  }

  /**
   * Build a TeardownBlock from a teardownBlock CST node.
   */
  buildTeardownBlock(cst: CstNode): import("./ast.js").TeardownBlock {
    const children = cst.children as CstChildren;
    const body = this.buildTestStatementList(
      getFirstNode(children.testStatementList)!,
    );
    return { body, sourceSpan: nodeToSourceSpan(cst) };
  }

  /**
   * Build a TestCase from a testCase CST node.
   */
  buildTestCase(cst: CstNode): import("./ast.js").TestCase {
    const children = cst.children as CstChildren;
    const nameToken = getFirstToken(children.StringLiteral);
    // Remove surrounding quotes from test name
    const name = nameToken ? nameToken.image.slice(1, -1) : "";
    const varBlocks = getAllNodes(children.varBlock).map((vb) =>
      this.buildVarBlock(vb),
    );
    const body = this.buildTestStatementList(
      getFirstNode(children.testStatementList)!,
    );
    return {
      name,
      varBlocks,
      body,
      sourceSpan: nodeToSourceSpan(cst),
    };
  }

  /**
   * Build a list of test statements from a testStatementList CST node.
   */
  buildTestStatementList(cst: CstNode): import("./ast.js").TestStatement[] {
    const children = cst.children as CstChildren;
    const stmts: import("./ast.js").TestStatement[] = [];
    for (const node of getAllNodes(children.testStatement)) {
      stmts.push(this.buildTestStatement(node));
    }
    return stmts;
  }

  /**
   * Build a single test statement (assert call, mock statement, or regular statement).
   */
  buildTestStatement(cst: CstNode): import("./ast.js").TestStatement {
    const children = cst.children as CstChildren;
    const assertNode = getFirstNode(children.assertCall);
    if (assertNode) {
      return this.buildAssertCall(assertNode);
    }
    const advanceTimeNode = getFirstNode(children.advanceTimeStatement);
    if (advanceTimeNode) {
      return this.buildAdvanceTimeStatement(advanceTimeNode);
    }
    const mockNode = getFirstNode(children.mockStatement);
    if (mockNode) {
      return this.buildMockStatement(mockNode);
    }
    const mockVerifyNode = getFirstNode(children.mockVerifyStatement);
    if (mockVerifyNode) {
      return this.buildMockVerifyStatement(mockVerifyNode);
    }
    const stmtNode = getFirstNode(children.statement);
    if (stmtNode) {
      const stmt = this.buildStatement(stmtNode);
      // A test statement is a single assertion/action — if a chained assignment
      // ever desugars to several, the effective (last) one is what it asserts.
      if (stmt) return Array.isArray(stmt) ? stmt[stmt.length - 1]! : stmt;
    }
    throw new Error("Empty test statement");
  }

  /**
   * Build an AdvanceTimeStatement from an advanceTimeStatement CST node.
   */
  buildAdvanceTimeStatement(
    cst: CstNode,
  ): import("./ast.js").AdvanceTimeStatement {
    const children = cst.children as CstChildren;
    const exprNode = getFirstNode(children.expression);
    const duration = exprNode
      ? (this.buildExpression(exprNode) ?? this.createDummyLiteral(cst))
      : this.createDummyLiteral(cst);
    return {
      kind: "AdvanceTimeStatement",
      duration,
      sourceSpan: nodeToSourceSpan(cst),
    };
  }

  /**
   * Extract a qualified identifier path (Identifier.Identifier...) from a qualifiedIdentifier CST node.
   */
  private buildQualifiedIdentifier(cst: CstNode): string[] {
    const children = cst.children as CstChildren;
    return getAllTokens(children.Identifier).map((t) => t.image);
  }

  /**
   * Build a MockFBStatement or MockFunctionStatement from a mockStatement CST node.
   */
  buildMockStatement(
    cst: CstNode,
  ):
    | import("./ast.js").MockFBStatement
    | import("./ast.js").MockFunctionStatement {
    const children = cst.children as CstChildren;

    // MOCK_FUNCTION FuncName RETURNS expression ;
    if (children.MOCK_FUNCTION) {
      const nameToken = getFirstToken(children.Identifier);
      const functionName = nameToken?.image ?? "";
      const exprNode = getFirstNode(children.expression);
      const returnValue = exprNode
        ? (this.buildExpression(exprNode) ?? this.createDummyLiteral(cst))
        : this.createDummyLiteral(cst);
      return {
        kind: "MockFunctionStatement",
        functionName,
        returnValue,
        sourceSpan: nodeToSourceSpan(cst),
      };
    }

    // MOCK instance.path ;
    const qidNode = getFirstNode(children.qualifiedIdentifier);
    const instancePath = qidNode ? this.buildQualifiedIdentifier(qidNode) : [];
    return {
      kind: "MockFBStatement",
      instancePath,
      sourceSpan: nodeToSourceSpan(cst),
    };
  }

  /**
   * Build a MockVerifyCalledStatement or MockVerifyCallCountStatement.
   */
  buildMockVerifyStatement(
    cst: CstNode,
  ):
    | import("./ast.js").MockVerifyCalledStatement
    | import("./ast.js").MockVerifyCallCountStatement {
    const children = cst.children as CstChildren;

    // MOCK_VERIFY_CALL_COUNT(instance.path, count)
    if (children.MOCK_VERIFY_CALL_COUNT) {
      const qidNode = getFirstNode(children.qualifiedIdentifier);
      const instancePath = qidNode
        ? this.buildQualifiedIdentifier(qidNode)
        : [];
      const exprNode = getFirstNode(children.expression);
      const expectedCount = exprNode
        ? (this.buildExpression(exprNode) ?? this.createDummyLiteral(cst))
        : this.createDummyLiteral(cst);
      return {
        kind: "MockVerifyCallCountStatement",
        instancePath,
        expectedCount,
        sourceSpan: nodeToSourceSpan(cst),
      };
    }

    // MOCK_VERIFY_CALLED(instance.path)
    const qidNode = getFirstNode(children.qualifiedIdentifier);
    const instancePath = qidNode ? this.buildQualifiedIdentifier(qidNode) : [];
    return {
      kind: "MockVerifyCalledStatement",
      instancePath,
      sourceSpan: nodeToSourceSpan(cst),
    };
  }

  /**
   * Build an AssertCall from an assertCall CST node.
   */
  buildAssertCall(cst: CstNode): import("./ast.js").AssertCall {
    const children = cst.children as CstChildren;

    // Determine assert type from which token was consumed
    let assertType: import("./ast.js").AssertType;
    const tokenNames: Array<[string, import("./ast.js").AssertType]> = [
      ["ASSERT_EQ", "ASSERT_EQ"],
      ["ASSERT_NEQ", "ASSERT_NEQ"],
      ["ASSERT_TRUE", "ASSERT_TRUE"],
      ["ASSERT_FALSE", "ASSERT_FALSE"],
      ["ASSERT_GT", "ASSERT_GT"],
      ["ASSERT_LT", "ASSERT_LT"],
      ["ASSERT_GE", "ASSERT_GE"],
      ["ASSERT_LE", "ASSERT_LE"],
      ["ASSERT_NEAR", "ASSERT_NEAR"],
    ];
    let found = false;
    assertType = "ASSERT_EQ"; // default, overridden below
    for (const [tokenName, type] of tokenNames) {
      if (getFirstToken(children[tokenName])) {
        assertType = type;
        found = true;
        break;
      }
    }
    if (!found) {
      throw new Error("Unknown assert type");
    }

    // Collect all expression arguments
    const allArgs = getAllNodes(children.expression)
      .map((e) => this.buildExpression(e))
      .filter((e): e is import("./ast.js").Expression => e !== undefined);

    // Check for optional message (last STRING literal argument)
    let message: string | undefined;
    const lastArg = allArgs[allArgs.length - 1];
    const minArgs = this.getMinAssertArgs(assertType);
    if (
      lastArg &&
      allArgs.length > minArgs &&
      lastArg.kind === "LiteralExpression" &&
      lastArg.literalType === "STRING"
    ) {
      message = lastArg.rawValue.replace(/^'|'$/g, "");
      allArgs.pop();
    }

    const result: import("./ast.js").AssertCall = {
      kind: "AssertCall",
      assertType,
      args: allArgs,
      sourceSpan: nodeToSourceSpan(cst),
    };
    if (message !== undefined) {
      result.message = message;
    }
    return result;
  }

  /**
   * Returns the minimum required argument count for an assert type.
   */
  private getMinAssertArgs(assertType: import("./ast.js").AssertType): number {
    switch (assertType) {
      case "ASSERT_TRUE":
      case "ASSERT_FALSE":
        return 1;
      case "ASSERT_EQ":
      case "ASSERT_NEQ":
      case "ASSERT_GT":
      case "ASSERT_LT":
      case "ASSERT_GE":
      case "ASSERT_LE":
        return 2;
      case "ASSERT_NEAR":
        return 3;
    }
  }
}

/**
 * Build an AST from a CST.
 * Convenience function that creates a builder and builds the AST.
 * @param cst - The Chevrotain CST root node
 * @param fileName - Optional source file name to set on all sourceSpan.file fields
 * @param globalConstants - Constants set by the build (`-D`, library settings)
 * @param sourceConstants - Global constants of all sources, from collectGlobalConstants
 */
export function buildAST(
  cst: CstNode,
  fileName?: string,
  globalConstants?: Record<string, number>,
  sourceConstants?: ReadonlyMap<string, number>,
): CompilationUnit {
  const builder = new ASTBuilder();
  for (const [name, value] of sourceConstants ?? []) {
    builder.setGlobalConstant(name, value);
  }
  // Seed the constant map with global constants (e.g., STRING_LENGTH, LIST_LENGTH)
  // so inline array dimensions like ARRAY[0..STRING_LENGTH] resolve correctly.
  if (globalConstants) {
    for (const [name, value] of Object.entries(globalConstants)) {
      builder.setGlobalConstant(name, value);
    }
  }
  const ast = builder.buildCompilationUnit(cst);
  omitEmptyInputs(ast);
  if (fileName) {
    setFileOnSpans(ast, fileName);
  }
  return ast;
}

/**
 * Integer VAR_GLOBAL CONSTANTs of all sources, upper-case name to value, for array bounds and string lengths. A
 * constant may use one of another source, whatever their order. `enumsAreInts`: the values of enumerations without a
 * base type too (CODESYS).
 */
export function collectGlobalConstants(
  sources: { cst: CstNode; list?: string | undefined }[],
  seed: Record<string, number> = {},
  enumsAreInts = false,
): Map<string, number> {
  const found = new Map<string, number>();
  // a constant of a named list is `LIST.N` too, and `N` unless another list has one
  const inList = new Map<string, Set<string>>();
  for (let before = -1; before !== found.size; ) {
    before = found.size;
    for (const { cst, list } of sources) {
      const builder = new ASTBuilder(enumsAreInts);
      for (const [name, value] of [...Object.entries(seed), ...found]) {
        builder.setGlobalConstant(name, value);
      }
      const prefix = list === undefined ? "" : `${list.toUpperCase()}.`;
      if (prefix)
        for (const [name, value] of found)
          if (name.startsWith(prefix))
            builder.setGlobalConstant(name.slice(prefix.length), value);
      for (const [name, value] of builder.collectGlobalConstants(cst)) {
        if (prefix && !name.includes(".")) {
          found.set(prefix + name, value);
          const having = inList.get(name) ?? new Set();
          inList.set(name, having.add(prefix));
          if (having.size > 1) {
            found.delete(name);
            continue;
          }
        }
        found.set(name, value);
      }
    }
  }
  return found;
}

/**
 * Build a TestFile AST from a test file CST.
 * Convenience function that creates a builder and builds the test AST.
 * @param cst - The Chevrotain CST root node from parseTestSource()
 * @param fileName - The test file name
 */
export function buildTestAST(
  cst: CstNode,
  fileName: string,
): import("./ast.js").TestFile {
  const builder = new ASTBuilder();
  const testFile = builder.buildTestFile(cst);
  omitEmptyInputs(testFile as unknown as ASTNode);
  testFile.fileName = fileName;
  // Set file on all sourceSpan objects
  setFileOnSpans(testFile, fileName);
  return testFile;
}

/**
 * Recursively set the file field on all sourceSpan objects in an AST.
 */
function setFileOnSpans(node: unknown, fileName: string): void {
  if (node === null || node === undefined || typeof node !== "object") return;

  const obj = node as Record<string, unknown>;
  if (
    obj.sourceSpan &&
    typeof obj.sourceSpan === "object" &&
    "file" in (obj.sourceSpan as Record<string, unknown>)
  ) {
    (obj.sourceSpan as Record<string, unknown>).file = fileName;
  }

  for (const value of Object.values(obj)) {
    if (Array.isArray(value)) {
      for (const item of value) {
        setFileOnSpans(item, fileName);
      }
    } else if (typeof value === "object" && value !== null) {
      setFileOnSpans(value, fileName);
    }
  }
}
