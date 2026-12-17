import type { GitHubClient } from './client.ts'
import { dataOf, type GraphQLError } from './graphql.ts'

export type AuthoredPR = {
  repository: string;
  number: number;
  title: string;
  url: string;
  author: string;
  draft: boolean;
  updatedAt: string;
  // GitHub's own Review status, absent when the repository requires no reviews.
  reviewDecision: ReviewDecision | null;
  // Submitted reviews, oldest first. Pending reviews are left out.
  reviews: Review[];
  // Who a review is still requested from: user logins and team slugs.
  pendingReviewers: string[];
  // Whether a review is also still requested from someone the token may not
  // read, such as a team, whom `pendingReviewers` leaves out.
  unreadableRequest: boolean;
  // The issue its body names as its Ticket, null when it names none.
  ticket: number | null;
  // Its CI status, null when nothing is reported on its latest commit or the
  // token may not read it.
  ciStatus: CIStatus | null;
  // Whether it has a merge conflict, by GitHub's last answer. Null when
  // GitHub has not worked it out.
  mergeConflict: boolean | null;
  // Null when saved by a check that did not read them.
  branches: Branches | null;
}

export type CIStatus = 'passing' | 'pending' | 'failing'

// The branches of a PR, by name: the one it merges into, in its own
// repository, and the one it merges, which is in a fork when `fromFork`, and
// the repository's default branch when `fromDefault`, false when the token may
// not read which branch that is.
export type Branches = { base: string; head: string; fromFork: boolean; fromDefault: boolean }

// An open PR with a direct Review request still pending for the viewer.
export type ReviewInboxPR = {
  repository: string;
  number: number;
  title: string;
  url: string;
  author: string;
  updatedAt: string;
  // The issue its body names as its Ticket, null when it names none.
  ticket: number | null;
  // The latest Review request for the viewer: who made it, when, and since
  // when it has waited, which is when the PR was last marked ready if that
  // came later. Null when the request is older than the events the query
  // reads.
  request: { by: string; requestedAt: string; waitingSince: string } | null;
  // Whether the viewer had submitted a review before the latest request.
  reRequest: boolean;
  // Null when saved by a check that did not read them.
  branches: Branches | null;
}

// An open PR someone else authored, drafts included, where the viewer's
// standing review is changes requested or a comment, with no direct Review
// request pending for the viewer.
export type ReviewedPR = {
  repository: string;
  number: number;
  title: string;
  url: string;
  author: string;
  draft: boolean;
  updatedAt: string;
}

export type ReviewDecision = 'REVIEW_REQUIRED' | 'APPROVED' | 'CHANGES_REQUESTED'

export type Review = {
  // GitHub's own id, which stays the same when the author is renamed.
  id: string;
  author: string;
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED';
  submittedAt: string;
}

// GitHub's largest page. A check makes one query, and more only when a page
// overflows.
const PAGE_SIZE = 100

// A PR by its repository and number.
export type PRRef = { repository: string; number: number }

// The searches of one check: every open PR the viewer authored, drafts
// included, whoever is assigned to it, every open PR with a Review request
// for the viewer, and every open PR of someone else's the viewer reviewed.
const AUTHORED_SEARCH = 'is:pr is:open author:@me'
const INBOX_SEARCH = 'is:pr is:open user-review-requested:@me'
const REVIEWED_SEARCH = 'is:pr is:open reviewed-by:@me -author:@me'

// What is read of a PR: `AuthoredPR` for an Authored PR, `InboxPR`, with its
// Review request events, for a Review inbox PR, and `PR` alone for a Reviewed
// PR. `GroupedPR` is what the first two share.
const PR_FRAGMENTS = `fragment AuthoredPR on PullRequest {
  ...GroupedPR
  reviewDecision
  mergeable
  commits(last: 1) {
    nodes {
      commit {
        statusCheckRollup { state }
      }
    }
  }
}

fragment InboxPR on PullRequest {
  ...GroupedPR
  timelineItems(last: 100, itemTypes: [REVIEW_REQUESTED_EVENT]) {
    nodes {
      ... on ReviewRequestedEvent {
        createdAt
        actor { login }
        requestedReviewer {
          __typename
          ... on Actor { login }
          ... on Team { combinedSlug }
        }
      }
    }
  }
  readyEvents: timelineItems(last: 1, itemTypes: [READY_FOR_REVIEW_EVENT]) {
    nodes {
      ... on ReadyForReviewEvent { createdAt }
    }
  }
}

fragment GroupedPR on PullRequest {
  ...PR
  body
  repository { defaultBranchRef { name } }
  baseRefName
  headRefName
  isCrossRepository
}

fragment PR on PullRequest {
  number
  state
  isDraft
  title
  url
  updatedAt
  author { login }
  repository { nameWithOwner }
  reviews(last: 100) {
    nodes {
      id
      state
      submittedAt
      author { login }
    }
  }
  reviewRequests(first: 100) {
    nodes {
      requestedReviewer {
        __typename
        ... on Actor { login }
        ... on Team { combinedSlug }
      }
    }
  }
}`

// One check: the viewer and every search. The search index lags behind
// merges, closes, and withdrawn requests, so each PR's own state and pending
// requests are fetched too. A page that overflows is followed by querying
// only its own search. Review threads are not asked for: those of every
// reviewed PR would spend GitHub's hourly rate limit in minutes.
const CHECK_QUERY = `query Check($first: Int!, $authored: Boolean!, $authoredSearch: String!, $authoredAfter: String, $inbox: Boolean!, $inboxSearch: String!, $inboxAfter: String, $reviewed: Boolean!, $reviewedSearch: String!, $reviewedAfter: String) {
  viewer { login }
  authored: search(query: $authoredSearch, type: ISSUE, first: $first, after: $authoredAfter) @include(if: $authored) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest { ...AuthoredPR }
    }
  }
  inbox: search(query: $inboxSearch, type: ISSUE, first: $first, after: $inboxAfter) @include(if: $inbox) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest { ...InboxPR }
    }
  }
  reviewed: search(query: $reviewedSearch, type: ISSUE, first: $first, after: $reviewedAfter) @include(if: $reviewed) {
    pageInfo { hasNextPage endCursor }
    nodes {
      ... on PullRequest { ...PR }
    }
  }
}

${PR_FRAGMENTS}`

// One PR check: the viewer and the PR, with all that is read of any PR, since
// whose it is is not known yet.
const PR_QUERY = `query PR($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) { ...AuthoredPR ...InboxPR }
  }
}

${PR_FRAGMENTS}`

type RequestedReviewer =
  | { __typename: 'User' | 'Bot' | 'Mannequin'; login: string }
  | { __typename: 'Team'; combinedSlug: string }
  | null

type ReviewNode =
  | { id: string; state: Review['state']; submittedAt: string; author: { login: string } | null }
  | { id: string; state: 'PENDING'; submittedAt: null; author: { login: string } | null }

// What every search asks of a PR.
type PRNode = {
  number: number;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  title: string;
  url: string;
  updatedAt: string;
  author: { login: string } | null;
  repository: { nameWithOwner: string };
  reviews: { nodes: ReviewNode[] };
  reviewRequests: { nodes: { requestedReviewer: RequestedReviewer }[] };
}

// A PR a repository page shows, with what places it there: the body naming
// its Ticket, and its branches.
type GroupedNode = PRNode & {
  body: string;
  // Its default branch is null when the token may not read it.
  repository: { defaultBranchRef: { name: string } | null };
  baseRefName: string;
  headRefName: string;
  // Whether the head branch is in a fork.
  isCrossRepository: boolean;
}

type AuthoredNode = GroupedNode & {
  reviewDecision: ReviewDecision | null;
  // GitHub works out merge conflicts on demand, and answers UNKNOWN until it
  // has.
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
  // The latest commit, with the combined state of every CI run and commit
  // status on it, null when none is reported. Either is null when the token
  // may not read it.
  commits: { nodes: ({ commit: { statusCheckRollup: { state: RollupState } | null } } | null)[] };
}

type RollupState = 'SUCCESS' | 'PENDING' | 'EXPECTED' | 'FAILURE' | 'ERROR'

const CI_STATUSES = {
  SUCCESS: 'passing',
  PENDING: 'pending',
  EXPECTED: 'pending',
  FAILURE: 'failing',
  ERROR: 'failing',
} as const satisfies Record<RollupState, CIStatus>

// The CI status of a PR's latest commit, null when nothing is reported on it
// or the token may not read it.
function ciStatus (node: AuthoredNode): CIStatus | null {
  const rollup = node.commits.nodes.at(-1)?.commit.statusCheckRollup
  return rollup == null ? null : CI_STATUSES[rollup.state]
}

type InboxNode = GroupedNode & {
  timelineItems: {
    nodes: { createdAt: string; actor: { login: string } | null; requestedReviewer: RequestedReviewer }[];
  };
  // When the PR was last marked ready for review, if ever.
  readyEvents: { nodes: { createdAt: string }[] };
}

// A search's page. A PR the token may not read is null.
type SearchPage<Node> = {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: (Node | null)[];
}

type CheckData = {
  viewer: { login: string };
  authored?: SearchPage<AuthoredNode>;
  inbox?: SearchPage<InboxNode>;
  reviewed?: SearchPage<PRNode>;
}

// Whether `key`, the start of an error's path, is one of a check's searches.
function isSearch (key: string | number | undefined): boolean {
  return key === 'authored' || key === 'inbox' || key === 'reviewed'
}

type PRData = {
  viewer: { login: string };
  repository: { pullRequest: (AuthoredNode & InboxNode) | null } | null;
}

// Whether GitHub refused to let the token read a PR's latest commit or the CI
// results on it, which are read only for its CI status.
function isCIStatusForbidden (error: GraphQLError): boolean {
  return error.type === 'FORBIDDEN' && error.path?.includes('commits') === true
}

// Whether GitHub refused to let the token read one PR a search found, such as
// one in an organization enforcing SAML the token is not authorized for.
function isSearchedPRForbidden (error: GraphQLError): boolean {
  const path = error.path ?? []
  return (
    error.type === 'FORBIDDEN' &&
    path.length === 3 &&
    isSearch(path[0]) &&
    path[1] === 'nodes' &&
    typeof path[2] === 'number'
  )
}

// Whether GitHub refused to let the token read one reviewer a review is
// requested from on a PR a search found or a PR check asked for, such as a
// team it may not read.
function isRequestedReviewerForbidden (error: GraphQLError): boolean {
  const path = error.path ?? []
  return (
    error.type === 'FORBIDDEN' &&
    (isSearch(path[0]) || path[0] === 'repository') &&
    path.at(-1) === 'requestedReviewer'
  )
}

// Whether GitHub refused to let the token read the default branch of a PR's
// repository, which is read only to tell whether the PR is from it.
function isDefaultBranchForbidden (error: GraphQLError): boolean {
  return error.type === 'FORBIDDEN' && error.path?.includes('defaultBranchRef') === true
}

// Whether GitHub does not find the PR of a PR check, or its repository, or the
// viewer can no longer see it.
function isPRNotFound (error: GraphQLError): boolean {
  return error.type === 'NOT_FOUND' && error.path?.[0] === 'repository'
}

// The errors a check leaves out: the PR, or the part of it GitHub refused, is
// null in their place.
function isIgnored (error: GraphQLError): boolean {
  return (
    isCIStatusForbidden(error) ||
    isSearchedPRForbidden(error) ||
    isRequestedReviewerForbidden(error) ||
    isDefaultBranchForbidden(error)
  )
}

// The errors a PR check leaves out, the same way. A PR the token may not read
// fails it, so what the last check saw of the PR stays.
function isIgnoredInPR (error: GraphQLError): boolean {
  return (
    isCIStatusForbidden(error) ||
    isRequestedReviewerForbidden(error) ||
    isDefaultBranchForbidden(error) ||
    isPRNotFound(error)
  )
}

// A response's data with the viewer, failing on any error but those `ignored`.
function viewerDataOf<Data extends { viewer: { login: string } }> (
  body: unknown,
  ignored: (error: GraphQLError) => boolean
): Data {
  const data = dataOf<Data>(body, ignored)
  if (data?.viewer === undefined) throw new Error('GitHub GraphQL response has no viewer')
  return data
}

// A check query's data, and the errors on the PRs its searches skipped.
function decode (body: unknown): { data: CheckData; skipped: GraphQLError[] } {
  const data = viewerDataOf<CheckData>(body, isIgnored)
  const { errors = [] } = body as { errors?: GraphQLError[] }
  return { data, skipped: errors.filter(isSearchedPRForbidden) }
}

// One search's paging: whether it has another page, and the cursor to ask
// for it after.
type Paging = { more: boolean; after: string | null }

function follow<Node> (paging: Paging, page: SearchPage<Node> | undefined, into: Node[]): void {
  if (page === undefined) throw new Error('GitHub GraphQL response has no search results')
  into.push(...page.nodes.filter((node) => node !== null))
  paging.more = page.pageInfo.hasNextPage
  paging.after = page.pageInfo.endCursor
}

// A deleted account shows as GitHub's ghost user.
function login (actor: { login: string } | null): string {
  return actor?.login ?? 'ghost'
}

function submittedReviews (node: PRNode): Review[] {
  return node.reviews.nodes.flatMap((review) =>
    review.state === 'PENDING'
      ? []
      : [{ id: review.id, author: login(review.author), state: review.state, submittedAt: review.submittedAt }]
  )
}

// The line by which a PR's body names its Ticket, in any case, as GitHub
// reads `closes #N`. Any other mention of an issue does not name it.
const TICKET_LINE = /^(?:Closes|Part of) #(\d+)\b/im

// The issue a PR's body names as its Ticket, by its first Ticket line.
function ticket (node: GroupedNode): number | null {
  const number = TICKET_LINE.exec(node.body)?.[1]
  return number === undefined ? null : Number(number)
}

function branches (node: GroupedNode): Branches {
  return {
    base: node.baseRefName,
    head: node.headRefName,
    fromFork: node.isCrossRepository,
    fromDefault: !node.isCrossRepository && node.headRefName === node.repository.defaultBranchRef?.name,
  }
}

function authoredPR (node: AuthoredNode): AuthoredPR {
  return {
    repository: node.repository.nameWithOwner,
    number: node.number,
    title: node.title,
    url: node.url,
    author: login(node.author),
    draft: node.isDraft,
    updatedAt: node.updatedAt,
    reviewDecision: node.reviewDecision,
    reviews: submittedReviews(node),
    // A request whose reviewer the viewer cannot see has no reviewer.
    pendingReviewers: node.reviewRequests.nodes.flatMap(({ requestedReviewer: reviewer }) => {
      if (reviewer === null) return []
      return [reviewer.__typename === 'Team' ? reviewer.combinedSlug : reviewer.login]
    }),
    unreadableRequest: node.reviewRequests.nodes.some(({ requestedReviewer }) => requestedReviewer === null),
    ticket: ticket(node),
    ciStatus: ciStatus(node),
    mergeConflict: node.mergeable === 'UNKNOWN' ? null : node.mergeable === 'CONFLICTING',
    branches: branches(node),
  }
}

// Whether a review is requested from the viewer directly, not through a team.
function isViewer (reviewer: RequestedReviewer, viewer: string): boolean {
  return reviewer !== null && reviewer.__typename === 'User' && reviewer.login === viewer
}

// Whether a direct Review request is still pending for the viewer.
function isRequested (node: PRNode, viewer: string): boolean {
  return node.reviewRequests.nodes.some(({ requestedReviewer }) => isViewer(requestedReviewer, viewer))
}

// The latest direct Review request event for the viewer, if the query read it.
function latestRequest (node: InboxNode, viewer: string) {
  return node.timelineItems.nodes.findLast(({ requestedReviewer }) => isViewer(requestedReviewer, viewer))
}

// A request made while the PR was a draft waits from when the PR was marked
// ready.
function waitingSince (requestedAt: string, readyAt: string | undefined): string {
  return readyAt !== undefined && Date.parse(readyAt) > Date.parse(requestedAt) ? readyAt : requestedAt
}

// The PR when it is in the viewer's Review inbox. Review requests on drafts
// are ignored until the PR is marked ready.
function reviewInboxPR (node: InboxNode, viewer: string): ReviewInboxPR | undefined {
  if (node.isDraft || !isRequested(node, viewer)) return undefined
  const request = latestRequest(node, viewer)
  const readyAt = node.readyEvents.nodes.at(-1)?.createdAt
  return {
    repository: node.repository.nameWithOwner,
    number: node.number,
    title: node.title,
    url: node.url,
    author: login(node.author),
    updatedAt: node.updatedAt,
    ticket: ticket(node),
    request:
      request === undefined
        ? null
        : {
            by: login(request.actor),
            requestedAt: request.createdAt,
            waitingSince: waitingSince(request.createdAt, readyAt),
          },
    // Without the request's time, any review of the viewer's might be later.
    reRequest:
      request !== undefined &&
      submittedReviews(node).some(
        (review) => review.author === viewer && Date.parse(review.submittedAt) < Date.parse(request.createdAt)
      ),
    branches: branches(node),
  }
}

// A verdict is a review that approves or requests changes.
function isVerdict (review: Review): boolean {
  return review.state === 'APPROVED' || review.state === 'CHANGES_REQUESTED'
}

// Each reviewer's standing review among a PR's `reviews`, oldest first, the
// PR's author left out: their latest review, except that a comment never
// replaces a verdict. A dismissed verdict is no longer one, and GitHub keeps
// its submission time, so a comment after it stands whether it came before or
// after the dismissal.
export function standingReviews ({ author, reviews }: { author: string; reviews: Review[] }): Review[] {
  const standing = new Map<string, Review>()
  for (const review of reviews) {
    if (review.author === author) continue
    const current = standing.get(review.author)
    if (review.state === 'COMMENTED' && current !== undefined && isVerdict(current)) continue
    standing.set(review.author, review)
  }
  return [...standing.values()]
}

// The PR when it is one of the viewer's Reviewed PRs. One requested again is
// in the Review inbox instead.
function reviewedPR (node: PRNode, viewer: string): ReviewedPR | undefined {
  if (isRequested(node, viewer)) return undefined
  const author = login(node.author)
  const standing = standingReviews({ author, reviews: submittedReviews(node) }).find(
    (review) => review.author === viewer
  )
  if (standing?.state !== 'CHANGES_REQUESTED' && standing?.state !== 'COMMENTED') return undefined
  return {
    repository: node.repository.nameWithOwner,
    number: node.number,
    title: node.title,
    url: node.url,
    author,
    draft: node.isDraft,
    updatedAt: node.updatedAt,
  }
}

// What a check saw.
export type CheckedPRs = {
  authoredPRs: AuthoredPR[];
  reviewInbox: ReviewInboxPR[];
  reviewedPRs: ReviewedPR[];
}

// A repository's `owner/repo`, as GitHub allows its names.
const REPOSITORY_NAME = /^[\w.-]+\/[\w.-]+$/

// Whether `name` is an `owner/repo`, so a search can be narrowed to it
// without adding any other qualifier.
export function isRepositoryName (name: string): boolean {
  return REPOSITORY_NAME.test(name)
}

function isOpen (node: PRNode): boolean {
  return node.state === 'OPEN'
}

// What a PR check sees, and the viewer's login: the PR among the Authored
// PRs, in the Review inbox, among the Reviewed PRs, or in none, as when it is
// merged, closed, or not found.
export async function fetchPR (
  github: GitHubClient,
  { repository, number }: PRRef
): Promise<{ viewer: string; prs: CheckedPRs }> {
  const [owner, name] = repository.split('/')
  const data = viewerDataOf<PRData>(await github.graphql(PR_QUERY, { owner, name, number }), isIgnoredInPR)
  const viewer = data.viewer.login
  const node = data.repository?.pullRequest ?? null
  if (node === null || !isOpen(node)) return { viewer, prs: { authoredPRs: [], reviewInbox: [], reviewedPRs: [] } }
  const inboxPR = reviewInboxPR(node, viewer)
  const reviewed = reviewedPR(node, viewer)
  return {
    viewer,
    prs: {
      authoredPRs: login(node.author) === viewer ? [authoredPR(node)] : [],
      reviewInbox: inboxPR === undefined ? [] : [inboxPR],
      reviewedPRs: reviewed === undefined ? [] : [reviewed],
    },
  }
}

// What a check sees, of `repository` alone when given, the viewer's login,
// and whether the Review inbox search skipped a PR the token may not read.
// Skipped PRs are warned about once, with GitHub's reasons.
export async function fetchPRs (
  github: GitHubClient,
  repository?: string
): Promise<{ viewer: string; prs: CheckedPRs; inboxSkipped: boolean }> {
  if (repository !== undefined && !isRepositoryName(repository)) {
    throw new Error(`not a repository name: ${JSON.stringify(repository)}`)
  }
  const within = repository === undefined ? '' : ` repo:${repository}`
  const authored: AuthoredNode[] = []
  const inbox: InboxNode[] = []
  const reviewed: PRNode[] = []
  const authoredPaging: Paging = { more: true, after: null }
  const inboxPaging: Paging = { more: true, after: null }
  const reviewedPaging: Paging = { more: true, after: null }
  const skipped: GraphQLError[] = []
  let viewer = ''
  while (authoredPaging.more || inboxPaging.more || reviewedPaging.more) {
    const withAuthored = authoredPaging.more
    const withInbox = inboxPaging.more
    const withReviewed = reviewedPaging.more
    const { data, skipped: skippedNow } = decode(
      await github.graphql(CHECK_QUERY, {
        first: PAGE_SIZE,
        authored: withAuthored,
        authoredSearch: AUTHORED_SEARCH + within,
        authoredAfter: authoredPaging.after,
        inbox: withInbox,
        inboxSearch: INBOX_SEARCH + within,
        inboxAfter: inboxPaging.after,
        reviewed: withReviewed,
        reviewedSearch: REVIEWED_SEARCH + within,
        reviewedAfter: reviewedPaging.after,
      })
    )
    viewer = data.viewer.login
    skipped.push(...skippedNow)
    if (withAuthored) follow(authoredPaging, data.authored, authored)
    if (withInbox) follow(inboxPaging, data.inbox, inbox)
    if (withReviewed) follow(reviewedPaging, data.reviewed, reviewed)
  }
  if (skipped.length > 0) {
    const reasons = [...new Set(skipped.map((error) => error.message))].join('; ')
    const count = skipped.length === 1 ? '1 PR' : `${skipped.length} PRs`
    console.warn(`stunt: left out ${count} the token may not read: ${reasons}`)
  }
  return {
    viewer,
    inboxSkipped: skipped.some((error) => error.path?.[0] === 'inbox'),
    prs: {
      authoredPRs: authored.filter(isOpen).map(authoredPR),
      reviewInbox: inbox
        .filter(isOpen)
        .map((node) => reviewInboxPR(node, viewer))
        .filter((pr) => pr !== undefined),
      reviewedPRs: reviewed
        .filter(isOpen)
        .map((node) => reviewedPR(node, viewer))
        .filter((pr) => pr !== undefined),
    },
  }
}
