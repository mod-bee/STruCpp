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
 *   {END_IF}, is worked out on the text before (conditional-pragmas.ts);
 * - any other is "passed over as a comment".
 */
import type { IToken } from "chevrotain";
import type { CompileError } from "../types.js";

const MESSAGE =
  /^\{\s*(text|info|warning|error)\s*'((?:[^'$]|\$[\s\S])*)'\s*\}$/i;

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
    }
  }
  return out;
}
