/**
 * Initial values as constant data: which of the statements that set a variable's initial values the C++ compiler can run
 * itself, in a constexpr object, and what code they would make on a controller.
 */

/** The code of the copy, and what the estimates may be wrong by. */
export const CONST_COPY = 36;

/** Element i, counted through all dimensions, of an array of so many dimensions. By subscripts alone: GCC 15 loses what a
 *  constexpr function writes to (&a[0])[1]. */
export const flatAt = (cpp: string, dims: number, i: string): string =>
  dims === 1 ? `${cpp}[${i}]` : `plc::at<${dims}>(${cpp}, ${i})`;

const TEXT =
  /^plc::str::assign<(?:char|uint16_t)>\((.+), (\d+), (?:reinterpret_cast<const uint16_t\*>\((u"(?:[^"\\]|\\.)*")\)|("(?:[^"\\]|\\.)*"))\);$/;
const ZERO = /^plc::zero\(&(.+), sizeof (.+)\);$/;
const STORE = /^([^=]+) = ([^=]+);$/;
const LOOP = /^for \(int (i\d+) = 0; \1 < (\d+); \1\+\+\) \{$/;
/** The most assignments the compiler is asked to run for one variable (clang stops after 2^20 steps). */
const STEPS = 20000;

/** A value written with numbers, enumeration values, casts and signs alone, and without an overflow or division by 0. */
function known(value: string): boolean {
  const v = value
    .replace(/\b(?:u?int(?:8|16|32|64)_t|double|float)\b/g, "")
    .replace(/__builtin_(?:nan\(""\)|inf\(\))/g, "1")
    .replace(/\b[A-Z][A-Z0-9_]*__[A-Z0-9_]+\b/g, "1");
  const numbers = [
    ...v.matchAll(
      /(?<![\w.])(0x[0-9a-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)(U?L*)(?!\w)/gi,
    ),
  ].map((m) => Number(m[1]));
  const rest = v.replace(
    /(?<![\w.])(?:0x[0-9a-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?)U?L*(?!\w)/gi,
    "",
  );
  if (!/^[-+*/() ]*$/.test(rest)) return false;
  const divided = rest.includes("/"),
    joined = / [-+*] /.test(v);
  if (divided && (joined || numbers.includes(0))) return false;
  return (
    !joined ||
    numbers.reduce((sum, n) => sum + Math.log2(Math.abs(n) + 2), 0) < 30
  );
}

/** Where a statement writes: the names and indices of its place; an index that is not a number is any. */
const placeOf = (cpp: string): string[] =>
  cpp.replace(/plc::at<\d+>/g, "").match(/\w+/g) ?? [];
/** Whether two places share anything: one is the other or in it. */
const overlap = (a: string[], b: string[]): boolean =>
  a.every(
    (x, i) =>
      i >= b.length || x === b[i] || /^i\d+$/.test(x) || /^i\d+$/.test(b[i]!),
  );

/** The least code a store of a value makes: measured on the ESP32-S3 (-Os), whose instructions are the smallest and whose
 *  compiler joins stores of 8 and 16 bits into one of 32. */
function storeCode(value: string, seen: Set<string>): number {
  const type = /^\((\w+)\)/.exec(value)?.[1] ?? "";
  const size = /8_t$/.test(type)
    ? 1
    : /16_t$/.test(type)
      ? 2
      : /64_t$|^double$/.test(type)
        ? 8
        : 4;
  if (size < 4) return 2 * size;
  const again = seen.has(value);
  seen.add(value);
  const n = Number(/(-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)\D*$/i.exec(value)?.[1]);
  if (again || n === 0) return size === 8 ? 5 : 3;
  const real = type === "double" || type === "float";
  if (size === 4) return !real && Math.abs(n) < 2048 ? 4 : 8;
  // an LREAL whose low half is 0 loads one constant
  return real ? (Math.fround(n) === n ? 11 : 16) : Math.abs(n) < 2048 ? 9 : 14;
}

/**
 * The statements that set `base`'s initial values: `known`, on a constant object `k.v` instead; `rest`, that follow the
 * copy; `code`, the bytes the known ones would make.
 */
export function splitConst(
  lines: string[],
  base: string,
): { known: string[]; rest: string[]; code: number } {
  const out = { known: [] as string[], rest: [] as string[], code: 0 };
  const own = new RegExp(
    `(?<![\\w.])${base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\w)`,
    "g",
  );
  const late: string[][] = [];
  const seen = new Set<string>();
  const made = new Map<string, number>();
  let steps = 0;
  /** One statement on the constant object, or nothing when it is not known now. */
  const one = (line: string): { cpp: string; code: number } | undefined => {
    const ind = /^ */.exec(line)![0],
      s = line.slice(ind.length);
    const to = (x: string) => {
      const y = x.replace(own, "k.v");
      const at = placeOf(x);
      return /^(?:plc::at<\d+>\()*k\.v[\w.[\], )]*$/.test(y)
        ? late.some((l) => overlap(l, at))
          ? undefined
          : y
        : undefined;
    };
    let m = TEXT.exec(s);
    if (m) {
      const d = to(m[1]!),
        text = m[3] ?? m[4]!;
      return d === undefined
        ? undefined
        : {
            cpp: `${ind}plc::text(${d}, ${m[2]}, ${text});`,
            code: 16 + text.replace(/\\(?:x....|...|.)/g, "x").length,
          };
    }
    m = ZERO.exec(s);
    if (m) {
      const d = m[1] === m[2] ? to(m[1]!) : undefined;
      return d === undefined ? undefined : { cpp: `${ind}${d} = {};`, code: 0 };
    }
    m = STORE.exec(s);
    if (!m || !known(m[2]!)) return undefined;
    const d = to(m[1]!);
    return d === undefined
      ? undefined
      : { cpp: `${ind}${d} = ${m[2]};`, code: storeCode(m[2]!, seen) };
  };
  for (let i = 0; i < lines.length; i++) {
    // a statement, or a loop with all in it
    let end = i,
      depth = 0;
    do {
      const s = lines[end]!.trim();
      if (s.startsWith("}")) depth--;
      if (s.endsWith("{")) depth++;
    } while (depth > 0 && ++end < lines.length);
    const part = lines.slice(i, end + 1);
    i = end;
    let times = 1;
    const code: [string, number][] = [];
    const open: number[] = [];
    const done = part.map((line) => {
      const loop = LOOP.exec(line.trim());
      if (loop) {
        open.push(times);
        times *= Number(loop[2]);
        code.push([line, 12]);
        return line;
      }
      if (line.trim() === "}" && open.length) {
        times = open.pop()!;
        return line;
      }
      const x = one(line);
      if (!x) return undefined;
      steps += times;
      code.push([x.cpp.slice(0, x.cpp.indexOf(" = ")), x.code]);
      return x.cpp;
    });
    if (done.every((x) => x !== undefined)) {
      out.known.push(...done);
      for (const [at, bytes] of code) made.set(at, bytes); // what is set again was not needed
      continue;
    }
    out.rest.push(...part);
    for (const line of part) {
      const s = line.trim(),
        w =
          TEXT.exec(s)?.[1] ?? ZERO.exec(s)?.[1] ?? /^([^=]+?) = /.exec(s)?.[1],
        at = placeOf(w ?? base);
      // a statement of another form may write anything of the variable
      const all = placeOf(base);
      if (!LOOP.test(s) && s !== "}")
        late.push(all.every((x, k) => x === at[k]) ? at : all);
    }
  }
  if (steps > STEPS) return { known: [], rest: lines, code: 0 };
  for (const bytes of made.values()) out.code += bytes;
  return out;
}
