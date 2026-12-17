import type { SystemLibrary } from '@root/middleware/shared/ports/library-types'
import {
  type LabelBox,
  LADDER_TYPOGRAPHY,
  pouLabelSource,
  relayoutRung,
  textWidthPx,
} from '@root/middleware/shared/utils/ladder-layout'
import { useStore } from '@xyflow/react'
import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { v4 as uuidv4 } from 'uuid'

import type { PLCVariable } from '../../../../../middleware/shared/ports'
import { PLCPou } from '../../../../../middleware/shared/ports'
import { RefreshIcon } from '../../../../assets/icons/interface/Refresh'
import { useIsDebuggerVisible } from '../../../../hooks/use-debug-value'
import { useRevealedPin, useRevealHighlight } from '../../../../hooks/use-reveal-highlight'
import { isBlockInstanceInScope } from '../../../../services/graphical-scope'
import { useOpenPLCStore, useOpenPLCStoreApi } from '../../../../store'
import { LibraryState } from '../../../../store/slices/library'
import { checkVariableName } from '../../../../store/slices/project/validation/variables'
import { cn } from '../../../../utils/cn'
import { blockPinVariableName } from '../../../../utils/debug-pin-values'
import { legacyInOutSourcePinIds } from '../../../../utils/graphical/in-out-pin-rules'
import { isLegalIdentifier } from '../../../../utils/keywords'
import { isInstanceOfBlockType } from '../../../../utils/PLC/array-variable-utils'
import { resolveMethodBox } from '../../../../utils/PLC/block-variant'
import { findLibraryPou } from '../../../../utils/PLC/library-block-divergence'
import { toast } from '../../../_features/[app]/toast/use-toast'
import { useBoundEditorModel, useBoundPou } from '../../../_features/[workspace]/editor/graphical/active-context'
import { reconcileBranchesIfNeeded } from '../../../_molecules/graphical-editor/ladder/rung/ladder-utils/elements/handle-branch'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../../tooltip'
import { BlockPinDebugBadges } from '../block-pin-debug-badges'
import { pinEdge } from '../edge-pin-marker'
import type { BlockVariant as newBlockVariant } from '../types/block'
import { getBlockDocumentation, getVariableRestrictionType, inOutVariableNames } from '../utils'
import { XrefContextMenu } from '../xref-menu-items'
import { LadderBlockVisual, standaloneBlockLayout } from './block-visual'
import { buildBlockNode } from './buildNodes'
import { CustomHandle, ladderHandleStyle } from './handle'
import { LadderNameField, LadderTextLayer } from './ladder-text'
import { LADDER_ERROR_COLOUR, useLadderBlockPowered, useLadderNodeView, useLadderThemePalette } from './rung-view'
import { getLadderPouVariablesRungNodeAndEdges } from './utils'
import {
  DEFAULT_BLOCK_CONNECTOR_Y,
  DEFAULT_BLOCK_CONNECTOR_Y_OFFSET,
  DEFAULT_BLOCK_HEIGHT,
  DEFAULT_BLOCK_TYPE,
  DEFAULT_BLOCK_WIDTH,
} from './utils/constants'
import type {
  BasicNodeData,
  BlockNodeData,
  BlockProps,
  BlockVariant,
  LadderBlockConnectedVariables,
} from './utils/types'

export type { BlockNode, BlockNodeData, BlockVariant } from './utils/types'

/** Left edge of a label's text, from its anchor. */
const labelLeft = (label: LabelBox): number => {
  const width = textWidthPx(label.text, label.sizePx)
  if (label.anchor === 'start') return label.x
  return label.anchor === 'end' ? label.x - width : label.x - width / 2
}

/**
 * Marks over a block's pin names: the `>` / `<` of an R_EDGE / F_EDGE input (IEC 61131-3 Table 40) in front of
 * its name, and the pin a Go to landed on.
 */
const BlockPinMarks = ({
  pins,
  variables,
  fill,
  revealedPin,
  revealPulsing,
}: {
  pins: readonly LabelBox[]
  variables: ReadonlyArray<{ name: string; edge?: string }>
  fill: string
  revealedPin: string | undefined
  revealPulsing: boolean
}) => (
  <LadderTextLayer>
    {pins.map((pin) => {
      const edge = pin.anchor === 'start' ? pinEdge(variables, pin.text) : undefined
      const revealed = revealedPin !== undefined && pin.text.toUpperCase() === revealedPin
      if (!revealed && edge === undefined) return null
      return (
        <g key={`${pin.anchor}-${pin.text}`}>
          {revealed && (
            <rect
              className={cn(
                'fill-amber-300/60 stroke-amber-500 dark:fill-amber-500/40',
                revealPulsing && 'animate-pulse',
              )}
              strokeWidth={1.5}
              rx={2}
              x={labelLeft(pin) - 2}
              y={pin.y - pin.sizePx * 0.85 - 1}
              width={textWidthPx(pin.text, pin.sizePx) + 4}
              height={pin.sizePx * 1.1 + 2}
            />
          )}
          {edge !== undefined && (
            <text
              x={pin.x - 0.5}
              y={pin.y}
              fill={fill}
              fontFamily={LADDER_TYPOGRAPHY.family}
              fontSize={pin.sizePx - 2}
              fontWeight={700}
              textAnchor='end'
              aria-label={edge === 'R_EDGE' ? 'rising edge input' : 'falling edge input'}
            >
              {edge === 'R_EDGE' ? '>' : '<'}
            </text>
          )}
        </g>
      )
    })}
  </LadderTextLayer>
)

export const BlockNodeElement = <T extends object>({
  nodeId,
  data,
  disabled = false,
  height,
  width,
  selected,
  wrongVariable = false,
  scale = 1,
  energized = false,
  instance,
}: {
  nodeId?: string
  data: BlockNodeData<T>
  height: number
  width: number
  selected: boolean
  disabled?: boolean
  wrongVariable?: boolean
  scale?: number
  energized?: boolean
  /** The instance name drawn above the box, and the editable field that replaces its text. */
  instance?: { name: string; colour?: string; slot?: (label: LabelBox) => ReactNode }
}) => {
  const store = useOpenPLCStoreApi()
  const pouName = useBoundPou()
  const editor = useBoundEditorModel()
  const updateModelVariables = useOpenPLCStore((state) => state.editorActions.updateModelVariables)
  const { setNodes, setEdges, setHandleBranches } = useOpenPLCStore((state) => state.ladderFlowActions)
  const { updateVariable, deleteVariable } = useOpenPLCStore((state) => state.projectActions)
  const pushToHistory = useOpenPLCStore((state) => state.snapshotActions.pushToHistory)
  const isDebuggerVisible = useIsDebuggerVisible()
  const view = useLadderNodeView(nodeId ?? '')
  const themePalette = useLadderThemePalette()

  const {
    name: blockName,
    variables: blockVariables,
    type: blockType,
  } = (data.variant as BlockVariant) ?? DEFAULT_BLOCK_TYPE

  const inOutConnectors = inOutVariableNames(blockVariables)

  const standalone = useMemo(
    () =>
      view.geometry === undefined
        ? standaloneBlockLayout({
            id: nodeId ?? 'preview',
            type: 'block',
            position: { x: 0, y: 0 },
            data,
            width,
            height,
          })
        : undefined,
    [view.geometry, nodeId, data, width, height],
  )
  const palette = standalone === undefined ? view.palette : themePalette

  const [typeValue, setTypeValue] = useState<string>('')
  const [editingType, setEditingType] = useState<boolean>(() => blockType === 'generic' && !disabled)
  const [wrongName, setWrongName] = useState<boolean>(false)

  const resolveLibraryBlock = (blockNameValue: string, libraries: LibraryState['libraries'], pous: PLCPou[]) => {
    const userLibrary = libraries.user.find((lib) => lib.name.toLowerCase() === blockNameValue.toLowerCase())
    const userPou = pous.find((pou) => pou.name.toLowerCase() === userLibrary?.name.toLowerCase())

    if (!userPou) {
      return libraries.system
        .flatMap((block: { pous: Array<{ name: string }> }) => block.pous)
        .find((pou: { name: string }) => pou.name.toLowerCase() === blockNameValue.toLowerCase())
    }

    const variables = (userPou.interface?.variables ?? []).map((variable) => ({
      name: variable.name,
      class: variable.class,
      type: {
        definition: variable.type.definition,
        value: variable.type.value.toUpperCase(),
      },
    }))

    if (userPou.pouType === 'function') {
      const returnType = userPou.interface?.returnType ?? ''
      const variable = getVariableRestrictionType(returnType)
      variables.push({
        name: 'OUT',
        class: 'output',
        type: {
          definition: (variable.definition as 'array' | 'base-type' | 'user-data-type' | 'derived') ?? 'derived',
          value: returnType.toUpperCase(),
        },
      })
    }

    return {
      name: userPou.name,
      type: userPou.pouType,
      variables,
      documentation: userPou.documentation,
      extensible: false,
    }
  }

  const handleTypeCommit = (blockNameValue: string) => {
    if (blockNameValue === blockName) {
      return
    }

    const { project, libraries, ladderFlows } = store.getState()
    const pous = project.data.pous
    // `inst.Method`, as CODESYS names a method box: the instance's block's method.
    const pouVariables = pous.find((pou) => pou.name === pouName)?.interface?.variables ?? []
    const methodBox = blockNameValue.includes('.')
      ? resolveMethodBox(blockNameValue, {
          variables: pouVariables,
          systemLibraries: libraries.system,
          userLibraries: libraries.user,
          pous,
        })
      : undefined
    const libraryBlock = methodBox
      ? (methodBox.variant as BlockVariant)
      : resolveLibraryBlock(blockNameValue, libraries, pous)

    if (!libraryBlock) {
      toast({ title: 'Invalid name', description: 'The name could not be changed', variant: 'fail' })
      return
    }

    // The block's library goes into `project.libraries` here, not only through the
    // Library Manager: without the entry the other editor renders the block from its
    // node data and has nothing to warn about when the library is not installed.
    store.getState().libraryActions.ensureLibrariesForTypes([methodBox?.variant.owner ?? blockNameValue])

    const { pou, rung, node, variables, edges } = getLadderPouVariablesRungNodeAndEdges(pouName, pous, ladderFlows, {
      nodeId: nodeId ?? '',
    })
    if (!pou || !rung || !node) return

    if (libraryBlock && pou.pouType === 'function' && (libraryBlock as BlockVariant).type !== 'function') {
      setWrongName(true)
      toast({
        title: 'Can not add block',
        description: 'You can not add a function block to a function POU',
        variant: 'fail',
      })
      return
    }

    // A method box calls an instance declared elsewhere: it neither makes nor retypes one.
    let variable = methodBox
      ? variables.all.find((entry) => entry.name.toUpperCase() === (methodBox.instance ?? '').toUpperCase())
      : variables.selected
    const variableIndex = variable ? variables.all.indexOf(variable) : -1

    if (variable && !methodBox) {
      let res: { ok: boolean; data?: unknown; message?: string; title?: string } = {
        ok: true,
        data: undefined,
        message: '',
        title: '',
      }

      const project = store.getState().project
      const currentPou = project.data.pous.find((p) => p.name === pouName)
      pushToHistory(pouName, {
        variables: currentPou?.interface?.variables ?? [],
        body: currentPou?.body.value,
      })

      if ((libraryBlock as BlockVariant).type !== 'function-block') {
        const deletionResult = deleteVariable({
          rowId: variableIndex,
          scope: 'local',
          associatedPou: pouName,
        })
        if (!deletionResult.ok) {
          toast({ title: deletionResult.title, description: deletionResult.message, variant: 'fail' })
          return
        }
        if (
          editor.type === 'plc-graphical' &&
          editor.variable.display === 'table' &&
          parseInt(editor.variable.selectedRow) === variableIndex
        ) {
          updateModelVariables({ display: 'table', selectedRow: -1 })
        }
        variable = undefined
      } else {
        res = updateVariable({
          data: {
            type: {
              definition: 'derived',
              value: blockNameValue,
            },
          },
          rowId: variableIndex,
          scope: 'local',
          associatedPou: pouName,
        })
        if (!res.ok) {
          toast({
            title: res.title,
            description: res.message,
            variant: 'fail',
          })
          return
        }
        variable = res.data as PLCVariable | undefined
      }
    }

    let newNodes = [...rung.nodes]
    let newEdges = [...rung.edges]

    /**
     * Update the node with the new block node
     * The new block node have a new ID to not conflict with the old block node and to no occur any error of rendering
     */
    const newBlockNode = buildBlockNode({
      id: `BLOCK_${uuidv4()}`,
      posX: node.position.x,
      posY: node.position.y,
      handleX: (node.data as BasicNodeData).handles[0].glbPosition.x,
      handleY: (node.data as BasicNodeData).handles[0].glbPosition.y,
      variant: libraryBlock,
      executionControl: (node.data as BlockNodeData<BlockVariant>).executionControl,
    })
    newBlockNode.data = {
      ...newBlockNode.data,
      variable: variable ?? { name: '' },
    }

    newNodes = newNodes.map((n) => (n.id === node.id ? newBlockNode : n))

    // Reconcile branches before main edge remapping so branch edges get new IDs
    const reconciled = reconcileBranchesIfNeeded(
      { ...rung, nodes: newNodes, edges: newEdges },
      node.id,
      newBlockNode.id,
      (libraryBlock as { variables?: BlockVariant['variables'] })?.variables ?? [],
    )
    if (reconciled) {
      newNodes = reconciled.nodes
      newEdges = reconciled.edges
    }
    const reconciledHandleBranches = reconciled?.handleBranches

    edges.source?.forEach((edge) => {
      const newEdge = {
        ...edge,
        id: edge.id.replace(node.id, newBlockNode.id),
        source: newBlockNode.id,
        sourceHandle: newBlockNode.data.outputConnector.id,
      }
      newEdges = newEdges.map((e) => (e.id === edge.id ? newEdge : e))
    })
    edges.target?.forEach((edge) => {
      const newEdge = {
        ...edge,
        id: edge.id.replace(node.id, newBlockNode.id),
        target: newBlockNode.id,
        targetHandle: newBlockNode.data.inputConnector.id,
      }
      newEdges = newEdges.map((e) => (e.id === edge.id ? newEdge : e))
    })

    const { nodes: variableNodes, edges: variableEdges } = relayoutRung(
      {
        ...rung,
        nodes: newNodes,
        edges: newEdges,
        ...(reconciledHandleBranches && { handleBranches: reconciledHandleBranches }),
      },
      pouLabelSource(store.getState().project.data, pouName),
    )

    const project2 = store.getState().project
    const currentPou2 = project2.data.pous.find((p) => p.name === pouName)
    pushToHistory(pouName, {
      variables: currentPou2?.interface?.variables ?? [],
      body: currentPou2?.body.value,
    })

    setNodes({
      editorName: pouName,
      rungId: rung.id,
      nodes: variableNodes,
    })
    setEdges({
      editorName: pouName,
      rungId: rung.id,
      edges: variableEdges,
    })
    if (reconciledHandleBranches) {
      setHandleBranches({
        editorName: pouName,
        rungId: rung.id,
        handleBranches: reconciledHandleBranches,
      })
    }

    setWrongName(false)
  }

  // Go to (a search hit, a cross reference) landed on this block: its pin, or the block itself.
  const { pin: revealedPin, pulsing: pinPulsing } = useRevealedPin(nodeId)
  const { revealed: blockRevealed, pulsing: blockPulsing } = useRevealHighlight(nodeId)
  const pinLabels = (standalone?.labels ?? view.labels).filter((label) => label.role === 'pinFormal')

  return (
    <div
      className={cn('relative w-fit rounded-[2px]', {
        // Go to the block's call (no pin to mark): the block in amber.
        'ring-2 ring-amber-500': blockRevealed && !revealedPin,
        'animate-pulse': blockRevealed && !revealedPin && blockPulsing,
      })}
      style={{ transform: `scale(${scale})`, transformOrigin: 'center' }}
    >
      <LadderBlockVisual
        nodeId={nodeId ?? 'preview'}
        width={standalone?.width ?? width}
        height={standalone?.height ?? height}
        labels={standalone?.labels ?? view.labels}
        palette={palette}
        typeName={blockType === 'generic' ? '' : blockName}
        instanceName={instance?.name ?? ''}
        showInstance={instance !== undefined}
        instanceColour={instance?.colour}
        inOutPins={inOutConnectors}
        borderColour={energized ? palette.on : palette.wire}
        energized={energized}
        selected={selected}
        invalid={wrongVariable || wrongName}
        interactive={!disabled}
        instanceSlot={instance?.slot}
        typeSlot={(label) => (
          <LadderNameField
            label={label}
            text={blockType === 'generic' ? '' : blockName}
            testId={`ld-block-type-${nodeId ?? 'preview'}`}
            palette={palette}
            fill={palette.text}
            editable={!disabled && !isDebuggerVisible}
            editing={editingType}
            onEditingChange={setEditingType}
            value={typeValue}
            onValueChange={setTypeValue}
            onCommit={handleTypeCommit}
          />
        )}
      />
      <BlockPinMarks
        pins={pinLabels}
        variables={blockVariables}
        fill={palette.text}
        revealedPin={revealedPin}
        revealPulsing={pinPulsing}
      />
    </div>
  )
}

/**
 * An installed library's POU in the shape the node rebuild reads.
 *
 * The rebuild was written for a POU the project owns, which keeps its pins under
 * `interface.variables` and its kind under `pouType`. A library POU carries the
 * same facts under different names, so it is translated here rather than the
 * rebuild being taught about two shapes.
 */
function libraryPouAsProjectPou(
  variant: { name?: string },
  systemLibraries: SystemLibrary[],
  projectPous: Array<{ name: string }>,
) {
  const libraryPou = findLibraryPou(
    variant as BlockVariant,
    systemLibraries,
    projectPous.map((pou) => pou.name),
  )
  if (!libraryPou) return undefined
  return {
    name: libraryPou.name,
    documentation: libraryPou.documentation,
    pouType: libraryPou.type,
    interface: {
      // `id` is how a project POU's pin is tracked across a rename; a library
      // pin has no such identity, and the remap below falls back to the name.
      variables: libraryPou.variables.map((pin) => ({ ...pin, id: undefined as string | undefined })),
      // A library function returns through its OUT pin.
      returnType: libraryPou.variables.find((pin) => pin.name === 'OUT')?.type?.value ?? '',
    },
  }
}

const Block = <T extends object>(block: BlockProps<T>) => {
  const { data, dragging, height, width, selected, id } = block
  const store = useOpenPLCStoreApi()

  const pouName = useBoundPou()
  const pous = useOpenPLCStore((state) => state.project.data.pous)
  const createVariable = useOpenPLCStore((state) => state.projectActions.createVariable)
  const pushToHistory = useOpenPLCStore((state) => state.snapshotActions.pushToHistory)
  const {
    updateNode,
    setNodes,
    setEdges,
    setHandleBranches: setHandleBranchesBlock,
  } = useOpenPLCStore((state) => state.ladderFlowActions)
  const { type: blockType } = (data.variant as BlockVariant) ?? DEFAULT_BLOCK_TYPE
  const documentation = getBlockDocumentation(data.variant as newBlockVariant)
  const isDebuggerVisible = useIsDebuggerVisible()
  const powered = useLadderBlockPowered(id)
  const { palette } = useLadderNodeView(id)

  const [blockVariableValue, setBlockVariableValue] = useState<string>('')
  const [wrongVariable, setWrongVariable] = useState<boolean>(false)
  const [hoveringBlock, setHoveringBlock] = useState(false)
  // Right-click: Find references / Go to declaration for the block's instance.
  const [xrefMenu, setXrefMenu] = useState<{ x: number; y: number } | null>(null)
  const [editingInstance, setEditingInstance] = useState<boolean>(false)

  const setDraggable = (draggable: (nodeData: Record<string, unknown>) => boolean) => {
    const { ladderFlows } = store.getState()
    const { node, rung } = getLadderPouVariablesRungNodeAndEdges(pouName, pous, ladderFlows, { nodeId: id })
    if (!node || !rung) return
    updateNode({
      editorName: pouName,
      nodeId: node.id,
      rungId: rung.id,
      node: { ...node, draggable: draggable(node.data) },
      transient: true,
    })
  }

  // Output-side pins this block still carries for an in-out parameter — empty for every rung
  // saved since in-outs became input-only.
  const staleInOutSourcePins = useMemo(() => legacyInOutSourcePinIds(data), [data])

  // Output pins that already have a NAMED variable of their own on the rung, so
  // the block must not draw a second badge for the same value.
  //
  // Derived from the rung's own nodes, not from `data.connectedVariables`. That
  // field is a denormalised cache and it does not carry output entries in
  // practice -- a CTU with `current_count` wired to CV records only its inputs
  // (`R`, `PV`), so the skip never fired and CV was badged twice: once by the
  // block, once by the variable. The rung graph is the authority, and reading it
  // also fixes projects saved before now without a migration.
  //
  // Every element on a pin counts, an EMPTY one too (the bare pin stub every TON
  // carries for ET): online, an element shows the value of its own variable or,
  // when it names none, the value the block holds at its pin (ladder/variable.tsx),
  // so the block draws no second value for that pin.
  // Read from this block's own rung (its diagram's store), as a string key, so the block draws again only when
  // that key changes: all the project's flows change with any edit anywhere, and a large POU holds hundreds of
  // blocks.
  const connectedPinKey = useStore((flow) => {
    const names: string[] = []
    for (const node of flow.nodes) {
      if (node.type !== 'variable') continue
      const nd = node.data as {
        variant?: string
        block?: { id?: string; handleId?: string }
        variable?: { name?: string }
      }
      if (nd.variant !== 'output' && nd.variant !== 'input') continue
      if (nd.block?.id !== id) continue
      if (!nd.block?.handleId) continue
      names.push(`${nd.variant}\u0001${nd.block.handleId}`)
    }
    return names.sort().join('\u0000')
  })

  // The pins on one side with an element attached (named, a constant, or an empty pin), which shows the
  // value itself (ladder/variable.tsx).
  const connectedPinNames = (side: 'input' | 'output', connectedKey: string, connected: unknown): Set<string> => {
    // Union with the cache: where it DOES carry an entry, honour it.
    const names = new Set<string>()
    for (const entry of connectedKey ? connectedKey.split('\u0000') : []) {
      const [variant, handleId] = entry.split('\u0001')
      if (variant === side && handleId) names.add(handleId)
    }
    if (Array.isArray(connected)) {
      for (const cv of connected as Array<{ type?: string; variable?: unknown; handleId: string }>) {
        if (cv.type === side && cv.variable) names.add(cv.handleId)
      }
    }
    return names
  }
  const connectedOutputNames = useMemo(
    () => connectedPinNames('output', connectedPinKey, data.connectedVariables),
    [connectedPinKey, data.connectedVariables],
  )
  // Inputs wired straight from another block's output: read that output (a function keeps no inputs). From this
  // block's own rung, as a key (pin, then the output's variable), like connectedPinKey above.
  const inputSourcesKey = useStore((flow) => {
    const pairs: string[] = []
    for (const edge of flow.edges) {
      if (edge.target !== id || !edge.targetHandle || !edge.sourceHandle) continue
      const source = flow.nodeLookup.get(edge.source)
      if (source?.type !== 'block') continue
      const name = blockPinVariableName(
        source.data as Parameters<typeof blockPinVariableName>[0],
        edge.sourceHandle,
        'output',
      )
      if (name !== undefined) pairs.push(`${edge.targetHandle}\u0001${name}`)
    }
    return pairs.join('\u0000')
  })
  const inputSources = useMemo(() => {
    const sources = new Map<string, string>()
    for (const pair of inputSourcesKey ? inputSourcesKey.split('\u0000') : []) {
      const [pin, name] = pair.split('\u0001')
      sources.set(pin, name)
    }
    return sources
  }, [inputSourcesKey])
  const connectedInputNames = useMemo(
    () => connectedPinNames('input', connectedPinKey, data.connectedVariables),
    [connectedPinKey, data.connectedVariables],
  )

  const hasCreatedRef = useRef(false)

  useEffect(() => {
    if (data.variable && data.variable.name !== '' && (blockType === 'function-block' || blockType === 'method')) {
      setBlockVariableValue(data.variable.name)
      hasCreatedRef.current = true
      return
    }

    if (hasCreatedRef.current) return
    if (blockType === 'method') {
      // The instance is chosen, never made: the block it belongs to runs from its own call.
      setEditingInstance(true)
      hasCreatedRef.current = true
      return
    }
    if (blockType !== 'function-block') return
    if (!data.variable || data.variable.name === '') {
      const { project, ladderFlows } = store.getState()
      const { variables } = getLadderPouVariablesRungNodeAndEdges(pouName, project.data.pous, ladderFlows, {
        nodeId: id,
      })
      const { name, number } = checkVariableName(variables.all, (data.variant as BlockVariant).name.toUpperCase())

      handleSubmitBlockVariableOnTextareaBlur(`${name}${number}`, true)
      hasCreatedRef.current = true
    }
  }, [store, data])

  /**
   * Update wrongVariable state when the table of variables is updated
   */
  useEffect(() => {
    if (blockType !== 'function-block' && blockType !== 'method') {
      setWrongVariable(false)
      return
    }

    const { ladderFlows } = store.getState()
    const {
      variables: freshVariables,
      rung: freshRung,
      node: freshNode,
    } = getLadderPouVariablesRungNodeAndEdges(pouName, pous, ladderFlows, {
      nodeId: id,
      variableName: data.variable.name,
    })

    if (!freshNode || !freshRung) {
      return
    }

    const variable = freshVariables.selected
    if (!variable) {
      // A qualified name is a global variable list member (`NET.node`), and a
      // subscripted one an element of an array of instances (`zones[1]`, IEC
      // 61131-3 6.4.4.1); neither is in this POU's interface under that
      // spelling. Ask the LSP, which resolves both, instead of calling it wrong.
      const instanceName = data.variable.name
      if (instanceName.includes('.') || instanceName.includes('[')) {
        const freshVariant = (freshNode.data as BlockNodeData<BlockVariant>).variant
        const blockTypeName = freshVariant.type === 'method' ? (freshVariant.owner ?? '') : freshVariant.name
        let cancelled = false
        void isBlockInstanceInScope(pouName, instanceName, blockTypeName).then((inScope) => {
          // `undefined` means the LSP could not answer; leave the block alone.
          if (!cancelled && inScope !== undefined) setWrongVariable(!inScope)
        })
        return () => {
          cancelled = true
        }
      }
      setWrongVariable(true)
      return
    }

    const nodeVariable = (freshNode.data as BasicNodeData).variable
    const nodeVariableName = nodeVariable.name.toLowerCase()
    const selectedVariableName = variable.name.toLowerCase()
    const nodeVariant = (freshNode.data as BlockNodeData<BlockVariant>).variant
    // A method box's instance is of the block declaring the method.
    const nodeBlockType = nodeVariant.type === 'method' ? (nodeVariant.owner ?? '') : nodeVariant.name

    if (nodeVariableName === selectedVariableName) {
      const typeMatches = isInstanceOfBlockType(variable, nodeBlockType)

      if (!typeMatches) {
        setWrongVariable(true)
        return
      }

      if (nodeVariable.name !== variable.name) {
        updateNode({
          editorName: pouName,
          rungId: freshRung.id,
          nodeId: freshNode.id,
          node: {
            ...freshNode,
            data: {
              ...freshNode.data,
              variable,
            },
          },
        })
      }
      setWrongVariable(false)
      return
    }

    setWrongVariable(true)
  }, [store, pous, data.variable.name])

  /**
   * Handle with the variable input onBlur event
   */

  const handleSubmitBlockVariableOnTextareaBlur = (variableName?: string, createIfNotFound?: boolean) => {
    const variableNameToSubmit = variableName ?? blockVariableValue

    if (variableNameToSubmit.trim() === '') {
      setWrongVariable(true)
      return
    }

    const { ladderFlows } = store.getState()
    const { variables, rung, node } = getLadderPouVariablesRungNodeAndEdges(pouName, pous, ladderFlows, {
      nodeId: id,
    })

    if (!rung || !node) {
      toast({ title: 'Error', description: 'Could not find the related rung or node', variant: 'fail' })
      return
    }

    // Blur with an unchanged name is not an edit — skip the write so merely
    // clicking in and out of a block never marks the POU as modified. The
    // autocomplete's explicit create action (createIfNotFound) still proceeds.
    if (!createIfNotFound && variableNameToSubmit === (node.data as { variable?: { name?: string } }).variable?.name) {
      return
    }

    const nodeVariant = (node.data as BlockNodeData<BlockVariant>).variant
    const isMethodBox = nodeVariant.type === 'method'
    // The type the instance must be: the block's own, or for a method box the block declaring it.
    const blockType = isMethodBox ? (nodeVariant.owner ?? '') : nodeVariant.name

    const findMatchingVariable = () =>
      variables.all.find(
        (variable) =>
          variable.name.toLowerCase() === variableNameToSubmit.toLowerCase() &&
          variable.type.definition === 'derived' &&
          variable.type.value.toLowerCase() === blockType.toLowerCase(),
      )

    const updateNodeVariable = (variable: Partial<PLCVariable> | { name: string }) =>
      updateNode({
        editorName: pouName,
        rungId: rung.id,
        nodeId: node.id,
        node: {
          ...node,
          data: { ...node.data, variable },
        },
      })

    let variableToLink = variables.selected

    const matchingVariable = findMatchingVariable()

    if (variableToLink) {
      if (variableToLink.name.toLowerCase() === variableNameToSubmit.toLowerCase()) return

      if (matchingVariable && matchingVariable.id !== variableToLink.id) {
        variableToLink = matchingVariable
      } else {
        updateNodeVariable({ name: variableNameToSubmit })
        setWrongVariable(true)
        return
      }
    } else {
      if (matchingVariable) {
        variableToLink = matchingVariable
      } else if (createIfNotFound && !isMethodBox) {
        // An entry that can't be a new variable NAME — a member/array reference,
        // a typed literal (`T#500ms`), a reserved word — is bound to the block
        // verbatim as a constant/reference instead of erroring.
        if (!isLegalIdentifier(variableNameToSubmit)[0]) {
          updateNodeVariable({ name: variableNameToSubmit })
          return
        }
        const project = store.getState().project
        const currentPou = project.data.pous.find((p) => p.name === pouName)
        pushToHistory(pouName, {
          variables: currentPou?.interface?.variables ?? [],
          body: currentPou?.body.value,
        })

        const creationResult = createVariable({
          data: {
            id: uuidv4(),
            name: variableNameToSubmit,
            type: { definition: 'derived', value: blockType },
            class: 'local',
            location: '',
            documentation: '',
            debug: false,
          },
          scope: 'local',
          associatedPou: pouName,
        })

        if (!creationResult.ok) {
          toast({ title: creationResult.title, description: creationResult.message, variant: 'fail' })
          return
        }
        variableToLink = creationResult.data as PLCVariable
      } else {
        updateNodeVariable({ name: variableNameToSubmit })
        setWrongVariable(true)
        return
      }
    }

    updateNodeVariable(variableToLink)
    setBlockVariableValue(variableToLink.name)
    setWrongVariable(false)
  }

  const handleUpdateDivergence = () => {
    const { ladderFlows, libraries } = store.getState()
    const { variables, rung, node, edges } = getLadderPouVariablesRungNodeAndEdges(pouName, pous, ladderFlows, {
      nodeId: id,
    })

    if (!node || !rung) return

    const variant = (node.data as BlockNodeData<BlockVariant>)?.variant
    if (!variant) return

    const libMatch = libraries.user.find((lib) => lib.name === variant.name && lib.type === variant.type)
    const projectPou = libMatch ? pous.find((pou) => pou.name === libMatch.name) : undefined

    // A block out of an installed library has no POU in the project, so its
    // interface comes from the library instead. Everything below rebuilds the
    // node from that interface and re-points the edges at it; a block growing a
    // pin needs the node REPLACED, not edited, because the canvas keeps the
    // handles it registered against the old one.
    // A method box: its block's method as it is declared now.
    const methodNow =
      variant.type === 'method'
        ? resolveMethodBox(`${variant.owner ?? ''}.${variant.name}`, {
            variables: [],
            systemLibraries: libraries.system,
            userLibraries: libraries.user,
            pous,
          })?.variant
        : undefined
    if (variant.type === 'method' && !methodNow) return
    const libPou = methodNow
      ? ({
          name: methodNow.name,
          pouType: 'method',
          documentation: '',
          interface: { variables: methodNow.variables },
        } as unknown as PLCPou)
      : (projectPou ?? libraryPouAsProjectPou(variant, libraries.system, pous))
    if (!libPou) return

    const blockVariant = node.data.variant as BlockVariant
    const newNodeVariables = (libPou.interface?.variables ?? []).map((variable) => {
      let newType
      switch (variable.type.definition) {
        case 'array':
          newType = {
            ...variable.type,
            value: variable.type.value.toUpperCase(),
            data: variable.type.data,
          }
          break
        case 'base-type':
          newType = {
            value: variable.type.value.toUpperCase(),
            definition: 'base-type',
          }
          break
        case 'user-data-type':
          newType = {
            value: variable.type.value.toUpperCase(),
            definition: 'user-data-type',
          }
          break
        case 'derived':
          newType = {
            value: variable.type.value.toUpperCase(),
            definition: 'derived',
          }
          break
        default:
          newType = variable.type
      }
      return {
        ...variable,
        type: newType,
      }
    })

    if (libPou.pouType === 'function') {
      const returnType = libPou.interface?.returnType ?? ''
      const variable = getVariableRestrictionType(returnType)
      newNodeVariables.push({
        name: 'OUT',
        class: 'output',
        type: {
          definition: variable.definition ?? 'derived',
          value: returnType.toUpperCase(),
        },
        location: '',
        documentation: '',
        debug: false,
      })
    }

    const updatedNewNode = buildBlockNode({
      id: `BLOCK_${uuidv4()}`,
      posX: node.position.x,
      posY: node.position.y,
      handleX: (node.data as BasicNodeData).handles[0].glbPosition.x,
      handleY: (node.data as BasicNodeData).handles[0].glbPosition.y,
      variant: {
        name: libPou.name,
        documentation: libPou.documentation,
        type: blockVariant.type,
        variables: [...newNodeVariables],
        ...(blockVariant.type === 'method' ? { owner: blockVariant.owner, executionControl: true } : {}),
      } as BlockVariant,
      executionControl: (node.data as BlockNodeData<BlockVariant>).executionControl,
    })

    const connectedVariables: LadderBlockConnectedVariables = (
      node.data as BlockNodeData<BlockVariant>
    ).connectedVariables
      .map((connectedVariable) => {
        if (newNodeVariables.some((newVar) => newVar.name === connectedVariable.handleId)) {
          return connectedVariable
        }

        if (connectedVariable.handleTableId) {
          const matchId = newNodeVariables.find((newVar) => newVar.id === connectedVariable.handleTableId)
          if (matchId) {
            return { ...connectedVariable, handleId: matchId.name }
          }
        }

        return undefined
      })
      .filter((v): v is NonNullable<typeof v> => v !== undefined)

    updatedNewNode.data = {
      ...updatedNewNode.data,
      connectedVariables: connectedVariables ?? [],
      variable: variables.selected ?? { name: '' },
    }

    if (!rung) return

    const newBlockNode = { ...updatedNewNode }

    let newNodes = [...rung.nodes]
    let newEdges = [...rung.edges]

    newNodes = newNodes.map((n) => (n.id === node.id ? newBlockNode : n))

    // Reconcile branches before main edge remapping so branch edges get new IDs
    const reconciled2 = reconcileBranchesIfNeeded(
      { ...rung, nodes: newNodes, edges: newEdges },
      node.id,
      newBlockNode.id,
      newNodeVariables as BlockVariant['variables'],
    )
    if (reconciled2) {
      newNodes = reconciled2.nodes
      newEdges = reconciled2.edges
    }
    const reconciledHandleBranches = reconciled2?.handleBranches

    // Every outgoing edge moves to the rebuilt block's primary output pin. This is also what
    // converts a rung whose rail used to leave a VAR_IN_OUT pin — `rightHandles` included
    // in-outs before they became input-only, so a BOOL in-out could end up as `outputConnector`
    // and carry the rail. The rail follows the block; it is deliberately NOT re-pointed at
    // whatever fed the pin. Ladder edges are the rung chain, not data reads, so FBD's
    // `rewireInOutReads` would route the rail around the block here. There is always a pin to
    // move to: `getBlockVariantAndExecutionControl` forces EN/ENO when a block has no BOOL
    // output, so the rebuilt `outputConnector` is always present.
    edges.source?.forEach((edge) => {
      const newEdge = {
        ...edge,
        id: edge.id.replace(node.id, newBlockNode.id),
        source: newBlockNode.id,
        sourceHandle: newBlockNode.data.outputConnector.id,
      }
      newEdges = newEdges.map((e) => (e.id === edge.id ? newEdge : e))
    })
    edges.target?.forEach((edge) => {
      const newEdge = {
        ...edge,
        id: edge.id.replace(node.id, newBlockNode.id),
        target: newBlockNode.id,
        targetHandle: newBlockNode.data.inputConnector.id,
      }
      newEdges = newEdges.map((e) => (e.id === edge.id ? newEdge : e))
    })

    const { nodes: variableNodes, edges: variableEdges } = relayoutRung(
      {
        ...rung,
        nodes: newNodes,
        edges: newEdges,
        ...(reconciledHandleBranches && { handleBranches: reconciledHandleBranches }),
      },
      pouLabelSource(store.getState().project.data, pouName),
    )

    setNodes({
      editorName: pouName,
      rungId: rung.id,
      nodes: variableNodes,
    })
    setEdges({
      editorName: pouName,
      rungId: rung.id,
      edges: variableEdges,
    })
    if (reconciledHandleBranches) {
      setHandleBranchesBlock({
        editorName: pouName,
        rungId: rung.id,
        handleBranches: reconciledHandleBranches,
      })
    }
  }

  const showsInstance = blockType !== 'function' && blockType !== 'generic'
  const handleY = (handleId: string): number | undefined => {
    const handle = data.handles.find((candidate) => candidate.id === handleId)
    const y: unknown = handle?.relPosition?.y
    return typeof y === 'number' ? y : undefined
  }

  return (
    <div
      className={cn('relative', {
        'opacity-40': id.startsWith('copycat'),
      })}
      onMouseEnter={() => setHoveringBlock(true)}
      onContextMenu={(e) => {
        if (!data.variable?.name?.trim()) return
        e.preventDefault()
        e.stopPropagation()
        setXrefMenu({ x: e.clientX, y: e.clientY })
      }}
      onMouseLeave={() => setHoveringBlock(false)}
    >
      {data.hasDivergence && hoveringBlock && (
        <div
          className='pointer absolute right-[-12px] top-[-12px] z-10 flex h-6 w-6 items-center justify-center rounded-full bg-slate-600 shadow-sm'
          onClick={handleUpdateDivergence}
        >
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger>
                <RefreshIcon />
              </TooltipTrigger>
              <TooltipContent side='top' className='text-xs'>
                Update node
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      )}

      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <div>
              <BlockNodeElement
                nodeId={id}
                data={data}
                height={height ?? DEFAULT_BLOCK_HEIGHT}
                width={width ?? DEFAULT_BLOCK_WIDTH}
                selected={selected ?? false}
                wrongVariable={wrongVariable}
                energized={isDebuggerVisible && powered}
                instance={
                  showsInstance
                    ? {
                        name: data.variable?.name ?? '',
                        colour: wrongVariable ? LADDER_ERROR_COLOUR : undefined,
                        slot: (label) => (
                          <LadderNameField
                            label={label}
                            text={data.variable?.name ?? ''}
                            testId={`ld-block-instance-${id}`}
                            palette={palette}
                            fill={wrongVariable ? LADDER_ERROR_COLOUR : palette.text}
                            editable={!isDebuggerVisible}
                            editing={editingInstance}
                            onEditingChange={setEditingInstance}
                            value={blockVariableValue}
                            onValueChange={setBlockVariableValue}
                            onCommit={(value) => handleSubmitBlockVariableOnTextareaBlur(value, false)}
                            onFocus={() => setDraggable(() => false)}
                            onBlur={() => setDraggable((nodeData) => nodeData.draggable === true)}
                          />
                        ),
                      }
                    : undefined
                }
              />
            </div>
          </TooltipTrigger>
          {!dragging && blockType !== 'generic' && documentation && (
            <TooltipContent side='right' className='text-xs'>
              <span className='whitespace-pre-line'>{documentation}</span>
            </TooltipContent>
          )}
        </Tooltip>
      </TooltipProvider>
      {data.handles.map((handle, index) => (
        <CustomHandle
          key={index}
          {...handle}
          style={ladderHandleStyle(handle)}
          // A rung saved before VAR_IN_OUT became input-only still carries the pin's output
          // side, and this list is what actually renders. Keep drawing it so the existing rung
          // wiring stays visible, but refuse NEW connections from a pin that no longer exists.
          // The block's update badge is what removes it.
          isConnectable={
            handle.type === 'source' && handle.id !== undefined && staleInOutSourcePins.has(handle.id)
              ? false
              : handle.isConnectable
          }
        />
      ))}
      <XrefContextMenu
        position={xrefMenu}
        onClose={() => setXrefMenu(null)}
        pou={pouName}
        expression={data.variable?.name}
      />
      <BlockPinDebugBadges
        blockType={(data.variant as BlockVariant).type}
        blockName={(data.variant as BlockVariant).name}
        blockVariableName={data.variable?.name ?? ''}
        numericId={data.numericId}
        variables={(data.variant as BlockVariant).variables}
        inputHandles={(data as BasicNodeData).inputHandles}
        outputHandles={(data as BasicNodeData).outputHandles}
        connectorStartY={DEFAULT_BLOCK_CONNECTOR_Y}
        connectorOffsetY={DEFAULT_BLOCK_CONNECTOR_Y_OFFSET}
        connectorYOf={handleY}
        blockWidth={width ?? DEFAULT_BLOCK_WIDTH}
        connectedOutputNames={connectedOutputNames}
        connectedInputNames={connectedInputNames}
        inputSources={inputSources}
      />
    </div>
  )
}

// Cast keeps the generic call signature `memo` would otherwise widen away.
const exportBlock = memo(Block) as typeof Block

export { exportBlock as Block }
