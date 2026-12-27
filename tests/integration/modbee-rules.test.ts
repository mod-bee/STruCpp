/**
 * The `modbee` target refuses what ModBee's IDE refuses, with the IDE's message (rules.ts, the writer's checks, the
 * front end's): each case below is one the IDE's own tests refuse, and a program next to it that is valid builds.
 */
import { describe, it, expect } from "vitest";
import { compile } from "../../src/index.js";

const TASK = `CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1); PROGRAM P WITH T : Main; END_RESOURCE END_CONFIGURATION`;
const OPTIONS = { codesys: true, incompleteCalls: true, iecIdentifiers: true, target: "modbee" as const, locatedAreas: { I: 0x40, Q: 0x40, M: 0x40 } };

function build(src: string, extra: Record<string, unknown> = {}) {
  return compile(/\bCONFIGURATION\s+\w+/i.test(src) ? src : `${src}\n${TASK}`, { ...OPTIONS, ...extra });
}
const errors = (src: string, extra?: Record<string, unknown>) => build(src, extra).errors.map((e) => e.message);

describe("modbee target: ModBee's rules", () => {
  const refused: [string, string, string][] = [
    ["EXIT outside a loop", `PROGRAM Main VAR i : INT; END_VAR EXIT; END_PROGRAM`, "EXIT outside a loop"],
    ["a date that is not one", `PROGRAM Main VAR d : DATE := D#2026-02-30; END_VAR END_PROGRAM`, "bad DATE literal '2026-02-30'"],
    ["a STRING length", `PROGRAM Main VAR s : STRING[65535]; END_VAR END_PROGRAM`, "STRING length must be 1..65534"],
    ["a function calling itself", `FUNCTION F : INT VAR_INPUT n : INT; END_VAR F := F(n - 1); END_FUNCTION
PROGRAM Main VAR x : INT; END_VAR x := F(3); END_PROGRAM`, "Call Recursion: F -> F (a function must not call itself, directly or through other calls)"],
    ["AT in a function", `FUNCTION F : INT VAR x AT %MW0 : INT; END_VAR F := x; END_FUNCTION
PROGRAM Main VAR y : INT; END_VAR y := F(); END_PROGRAM`, "AT is not allowed in a FUNCTION"],
    ["an input with an initial value", `PROGRAM Main VAR x AT %IX0.0 : BOOL := TRUE; END_VAR END_PROGRAM`, "%IX0.0 is an input, read from the hardware every cycle: it has no initial value"],
    ["overlapping members", `TYPE S : STRUCT a AT %B0 : INT; b AT %B1 : BYTE; END_STRUCT END_TYPE
PROGRAM Main VAR s : S; END_VAR END_PROGRAM`, "S: b (%B1) and a (%B0 to 1) overlap; members share memory only in a STRUCT OVERLAP (IEC 61131-3 6.4.4.7)"],
    ["arithmetic on CHAR", `PROGRAM Main VAR c : CHAR; END_VAR c := c + c; END_PROGRAM`, "operator + is not defined for CHAR; convert it, e.g. CHAR_TO_BYTE"],
    ["arithmetic on BOOL", `PROGRAM Main VAR b : BOOL; END_VAR b := b + 1; END_PROGRAM`, "operator + is not defined for BOOL"],
    ["a constant index past a STRING", `PROGRAM Main VAR s : STRING[4]; b : BYTE; END_VAR b := s[5]; END_PROGRAM`, "index 5 out of bounds 0..4"],
    ["a constant index past an array", `PROGRAM Main VAR a : ARRAY[0..4] OF INT; b : INT; END_VAR b := a[7]; END_PROGRAM`, "index 7 out of bounds 0..4"],
    ["a call in a constant's initial value", `PROGRAM Main VAR CONSTANT K : INT := LIMIT(IN := 9, MX := 5); END_VAR VAR A : INT; END_VAR A := K; END_PROGRAM`, "initial value must be a constant expression"],
    ["a variable in an initial value", `PROGRAM Main VAR a : INT := 3; b : INT := a; END_VAR END_PROGRAM`, "initial value must be a constant expression"],
    ["NOT on an output into INT", `FUNCTION_BLOCK B VAR_OUTPUT Q : BOOL; END_VAR END_FUNCTION_BLOCK
PROGRAM Main VAR c : B; v : INT; END_VAR c(NOT Q => v); END_PROGRAM`, "NOT Q => : only a BOOL output into a BOOL variable is negated, not BOOL into INT"],
    ["SEL of two structure types", `TYPE PT : STRUCT x : INT := 2; END_STRUCT; END_TYPE TYPE PT2 : STRUCT y : INT; END_STRUCT; END_TYPE
PROGRAM Main VAR P : PT; Q : PT2; G : BOOL; END_VAR P := SEL(G, P, Q); END_PROGRAM`, "SEL: a PT2 where its other inputs are PT"],
    ["a row of other bounds", `PROGRAM Main VAR A2 : ARRAY [1..20, -2..2] OF INT; row : ARRAY[0..5] OF INT; END_VAR row := A2[3]; END_PROGRAM`,
      "type mismatch: ARRAY[-2..2] OF INT to ARRAY[0..5] OF INT"],
    ["a program's variable written from outside", `PROGRAM SubPrg VAR n : INT; END_VAR n := n + 1; END_PROGRAM
PROGRAM Main VAR e : INT; END_VAR SubPrg(); SubPrg.n := e; END_PROGRAM`, "Cannot assign to 'SUBPRG.N': it is a local variable of PROGRAM 'SUBPRG', which other POUs only read (CODESYS \"Variable: VAR\"); make it a VAR_INPUT, or do it in 'SUBPRG'"],
    ["an output into a constant", `FUNCTION F : BOOL VAR_OUTPUT a : INT; END_VAR F := TRUE; END_FUNCTION
PROGRAM Main VAR b : BOOL; END_VAR VAR CONSTANT k : INT := 1; END_VAR b := F(a => k); END_PROGRAM`, "Cannot write an output into CONSTANT variable 'K'"],
    ["an ANY member it does not have", `FUNCTION F : DINT VAR_INPUT v : ANY; END_VAR F := v.size; END_FUNCTION PROGRAM Main VAR n : DINT; END_VAR n := F(n); END_PROGRAM`,
      "ANY has no member 'SIZE' (TypeClass, pValue, diSize)"],
    ["a STRING length that is not constant", `PROGRAM Main VAR x : STRING(3 + y); y : INT; END_VAR END_PROGRAM`, "expected a constant integer expression"],
    ["< of structures", `TYPE S : STRUCT a : INT; END_STRUCT END_TYPE PROGRAM Main VAR A : S; r : BOOL; END_VAR r := A < A; END_PROGRAM`,
      "operator < is not defined for S: = and <> compare structures and arrays element by element (IEC 61131-3 7.3.3.2.2)"],
    ["TIME * TIME", `PROGRAM Main VAR t, x : TIME; END_VAR x := t * t; END_PROGRAM`, "operator * is not defined for TIME and TIME"],
    ["STRING + STRING", `PROGRAM Main VAR s : STRING; END_VAR s := s + 'a'; END_PROGRAM`, "operator + is not defined for STRING (use CONCAT)"],
    ["IS_VALID of an INT", `PROGRAM Main VAR i : INT; x : BOOL; END_VAR x := IS_VALID(i); END_PROGRAM`, "IS_VALID needs a REAL or LREAL"],
    ["a STRING compared with a WSTRING", `PROGRAM Main VAR a : WSTRING; s : STRING; b : BOOL; END_VAR b := a = s; END_PROGRAM`,
      "a STRING where a WSTRING is wanted: convert it with STRING_TO_WSTRING"],
    ["EXIT in an SFC action outside its own loop", `PROGRAM Main VAR _SFC_PASS : INT; _SFC_ACTION_END : BOOL := TRUE; END_VAR
FOR _SFC_PASS := 1 TO 2 DO REPEAT EXIT; UNTIL _SFC_ACTION_END END_REPEAT; END_FOR; END_PROGRAM`, "EXIT outside a loop"],
    ["ADR of a function's own variable as an initial value", `FUNCTION G : INT VAR a : INT; p : POINTER TO INT := ADR(a); END_VAR G := a; END_FUNCTION
PROGRAM Main VAR x : INT; END_VAR x := G(); END_PROGRAM`, "the initial value must be the address of a variable with a fixed place"],
    ["REF of a VAR_TEMP as an initial value", `PROGRAM Main VAR_TEMP a : INT; p : REF_TO INT := REF(a); END_VAR p^ := 1; END_PROGRAM`,
      "the initial value must be the address of a variable with a fixed place"],
  ];
  for (const [what, src, message] of refused)
    it(`refuses ${what}`, () => expect(errors(src)).toContain(message));

  it("names each wrong entry of a VAR_CONFIG at its own line, a missing one at the declaration", () => {
    const block = `FUNCTION_BLOCK S\nVAR\n  s AT %I* : REAL;\n  q AT %Q* : BOOL;\nEND_VAR\nEND_FUNCTION_BLOCK`;
    const of = (config: string) =>
      compile(`PROGRAM Main VAR a, b : S; END_VAR END_PROGRAM\n${TASK}`, {
        ...OPTIONS,
        fileName: "main.st",
        additionalSources: [{ fileName: "S", source: block }, { fileName: "GVL", source: config }],
      }).errors.map((e) => `${e.file} ${e.line}: ${e.message}`);
    expect(of(`VAR_CONFIG\nP.a.s AT %IW4 : INT;\nP.b.s AT %ID8 : REAL;\nP.a.q AT %QX0.0 : BOOL;\nP.b.q AT %QX0.1 : BOOL;\nEND_VAR`)).toEqual([
      "GVL 2: P.a.s is REAL, not INT",
    ]);
    expect(of(`VAR_CONFIG\nP.b.s AT %ID8 : REAL;\nP.a.q AT %QX0.0 : BOOL;\nEND_VAR`)).toEqual([
      "S 3: VAR_CONFIG gives no address to P.A.S AT %I*: every instance needs one (IEC 61131-3 6.5.5.4)",
      "S 4: VAR_CONFIG gives no address to P.B.Q AT %Q*: every instance needs one (IEC 61131-3 6.5.5.4)",
    ]);
  });

  it("names a VAR_CONFIG path that does not lead to a variable", () => {
    const src = (entry: string) => `FUNCTION_BLOCK Valve VAR_INPUT cmd : BOOL; END_VAR VAR open AT %Q* : BOOL; END_VAR END_FUNCTION_BLOCK
PROGRAM Main VAR v : Valve; END_VAR v(); END_PROGRAM
CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1); PROGRAM P WITH T : Main; END_RESOURCE
VAR_CONFIG P.v.open AT %QX0.0 : BOOL; ${entry} END_VAR END_CONFIGURATION`;
    expect(errors(src("P.nope : INT := 1;"))).toEqual(["VAR_CONFIG: P has no variable nope"]);
    expect(errors(src("P.v.cmd.x : INT := 1;"))).toEqual(["VAR_CONFIG: P.v.cmd is BOOL, which has no x"]);
    expect(errors(src("P.v[1].cmd : BOOL := TRUE;"))).toEqual(["VAR_CONFIG: P.v is not an array"]);
  });

  it("gives each refusal of the writer the line it was writing", () => {
    const r = build(`PROGRAM Main VAR c : CHAR; END_VAR\nc := c + c;\nEND_PROGRAM`);
    expect(r.errors.find((e) => /CHAR/.test(e.message))?.line).toBe(2);
  });

  it("builds what is valid next to them", () => {
    for (const src of [
      `TYPE E : (A, B, C); END_TYPE PROGRAM Main VAR e : E := E#B; v : E := B; i : INT := -(3); n : DINT := UPPER_BOUND(a, 1); a : ARRAY[0..3] OF INT; END_VAR END_PROGRAM`,
      `VAR_GLOBAL CONSTANT K : INT := 4; END_VAR PROGRAM Main VAR b : INT := K * 2 + 1; s : STRING[4]; x : BYTE; END_VAR x := s[4]; END_PROGRAM`,
      `FUNCTION_BLOCK B VAR_OUTPUT Q : BOOL; END_VAR END_FUNCTION_BLOCK PROGRAM Main VAR c : B; v : BOOL; END_VAR c(NOT Q => v); END_PROGRAM`,
    ]) expect(errors(src), src).toEqual([]);
  });
});

describe("modbee target: the controller's limits", () => {
  it("refuses a task interval the controller does not run, and takes a Linux controller's", () => {
    const src = (t: string) => `PROGRAM Main VAR n : DINT; END_VAR n := n + 1; END_PROGRAM
CONFIGURATION C RESOURCE R ON PLC TASK Fast(INTERVAL := ${t}, PRIORITY := 1); PROGRAM P WITH Fast : Main; END_RESOURCE END_CONFIGURATION`;
    expect(errors(src("T#250us"))).toEqual(["task FAST: its interval must be 1 ms to 1 hour on this controller (a Linux controller: from 100 µs)"]);
    expect(errors(src("T#250us"), { modbeeLimits: { minIntervalUs: 100 } })).toEqual([]);
    for (const t of ["T#99us", "T#250.5us", "T#1h1us"])
      expect(errors(src(t), { modbeeLimits: { minIntervalUs: 100 } }), t).toEqual(["task FAST: its interval must be 100 µs to 1 hour on this controller"]);
  });

  it("checks the data image's size when the C++ is compiled", () => {
    const r = build(`PROGRAM Main VAR a : ARRAY[1..100] OF INT; END_VAR END_PROGRAM`, { modbeeLimits: { dataBytes: 8192 } });
    expect(r.headerCode).toContain('static_assert(sizeof(Image) <= 8192u, "data size exceeds 8192");');
  });
});

describe("modbee target: VAR_ACCESS (IEC 61131-3 6.8.1)", () => {
  const cfg = (decl: string, access: string) => `PROGRAM Main VAR ${decl} END_VAR END_PROGRAM
CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1); PROGRAM P WITH T : Main; END_RESOURCE
VAR_ACCESS ${access} END_VAR END_CONFIGURATION`;

  it("writes each access path: name, type, place, bit, whether it is written", () => {
    const r = build(cfg("w : WORD; x : INT;", "WA : P.w : WORD READ_WRITE; B11 : P.w.%X11 : BOOL; IW : %IW2 : INT;"));
    expect(r.errors).toEqual([]);
    const all = r.cppFiles.map((f) => f.content).join("\n");
    expect(all).toContain('{"WA", "WORD", (uint32_t)__builtin_offsetof(Image, P.W), (uint32_t)sizeof(((Image*)0)->P.W), -1, 1}');
    expect(all).toContain('{"B11", "BOOL", (uint32_t)__builtin_offsetof(Image, P.W) + 1, 1, 3, 0}');
    expect(all).toContain('{"IW", "INT", 0x2, (uint32_t)sizeof(int16_t), -1, 0}');
  });

  it("refuses what an access path does not name, each one", () => {
    expect(errors(cfg("x : INT;", "A : P.x : INT; A : P.x : INT;"))).toEqual(["VAR_ACCESS: A is declared twice"]);
    expect(errors(cfg("x : INT;", "A : P.y : INT;"))).toEqual(["VAR_ACCESS A: P has no variable y"]);
    expect(errors(cfg("x : UINT;", "A : P.x : WORD;"))).toEqual(["VAR_ACCESS A: P.x is UINT, not WORD (IEC 61131-3 6.8.1 NOTE 2: the type is the one declared for the variable)"]);
    expect(errors(cfg("x : INT;", "A : %IW2 : DINT;"))).toEqual(["VAR_ACCESS A: %IW2 is 16 bits; DINT is not (IEC 61131-3 Table 16: the size prefix gives the size)"]);
    expect(errors(cfg("x : INT;", "A : P : Main;"))).toEqual(["VAR_ACCESS A: a program instance is not a variable an access path names (IEC 61131-3 Data_Type_Access has no program or function block types)"]);
    expect(errors(cfg("x : INT; END_VAR VAR CONSTANT L : DINT := 7;", "A : P.L : DINT READ_WRITE; B : P.L : DINT READ_WRITE;"))).toEqual([
      "VAR_ACCESS A: P.L is CONSTANT; its access path is READ_ONLY (IEC 61131-3 6.8.1)",
      "VAR_ACCESS B: P.L is CONSTANT; its access path is READ_ONLY (IEC 61131-3 6.8.1)",
    ]);
  });
});

describe("modbee target: recursion (IEC 61131-3 6.6.1.1; CODESYS C0224, C0298)", () => {
  const D = (attr: string) => `FUNCTION_BLOCK B
${attr}
METHOD D : DINT VAR_INPUT n : DINT; END_VAR IF n > 0 THEN D := THIS^.D(n := n - 1) + 1; END_IF; END_METHOD
END_FUNCTION_BLOCK
PROGRAM Main VAR b : B; r : DINT; END_VAR r := b.D(n := 3); END_PROGRAM`;
  it("gives a recursion as many calls as its attribute's bytes hold, its frame at least 8 bytes", () => {
    const r = build(D("{attribute 'estimated-stack-usage' := '99'}"));
    expect([r.errors, r.warnings.map((w) => w.message)]).toEqual([[], []]);
    expect(r.modbee!.recursion).toEqual({ bodies: ["B__D"], tasks: { task_T: 12 } });
    const all = r.cppFiles.map((f) => f.content).join("\n");
    expect(all).toContain("plc::Level level_(ctx,");
    expect(all).toContain("ctx.calls_left = 12u;");
    expect(build(D("{attribute 'estimated-stack-usage' := '1'}")).modbee!.recursion.tasks).toEqual({ task_T: 1 });
  });
  it("keeps 32 levels without the attribute, and warns as CODESYS does", () => {
    const r = build(D(""));
    expect(r.modbee!.recursion.tasks).toEqual({ task_T: 32 });
    expect(r.warnings.map((w) => w.message)).toEqual([
      "Calculation of stack usage incomplete because of recursive calls, starting at 'B.D': room is kept for 32 levels; {attribute 'estimated-stack-usage' := '<bytes>'} on it gives the bytes the recursion needs",
    ]);
  });
  it("finds recursion through other methods, an interface and a block body through a reference", () => {
    const r = build(`INTERFACE I_Node METHOD Sum : DINT END_METHOD END_INTERFACE
FUNCTION_BLOCK Parity
METHOD IsEven : BOOL VAR_INPUT n : UINT; END_VAR IF n = 0 THEN IsEven := TRUE; ELSE IsEven := THIS^.IsOdd(n := n - 1); END_IF; END_METHOD
METHOD IsOdd : BOOL VAR_INPUT n : UINT; END_VAR IF n = 0 THEN IsOdd := FALSE; ELSE IsOdd := THIS^.IsEven(n := n - 1); END_IF; END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK Node IMPLEMENTS I_Node
VAR_INPUT v : DINT; next : I_Node; END_VAR
METHOD Sum : DINT IF next <> 0 THEN Sum := v * 10 + next.Sum(); ELSE Sum := v; END_IF; END_METHOD
END_FUNCTION_BLOCK
FUNCTION_BLOCK Chain
VAR_INPUT v : DINT; next : REFERENCE TO Chain; END_VAR VAR_OUTPUT total : DINT; END_VAR
IF __ISVALIDREF(next) THEN next(); total := v + 2 * next.total; ELSE total := v; END_IF;
END_FUNCTION_BLOCK
PROGRAM Main VAR p : Parity; e : BOOL; a, b : Node; sum : DINT; c1 : Chain; END_VAR
e := p.IsEven(n := 10); a.next := b; sum := a.Sum(); c1();
END_PROGRAM`);
    expect(r.errors).toEqual([]);
    expect(new Set(r.modbee!.recursion.bodies)).toEqual(new Set(["PARITY__ISEVEN", "PARITY__ISODD", "NODE__SUM", "CHAIN__body"]));
    expect(r.modbee!.recursion.tasks).toEqual({ task_T: 64 });   // the two methods of Parity, 32 levels each
  });
  it("gives what a task's stack is worked out from: each entry point's calls, the recursions with their trips", () => {
    const r = build(`FUNCTION Big : INT VAR_INPUT s : STRING(1000); END_VAR Big := LEN(s); END_FUNCTION
FUNCTION_BLOCK B
{attribute 'estimated-stack-usage' := '99'}
METHOD D : DINT VAR_INPUT n : DINT; END_VAR IF n > 0 THEN D := THIS^.D(n := n - 1) + Big('x'); END_IF; END_METHOD
END_FUNCTION_BLOCK
PROGRAM Main VAR b : B; r : DINT; END_VAR r := b.D(n := 3); END_PROGRAM`);
    expect(r.errors).toEqual([]);
    expect(r.modbee!.stack).toEqual({ calls: { B__D: ["BIG", "B__D"], MAIN__body: ["B__D"], MAIN__init: ["B__init"], image_init: ["MAIN__init"], task_T: ["MAIN__body"] }, groups: [{ bodies: ["B__D"], trips: 12 }] });
    const all = r.cppFiles.map((f) => f.content).join("\n");
    expect(all.match(/plc::stack_room\(ctx, \d+u\);/g)).toHaveLength(1);   // Big's 1000 characters
  });
  it("refuses a function on a cycle through a method", () => {
    expect(errors(`FUNCTION_BLOCK B METHOD M : INT VAR_INPUT n : INT; END_VAR M := F(n); END_METHOD END_FUNCTION_BLOCK
FUNCTION F : INT VAR_INPUT n : INT; END_VAR VAR b : B; END_VAR IF n > 0 THEN F := b.M(n := n - 1); END_IF; END_FUNCTION
PROGRAM Main VAR x : INT; END_VAR x := F(3); END_PROGRAM`)).toEqual([
      "Call Recursion: F -> B.M -> F (a function must not call itself, directly or through other calls)",
    ]);
  });
  it("writes no counting where nothing recurses", () => {
    const r = build(`PROGRAM Main VAR x : INT; END_VAR x := x + 1; END_PROGRAM`);
    const all = r.cppFiles.map((f) => f.content).join("\n");
    expect([all.includes("calls_left"), all.includes("plc::Level"), all.includes("//@")]).toEqual([false, false, false]);
  });
});

describe("modbee target: the tasks as the scheduler takes them (IEC 61131-3 6.8.2)", () => {
  it("gives each task its kind, interval, priority and its SINGLE as a function", () => {
    const r = build(`VAR_GLOBAL go : BOOL; END_VAR
PROGRAM Main VAR_OUTPUT ready : BOOL; END_VAR END_PROGRAM
PROGRAM Ev VAR k : INT; END_VAR k := k + 1; END_PROGRAM
CONFIGURATION C RESOURCE R ON PLC
TASK T(INTERVAL := T#10ms, PRIORITY := 1); TASK E(SINGLE := Main.ready, PRIORITY := 0); TASK K(SINGLE := go, INTERVAL := T#20ms, PRIORITY := 3);
PROGRAM Main WITH T : Main; PROGRAM E1 WITH E : Ev; PROGRAM E3 WITH K : Ev; PROGRAM F : Ev;
END_RESOURCE END_CONFIGURATION`);
    expect(r.errors).toEqual([]);
    expect(r.modbee!.tasks).toEqual([
      { name: "T", fn: "task_T", kind: "cyclic", intervalUs: 10000, priority: 1 },
      { name: "E", fn: "task_E", kind: "event", intervalUs: 0, priority: 0, event: "task_E__event" },
      { name: "K", fn: "task_K", kind: "event", intervalUs: 20000, priority: 3, event: "task_K__event" },
      { name: "FREEWHEELING", fn: "task_FREEWHEELING", kind: "freewheeling", intervalUs: 0, priority: 255 },
    ]);
    const all = r.cppFiles.map((f) => f.content).join("\n");
    expect(all).toMatch(/uint8_t task_E__event\(plc::Ctx& ctx\) \{\n.*IMG\.MAIN\.READY/);
  });
});

describe("modbee target: the IDE's warnings", () => {
  const warnings = (src: string) => build(src).warnings.map((w) => w.message);
  it("warns of overlapping CASE labels (IEC 61131-3 7.3.3.3.3; CODESYS refuses them)", () => {
    expect(warnings(`PROGRAM Main VAR i : INT := 4; a, b : INT; END_VAR
CASE i OF 1: a := 1; 3..5: a := 2; 4: a := 3; END_CASE
CASE i OF 0, 1, 2, 3, 4, 5, 4, 6: b := 1; END_CASE
END_PROGRAM`)).toEqual([
      "CASE label 4 overlaps the earlier label 3..5; the first one is used (CODESYS refuses this)",
      "CASE label 4 overlaps the earlier label 4; the first one is used (CODESYS refuses this)",
    ]);
  });
  it("warns of an access path in a program no task runs", () => {
    expect(warnings(`PROGRAM M VAR x : INT; END_VAR VAR_ACCESS A : x : INT READ_ONLY; END_VAR END_PROGRAM
PROGRAM Main VAR k : INT; END_VAR k := 1; END_PROGRAM`)).toEqual(["VAR_ACCESS A: no task runs PROGRAM M, so x names nothing"]);
  });
  it("warns of an event on an input that no task reads", () => {
    const n = (res: string) => warnings(`PROGRAM M VAR N : INT; END_VAR N := N + 1; END_PROGRAM
CONFIGURATION C VAR_GLOBAL Trig AT %IX0.1 : BOOL; Mem : BOOL; END_VAR RESOURCE R ON PLC ${res} END_RESOURCE END_CONFIGURATION`)
      .filter((m) => m.includes("inputs are read only when a task runs")).length;
    expect(n("TASK T(SINGLE := Trig, PRIORITY := 1); PROGRAM P WITH T : M;")).toBe(1);
    expect(n("TASK T(SINGLE := Trig, INTERVAL := T#100ms, PRIORITY := 1); PROGRAM P WITH T : M;")).toBe(0);
    expect(n("TASK T(SINGLE := Trig, PRIORITY := 1); PROGRAM P WITH T : M; PROGRAM P2 : M;")).toBe(0);
    expect(n("TASK T(SINGLE := Mem, PRIORITY := 1); PROGRAM P WITH T : M;")).toBe(0);
  });
});

describe("modbee target: RETAIN leaves (IEC 61131-3 6.5.6)", () => {
  // the leaf table's last column: 1 for a RETAIN leaf, kept by path, type and size across a restart and a download
  const retained = (src: string) => {
    const r = build(src);
    expect(r.errors).toEqual([]);
    const all = r.cppFiles.map((f) => f.content).join("\n");
    return [...all.matchAll(/\{"([^"]+)", "[^"]+", .*, (\d)\},/g)].filter((m) => m[2] === "1").map((m) => m[1]);
  };

  it("marks a block's RETAIN section, a RETAIN global and a RETAIN structure, not the rest", () => {
    expect(retained(`TYPE R : STRUCT a : INT; b : REAL; END_STRUCT; END_TYPE
VAR_GLOBAL RETAIN g : DINT; END_VAR VAR_GLOBAL h : DINT; END_VAR
FUNCTION_BLOCK Counter VAR RETAIN n : INT; END_VAR VAR m : INT; END_VAR n := n + 1; m := m + 1; END_FUNCTION_BLOCK
PROGRAM Main VAR c, d : Counter; END_VAR VAR RETAIN r : R; END_VAR c(); d(); END_PROGRAM`))
      .toEqual(["G", "P.C.N", "P.D.N", "P.R.A", "P.R.B"]);
  });

  it("keeps a block instance's own declarations inside a RETAIN program instance, and NON_RETAIN out", () => {
    expect(retained(`FUNCTION_BLOCK Counter VAR RETAIN n : INT; END_VAR VAR m : INT; END_VAR END_FUNCTION_BLOCK
PROGRAM Main VAR c : Counter; x : INT; END_VAR VAR NON_RETAIN y : INT; END_VAR c(); END_PROGRAM
CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#10ms, PRIORITY := 1); PROGRAM RETAIN P WITH T : Main; END_RESOURCE END_CONFIGURATION`))
      .toEqual(["P.C.N", "P.X"]);
  });

  it("marks a single bit at an address, alone and as a structure's member", () => {
    expect(retained(`TYPE Fl : STRUCT a AT %B0 : BYTE; b AT %X1.2 : BOOL; END_STRUCT; END_TYPE
VAR_GLOBAL RETAIN g AT %MX0.3 : BOOL; q AT %QX1.0 : BOOL; f AT %MB8 : Fl; s : Fl; END_VAR VAR_GLOBAL h AT %MX0.4 : BOOL; END_VAR
PROGRAM Main VAR RETAIN m AT %MX2.1 : BOOL; END_VAR VAR n AT %MX2.2 : BOOL; END_VAR n := m; END_PROGRAM`))
      .toEqual(["G", "Q", "F.A", "F.B", "S.A", "S.B", "P.M"]);
  });
});

describe("modbee target: addresses and the ANY descriptors", () => {
  it("takes ADR() and REF() of a global or a program's or block's variable as an initial value", () => {
    const r = build(`FUNCTION_BLOCK F VAR a : INT := 5; p : POINTER TO INT := ADR(a); END_VAR END_FUNCTION_BLOCK
VAR_GLOBAL g : DINT; pg : POINTER TO DINT := ADR(g); END_VAR
FUNCTION H : INT VAR p : POINTER TO DINT := ADR(g); END_VAR H := 1; END_FUNCTION
PROGRAM Main VAR b : ARRAY[0..3] OF BYTE; p : POINTER TO BYTE := ADR(b[2]); r : REF_TO BYTE := REF(b[1]); f : F; x : INT; END_VAR f(); x := H(); END_PROGRAM`);
    expect(r.errors).toEqual([]);
  });

  it("writes each ANY descriptor once, in the unit TYPES, reached through its link slot", () => {
    const r = build(`TYPE S : STRUCT a : INT; b : REAL; END_STRUCT END_TYPE
FUNCTION F : DINT VAR_INPUT v : ANY; END_VAR F := v.diSize; END_FUNCTION
FUNCTION_BLOCK B VAR s : S; n : DINT; END_VAR n := F(s); END_FUNCTION_BLOCK
PROGRAM Main VAR s : S; b : B; n : DINT; END_VAR n := F(s); b(); END_PROGRAM`);
    expect(r.errors).toEqual([]);
    const units = r.modbee!.units;
    const types = units.find((u) => u.name === "TYPES")!.source;
    expect(types.match(/extern const plc::AnyDesc /g)?.length).toBe(1);
    for (const u of units.filter((x) => x.name !== "TYPES")) expect(u.source).not.toMatch(/plc::AnyDesc /);
    expect(units.find((u) => u.name === "B")!.source).toMatch(/plc::data<plc::AnyDesc>\(ctx, plc_any_0__SLOT\)/);
    expect(r.modbee!.link).toContain("plc_any_0");
  });

  it("refuses an array literal in a statement: an initial value only (IEC 61131-3 Primary_Expr has no Array_Init)", () => {
    const literal =
      "An array literal stands only in a declaration, as an initial value (IEC 61131-3): declare a variable with it, for example under VAR CONSTANT, and name that here";
    expect(errors(`PROGRAM Main VAR a : ARRAY[0..1] OF INT; END_VAR a := [1, 2]; END_PROGRAM`)).toEqual([literal]);
    // as an argument too: of a block, a function, a method, and of a parameter that is no array
    const pous = `FUNCTION_BLOCK B VAR_INPUT a : ARRAY[0..1] OF INT; END_VAR
METHOD M : INT VAR_INPUT a : ARRAY[0..1] OF INT; END_VAR M := a[1]; END_METHOD END_FUNCTION_BLOCK
FUNCTION F : INT VAR_INPUT a : ARRAY[0..1] OF INT; END_VAR F := a[1]; END_FUNCTION
FUNCTION G : INT VAR_INPUT a : INT; END_VAR G := a; END_FUNCTION\n`;
    for (const call of ["b1(a := [1, 2]);", "n := F([1, 2]);", "n := b1.M(a := [1, 2]);", "n := G([1, 2]);"]) {
      const r = build(`${pous}PROGRAM Main VAR b1 : B; n : INT; END_VAR\n${call}\nEND_PROGRAM`);
      expect(r.errors.map((e) => [e.message, e.line]), call).toEqual([[literal, 6]]);
    }
    // what the error advises
    expect(errors(`${pous}PROGRAM Main VAR CONSTANT t : ARRAY[0..1] OF INT := [1, 2]; END_VAR VAR b1 : B; n : INT; END_VAR
b1(a := t); n := F(t) + b1.M(a := t); END_PROGRAM`)).toEqual([]);
    expect(errors(`PROGRAM Main VAR a : ARRAY[0..1] OF INT := [1, 2]; END_VAR a[0] := a[1]; END_PROGRAM`)).toEqual([]);
  });

  it("takes a property naming itself in its GET and SET as its value, not a call: no recursion (MB_NODE.Enable)", () => {
    const r = build(`FUNCTION_BLOCK N VAR_INPUT x : BOOL; END_VAR
PROPERTY Enable : BOOL
GET Enable := x; END_GET
SET x := Enable; END_SET
END_PROPERTY
METHOD M : BOOL M := x; END_METHOD
END_FUNCTION_BLOCK
PROGRAM Main VAR n : N; a : BOOL; END_VAR n.Enable := TRUE; a := n.Enable AND n.M(); END_PROGRAM`);
    expect(r.errors).toEqual([]);
    expect(r.modbee!.warnings ?? []).toEqual([]);
    expect(r.modbee!.recursion.bodies).toEqual([]);
  });

  it("takes a direct variable as a task's SINGLE (IEC 61131-3 Data_Source : ... | Direct_Variable)", () => {
    const r = build(`PROGRAM Main VAR n : INT; END_VAR n := n + 1; END_PROGRAM
CONFIGURATION C RESOURCE R ON PLC TASK E(SINGLE := %MX0.3, PRIORITY := 1); PROGRAM P WITH E : Main; END_RESOURCE END_CONFIGURATION`);
    expect(r.errors).toEqual([]);
    expect(r.modbee!.units.map((u) => u.source).join("\n")).toMatch(/task_E__event[\s\S]*__DIRECT_MX0_3/);
  });
});
