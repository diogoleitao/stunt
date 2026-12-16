import type {
  AuthoredPRGroup,
  AuthoredPRRow,
  FeatureGroup,
  ReviewInboxGroup,
  ReviewInboxRow,
} from '../stunt/page-model.ts'
import { requestTime } from '../stunt/request-time.ts'

// A table's sort by one of its sortable columns, or null for the default
// order.
export type Sort<Column extends string> = { column: Column; direction: 'descending' | 'ascending' } | null

// The sort after clicking `column`'s header: descending, then ascending, then
// the default order. Another column starts at descending.
export function nextSort<Column extends string> (sort: Sort<Column>, column: Column): Sort<Column> {
  if (sort?.column !== column) return { column, direction: 'descending' }
  return sort.direction === 'descending' ? { column, direction: 'ascending' } : null
}

export type AuthoredPRColumn = 'pr' | 'updated'

export type ReviewInboxColumn = 'pr' | 'requested'

// A group's `prs` split before each top-level PR, so each part is one followed
// by the PRs stacked on it.
function stacks<Row extends { depth: number }> (prs: Row[]): Row[][] {
  const parts: Row[][] = []
  for (const pr of prs) {
    if (pr.depth === 0) parts.push([pr])
    else parts.at(-1)?.push(pr)
  }
  return parts
}

// `groups` with each group's top-level PRs ordered by `sort`, by the number
// `keys` give the sorted column, ties in the default order, each followed by
// the PRs stacked on it, as they were. The groups keep their order.
function sortedGroups<Row extends { depth: number }, Column extends string> (
  groups: FeatureGroup<Row>[],
  sort: Sort<Column>,
  keys: Record<Column, (row: Row) => number>
): FeatureGroup<Row>[] {
  if (sort === null) return groups
  const key = keys[sort.column]
  const sign = sort.direction === 'descending' ? -1 : 1
  return groups.map((group) => ({
    ...group,
    // Infinity minus Infinity is NaN, which sorting takes as a tie.
    prs: stacks(group.prs).toSorted(([a], [b]) => sign * (key(a) - key(b))).flat(),
  }))
}

// A repository's Authored PRs ordered by `sort` within their groups.
export function sortedAuthoredPRs (groups: AuthoredPRGroup[], sort: Sort<AuthoredPRColumn>): AuthoredPRGroup[] {
  return sortedGroups(groups, sort, {
    pr: (row: AuthoredPRRow) => row.number,
    updated: (row: AuthoredPRRow) => Date.parse(row.updatedAt),
  })
}

// A repository's Review inbox ordered by `sort` within its groups, Requested
// in `requestTime` order, as the default order is.
export function sortedReviewInbox (groups: ReviewInboxGroup[], sort: Sort<ReviewInboxColumn>): ReviewInboxGroup[] {
  return sortedGroups(groups, sort, {
    pr: (row: ReviewInboxRow) => row.number,
    requested: requestTime,
  })
}
