import type { State } from '../data/store.ts'
import type { AuthoredPR, CIStatus, Review } from '../github/prs.ts'
import type { FeatureLink } from './features.ts'
import type { IssueTracker } from './issue-trackers.ts'
import { requestTime } from './request-time.ts'
import { parentPRs, type Stack, type StackablePR, stacksOf } from './stacks.ts'

export type { CIStatus }

export type ReviewStatus = 'review required' | 'approved' | 'changes requested'

export type AuthoredPRRow = {
  number: number;
  title: string;
  url: string;
  author: string;
  draft: boolean;
  reviewStatus: ReviewStatus;
  // Where each reviewer stands: their standing verdict or comment, most
  // recent first, then everyone a review is still requested from, as GitHub
  // lists them. A reviewer still requested is pending whatever they said
  // before, and a dismissed verdict stands for no one.
  reviewers: ReviewerRow[];
  updatedAgo: string;
  // When it was last updated, which the Updated column sorts by.
  updatedAt: string;
  // Each reviewer's latest review, most recent first.
  reviews: ReviewRow[];
  // Who a review is still requested from: user logins and team slugs.
  pendingReviewers: string[];
  // Its CI status, null when nothing is reported on its latest commit or the
  // token may not read it.
  ciStatus: CIStatus | null;
  // How many levels it is nested under a top-level PR, which is at 0.
  depth: number;
}

// A Feature as its group's heading shows it: its name and its issue, null for
// a Local Markdown Feature, which has none.
export type FeatureHeading = {
  name: string;
  issue: { url: string; number: number } | null;
}

// PRs under the Feature they ship, or under Unfiled when the Feature is null. A
// Stacked PR nested under its Parent PR comes after it, one level deeper,
// before the next PR at the Parent PR's level, and is in its group whatever
// Feature it ships itself.
export type FeatureGroup<Row> = {
  feature: FeatureHeading | null;
  prs: Row[];
}

export type AuthoredPRGroup = FeatureGroup<AuthoredPRRow>

export type ReviewInboxGroup = FeatureGroup<ReviewInboxRow>

export type ReviewRow = {
  reviewer: string;
  state: 'approved' | 'changes requested' | 'commented' | 'dismissed';
  submittedAgo: string;
}

export type ReviewerRow = {
  // A user login, or a team slug when pending.
  reviewer: string;
  state: 'approved' | 'changes requested' | 'commented' | 'pending';
}

const REVIEW_STATES = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes requested',
  COMMENTED: 'commented',
  DISMISSED: 'dismissed',
} as const satisfies Record<Review['state'], ReviewRow['state']>

export type ReviewInboxRow = {
  number: number;
  title: string;
  url: string;
  author: string;
  // Who requested the viewer's review, how long it has waited, and since
  // when, which the Requested column sorts by. Null when the request is too
  // old for the check to have read.
  request: { by: string; ago: string; waitingSince: string } | null;
  // The viewer had already reviewed the PR before this request.
  reRequest: boolean;
  // How many levels it is nested under a top-level PR, which is at 0.
  depth: number;
}

export type RepositoryModel = {
  name: string;
  // The Issue tracker its PRs are grouped by, null when it declares none
  // stunt groups by, which leaves every PR Unfiled.
  issueTracker: IssueTracker | null;
  // How many Authored PRs and Review inbox PRs it holds.
  counts: { authoredPRs: number; reviewInbox: number };
  // Grouped by Feature: Unfiled first, its PRs most recently updated first,
  // then the Features by name, ignoring case, numbers in it by value, those of
  // one name with the most recently updated PR first, each Feature's PRs in
  // Ticket order. The order within a group is that of its top-level PRs, each
  // followed by the PRs stacked on it, those with the same Parent PR by number.
  // A Stacked PR whose Parent PR is not an Authored PR is top-level.
  authoredPRs: AuthoredPRGroup[];
  // Grouped by Feature in a GitHub repository, as Authored PRs are, and all
  // Unfiled elsewhere. Unfiled, and PRs a Feature's Ticket order leaves
  // tied, oldest request first. Stacked PRs are placed as among Authored PRs,
  // top-level when their Parent PR is not in the Review inbox.
  reviewInbox: ReviewInboxGroup[];
}

// One owner's repositories, by name, for the dashboard and the sidebar.
export type OwnerRow = {
  owner: string;
  repositories: Pick<RepositoryModel, 'name' | 'counts'>[];
}

export type PageModel = {
  checkedAt?: string;
  // The repositories, by name.
  repositories: RepositoryModel[];
  // The repositories by owner, owners by name.
  owners: OwnerRow[];
}

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['year', 365 * 24 * 60 * 60],
  ['month', 30 * 24 * 60 * 60],
  ['day', 24 * 60 * 60],
  ['hour', 60 * 60],
  ['minute', 60],
]

const relative = new Intl.RelativeTimeFormat('en', { numeric: 'always' })

// The time since `then`, in its largest whole unit, such as "3 hours ago".
function timeAgo (then: string, now: Date): string {
  const seconds = Math.max(0, (now.getTime() - Date.parse(then)) / 1000)
  for (const [unit, size] of UNITS) {
    if (seconds >= size) return relative.format(-Math.floor(seconds / size), unit)
  }
  return 'just now'
}

const DECISIONS = {
  REVIEW_REQUIRED: 'review required',
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes requested',
} as const satisfies Record<NonNullable<AuthoredPR['reviewDecision']>, ReviewStatus>

// A verdict is a review that approves or requests changes.
function isVerdict (review: Review): boolean {
  return review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED'
}

// Each reviewer's standing review, the PR's author left out: their latest
// review, except that a comment never replaces a verdict. A dismissed verdict
// is no longer one, and GitHub keeps its submission time, so a comment after
// it stands whether it came before or after the dismissal.
function standingReviews (pr: AuthoredPR): Review[] {
  const standing = new Map<string, Review>()
  for (const review of pr.reviews) {
    if (review.author === pr.author) continue
    const current = standing.get(review.author)
    if (review.state === 'COMMENTED' && current !== undefined && isVerdict(current)) continue
    standing.set(review.author, review)
  }
  return [...standing.values()]
}

// GitHub's review decision when it reports one. Otherwise any reviewer
// requesting changes gives changes requested, else any approval gives
// approved, else review required.
function reviewStatus (pr: AuthoredPR, reviews: Review[]): ReviewStatus {
  if (pr.reviewDecision !== null) return DECISIONS[pr.reviewDecision]
  const states = new Set(reviews.map((review) => review.state))
  if (states.has('CHANGES_REQUESTED')) return 'changes requested'
  if (states.has('APPROVED')) return 'approved'
  return 'review required'
}

// Every repository with an Authored PR or a Review inbox PR.
function repositoryNames (state: State): string[] {
  return [...new Set([...state.authoredPRs, ...state.reviewInbox].map((pr) => pr.repository))]
}

function reviewerRows (pr: AuthoredPR, latestFirst: Review[]): ReviewerRow[] {
  const pending = new Set(pr.pendingReviewers)
  const reviewed = latestFirst.flatMap((review): ReviewerRow[] =>
    review.state === 'DISMISSED' || pending.has(review.author)
      ? []
      : [{ reviewer: review.author, state: REVIEW_STATES[review.state] }]
  )
  return [...reviewed, ...pr.pendingReviewers.map((reviewer) => ({ reviewer, state: 'pending' as const }))]
}

function authoredPRRow (pr: AuthoredPR, depth: number, now: Date): AuthoredPRRow {
  const reviews = standingReviews(pr)
  const latestFirst = reviews.toSorted((a, b) => Date.parse(b.submittedAt) - Date.parse(a.submittedAt))
  return {
    number: pr.number,
    title: pr.title,
    url: pr.url,
    author: pr.author,
    draft: pr.draft,
    reviewStatus: reviewStatus(pr, reviews),
    reviewers: reviewerRows(pr, latestFirst),
    updatedAgo: timeAgo(pr.updatedAt, now),
    updatedAt: pr.updatedAt,
    reviews: latestFirst.map((review) => ({
      reviewer: review.author,
      state: REVIEW_STATES[review.state],
      submittedAgo: timeAgo(review.submittedAt, now),
    })),
    pendingReviewers: pr.pendingReviewers,
    ciStatus: pr.ciStatus,
    depth,
  }
}

// Feature names in English order, ignoring case, numbers in them by value, so
// "Feature 2" comes before "Feature 10" on any host.
const FEATURE_NAMES = new Intl.Collator('en', { sensitivity: 'accent', numeric: true })

// The issue number ending an issue's URL. A Local Markdown Feature's id is a
// directory name, which holds no slash, so it never matches.
const ISSUE_NUMBER = /\/issues\/(\d+)$/

// The issue of the Feature with `featureId`, null when that is a Local
// Markdown Feature's slug.
function featureIssue (featureId: string): FeatureHeading['issue'] {
  const number = ISSUE_NUMBER.exec(featureId)?.[1]
  return number === undefined ? null : { url: featureId, number: Number(number) }
}

// `prs`, one tab's, under the Feature whose Ticket `links` them, the Features
// by name, in `FEATURE_NAMES` order, those of one name with the most recently
// updated PR first, each Feature's PRs in Ticket order, those not among its
// Tickets last. The PRs no Ticket links are Unfiled, first. PRs Ticket order
// leaves tied, and Unfiled PRs, are in `order`. All of this places top-level
// PRs: a Stacked PR whose Parent PR, in `parents`, is among `prs` follows it in
// its group, whatever links the Stacked PR itself, and counts there as one of
// the group's PRs when the most recently updated is looked for.
function featureGroups<PR extends StackablePR & { updatedAt: string }, Row> (
  prs: PR[],
  parents: Map<number, number>,
  links: FeatureLink[],
  order: (a: PR, b: PR) => number,
  row: (pr: PR, depth: number) => Row
): FeatureGroup<Row>[] {
  const linked = new Map(links.map((link) => [link.number, link]))
  const ticketOrder = ({ top }: Stack<PR>) => linked.get(top.number)?.ticketOrder ?? Number.POSITIVE_INFINITY
  const topOrder = (a: Stack<PR>, b: Stack<PR>) => order(a.top, b.top)
  const lastUpdated = (stacks: Stack<PR>[]) =>
    Math.max(...stacks.flatMap(({ prs }) => prs.map(({ pr }) => Date.parse(pr.updatedAt))))
  const rows = (stacks: Stack<PR>[]) => stacks.flatMap(({ prs }) => prs.map(({ pr, depth }) => row(pr, depth)))
  const features = new Map<string, { heading: FeatureHeading; stacks: Stack<PR>[] }>()
  const unfiled: Stack<PR>[] = []
  for (const stack of stacksOf(prs, parents)) {
    const link = linked.get(stack.top.number)
    if (link === undefined) unfiled.push(stack)
    else {
      const feature = features.get(link.featureId) ?? {
        heading: { name: link.featureName, issue: featureIssue(link.featureId) },
        stacks: [],
      }
      features.set(link.featureId, { ...feature, stacks: [...feature.stacks, stack] })
    }
  }
  const groups = [...features.values()]
    .toSorted(
      (a, b) => FEATURE_NAMES.compare(a.heading.name, b.heading.name) || lastUpdated(b.stacks) - lastUpdated(a.stacks)
    )
    .map(({ heading, stacks }) => ({
      feature: heading,
      // Infinity minus Infinity is NaN, which leaves two PRs to `order`.
      prs: rows(stacks.toSorted((a, b) => ticketOrder(a) - ticketOrder(b) || topOrder(a, b))),
    }))
  return unfiled.length === 0 ? groups : [{ feature: null, prs: rows(unfiled.toSorted(topOrder)) }, ...groups]
}

// `repositories`, in order, under their owners, owners by name.
function owners (repositories: RepositoryModel[]): OwnerRow[] {
  const rows = new Map<string, OwnerRow>()
  for (const { name, counts } of repositories) {
    const owner = name.slice(0, name.indexOf('/'))
    let row = rows.get(owner)
    if (row === undefined) {
      row = { owner, repositories: [] }
      rows.set(owner, row)
    }
    row.repositories.push({ name, counts })
  }
  return [...rows.values()].sort((a, b) => a.owner.localeCompare(b.owner))
}

export function pageModel (state: State, now: Date): PageModel {
  const repositories = repositoryNames(state).map((name): RepositoryModel => {
    const authoredPRs = state.authoredPRs.filter((pr) => pr.repository === name)
    const reviewInbox = state.reviewInbox.filter((pr) => pr.repository === name)
    const issueTracker = state.issueTrackers[name] ?? null
    const links = state.featureLinks[name] ?? []
    // Among both tabs' PRs, so a PR's Parent PR is the same on either tab.
    const parents = parentPRs([...authoredPRs, ...reviewInbox])
    return {
      name,
      issueTracker,
      counts: { authoredPRs: authoredPRs.length, reviewInbox: reviewInbox.length },
      authoredPRs: featureGroups(
        authoredPRs,
        parents,
        links,
        (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
        (pr, depth) => authoredPRRow(pr, depth, now)
      ),
      // Only a GitHub repository groups its Review inbox by Feature.
      reviewInbox: featureGroups(
        reviewInbox,
        parents,
        issueTracker === 'GitHub' ? links : [],
        (a, b) => requestTime(a) - requestTime(b),
        (pr, depth) => ({
          number: pr.number,
          title: pr.title,
          url: pr.url,
          author: pr.author,
          request:
            pr.request === null
              ? null
              : {
                  by: pr.request.by,
                  ago: timeAgo(pr.request.waitingSince, now),
                  waitingSince: pr.request.waitingSince,
                },
          reRequest: pr.reRequest,
          depth,
        })
      ),
    }
  })
  repositories.sort((a, b) => a.name.localeCompare(b.name))

  return { checkedAt: state.checkedAt, repositories, owners: owners(repositories) }
}
