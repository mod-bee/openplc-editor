import type { ProjectSearchMatch } from '../../../utils/PLC/project-search'

export type { ProjectSearchMatch }

/**
 * A place in the project that Go to opens: a POU (a Ladder rung and element, an FBD element, an ST / IL line,
 * or a row of its variable table), or the global variables (a row of them).
 */
export type RevealTarget =
  | {
      kind: 'pou'
      pou: string
      rungId?: string
      nodeId?: string
      line?: number
      column?: number
      /** A row of the POU's variable table. */
      variable?: string
      /** The block whose pin the place is on, and that pin: highlighted on the block. */
      blockId?: string
      pin?: string
    }
  | { kind: 'globals'; variable?: string; list?: string }

/** One search, kept with every occurrence it found: the count is the list's length. */
export type ProjectSearchEntry = {
  searchID: string
  searchQuery: string
  projectName: string
  matches: ProjectSearchMatch[]
  searchCounts: number
}

export type SearchState = {
  searchQuery: string
  searchResults: ProjectSearchEntry[]
  sensitiveCase: boolean
  regularExpression: boolean
  /** The last Go to, for the editor of its POU to scroll to and select; `seq` makes a repeat a new request. */
  revealTarget: (RevealTarget & { seq: number }) | null
  /** What the Cross references panel shows: a name as written in a POU (none: a global's name). */
  xrefRequest: { pou?: string; expression: string; seq: number } | null
  /** Bumped by each Find in Project that committed results; 0 until the first. */
  revealRequestId: number
}

export type SearchActions = {
  setSearchQuery: (query: string) => void
  setSearchResults: (project: ProjectSearchEntry) => void
  setSensitiveCase: (sensitiveCase: boolean) => void
  setRegularExpression: (regularExpression: boolean) => void
  removeSearchResult: (itemID: string) => void
  revealInProject: (target: RevealTarget) => void
  showCrossReferences: (request: { pou?: string; expression: string }) => void
  /** End the Go to highlight (a click in the diagram). */
  clearReveal: () => void
  closeCrossReferences: () => void
  clearSearch: () => void
  /** Asks the workspace to show the Search results. */
  requestReveal: () => void
}

export type SearchSlice = SearchState & { searchActions: SearchActions }
