/**
 * A contact's right-click menu and forced marker: Find references offline, Force / Watch / Find references online,
 * and the orange F on a forced value.
 */
import {
  boolVariable,
  seriesRung,
} from '@root/backend/shared/transpilers/st-transpiler/__tests__/ld-relayout-corpus/rung-builder'
import {
  answerScopeQueriesFrom,
  debugSession,
  installLadderScreen,
  ladderStore,
  nodeElement,
  renderLadder,
  settle,
} from '@root/backend/shared/transpilers/st-transpiler/__tests__/ld-relayout-corpus/ladder-screen'
import { act, fireEvent, screen } from '@testing-library/react'

installLadderScreen()

const POU = 'main'
const RUNGS = [
  seriesRung('rung_main', [
    { kind: 'contact', id: 'start', name: 'Start' },
    { kind: 'coil', id: 'motor', name: 'Motor' },
  ]),
]

async function render(debug?: { forced: Readonly<Record<string, boolean>> }) {
  const store = ladderStore([{ name: POU, variables: [boolVariable('Start'), boolVariable('Motor')], rungs: RUNGS }])
  answerScopeQueriesFrom(store)
  const { container } = await renderLadder(store, POU)
  if (debug) debugSession(store, POU, { Start: 'TRUE' }, debug.forced)
  await settle()
  return { store, container }
}

function rightClick(container: HTMLElement, nodeId: string): void {
  const target = nodeElement(container, nodeId).firstElementChild
  if (target === null) throw new Error(`node ${nodeId} has no content`)
  act(() => {
    fireEvent.contextMenu(target, { clientX: 10, clientY: 10 })
  })
}

describe('a contact right-clicked', () => {
  it('offline, offers Find references and no forcing', async () => {
    const { container } = await render()
    rightClick(container, 'start')
    expect(await screen.findByText('Find references')).toBeTruthy()
    expect(screen.queryByText('Force True')).toBeNull()
  })

  it('online, offers forcing and Find references, and a forced value carries the orange F', async () => {
    const { container } = await render({ forced: { Start: true } })
    expect(nodeElement(container, 'start').querySelector('[aria-label="Forced"]')).not.toBeNull()
    expect(nodeElement(container, 'motor').querySelector('[aria-label="Forced"]')).toBeNull()
    rightClick(container, 'start')
    expect(await screen.findByText('Force True')).toBeTruthy()
    expect(screen.getByText('Force False')).toBeTruthy()
    expect(screen.getByText('Release Force')).toBeTruthy()
    expect(screen.getByText('Find references')).toBeTruthy()
  })
})
