/**
 * The `modbee` runtime converts numbers without the C library (a compiled unit on a controller cannot call snprintf
 * or strtod: they need the firmware's reentrancy structure): REAL to STRING gives the digits %.40e gives, STRING to
 * REAL the double strtod gives, STRING to BOOL strtod(s) != 0. modbee-num-check.cpp compares them with glibc's on
 * random doubles, random decimal texts and texts exactly halfway between two doubles.
 */
import { describe, it, expect } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { execSync } from "child_process";
import { hasGpp } from "./test-helpers.js";

const RUNTIME = path.resolve(__dirname, "../../src/runtime/modbee");
const CHECK = path.resolve(__dirname, "modbee-num-check.cpp");

describe.skipIf(!hasGpp)("modbee runtime: number conversions without the C library", () => {
  it("match glibc's %.40e, strtod and strtod != 0 exactly", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "modbee-num-"));
    try {
      const exe = path.join(dir, "check");
      execSync(`g++ -std=gnu++17 -O2 -I${RUNTIME} ${CHECK} -o ${exe}`, { stdio: "pipe" });
      const out = execSync(exe, { encoding: "utf8", timeout: 120000 });
      expect(out).toMatch(/ 0 differ/);
      const n = Number(/^(\d+) checks/.exec(out)![1]);
      expect(n).toBeGreaterThan(1_400_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 180000);
});
