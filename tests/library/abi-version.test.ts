/**
 * The library calling-convention stamp (STRUCPP_ABI_VERSION): a library built
 * by this compiler is stamped and loads; one built for another convention (or
 * unstamped, i.e. older) is refused with a plain error naming it, before any
 * C++ is generated, instead of failing later as a C++ compile or link error.
 * A compile refuses only archives whose chunks it emits; one merely offered
 * for name resolution does not fail the build. An archive that carries its
 * sources is rebuilt instead (see "rebuilding from sources" below), so the
 * refusals here use archives without them.
 */

import { describe, it, expect } from "vitest";
import {
  compile,
  libraryAbiErrors,
  needsArchiveUpgrade,
  upgradeStlibArchive,
  upgradeStlibArchives,
} from "../../src/index.js";
import { compileStlib } from "../../src/library/library-compiler.js";
import { loadStlibFromString } from "../../src/library/library-loader.js";
import {
  STRUCPP_ABI_VERSION,
  type StlibArchive,
} from "../../src/library/library-manifest.js";

const LIB = `
FUNCTION F_Split : DINT
  VAR_INPUT n : DINT; END_VAR
  VAR_OUTPUT nHigh : DINT; END_VAR
  nHigh := n / 100;
  F_Split := n MOD 100;
END_FUNCTION
`;

const USER = `
PROGRAM P
  VAR h, r : DINT; END_VAR
  r := F_Split(n := 1234, nHigh => h);
END_PROGRAM
`;

const build = (): StlibArchive => {
  const built = compileStlib([{ fileName: "split.st", source: LIB }], {
    name: "split-lib",
    version: "2.1.0",
    namespace: "splitlib",
  });
  expect(built.errors).toEqual([]);
  return JSON.parse(JSON.stringify(built.archive)) as StlibArchive;
};

/** An archive shipped without its sources, which can only be refused. */
const sourceless = (): StlibArchive => {
  const archive = build();
  delete archive.sources;
  return archive;
};

const errorsWith = (archive: StlibArchive): string[] =>
  compile(USER, { libraries: [archive] }).errors.map((e) => e.message);

describe("the library calling-convention stamp", () => {
  it("stamps an archive, keeps the stamp through a load, and accepts it", () => {
    const archive = build();
    expect(archive.abiVersion).toBe(STRUCPP_ABI_VERSION);
    const reloaded = loadStlibFromString(JSON.stringify(archive));
    expect(reloaded.abiVersion).toBe(STRUCPP_ABI_VERSION);
    const result = compile(USER, { libraries: [reloaded] });
    expect(result.errors.map((e) => e.message)).toEqual([]);
    expect(result.cppCode).toContain("F_SPLIT(");
  });

  it("refuses an unstamped (older) archive with a plain error", () => {
    const archive = sourceless();
    delete archive.abiVersion;
    const result = compile(USER, { libraries: [archive] });
    expect(result.success).toBe(false);
    expect(result.cppCode).toBe("");
    expect(result.errors.map((e) => e.message)).toEqual([
      expect.stringMatching(
        /^library split-lib 2\.1\.0 was built for an older compiler \(calling convention 1; this one needs \d+\): reinstall it from a release built with STruC\+\+ .* or later, or rebuild it$/,
      ),
    ]);
  });

  it("refuses an archive stamped for an older or a newer convention", () => {
    const older = sourceless();
    older.abiVersion = STRUCPP_ABI_VERSION - 1;
    expect(errorsWith(older)).toEqual([
      expect.stringContaining("was built for an older compiler"),
    ]);
    const newer = sourceless();
    newer.abiVersion = STRUCPP_ABI_VERSION + 1;
    expect(errorsWith(newer)).toEqual([
      expect.stringContaining(
        "library split-lib 2.1.0 was built for a newer compiler",
      ),
    ]);
  });

  it("does not check an archive with no C++ (symbol entries only)", () => {
    const archive = sourceless();
    delete archive.abiVersion;
    archive.chunks = [];
    const messages = errorsWith(archive);
    expect(messages.some((m) => m.includes("calling convention"))).toBe(false);
  });

  it("does not refuse an incompatible archive the program does not use", () => {
    const archive = sourceless();
    delete archive.abiVersion;
    const result = compile(
      "PROGRAM P VAR x : DINT; END_VAR x := x + 1; END_PROGRAM",
      { libraries: [archive] },
    );
    expect(result.errors).toEqual([]);
    expect(result.success).toBe(true);
    expect(result.cppCode).not.toContain("F_SPLIT");
    // The install-time check still names it.
    expect(libraryAbiErrors([archive]).map((e) => e.message)).toEqual([
      expect.stringContaining(
        "library split-lib 2.1.0 was built for an older compiler",
      ),
    ]);
  });

  it("refuses only the used one of an unused and a used incompatible archive", () => {
    const used = sourceless();
    delete used.abiVersion;
    const unused = sourceless();
    unused.manifest.name = "other-lib";
    unused.abiVersion = STRUCPP_ABI_VERSION + 1;
    for (const chunk of unused.chunks ?? []) chunk.name = "F_OTHER";
    unused.manifest.functions = unused.manifest.functions.map((f) => ({
      ...f,
      name: "F_OTHER",
    }));
    expect(
      compile(USER, { libraries: [unused, used] }).errors.map((e) => e.message),
    ).toEqual([
      expect.stringMatching(
        /^library split-lib 2\.1\.0 was built for an older compiler/,
      ),
    ]);
  });

  it("refuses an incompatible archive reached only through another library's chunks", () => {
    const base = sourceless();
    const wrapper = compileStlib(
      [
        {
          fileName: "wrap.st",
          source: `
FUNCTION F_Wrap : DINT
  VAR_INPUT n : DINT; END_VAR
  VAR h : DINT; END_VAR
  F_Wrap := F_Split(n := n, nHigh => h) + h;
END_FUNCTION
`,
        },
      ],
      {
        name: "wrap-lib",
        version: "1.0.0",
        namespace: "wraplib",
        dependencies: [base],
      },
    );
    expect(wrapper.errors).toEqual([]);
    delete base.abiVersion;
    delete base.sources;
    const program = `
PROGRAM P
  VAR r : DINT; END_VAR
  r := F_Wrap(n := 1234);
END_PROGRAM
`;
    expect(
      compile(program, { libraries: [base, wrapper.archive] }).errors.map(
        (e) => e.message,
      ),
    ).toEqual([
      expect.stringMatching(
        /^library split-lib 2\.1\.0 was built for an older compiler/,
      ),
    ]);
  });

  it("refuses every incompatible archive with chunks in a test build, which emits them all", () => {
    const archive = sourceless();
    delete archive.abiVersion;
    const result = compile(
      "PROGRAM P VAR x : DINT; END_VAR x := x + 1; END_PROGRAM",
      { libraries: [archive], isTestBuild: true },
    );
    expect(result.errors.map((e) => e.message)).toEqual([
      expect.stringContaining("was built for an older compiler"),
    ]);
  });
});

describe("rebuilding an archive from its sources", () => {
  it("rebuilds an unstamped archive with sources on load, keeping its metadata", () => {
    const archive = build();
    delete archive.abiVersion;
    archive.manifest.displayName = "Split";
    archive.manifest.description = "Splits a number.";
    for (const chunk of archive.chunks ?? []) chunk.cpp = `/* OLD */ ${chunk.cpp}`;
    const rebuilt = upgradeStlibArchive(archive).archive;
    expect(rebuilt.manifest.displayName).toBe("Split");
    expect(rebuilt.manifest.description).toBe("Splits a number.");
    const loaded = loadStlibFromString(JSON.stringify(archive));
    expect(loaded.abiVersion).toBe(STRUCPP_ABI_VERSION);
    expect(loaded.manifest.description).toBe("Splits a number.");
    expect(loaded.manifest.name).toBe("split-lib");
    expect(loaded.manifest.version).toBe("2.1.0");
    expect(loaded.manifest.namespace).toBe("splitlib");
    expect(loaded.sources).toEqual(archive.sources);
    expect((loaded.chunks ?? []).some((c) => c.cpp.includes("OLD"))).toBe(false);
    const result = compile(USER, { libraries: [loaded] });
    expect(result.errors).toEqual([]);
    expect(result.cppCode).toContain("F_SPLIT(");
  });

  it("returns the same rebuilt archive for the same content", () => {
    const archive = build();
    delete archive.abiVersion;
    const first = upgradeStlibArchive(archive);
    const second = upgradeStlibArchive(JSON.parse(JSON.stringify(archive)));
    expect(first.errors).toEqual([]);
    expect(second.archive).toBe(first.archive);
  });

  it("leaves a current archive, and one without sources, as given", () => {
    const current = build();
    expect(upgradeStlibArchive(current).archive).toBe(current);
    const old = sourceless();
    delete old.abiVersion;
    expect(needsArchiveUpgrade(old)).toBe(false);
    expect(upgradeStlibArchive(old).archive).toBe(old);
  });

  it("rebuilds a library and the one it depends on, in a compile and in the install check", () => {
    const base = build();
    const wrapper = compileStlib(
      [
        {
          fileName: "wrap.st",
          source: `
FUNCTION F_Wrap : DINT
  VAR_INPUT n : DINT; END_VAR
  VAR h : DINT; END_VAR
  F_Wrap := F_Split(n := n, nHigh => h) + h;
END_FUNCTION
`,
        },
      ],
      {
        name: "wrap-lib",
        version: "1.0.0",
        namespace: "wraplib",
        dependencies: [base],
      },
    );
    expect(wrapper.errors).toEqual([]);
    delete base.abiVersion;
    const wrap = JSON.parse(JSON.stringify(wrapper.archive)) as StlibArchive;
    delete wrap.abiVersion;
    // The wrapper depends on another archive, so loading it alone keeps it as is.
    expect(loadStlibFromString(JSON.stringify(wrap)).abiVersion).toBeUndefined();
    const upgraded = upgradeStlibArchives([wrap, base]);
    expect(upgraded.map((a) => a.abiVersion)).toEqual([
      STRUCPP_ABI_VERSION,
      STRUCPP_ABI_VERSION,
    ]);
    expect(upgraded[0]!.dependencies).toEqual(wrap.dependencies);
    expect(libraryAbiErrors([wrap, base])).toEqual([]);
    const result = compile(
      "PROGRAM P VAR r : DINT; END_VAR r := F_Wrap(n := 1234); END_PROGRAM",
      { libraries: [base, wrap] },
    );
    expect(result.errors).toEqual([]);
    expect(result.cppCode).toContain("F_WRAP(");
  });

  it("names the library and the first error when its sources do not compile", () => {
    const archive = build();
    delete archive.abiVersion;
    archive.sources = [{ fileName: "split.st", source: "FUNCTION F_Split : DINT" }];
    const loaded = loadStlibFromString(JSON.stringify(archive));
    expect(loaded.abiVersion).toBeUndefined();
    expect(libraryAbiErrors([archive]).map((e) => e.message)).toEqual([
      expect.stringMatching(
        /^library split-lib 2\.1\.0 was built for another compiler \(calling convention 1; this one needs \d+\) and does not compile from its sources with this one: /,
      ),
    ]);
  });
});
