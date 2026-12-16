import type { RepositoryModel } from '../stunt/page-model.ts'
import { type RepositoryTab, repositoryHref, TAB_PARAM } from './repository-href.ts'

export type RepositoryTabRow = {
  tab: RepositoryTab;
  label: string;
  // How many PRs the tab's list holds.
  count: number;
  // The repository's page open on this tab.
  href: string;
  selected: boolean;
  // Whether the tab can't be selected: exactly when its count is zero.
  disabled: boolean;
}

type Counts = RepositoryModel['counts']

const TABS: { tab: RepositoryTab; label: string; count: keyof Counts }[] = [
  { tab: 'authored-prs', label: 'Authored PRs', count: 'authoredPRs' },
  { tab: 'review-inbox', label: 'Review inbox', count: 'reviewInbox' },
]

// The tab a repository page's URL asks for: a single tab parameter of
// review-inbox in `searchParams` asks for Review inbox, and anything else, or
// none, asks for Authored PRs.
export function urlTab (searchParams: URLSearchParams): RepositoryTab {
  const tabParams = searchParams.getAll(TAB_PARAM)
  return tabParams.length === 1 && tabParams[0] === 'review-inbox' ? 'review-inbox' : 'authored-prs'
}

// A repository page's tabs, Authored PRs then Review inbox, selecting the tab
// the URL asks for, unless that tab has no PRs and the other has some: then
// the other is selected. A tab with no PRs is disabled.
export function repositoryTabs ({
  name,
  counts,
  searchParams,
}: {
  name: string;
  counts: Counts;
  searchParams: URLSearchParams;
}): RepositoryTabRow[] {
  const rows = TABS.map(({ tab, label, count }) => ({
    tab,
    label,
    count: counts[count],
    href: repositoryHref(name, tab),
    disabled: counts[count] === 0,
  }))
  const asked = urlTab(searchParams)
  const selected = rows.some((row) => row.tab === asked && row.disabled)
    ? (rows.find((row) => !row.disabled)?.tab ?? asked)
    : asked
  return rows.map((row) => ({ ...row, selected: row.tab === selected }))
}
