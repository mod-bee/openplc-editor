/**
 * @jest-environment node
 */
import { seriesRung } from '@root/backend/shared/transpilers/st-transpiler/__tests__/ld-relayout-corpus/rung-builder'
import { EMPTY_LABEL_SOURCE, layoutRung, textWidthPx } from '@root/middleware/shared/utils/ladder-layout'
import { LADDER_TYPOGRAPHY } from '@root/middleware/shared/utils/ladder-layout/style'

import { DEFAULT_VARIABLE_WIDTH } from '../constants'
import { variableElementText, variableElementWidth } from '../variable-width'

describe('ladder variable element width', () => {
  it('keeps the default for a short name and grows for a long one, never wrapping', () => {
    expect(variableElementWidth('resetAll')).toBe(DEFAULT_VARIABLE_WIDTH)
    expect(variableElementWidth('IO.din[FN_PUMP_RUN_FB].q')).toBe(24 * 7 + 8)
  })

  it("sizes an empty element by the pin's type placeholder", () => {
    expect(variableElementText('', 'UT_I_MEAS')).toBe('(*UT_I_MEAS*)')
    expect(variableElementText(' motor ', 'UT_MOTOR')).toBe('motor')
  })
})

describe('the room a block keeps for its pin variables, in the layout engine', () => {
  const LONG = 'IO.din[FN_PUMP_RUN_FB].q'
  const laidOut = (preset: string) =>
    layoutRung(
      seriesRung('rw', [
        { kind: 'contact', id: 'c1', name: 'a' },
        { kind: 'block', id: 'b1', template: 'TON', instance: 'T1', pins: { PT: preset, ET: 'Elapsed' } },
        { kind: 'coil', id: 'q1', name: 'q' },
      ]),
      EMPTY_LABEL_SOURCE,
    )
  const geometry = (layout: ReturnType<typeof laidOut>, id: string) => {
    const found = layout.nodes.get(id)
    if (found === undefined) throw new Error(`no geometry for ${id}`)
    return found
  }

  it('widens a pin variable box to its whole name on one line', () => {
    const layout = laidOut(LONG)
    expect(geometry(layout, 'b1:PT').width).toBeGreaterThanOrEqual(textWidthPx(LONG, LADDER_TYPOGRAPHY.nameSizePx))
  })

  it('stretches the wire before the block for a long input name and leaves the output side alone', () => {
    const short = laidOut('T#5s')
    const long = laidOut(LONG)
    const growth = geometry(long, 'b1').position.x - geometry(short, 'b1').position.x
    expect(growth).toBeGreaterThan(0)
    expect(geometry(long, 'b1').width).toBe(geometry(short, 'b1').width)
    expect(geometry(long, 'q1').position.x - geometry(long, 'b1').position.x).toBeCloseTo(
      geometry(short, 'q1').position.x - geometry(short, 'b1').position.x,
    )
  })
})
