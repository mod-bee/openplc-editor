/**
 * The C/C++ resource libraries of the enabled `.stlib` archives in the OpenPLC Simulator build. Each folder is an
 * Arduino library (`library.properties` beside `src/`), laid out in the firmware files under `libraries/<folder>/`;
 * the simulator compiles its sources to WebAssembly as arduino-cli compiles them for a board, and never links a
 * precompiled `.a`, which holds machine code for a microcontroller.
 */
import type { WasmCompileUnit } from '../../../../middleware/shared/ports/wasm-toolchain-types'

/** One file of a resource library folder; `encoding: 'base64'` marks a binary file such as a `.a`. */
export interface ResourceLibraryFile {
  path: string
  content: string
  encoding?: 'base64'
}

/** One resource library folder, with the name of the library (archive) that carries it. */
export interface ResourceLibrary {
  name: string
  library: string
  files: ResourceLibraryFile[]
}

/** Where the firmware bundle lays the resource library folders out. */
export const RESOURCE_LIBRARIES_DIR = 'libraries'

const SOURCE_DIR = 'src/'
const C_SOURCE = /\.c$/
const CXX_SOURCE = /\.(cpp|cc|cxx)$/
const PRECOMPILED_ARCHIVE = /\.a$/i
const PRECOMPILED_PROPERTY = /^[ \t]*precompiled[ \t]*=[ \t]*([^\s]*)[ \t\r]*$/m

const isSource = (path: string): boolean =>
  path.startsWith(SOURCE_DIR) && (C_SOURCE.test(path) || CXX_SOURCE.test(path))

/**
 * Why the simulator cannot build with `libraries`, or null when it can. A folder whose code is precompiled cannot
 * run in WebAssembly: one with `precompiled=true` (its `.a` holds code its sources do not), or one with
 * `precompiled=full` and no source to fall back on. A `.a` arduino-cli would not link is ignored.
 */
export function simulatorPrecompiledResourceError(libraries: readonly ResourceLibrary[]): string | null {
  for (const folder of libraries) {
    const archive = folder.files.find((file) => file.path.startsWith(SOURCE_DIR) && PRECOMPILED_ARCHIVE.test(file.path))
    if (archive === undefined) continue
    const properties = folder.files.find((file) => file.path === 'library.properties')
    const precompiled = properties ? (PRECOMPILED_PROPERTY.exec(properties.content)?.[1] ?? '') : ''
    const hasSources = folder.files.some((file) => isSource(file.path))
    if (precompiled === 'true' || (precompiled === 'full' && !hasSources)) {
      return (
        `The OpenPLC Simulator cannot use library "${folder.library}": its C/C++ library "${folder.name}" ships ` +
        `precompiled code (${archive.path}) built for a microcontroller, which cannot run in the simulator. ` +
        'Build for a board the library supports, or remove the library from the project.'
      )
    }
  }
  return null
}

/** The units and include flags of the resource library folders among `files`, the composed firmware files. */
export function simulatorResourceUnits(files: Readonly<Record<string, string>>): {
  units: WasmCompileUnit[]
  includeFlags: string[]
} {
  const units: WasmCompileUnit[] = []
  const folders = new Set<string>()
  const prefix = `${RESOURCE_LIBRARIES_DIR}/`
  for (const path of Object.keys(files).sort()) {
    if (!path.startsWith(prefix)) continue
    const rest = path.slice(prefix.length)
    const separator = rest.indexOf('/')
    if (separator <= 0) continue
    const inFolder = rest.slice(separator + 1)
    if (!inFolder.startsWith(SOURCE_DIR)) continue
    folders.add(rest.slice(0, separator))
    if (C_SOURCE.test(inFolder)) units.push({ source: path, language: 'c' })
    else if (CXX_SOURCE.test(inFolder)) units.push({ source: path, language: 'c++' })
  }
  const includeFlags = [...folders].sort().map((folder) => `-I${prefix}${folder}/src`)
  return { units, includeFlags }
}
