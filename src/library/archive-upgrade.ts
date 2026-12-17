// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2025 Autonomy®
/**
 * Recompiling a library archive built for another calling convention.
 *
 * An archive's chunks carry C++ written for the calling convention of the
 * compiler that built it (`abiVersion`). When the archive also carries its ST
 * sources, this compiler can rebuild it with the archive's own name, version,
 * namespace, headers and dependencies, which is what the library's own build
 * did. The result is cached per process, keyed by the archive's content.
 */

import { compileStlib } from "./library-compiler.js";
import {
  STRUCPP_ABI_VERSION,
  type HeaderRequirement,
  type StlibArchive,
} from "./library-manifest.js";

/** Outcome of `upgradeStlibArchive`. */
export interface ArchiveUpgradeResult {
  /** The archive to use: rebuilt, or the one given when it needs or allows no rebuild. */
  archive: StlibArchive;
  /** Why the rebuild failed; empty when it succeeded or was not needed. */
  errors: Array<{ message: string; file?: string; line?: number }>;
}

const cache = new Map<string, ArchiveUpgradeResult>();

/** Whether `archive` has C++ for another calling convention and the sources to rebuild it. */
export function needsArchiveUpgrade(archive: StlibArchive): boolean {
  return (
    (archive.chunks ?? []).length > 0 &&
    (archive.abiVersion ?? 1) !== STRUCPP_ABI_VERSION &&
    (archive.sources ?? []).length > 0
  );
}

/** 53-bit string hash (cyrb53); a cache key, not a security digest. */
function hash53(text: string, seed = 0): string {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}

function archiveKey(archive: StlibArchive): string {
  const m = archive.manifest;
  const sources = (archive.sources ?? [])
    .map((s) => `${s.fileName}\u0000${s.source}`)
    .join("\u0001");
  const meta = JSON.stringify([
    m.name,
    m.version,
    m.namespace,
    m.headers,
    m.headerVersions ?? {},
    archive.globalConstants ?? {},
    archive.abiVersion ?? 1,
  ]);
  return `${meta}:${hash53(sources)}:${hash53(sources, 1)}:${sources.length}`;
}

/**
 * Rebuild `archive` from its sources when its C++ was built for another
 * calling convention. `dependencies` are the archives it depends on, already
 * usable by this compiler. Returns the archive unchanged when it needs no
 * rebuild or has no sources; on a failed rebuild, returns it unchanged with
 * the errors.
 */
export function upgradeStlibArchive(
  archive: StlibArchive,
  dependencies: readonly StlibArchive[] = [],
): ArchiveUpgradeResult {
  if (!needsArchiveUpgrade(archive)) return { archive, errors: [] };
  const key = `${archiveKey(archive)}|${dependencies.map(archiveKey).join("|")}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const m = archive.manifest;
  const headers: HeaderRequirement[] = (m.headers ?? []).map((name) => {
    const version = m.headerVersions?.[name];
    return version === undefined ? { name } : { name, version };
  });
  let outcome: ArchiveUpgradeResult;
  try {
    const result = compileStlib(archive.sources ?? [], {
      name: m.name,
      version: m.version,
      namespace: m.namespace,
      headers,
      dependencies: [...dependencies],
      ...(archive.globalConstants
        ? { globalConstants: archive.globalConstants }
        : {}),
      ...(m.isBuiltin ? { builtin: true } : {}),
    });
    outcome =
      result.errors.length > 0
        ? { archive, errors: result.errors }
        : {
            archive: {
              ...result.archive,
              manifest: {
                ...result.archive.manifest,
                ...(m.displayName !== undefined
                  ? { displayName: m.displayName }
                  : {}),
                ...(m.description !== undefined
                  ? { description: m.description }
                  : {}),
              },
              dependencies: archive.dependencies,
            },
            errors: [],
          };
  } catch (e) {
    outcome = {
      archive,
      errors: [{ message: e instanceof Error ? e.message : String(e) }],
    };
  }
  cache.set(key, outcome);
  return outcome;
}

/**
 * `upgradeStlibArchive` over a set of archives: each archive's dependencies
 * are looked up by name in the set and rebuilt first. Archives that need no
 * rebuild, or whose rebuild fails, are returned as given. Order is kept.
 */
export function upgradeStlibArchives(
  archives: readonly StlibArchive[],
): StlibArchive[] {
  if (!archives.some(needsArchiveUpgrade)) return [...archives];
  const byName = new Map(
    archives.map((a) => [a.manifest.name.toLowerCase(), a]),
  );
  const done = new Map<StlibArchive, StlibArchive>();
  const visiting = new Set<StlibArchive>();
  const resolve = (archive: StlibArchive): StlibArchive => {
    const known = done.get(archive);
    if (known) return known;
    if (visiting.has(archive)) return archive;
    visiting.add(archive);
    const deps = (archive.dependencies ?? [])
      .map((d) => byName.get(d.name.toLowerCase()))
      .filter((d): d is StlibArchive => d !== undefined)
      .map(resolve);
    const upgraded = upgradeStlibArchive(archive, deps).archive;
    visiting.delete(archive);
    done.set(archive, upgraded);
    return upgraded;
  };
  return archives.map(resolve);
}
