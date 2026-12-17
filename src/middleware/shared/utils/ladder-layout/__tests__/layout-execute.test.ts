/**
 * An Execute box in the LD layout: in series on the rung wire, its fixed width, EN / ENO on the wire and a body
 * that grows with its code; its legacy style, its place in the sink order and in the rung summary.
 * @jest-environment node
 * @vitest-environment node
 */
import { seriesRung } from '@root/backend/shared/transpilers/st-transpiler/__tests__/ld-relayout-corpus/rung-builder'
import { nodesBuilder } from '@root/frontend/components/_atoms/graphical-editor/ladder/node-builders'
import type { RungLadderState } from '@root/middleware/shared/ports/types'
import type { Node } from '@xyflow/react'

import { EMPTY_LABEL_SOURCE } from '../labels'
import { applyRungLayout, layoutRung, rungLayoutDiffers } from '../layout'
import {
  DEFAULT_EXECUTE_CONNECTOR_Y,
  DEFAULT_EXECUTE_HEIGHT,
  DEFAULT_EXECUTE_WIDTH,
  executeHeight,
  getDefaultNodeStyle,
} from '../legacy-style'
import { relayoutRung } from '../relayout'
import { rungSummary } from '../rung-summary'
import { ldSinkOrder } from '../sink-order'
import type { NodeGeometry, RungLayout } from '../types'

/** Contact `c1`, Execute `x1` holding `code`, coil `q1`, wired in series between the rails. */
function executeRung(code: string, patch: (node: Node) => Node = (node) => node): RungLadderState {
  const rung = seriesRung('rx', [
    { kind: 'contact', id: 'c1', name: 'a' },
    { kind: 'coil', id: 'q1', name: 'q' },
  ])
  const link = rung.edges.find((edge) => edge.source === 'c1' && edge.target === 'q1')
  if (link === undefined) throw new Error('fixture has no c1 -> q1 wire')
  const execute: Node = patch(nodesBuilder.execute({ id: 'x1', posX: 0, posY: 0, handleX: 0, handleY: 0, code }))
  return {
    ...rung,
    nodes: [...rung.nodes, execute],
    edges: [
      ...rung.edges.filter((edge) => edge !== link),
      { id: 'e_c1_x1', source: 'c1', sourceHandle: link.sourceHandle, target: 'x1', targetHandle: 'EN' },
      { id: 'e_x1_q1', source: 'x1', sourceHandle: 'ENO', target: 'q1', targetHandle: link.targetHandle },
    ],
  }
}

function geometry(layout: RungLayout, id: string): NodeGeometry {
  const found = layout.nodes.get(id)
  if (found === undefined) throw new Error(`no geometry for ${id}`)
  return found
}

/** Flow Y of handle `handleId` of node `id`. */
function handleY(layout: RungLayout, id: string, handleId?: string): number {
  const node = geometry(layout, id)
  const handle = handleId === undefined ? node.handles[0] : node.handles.find((entry) => entry.id === handleId)
  if (handle === undefined) throw new Error(`no handle ${handleId ?? ''} on ${id}`)
  return node.position.y + handle.y
}

describe('an Execute box in the LD layout', () => {
  it('sits in series between its neighbours at its fixed width, EN and ENO on the main wire', () => {
    const layout = layoutRung(executeRung('a := 1;'), EMPTY_LABEL_SOURCE)
    const box = geometry(layout, 'x1')
    expect(box.width).toBe(DEFAULT_EXECUTE_WIDTH)
    expect(box.height).toBe(DEFAULT_EXECUTE_HEIGHT)
    expect(box.position.y).toBeCloseTo(layout.mainWireY - DEFAULT_EXECUTE_CONNECTOR_Y)
    expect(box.handles).toEqual([
      { id: 'EN', x: 0, y: DEFAULT_EXECUTE_CONNECTOR_Y },
      { id: 'ENO', x: DEFAULT_EXECUTE_WIDTH, y: DEFAULT_EXECUTE_CONNECTOR_Y },
    ])
    const contact = geometry(layout, 'c1')
    expect(box.position.x).toBeGreaterThan(contact.position.x + contact.width)
    expect(geometry(layout, 'q1').position.x).toBeGreaterThan(box.position.x + box.width)
    expect(handleY(layout, 'c1')).toBeCloseTo(layout.mainWireY)
    expect(handleY(layout, 'x1', 'EN')).toBeCloseTo(layout.mainWireY)
    expect(handleY(layout, 'q1')).toBeCloseTo(layout.mainWireY)
  })

  it('grows downwards with its code, and the rung with it', () => {
    const one = layoutRung(executeRung('a := 1;'), EMPTY_LABEL_SOURCE)
    const three = layoutRung(executeRung('a := 1;\nb := 2;\nc := 3;'), EMPTY_LABEL_SOURCE)
    expect(geometry(three, 'x1').height).toBe(executeHeight(3))
    expect(three.mainWireY).toBeCloseTo(one.mainWireY)
    expect(three.size.height - one.size.height).toBeCloseTo(executeHeight(3) - executeHeight(1))
  })

  it('takes the height it is given while its code is edited', () => {
    const typing = executeRung('a := 1;', (node) => ({ ...node, height: executeHeight(5) }))
    expect(geometry(layoutRung(typing, EMPTY_LABEL_SOURCE), 'x1').height).toBe(executeHeight(5))
  })

  it('survives a relayout, which stores its geometry exactly', () => {
    const rung = relayoutRung(executeRung('a := 1;\nb := 2;'))
    const box = rung.nodes.find((node) => node.id === 'x1')
    expect(box?.type).toBe('execute')
    expect(box?.width).toBe(DEFAULT_EXECUTE_WIDTH)
    expect(box?.height).toBe(executeHeight(2))
    const layout = layoutRung(rung, EMPTY_LABEL_SOURCE)
    expect(rungLayoutDiffers(applyRungLayout(rung, layout), layout)).toBe(false)
  })
})

describe('an Execute box outside the layout engine', () => {
  it('has the legacy style it had: 240 wide, gaps 60 and 80, its handle on the block connector row', () => {
    expect(getDefaultNodeStyle({ nodeType: 'execute' })).toEqual({
      width: 240,
      height: executeHeight(1),
      gap: 60,
      verticalGap: 80,
      handle: { x: 240, y: 36, offsetY: 0 },
    })
    expect(executeHeight(1)).toBe(80)
    expect(executeHeight(40)).toBe(executeHeight(12))
  })

  it('is a sink of the walker, ordered by its execution order', () => {
    const rung = executeRung('a := 1;', (node) => ({ ...node, data: { ...node.data, executionOrder: 1 } }))
    const order = ldSinkOrder([rung])
    expect(order).toContain('x1')
    expect(order[0]).toBe('x1')
  })

  it('shows in the collapsed rung summary', () => {
    expect(rungSummary(executeRung('a := 1;').nodes)).toBe('1 contact · Execute · 1 coil')
  })
})
