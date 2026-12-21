// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * STruC++ Library Compiler
 *
 * Compiles ST source files into a library: manifest + C++ output.
 * Libraries expose their functions, FBs, and types for use by other compilations.
 */

import type {
  LibraryCompileResult,
  StlibCompileResult,
  StlibArchive,
} from "./library-manifest.js";
import { HEADER_NAME_RE, STRUCPP_ABI_VERSION } from "./library-manifest.js";
import { compile } from "../index.js";
import type { SourceSpan } from "../types.js";
import { buildChunks } from "./library-chunks.js";
import { evalIntConst } from "../semantic/type-utils.js";
import type { MemberManglingContext } from "../backend/member-mangling.js";
import {
  fbMethodNamesByBlock,
  mangledMemberName,
  userDefinedTypeNames,
} from "../backend/member-mangling.js";
import {
  nativeLanguageFor,
  type NativeSource,
  partitionLibrarySources,
  projectNativeHeaderToSt,
} from "./native-sources.js";
import {
  HEADERS_ATTRIBUTE,
  parseNameList,
  RequirementIndex,
} from "./library-requirements.js";
import { walkAST } from "../ast-utils.js";
import type {
  HeaderRequirement,
  LibraryAttribute,
  LibraryChunk,
  LibraryDependency,
  LibraryFBEntry,
  LibraryInterfaceEntry,
  LibraryManifest,
  LibraryMethodEntry,
  LibraryPropertyEntry,
  LibraryStructField,
  LibraryTypeEntry,
  LibraryTypeRef,
  LibraryVarType,
} from "./library-manifest.js";
import type {
  ASTNode,
  Attribute,
  CompilationUnit,
  Expression,
  FunctionBlockDeclaration,
  InterfaceDeclaration,
  MethodDeclaration,
  PropertyDeclaration,
  TypeDefinition,
  TypeReference,
  VarBlock,
  VarDeclaration,
} from "../frontend/ast.js";

/**
 * Serialize a VAR_INPUT initial-value expression back into an ST string for the
 * manifest (e.g. `255`, `-1`, `10.0`, `T#100ms`, `TRUE`, `MY_CONST`). Parameter
 * defaults are almost always literals or simple expressions; the cases below
 * cover them. Returns undefined for anything it can't faithfully render, so the
 * caller omits the field rather than emit a wrong default.
 */
function serializeInitialValue(expr: Expression): string | undefined {
  // As written in the library's source when it is at hand (a manifest
  // describes names as the engineer spelled them), else rendered.
  const written = writtenText?.(expr);
  if (written !== undefined) return written;
  return renderInitialValue(expr);
}

/** The source text of an expression in the library being compiled, set by compileLibrary. */
let writtenText: ((expr: Expression) => string | undefined) | undefined;

/** A lookup of an expression's text in `sources` by its source span. */
function sourceTextLookup(
  sources: ReadonlyArray<{ fileName: string; source: string }>,
  primaryFile: string,
): (expr: Expression) => string | undefined {
  const lines = new Map(
    sources.map((src) => [src.fileName, src.source.split(/\r\n|\r|\n/)]),
  );
  return (expr) => {
    const span = expr.sourceSpan;
    const file = lines.get(span.file ?? primaryFile);
    if (file === undefined || span.startLine <= 0) return undefined;
    if (span.startLine === span.endLine) {
      const text = file[span.startLine - 1]
        ?.slice(span.startCol - 1, span.endCol)
        .trim();
      return text !== undefined && text.length > 0 ? text : undefined;
    }
    const parts = file.slice(span.startLine - 1, span.endLine);
    if (parts.length === 0) return undefined;
    parts[0] = parts[0]!.slice(span.startCol - 1);
    parts[parts.length - 1] = parts[parts.length - 1]!.slice(0, span.endCol);
    const text = parts.join(" ").replace(/\s+/g, " ").trim();
    return text.length > 0 ? text : undefined;
  };
}

function renderInitialValue(expr: Expression): string | undefined {
  switch (expr.kind) {
    case "LiteralExpression":
      return expr.rawValue;
    case "VariableExpression":
      // A typed enumerated value, `E#Member`.
      if (
        expr.typedLiteral === true &&
        expr.subscripts.length === 0 &&
        expr.fieldAccess.length === 1
      ) {
        return `${expr.name}#${expr.fieldAccess[0]}`;
      }
      // A bare named constant/enum used as a default (no subscripts/fields).
      return expr.subscripts.length === 0 &&
        expr.fieldAccess.length === 0 &&
        !expr.isDereference
        ? expr.name
        : undefined;
    case "UnaryExpression": {
      const operand = serializeInitialValue(expr.operand);
      if (operand === undefined) return undefined;
      return expr.operator === "NOT"
        ? `NOT ${operand}`
        : `${expr.operator}${operand}`;
    }
    case "ParenthesizedExpression": {
      const inner = serializeInitialValue(expr.expression);
      return inner === undefined ? undefined : `(${inner})`;
    }
    case "BinaryExpression": {
      const left = serializeInitialValue(expr.left);
      const right = serializeInitialValue(expr.right);
      return left === undefined || right === undefined
        ? undefined
        : `${left} ${expr.operator} ${right}`;
    }
    default:
      return undefined;
  }
}

/** The declaration sections that hold a function's parameters. */
const FUNCTION_PARAMETER_BLOCKS = new Set([
  "VAR_INPUT",
  "VAR_OUTPUT",
  "VAR_IN_OUT",
]);

/**
 * Serialize a variable's type reference into the manifest format,
 * preserving array dimensions and reference qualifiers.
 */
function serializeVarType(
  name: string,
  typeRef: TypeReference,
): LibraryVarType {
  const entry: LibraryVarType = { name, type: typeRef.name };
  // Lengths as numbers only: a constant's name would not resolve in a consumer.
  if (typeof typeRef.maxLength === "number") {
    entry.maxLength = typeRef.maxLength;
  }
  if (typeRef.elementMaxLength !== undefined) {
    entry.elementMaxLength = typeRef.elementMaxLength;
  }

  if (typeRef.arrayDimensions && typeRef.arrayDimensions.length > 0) {
    entry.arrayDimensions = typeRef.arrayDimensions;
  }
  if (typeRef.elementTypeName) {
    entry.elementTypeName = typeRef.elementTypeName;
  }
  if (typeRef.elementReferenceChain) {
    entry.elementReferenceChain = typeRef.elementReferenceChain;
  }
  if (typeRef.referenceKind && typeRef.referenceKind !== "none") {
    entry.referenceKind = typeRef.referenceKind;
  }
  if (typeRef.referenceChain) {
    entry.referenceChain = typeRef.referenceChain;
  }
  return entry;
}

/** What an alias type names, in the manifest format; undefined for a structure, enumeration or subrange. */
function serializeAliasOf(
  definition: TypeDefinition,
): LibraryTypeRef | undefined {
  if (definition.kind === "TypeReference") return serializeTypeRef(definition);
  if (definition.kind !== "ArrayDefinition") return undefined;
  const dimensions: Array<{ start: number; end: number }> = [];
  for (const d of definition.dimensions) {
    const start = evalIntConst(d.start);
    const end = evalIntConst(d.end);
    if (d.isVariableLength || start === undefined || end === undefined)
      return undefined;
    dimensions.push({ start, end });
  }
  const element = definition.elementType;
  return {
    type: `__INLINE_ARRAY_${element.name}`,
    arrayDimensions: dimensions,
    elementTypeName: element.name,
    ...(typeof element.maxLength === "number"
      ? { elementMaxLength: element.maxLength }
      : {}),
    ...(element.referenceKind !== "none"
      ? {
          elementReferenceChain: element.referenceChain ?? [
            element.referenceKind,
          ],
        }
      : {}),
  };
}

/** A type reference as the manifest records it (a result or property type). */
function serializeTypeRef(typeRef: TypeReference): LibraryTypeRef {
  const ref: Partial<LibraryVarType> = serializeVarType("", typeRef);
  delete ref.name;
  return ref as LibraryTypeRef;
}

/** The manifest entry of one property (CODESYS "Object: Property"). */
function buildPropertyEntry(prop: PropertyDeclaration): LibraryPropertyEntry {
  return {
    name: prop.name,
    ...declaredNameOf(prop.name, prop.declaredName),
    ...attributesOf(prop),
    type: serializeTypeRef(prop.type),
    visibility: prop.visibility,
    ...(prop.getter !== undefined ? { getter: true as const } : {}),
    ...(prop.setter !== undefined ? { setter: true as const } : {}),
  };
}

/**
 * Serialize one `VAR` member of a function block for the manifest.
 *
 * Same shape as the interface entries, plus three things only the declaring
 * library can answer:
 *
 *   • `cppName` when codegen mangled the member. Both mangling rules are
 *     decided against this compilation unit — whether the member's type is
 *     user-defined HERE, and which interface methods the block implements —
 *     so a consumer cannot always re-derive them. Emitted only when it
 *     differs, which across the bundled archives is never; the field exists so
 *     the case that does occur is carried rather than guessed at.
 *
 *   • `readOnly` / `retain` from the declaring block's qualifiers. A
 *     `VAR RETAIN` inside a function block is retained in every instance of
 *     it, however the instance itself was declared.
 */
function serializeLocal(
  name: string,
  decl: VarDeclaration,
  block: VarBlock,
  ctx: MemberManglingContext,
): LibraryVarType {
  const entry = {
    ...serializeVarType(name, decl.type),
    ...declaredNameOf(name, decl.declaredNames?.[decl.names.indexOf(name)]),
    ...attributesOf(decl),
  };
  const cppName = mangledMemberName(name, decl.type.name, ctx);
  if (cppName !== name) entry.cppName = cppName;
  if (block.isConstant) {
    entry.readOnly = true;
    // Its value, as written: a consumer evaluates a method default that
    // names it in the block's terms (resolved in the callee).
    Object.assign(entry, initialValueOf(decl.initialValue));
  }
  if (block.isRetain) entry.retain = true;
  if (block.isNonRetain) entry.nonRetain = true;
  return entry;
}

/**
 * `{ declaredName }` when the declared spelling says something the folded name
 * does not (see `LibraryVarType.declaredName`), so an all-caps library adds
 * nothing to its manifest.
 */
/** Upper-case names of the variables a function or method declares. */
function localNamesOf(pou: { varBlocks: VarBlock[] }): Set<string> {
  return new Set(
    pou.varBlocks.flatMap((b) =>
      b.declarations.flatMap((d) => d.names.map((n) => n.toUpperCase())),
    ),
  );
}

/**
 * A parameter's default for the manifest, which a consumer fills an omitted
 * input with: as written, unless it names a variable of the function or
 * method itself, which a consumer cannot see; then its value, with the
 * POU's constants folded in (the analyzer folds them in place). A block's
 * constants stay by name: the consumer resolves them from the block's
 * `locals` (`readOnly` with `initialValue`).
 */
function parameterDefault(
  expr: Expression,
  localNames: ReadonlySet<string>,
): string | undefined {
  const written = writtenText?.(expr);
  if (written !== undefined) {
    const names = written
      .replace(/'(?:[^'$]|\$.)*'|"(?:[^"$]|\$.)*"/g, "")
      .replace(/#\w+/g, "")
      .match(/[A-Za-z_]\w*/g);
    if (!(names ?? []).some((n) => localNames.has(n.toUpperCase()))) {
      return written;
    }
  }
  return renderInitialValue(expr);
}

/** A declaration's initial value as ST text, when it has one the manifest can carry. */
function initialValueOf(expr: Expression | undefined): {
  initialValue?: string;
} {
  const text = expr !== undefined ? serializeInitialValue(expr) : undefined;
  return text !== undefined ? { initialValue: text } : {};
}

/** The attribute pragmas of a declaration, as the manifest records them. */
function attributesOf(node: {
  attributes?: ReadonlyArray<{ name: string; value?: string }>;
}): { attributes?: LibraryAttribute[] } {
  const list = node.attributes ?? [];
  return list.length > 0
    ? {
        attributes: list.map((a) =>
          a.value !== undefined
            ? { name: a.name, value: a.value }
            : { name: a.name },
        ),
      }
    : {};
}

function declaredNameOf(
  name: string,
  declared: string | undefined,
): { displayName?: string } {
  return declared !== undefined && declared !== "" && declared !== name
    ? { displayName: declared }
    : {};
}

/** Match a top-of-line POU header. */
const POU_HEADER_RE =
  /^[ \t]*(FUNCTION_BLOCK|FUNCTION|PROGRAM|TYPE|INTERFACE)[ \t]+(?:(?:ABSTRACT|FINAL)[ \t]+)?(\w+)/gm;

/**
 * Build a "POU name → category" map from categorized source inputs.
 *
 * Each .st file may declare multiple POUs (counter.st in iec-standard-fb
 * holds 15 counter variants in one file). All POUs declared in the same
 * source file inherit that file's category — by construction each input
 * file lives in exactly one folder.
 *
 * Uses a regex over top-of-line POU declarations rather than running the
 * parser, which keeps the lookup cheap (~600 sources × cheap regex vs.
 * Chevrotain re-parse per source).
 */
function buildCategoryByPouName(
  sources: Array<{ source: string; fileName: string; category?: string }>,
): Map<string, string> {
  // Manifest entry names come from the parser, which uppercases POU
  // identifiers. Source-text names preserve original casing (CODESYS
  // happily exports "FT_Profile" as mixed case). Normalize both sides
  // by uppercasing the map keys, so we match regardless of the casing
  // used in the original source.
  const map = new Map<string, string>();
  for (const src of sources) {
    if (!src.category) continue;
    let m: RegExpExecArray | null;
    POU_HEADER_RE.lastIndex = 0;
    while ((m = POU_HEADER_RE.exec(src.source)) !== null) {
      const name = m[2]!.toUpperCase();
      if (!map.has(name)) map.set(name, src.category);
    }
  }
  return map;
}

/**
 * Build a "POU name → documentation" map from caller-supplied per-source
 * documentation strings.
 *
 * Documentation lives in the source entry rather than in the source text
 * — only the upstream importer (V3 codesys-importer in particular) knows
 * which `(* … *)` block in a source is structurally the POU doc and which
 * is an inline variable annotation. The compiler trusts what the importer
 * already determined; if `source.documentation` is set, it's the doc.
 *
 * For hand-authored .st files (e.g. when `--compile-lib` is pointed at a
 * directory of .st files without going through the codesys-importer),
 * `documentation` is unset and the map stays empty — those libraries get
 * their docs from the `library.json` `blocks` / `functions` maps via
 * `applyLibraryConfigDocumentation`, which still runs as a post-step.
 *
 * Each input source maps to all POU names it declares; the strucpp parser
 * uppercases identifiers, so we uppercase keys to bridge cases like
 * OSCAT's `FT_Profile` → manifest `FT_PROFILE`.
 */
function buildDocByPouName(
  sources: Array<{
    source: string;
    fileName: string;
    documentation?: string;
  }>,
): Map<string, string> {
  const map = new Map<string, string>();
  for (const src of sources) {
    if (!src.documentation) continue;
    let m: RegExpExecArray | null;
    POU_HEADER_RE.lastIndex = 0;
    while ((m = POU_HEADER_RE.exec(src.source)) !== null) {
      const name = m[2]!.toUpperCase();
      if (!map.has(name)) map.set(name, src.documentation);
    }
  }
  return map;
}

/**
 * Optionally tag a manifest entry with its category. The field is omitted
 * entirely when no category was assigned, so an .stlib built from a flat
 * source layout serializes byte-identical to the pre-hierarchy format.
 */
function tagCategory<T extends { name: string; category?: string }>(
  entry: T,
  catByName: Map<string, string>,
): T {
  const cat = catByName.get(entry.name);
  if (cat) entry.category = cat;
  return entry;
}

/**
 * Optionally tag a manifest entry with documentation extracted from its
 * inline source doc-block. Same omit-when-empty contract as `tagCategory`
 * — entries without a doc block in their source serialize identically to
 * the pre-extraction shape, so library.json's
 * `applyLibraryConfigDocumentation` post-processor still works as the
 * authoritative override mechanism for hand-curated docs.
 */
function tagDocumentation<T extends { name: string; documentation?: string }>(
  entry: T,
  docByName: Map<string, string>,
): T {
  const doc = docByName.get(entry.name);
  if (doc) entry.documentation = doc;
  return entry;
}

/**
 * Compile ST source files into a library.
 *
 * @param sources - Array of ST source files
 * @param options - Library metadata
 * @returns The compiled library with manifest and C++ code
 */
/** Manifest for a library that produced no symbols — used on the error paths. */
function emptyManifest(options: {
  name: string;
  version: string;
  namespace: string;
}): LibraryManifest {
  return {
    name: options.name,
    version: options.version,
    namespace: options.namespace,
    functions: [],
    functionBlocks: [],
    types: [],
    headers: [],
    isBuiltin: false,
  };
}

/**
 * A block and the blocks of the same library it EXTENDS, base first. A base
 * from elsewhere ends the chain.
 */
function fbLineage(
  fb: FunctionBlockDeclaration,
  all: readonly FunctionBlockDeclaration[],
): FunctionBlockDeclaration[] {
  const chain: FunctionBlockDeclaration[] = [];
  let current: FunctionBlockDeclaration | undefined = fb;
  while (current && !chain.includes(current)) {
    chain.unshift(current);
    const base: string | undefined = current.extends?.toUpperCase();
    current =
      base === undefined
        ? undefined
        : all.find((f) => f.name.toUpperCase() === base);
  }
  return chain;
}

/**
 * The manifest entry of a block with the variables it inherits (IEC 61131-3
 * 6.6.5.5.2 rule 2, 6.6.7.2.8) listed before its own, so a consumer sees the
 * whole interface of a derived block without walking EXTENDS.
 */
function buildDerivedFBEntry(
  fb: FunctionBlockDeclaration,
  all: readonly FunctionBlockDeclaration[],
  manglingOf?: (owner: FunctionBlockDeclaration) => MemberManglingContext,
): LibraryFBEntry {
  const lineage = fbLineage(fb, all);
  const parts = lineage.map((owner) =>
    buildFBEntry(owner, manglingOf?.(owner)),
  );
  const inouts = parts.flatMap((p) => p.inouts);
  // Its own methods and properties, every visibility; the inherited ones
  // are its bases' entries (a consumer walks `extends`).
  const methods = fb.methods.map(buildMethodEntry);
  const properties = fb.properties.map(buildPropertyEntry);
  // FB_Init / FB_Exit (CODESYS): the FB_Init a consumer's declaration sets
  // the inputs of (the nearest in the lineage), whatever its access.
  const ownOf = (owner: FunctionBlockDeclaration, name: string) =>
    owner.methods.find((m) => m.name.toUpperCase() === name);
  const fbInit = [...lineage]
    .reverse()
    .map((owner) => ownOf(owner, "FB_INIT"))
    .find((m) => m !== undefined);
  const fbExit = lineage.some((owner) => ownOf(owner, "FB_EXIT") !== undefined);
  return {
    name: fb.name,
    ...declaredNameOf(fb.name, fb.declaredName),
    ...attributesOf(fb),
    inputs: parts.flatMap((p) => p.inputs),
    outputs: parts.flatMap((p) => p.outputs),
    inouts,
    ...(inouts.length > 0 ? { inoutsByReference: true } : {}),
    ...(fb.extends !== undefined ? { extends: fb.extends } : {}),
    ...(fb.isAbstract ? { isAbstract: true } : {}),
    ...(fb.isFinal ? { isFinal: true } : {}),
    ...(fb.implements !== undefined && fb.implements.length > 0
      ? { implements: [...fb.implements] }
      : {}),
    ...(methods.length > 0 ? { methods } : {}),
    ...(properties.length > 0 ? { properties } : {}),
    ...(fbInit !== undefined ? { fbInit: buildMethodEntry(fbInit) } : {}),
    ...(fbExit ? { fbExit: true as const } : {}),
  };
}

/** The manifest entry of one method prototype. */
function buildMethodEntry(method: MethodDeclaration): LibraryMethodEntry {
  const params = (blockType: string): LibraryVarType[] =>
    method.varBlocks
      .filter((b) => b.blockType === blockType)
      .flatMap((b) =>
        b.declarations.flatMap((d) =>
          d.names.map((n, i) => {
            const entry: LibraryVarType = {
              ...serializeVarType(n, d.type),
              ...declaredNameOf(n, d.declaredNames?.[i]),
              ...attributesOf(d),
            };
            // `VAR_IN_OUT CONSTANT` (CODESYS): the method only reads it.
            if (blockType === "VAR_IN_OUT" && b.isConstant) {
              entry.readOnly = true;
            }
            if (blockType === "VAR_INPUT" && d.initialValue !== undefined) {
              const initial = parameterDefault(
                d.initialValue,
                localNamesOf(method),
              );
              if (initial !== undefined) entry.initialValue = initial;
            }
            return entry;
          }),
        ),
      );
  return {
    name: method.name,
    ...declaredNameOf(method.name, method.declaredName),
    ...attributesOf(method),
    visibility: method.visibility,
    ...(method.returnType !== undefined
      ? { returnType: serializeTypeRef(method.returnType) }
      : {}),
    ...(method.isAbstract ? { isAbstract: true as const } : {}),
    ...(method.isFinal ? { isFinal: true as const } : {}),
    ...(method.isOverride ? { isOverride: true as const } : {}),
    inputs: params("VAR_INPUT"),
    outputs: params("VAR_OUTPUT"),
    inouts: params("VAR_IN_OUT"),
    // Declaration order, the C++ signature's: a call binds positional
    // arguments in it, whatever the sections' order.
    parameters: method.varBlocks
      .filter((b) => FUNCTION_PARAMETER_BLOCKS.has(b.blockType))
      .flatMap((b) =>
        b.declarations.flatMap((d) =>
          d.names.map((n, i) => {
            const initialValue =
              b.blockType === "VAR_INPUT" && d.initialValue !== undefined
                ? parameterDefault(d.initialValue, localNamesOf(method))
                : undefined;
            return {
              ...serializeVarType(n, d.type),
              ...declaredNameOf(n, d.declaredNames?.[i]),
              direction:
                b.blockType === "VAR_OUTPUT"
                  ? ("output" as const)
                  : b.blockType === "VAR_IN_OUT"
                    ? ("inout" as const)
                    : ("input" as const),
              ...(initialValue !== undefined ? { initialValue } : {}),
            };
          }),
        ),
      ),
  };
}

/** The manifest entry of a library INTERFACE (IEC 61131-3 6.6.6). */
function buildInterfaceEntry(
  iface: InterfaceDeclaration,
): LibraryInterfaceEntry {
  return {
    name: iface.name,
    ...declaredNameOf(iface.name, iface.declaredName),
    ...attributesOf(iface),
    ...(iface.extends !== undefined && iface.extends.length > 0
      ? { extends: [...iface.extends] }
      : {}),
    methods: iface.methods.map((m) => ({
      ...buildMethodEntry(m),
      // An interface's prototypes are PUBLIC (6.6.6.4.2) and abstract.
      visibility: "PUBLIC" as const,
      isAbstract: true as const,
    })),
    properties: iface.properties.map((p) => ({
      ...buildPropertyEntry(p),
      visibility: "PUBLIC" as const,
    })),
  };
}

/**
 * Build a manifest entry for one function block from its AST node.
 *
 * Shared by the ST pass and the native-header pass so both describe an
 * interface identically — the native path differs only in what it adds
 * afterwards (`implementation`, `sourceFile`).
 */
function buildFBEntry(
  fb: {
    name: string;
    declaredName?: string;
    attributes?: ReadonlyArray<{ name: string; value?: string }>;
    varBlocks: Array<{
      blockType: string;
      isConstant?: boolean;
      isRetain?: boolean;
      isNonRetain?: boolean;
      declarations: Array<{
        names: string[];
        declaredNames?: string[];
        attributes?: ReadonlyArray<{ name: string; value?: string }>;
        type: TypeReference;
        initialValue?: Expression;
        edge?: "R_EDGE" | "F_EDGE";
      }>;
    }>;
  },
  mangling?: MemberManglingContext,
): LibraryFBEntry {
  const varsOfBlock = (blockType: string): LibraryVarType[] =>
    fb.varBlocks
      .filter((b) => b.blockType === blockType)
      .flatMap((b) =>
        b.declarations.flatMap((d) =>
          d.names.map((n, i) => {
            const entry: LibraryVarType = {
              ...serializeVarType(n, d.type),
              ...declaredNameOf(n, d.declaredNames?.[i]),
              ...attributesOf(d),
            };
            // The C++ member, when the library's codegen mangled it (a pin
            // named like a method of the block) — see serializeLocal().
            if (mangling !== undefined) {
              const cppName = mangledMemberName(n, d.type.name, mangling);
              if (cppName !== n) entry.cppName = cppName;
            }
            // `VAR_IN_OUT CONSTANT` (CODESYS): the block only reads it.
            if (blockType === "VAR_IN_OUT" && b.isConstant === true) {
              entry.readOnly = true;
            }
            // `VAR_INPUT RETAIN` / `VAR_OUTPUT RETAIN` (6.5.6): retained in
            // every instance, as a `VAR RETAIN` member is (serializeLocal).
            if (b.isRetain === true) entry.retain = true;
            // `VAR_INPUT NON_RETAIN`: kept out of a RETAIN instance (6.5.6.2).
            if (b.isNonRetain === true) entry.nonRetain = true;
            // `R_EDGE` / `F_EDGE` (6.6.3.2 item 13): tooling draws the marker.
            if (d.edge !== undefined) entry.edge = d.edge;
            // An input's default, as function parameters carry theirs: it tells
            // tooling the pin may be left unwired (a block's `ENABLE := TRUE`).
            if (blockType === "VAR_INPUT" && d.initialValue !== undefined) {
              const initial = serializeInitialValue(d.initialValue);
              if (initial !== undefined) entry.initialValue = initial;
            }
            return entry;
          }),
        ),
      );

  const inouts = varsOfBlock("VAR_IN_OUT");
  return {
    name: fb.name,
    ...declaredNameOf(fb.name, fb.declaredName),
    ...attributesOf(fb),
    inputs: varsOfBlock("VAR_INPUT"),
    outputs: varsOfBlock("VAR_OUTPUT"),
    inouts,
    ...(inouts.length > 0 ? { inoutsByReference: true } : {}),
  };
}

/**
 * Recover manifest entries for native (C/C++, Python) library sources.
 *
 * Each file is projected down to its ST header and run through the ordinary
 * front end, so the interface is parsed and type-checked by exactly the code
 * that handles an ST block — there is no second declaration parser to drift.
 * The native body never reaches the parser, and no chunk is produced: the body
 * is transported in `sources` and lowered by the consumer. See
 * `native-sources.ts`.
 *
 * All headers are projected into ONE synthetic translation unit so a native
 * block may reference a type another native block declares, matching how ST
 * sources in the same library already see each other.
 */
function compileNativeEntries(
  native: readonly NativeSource[],
  options: {
    dependencies?: StlibArchive[];
    globalConstants?: Record<string, number>;
  },
): {
  functionBlocks: LibraryFBEntry[];
  errors: Array<{ message: string; file?: string; line?: number }>;
} {
  // Native blocks are always FUNCTION_BLOCKs — `projectNativeHeaderToSt`
  // rejects FUNCTION and PROGRAM — so there is no function list to return.
  const empty = { functionBlocks: [], errors: [] };
  if (native.length === 0) return empty;

  const projected: string[] = [];
  const languageByName = new Map<string, NativeSource>();
  const docByFile = new Map<string, string>();
  const errors: Array<{ message: string; file?: string; line?: number }> = [];

  for (const source of native) {
    const outcome = projectNativeHeaderToSt(source);
    if ("message" in outcome) {
      errors.push({ message: outcome.message, file: outcome.fileName });
      continue;
    }
    projected.push(outcome.st);
    // Upper-cased: the front end normalises identifiers, so that is the key
    // the AST will come back with.
    languageByName.set(outcome.name.toUpperCase(), source);
    if (outcome.documentation !== undefined) {
      docByFile.set(source.fileName, outcome.documentation);
    }
  }

  if (errors.length > 0) return { ...empty, errors };
  if (projected.length === 0) return empty;

  const compileOpts: Partial<import("../types.js").CompileOptions> = {};
  if (options.dependencies) compileOpts.libraries = options.dependencies;
  if (options.globalConstants)
    compileOpts.globalConstants = options.globalConstants;

  // Codegen output is discarded — this pass exists only for the AST. Running
  // the full `compile` (rather than parsing alone) means a native block with a
  // bad declaration fails here, with the same diagnostics an ST block gets.
  const result = compile(projected.join("\n"), compileOpts);
  if (!result.success || !result.ast) {
    return {
      ...empty,
      errors: result.errors.map((e) => {
        const entry: { message: string; file?: string; line?: number } = {
          message: `native block header: ${e.message}`,
          line: e.line,
        };
        return entry;
      }),
    };
  }

  const tagNative = <T extends { name: string }>(entry: T): T => {
    const source = languageByName.get(entry.name.toUpperCase());
    if (!source) return entry;
    const documentation = docByFile.get(source.fileName);
    return {
      ...entry,
      implementation: source.language,
      sourceFile: source.fileName,
      ...(source.category !== undefined ? { category: source.category } : {}),
      ...(documentation !== undefined && documentation.length > 0
        ? { documentation }
        : {}),
    };
  };

  const userTypes = userDefinedTypeNames(result.ast);
  const ifaceMethods = fbMethodNamesByBlock(result.ast);
  return {
    functionBlocks: result.ast.functionBlocks.map((fb) => {
      // A native block's methods are declared in its header, like an ST
      // block's; their bodies are native too.
      const methods = fb.methods.map(buildMethodEntry);
      const properties = fb.properties.map(buildPropertyEntry);
      const ctx: MemberManglingContext = {
        isUserDefinedType: (n) => userTypes.has(n.toUpperCase()),
        interfaceMethods: ifaceMethods.get(fb.name.toUpperCase()),
      };
      // Its VAR members, as an ST block's: retained with a RETAIN instance.
      const locals = fb.varBlocks
        .filter((b) => b.blockType === "VAR")
        .flatMap((b) =>
          b.declarations.flatMap((d) =>
            d.names.map((n) => serializeLocal(n, d, b, ctx)),
          ),
        );
      return tagNative({
        ...buildFBEntry(fb, ctx),
        ...(methods.length > 0 ? { methods } : {}),
        ...(properties.length > 0 ? { properties } : {}),
        ...(locals.length > 0 ? { locals } : {}),
      });
    }),
    errors: [],
  };
}

/**
 * Every exported name in a manifest that is claimed by more than one symbol.
 *
 * A library exports one thing per name. STruC++'s own duplicate detection only
 * fires within a single kind and a single translation unit — two
 * `FUNCTION_BLOCK Foo` in one compile is caught, but `FUNCTION Foo` beside
 * `FUNCTION_BLOCK Foo` is not, and native headers compile in a separate unit
 * so nothing there is compared against the ST at all.
 *
 * The result is a manifest with two entries under one name, no error, and a
 * consumer picking whichever it happens to read last. Nothing downstream
 * currently validates against these entries, so today it goes unnoticed — but
 * a published `.stlib` is immutable, and the next reader that does validate
 * inherits the ambiguity. Cheaper to refuse to emit it.
 */
function findDuplicateExports(manifest: LibraryManifest): string[] {
  const kindsByName = new Map<string, string[]>();
  const claim = (name: string, kind: string): void => {
    const key = name.toUpperCase();
    const kinds = kindsByName.get(key);
    if (kinds) kinds.push(kind);
    else kindsByName.set(key, [kind]);
  };

  for (const fn of manifest.functions) claim(fn.name, "function");
  for (const fb of manifest.functionBlocks) {
    claim(
      fb.name,
      fb.implementation
        ? `${fb.implementation} function block`
        : "function block",
    );
  }
  for (const type of manifest.types) claim(type.name, "type");
  for (const global of manifest.globals ?? [])
    claim(global.name, "global variable");

  const messages: string[] = [];
  for (const [name, kinds] of kindsByName) {
    if (kinds.length < 2) continue;
    messages.push(
      `"${name}" is exported ${kinds.length} times by this library (as ${kinds.join(", ")}). ` +
        "A library exports one symbol per name — rename or remove one of them.",
    );
  }
  return messages;
}

type LibError = { message: string; file?: string; line?: number };

/** A header option entry as a requirement: a bare name, or a name with its API version. */
function toHeaderRequirement(
  entry: string | HeaderRequirement,
): HeaderRequirement {
  return typeof entry === "string" ? { name: entry } : entry;
}

/** Headers a `headers` attribute names, checked against the library's own; `undefined` without the attribute. */
function headersAttribute(
  attributes: readonly Attribute[] | undefined,
  where: string,
  span: SourceSpan,
  libraryHeaders: readonly HeaderRequirement[],
  errors: LibError[],
): HeaderRequirement[] | undefined {
  let out: HeaderRequirement[] | undefined;
  for (const attr of attributes ?? []) {
    if (attr.name.toLowerCase() !== HEADERS_ATTRIBUTE) continue;
    out ??= [];
    for (const name of parseNameList(attr.value)) {
      const header = libraryHeaders.find((h) => h.name === name);
      if (!header) {
        errors.push({
          message:
            `${where} names header '${name}', which is not one of this library's headers ` +
            `(${libraryHeaders.map((h) => h.name).join(", ") || "none"}).`,
          ...(span.file !== "" ? { file: span.file } : {}),
          line: span.startLine,
        });
        continue;
      }
      if (!out.some((h) => h.name === name)) out.push(header);
    }
  }
  return out;
}

function containsExternalCode(node: ASTNode): boolean {
  let found = false;
  walkAST(node, (n) => {
    if (n.kind === "ExternalCodePragma") found = true;
  });
  return found;
}

/**
 * Headers each POU's own code needs, by chunk name. A POU (or method, or property) with `{attribute 'headers'}`
 * needs the headers it names; one without it needs every library header when its own code holds `{external}` code,
 * and none otherwise. A block's attribute also covers its methods and properties that carry none.
 */
function ownChunkHeaders(
  ast: CompilationUnit,
  libraryHeaders: readonly HeaderRequirement[],
): { byChunk: Map<string, HeaderRequirement[]>; errors: LibError[] } {
  const byChunk = new Map<string, HeaderRequirement[]>();
  const errors: LibError[] = [];
  if (libraryHeaders.length === 0) return { byChunk, errors };
  const record = (
    chunk: string,
    headers: readonly HeaderRequirement[],
  ): void => {
    const list = byChunk.get(chunk) ?? [];
    for (const h of headers)
      if (!list.some((x) => x.name === h.name)) list.push(h);
    byChunk.set(chunk, list);
  };
  const unit = (
    chunk: string,
    where: string,
    node: { attributes?: Attribute[]; sourceSpan: SourceSpan },
    body: ASTNode,
    inherited?: HeaderRequirement[],
  ): HeaderRequirement[] | undefined => {
    const named = headersAttribute(
      node.attributes,
      where,
      node.sourceSpan,
      libraryHeaders,
      errors,
    );
    const headers =
      named ?? inherited ?? (containsExternalCode(body) ? libraryHeaders : []);
    record(chunk, headers);
    return named;
  };
  for (const fn of ast.functions)
    unit(fn.name, fn.name, fn, fn as unknown as ASTNode);
  for (const p of ast.programs)
    unit(`Program_${p.name}`, p.name, p, p as unknown as ASTNode);
  for (const fb of ast.functionBlocks) {
    const body = { ...fb, methods: [], properties: [] } as unknown as ASTNode;
    const named = unit(fb.name, fb.name, fb, body);
    for (const m of fb.methods)
      unit(fb.name, `${fb.name}.${m.name}`, m, m as unknown as ASTNode, named);
    for (const pr of fb.properties)
      unit(
        fb.name,
        `${fb.name}.${pr.name}`,
        pr,
        pr as unknown as ASTNode,
        named,
      );
  }
  return { byChunk, errors };
}

/**
 * Give each chunk the headers it needs: its own, and those of every chunk it reaches, in this library and in the
 * dependency archives. Every chunk gets the field when the library has headers; otherwise only chunks that reach a
 * header do. A chunk that would need two versions of one header is an error.
 */
function assignChunkHeaders(
  chunks: LibraryChunk[],
  own: ReadonlyMap<string, HeaderRequirement[]>,
  libraryName: string,
  libraryHasHeaders: boolean,
  dependencies: readonly StlibArchive[],
): LibError[] {
  for (const chunk of chunks) chunk.headers = [...(own.get(chunk.name) ?? [])];
  const self: StlibArchive = {
    formatVersion: 1,
    manifest: emptyManifest({
      name: libraryName,
      version: "0",
      namespace: libraryName,
    }),
    chunks,
    dependencies: [],
  };
  const index = new RequirementIndex([self, ...dependencies]);
  const resolved = chunks.map((chunk) =>
    index
      .resolve(libraryName, chunk.name)
      .requirements.filter((r) => r.kind === "header"),
  );
  const errors: LibError[] = [];
  chunks.forEach((chunk, i) => {
    const reqs = resolved[i]!;
    const versions = new Map<string, string[]>();
    for (const r of reqs) {
      const list = versions.get(r.name) ?? [];
      if (r.version !== undefined && !list.includes(r.version))
        list.push(r.version);
      versions.set(r.name, list);
    }
    for (const [name, list] of versions) {
      if (list.length > 1) {
        errors.push({
          message: `${chunk.name} needs ${list.map((v) => `${name} version ${v}`).join(" and ")}; one build cannot provide both.`,
        });
      }
    }
    if (reqs.length > 0 || libraryHasHeaders) {
      chunk.headers = reqs.map((r) =>
        r.version !== undefined
          ? { name: r.name, version: r.version }
          : { name: r.name },
      );
    } else {
      delete chunk.headers;
    }
  });
  return errors;
}

/** The libraries an archive declares, one per archive it compiles against; a repeated name or its own name is an error. */
function archiveDependencies(
  archives: readonly StlibArchive[],
  ownName: string,
): { dependencies: LibraryDependency[]; errors: StlibCompileResult["errors"] } {
  const dependencies: LibraryDependency[] = [];
  const errors: StlibCompileResult["errors"] = [];
  for (const { manifest } of archives) {
    if (manifest.name === ownName) {
      errors.push({
        message: `Library "${ownName}" cannot depend on a library of its own name.`,
      });
    } else if (dependencies.some((d) => d.name === manifest.name)) {
      errors.push({
        message: `Library "${manifest.name}" is given more than once as a dependency.`,
      });
    } else {
      dependencies.push({ name: manifest.name, version: manifest.version });
    }
  }
  return { dependencies, errors };
}

export function compileLibrary(
  sources: Array<{
    source: string;
    fileName: string;
    category?: string;
    documentation?: string;
  }>,
  options: {
    name: string;
    version: string;
    namespace: string;
    /** Library archives this library depends on */
    dependencies?: StlibArchive[];
    /** Headers the library's `{external}` code needs (see `compileStlib`); decides each chunk's `headers`. */
    headers?: ReadonlyArray<string | HeaderRequirement>;
    /** Global constants available during compilation (e.g., STRING_LENGTH) */
    globalConstants?: Record<string, number>;
    /** CODESYS's forms where IEC 61131-3 is stricter (CompileOptions `codesys`): a library written for CODESYS. */
    codesys?: boolean;
  },
): LibraryCompileResult {
  try {
    return compileLibraryUnit(sources, options);
  } finally {
    writtenText = undefined;
  }
}

function compileLibraryUnit(
  sources: Parameters<typeof compileLibrary>[0],
  options: Parameters<typeof compileLibrary>[1],
): LibraryCompileResult {
  const catByName = buildCategoryByPouName(sources);
  const docByName = buildDocByPouName(sources);

  // Native (C/C++, Python) sources are transported, not compiled: their ST
  // header yields a manifest entry and their body rides in `sources`. Only
  // the ST/IL inputs go to the compiler below, so a library may legitimately
  // consist entirely of native blocks and hand the compiler nothing.
  const { st: stSources, native: nativeSources } =
    partitionLibrarySources(sources);

  if (sources.length === 0) {
    return {
      success: false,
      manifest: emptyManifest(options),
      headerCode: "",
      cppCode: "",
      errors: [{ message: "No source files provided" }],
    };
  }

  // Every input was a native block. There is nothing for the compiler to do,
  // so it is not called: the manifest is the native entries, and the bodies
  // ride in `sources`. Asking the compiler to compile an empty translation
  // unit would fail, which is what used to make an all-native library
  // unbuildable.
  if (stSources.length === 0) {
    // No ST in this library, so there is nothing of its own for the native
    // headers to resolve against: the declared dependencies are the whole
    // world, exactly as before.
    const nativeEntries = compileNativeEntries(nativeSources, options);
    if (nativeEntries.errors.length > 0) {
      return {
        success: false,
        manifest: emptyManifest(options),
        headerCode: "",
        cppCode: "",
        errors: nativeEntries.errors,
      };
    }

    const nativeOnlyManifest: LibraryManifest = {
      ...emptyManifest(options),
      functionBlocks: nativeEntries.functionBlocks,
      headers: [`${options.name}.hpp`],
      sourceFiles: sources.map((s) => s.fileName),
    };
    const duplicates = findDuplicateExports(nativeOnlyManifest);
    if (duplicates.length > 0) {
      return {
        success: false,
        manifest: emptyManifest(options),
        headerCode: "",
        cppCode: "",
        errors: duplicates.map((message) => ({ message })),
      };
    }
    return {
      success: true,
      manifest: nativeOnlyManifest,
      headerCode: "",
      cppCode: "",
      chunks: [],
      errors: [],
    };
  }

  // Compile the ST sources together
  const primarySource = stSources[0]!;
  const additionalSources = stSources.slice(1);

  const compileOpts: Partial<import("../types.js").CompileOptions> = {
    additionalSources,
    // Always emit chunk markers when compiling a library — the
    // archive's `chunks[]` is derived from them. The markers are
    // stripped from the final `headerCode` / `cppCode` blobs before
    // they're persisted, so downstream consumers (legacy and
    // chunk-aware alike) see clean output.
    emitChunkMarkers: true,
    // A consumer may extend the library's blocks: their methods stay virtual.
    libraryCompile: true,
  };
  if (options.dependencies) {
    compileOpts.libraries = options.dependencies;
  }
  if (options.globalConstants) {
    compileOpts.globalConstants = options.globalConstants;
  }
  if (options.codesys === true) compileOpts.codesys = true;
  compileOpts.fileName = primarySource.fileName;
  const result = compile(primarySource.source, compileOpts);

  if (!result.success) {
    return {
      success: false,
      manifest: {
        name: options.name,
        version: options.version,
        namespace: options.namespace,
        functions: [],
        functionBlocks: [],
        types: [],
        headers: [],
        isBuiltin: false,
        sourceFiles: sources.map((s) => s.fileName),
      },
      headerCode: "",
      cppCode: "",
      errors: result.errors.map((e) => {
        const entry: { message: string; file?: string; line?: number } = {
          message: e.message,
          line: e.line,
        };
        if (e.file !== undefined) {
          entry.file = e.file;
        }
        return entry;
      }),
    };
  }

  // Extract manifest entries from the AST; initial values as written.
  const ast = result.ast!;
  writtenText = sourceTextLookup(stSources, primarySource.fileName);

  const headerFileName = `${options.name}.hpp`;

  // Mangling inputs, computed once against THIS compilation unit — the only
  // place that knows which of its type names are user-defined and which
  // interface methods each block implements. See serializeLocal().
  const userTypes = userDefinedTypeNames(ast);
  const ifaceMethods = fbMethodNamesByBlock(ast);
  const manglingCtx = (
    fb: FunctionBlockDeclaration,
  ): MemberManglingContext => ({
    isUserDefinedType: (n) => userTypes.has(n.toUpperCase()),
    interfaceMethods: ifaceMethods.get(fb.name.toUpperCase()),
  });

  // Slice emitted code into per-symbol chunks via the boundary
  // markers; the cleaned (marker-stripped) text replaces the original
  // `headerCode`/`cppCode` so downstream consumers see no markers.
  const { chunks, cleanHeader, cleanCpp } = buildChunks(
    result.headerCode,
    result.cppCode,
    "\n",
    ast,
    options.name,
    options.dependencies ?? [],
  );

  const libraryHeaders = (options.headers ?? []).map(toHeaderRequirement);
  const own = ownChunkHeaders(ast, libraryHeaders);
  const headerErrors = [
    ...own.errors,
    ...assignChunkHeaders(
      chunks,
      own.byChunk,
      options.name,
      libraryHeaders.length > 0,
      options.dependencies ?? [],
    ),
  ];
  if (headerErrors.length > 0) {
    return {
      success: false,
      manifest: emptyManifest(options),
      headerCode: "",
      cppCode: "",
      errors: headerErrors,
    };
  }

  const stManifest: LibraryManifest = {
    name: options.name,
    version: options.version,
    namespace: options.namespace,
    functions: ast.functions.map((fn) =>
      tagDocumentation(
        tagCategory(
          {
            name: fn.name,
            ...declaredNameOf(fn.name, fn.declaredName),
            ...attributesOf(fn),
            returnType: fn.returnType.name,
            ...(typeof fn.returnType.maxLength === "number"
              ? { returnMaxLength: fn.returnType.maxLength }
              : {}),
            // The parameters only: a function's VAR, VAR_TEMP and
            // VAR_EXTERNAL are its own, not something a call supplies.
            parameters: fn.varBlocks
              .filter((block) => FUNCTION_PARAMETER_BLOCKS.has(block.blockType))
              .flatMap((block) =>
                block.declarations.flatMap((decl) => {
                  const initialValue =
                    decl.initialValue !== undefined
                      ? parameterDefault(decl.initialValue, localNamesOf(fn))
                      : undefined;
                  return decl.names.map((name, i) => ({
                    ...serializeVarType(name, decl.type),
                    ...declaredNameOf(name, decl.declaredNames?.[i]),
                    ...attributesOf(decl),
                    direction:
                      block.blockType === "VAR_OUTPUT"
                        ? "output"
                        : block.blockType === "VAR_IN_OUT"
                          ? "inout"
                          : "input",
                    // `VAR_IN_OUT CONSTANT` (CODESYS): only read.
                    ...(block.blockType === "VAR_IN_OUT" && block.isConstant
                      ? { readOnly: true as const }
                      : {}),
                    // Present ⇒ optional input (default supplied); absent ⇒
                    // mandatory. Preserved from user ST and CODESYS-imported ST.
                    ...(initialValue !== undefined ? { initialValue } : {}),
                  }));
                }),
              ),
          },
          catByName,
        ),
        docByName,
      ),
    ),
    functionBlocks: [
      ...ast.functionBlocks.map((fb) =>
        tagDocumentation(
          tagCategory(
            {
              ...buildDerivedFBEntry(fb, ast.functionBlocks, manglingCtx),
              // The block's own VAR members, declared the same way the
              // interface arrays above are. A RETAINed instance retains these
              // too; without them a retained TON keeps Q and ET and loses the
              // state that makes them mean anything. A derived block also
              // holds those of its bases (IEC 61131-3 6.6.5.5.2 rule 2).
              locals: fbLineage(fb, ast.functionBlocks).flatMap((owner) =>
                owner.varBlocks
                  .filter((b) => b.blockType === "VAR")
                  .flatMap((b) =>
                    b.declarations.flatMap((d) =>
                      d.names.map((n) =>
                        serializeLocal(n, d, b, manglingCtx(owner)),
                      ),
                    ),
                  ),
              ),
            },
            catByName,
          ),
          docByName,
        ),
      ),
    ],
    types: ast.types.map((t) => {
      const kind: "struct" | "enum" | "alias" =
        t.definition.kind === "StructDefinition"
          ? "struct"
          : t.definition.kind === "EnumDefinition"
            ? "enum"
            : "alias";
      const entry: {
        name: string;
        kind: typeof kind;
        displayName?: string;
        fields?: LibraryStructField[];
        members?: NonNullable<LibraryTypeEntry["members"]>;
        defaultValue?: string;
        baseType?: string;
        attributes?: Array<{ name: string; value?: string }>;
        extends?: string;
        aliasOf?: LibraryTypeRef;
      } = { name: t.name, kind };
      // Attribute pragmas (`qualified_only`, `strict`), enforced by a consumer.
      if (t.attributes !== undefined && t.attributes.length > 0) {
        entry.attributes = t.attributes.map((a) => ({
          name: a.name,
          ...(a.value !== undefined ? { value: a.value } : {}),
        }));
      }
      // Only when it says something the folded name does not, so an all-caps
      // library adds nothing to its manifest.
      if (t.declaredName !== undefined && t.declaredName !== t.name) {
        entry.displayName = t.declaredName;
      }
      const aliasOf = serializeAliasOf(t.definition);
      if (aliasOf !== undefined) entry.aliasOf = aliasOf;
      // Export the enumerators, so a consumer can name one. The C++ chunk has
      // them, but the symbol table is built from the manifest.
      if (t.definition.kind === "EnumDefinition") {
        // Each member with its explicit value (6.4.4.3), so a consumer names,
        // evaluates and displays them as the library does.
        entry.members = t.definition.members.map((m) => {
          const value =
            m.value !== undefined ? serializeInitialValue(m.value) : undefined;
          return {
            name: m.name,
            ...declaredNameOf(m.name, m.declaredName),
            ...(value !== undefined ? { value } : {}),
            ...attributesOf(m),
          };
        });
        if (t.defaultValue !== undefined) {
          const initial = serializeInitialValue(t.defaultValue);
          if (initial !== undefined) entry.defaultValue = initial;
        }
        // A data type with named values: a consumer types its values as the
        // base, and debugs it at the base's width.
        if (t.definition.baseType) {
          entry.baseType = t.definition.baseType.name.toUpperCase();
        }
      }
      // Export struct member fields so consumers can type `x.field` access
      // on a dependency struct, and lay out its arrays and strings.
      if (t.definition.kind === "StructDefinition") {
        // STRUCT EXTENDS: `fields` lists the inherited members first.
        if (t.definition.extends !== undefined) {
          entry.extends = t.definition.extends;
        }
        entry.fields = t.definition.fields.flatMap((decl) =>
          decl.names.map((name, i) => {
            return {
              ...serializeVarType(name, decl.type),
              ...declaredNameOf(name, decl.declaredNames?.[i]),
              ...attributesOf(decl),
            };
          }),
        );
      }
      return tagDocumentation(tagCategory(entry, catByName), docByName);
    }),
    // Exported interfaces: a consumer declares variables of them, passes
    // instances to interface-typed pins and calls their methods (6.6.6).
    interfaces: ast.interfaces.map((i) =>
      tagDocumentation(
        tagCategory(buildInterfaceEntry(i), catByName),
        docByName,
      ),
    ),
    // Exported VAR_GLOBAL variables — their storage is emitted as inlineGlobal
    // chunks; this list lets consumers' analyzers resolve the symbols. Every
    // importing program merges all libraries' globals into one global scope.
    globals: ast.globalVarBlocks.flatMap((block) =>
      block.declarations.flatMap((decl) =>
        decl.names.map((name, i) =>
          tagCategory(
            {
              name,
              ...declaredNameOf(name, decl.declaredNames?.[i]),
              ...attributesOf(decl),
              type: decl.type.name,
              ...initialValueOf(decl.initialValue),
              ...(block.isConstant ? { constant: true } : {}),
            },
            catByName,
          ),
        ),
      ),
    ),
    headers: [headerFileName],
    isBuiltin: false,
    sourceFiles: sources.map((s) => s.fileName),
  };

  // The native headers compile LAST and see this library's own ST symbols as a
  // dependency. The two passes are separate compiles, so with the native pass
  // first a native block could not name a type its own library declares,
  // though it could across a real dependency. The chunks are empty: this pass
  // exists for its AST and discards its codegen.
  const selfArchive: StlibArchive = {
    formatVersion: 1,
    manifest: stManifest,
    chunks: [],
    // Names what this library depends on, which is a question about the
    // library and not about this pass. It is what the caller declared.
    dependencies: (options.dependencies ?? []).map((dep) => ({
      name: dep.manifest.name,
      version: dep.manifest.version,
    })),
  };
  const nativeEntries = compileNativeEntries(nativeSources, {
    ...options,
    dependencies: [...(options.dependencies ?? []), selfArchive],
  });
  if (nativeEntries.errors.length > 0) {
    return {
      success: false,
      manifest: emptyManifest(options),
      headerCode: "",
      cppCode: "",
      errors: nativeEntries.errors,
    };
  }

  const builtManifest: LibraryManifest = {
    ...stManifest,
    functionBlocks: [
      ...stManifest.functionBlocks,
      ...nativeEntries.functionBlocks,
    ],
  };

  // Guard AFTER both lists are assembled: the ST symbols and the native ones
  // come from separate compiles, so this is the first point where a collision
  // between them is visible.
  const duplicates = findDuplicateExports(builtManifest);
  if (duplicates.length > 0) {
    return {
      success: false,
      manifest: emptyManifest(options),
      headerCode: "",
      cppCode: "",
      errors: duplicates.map((message) => ({ message })),
    };
  }

  return {
    success: true,
    manifest: builtManifest,
    headerCode: cleanHeader,
    cppCode: cleanCpp,
    chunks,
    errors: [],
  };
}

/**
 * Compile ST source files into a single `.stlib` archive.
 *
 * Wraps `compileLibrary()` and packages the result into a `StlibArchive`
 * with extracted namespace bodies for the C++ code.
 *
 * @param sources - Array of ST source files
 * @param options - Library metadata and compilation options
 * @returns The compiled `.stlib` archive result
 */
export function compileStlib(
  sources: Array<{
    source: string;
    fileName: string;
    category?: string;
    documentation?: string;
  }>,
  options: {
    name: string;
    version: string;
    namespace: string;
    noSource?: boolean;
    /** Mark this library as a built-in runtime library */
    builtin?: boolean;
    /**
     * Headers the library's `{external}` code needs, such as a C API it calls, by name or as `{ name, version }` with
     * the API version it was written against. They are recorded in the manifest, and each chunk records those it
     * needs (see `LibraryChunk.headers`): a consumer includes them only when it uses such a chunk, and supplies the
     * files on its include path. A POU with `{external}` code needs them all unless it names its own with
     * `{attribute 'headers' := '<a.h>'}`.
     */
    headers?: Array<string | HeaderRequirement>;
    /** Library archives this library depends on: the sources compile against them and the archive declares them. */
    dependencies?: StlibArchive[];
    /** Global constants available during compilation (e.g., STRING_LENGTH) */
    globalConstants?: Record<string, number>;
    /** CODESYS's forms where IEC 61131-3 is stricter (CompileOptions `codesys`): a library written for CODESYS. */
    codesys?: boolean;
  },
): StlibCompileResult {
  const headers = (options.headers ?? []).map(toHeaderRequirement);
  for (const header of headers) {
    if (!HEADER_NAME_RE.test(header.name)) {
      throw new TypeError(
        `headers entry ${JSON.stringify(header.name)} is not a valid include filename: use a relative name without '.' ` +
          `or '..' segments (allowed characters: alphanumerics, '.', '/', '-', '_', '+').`,
      );
    }
    if (header.version !== undefined && header.version.trim() === "") {
      throw new TypeError(
        `headers entry ${JSON.stringify(header.name)} has an empty version: omit it, or name the API version.`,
      );
    }
  }
  const headerVersions: Record<string, string> = {};
  for (const header of headers)
    if (header.version !== undefined)
      headerVersions[header.name] = header.version;
  const { dependencies, errors: dependencyErrors } = archiveDependencies(
    options.dependencies ?? [],
    options.name,
  );
  if (dependencyErrors.length > 0) {
    return {
      success: false,
      archive: {
        formatVersion: 1,
        manifest: {
          name: options.name,
          version: options.version,
          namespace: options.namespace,
          functions: [],
          functionBlocks: [],
          types: [],
          headers: [],
          isBuiltin: false,
          sourceFiles: [],
        },
        chunks: [],
        dependencies: [],
      },
      errors: dependencyErrors,
    };
  }
  const libResult = compileLibrary(sources, options);
  if (options.builtin) {
    libResult.manifest.isBuiltin = true;
  }

  if (!libResult.success) {
    return {
      success: false,
      archive: {
        formatVersion: 1,
        manifest: libResult.manifest,
        chunks: [],
        dependencies: [],
      },
      errors: libResult.errors,
    };
  }

  // The library's own header is not listed: its C++ is inlined into the
  // consumer's output through addLibraryChunks(). Only the headers its
  // {external} code needs are.
  const manifest: LibraryManifest = {
    ...libResult.manifest,
    headers: headers.map((h) => h.name),
    ...(Object.keys(headerVersions).length > 0 ? { headerVersions } : {}),
  };

  // Chunks own each declared symbol's emit slices, so the dep-preamble
  // strip that used to operate on the library-wide blob is no longer
  // needed: a chunk only emits its own declaration text, never a
  // dependency's, by construction.
  const archive: StlibCompileResult["archive"] = {
    formatVersion: 1,
    abiVersion: STRUCPP_ABI_VERSION,
    manifest,
    chunks: libResult.chunks ?? [],
    dependencies,
  };
  // `noSource` is closed-source distribution: drop the ST, whose symbols are
  // already compiled into `chunks` and usable without it.
  //
  // Native (C/C++, Python) bodies are exempt, and must be. They have no chunk
  // — nothing compiled them — so the source IS the deliverable, and stripping
  // it would produce an archive no consumer can build against. A native block
  // simply cannot be shipped closed-source in this format.
  const persisted = options.noSource
    ? sources.filter((s) => nativeLanguageFor(s.fileName) !== null)
    : sources;
  if (persisted.length > 0) {
    archive.sources = persisted.map((s) => {
      const entry: { fileName: string; source: string; category?: string } = {
        fileName: s.fileName,
        source: s.source,
      };
      if (s.category) entry.category = s.category;
      return entry;
    });
  }
  if (
    options.globalConstants &&
    Object.keys(options.globalConstants).length > 0
  ) {
    archive.globalConstants = options.globalConstants;
  }

  return {
    success: true,
    archive,
    errors: [],
  };
}
