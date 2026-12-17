import { hasStringName, safeUpper } from '../safe-upper'
import { getBranchNameFeedback, sanitizeBranchName } from '../sanitize-branch-name'

describe('sanitizeBranchName', () => {
  it('keeps a valid name and gives nothing for an empty one', () => {
    expect(sanitizeBranchName('feature/motor-control')).toBe('feature/motor-control')
    expect(sanitizeBranchName('')).toBe('')
  })

  it('applies each git ref rule', () => {
    expect(sanitizeBranchName('my branch')).toBe('my-branch')
    expect(sanitizeBranchName('café')).toBe('cafe')
    expect(sanitizeBranchName('a漢字b')).toBe('ab')
    expect(sanitizeBranchName('a~b^c:d?e*f[g]h\\i')).toBe('a-b-c-d-e-f-g-h-i')
    expect(sanitizeBranchName('a..b')).toBe('a-b')
    expect(sanitizeBranchName('a@{b')).toBe('a-b')
    expect(sanitizeBranchName('./-name-/.')).toBe('name')
    expect(sanitizeBranchName('topic.LOCK')).toBe('topic')
    expect(sanitizeBranchName('x'.repeat(300))).toHaveLength(255)
  })
})

describe('getBranchNameFeedback', () => {
  it('reports an unchanged name with no notes', () => {
    expect(getBranchNameFeedback('main')).toEqual({ sanitized: 'main', changed: false, notes: [], error: null })
  })

  it('lists one note per rule applied, in a fixed order', () => {
    const feedback = getBranchNameFeedback('é name..x')
    expect(feedback.sanitized).toBe('e-name-x')
    expect(feedback.changed).toBe(true)
    expect(feedback.notes).toEqual([
      "Spaces will be replaced with '-'.",
      'Accent marks will be stripped (e.g. "é" → "e").',
      "Sequences of '.' will be replaced with '-'.",
    ])
  })

  it('says when nothing valid is left', () => {
    expect(getBranchNameFeedback('漢字').error).toBe('No valid characters left after sanitization.')
    expect(getBranchNameFeedback('   ').error).toBeNull()
  })
})

describe('safeUpper and hasStringName', () => {
  beforeEach(() => jest.spyOn(console, 'warn').mockImplementation(() => undefined))
  afterEach(() => jest.restoreAllMocks())

  it('uppercases a string and gives an empty string for anything else', () => {
    expect(safeUpper('main')).toBe('MAIN')
    expect(safeUpper(undefined)).toBe('')
    expect(safeUpper(7)).toBe('')
  })

  it('keeps only entries with a non-empty string name', () => {
    const entries: Array<{ name?: unknown }> = [{ name: 'A' }, { name: '' }, {}, { name: 3 }]
    expect(entries.filter(hasStringName).map((entry) => entry.name)).toEqual(['A'])
  })
})
