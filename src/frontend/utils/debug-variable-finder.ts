/**
 * Shared utilities for finding variables in a DebugVariableEntry[] list
 * (produced by debugMapToEntries from a debug-map.json).
 */

export { type DebugVariableEntry } from './debug-parser'

import type { PLCProjectData, PLCVariable } from '../../middleware/shared/ports/types'
import type { DebugVariableEntry } from './debug-parser'
import { parseIecInteger } from './PLC/enum-named-values'

export interface PLCInstanceMapping {
  /** Instance name (e.g., "INSTANCE0"). Appears at the root of every path
   *  emitted by STruC++ into debug-map.json. */
  name: string
  /** Program POU name being instantiated. */
  program: string
}

/**
 * Find the instance name for a program POU from the instances mapping.
 *
 * @param pouName - Name of the program POU
 * @param instances - Array of PLC instances from Resources
 * @returns The instance name or null if not found
 */
export function findInstanceName(pouName: string, instances: PLCInstanceMapping[]): string | null {
  const instance = instances.find((inst) => inst.program.toUpperCase() === pouName.toUpperCase())
  return instance ? instance.name : null
}

/**
 * Check if a path part is an array index (e.g., "[0]", "[1]", etc.)
 */
const isArrayIndex = (part: string): boolean => {
  return /^\[\d+\]$/.test(part)
}

/**
 * Build the debug path for a variable, matching the convention STruC++
 * emits into debug-map.json:
 *
 *   Simple program variable:  INSTANCE0.VAR_NAME
 *   FB field:                 INSTANCE0.FB_INSTANCE.FIELD
 *   Nested FB field:          INSTANCE0.FB1.FB2.VAR_NAME
 *   Struct field:             INSTANCE0.STRUCT.FIELD
 *   Array element:            INSTANCE0.ARR[5]
 *   Array of FBs field:       INSTANCE0.FB_ARR[0].FIELD
 *
 * Paths are uppercased end-to-end; callers must pass identifiers in whichever
 * case they have them.
 *
 * @param instanceName - Instance name from Resources (e.g., "INSTANCE0")
 * @param variablePath - Variable path (e.g., "BLINK", "FB.Q", "ARR.[0].ET")
 * @param isArrayElement - True when resolving a specific array element
 * @param arrayIndex - IEC-indexed array element (respecting the bounds' lower)
 */
export function buildDebugPath(
  instanceName: string,
  variablePath: string,
  options: {
    /** Kept for compatibility with the old signature; STruC++'s path format
     *  doesn't distinguish struct vs. FB-field — both are `.FIELD`. */
    isStructureField?: boolean
    isArrayElement?: boolean
    arrayIndex?: number
  } = {},
): string {
  const { isArrayElement = false, arrayIndex = 0 } = options

  const pathParts = variablePath.split('.')
  let debugPath = instanceName.toUpperCase()

  if (isArrayElement && pathParts.length === 1) {
    debugPath += `.${pathParts[0].toUpperCase()}[${arrayIndex}]`
    return debugPath
  }

  for (const part of pathParts) {
    if (isArrayIndex(part)) {
      debugPath += part
    } else {
      debugPath += `.${part.toUpperCase()}`
    }
  }

  return debugPath
}

/**
 * Build the debug path for a global variable. STruC++ emits CONFIGURATION
 * VAR_GLOBALs into debug-map.json under their bare (unprefixed) uppercase name,
 * so a VAR_EXTERNAL reference resolves to the same address from every program.
 */
export function buildGlobalDebugPath(variablePath: string): string {
  return variablePath.toUpperCase()
}

/**
 * The configuration name STruC++ emits for the generated CONFIGURATION/RESOURCE
 * (hardcoded in parse-resource-configuration-to-string.ts). Used only to label
 * global (VAR_EXTERNAL) watches in the debugger so they read as `Config0.<name>`.
 */
export const GLOBAL_CONFIG_NAME = 'Config0'

/**
 * Canonical composite key for a global referenced through VAR_EXTERNAL. It is
 * deliberately independent of the referencing POU or FB instance, so every
 * reference to the same global — a program body, any function block, any depth
 * of nesting — dedups to a single debugger watch that displays as
 * `Config0.<name>`. The value still resolves via buildGlobalDebugPath (the bare
 * uppercase name in debug-map.json); this only governs identity/display.
 */
export function buildGlobalCompositeKey(variableName: string): string {
  return `${GLOBAL_CONFIG_NAME}:${variableName}`
}

/**
 * The debug tree's composite keys by their upper-case form. IEC 61131-3 identifiers are case-insensitive,
 * and the two sides spell them differently: the tree takes a library block's member names from the
 * compiled library, which keeps them upper case (`Config0:sysMode.ISAUTO`), while a diagram keeps what the
 * user typed (`sysMode.IsAuto`). {@link canonicalCompositeKey} maps the second to the first.
 */
export function compositeKeyIndex(keys: Iterable<string>): Map<string, string> {
  const index = new Map<string, string>()
  for (const key of keys) {
    const upper = key.toUpperCase()
    if (!index.has(upper)) index.set(upper, key)
  }
  return index
}

/** `key` as the debug tree spells it (case-insensitively, see {@link compositeKeyIndex}); itself when absent. */
export function canonicalCompositeKey(index: ReadonlyMap<string, string>, key: string): string {
  return index.get(key.toUpperCase()) ?? key
}

/** A POU's VAR_EXTERNAL names, upper case → as declared (see `buildReferenceCompositeKey`). */
export function externalNamesOf(variables: readonly { name: string; class?: string }[]): Map<string, string> {
  const externals = new Map<string, string>()
  for (const v of variables) {
    if (v.class === 'external') externals.set(v.name.toUpperCase(), v.name)
  }
  return externals
}

/**
 * An integer constant's value from its initial value: an IEC integer literal (6.3.3), optionally typed
 * (`INT#2`, `UINT#16#0A`). Undefined for anything else, an expression included.
 */
function constantIntegerValue(initialValue: string | null | undefined): number | undefined {
  const text = (initialValue ?? '').trim()
  const typed = /^[A-Za-z_][A-Za-z0-9_]*#(.+)$/.exec(text)
  const literal = typed && !/^(2|8|16)$/.test(text.slice(0, text.indexOf('#'))) ? typed[1] : text
  const value = parseIecInteger(literal)
  return value !== undefined && value >= BigInt(Number.MIN_SAFE_INTEGER) && value <= BigInt(Number.MAX_SAFE_INTEGER)
    ? Number(value)
    : undefined
}

/**
 * The integer constants an array index may name in a POU, upper case → value: the configuration's and the
 * global variable lists' `VAR_GLOBAL CONSTANT`s (reached through `VAR_EXTERNAL CONSTANT`), then the POU's
 * own `VAR CONSTANT`s, which hide a global of the same name. IEC 61131-3 allows a constant as an array
 * subscript; the debug tree only knows the elements by number (`IO.dout[2].q`), so a diagram's
 * `IO.dout[DO_FAULT_LAMP].q` reads through {@link resolveConstantIndexes}.
 */
export function indexConstantsOf(
  project: Partial<Pick<PLCProjectData, 'configurations' | 'globalVariableLists'>>,
  pouVariables: readonly PLCVariable[],
): Map<string, number> {
  const constants = new Map<string, number>()
  const add = (variable: PLCVariable) => {
    const value = constantIntegerValue(variable.initialValue)
    if (value !== undefined) constants.set(variable.name.toUpperCase(), value)
  }
  for (const v of project.configurations?.resource?.globalVariables ?? []) if (v.flag === 'constant') add(v)
  for (const list of project.globalVariableLists ?? []) {
    const listConstant = /\bCONSTANT\b/i.test(list.qualifier ?? '')
    for (const v of list.variables) if (listConstant || v.flag === 'constant') add(v)
  }
  for (const v of pouVariables) if (v.flag === 'constant' && v.class !== 'external') add(v)
  return constants
}

/**
 * `variableName` with each array subscript that names an integer constant replaced by its value:
 * `IO.dout[DO_FAULT_LAMP].q` → `IO.dout[2].q`, `grid[ROW, 1]` → `grid[3,1]`, written as the debug tree keys
 * an element (`[i,j]`, no spaces). A subscript that is a variable or an expression is left as written,
 * since only a running PLC knows its value.
 */
export function resolveConstantIndexes(variableName: string, constants: ReadonlyMap<string, number>): string {
  if (!variableName.includes('[')) return variableName
  return variableName.replace(/\[([^\]]*)\]/g, (whole, inner: string) => {
    const parts = inner.split(',').map((part) => part.trim())
    const resolved = parts.map((part) => {
      if (/^[+-]?\d+$/.test(part)) return part
      const value = constants.get(part.toUpperCase())
      return value === undefined ? undefined : String(value)
    })
    return resolved.every((part) => part !== undefined) ? `[${resolved.join(',')}]` : whole
  })
}

/**
 * The composite key of a name as a POU's body writes it (`SPEED`, `IO.aiImg[1].v`, a block instance
 * `pumps[1]`). When its root is one of the POU's VAR_EXTERNALs it is the shared global, keyed
 * `Config0:<declared name>` + the rest, as the debug tree keys it (in a program or a function block,
 * whatever instance is selected); otherwise it is the POU's own: `localPrefix` + the name. The poller
 * and the diagrams both resolve through here, so a value is polled and shown under one key.
 */
export function buildReferenceCompositeKey(
  externals: ReadonlyMap<string, string>,
  localPrefix: string,
  variableName: string,
): string {
  const root = referenceRoot(variableName)
  const declared = externals.get(root.toUpperCase())
  if (declared !== undefined) return `${buildGlobalCompositeKey(declared)}${variableName.slice(root.length)}`
  return `${localPrefix}${variableName}`
}

/** Whether a name as a POU's body writes it refers to one of the POU's VAR_EXTERNALs. */
export function isExternalReference(externals: ReadonlyMap<string, string>, variableName: string): boolean {
  return externals.has(referenceRoot(variableName).toUpperCase())
}

/** The variable a reference starts with: `IO` of `IO.aiImg[1].v`, `pumps` of `pumps[1]`. */
function referenceRoot(variableName: string): string {
  return variableName.split(/[.[]/, 1)[0] ?? ''
}

/**
 * The single path rule for a program variable: a shared global (VAR_EXTERNAL →
 * CONFIGURATION VAR_GLOBAL) addresses by its bare name; everything else is
 * instance-prefixed. Both the tree traversal and the base-path shim resolve
 * through here so the "is this a global?" decision (and thus the address) can't
 * drift between them. OPC-UA reaches the same two primitives but derives
 * global-ness from its own node model (pouName GVL/CONFIG), not variable class.
 */
export function buildVariableDebugPath(isGlobal: boolean, instanceName: string, variableName: string): string {
  return isGlobal ? buildGlobalDebugPath(variableName) : buildDebugPath(instanceName, variableName)
}

interface DebugVariableIndex {
  length: number
  byPath: Map<string, DebugVariableEntry>
}

/** Uppercased path → first entry with that path, per entry list; rebuilt when the list's length changes. */
const debugVariableIndexes = new WeakMap<DebugVariableEntry[], DebugVariableIndex>()

function indexDebugVariables(debugVariables: DebugVariableEntry[]): Map<string, DebugVariableEntry> {
  const cached = debugVariableIndexes.get(debugVariables)
  if (cached && cached.length === debugVariables.length) return cached.byPath
  const byPath = new Map<string, DebugVariableEntry>()
  for (const entry of debugVariables) {
    const key = entry.name.toUpperCase()
    if (!byPath.has(key)) byPath.set(key, entry)
  }
  debugVariableIndexes.set(debugVariables, { length: debugVariables.length, byPath })
  return byPath
}

/**
 * Find a debug variable by its expected path (case-insensitive). The first call on a list indexes it,
 * so a walk over every leaf costs one pass over the list.
 *
 * @param debugVariables - Parsed debug variables from debug.c
 * @param expectedPath - The expected debug path
 * @returns The matching debug variable or null
 */
export function findDebugVariable(
  debugVariables: DebugVariableEntry[],
  expectedPath: string,
): DebugVariableEntry | null {
  return indexDebugVariables(debugVariables).get(expectedPath.toUpperCase()) ?? null
}

/**
 * Lookup result for variable-finding helpers. The `usedStructureStyle` field
 * is kept for API compatibility (always false — STruC++ uses a single path
 * convention for both struct and FB fields).
 */
export interface DebugVariableFallbackResult {
  match: DebugVariableEntry | null
  matchedPath: string
  usedStructureStyle: boolean
}

/**
 * Find a debug variable by instance + variable path.
 * STruC++ uses a single path format (no .value./struct vs FB distinction),
 * so there's no longer a need for multi-strategy fallback.
 */
export function findDebugVariableWithFallback(
  debugVariables: DebugVariableEntry[],
  instanceName: string,
  fieldPath: string,
): DebugVariableFallbackResult {
  const path = buildDebugPath(instanceName, fieldPath)
  const match = findDebugVariable(debugVariables, path)
  return { match, matchedPath: path, usedStructureStyle: false }
}

/** Convenience: just the index, null when not found. */
export function findVariableIndexWithFallback(
  instanceName: string,
  fieldPath: string,
  debugVariables: DebugVariableEntry[],
): number | null {
  const result = findDebugVariableWithFallback(debugVariables, instanceName, fieldPath)
  return result.match ? result.match.index : null
}

/** Append a child field to a base path (used during tree traversal). */
export function findDebugVariableForField(
  debugVariables: DebugVariableEntry[],
  basePath: string,
  fieldName: string,
): DebugVariableFallbackResult {
  const path = `${basePath}.${fieldName.toUpperCase()}`
  const match = findDebugVariable(debugVariables, path)
  return { match, matchedPath: path, usedStructureStyle: false }
}

/** Map lookup by instance + variable path. */
export function getIndexFromMapWithFallback(
  indexMap: Map<string, number>,
  instanceName: string,
  fieldPath: string,
): number | undefined {
  return indexMap.get(buildDebugPath(instanceName, fieldPath))
}

/** Map lookup by base path + child field. */
export function getFieldIndexFromMapWithFallback(
  indexMap: Map<string, number>,
  basePath: string,
  fieldName: string,
): number | undefined {
  return indexMap.get(`${basePath}.${fieldName.toUpperCase()}`)
}

/**
 * Find the index for a program/FB variable.
 *
 * @param instanceName - The instance name from Resources
 * @param variablePath - The variable path (e.g., "MOTOR_SPEED" or "TIMER0.Q")
 * @param debugVariables - Parsed debug variables
 * @param options - Options for structure fields and array elements
 * @returns The index or null if not found
 */
export function findVariableIndex(
  instanceName: string,
  variablePath: string,
  debugVariables: DebugVariableEntry[],
  options: {
    isStructureField?: boolean
    isArrayElement?: boolean
    arrayIndex?: number
  } = {},
): number | null {
  const debugPath = buildDebugPath(instanceName, variablePath, options)
  const match = findDebugVariable(debugVariables, debugPath)
  return match ? match.index : null
}

/**
 * Find the index for a global variable.
 *
 * @param variablePath - The global variable path
 * @param debugVariables - Parsed debug variables
 * @returns The index or null if not found
 */
export function findGlobalVariableIndex(variablePath: string, debugVariables: DebugVariableEntry[]): number | null {
  const debugPath = buildGlobalDebugPath(variablePath)
  const match = findDebugVariable(debugVariables, debugPath)
  return match ? match.index : null
}

/**
 * Build the base debug path prefix for an instance.
 * Returns the uppercased instance name — matches STruC++'s path convention.
 */
export function buildDebugPathPrefix(instanceName: string): string {
  return instanceName.toUpperCase()
}

/**
 * Append a child name to an existing debug path.
 * Handles the uppercase conversion automatically.
 *
 * @param basePath - The existing debug path (e.g., "RES0__INSTANCE0.FB_NAME")
 * @param childName - The child variable/field name to append
 * @returns The extended path (e.g., "RES0__INSTANCE0.FB_NAME.CHILD_NAME")
 */
export function appendToDebugPath(basePath: string, childName: string): string {
  return `${basePath}.${childName.toUpperCase()}`
}
