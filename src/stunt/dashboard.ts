import type { PRRef, ReviewedPR, ReviewInboxPR } from '../github/prs.ts'
import { latestUpdateFirst } from './latest-update.ts'
import type { AuthoredPRRow, CIStatus, ReviewerRow } from './page-model.ts'
import { requestTime } from './request-time.ts'

// What a badge says of its PR, and the kind of thing it says, which its
// colour shows.
export type DashboardBadge = {
  kind:
    | 'merge conflict'
    | 'changes requested'
    | 'review requested'
    | 'comment'
    | 'no one requested'
    | 'approved'
    | 'waiting';
  text: string;
}

// A PR as the dashboard shows it.
export type DashboardPR = {
  number: number;
  title: string;
  url: string;
  // Its CI status, null when it has none.
  ciStatus: CIStatus | null;
  badges: DashboardBadge[];
}

export type DashboardRepository = {
  name: string;
  // Whether it has a page in stunt: one with only Reviewed PRs has none.
  hasPage: boolean;
  prs: DashboardPR[];
}

export type DashboardColumn = {
  // How many PRs it holds.
  count: number;
  // The repositories with PRs in it, in the sidebar's order.
  repositories: DashboardRepository[];
}

// The dashboard's columns. Each PR that is not a draft is in at most one.
export type Dashboard = {
  needsAttention: DashboardColumn;
  waitingOnOthers: DashboardColumn;
  toMerge: DashboardColumn;
}

// An Authored PR's row, with what only the dashboard shows of it, and without
// its place in a stack, which the dashboard does not show.
export type DashboardAuthoredPR = Omit<AuthoredPRRow, 'depth'> & {
  repository: string;
  mergeConflict: boolean;
  // Whether a review is also requested from someone the token may not read.
  unreadableRequest: boolean;
}

// A PR with its repository and the column it is in.
type Placed = { repository: string; column: keyof Dashboard; pr: DashboardPR }

function placed (
  { repository, number, title, url }: PRRef & { title: string; url: string },
  column: keyof Dashboard,
  badges: DashboardBadge[],
  ciStatus: CIStatus | null = null
): Placed {
  return { repository, column, pr: { number, title, url, ciStatus, badges } }
}

// `text` with `names` after it, such as "Approved by user-2, user-4", and
// alone when there are none.
function by (text: string, names: string[]): string {
  return names.length === 0 ? text : `${text} by ${names.join(', ')}`
}

// An Authored PR in the column its state on GitHub gives it, with the badges
// that say why.
function placedAuthoredPR (pr: DashboardAuthoredPR): Placed {
  const reviewersWho = (state: ReviewerRow['state']) =>
    pr.reviewers.filter((reviewer) => reviewer.state === state).map(({ reviewer }) => reviewer)
  const changesRequested = reviewersWho('changes requested')
  const comments = reviewersWho('commented')
  const named = reviewersWho('pending')
  const pending = named.length === 0 && pr.unreadableRequest ? ['a reviewer'] : named
  const approved = pr.reviewStatus === 'approved'

  const needsChanges = pr.mergeConflict || changesRequested.length > 0

  const columnOf = (): keyof Dashboard => {
    if (pr.ciStatus === 'failing' || needsChanges) return 'needsAttention'
    if (approved) return 'toMerge'
    if (comments.length > 0 || pending.length === 0) return 'needsAttention'
    return 'waitingOnOthers'
  }
  const column = columnOf()

  // It can be approved with no approval standing, such as once its only
  // approver is requested again, and then names no one.
  const approval: DashboardBadge = { kind: 'approved', text: by('Approved', reviewersWho('approved')) }
  const comment: DashboardBadge[] = comments.length === 0 ? [] : [{ kind: 'comment', text: by('Comment', comments) }]
  const waiting = (text: string): DashboardBadge[] =>
    pending.length === 0 ? [] : [{ kind: 'waiting', text: `${text} on ${pending.join(', ')}` }]

  const badges = (): DashboardBadge[] => {
    if (column === 'toMerge') return [approval, ...comment, ...waiting('Still waiting')]
    // Only its failing CI, which its dot shows, keeps it out of To merge.
    if (approved && !needsChanges) return [approval]
    const reasons: DashboardBadge[] = []
    if (pr.mergeConflict) reasons.push({ kind: 'merge conflict', text: 'Merge conflict' })
    if (changesRequested.length > 0) {
      reasons.push({ kind: 'changes requested', text: by('Changes requested', changesRequested) })
    }
    reasons.push(...comment)
    if (!approved && [changesRequested, comments, pending].every((names) => names.length === 0)) {
      reasons.push({ kind: 'no one requested', text: 'No one requested' })
    }
    // With no reason, it waits on others, or would but for its failing CI.
    return reasons.length > 0 ? reasons : waiting('Waiting')
  }

  return placed(pr, column, badges(), pr.ciStatus)
}

// A Review inbox PR, with who requested the review, or no one when the
// request is too old for the check to have read.
function placedReviewInboxPR (pr: ReviewInboxPR): Placed {
  const text = by(pr.reRequest ? 'Re-requested' : 'Review requested', pr.request === null ? [] : [pr.request.by])
  return placed(pr, 'needsAttention', [{ kind: 'review requested', text }])
}

// A Reviewed PR, which waits on its author.
function placedReviewedPR (pr: ReviewedPR): Placed {
  return placed(pr, 'waitingOnOthers', [{ kind: 'waiting', text: `Waiting on ${pr.author}` }])
}

// Repositories by owner, then by name, as the sidebar orders them.
function byOwnerThenName (a: { name: string }, b: { name: string }): number {
  const owner = (name: string) => name.slice(0, name.indexOf('/'))
  return owner(a.name).localeCompare(owner(b.name)) || a.name.localeCompare(b.name)
}

// The PRs of `prs` in `column`, in order, under their repositories, those
// `withPage` having a page in stunt.
function dashboardColumn (prs: Placed[], column: keyof Dashboard, withPage: Set<string>): DashboardColumn {
  const inColumn = prs.filter((candidate) => candidate.column === column)
  const repositories = new Map<string, DashboardPR[]>()
  for (const { repository, pr } of inColumn) {
    repositories.set(repository, [...(repositories.get(repository) ?? []), pr])
  }
  return {
    count: inColumn.length,
    repositories: [...repositories]
      .map(([name, prs]) => ({ name, hasPage: withPage.has(name), prs }))
      .sort(byOwnerThenName),
  }
}

// The dashboard of the viewer's PRs, drafts left out. `withPage` names the
// repositories with a page in stunt. In a column, a repository's Review inbox
// PRs come first, oldest request first, then its Authored PRs, then its
// Reviewed PRs, each most recently updated first.
export function dashboard ({
  authoredPRs,
  reviewInbox,
  reviewedPRs,
  withPage,
}: {
  authoredPRs: DashboardAuthoredPR[];
  reviewInbox: ReviewInboxPR[];
  reviewedPRs: ReviewedPR[];
  withPage: Set<string>;
}): Dashboard {
  const prs = [
    // The Review inbox holds no drafts.
    ...reviewInbox.toSorted((a, b) => requestTime(a) - requestTime(b)).map(placedReviewInboxPR),
    ...authoredPRs.filter((pr) => !pr.draft).sort(latestUpdateFirst).map(placedAuthoredPR),
    ...reviewedPRs.filter((pr) => !pr.draft).sort(latestUpdateFirst).map(placedReviewedPR),
  ]
  return {
    needsAttention: dashboardColumn(prs, 'needsAttention', withPage),
    waitingOnOthers: dashboardColumn(prs, 'waitingOnOthers', withPage),
    toMerge: dashboardColumn(prs, 'toMerge', withPage),
  }
}
