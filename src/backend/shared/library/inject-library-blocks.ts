// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) 2026 Autonomy®
/**
 * Graft library-supplied C/C++ and Python function blocks into a consumer
 * project's POU list, immediately before `preprocessPous` runs.
 *
 * This module lives in `backend/shared/` and is therefore byte-identical
 * between openplc-editor and openplc-web.  The graft used to exist only as a
 * private helper inside the editor's compiler adapter, which meant web never
 * performed it and library C/C++ blocks silently failed to compile there.
 * Nothing about it is platform-specific — only *reading* the archives is (IPC
 * on desktop, HTTP on web) — so the archives arrive as an argument and the
 * decision-making lives here, once.
 *
 * ## Why a graft rather than linking a compiled chunk
 *
 * Strucpp compiles ST/IL into the archive's `chunks`, and a consumer links
 * those directly — that is how ordinary IEC library blocks work, and they need
 * none of this.  C/C++ and Python blocks are different: strucpp deliberately
 * does not compile them.  It recovers their interface from the ST header every
 * such file carries, marks the manifest entry `implementation: 'cpp' |
 * 'python'`, emits no chunk, and ships the authored file verbatim in
 * `archive.sources`.
 *
 * The consumer therefore re-derives the native bridge at *its* build time,
 * with whatever transformation that editor version implements.  A library
 * published today keeps working when the C++/Python bridge changes, because
 * the transformation is applied live rather than frozen into the archive.
 * Were the lowered ST stored instead, every previously published library would
 * break on the next bridge change until rebuilt.
 *
 * ## Naming
 *
 * The synthesized POU takes the block's own name, unprefixed — the same name
 * the library tree offers and the same name `resolveFunctionBlockPins` looks
 * up.  There is exactly one name for a library block across the whole system;
 * an earlier `<library>__<block>` qualification here was a namespace nothing
 * else spoke, which left the graphical editors unable to resolve the block
 * they had just inserted.
 *
 * A block whose name collides with one of the project's own POUs is skipped,
 * matching the precedence the variables parser and the pin resolver already
 * apply: the project's definition wins.
 *
 * Symbol-level names inside the synthesized POU (the `<NAME>_VARS` struct, the
 * `<name>_setup` / `<name>_loop` functions) follow automatically, because
 * `generateCppSTCode`, `generateCBlocksHeader` and `generateCBlocksCode` all
 * derive their names from `pou.name`.
 */

import { parseHybridPouFromString } from '../../../frontend/utils/PLC/pou-text-parser'
import { compareSemver } from '../../../frontend/utils/semver'
import { readField } from '../../../frontend/utils/stlib-to-system-library'
import type { StlibArchiveDTO } from '../../../middleware/shared/ports/library-port'
import type { PLCPou, PLCProjectData } from '../../../middleware/shared/ports/types'
import type { TranspileLibraryType } from '../transpilers/st-transpiler/types'

/** One native block an archive ships, resolved to its authored source. */
type ResolvedNativeBlock = {
  libraryName: string
  blockName: string
  language: 'cpp' | 'python'
  /** The authored file, verbatim — ST header plus native body. */
  source: string
}

/**
 * The one archive of each library the project enables: the version it pins, or
 * the newest installed when that version is not (the library manager's rule,
 * `resolveVersion`). The pool holds every installed version of a library, and
 * two versions' blocks or types in one build collide.
 */
export function enabledArchives<A extends { manifest?: { name?: string; version?: string } }>(
  projectData: { libraries?: { name: string; version?: string }[] },
  archives: readonly A[],
): A[] {
  const out: A[] = []
  for (const ref of projectData.libraries ?? []) {
    let chosen: A | undefined
    for (const archive of archives) {
      if (archive?.manifest?.name !== ref.name) continue
      const version = archive.manifest.version ?? ''
      if (ref.version !== undefined && version === ref.version) {
        chosen = archive
        break
      }
      if (chosen === undefined || compareSemver(version, chosen.manifest?.version ?? '') > 0) chosen = archive
    }
    if (chosen !== undefined && !out.includes(chosen)) out.push(chosen)
  }
  return out
}

/**
 * The archive pool narrowed to one version per library: the project's choice
 * for each library it enables (`enabledArchives`), the newest of any other.
 */
export function archivesForProject<A extends { manifest?: { name?: string; version?: string } }>(
  projectData: { libraries?: { name: string; version?: string }[] },
  archives: readonly A[],
): A[] {
  const enabled = enabledArchives(projectData, archives)
  const enabledNames = new Set(enabled.map((archive) => archive.manifest?.name))
  const newest = new Map<string, A>()
  for (const archive of archives) {
    const name = archive?.manifest?.name
    if (!name || enabledNames.has(name)) continue
    const kept = newest.get(name)
    if (kept === undefined || compareSemver(archive.manifest?.version ?? '', kept.manifest?.version ?? '') > 0) {
      newest.set(name, archive)
    }
  }
  return archives.filter(
    (archive) => enabled.includes(archive) || newest.get(archive?.manifest?.name ?? '') === archive,
  )
}

/**
 * Every native block an *enabled* library ships, paired with its source.
 *
 * A manifest entry whose `sourceFile` is missing from `archive.sources` is
 * skipped here and reported by `findLibrariesMissingNativeSources`, so the
 * caller can fail the build naming the library rather than letting the compile
 * die later on an undefined type.
 */
function resolveNativeBlocks(
  projectData: PLCProjectData,
  archives: StlibArchiveDTO[],
): { blocks: ResolvedNativeBlock[]; librariesMissingSource: string[] } {
  const blocks: ResolvedNativeBlock[] = []
  const librariesMissingSource = new Set<string>()

  if (!projectData.libraries || projectData.libraries.length === 0) {
    return { blocks, librariesMissingSource: [] }
  }
  for (const archive of enabledArchives(projectData, archives)) {
    const libraryName = archive.manifest?.name
    if (!libraryName) continue

    const sourceByFile = new Map((archive.sources ?? []).map((s) => [s.fileName, s.source]))

    for (const entry of archive.manifest.functionBlocks ?? []) {
      if (!entry.implementation) continue
      const source = entry.sourceFile === undefined ? undefined : sourceByFile.get(entry.sourceFile)
      if (source === undefined || source.trim() === '') {
        librariesMissingSource.add(libraryName)
        continue
      }
      blocks.push({
        libraryName,
        blockName: entry.name,
        language: entry.implementation,
        source,
      })
    }
  }

  return { blocks, librariesMissingSource: [...librariesMissingSource] }
}

/**
 * Graft the native blocks of every *enabled* library into
 * `projectData.pous`.
 *
 * Returns the input unchanged (same reference) when the project enables no
 * libraries or none of them ship native blocks, so callers can apply this
 * unconditionally on every compile path without paying a clone.
 *
 * Only archives whose manifest name appears in `projectData.libraries`
 * contribute — an installed-but-not-enabled library must not leak its blocks
 * into the build.
 *
 * The authored file is parsed by `parseHybridPouFromString`, the same function
 * that reads a native POU off disk.  Interface, body and documentation are
 * therefore derived exactly as they are for a user-authored block: one parser,
 * one representation, nothing for the archive to hold stale.
 */
export function injectLibraryBlocks(projectData: PLCProjectData, archives: StlibArchiveDTO[]): PLCProjectData {
  const { blocks } = resolveNativeBlocks(projectData, archives)
  if (blocks.length === 0) return projectData

  // The project's own POUs win a name clash, so a library block that collides
  // with one is left out rather than shadowing it.
  const takenNames = new Set(projectData.pous.map((pou) => pou.name.toUpperCase()))

  const synthesized: PLCPou[] = []
  for (const block of blocks) {
    if (takenNames.has(block.blockName.toUpperCase())) continue
    let parsed: PLCPou
    try {
      parsed = parseHybridPouFromString(block.source, block.language, 'function-block')
    } catch {
      // A block whose header the parser rejects is skipped rather than
      // aborting the build: the consumer's compile then fails on the
      // undefined type, which names the block the user actually referenced.
      continue
    }
    takenNames.add(block.blockName.toUpperCase())
    synthesized.push({
      ...parsed,
      name: block.blockName,
      pouType: 'function-block',
    })
  }

  if (synthesized.length === 0) return projectData
  return { ...projectData, pous: [...projectData.pous, ...synthesized] }
}

/**
 * Every data-type name in scope for a compile: the project's own, plus those
 * the enabled libraries declare.
 *
 * The native bridge spells a pin's type from this set: strucpp declares a
 * POU member of a data type as `IEC_<NAME>`, while a function block instance
 * keeps its bare class name, and `mapUserTypeToIEC` tells them apart by
 * membership.
 *
 * A library's types are emitted into the consuming project exactly as its own
 * are, so they must be in the set too — built from the project alone, a pin
 * typed by a library got `strucpp::MB_SPACE *` against strucpp's own
 * `IEC_MB_SPACE`.
 */
export function projectAndLibraryTypeNames(
  // Only the two fields this reads, so it takes the port shape and the schema
  // shape alike — they differ on `configuration`/`configurations`, which is
  // nothing to do with type names.
  projectData: { dataTypes?: { name: string }[]; libraries?: { name: string; version?: string }[] },
  archives: readonly unknown[],
): string[] {
  const names = (projectData.dataTypes ?? []).map((dataType) => dataType.name)

  for (const archive of enabledArchives(projectData, archives as StlibArchiveDTO[])) {
    for (const type of archive.manifest.types ?? []) {
      names.push(type.name)
    }
  }
  return names
}

/**
 * The STRUCT types of the *enabled* libraries, each member's type as ST text.
 *
 * The ladder / FBD transpiler types a generic block's temporary from the wire it
 * drives or reads; a wire reaching into a library type (`DEV.limit.set.sp`, the
 * project's struct holding a library's) needs the library's members to resolve,
 * or the temporary is declared `ANY` and the program does not compile.
 */
export function libraryStructTypes(
  projectData: { libraries?: { name: string; version?: string }[] },
  archives: readonly unknown[],
): TranspileLibraryType[] {
  const out: TranspileLibraryType[] = []
  for (const archive of enabledArchives(projectData, archives as StlibArchiveDTO[])) {
    for (const type of archive.manifest.types ?? []) {
      if (type.kind !== 'struct' || !type.fields) continue
      out.push({
        name: type.name,
        fields: type.fields.flatMap((raw) => {
          const f = readField(raw)
          if (f === null) return []
          const type =
            f.elementTypeName !== undefined && f.dimensions !== undefined
              ? `ARRAY [${f.dimensions.join(', ')}] OF ${f.elementTypeName}`
              : f.type
          return [{ name: f.displayName ?? f.name, type }]
        }),
      })
    }
  }
  return out
}

/**
 * Names of enabled libraries that declare native blocks whose source is
 * missing from the archive.
 *
 * A `.stlib` may legitimately omit ST sources (published closed-source)
 * because strucpp already compiled those into `chunks`.  Native blocks have no
 * chunk — their source *is* the deliverable — so strucpp keeps them even under
 * `--no-source`.  An archive that lacks them is malformed or was truncated in
 * transit; callers surface this naming the library, rather than letting the
 * compile fail later with an undefined-type diagnostic that points nowhere
 * useful.
 */
export function findLibrariesMissingNativeSources(projectData: PLCProjectData, archives: StlibArchiveDTO[]): string[] {
  return resolveNativeBlocks(projectData, archives).librariesMissingSource
}
