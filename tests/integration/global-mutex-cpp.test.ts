/**
 * The lock of a shared global (`STRUCPP_THREADED`): recursive, so a global FB instance's body may reach its own
 * global again, and with priority inheritance on POSIX hosts.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import { execSync } from "child_process";
import {
  hasGpp,
  CXX_STD,
  cxxEnv,
  RUNTIME_INCLUDE_PATH,
} from "./test-helpers.js";

const describeIfGpp = hasGpp ? describe : describe.skip;

const PROBE_CPP = `#include "iec_global.hpp"
#include <cstdio>
using namespace strucpp;

int main() {
  GlobalMutex m;
  m.lock();
  const bool again = m.try_lock();
  if (again) m.unlock();
  m.unlock();
  GlobalVar<IEC_INT> g;
  g.write(7);
  const int read = static_cast<int>(g.with_lock([&](IEC_INT* v) { return v->get(); }));
  std::printf("%d %d %d\\n", again ? 1 : 0, static_cast<int>(m.inherits_priority()), read);
  return 0;
}
`;

describeIfGpp("shared global lock", () => {
  let dir: string;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "strucpp-global-mutex-"));
    fs.writeFileSync(path.join(dir, "probe.cpp"), PROBE_CPP);
  });

  afterAll(() => {
    if (dir && fs.existsSync(dir))
      fs.rmSync(dir, { recursive: true, force: true });
  });

  it("is recursive, inherits priority on POSIX and builds warning-free", () => {
    const exe = path.join(dir, "probe");
    execSync(
      `g++ -std=${CXX_STD} -Wall -Wextra -Werror -DSTRUCPP_THREADED -I"${RUNTIME_INCLUDE_PATH}" "${path.join(dir, "probe.cpp")}" -o "${exe}" -pthread 2>&1`,
      { encoding: "utf-8", env: cxxEnv },
    );
    const out = execSync(`"${exe}"`, { encoding: "utf-8" }).trim();
    expect(out).toBe(process.platform === "win32" ? "1 0 7" : "1 1 7");
  });
});
