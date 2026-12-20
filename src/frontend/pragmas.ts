/**
 * Pragmas other than {attribute ...}, {external ...} and the task pragmas.
 *
 * IEC 61131-3 6.2: "Pragmas shall be delimited by curly brackets { }. The
 * syntax and semantics of particular pragma constructions are Implementer
 * specific." This front end reads them as CODESYS does ("Using Pragmas",
 * "Message Pragmas", "Conditional Pragmas" in the CODESYS help):
 *
 * - a message pragma, {text 'x'}, {info 'x'}, {warning 'x'} or {error 'x'},
 *   is a message of that kind where it is written;
 * - a conditional pragma, {define}, {undefine}, {IF}, {ELSIF}, {ELSE} or
 *   {END_IF}, is refused, as it is not supported yet (skipping it would compile
 *   every branch);
 * - any other is "passed over as a comment".
 */
import type { IToken } from "chevrotain";
import type { CompileError } from "../types.js";

const MESSAGE =
  /^\{\s*(text|info|warning|error)\s*'((?:[^'$]|\$[\s\S])*)'\s*\}$/i;
const CONDITIONAL = /^\{\s*(define|undefine|IF|ELSIF|ELSE|END_IF)\b/i;

/** The messages and errors of these pragma tokens, in source order. */
export function pragmaMessages(
  pragmas: readonly IToken[],
  file: string,
): CompileError[] {
  const out: CompileError[] = [];
  for (const p of pragmas) {
    const at = { line: p.startLine ?? 0, column: p.startColumn ?? 0, file };
    const message = MESSAGE.exec(p.image);
    if (message) {
      const kind = message[1]!.toLowerCase();
      out.push({
        ...at,
        message: message[2]!,
        severity:
          kind === "error" ? "error" : kind === "warning" ? "warning" : "info",
      });
      continue;
    }
    const conditional = CONDITIONAL.exec(p.image);
    if (conditional) {
      out.push({
        ...at,
        message: `The conditional pragma {${conditional[1]!.toUpperCase()}} is not supported yet; remove it and the code it leaves out.`,
        severity: "error",
      });
    }
  }
  return out;
}
