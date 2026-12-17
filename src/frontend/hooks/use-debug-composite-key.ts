import { useCallback, useMemo } from 'react'

import { useOpenPLCStore } from '../store'
import { pouDebugKey, pouExternalNames } from '../utils/debug-pou-key'
import {
  canonicalCompositeKey,
  compositeKeyIndex,
  indexConstantsOf,
  resolveConstantIndexes,
} from '../utils/debug-variable-finder'

/**
 * Hook that returns a memoized function to build composite keys for debug variable lookups.
 * Handles both program POUs (simple `pouName:variableName` format) and function block POUs
 * (resolved to `programName:fbVariableName.variableName` using the selected FB instance context).
 * A name on one of the POU's VAR_EXTERNAL globals resolves to the canonical global key.
 *
 * Uses targeted Zustand selectors so it only re-renders when the active editor,
 * the current POU's type, or the selected FB instance changes — not on every
 * unrelated project or workspace mutation.
 */
export const useDebugCompositeKey = () => {
  const editorName = useOpenPLCStore(useCallback((s) => s.editor.meta.name, []))
  const pouType = useOpenPLCStore(
    useCallback((s) => s.project.data.pous.find((p) => p.name === s.editor.meta.name)?.pouType, []),
  )
  const pouVariables = useOpenPLCStore(
    useCallback((s) => s.project.data.pous.find((p) => p.name === s.editor.meta.name)?.interface?.variables, []),
  )
  const externals = useMemo(() => pouExternalNames(pouVariables ?? []), [pouVariables])
  // An array subscript naming a constant reads the element by number (see indexConstantsOf).
  const configurations = useOpenPLCStore(useCallback((s) => s.project.data.configurations, []))
  const globalVariableLists = useOpenPLCStore(useCallback((s) => s.project.data.globalVariableLists, []))
  const constants = useMemo(
    () => indexConstantsOf({ configurations, globalVariableLists }, pouVariables ?? []),
    [configurations, globalVariableLists, pouVariables],
  )
  // The debug tree's keys, so a name spelled in another case reads the same value (IEC names are
  // case-insensitive). Rebuilt only when a debug session builds its tree.
  const debugVariableIndexes = useOpenPLCStore(useCallback((s) => s.workspace.debugVariableIndexes, []))
  const keyIndex = useMemo(() => compositeKeyIndex(debugVariableIndexes.keys()), [debugVariableIndexes])
  const fbSelectedInstance = useOpenPLCStore(useCallback((s) => s.workspace.fbSelectedInstance, []))
  const fbDebugInstances = useOpenPLCStore(useCallback((s) => s.workspace.fbDebugInstances, []))

  const fbInstanceContext = useMemo(() => {
    if (pouType !== 'function-block') return null
    const fbTypeKey = editorName.toUpperCase()
    const selectedKey = fbSelectedInstance.get(fbTypeKey)
    if (!selectedKey) return null
    const instances = fbDebugInstances.get(fbTypeKey) || []
    return instances.find((inst) => inst.key === selectedKey) || null
  }, [pouType, editorName, fbSelectedInstance, fbDebugInstances])

  const getCompositeKey = useCallback(
    (variableName: string): string => {
      const scope = fbInstanceContext
        ? `${fbInstanceContext.programName}:${fbInstanceContext.fbVariableName}.`
        : `${editorName}:`
      const resolved = resolveConstantIndexes(variableName, constants)
      return canonicalCompositeKey(keyIndex, pouDebugKey(resolved, scope, externals))
    },
    [fbInstanceContext, editorName, externals, keyIndex, constants],
  )

  return getCompositeKey
}
