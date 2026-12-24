/**
 * Runs one program through both C++ outputs: the `modbee` writer and the IECVar backend (codegen.ts). PROGRAM Main runs
 * `cycles` times; the integer variables of it named in `vars` come back from each.
 */
import { execSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { compile } from "../../src/index.js";
import type { CompileOptions } from "../../src/types.js";
import { CXX_STD, RUNTIME_INCLUDE_PATH, cxxEnv } from "./test-helpers.js";

const MODBEE_RUNTIME = path.resolve(__dirname, "../../src/runtime/modbee");
const TASK = `CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1); PROGRAM P WITH T : Main; END_RESOURCE END_CONFIGURATION`;

/** `list`: the source is the global variable list of that name (CompileOptions.globalLists). */
export type Source = string | { name: string; text: string; list?: string }[];
export type Writer = "modbee" | "codegen";
export const WRITERS: Writer[] = ["modbee", "codegen"];

export function build(
  source: Source,
  writer: Writer,
  more: Partial<CompileOptions> = {},
) {
  const files =
    typeof source === "string" ? [{ name: "main.st", text: source }] : source;
  const [first, ...rest] = [...files, { name: "task.st", text: TASK }];
  const lists = files.flatMap((f): [string, string][] =>
    "list" in f && f.list ? [[f.name, f.list]] : [],
  );
  return compile(first!.text, {
    fileName: first!.name,
    additionalSources: rest.map((f) => ({ source: f.text, fileName: f.name })),
    codesys: true,
    incompleteCalls: true,
    ...(lists.length && { globalLists: Object.fromEntries(lists) }),
    ...(writer === "modbee" ? { target: "modbee" as const } : {}),
    headerFileName: "generated.hpp",
    ...more,
  });
}

export const errorsOf = (source: Source, writer: Writer): string[] =>
  build(source, writer).errors.map((e) => e.message);

export const warningsOf = (source: Source, writer: Writer): string[] =>
  build(source, writer).warnings.map((e) => e.message);

/** The variables of Main after `cycles` runs, as numbers; in the modbee output after the statements `then` too, which
 *  may catch a fault (`setjmp(caught)` with `catching` set). */
export function runIn(
  writer: Writer,
  source: Source,
  vars: string[],
  cycles = 1,
  then = "",
  more: Partial<CompileOptions> = {},
): number[] {
  const r = build(source, writer, more);
  if (r.errors.length > 0)
    throw new Error(
      r.errors.map((e) => `${e.file ?? ""}:${e.line}: ${e.message}`).join("\n"),
    );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `two-writers-${writer}-`));
  const sh = (cmd: string) =>
    execSync(`${cmd} 2>&1`, { cwd: dir, encoding: "utf8", env: cxxEnv });
  const print = (at: (v: string) => string) =>
    vars
      .map((v) => `printf("%lld ", (long long)(${at(v.toUpperCase())}));`)
      .join("\n  ");
  try {
    if (writer === "codegen") {
      fs.writeFileSync(path.join(dir, "generated.hpp"), r.headerCode);
      fs.writeFileSync(
        path.join(dir, "main.cpp"),
        `${r.cppCode}
#include <cstdio>
int main() {
  static strucpp::Configuration_C c;
  auto& p = c.P;
  for (int i = 0; i < ${cycles}; i++) p.run();
  ${print((v) => `p.${v}`)}
}
`,
      );
      sh(
        `g++ -std=${CXX_STD} -w -I"${RUNTIME_INCLUDE_PATH}" -I. main.cpp -o run`,
      );
    } else {
      const out = r.modbee!;
      fs.writeFileSync(path.join(dir, "program.h"), out.header);
      const files: [string, string][] = [
        ...out.units.map((u): [string, string] => [
          `u_${u.name}.cpp`,
          u.source,
        ]),
        ["link.cpp", out.linkSource],
        [
          "helpers.cpp",
          fs.readFileSync(
            path.join(MODBEE_RUNTIME, "modbee_helpers.cpp"),
            "utf8",
          ),
        ],
        [
          "main.cpp",
          `#include "program.h"
#include <stdio.h>
#include <stdlib.h>
#include <setjmp.h>
static jmp_buf caught;
static bool catching = false;
static jmp_buf* guarded = nullptr;
static uint32_t faulted;
[[noreturn]] static void svc_fault(plc::Ctx&, uint32_t site) { if (guarded) { faulted = site; longjmp(*guarded, 1); } if (catching) longjmp(caught, 1); printf("fault %u\\n", site >> 24); exit(1); }
static uint32_t svc_guard(plc::Ctx&, void (*body)(void*), void* arg) {
  jmp_buf here; jmp_buf* const outer = guarded; guarded = &here;
  const bool fault = setjmp(here) != 0;
  if (!fault) body(arg);
  guarded = outer;
  return fault ? faulted : 0;
}
static void svc_loop_point(plc::Ctx& c) { c.budget = 1000000; }
static int64_t svc_mono_ns() { return 0; }
static const plc::Services svc = { 1, 0, sizeof(plc::Services), svc_fault, svc_loop_point, svc_mono_ns, nullptr, nullptr, nullptr, nullptr, nullptr, svc_guard };
alignas(16) static uint8_t ram[sizeof(Image)];
static const volatile uint32_t waiting = 0;
int main() {
  plc::Ctx ctx{ &svc, plc_link, plc_vt, ram, &waiting, 0, 1000000, 1 };
  image_init(ctx);
  for (int i = 0; i < ${cycles}; i++) task_T(ctx);
  ${then}
  ${print((v) => `IMG.P.${v}`)}
}
`,
        ],
      ];
      for (const [f, text] of files) fs.writeFileSync(path.join(dir, f), text);
      sh(
        `g++ -std=gnu++17 -fno-exceptions -fno-rtti -w -I"${MODBEE_RUNTIME}" -I. ${files.map(([f]) => f).join(" ")} -o run`,
      );
    }
    return sh("./run").trim().split(/\s+/).map(Number);
  } catch (e) {
    const x = e as { stdout?: string; message: string };
    throw new Error(x.stdout || x.message);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
