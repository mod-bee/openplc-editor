import * as Popover from '@radix-ui/react-popover'
import { EMPTY_NAME_PLACEHOLDER, LADDER_TYPOGRAPHY } from '@root/middleware/shared/utils/ladder-layout'
import { useNodesData } from '@xyflow/react'
import { memo, useEffect, useMemo, useRef, useState } from 'react'

import { PLCVariable } from '../../../../../middleware/shared/ports'
import { useDebugger } from '../../../../../middleware/shared/providers'
import { useDebugCompositeKey } from '../../../../hooks/use-debug-composite-key'
import { useDebugDisplayOptions } from '../../../../hooks/use-debug-display-options'
import { useDebugValue, useDebugVariableType, useIsDebuggerVisible } from '../../../../hooks/use-debug-value'
import { REVEAL_HIGHLIGHT, useRevealHighlight } from '../../../../hooks/use-reveal-highlight'
import { forceDebugVariable, releaseDebugVariable } from '../../../../services/debug-force-variable'
import { resolveScopeExpressionType } from '../../../../services/graphical-scope'
import { useOpenPLCStore, useOpenPLCStoreApi } from '../../../../store'
import { RungLadderState } from '../../../../store/slices/ladder'
import { cn } from '../../../../utils/cn'
import { blockPinVariableName } from '../../../../utils/debug-pin-values'
import { canForceDebugLeaf } from '../../../../utils/inout-force'
import { getLiteralType } from '../../../../utils/keywords'
import { isForcedValueHigh } from '../../../../utils/variable-sizes'
import { useBoundPou } from '../../../_features/[workspace]/editor/graphical/active-context'
import { ForceValueDialog } from '../../../_molecules/force-value-dialog'
import { DebugInOutNote } from '../../debug-inout-note'
import { DebugValueBadge } from '../debug-value-badge'
import { DebugWatchMenuItem } from '../debug-watch-menu-item'
import { XrefMenuItems } from '../xref-menu-items'
import { VariablesBlockAutoComplete } from './autocomplete'
import { CustomHandle, ladderHandleStyle } from './handle'
import { LadderNameField } from './ladder-text'
import { LADDER_ERROR_COLOUR, LADDER_FORCED_COLOURS, useLadderNodeView } from './rung-view'
import { getLadderPouVariablesRungNodeAndEdges, validateVariableType } from './utils'
import { DEFAULT_VARIABLE_HEIGHT, DEFAULT_VARIABLE_WIDTH } from './utils/constants'
import { BlockNodeData, BlockVariant, LadderBlockConnectedVariables, VariableNode, VariableProps } from './utils/types'
import { LadderPinVariableVisual } from './variable-visual'

const VariableElement = (block: VariableProps) => {
  const store = useOpenPLCStoreApi()
  const { id, data, width, height } = block
  const pouName = useBoundPou()
  const pous = useOpenPLCStore((state) => state.project.data.pous)
  const updateNode = useOpenPLCStore((state) => state.ladderFlowActions.updateNode)
  const relayoutRung = useOpenPLCStore((state) => state.ladderFlowActions.relayoutRung)
  const debugger_ = useDebugger()
  const isDebuggerVisible = useIsDebuggerVisible()
  const getCompositeKey = useDebugCompositeKey()
  const compositeKey = getCompositeKey(data.variable.name)
  // The type of a member or element, which the POU does not declare by that name (see useDebugVariableType).
  const treeType = useDebugVariableType(compositeKey)
  // The block pin this element is attached to, read when the element itself names no variable: an empty
  // pin, a literal or a constant shows the value the block holds at that pin (see blockPinVariableName).
  // The block is in this element's own rung: read it from the rung's diagram, which changes only with the rung
  // (all the project's flows change with any edit anywhere, and a large POU holds a thousand of these).
  const blockNode = useNodesData(data.block?.id ?? '')
  const { blockInputs } = useDebugDisplayOptions()
  const pinVariableName = useMemo(() => {
    const handleId = data.block?.handleId
    if (!blockNode || !handleId) return undefined
    return blockPinVariableName(
      blockNode.data as Parameters<typeof blockPinVariableName>[0],
      handleId,
      data.variant === 'output' ? 'output' : 'input',
    )
  }, [blockNode, data.block?.handleId, data.variant])

  const autocompleteRef = useRef<
    HTMLDivElement & {
      focus: () => void
      isFocused: boolean
      selectedVariable: { positionInArray: number; variableName: string }
      triggerSubmit?: () => void
    }
  >(null)

  const [openAutocomplete, setOpenAutocomplete] = useState<boolean>(false)
  const [keyPressedAtTextarea, setKeyPressedAtTextarea] = useState<string>('')
  const [isContextMenuOpen, setIsContextMenuOpen] = useState<boolean>(false)
  const [contextMenuPosition, setContextMenuPosition] = useState<{ x: number; y: number } | null>(null)
  const [forceValueModalOpen, setForceValueModalOpen] = useState<boolean>(false)

  const [variableValue, setVariableValue] = useState(data.variable.name)
  const [editing, setEditing] = useState<boolean>(false)
  const { palette } = useLadderNodeView(id)
  const placeholder = `(*${data.block.variableType.type.value}*)`
  const [inputError, setInputError] = useState<boolean>(false)
  const [isAVariable, setIsAVariable] = useState<boolean>(false)
  // What this element reads, forces and watches online: its own variable, or, when it names none (an empty
  // pin, a constant, a literal), the pin it sits on (`motor.Start`), which the block keeps in its instance.
  const debugKey = isAVariable ? compositeKey : pinVariableName ? getCompositeKey(pinVariableName) : undefined
  const { isForced, forcedValue: forcedBoolValue, debugIndex, value: debugValue } = useDebugValue(debugKey ?? '')
  const debugNode = useOpenPLCStore((state) => (debugKey ? state.workspace.debugVariableTree.get(debugKey) : undefined))

  const updateRelatedNode = (rung: RungLadderState, variableNode: VariableNode, variable: PLCVariable) => {
    const relatedBlock = rung.nodes.find((node) => node.id === variableNode.data.block.id)
    if (!relatedBlock) {
      setInputError(true)
      return
    }

    const existing = Array.isArray((relatedBlock.data as BlockNodeData<BlockVariant>).connectedVariables)
      ? (relatedBlock.data as BlockNodeData<BlockVariant>).connectedVariables
      : []
    const connectedVariables: LadderBlockConnectedVariables = [
      ...existing.filter(
        (v) => v.type !== variableNode.data.variant || v.handleId !== variableNode.data.block.handleId,
      ),
      {
        handleId: variableNode.data.block.handleId,
        handleTableId: (relatedBlock.data as BlockNodeData<BlockVariant>).variant.variables.find(
          (v) => v.name === variableNode.data.block.handleId,
        )?.id,
        type: variableNode.data.variant,
        variable,
      },
    ]

    updateNode({
      editorName: pouName,
      rungId: rung.id,
      nodeId: relatedBlock.id,
      node: {
        ...relatedBlock,
        data: {
          ...relatedBlock.data,
          connectedVariables,
        },
      },
    })
  }

  /**
   * useEffect to sync variableValue with data.variable.name when it changes externally
   * (e.g., from variable rename propagation or autocomplete selection).
   * Only sync when autocomplete is closed to avoid overwriting user input while typing.
   * Note: openAutocomplete is intentionally NOT in the dependency array to prevent a race
   * condition where closing the autocomplete (before blur) would restore the old node value,
   * overwriting the user's cleared input.
   */
  useEffect(() => {
    const name = data.variable?.name ?? ''
    if (!openAutocomplete && name !== '') {
      setVariableValue(name)
    }
  }, [data.variable?.name])

  /**
   * Validate the variable node against the block pin's expected type via the
   * STruC++ LSP. The pin type may be a generic (ANY_NUM, …) and the typed
   * value may be an instance member or struct/array access the local
   * interface list can't resolve. `isAVariable` (yellow) means "not a known
   * symbol"; `inputError` (red) means "known but type-incompatible".
   */
  useEffect(() => {
    const name = data.variable?.name?.trim() ?? ''
    if (!name) {
      setIsAVariable(false)
      setInputError(false)
      return
    }
    let cancelled = false
    void resolveScopeExpressionType(pouName, name).then((res) => {
      if (cancelled) return
      // Leave the current state untouched while the LSP is still warming so
      // we never flash a false error/warning during boot.
      if (res.status === 'unavailable') return
      if (res.status === 'unknown') {
        setIsAVariable(false)
        setInputError(false)
        return
      }
      setIsAVariable(true)
      setInputError(!validateVariableType(res.type, data.block.variableType).isValid)
    })
    return () => {
      cancelled = true
    }
  }, [pous, pouName, data.variable?.name, data.block.variableType.type.value])

  /**
   * Handle with the variable input onBlur event
   */
  const handleSubmitVariableValueOnTextareaBlur = (currentValue?: string) => {
    const variableNameToSubmit = currentValue ?? variableValue

    const { project, ladderFlows } = store.getState()
    const { pou, rung, node } = getLadderPouVariablesRungNodeAndEdges(pouName, project.data.pous, ladderFlows, {
      nodeId: id,
    })
    if (!pou || !rung || !node) return
    const variableNode = node as VariableNode

    // Allow clearing a variable from a block handle by submitting an empty name.
    // This resets the variable node so a branch (contacts/coils) can be placed instead.
    if (!variableNameToSubmit.trim()) {
      const emptyVariable = { id: '', name: '' }
      setVariableValue('')
      setIsAVariable(false)
      setInputError(false)
      updateNode({
        editorName: pouName,
        rungId: rung.id,
        nodeId: variableNode.id,
        node: {
          ...variableNode,
          data: {
            ...variableNode.data,
            variable: emptyVariable,
          },
        },
      })
      updateRelatedNode(rung, variableNode, emptyVariable as PLCVariable)
      relayoutRung({ editorName: pouName, rungId: rung.id })
      return
    }

    // For variable nodes (block pins), allow all types including derived (user-defined types)
    // Don't use getVariableByName here as it filters out derived types
    let variable: PLCVariable | { name: string } | undefined = (pou.interface?.variables ?? []).find(
      (v) => v.name.toLowerCase() === variableNameToSubmit.toLowerCase(),
    )
    const literalTypes = getLiteralType(variableNameToSubmit)
    if (variable) {
      setIsAVariable(true)
      setInputError(false)
    } else if (literalTypes) {
      setIsAVariable(false)
      const mismatchType = !literalTypes.includes(data.block.variableType.type.value)
      setInputError(mismatchType)
      variable = { name: variableNameToSubmit }
    } else {
      setIsAVariable(true)
      setInputError(true)
      variable = { name: variableNameToSubmit }
    }

    updateNode({
      editorName: pouName,
      rungId: rung.id,
      nodeId: variableNode.id,
      node: {
        ...variableNode,
        data: {
          ...variableNode.data,
          variable: variable,
        },
      },
    })

    updateRelatedNode(rung, variableNode, variable as PLCVariable)
    // The block leaves room for its elements' names: a new name may stretch the wire (ladder-layout's layout.ts).
    relayoutRung({ editorName: pouName, rungId: rung.id })
  }

  const onChangeHandler = () => {
    if (!openAutocomplete) {
      setOpenAutocomplete(true)
    }
  }

  const getVariableType = (): string | undefined => {
    if (!data.variable || !data.variable.name) return undefined
    const pou = pous.find((pou) => pou.name === pouName)
    if (!pou) return undefined
    const variable = (pou.interface?.variables ?? []).find(
      (v) => v.name.toLowerCase() === data.variable.name.toLowerCase(),
    )
    return variable?.type.value ?? treeType
  }

  /** The type of what `debugKey` names: the element's variable, or the pin's declared type. */
  const debugType = (): string | undefined => (isAVariable ? getVariableType() : data.block.variableType.type.value)

  const handleForceTrue = async (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setIsContextMenuOpen(false)
    if (debugKey) await forceDebugVariable(store, debugger_, debugKey, debugIndex, new Uint8Array([1]), true)
  }

  const handleForceFalse = async (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setIsContextMenuOpen(false)
    if (debugKey) await forceDebugVariable(store, debugger_, debugKey, debugIndex, new Uint8Array([0]), false)
  }

  const handleReleaseForce = async (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setIsContextMenuOpen(false)
    if (debugKey) await releaseDebugVariable(store, debugger_, debugKey, debugIndex)
  }

  const handleForceValueOpen = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setIsContextMenuOpen(false)
    setForceValueModalOpen(true)
  }

  const handleClick = (e: React.MouseEvent) => {
    if (!isDebuggerVisible || !debugKey) return
    e.preventDefault()
    e.stopPropagation()
    setContextMenuPosition({ x: e.clientX, y: e.clientY })
    setIsContextMenuOpen(true)
  }

  // Right-click, offline and online: the element's menu (Find references; online Force and Watch too).
  const xrefExpression = data.variable.name?.trim() ? data.variable.name : pinVariableName
  const handleContextMenu = (e: React.MouseEvent) => {
    if (!xrefExpression) return
    e.preventDefault()
    e.stopPropagation()
    setContextMenuPosition({ x: e.clientX, y: e.clientY })
    setIsContextMenuOpen(true)
  }

  // Go to (a search hit, a cross reference) landed here; the block marks the pin too.
  const { revealed, pulsing: revealPulsing } = useRevealHighlight(id)

  const variableType = getVariableType()
  const isBoolVariable = debugType()?.toUpperCase() === 'BOOL'

  const nameFill = (() => {
    if (isForced) return forcedBoolValue ? LADDER_FORCED_COLOURS.high : LADDER_FORCED_COLOURS.low
    if (inputError) return LADDER_ERROR_COLOUR
    return isAVariable ? palette.text : palette.literal
  })()

  return (
    <>
      <div
        className={cn('relative', revealed && REVEAL_HIGHLIGHT, revealed && revealPulsing && 'animate-pulse')}
        style={{ width: width ?? DEFAULT_VARIABLE_WIDTH, height: height ?? DEFAULT_VARIABLE_HEIGHT }}
        onClick={isDebuggerVisible ? handleClick : undefined}
        onContextMenu={handleContextMenu}
      >
        <LadderPinVariableVisual
          nodeId={id}
          side={data.variant}
          variableName={data.variable.name}
          placeholder={EMPTY_NAME_PLACEHOLDER}
          width={width ?? DEFAULT_VARIABLE_WIDTH}
          badge={(() => {
            if (!isDebuggerVisible) return undefined
            // An empty element shows its pin's value; an input pin's only when the project shows block inputs.
            const badgeKey = isAVariable
              ? compositeKey
              : pinVariableName && (data.variant === 'output' || blockInputs)
                ? getCompositeKey(pinVariableName)
                : undefined
            return badgeKey ? (
              <DebugValueBadge
                compositeKey={badgeKey}
                variableType={isAVariable ? variableType : data.block.variableType.type.value}
                position={data.variant === 'output' ? 'right' : 'left'}
              />
            ) : undefined
          })()}
          nameSlot={(label) => (
            <LadderNameField
              label={label}
              text={data.variable.name}
              testId={`ld-name-${id}`}
              palette={palette}
              fill={nameFill}
              hint={placeholder}
              placeholderOnHover
              fontWeight={isForced ? LADDER_TYPOGRAPHY.semiboldWeight : undefined}
              editable={!isDebuggerVisible}
              editing={editing}
              onEditingChange={setEditing}
              value={variableValue}
              onValueChange={(value) => {
                setVariableValue(value)
                if (editing) onChangeHandler()
              }}
              onCommit={handleSubmitVariableValueOnTextareaBlur}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Tab') e.preventDefault()
                if (e.key === 'Enter' && openAutocomplete) {
                  e.preventDefault()
                  autocompleteRef.current?.triggerSubmit?.()
                  return true
                }
                setKeyPressedAtTextarea(e.key)
                return false
              }}
              onKeyUp={() => setKeyPressedAtTextarea('')}
            >
              {openAutocomplete ? (
                <VariablesBlockAutoComplete
                  ref={autocompleteRef}
                  block={block}
                  blockType={'variable'}
                  valueToSearch={variableValue}
                  isOpen={openAutocomplete}
                  setIsOpen={(value) => setOpenAutocomplete(value)}
                  keyPressed={keyPressedAtTextarea}
                />
              ) : undefined}
            </LadderNameField>
          )}
        />

        {contextMenuPosition && (
          <Popover.Root open={isContextMenuOpen} onOpenChange={setIsContextMenuOpen}>
            <Popover.Portal>
              <Popover.Content
                align='start'
                side='bottom'
                sideOffset={5}
                className={cn(
                  'box z-[100] flex h-fit w-fit min-w-32 flex-col rounded-lg text-xs',
                  'focus:outline-none focus-visible:outline-none',
                  'bg-white text-neutral-1000 dark:bg-neutral-950 dark:text-neutral-300',
                )}
                style={{
                  position: 'fixed',
                  left: `${contextMenuPosition.x}px`,
                  top: `${contextMenuPosition.y}px`,
                }}
                onOpenAutoFocus={(e) => e.preventDefault()}
              >
                {isDebuggerVisible && (
                  <>
                    <DebugInOutNote debugIndex={debugIndex} />
                    {canForceDebugLeaf(debugIndex) && (
                      <>
                        {isBoolVariable ? (
                          <>
                            <div
                              className='flex w-full cursor-pointer items-center gap-2 rounded-t-lg px-2 py-1 hover:bg-neutral-100 dark:hover:bg-neutral-900'
                              onClick={(e) => void handleForceTrue(e)}
                            >
                              <p>Force True</p>
                            </div>
                            <div
                              className='flex w-full cursor-pointer items-center gap-2 px-2 py-1 hover:bg-neutral-100 dark:hover:bg-neutral-900'
                              onClick={(e) => void handleForceFalse(e)}
                            >
                              <p>Force False</p>
                            </div>
                            {isForced && (
                              <div
                                className='flex w-full cursor-pointer items-center gap-2 rounded-b-lg px-2 py-1 hover:bg-neutral-100 dark:hover:bg-neutral-900'
                                onClick={(e) => void handleReleaseForce(e)}
                              >
                                <p>Release Force</p>
                              </div>
                            )}
                          </>
                        ) : (
                          <>
                            <div
                              className='flex w-full cursor-pointer items-center gap-2 rounded-t-lg px-2 py-1 hover:bg-neutral-100 dark:hover:bg-neutral-900'
                              onClick={handleForceValueOpen}
                            >
                              <p>Force value...</p>
                            </div>
                            {isForced && (
                              <div
                                className='flex w-full cursor-pointer items-center gap-2 rounded-b-lg px-2 py-1 hover:bg-neutral-100 dark:hover:bg-neutral-900'
                                onClick={(e) => void handleReleaseForce(e)}
                              >
                                <p>Release Force</p>
                              </div>
                            )}
                          </>
                        )}
                      </>
                    )}
                    <DebugWatchMenuItem
                      compositeKey={debugKey}
                      onDone={() => setIsContextMenuOpen(false)}
                      first={!canForceDebugLeaf(debugIndex)}
                    />
                  </>
                )}
                <XrefMenuItems
                  pou={pouName}
                  expression={xrefExpression}
                  onDone={() => setIsContextMenuOpen(false)}
                  first={!isDebuggerVisible}
                />
              </Popover.Content>
            </Popover.Portal>
          </Popover.Root>
        )}
      </div>

      <ForceValueDialog
        open={forceValueModalOpen}
        onOpenChange={setForceValueModalOpen}
        name={data.variable.name || pinVariableName || ''}
        type={debugType() ?? ''}
        currentValue={debugValue}
        enumValues={debugNode?.enumValues}
        onForce={async (value, text) => {
          if (debugKey)
            await forceDebugVariable(
              store,
              debugger_,
              debugKey,
              debugIndex,
              value,
              isForcedValueHigh(text),
              debugType(),
            )
        }}
      />

      {data.handles.map((handle, index) => (
        <CustomHandle key={index} {...handle} style={ladderHandleStyle(handle)} />
      ))}
    </>
  )
}

const exportVariableElement = memo(VariableElement)

export { exportVariableElement as VariableElement }
