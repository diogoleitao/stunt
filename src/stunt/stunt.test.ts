import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { GitHubClient } from '../github/client.ts'
import type { Notification } from './notifications.ts'
import { openStunt } from './stunt.ts'
// Recorded from the real query against a live account, then stripped of
// logins, owners, repository names, and titles. The two Authored PR pages
// were recorded with a page size of 5. The Review inbox was recorded apart,
// with the viewer, by a later version of the query that also asks for it.
import authoredFull from './fixtures/authored-prs-full.json' with { type: 'json' }
import authoredPage1 from './fixtures/authored-prs-page-1.json' with { type: 'json' }
import authoredPage2 from './fixtures/authored-prs-page-2.json' with { type: 'json' }
import inboxFull from './fixtures/review-inbox.json' with { type: 'json' }
// Recorded and stripped the same way, by the query for the Issue tracker
// declaration on the default branch of a repository that has one, of one that
// has none, and of one GitHub does not find.
import declarationsFull from './fixtures/declarations.json' with { type: 'json' }
// Recorded and stripped the same way, by the query for the Tickets PR bodies
// name: one with a parent, one without, and one GitHub does not find.
import ticketsFull from './fixtures/tickets.json' with { type: 'json' }
// Recorded and stripped the same way, by the query for the `.scratch` tree on
// the default branch of a Local Markdown repository whose Tickets link PRs
// #25 and #27, of one with no `.scratch`, and of one GitHub does not find.
import scratchFull from './fixtures/scratch.json' with { type: 'json' }

const NOW = new Date('2026-11-01T12:00:00Z')

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'stunt-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

type GraphQLCall = { query: string; variables: Record<string, unknown> }

// A response body, or a function giving the body for a query's variables.
type Response = unknown | ((variables: Record<string, unknown>) => unknown)

// A repository's answer to the query for its Issue tracker declaration.
type Declaration = (typeof declarationsFull)['data']['repository0' | 'repository1'] | 'not found' | 'forbidden'

// The recorded answer of a repository with a declaration on its default
// branch, one with none, and one GitHub does not find.
const DECLARED = declarationsFull.data.repository0
const UNDECLARED = declarationsFull.data.repository1
const NOT_FOUND = 'not found'

// The answer for a repository or issue the token may not read, such as one in
// an organization enforcing SAML the token is not authorized for.
const FORBIDDEN = 'forbidden'

// GitHub's error on what the token may not read at `path`.
function forbidden (path: (string | number)[]) {
  return { type: 'FORBIDDEN', path, message: 'Resource protected by organization SAML enforcement.' }
}

// An issue's answer to the query for the Tickets PR bodies name.
type Ticket = (typeof ticketsFull)['data']['ticket0' | 'ticket1']['issue'] | 'not found' | 'forbidden'

// The recorded Ticket #12 of owner-1/repo-2, whose parent is Feature #1, and
// Feature #1, which has no parent.
const PARENTED: Ticket = ticketsFull.data.ticket0.issue
const PARENTLESS: Ticket = ticketsFull.data.ticket1.issue

// A repository's answer to the query for its `.scratch` tree.
type ScratchTree = (typeof scratchFull)['data']['repository0' | 'repository1'] | 'not found' | 'forbidden'

// The recorded answer of a repository whose `.scratch` tree on its default
// branch holds Features `cart-pending-changes`, with Tickets
// `01-reconcile.md` linking #25 and `02-registry.md` linking #27, and
// `oci-braintree`, whose one Ticket links none; and of one with no
// `.scratch`.
const SCRATCHED = scratchFull.data.repository0
const UNSCRATCHED = scratchFull.data.repository1

// What a review holds, as GitHub answers the query for it, or a review it no
// longer finds: its body, how many comments it has, and what the first
// replies to. A single reply in a thread is a review of its own, and so is a
// single comment starting one.
type ReviewContent =
  | { body: string; comments: { totalCount: number; nodes: { replyTo: { id: string } | null }[] } }
  | 'not found'
const WITH_BODY: ReviewContent = { body: 'Looks good.', comments: { totalCount: 0, nodes: [] } }
const THREAD_REPLY: ReviewContent = { body: '', comments: { totalCount: 1, nodes: [{ replyTo: { id: 'comment-1' } }] } }
const THREAD_START: ReviewContent = { body: '', comments: { totalCount: 1, nodes: [{ replyTo: null }] } }

// The recorded check responses predate the query reading PR bodies, latest
// commits, and branches, so each PR in `data` gets an empty body, a latest
// commit with nothing reported on it, and a branch of its own based on `main`,
// its repository's default branch, unless a test gives it its own.
function withUnrecordedFields (data: Record<string, unknown>) {
  const prs = Object.entries(data).flatMap(([key, value]) => {
    if (key === 'authored' || key === 'inbox') {
      return (value as { nodes: (object | null)[] } | undefined)?.nodes.filter((pr) => pr !== null) ?? []
    }
    return []
  })
  for (const pr of prs) {
    if (!('body' in pr)) Object.assign(pr, { body: '' })
    if (!('commits' in pr)) Object.assign(pr, latestCommit(null))
    if (!('headRefName' in pr)) {
      const { number } = pr as { number: number }
      Object.assign(pr, { baseRefName: 'main', headRefName: `branch-${number}`, isCrossRepository: false })
    }
    const { repository } = pr as { repository: object }
    if (!('defaultBranchRef' in repository)) Object.assign(repository, { defaultBranchRef: { name: 'main' } })
  }
}

// Replays recorded response bodies in order, one per check query. A query
// for Issue tracker declarations on default branches is answered from
// `declarations`, by repository, a repository left out having none; those
// queries are kept apart in `declarationCalls`. A query for the Tickets PR
// bodies name is answered from `tickets`, by `owner/repo#N`; those queries are
// kept apart in `ticketCalls`. A query for `.scratch` trees on default
// branches is answered from `scratchTrees`, by repository, a repository left
// out having none; those queries are kept apart in `scratchCalls`. A query for
// what new reviews hold is answered from `reviewContents`, by review id, a
// review left out having a body; those queries are kept apart in
// `reviewCalls`.
function fakeGitHub (
  responses: Response[],
  declarations: Record<string, Declaration> = {},
  tickets: Record<string, Ticket> = {},
  scratchTrees: Record<string, ScratchTree> = {},
  reviewContents: Record<string, ReviewContent> = {}
): GitHubClient & {
  calls: GraphQLCall[];
  declarationCalls: GraphQLCall[];
  ticketCalls: GraphQLCall[];
  scratchCalls: GraphQLCall[];
  reviewCalls: GraphQLCall[];
} {
  const queue = [...responses]
  const calls: GraphQLCall[] = []
  const declarationCalls: GraphQLCall[] = []
  const ticketCalls: GraphQLCall[] = []
  const scratchCalls: GraphQLCall[] = []
  const reviewCalls: GraphQLCall[] = []
  return {
    calls,
    declarationCalls,
    ticketCalls,
    scratchCalls,
    reviewCalls,
    async graphql (query, variables) {
      if (query.startsWith('query Reviews')) {
        reviewCalls.push({ query, variables })
        const contents = (variables.ids as string[]).map((id) => reviewContents[id] ?? WITH_BODY)
        const errors = contents.flatMap((content, i) =>
          content === NOT_FOUND ? [{ type: 'NOT_FOUND', path: ['nodes', i], message: 'Could not resolve to a node' }] : []
        )
        const data = { nodes: contents.map((content) => (content === NOT_FOUND ? null : content)) }
        return structuredClone(errors.length === 0 ? { data } : { data, errors })
      }
      if (query.startsWith('query Scratch')) {
        scratchCalls.push({ query, variables })
        const data: Record<string, unknown> = {}
        const errors: unknown[] = []
        for (let i = 0; `owner${i}` in variables; i++) {
          const tree = scratchTrees[`${variables[`owner${i}`]}/${variables[`name${i}`]}`] ?? UNSCRATCHED
          data[`repository${i}`] = tree === NOT_FOUND || tree === FORBIDDEN ? null : tree
          if (tree === NOT_FOUND) errors.push({ ...scratchFull.errors[0], path: [`repository${i}`] })
          if (tree === FORBIDDEN) errors.push(forbidden([`repository${i}`]))
        }
        return structuredClone(errors.length === 0 ? { data } : { data, errors })
      }
      if (query.startsWith('query Tickets')) {
        ticketCalls.push({ query, variables })
        const data: Record<string, unknown> = {}
        const errors: unknown[] = []
        for (let i = 0; `owner${i}` in variables; i++) {
          const key = `${variables[`owner${i}`]}/${variables[`name${i}`]}#${variables[`number${i}`]}`
          const ticket = tickets[key]
          if (ticket === undefined) throw new Error(`no recorded Ticket ${key}`)
          // A repository the token may not read is null, issue and all.
          data[`ticket${i}`] = ticket === FORBIDDEN ? null : { issue: ticket === NOT_FOUND ? null : ticket }
          if (ticket === NOT_FOUND) errors.push({ ...ticketsFull.errors[0], path: [`ticket${i}`, 'issue'] })
          if (ticket === FORBIDDEN) errors.push(forbidden([`ticket${i}`]))
          // A sub-issue the token may not read is null.
          const subIssues: unknown[] = typeof ticket === 'object' ? (ticket.parent?.subIssues.nodes ?? []) : []
          subIssues.forEach((subIssue, index) => {
            if (subIssue === null) errors.push(forbidden([`ticket${i}`, 'issue', 'parent', 'subIssues', 'nodes', index]))
          })
        }
        return structuredClone(errors.length === 0 ? { data } : { data, errors })
      }
      if (query.startsWith('query Declarations')) {
        declarationCalls.push({ query, variables })
        const data: Record<string, unknown> = {}
        const errors: unknown[] = []
        for (let i = 0; `owner${i}` in variables; i++) {
          const declaration = declarations[`${variables[`owner${i}`]}/${variables[`name${i}`]}`] ?? UNDECLARED
          data[`repository${i}`] = declaration === NOT_FOUND || declaration === FORBIDDEN ? null : declaration
          if (declaration === NOT_FOUND) errors.push({ ...declarationsFull.errors[0], path: [`repository${i}`] })
          if (declaration === FORBIDDEN) errors.push(forbidden([`repository${i}`]))
        }
        return structuredClone(errors.length === 0 ? { data } : { data, errors })
      }
      calls.push({ query, variables })
      if (queue.length === 0) throw new Error('no recorded response left')
      const response = queue.shift()
      const body = structuredClone(typeof response === 'function' ? response(variables) : response)
      const data = (body as { data?: Record<string, unknown> | null }).data
      if (data !== undefined && data !== null) withUnrecordedFields(data)
      return body
    },
  }
}

function configPath () {
  return path.join(dir, 'config', 'config.json')
}

// The home directory, whose `repos` is the default clone root.
function home () {
  return path.join(dir, 'home')
}

function stunt (github: GitHubClient, now = NOW) {
  return openStunt({
    github,
    dataDir: path.join(dir, 'data'),
    configPath: configPath(),
    home: home(),
    clock: { now: () => now },
  })
}

// Makes a local clone at `at` whose `origin` is `url`, holding `declaration`
// as its Issue tracker declaration when given.
async function clone (at: string, url: string, declaration?: string) {
  await mkdir(path.join(at, '.git'), { recursive: true })
  await writeFile(
    path.join(at, '.git', 'config'),
    `[core]\n\trepositoryformatversion = 0\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/main\n`
  )
  if (declaration === undefined) return
  await mkdir(path.join(at, 'docs', 'agents'), { recursive: true })
  await writeFile(path.join(at, 'docs', 'agents', 'issue-tracker.md'), declaration)
}

// Writes `text` at `file` under the `.scratch` tree of the clone at `at`,
// such as a Ticket at `<feature-slug>/issues/NN-<slug>.md`.
async function scratch (at: string, file: string, text: string) {
  await mkdir(path.dirname(path.join(at, '.scratch', file)), { recursive: true })
  await writeFile(path.join(at, '.scratch', file), text)
}

// Each repository's Issue tracker in `model`, by name.
function issueTrackers (model: Awaited<ReturnType<typeof modelOf>>) {
  return Object.fromEntries(model.repositories.map((repository) => [repository.name, repository.issueTracker]))
}

async function writeConfig (config: unknown) {
  await mkdir(path.dirname(configPath()), { recursive: true })
  await writeFile(configPath(), JSON.stringify(config))
}

type Recorded = { data: object }

// The recorded Review inbox, emptied, for checks about Authored PRs alone.
const NO_INBOX = { data: { ...inboxFull.data, inbox: { ...inboxFull.data.inbox, nodes: [] } } }

// The recorded Authored PRs, emptied, for checks about Review requests alone.
const NO_AUTHORED = { data: { ...authoredFull.data, authored: { ...authoredFull.data.authored, nodes: [] } } }

type RecordedInboxPR = (typeof inboxFull)['data']['inbox']['nodes'][number]

// A check's response as GitHub answers it with each search's PRs.
type Searches = { data: Record<'authored' | 'inbox', { nodes: ({ number: number } | null)[] }> }

// `response` as GitHub answers it when the token may not read PR `number` in
// search `key` either: null in its place, and an error on that place.
function unreadable (response: Recorded & { errors?: object[] }, key: 'authored' | 'inbox', number: number) {
  const { errors = [], ...rest } = response
  const answered = structuredClone(rest) as Searches
  const index = answered.data[key].nodes.findIndex((node) => node?.number === number)
  if (index === -1) throw new Error(`no recorded PR #${number} in ${key}`)
  answered.data[key].nodes[index] = null
  return { ...answered, errors: [...errors, forbidden([key, 'nodes', index])] }
}

// One check's response: recorded Authored PRs and a recorded Review inbox,
// which were recorded apart.
function checkResponse (authored: Recorded, inbox: Recorded = NO_INBOX) {
  return { data: { ...authored.data, ...inbox.data } }
}

// The recorded full response, without the PRs that were merged or closed.
function withoutPRs (...numbers: number[]) {
  const response = structuredClone(authoredFull)
  response.data.authored.nodes = response.data.authored.nodes.filter(
    (node) => !numbers.includes(node.number)
  )
  return response
}

type RecordedPR = (typeof authoredFull)['data']['authored']['nodes'][number]

// The recorded full response, with PR `number` changed by `change`.
function withPR (number: number, change: (pr: RecordedPR) => void) {
  const response = structuredClone(authoredFull)
  const pr = response.data.authored.nodes.find((node) => node.number === number)
  if (pr === undefined) throw new Error(`no recorded PR #${number}`)
  change(pr)
  return response
}

// The recorded Review inbox, with PR `number` changed by `change`.
function withInboxPR (number: number, change: (pr: RecordedInboxPR) => void) {
  const response = structuredClone(inboxFull)
  const pr = response.data.inbox.nodes.find((node) => node.number === number)
  if (pr === undefined) throw new Error(`no recorded Review inbox PR #${number}`)
  change(pr)
  return response
}

// The recorded Review inbox, holding only PRs `numbers`.
function inboxHolding (...numbers: number[]) {
  const response = structuredClone(inboxFull)
  response.data.inbox.nodes = response.data.inbox.nodes.filter((node) => numbers.includes(node.number))
  return response
}

// Takes my pending Review request off a recorded Review inbox PR.
function withoutMyRequest (pr: RecordedInboxPR) {
  pr.reviewRequests.nodes = pr.reviewRequests.nodes.filter((node) => node.requestedReviewer.login !== 'user-1')
}

// A review as GitHub's GraphQL API returns it, its id made from its author and
// submission time unless given.
function review (login: string, state: string, submittedAt: string, id = `${login} ${submittedAt}`) {
  return { id, state, submittedAt, author: { login } }
}

// A PR's latest commit as GitHub's GraphQL API returns it, with the combined
// status rollup of its CI runs and commit statuses, null when none reported.
function latestCommit (statusCheckRollup: { state: string } | null) {
  return { commits: { nodes: [{ commit: { statusCheckRollup } }] } }
}

// A Review request event as GitHub's GraphQL API returns it.
function requested (actor: string, reviewer: string, createdAt: string) {
  return { createdAt, actor: { login: actor }, requestedReviewer: { __typename: 'User', login: reviewer } }
}

// Adds `reviews` after the recorded reviews of Authored PR `pr`.
function addReviews (pr: RecordedPR, ...reviews: ReturnType<typeof review>[]) {
  (pr.reviews.nodes as unknown[]).push(...reviews)
}

// What a Notification shows: its repository, title, and body, without the id
// that tells it apart.
function shown ({ repository, title, body }: Notification) {
  return { repository, title, body }
}

// The Authored PR row for PR `number` after one check returning the Authored
// PRs in `authored`.
async function rowOf (authored: Recorded, number: number) {
  const row = (await modelOf(checkResponse(authored))).repositories
    .flatMap((repository) => repository.authoredPRs.flatMap((group) => group.prs))
    .find((pr) => pr.number === number)
  if (row === undefined) throw new Error(`no Authored PR row for #${number}`)
  return row
}

// The Review inbox of `repository` after one check returning the Review inbox
// in `inbox`.
async function inboxOf (inbox: Recorded, repository: string) {
  return inboxRows(await modelOf(checkResponse(authoredFull, inbox)), repository)
}

// The Review inbox rows of `repository` in `model`, in order across their
// Feature groups.
function inboxRows (model: Awaited<ReturnType<typeof modelOf>>, repository: string) {
  return (
    model.repositories
      .find((candidate) => candidate.name === repository)
      ?.reviewInbox.flatMap((group) => group.prs) ?? []
  )
}

// The page model after one check returning `response`, in a data directory of
// its own.
async function modelOf (response: unknown) {
  const reference = openStunt({
    github: fakeGitHub([response]),
    dataDir: await mkdtemp(path.join(dir, 'reference-')),
    configPath: configPath(),
    home: home(),
    clock: { now: () => NOW },
  })
  await reference.check()
  return reference.pageModel()
}

// Authored PR rows grouped as a repository with no Feature shows them: all
// under Unfiled.
function unfiled<Row> (...prs: Row[]) {
  return [{ feature: null, prs }]
}

// The page model after one check of authored-prs-full.json at NOW.
const ALL_AUTHORED = {
  checkedAt: '2026-11-01T12:00:00.000Z',
  repositories: [
    {
      name: 'owner-1/repo-1',
      // No clone and no declaration on GitHub: every Authored PR is Unfiled.
      issueTracker: null,
      counts: { authoredPRs: 1, reviewInbox: 0 },
      reviewInbox: [],
      authoredPRs: unfiled(
        {
          number: 136,
          title: 'Authored PR 1',
          url: 'https://github.com/owner-1/repo-1/pull/136',
          author: 'user-1',
          draft: false,
          reviewStatus: 'changes requested',
          updatedAgo: '15 days ago',
          updatedAt: '2026-10-16T14:23:50Z',
          reviewers: [{ reviewer: 'user-2', state: 'changes requested' }],
          reviews: [{ reviewer: 'user-2', state: 'changes requested', submittedAgo: '2 months ago' }],
          pendingReviewers: [],
          ciStatus: null,
          depth: 0,
        }
      ),
    },
    {
      name: 'owner-1/repo-2',
      issueTracker: null,
      counts: { authoredPRs: 3, reviewInbox: 0 },
      reviewInbox: [],
      authoredPRs: unfiled(
        {
          number: 10420,
          title: 'Authored PR 3',
          url: 'https://github.com/owner-1/repo-2/pull/10420',
          author: 'user-1',
          draft: false,
          reviewStatus: 'review required',
          updatedAgo: '1 day ago',
          updatedAt: '2026-10-30T17:15:20Z',
          reviewers: [{ reviewer: 'user-2', state: 'commented' }],
          reviews: [{ reviewer: 'user-2', state: 'commented', submittedAgo: '1 day ago' }],
          pendingReviewers: [],
          ciStatus: null,
          depth: 0,
        },
        {
          number: 10412,
          title: 'Authored PR 2',
          url: 'https://github.com/owner-1/repo-2/pull/10412',
          author: 'user-1',
          draft: false,
          reviewStatus: 'review required',
          updatedAgo: '2 days ago',
          updatedAt: '2026-10-29T15:32:37Z',
          reviewers: [{ reviewer: 'user-2', state: 'pending' }],
          reviews: [{ reviewer: 'user-2', state: 'commented', submittedAgo: '2 days ago' }],
          pendingReviewers: ['user-2'],
          ciStatus: null,
          depth: 0,
        },
        {
          number: 9968,
          title: 'Authored PR 4',
          url: 'https://github.com/owner-1/repo-2/pull/9968',
          author: 'user-1',
          draft: false,
          reviewStatus: 'changes requested',
          updatedAgo: '15 days ago',
          updatedAt: '2026-10-16T14:23:42Z',
          reviewers: [
            { reviewer: 'user-2', state: 'changes requested' },
            { reviewer: 'user-3', state: 'approved' },
          ],
          reviews: [
            { reviewer: 'user-2', state: 'changes requested', submittedAgo: '1 month ago' },
            { reviewer: 'user-3', state: 'approved', submittedAgo: '1 month ago' },
          ],
          pendingReviewers: [],
          ciStatus: null,
          depth: 0,
        }
      ),
    },
    {
      name: 'owner-1/repo-3',
      issueTracker: null,
      counts: { authoredPRs: 1, reviewInbox: 0 },
      reviewInbox: [],
      authoredPRs: unfiled(
        // Authored PRs include drafts.
        {
          number: 381,
          title: 'Authored PR 5',
          url: 'https://github.com/owner-1/repo-3/pull/381',
          author: 'user-1',
          draft: true,
          reviewStatus: 'review required',
          updatedAgo: '5 days ago',
          updatedAt: '2026-10-26T15:56:29Z',
          reviewers: [],
          reviews: [],
          pendingReviewers: [],
          ciStatus: null,
          depth: 0,
        }
      ),
    },
    {
      name: 'owner-2/repo-4',
      issueTracker: null,
      counts: { authoredPRs: 3, reviewInbox: 0 },
      reviewInbox: [],
      // Reviewed after NOW, by when they were recorded, so those times read
      // as just now.
      authoredPRs: unfiled(
        {
          number: 28,
          title: 'Authored PR 8',
          url: 'https://github.com/owner-2/repo-4/pull/28',
          author: 'user-1',
          draft: false,
          reviewStatus: 'review required',
          updatedAgo: 'just now',
          updatedAt: '2026-11-02T09:39:38Z',
          reviewers: [{ reviewer: 'user-2', state: 'commented' }],
          reviews: [{ reviewer: 'user-2', state: 'commented', submittedAgo: 'just now' }],
          pendingReviewers: [],
          ciStatus: null,
          depth: 0,
        },
        {
          number: 27,
          title: 'Authored PR 7',
          url: 'https://github.com/owner-2/repo-4/pull/27',
          author: 'user-1',
          draft: false,
          reviewStatus: 'review required',
          updatedAgo: 'just now',
          updatedAt: '2026-11-02T09:16:05Z',
          reviewers: [{ reviewer: 'user-2', state: 'commented' }],
          reviews: [{ reviewer: 'user-2', state: 'commented', submittedAgo: 'just now' }],
          pendingReviewers: [],
          ciStatus: null,
          depth: 0,
        },
        {
          number: 25,
          title: 'Authored PR 6',
          url: 'https://github.com/owner-2/repo-4/pull/25',
          author: 'user-1',
          draft: false,
          reviewStatus: 'approved',
          updatedAgo: 'just now',
          updatedAt: '2026-11-02T09:14:42Z',
          reviewers: [{ reviewer: 'user-2', state: 'approved' }],
          reviews: [{ reviewer: 'user-2', state: 'approved', submittedAgo: '21 hours ago' }],
          pendingReviewers: [],
          ciStatus: null,
          depth: 0,
        }
      ),
    },
  ],
  owners: [
    {
      owner: 'owner-1',
      repositories: [
        { name: 'owner-1/repo-1', counts: { authoredPRs: 1, reviewInbox: 0 } },
        { name: 'owner-1/repo-2', counts: { authoredPRs: 3, reviewInbox: 0 } },
        { name: 'owner-1/repo-3', counts: { authoredPRs: 1, reviewInbox: 0 } },
      ],
    },
    {
      owner: 'owner-2',
      repositories: [{ name: 'owner-2/repo-4', counts: { authoredPRs: 3, reviewInbox: 0 } }],
    },
  ],
}

describe('a check', () => {
  // The query reads no assignees, so a PR with none shows like any other.
  it('lists every repository with an Authored PR, and its Authored PRs, most recently updated first, whoever is assigned to them', async () => {
    const app = stunt(fakeGitHub([checkResponse(authoredFull)]))

    await app.check()

    expect(await app.pageModel()).toEqual(ALL_AUTHORED)
  })

  it('makes one query when the first pages hold every Authored PR and the whole Review inbox', async () => {
    const github = fakeGitHub([checkResponse(authoredFull, inboxFull)])

    await stunt(github).check()

    expect(github.calls).toHaveLength(1)
    expect(github.calls[0].variables).toMatchObject({
      authoredSearch: 'is:pr is:open author:@me',
      inboxSearch: 'is:pr is:open user-review-requested:@me',
    })
  })

  it('follows the next page of Authored PRs alone when that page overflows', async () => {
    const github = fakeGitHub([
      checkResponse(authoredPage1),
      // A follow-up query asks for the viewer and the overflowing search only.
      checkResponse(authoredPage2, { data: { viewer: inboxFull.data.viewer } }),
    ])
    const app = stunt(github)

    await app.check()

    expect(github.calls.map((call) => call.variables)).toMatchObject([
      { authored: true, authoredAfter: null, inbox: true, inboxAfter: null },
      { authored: true, authoredAfter: 'Y3Vyc29yOjU=', inbox: false },
    ])
    expect(await app.pageModel()).toEqual(ALL_AUTHORED)
  })

  it('drops a PR merged or closed since the last check, and a repository left with none', async () => {
    const app = stunt(fakeGitHub([checkResponse(authoredFull), checkResponse(withoutPRs(10412, 136))]))

    await app.check()
    await app.check()

    const repositories = (await app.pageModel()).repositories
    expect(repositories.map((repository) => repository.name)).toEqual([
      'owner-1/repo-2',
      'owner-1/repo-3',
      'owner-2/repo-4',
    ])
    expect(repositories[0].authoredPRs.flatMap((group) => group.prs).map((pr) => pr.number)).toEqual([10420, 9968])
  })

  it('drops a PR the search still returns after it was merged or closed', async () => {
    const lagging = structuredClone(authoredFull)
    for (const node of lagging.data.authored.nodes) {
      if (node.number === 10412) node.state = 'MERGED'
      if (node.number === 136) node.state = 'CLOSED'
    }
    const app = stunt(fakeGitHub([checkResponse(lagging)]))

    await app.check()

    expect(await app.pageModel()).toEqual(await modelOf(checkResponse(withoutPRs(10412, 136))))
  })

  it.each([
    ['authored', 136],
    ['inbox', 365],
  ] as const)('leaves out a PR in the %s search the token may not read, and keeps every other PR', async (key, number) => {
    const response = checkResponse(authoredFull, inboxFull)
    const readable = structuredClone(response) as Searches
    readable.data[key].nodes = readable.data[key].nodes.filter((node) => node?.number !== number)

    expect(await modelOf(unreadable(response, key, number))).toEqual(await modelOf(readable))
  })

  it('warns once about the PRs it left out, with GitHub\'s reasons', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const response = unreadable(unreadable(checkResponse(authoredFull, inboxFull), 'authored', 136), 'inbox', 365)

    await stunt(fakeGitHub([response])).check()

    expect(warned).toHaveBeenCalledTimes(1)
    expect(warned).toHaveBeenCalledWith(
      'stunt: left out 2 PRs the token may not read: Resource protected by organization SAML enforcement.'
    )
    warned.mockRestore()
  })

  it('warns about nothing when it leaves out no PR', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await stunt(fakeGitHub([checkResponse(authoredFull, inboxFull)])).check()

    expect(warned).not.toHaveBeenCalled()
    warned.mockRestore()
  })

  it.each([
    ['a whole search', ['authored']],
    ['no path', undefined],
  ])('fails on a FORBIDDEN error on %s', async (_, path) => {
    const errors = [{ type: 'FORBIDDEN', path, message: 'Resource not accessible' }]

    await expect(stunt(fakeGitHub([{ ...checkResponse(authoredFull), errors }])).check()).rejects.toThrow(
      'GitHub GraphQL query failed: Resource not accessible'
    )
  })

  // GitHub answers the PR with a null reviewer, such as a team the token may
  // not read, and an error on that reviewer.
  it.each([
    ['authored', 10412, 'reviewRequests', 0],
    ['inbox', 10419, 'reviewRequests', 1],
    ['inbox', 10419, 'timelineItems', 1],
  ] as const)('keeps %s PR #%i, without a reviewer in its %s the token may not read', async (key, pr, field, at) => {
    type Reviewer = { requestedReviewer: object | null }
    type WithReviewers = {
      data: Record<typeof key, { nodes: ({ number: number } & Record<typeof field, { nodes: Reviewer[] }>)[] }>;
    }
    const response = structuredClone(checkResponse(authoredFull, inboxFull)) as WithReviewers
    const without = structuredClone(response)
    const index = response.data[key].nodes.findIndex((node) => node.number === pr)
    without.data[key].nodes[index][field].nodes.splice(at, 1)
    response.data[key].nodes[index][field].nodes[at].requestedReviewer = null
    const errors = [forbidden([key, 'nodes', index, field, 'nodes', at, 'requestedReviewer'])]

    const model = await modelOf({ ...response, errors })

    expect(model).toEqual(await modelOf(without))
    const numbers = model.repositories.flatMap((repository) =>
      [...repository.authoredPRs, ...repository.reviewInbox].flatMap((group) => group.prs.map((row) => row.number))
    )
    expect(numbers).toContain(pr)
  })

  it('keeps what the last check saw across restarts', async () => {
    await stunt(fakeGitHub([checkResponse(authoredFull)])).check()

    expect(await stunt(fakeGitHub([])).pageModel()).toEqual(ALL_AUTHORED)
  })

  it('shows nothing before the first check', async () => {
    expect(await stunt(fakeGitHub([])).pageModel()).toEqual({ repositories: [], owners: [] })
  })

  it('loads a state saved while Tasks existed, and keeps working', async () => {
    await mkdir(path.join(dir, 'data'), { recursive: true })
    await writeFile(
      path.join(dir, 'data', 'state.json'),
      JSON.stringify({ baseline: '2026-10-01T12:00:00.000Z', tasks: [{ id: 'review-1', state: 'open' }], authoredPRs: [], reviewInbox: [] })
    )
    const app = stunt(fakeGitHub([checkResponse(authoredFull)]))

    await app.check()

    expect(await app.pageModel()).toEqual(ALL_AUTHORED)
  })

  it('fails on a GitHub error', async () => {
    const failing = { data: null, errors: [{ type: 'NOT_FOUND', path: ['viewer'], message: 'Not found' }] }

    await expect(stunt(fakeGitHub([failing])).check()).rejects.toThrow('GitHub GraphQL query failed: Not found')
  })

  it("keeps the last check's PRs when a check fails", async () => {
    const app = stunt(fakeGitHub([checkResponse(authoredFull)]))

    await app.check()
    await expect(app.check()).rejects.toThrow('no recorded response left')

    expect(await app.pageModel()).toEqual(ALL_AUTHORED)
  })
})

// A check's response holding only the Authored PRs and Review inbox PRs of
// `repository`, as GitHub answers a Repository check of it.
function inRepository (response: { data: Record<string, unknown> }, repository: string) {
  const restricted = structuredClone(response)
  for (const key of ['authored', 'inbox']) {
    const page = restricted.data[key] as { nodes: { repository: { nameWithOwner: string } }[] } | undefined
    if (page !== undefined) page.nodes = page.nodes.filter((node) => node.repository.nameWithOwner === repository)
  }
  return restricted
}

describe('a Repository check', () => {
  it('asks GitHub only for the Authored PRs and the Review inbox of its repository', async () => {
    const github = fakeGitHub([inRepository(checkResponse(authoredFull, inboxFull), 'owner-1/repo-2')])

    await stunt(github).checkRepository('owner-1/repo-2')

    expect(github.calls).toHaveLength(1)
    expect(github.calls[0].variables).toMatchObject({
      authoredSearch: 'is:pr is:open author:@me repo:owner-1/repo-2',
      inboxSearch: 'is:pr is:open user-review-requested:@me repo:owner-1/repo-2',
    })
  })

  it('replaces what the last check saw of its repository, leaving every other repository and the check time as they were', async () => {
    // Since the check, Authored PR #10412 was closed and the Review request on
    // #10419 withdrawn, both in owner-1/repo-2.
    const later = checkResponse(withoutPRs(10412), withInboxPR(10419, withoutMyRequest))
    await stunt(fakeGitHub([checkResponse(authoredFull, inboxFull)])).check()

    await stunt(fakeGitHub([inRepository(later, 'owner-1/repo-2')]), LATER).checkRepository('owner-1/repo-2')

    expect(await stunt(fakeGitHub([])).pageModel()).toEqual(await modelOf(later))
  })

  it("announces its repository's new Review requests, which the next check does not announce again", async () => {
    const later = checkResponse(NO_AUTHORED, inboxHolding(368, 10419, 365))
    const app = stunt(
      fakeGitHub([checkResponse(NO_AUTHORED, inboxHolding(368)), inRepository(later, 'owner-1/repo-2'), later, later])
    )
    await app.check()

    const repositoryChecked = await app.checkRepository('owner-1/repo-2')
    const checked = await app.check()

    expect(repositoryChecked.map(shown)).toEqual([
      { repository: 'owner-1/repo-2', title: 'owner-1/repo-2#10419: Review request by user-5', body: 'Review inbox PR 1' },
    ])
    expect(checked.map((notification) => notification.title)).toEqual(['owner-1/repo-5#365: Review request by user-6'])
    expect(await app.check()).toEqual([])
  })

  // The recorded check response, with user-3's approval of #10420 in
  // owner-1/repo-2 and comment on #28 in owner-2/repo-4 since.
  function reviewedInTwoRepositories () {
    const reviewed = structuredClone(authoredFull)
    for (const pr of reviewed.data.authored.nodes) {
      if (pr.number === 10420) addReviews(pr, review('user-3', 'APPROVED', '2026-11-01T10:00:00Z', 'approval'))
      if (pr.number === 28) addReviews(pr, review('user-3', 'COMMENTED', '2026-11-01T10:00:00Z', 'comment'))
    }
    return checkResponse(reviewed)
  }

  it("announces new reviews in its repository alone, leaving every other repository's for the next check", async () => {
    const later = reviewedInTwoRepositories()
    const app = stunt(fakeGitHub([checkResponse(authoredFull), inRepository(later, 'owner-1/repo-2'), later]))
    await app.check()

    const repositoryChecked = await app.checkRepository('owner-1/repo-2')
    const checked = await app.check()

    expect(repositoryChecked.map((notification) => notification.title)).toEqual([
      'owner-1/repo-2#10420: approved by user-3',
    ])
    expect(checked.map((notification) => notification.title)).toEqual(['owner-2/repo-4#28: commented by user-3'])
  })

  it('announces no review when the state has no record of reviews, leaving every review for the next check to record', async () => {
    await stunt(fakeGitHub([checkResponse(authoredFull)])).check()
    await savedBeforeReviewsWereAnnounced()
    const later = reviewedInTwoRepositories()
    const app = stunt(fakeGitHub([inRepository(later, 'owner-1/repo-2'), later]))

    const repositoryChecked = await app.checkRepository('owner-1/repo-2')
    const checked = await app.check()

    expect(repositoryChecked).toEqual([])
    expect(checked).toEqual([])
  })

  it('reads the Issue tracker of its repository alone', async () => {
    await stunt(fakeGitHub([checkResponse(authoredFull)])).check()
    // Since the check, owner-1/repo-1 and owner-1/repo-2 declared GitHub.
    const github = fakeGitHub([inRepository(checkResponse(authoredFull), 'owner-1/repo-1')], {
      'owner-1/repo-1': DECLARED,
      'owner-1/repo-2': DECLARED,
    })

    await stunt(github).checkRepository('owner-1/repo-1')

    expect(github.declarationCalls).toHaveLength(1)
    expect(github.declarationCalls[0].variables).not.toHaveProperty('owner1')
    expect(github.declarationCalls[0].variables).toMatchObject({ owner0: 'owner-1', name0: 'repo-1' })
    expect(await stunt(fakeGitHub([])).pageModel()).toEqual({
      ...ALL_AUTHORED,
      repositories: ALL_AUTHORED.repositories.map((repository) =>
        repository.name === 'owner-1/repo-1' ? { ...repository, issueTracker: 'GitHub' } : repository
      ),
    })
  })

  it('drops its repository from the sidebar when it has no open PR left', async () => {
    await stunt(fakeGitHub([checkResponse(authoredFull)])).check()

    await stunt(fakeGitHub([inRepository(checkResponse(withoutPRs(136)), 'owner-1/repo-1')])).checkRepository(
      'owner-1/repo-1'
    )

    expect(await stunt(fakeGitHub([])).pageModel()).toEqual(await modelOf(checkResponse(withoutPRs(136))))
  })

  it.each([['owner-1'], ['owner-1/repo-2 assignee:user-2'], ['owner-1/repo-2/pull'], ['']])(
    'refuses %j, which is not owner/repo, without asking GitHub',
    async (repository) => {
      const github = fakeGitHub([checkResponse(authoredFull)])

      await expect(stunt(github).checkRepository(repository)).rejects.toThrow(
        `not a repository name: ${JSON.stringify(repository)}`
      )
      expect(github.calls).toEqual([])
    }
  )

  it('keeps what the last check saw when it fails', async () => {
    await stunt(fakeGitHub([checkResponse(authoredFull)])).check()

    await expect(stunt(fakeGitHub([])).checkRepository('owner-1/repo-2')).rejects.toThrow('no recorded response left')

    expect(await stunt(fakeGitHub([])).pageModel()).toEqual(ALL_AUTHORED)
  })
})

describe('an Authored PR row', () => {
  it('marks a draft', async () => {
    expect((await rowOf(authoredFull, 381)).draft).toBe(true)
    expect((await rowOf(authoredFull, 28)).draft).toBe(false)
  })

  it("holds every reviewer's latest review, most recent first, leaving out the PR's author", async () => {
    expect((await rowOf(authoredFull, 9968)).reviews).toEqual([
      { reviewer: 'user-2', state: 'changes requested', submittedAgo: '1 month ago' },
      { reviewer: 'user-3', state: 'approved', submittedAgo: '1 month ago' },
    ])
    expect((await rowOf(authoredFull, 25)).reviews).toEqual([
      { reviewer: 'user-2', state: 'approved', submittedAgo: '21 hours ago' },
    ])
    expect((await rowOf(authoredFull, 10412)).reviews).toEqual([
      { reviewer: 'user-2', state: 'commented', submittedAgo: '2 days ago' },
    ])
    expect((await rowOf(authoredFull, 381)).reviews).toEqual([])
  })

  it("holds a reviewer's verdict over their later comments, and never a pending review", async () => {
    const response = withPR(10420, (pr) => {
      pr.reviews.nodes = [
        review('user-2', 'APPROVED', '2026-11-01T09:00:00Z'),
        review('user-3', 'DISMISSED', '2026-11-01T09:30:00Z'),
        review('user-2', 'COMMENTED', '2026-11-01T10:00:00Z'),
        { state: 'PENDING', submittedAt: null, author: { login: 'user-4' } },
      ] as RecordedPR['reviews']['nodes']
    })

    expect((await rowOf(response, 10420)).reviews).toEqual([
      { reviewer: 'user-3', state: 'dismissed', submittedAgo: '2 hours ago' },
      { reviewer: 'user-2', state: 'approved', submittedAgo: '3 hours ago' },
    ])
  })

  // Dismissing a review changes its state in place, keeping when it was
  // submitted.
  it("holds a reviewer's later comment once their verdict was dismissed", async () => {
    const response = withPR(10420, (pr) => {
      pr.reviews.nodes = [
        review('user-2', 'DISMISSED', '2026-11-01T09:00:00Z'),
        review('user-2', 'COMMENTED', '2026-11-01T10:00:00Z'),
      ] as RecordedPR['reviews']['nodes']
    })

    const row = await rowOf(response, 10420)
    expect(row.reviews).toEqual([{ reviewer: 'user-2', state: 'commented', submittedAgo: '2 hours ago' }])
    expect(row.reviewStatus).toBe('review required')
  })

  it('holds everyone a review is still requested from', async () => {
    expect((await rowOf(authoredFull, 10412)).pendingReviewers).toEqual(['user-2'])
    expect((await rowOf(authoredFull, 9968)).pendingReviewers).toEqual([])
  })

  it("shows each reviewer's standing verdict or comment, most recent first", async () => {
    expect((await rowOf(authoredFull, 9968)).reviewers).toEqual([
      { reviewer: 'user-2', state: 'changes requested' },
      { reviewer: 'user-3', state: 'approved' },
    ])
    expect((await rowOf(authoredFull, 10420)).reviewers).toEqual([{ reviewer: 'user-2', state: 'commented' }])
    expect((await rowOf(authoredFull, 381)).reviewers).toEqual([])
  })

  it('shows a reviewer requested again as pending, not their earlier review', async () => {
    expect((await rowOf(authoredFull, 10412)).reviewers).toEqual([{ reviewer: 'user-2', state: 'pending' }])
  })

  it('shows everyone still requested as pending after those who reviewed, teams by their slug', async () => {
    const response = withPR(9968, (pr) => {
      pr.reviewRequests.nodes = [
        { requestedReviewer: { __typename: 'User', login: 'user-4' } },
        { requestedReviewer: { __typename: 'Team', combinedSlug: 'owner-1/team-1' } },
      ] as RecordedPR['reviewRequests']['nodes']
    })

    expect((await rowOf(response, 9968)).reviewers).toEqual([
      { reviewer: 'user-2', state: 'changes requested' },
      { reviewer: 'user-3', state: 'approved' },
      { reviewer: 'user-4', state: 'pending' },
      { reviewer: 'owner-1/team-1', state: 'pending' },
    ])
  })

  it('shows no one for a dismissed verdict, unless they are still requested', async () => {
    const response = withPR(10412, (pr) => {
      pr.reviews.nodes = [
        review('user-2', 'DISMISSED', '2026-11-01T09:00:00Z'),
        review('user-3', 'DISMISSED', '2026-11-01T09:30:00Z'),
      ] as RecordedPR['reviews']['nodes']
    })

    expect((await rowOf(response, 10412)).reviewers).toEqual([{ reviewer: 'user-2', state: 'pending' }])
  })

  it('holds a team a review is still requested from by its slug', async () => {
    const response = withPR(10412, (pr) => {
      (pr.reviewRequests.nodes as unknown[]).push({
        requestedReviewer: { __typename: 'Team', combinedSlug: 'owner-1/team-1' },
      })
    })

    expect((await rowOf(response, 10412)).pendingReviewers).toEqual(['user-2', 'owner-1/team-1'])
  })

  it('shows its reviewers, never a Pending review, whoever a review is requested from', async () => {
    const response = withPR(10420, (pr) => {
      pr.reviewRequests.nodes = [
        { requestedReviewer: { __typename: 'User', login: 'user-1' } },
      ] as RecordedPR['reviewRequests']['nodes']
    })

    const row = await rowOf(response, 10420)
    expect(row).not.toHaveProperty('pendingReview')
    expect(row.reviewers).toEqual([
      { reviewer: 'user-2', state: 'commented' },
      { reviewer: 'user-1', state: 'pending' },
    ])
  })
})

describe("an Authored PR's Review status", () => {
  it.each([
    [9968, 'changes requested'],
    [136, 'changes requested'],
  ])("is GitHub's review decision when GitHub reports one (#%i)", async (number, reviewStatus) => {
    expect((await rowOf(authoredFull, number)).reviewStatus).toBe(reviewStatus)
  })

  it("is approved when GitHub's review decision is approved, whatever the reviews say", async () => {
    const approved = withPR(9968, (pr) => {
      pr.reviewDecision = 'APPROVED'
    })

    expect((await rowOf(approved, 9968)).reviewStatus).toBe('approved')
  })

  // #10420 was recorded without a review decision.
  it.each([
    [
      "changes requested when any reviewer's latest verdict requests changes",
      [review('user-2', 'APPROVED', '2026-10-30T10:00:00Z'), review('user-3', 'CHANGES_REQUESTED', '2026-10-30T11:00:00Z')],
      'changes requested',
    ],
    [
      'approved when a reviewer approves after requesting changes',
      [review('user-2', 'CHANGES_REQUESTED', '2026-10-30T10:00:00Z'), review('user-2', 'APPROVED', '2026-10-30T11:00:00Z')],
      'approved',
    ],
    [
      'approved when a reviewer comments after approving',
      [review('user-2', 'APPROVED', '2026-10-30T10:00:00Z'), review('user-2', 'COMMENTED', '2026-10-30T11:00:00Z')],
      'approved',
    ],
    [
      "changes requested when a reviewer comments after requesting changes, despite another's approval",
      [
        review('user-2', 'CHANGES_REQUESTED', '2026-10-30T10:00:00Z'),
        review('user-3', 'APPROVED', '2026-10-30T11:00:00Z'),
        review('user-2', 'COMMENTED', '2026-10-30T12:00:00Z'),
      ],
      'changes requested',
    ],
    [
      'review required when the only approval was dismissed',
      [review('user-2', 'DISMISSED', '2026-10-30T10:00:00Z'), review('user-3', 'COMMENTED', '2026-10-30T11:00:00Z')],
      'review required',
    ],
    [
      'approved when a pending review follows an approval',
      [review('user-3', 'APPROVED', '2026-10-30T10:00:00Z'), { state: 'PENDING', submittedAt: null, author: { login: 'user-3' } }],
      'approved',
    ],
  ])("without GitHub's review decision, is %s", async (_, reviews, reviewStatus) => {
    const response = withPR(10420, (pr) => {
      pr.reviews.nodes = reviews as RecordedPR['reviews']['nodes']
    })

    expect((await rowOf(response, 10420)).reviewStatus).toBe(reviewStatus)
  })

  it.each([
    ['only comments', 10412],
    ['no reviews', 381],
  ])("without GitHub's review decision, is review required with %s", async (_, number) => {
    expect((await rowOf(authoredFull, number)).reviewStatus).toBe('review required')
  })
})

describe("an Authored PR's CI status", () => {
  it.each([
    ['SUCCESS', 'passing'],
    ['PENDING', 'pending'],
    ['EXPECTED', 'pending'],
    ['FAILURE', 'failing'],
    ['ERROR', 'failing'],
  ])("with GitHub's combined state %s on its latest commit, is %s", async (state, ciStatus) => {
    const response = withPR(28, (pr) => {
      Object.assign(pr, latestCommit({ state }))
    })

    expect((await rowOf(response, 28)).ciStatus).toBe(ciStatus)
  })

  it('is none when nothing is reported on its latest commit', async () => {
    const response = withPR(28, (pr) => {
      Object.assign(pr, latestCommit(null))
    })

    expect((await rowOf(response, 28)).ciStatus).toBeNull()
  })

  // GitHub answers with the rest of the PR, and an error on what it refused.
  it.each([
    ['CI results', latestCommit(null), ['commit', 'statusCheckRollup']],
    ['commits', { commits: { nodes: [null] } }, []],
  ])("is none when the token may not read the repository's %s, and the check still succeeds", async (_, commits, refused) => {
    const response = checkResponse(
      withPR(28, (pr) => {
        Object.assign(pr, commits)
      })
    )
    const path = ['authored', 'nodes', 0, 'commits', 'nodes', 0, ...refused]
    const errors = [{ type: 'FORBIDDEN', path, message: 'Resource not accessible by personal access token' }]

    expect(await modelOf({ ...response, errors })).toEqual(ALL_AUTHORED)
  })

  it('fails the check on any other GitHub error reading it', async () => {
    const path = ['authored', 'nodes', 0, 'commits', 'nodes', 0, 'commit', 'statusCheckRollup']
    const errors = [{ type: 'INTERNAL', path, message: 'Something went wrong' }]

    await expect(modelOf({ ...checkResponse(authoredFull), errors })).rejects.toThrow(
      'GitHub GraphQL query failed: Something went wrong'
    )
  })

  it('is none for a PR in a state saved before CI statuses existed, until the next check', async () => {
    // An Authored PR as a check saved it before CI statuses existed.
    const saved = {
      repository: 'owner-2/repo-4',
      number: 28,
      title: 'Authored PR 8',
      url: 'https://github.com/owner-2/repo-4/pull/28',
      author: 'user-1',
      draft: false,
      updatedAt: '2026-11-02T09:39:38Z',
      reviewDecision: null,
      reviews: [],
      pendingReviewers: [],
      pendingReview: false,
      ticket: null,
    }
    await mkdir(path.join(dir, 'data'), { recursive: true })
    await writeFile(
      path.join(dir, 'data', 'state.json'),
      JSON.stringify({ checkedAt: NOW.toISOString(), authoredPRs: [saved], reviewInbox: [] })
    )

    const model = await stunt(fakeGitHub([])).pageModel()

    expect(model.repositories[0].authoredPRs[0].prs[0].ciStatus).toBeNull()
  })
})

describe('the Review inbox', () => {
  it('lists every open PR with a Review request pending for me, oldest request first', async () => {
    expect(await inboxOf(inboxFull, 'owner-1/repo-2')).toEqual([
      {
        number: 10255,
        title: 'Review inbox PR 13',
        url: 'https://github.com/owner-1/repo-2/pull/10255',
        author: 'user-2',
        request: { by: 'user-2', ago: '5 days ago', waitingSince: '2026-10-26T14:13:57Z' },
        reRequest: false,
        depth: 0,
      },
      {
        number: 10306,
        title: 'Review inbox PR 11',
        url: 'https://github.com/owner-1/repo-2/pull/10306',
        author: 'user-2',
        request: { by: 'user-2', ago: '5 days ago', waitingSince: '2026-10-26T14:14:07Z' },
        reRequest: false,
        depth: 0,
      },
      // Requested three times; I reviewed between the first and the second.
      {
        number: 10404,
        title: 'Review inbox PR 5',
        url: 'https://github.com/owner-1/repo-2/pull/10404',
        author: 'user-3',
        request: { by: 'user-3', ago: '2 days ago', waitingSince: '2026-10-30T11:56:08Z' },
        reRequest: true,
        depth: 0,
      },
      {
        number: 10419,
        title: 'Review inbox PR 1',
        url: 'https://github.com/owner-1/repo-2/pull/10419',
        author: 'user-5',
        request: { by: 'user-5', ago: '1 day ago', waitingSince: '2026-10-30T16:36:43Z' },
        reRequest: false,
        depth: 0,
      },
    ])
  })

  it('ignores a Review request on a draft, and lists the PR once it is marked ready', async () => {
    const draft = withInboxPR(10419, (pr) => {
      pr.isDraft = true
    })
    const app = stunt(fakeGitHub([checkResponse(authoredFull, draft), checkResponse(authoredFull, inboxFull)]))

    await app.check()
    expect(inboxRows(await app.pageModel(), 'owner-1/repo-2').map((pr) => pr.number)).toEqual([
      10255, 10306, 10404,
    ])

    await app.check()
    expect(inboxRows(await app.pageModel(), 'owner-1/repo-2').map((pr) => pr.number)).toEqual([
      10255, 10306, 10404, 10419,
    ])
  })

  it('orders every PR by its latest request, oldest first, marking those I reviewed before it', async () => {
    expect(
      (await inboxOf(inboxFull, 'owner-1/repo-5')).map(({ number, reRequest }) => ({ number, reRequest }))
    ).toEqual([
      { number: 362, reRequest: false },
      { number: 353, reRequest: true },
      { number: 363, reRequest: false },
      { number: 364, reRequest: false },
      { number: 365, reRequest: false },
      { number: 264, reRequest: true },
      { number: 278, reRequest: true },
      { number: 293, reRequest: true },
      // Its earlier requests are gone from GitHub, but my review is not.
      { number: 321, reRequest: true },
      { number: 345, reRequest: false },
      { number: 348, reRequest: true },
      { number: 359, reRequest: false },
    ])
  })

  // GitHub clears my Review request when I submit a review.
  it.each([['APPROVED'], ['CHANGES_REQUESTED'], ['COMMENTED']])(
    'drops a PR once I submit a review (%s)',
    async (state) => {
      const reviewed = withInboxPR(10419, (pr) => {
        withoutMyRequest(pr);
        (pr.reviews.nodes as unknown[]).push(review('user-1', state, '2026-11-01T11:00:00Z'))
      })

      expect((await inboxOf(reviewed, 'owner-1/repo-2')).map((pr) => pr.number)).toEqual([10255, 10306, 10404])
    }
  )

  it('keeps a PR while my review of it is a pending draft', async () => {
    const drafting = withInboxPR(10419, (pr) => {
      (pr.reviews.nodes as unknown[]).push({ state: 'PENDING', submittedAt: null, author: { login: 'user-1' } })
    })

    const rows = await inboxOf(drafting, 'owner-1/repo-2')
    expect(rows.map(({ number, reRequest }) => ({ number, reRequest }))).toContainEqual({
      number: 10419,
      reRequest: false,
    })
  })

  it('lists a PR again, marked as a re-request, when my review is requested again', async () => {
    const reviewed = withInboxPR(10419, (pr) => {
      withoutMyRequest(pr);
      (pr.reviews.nodes as unknown[]).push(review('user-1', 'COMMENTED', '2026-11-01T09:00:00Z'))
    })
    const reRequested = withInboxPR(10419, (pr) => {
      (pr.reviews.nodes as unknown[]).push(review('user-1', 'COMMENTED', '2026-11-01T09:00:00Z'))
      pr.timelineItems.nodes.push(requested('user-5', 'user-1', '2026-11-01T10:00:00Z'))
    })
    const app = stunt(
      fakeGitHub([
        checkResponse(NO_AUTHORED, inboxFull),
        checkResponse(NO_AUTHORED, reviewed),
        checkResponse(NO_AUTHORED, reRequested),
      ])
    )

    await app.check()
    await app.check()
    expect(inboxRows(await app.pageModel(), 'owner-1/repo-2').map((pr) => pr.number)).not.toContain(10419)

    await app.check()
    expect(inboxRows(await app.pageModel(), 'owner-1/repo-2').at(-1)).toEqual({
      number: 10419,
      title: 'Review inbox PR 1',
      url: 'https://github.com/owner-1/repo-2/pull/10419',
      author: 'user-5',
      request: { by: 'user-5', ago: '2 hours ago', waitingSince: '2026-11-01T10:00:00Z' },
      reRequest: true,
      depth: 0,
    })
  })

  // The search index lags behind withdrawn requests.
  it('drops a PR whose Review request was withdrawn, though the search still returns it', async () => {
    const withdrawn = withInboxPR(10419, withoutMyRequest)

    expect((await inboxOf(withdrawn, 'owner-1/repo-2')).map((pr) => pr.number)).toEqual([10255, 10306, 10404])
  })

  it('ignores a Review request made to a team of mine rather than to me', async () => {
    const toTeam = withInboxPR(10419, (pr) => {
      withoutMyRequest(pr);
      (pr.reviewRequests.nodes as unknown[]).push({
        requestedReviewer: { __typename: 'Team', combinedSlug: 'owner-1/team-1' },
      })
    })

    expect((await inboxOf(toTeam, 'owner-1/repo-2')).map((pr) => pr.number)).toEqual([10255, 10306, 10404])
  })

  it('drops a PR the search still returns after it was merged or closed', async () => {
    const lagging = structuredClone(inboxFull)
    for (const node of lagging.data.inbox.nodes) {
      if (node.number === 10419) node.state = 'MERGED'
      if (node.number === 10404) node.state = 'CLOSED'
    }

    expect((await inboxOf(lagging, 'owner-1/repo-2')).map((pr) => pr.number)).toEqual([10255, 10306])
  })

  it('puts a repository with only Review inbox PRs in the sidebar', async () => {
    const model = await modelOf(checkResponse(authoredFull, inboxFull))

    expect(model.repositories.find((repository) => repository.name === 'owner-1/repo-5')).toMatchObject({
      authoredPRs: [],
    })
    expect(model.owners.find((row) => row.owner === 'owner-1')?.repositories).toContainEqual({
      name: 'owner-1/repo-5',
      counts: { authoredPRs: 0, reviewInbox: 12 },
    })
  })

  it('follows the next page of the Review inbox alone when that page overflows', async () => {
    // The recorded Review inbox, split into a first page of 5 and the rest.
    const page1 = structuredClone(inboxFull)
    page1.data.inbox.nodes = inboxFull.data.inbox.nodes.slice(0, 5)
    page1.data.inbox.pageInfo = { hasNextPage: true, endCursor: 'Y3Vyc29yOjU=' }
    const page2 = { data: { viewer: inboxFull.data.viewer, inbox: { ...inboxFull.data.inbox, nodes: inboxFull.data.inbox.nodes.slice(5) } } }
    const github = fakeGitHub([checkResponse(authoredFull, page1), page2])
    const app = stunt(github)

    await app.check()

    expect(github.calls.map((call) => call.variables)).toMatchObject([
      { authored: true, authoredAfter: null, inbox: true, inboxAfter: null },
      { authored: false, inbox: true, inboxAfter: 'Y3Vyc29yOjU=' },
    ])
    expect(await app.pageModel()).toEqual(await modelOf(checkResponse(authoredFull, inboxFull)))
  })

  it('counts a request made while the PR was a draft from when the PR was marked ready', async () => {
    const readyLater = withInboxPR(10255, (pr) => {
      (pr.readyEvents.nodes as unknown[]).push({ createdAt: '2026-11-01T08:00:00Z' })
    })

    const rows = await inboxOf(readyLater, 'owner-1/repo-2')
    expect(rows.map((pr) => pr.number)).toEqual([10306, 10404, 10419, 10255])
    expect(rows[3].request).toEqual({ by: 'user-2', ago: '4 hours ago', waitingSince: '2026-11-01T08:00:00Z' })
  })

  // The query reads the last 100 Review request events of each PR.
  it('lists a request older than the events it reads first, with no requester or time', async () => {
    const response = withInboxPR(10419, (pr) => {
      pr.timelineItems.nodes = pr.timelineItems.nodes.filter((event) => event.requestedReviewer.login !== 'user-1')
    })

    expect((await inboxOf(response, 'owner-1/repo-2'))[0]).toEqual({
      number: 10419,
      title: 'Review inbox PR 1',
      url: 'https://github.com/owner-1/repo-2/pull/10419',
      author: 'user-5',
      request: null,
      reRequest: false,
      depth: 0,
    })
  })
})

describe('the dashboard and the sidebar', () => {
  it("group the repositories by owner, owners by name, each owner's repositories by name, with their counts", async () => {
    const model = await modelOf(checkResponse(authoredFull, inboxFull))

    expect(model.owners).toEqual([
      {
        owner: 'owner-1',
        repositories: [
          { name: 'owner-1/repo-1', counts: { authoredPRs: 1, reviewInbox: 0 } },
          { name: 'owner-1/repo-2', counts: { authoredPRs: 3, reviewInbox: 4 } },
          { name: 'owner-1/repo-3', counts: { authoredPRs: 1, reviewInbox: 1 } },
          { name: 'owner-1/repo-5', counts: { authoredPRs: 0, reviewInbox: 12 } },
        ],
      },
      {
        owner: 'owner-2',
        repositories: [{ name: 'owner-2/repo-4', counts: { authoredPRs: 3, reviewInbox: 0 } }],
      },
    ])
  })
})

// A check made some days after NOW.
const LATER = new Date('2026-11-02T12:00:00Z')

// Takes the record of announced reviews out of the stored state, as a state
// saved before reviews were announced has none.
async function savedBeforeReviewsWereAnnounced () {
  const statePath = path.join(dir, 'data', 'state.json')
  const { announcedReviews: _announcedReviews, ...saved } = JSON.parse(await readFile(statePath, 'utf8'))
  await writeFile(statePath, JSON.stringify(saved))
}

// The saved state, as stored.
async function savedState (): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path.join(dir, 'data', 'state.json'), 'utf8'))
}

// Turns the saved state into one saved while Assigned PRs existed: its PRs
// under `assignedPRs`, each with Pending review.
async function savedWhileAssignedPRsExisted () {
  const { authoredPRs, ...saved } = await savedState()
  const assignedPRs = (authoredPRs as object[]).map((pr) => ({ ...pr, pendingReview: false }))
  await writeFile(path.join(dir, 'data', 'state.json'), JSON.stringify({ ...saved, assignedPRs }))
}

// Expects the saved state to hold every recorded PR as an Authored PR, with
// no Assigned PRs and no Pending review.
async function expectSavedWithAuthoredPRs () {
  const saved = await savedState()
  expect(saved).not.toHaveProperty('assignedPRs')
  expect(saved.authoredPRs).toHaveLength(authoredFull.data.authored.nodes.length)
  for (const pr of saved.authoredPRs as object[]) expect(pr).not.toHaveProperty('pendingReview')
}

describe('a state saved while Assigned PRs existed', () => {
  it('loads its PRs as Authored PRs', async () => {
    await stunt(fakeGitHub([checkResponse(authoredFull)])).check()
    await savedWhileAssignedPRsExisted()

    expect(await stunt(fakeGitHub([])).pageModel()).toEqual(ALL_AUTHORED)
  })

  it('is saved with no Assigned PRs and no Pending review after a check', async () => {
    await stunt(fakeGitHub([checkResponse(authoredFull)])).check()
    await savedWhileAssignedPRsExisted()

    await stunt(fakeGitHub([checkResponse(authoredFull)])).check()

    await expectSavedWithAuthoredPRs()
  })

  it("is saved with no Assigned PRs and no Pending review after a Repository check, keeping every other repository's PRs", async () => {
    await stunt(fakeGitHub([checkResponse(authoredFull)])).check()
    await savedWhileAssignedPRsExisted()

    await stunt(fakeGitHub([inRepository(checkResponse(authoredFull), 'owner-1/repo-2')])).checkRepository(
      'owner-1/repo-2'
    )

    await expectSavedWithAuthoredPRs()
    expect(await stunt(fakeGitHub([])).pageModel()).toEqual(ALL_AUTHORED)
  })

  it('announces a review submitted since on one of its PRs once, and none of those on a PR shown for the first time', async () => {
    await stunt(fakeGitHub([checkResponse(withoutPRs(136))])).check()
    await savedWhileAssignedPRsExisted()
    const reviewed = withPR(10420, (pr) => addReviews(pr, review('user-3', 'APPROVED', '2026-11-01T10:00:00Z')))
    const app = stunt(fakeGitHub([checkResponse(reviewed), checkResponse(reviewed)]))

    const first = await app.check()
    const next = await app.check()

    expect(first.map((notification) => notification.title)).toEqual(['owner-1/repo-2#10420: approved by user-3'])
    expect(next).toEqual([])
  })
})

describe('Notifications', () => {
  it('announces the whole Review inbox at the first check, one Notification per Review request, repositories by name', async () => {
    const notifications = await stunt(fakeGitHub([checkResponse(authoredFull, inboxFull)])).check()

    expect(notifications.map((notification) => notification.repository)).toEqual([
      ...Array(4).fill('owner-1/repo-2'),
      'owner-1/repo-3',
      ...Array(12).fill('owner-1/repo-5'),
    ])
  })

  it('announces a Review request a failed check saw only once, at the next check that succeeds', async () => {
    const inbox = inboxHolding(368)
    const failing = { data: null, errors: [{ type: 'NOT_FOUND', path: ['viewer'], message: 'Not found' }] }
    const app = stunt(fakeGitHub([failing, checkResponse(NO_AUTHORED, inbox), checkResponse(NO_AUTHORED, inbox)]))

    await expect(app.check()).rejects.toThrow('GitHub GraphQL query failed: Not found')

    expect((await app.check()).map((notification) => notification.title)).toEqual([
      'owner-1/repo-3#368: Review request by user-2',
    ])
    expect(await app.check()).toEqual([])
  })

  it('announces a Review request once, though a check between could not read its PR', async () => {
    const readable = checkResponse(NO_AUTHORED, inboxHolding(368))
    const app = stunt(fakeGitHub([readable, unreadable(readable, 'inbox', 368), readable]))
    await app.check()

    expect(await app.check()).toEqual([])
    expect(await app.check()).toEqual([])
  })

  it('announces a Review request once, though a check between could not read its PR and a Repository check of another repository followed', async () => {
    const readable = checkResponse(NO_AUTHORED, inboxHolding(368))
    const app = stunt(
      fakeGitHub([readable, unreadable(readable, 'inbox', 368), inRepository(readable, 'owner-1/repo-2'), readable])
    )
    await app.check()
    await app.check()

    expect(await app.checkRepository('owner-1/repo-2')).toEqual([])
    expect(await app.check()).toEqual([])
  })

  it('announces a Review request once, though a Repository check of its repository between could not read its PR', async () => {
    const readable = checkResponse(NO_AUTHORED, inboxHolding(368))
    const app = stunt(
      fakeGitHub([readable, unreadable(inRepository(readable, 'owner-1/repo-3'), 'inbox', 368), readable])
    )
    await app.check()

    expect(await app.checkRepository('owner-1/repo-3')).toEqual([])
    expect(await app.check()).toEqual([])
  })

  it("announces each of a check's new Review requests apart, naming its PR and who requested it, by repository, oldest first", async () => {
    const notifications = await stunt(fakeGitHub([checkResponse(authoredFull, inboxHolding(10419, 10404, 368))])).check()

    expect(notifications.map(shown)).toEqual([
      {
        repository: 'owner-1/repo-2',
        title: 'owner-1/repo-2#10404: Review request by user-3',
        body: 'Review inbox PR 5',
      },
      {
        repository: 'owner-1/repo-2',
        title: 'owner-1/repo-2#10419: Review request by user-5',
        body: 'Review inbox PR 1',
      },
      {
        repository: 'owner-1/repo-3',
        title: 'owner-1/repo-3#368: Review request by user-2',
        body: 'Review inbox PR 12',
      },
    ])
  })

  it('gives every Notification of a check an id of its own', async () => {
    const notifications = await stunt(fakeGitHub([checkResponse(authoredFull, inboxFull)])).check()

    expect(new Set(notifications.map((notification) => notification.id)).size).toBe(notifications.length)
  })

  // Notifications reach only the tabs open when they are made, so a Review
  // request seen while no tab was open is never announced.
  it('announces each Review request only at the check that first sees it, across checks and restarts', async () => {
    const inbox = inboxHolding(368)
    const app = stunt(fakeGitHub([checkResponse(authoredFull, inbox), checkResponse(authoredFull, inbox)]))

    const first = await app.check()
    const later = await app.check()
    const restarted = await stunt(fakeGitHub([checkResponse(authoredFull, inbox)]), LATER).check()

    expect(first.map((notification) => notification.title)).toEqual(['owner-1/repo-3#368: Review request by user-2'])
    expect(later).toEqual([])
    expect(restarted).toEqual([])
  })

  it('announces a re-request as a new Review request', async () => {
    const reRequested = inboxHolding(368)
    const [pr] = reRequested.data.inbox.nodes;
    (pr.reviews.nodes as unknown[]).push(review('user-1', 'COMMENTED', '2026-11-01T11:00:00Z'))
    pr.timelineItems.nodes.push(requested('user-2', 'user-1', '2026-11-01T11:30:00Z'))
    const app = stunt(fakeGitHub([checkResponse(NO_AUTHORED, inboxHolding(368)), checkResponse(NO_AUTHORED, reRequested)]))

    await app.check()

    expect((await app.check()).map(shown)).toEqual([
      {
        repository: 'owner-1/repo-3',
        title: 'owner-1/repo-3#368: Review request by user-2',
        body: 'Review inbox PR 12',
      },
    ])
  })

  it.each([
    ['APPROVED', 'approved'],
    ['CHANGES_REQUESTED', 'changes requested'],
    ['COMMENTED', 'commented'],
  ])('announces a %s review someone else submitted on an Authored PR, naming its PR, reviewer, and state', async (state, said) => {
    const reviewed = withPR(10420, (pr) => addReviews(pr, review('user-3', state, '2026-11-01T10:00:00Z')))
    const app = stunt(fakeGitHub([checkResponse(authoredFull), checkResponse(reviewed)]))
    await app.check()

    expect((await app.check()).map(shown)).toEqual([
      { repository: 'owner-1/repo-2', title: `owner-1/repo-2#10420: ${said} by user-3`, body: 'Authored PR 3' },
    ])
  })

  it('announces each review only at the check that first sees it, across checks and restarts', async () => {
    const reviewed = withPR(10420, (pr) => addReviews(pr, review('user-3', 'APPROVED', '2026-11-01T10:00:00Z')))
    const app = stunt(fakeGitHub([checkResponse(authoredFull), checkResponse(reviewed), checkResponse(reviewed)]))
    await app.check()

    const first = await app.check()
    const later = await app.check()
    const restarted = await stunt(fakeGitHub([checkResponse(reviewed)]), LATER).check()

    expect(first.map((notification) => notification.title)).toEqual(['owner-1/repo-2#10420: approved by user-3'])
    expect(later).toEqual([])
    expect(restarted).toEqual([])
  })

  it('records the reviews on a PR the first time it is an Authored PR without announcing them, and announces those after', async () => {
    const reviewed = withPR(136, (pr) => addReviews(pr, review('user-3', 'APPROVED', '2026-11-01T10:00:00Z')))
    const app = stunt(fakeGitHub([checkResponse(withoutPRs(136)), checkResponse(authoredFull), checkResponse(reviewed)]))
    await app.check()

    const authored = await app.check()
    const later = await app.check()

    expect(authored).toEqual([])
    expect(later.map((notification) => notification.title)).toEqual(['owner-1/repo-1#136: approved by user-3'])
  })

  it('records every review without announcing it at the first check after a state with no record of reviews', async () => {
    await stunt(fakeGitHub([checkResponse(authoredFull)])).check()
    await savedBeforeReviewsWereAnnounced()
    const reviewed = withPR(10420, (pr) => addReviews(pr, review('user-3', 'APPROVED', '2026-11-01T10:00:00Z')))
    const reviewedAgain = withPR(10420, (pr) =>
      addReviews(
        pr,
        review('user-3', 'APPROVED', '2026-11-01T10:00:00Z'),
        review('user-2', 'COMMENTED', '2026-11-01T11:00:00Z')
      )
    )
    const app = stunt(fakeGitHub([checkResponse(reviewed), checkResponse(reviewedAgain)]))

    const first = await app.check()
    const next = await app.check()

    expect(first).toEqual([])
    expect(next.map((notification) => notification.title)).toEqual(['owner-1/repo-2#10420: commented by user-2'])
  })

  it('never announces a reply in a thread, and announces a comment starting one', async () => {
    const reviewed = withPR(10420, (pr) =>
      addReviews(
        pr,
        review('user-3', 'COMMENTED', '2026-11-01T10:00:00Z', 'reply'),
        review('user-2', 'COMMENTED', '2026-11-01T11:00:00Z', 'start')
      )
    )
    const contents = { reply: THREAD_REPLY, start: THREAD_START }
    const responses = [checkResponse(authoredFull), checkResponse(reviewed), checkResponse(reviewed)]
    const app = stunt(fakeGitHub(responses, {}, {}, {}, contents))
    await app.check()

    expect((await app.check()).map((notification) => notification.title)).toEqual([
      'owner-1/repo-2#10420: commented by user-2',
    ])
    expect(await app.check()).toEqual([])
  })

  it('asks GitHub what a review holds only for new comment reviews', async () => {
    const reviewed = withPR(10420, (pr) =>
      addReviews(
        pr,
        review('user-3', 'APPROVED', '2026-11-01T10:00:00Z', 'approval'),
        review('user-3', 'COMMENTED', '2026-11-01T11:00:00Z', 'comment'),
        review('user-1', 'COMMENTED', '2026-11-01T12:00:00Z', 'mine')
      )
    )
    const github = fakeGitHub([checkResponse(authoredFull), checkResponse(reviewed), checkResponse(reviewed)])
    const app = stunt(github)

    await app.check()
    await app.check()
    await app.check()

    expect(github.reviewCalls.map((call) => call.variables)).toEqual([{ ids: ['comment'] }])
  })

  it('never announces a comment review deleted before the check could ask what it holds', async () => {
    const reviewed = withPR(10420, (pr) =>
      addReviews(pr, review('user-3', 'COMMENTED', '2026-11-01T10:00:00Z', 'deleted'))
    )
    const responses = [checkResponse(authoredFull), checkResponse(reviewed)]
    const app = stunt(fakeGitHub(responses, {}, {}, {}, { deleted: NOT_FOUND }))
    await app.check()

    expect(await app.check()).toEqual([])
  })

  it('announces a new comment review at the next check when asking what it holds fails', async () => {
    const reviewed = withPR(10420, (pr) => addReviews(pr, review('user-3', 'COMMENTED', '2026-11-01T10:00:00Z')))
    const github = fakeGitHub([checkResponse(authoredFull), checkResponse(reviewed), checkResponse(reviewed)])
    const app = stunt(github)
    await app.check()
    const answer = github.graphql
    github.graphql = async (query, variables) => {
      if (query.startsWith('query Reviews')) throw new Error('GitHub is down')
      return answer(query, variables)
    }

    await expect(app.check()).rejects.toThrow('GitHub is down')
    github.graphql = answer

    expect((await app.check()).map((notification) => notification.title)).toEqual([
      'owner-1/repo-2#10420: commented by user-3',
    ])
  })

  it('announces no review again when its reviewer renames their account', async () => {
    const renamed = withPR(10420, (pr) => {
      for (const node of pr.reviews.nodes) if (node.author.login === 'user-2') node.author.login = 'user-2-renamed'
    })
    const app = stunt(fakeGitHub([checkResponse(authoredFull), checkResponse(renamed)]))
    await app.check()

    expect(await app.check()).toEqual([])
  })

  describe('of two reviews one reviewer submitted in the same second', () => {
    const first = review('user-3', 'APPROVED', '2026-11-01T10:00:00Z', 'first')
    const second = review('user-3', 'CHANGES_REQUESTED', '2026-11-01T10:00:00Z', 'second')
    const both = withPR(10420, (pr) => addReviews(pr, first, second))

    it('announce the second when a later check finds it', async () => {
      const one = withPR(10420, (pr) => addReviews(pr, first))
      const app = stunt(fakeGitHub([checkResponse(authoredFull), checkResponse(one), checkResponse(both)]))
      await app.check()
      await app.check()

      expect((await app.check()).map((notification) => notification.title)).toEqual([
        'owner-1/repo-2#10420: changes requested by user-3',
      ])
    })

    it('have ids of their own when one check finds both', async () => {
      const app = stunt(fakeGitHub([checkResponse(authoredFull), checkResponse(both)]))
      await app.check()

      const ids = (await app.check()).map((notification) => notification.id)

      expect(ids).toHaveLength(2)
      expect(new Set(ids).size).toBe(2)
    })
  })

  it('never announces a review already dismissed when first seen', async () => {
    const reviewed = withPR(10420, (pr) => addReviews(pr, review('user-3', 'DISMISSED', '2026-11-01T10:00:00Z')))
    const app = stunt(fakeGitHub([checkResponse(authoredFull), checkResponse(reviewed)]))
    await app.check()

    expect(await app.check()).toEqual([])
  })

  it('never announces a review of mine', async () => {
    const reviewed = withPR(10420, (pr) => addReviews(pr, review('user-1', 'COMMENTED', '2026-11-01T10:00:00Z')))
    const app = stunt(fakeGitHub([checkResponse(authoredFull), checkResponse(reviewed)]))
    await app.check()

    expect(await app.check()).toEqual([])
  })

  it('names no one for a request too old for the check to have read', async () => {
    const inbox = inboxHolding(10419)
    const pr = inbox.data.inbox.nodes[0]
    pr.timelineItems.nodes = pr.timelineItems.nodes.filter((event) => event.requestedReviewer.login !== 'user-1')

    const notifications = await stunt(fakeGitHub([checkResponse(authoredFull, inbox)])).check()

    expect(notifications.map(shown)).toEqual([
      {
        repository: 'owner-1/repo-2',
        title: 'owner-1/repo-2#10419: Review request',
        body: 'Review inbox PR 1',
      },
    ])
  })
})

describe('the Issue tracker', () => {
  // The Issue tracker declarations of the clones below.
  const GITHUB = DECLARED.object.text
  const LOCAL_MARKDOWN = '---\nstatus: instructional\n---\n\n# Issue tracker: Local Markdown\n\nIssues and specs for this repo live as markdown files in `.scratch/`.\n'
  const GITLAB = '# Issue tracker: GitLab\n\nIssues and merge requests for this repo live in GitLab, via the `glab` CLI.\n'

  // ALL_AUTHORED with each repository's Issue tracker from `trackers`.
  function allAuthoredWith (trackers: Record<string, string | null>) {
    return {
      ...ALL_AUTHORED,
      repositories: ALL_AUTHORED.repositories.map((repository) => ({
        ...repository,
        issueTracker: trackers[repository.name],
      })),
    }
  }

  it("is read from the title of the declaration in each repository's clone under ~/repos, matched by its origin, every Authored PR still Unfiled", async () => {
    const root = path.join(home(), 'repos')
    await clone(path.join(root, 'owner-1', 'repo-1'), 'git@github.com:owner-1/repo-1.git', GITHUB)
    await clone(path.join(root, 'two'), 'https://github.com/owner-1/repo-2.git', LOCAL_MARKDOWN)
    await clone(path.join(root, 'work', 'team', 'three'), 'ssh://git@github.com/Owner-1/Repo-3', GITLAB)
    // A missing declaration in a clone is not looked for on GitHub.
    await clone(path.join(root, 'owner-2', 'repo-4'), 'git@github.com:owner-2/repo-4.git')
    const github = fakeGitHub([checkResponse(authoredFull)], { 'owner-2/repo-4': DECLARED })
    const app = stunt(github)

    await app.check()

    expect(await app.pageModel()).toEqual(
      allAuthoredWith({
        'owner-1/repo-1': 'GitHub',
        'owner-1/repo-2': 'Local Markdown',
        'owner-1/repo-3': null,
        'owner-2/repo-4': null,
      })
    )
    expect(github.declarationCalls).toEqual([])
  })

  it('is read from clones under the clone root set in the config, which may start at ~', async () => {
    await writeConfig({ cloneRoot: '~/code' })
    await clone(path.join(home(), 'code', 'repo-1'), 'git@github.com:owner-1/repo-1.git', GITHUB)
    // Not under the configured root, so not found.
    await clone(path.join(home(), 'repos', 'repo-2'), 'git@github.com:owner-1/repo-2.git', LOCAL_MARKDOWN)
    const app = stunt(fakeGitHub([checkResponse(authoredFull)]))

    await app.check()

    expect(issueTrackers(await app.pageModel())).toEqual({
      'owner-1/repo-1': 'GitHub',
      'owner-1/repo-2': null,
      'owner-1/repo-3': null,
      'owner-2/repo-4': null,
    })
  })

  it('is read from the clone the config names for a repository, outside the clone root or over a clone the scan finds', async () => {
    const outside = path.join(dir, 'elsewhere')
    await writeConfig({
      clones: {
        'owner-1/repo-1': path.join(outside, 'one'),
        'Owner-2/Repo-4': path.join(outside, 'four'),
      },
    })
    await clone(path.join(outside, 'one'), 'git@github.com:owner-1/repo-1.git', LOCAL_MARKDOWN)
    await clone(path.join(home(), 'repos', 'repo-1'), 'git@github.com:owner-1/repo-1.git', GITHUB)
    await clone(path.join(outside, 'four'), 'git@github.com:owner-2/repo-4.git', GITHUB)
    const app = stunt(fakeGitHub([checkResponse(authoredFull)]))

    await app.check()

    expect(issueTrackers(await app.pageModel())).toEqual({
      'owner-1/repo-1': 'Local Markdown',
      'owner-1/repo-2': null,
      'owner-1/repo-3': null,
      'owner-2/repo-4': 'GitHub',
    })
  })

  it('is read from the scan, or else GitHub, when the clone the config names is not a clone, warning about it', async () => {
    const warned = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const missing = path.join(dir, 'elsewhere', 'one')
    await writeConfig({ clones: { 'owner-1/repo-1': missing, 'owner-1/repo-2': path.join(dir, 'elsewhere', 'two') } })
    await clone(path.join(home(), 'repos', 'repo-1'), 'git@github.com:owner-1/repo-1.git', LOCAL_MARKDOWN)
    const github = fakeGitHub([checkResponse(authoredFull)], { 'owner-1/repo-2': DECLARED })
    const app = stunt(github)

    await app.check()

    expect(issueTrackers(await app.pageModel())).toMatchObject({
      'owner-1/repo-1': 'Local Markdown',
      'owner-1/repo-2': 'GitHub',
    })
    expect(warned).toHaveBeenCalledWith(`stunt: the clone of owner-1/repo-1 in the config, ${missing}, is not a git clone`)
    warned.mockRestore()
  })

  it('is none for a repository the token may not read, whose PRs still show', async () => {
    const app = stunt(fakeGitHub([checkResponse(authoredFull)], { 'owner-1/repo-2': FORBIDDEN }))

    await app.check()

    const model = await app.pageModel()
    expect(issueTrackers(model)).toMatchObject({ 'owner-1/repo-2': null })
    expect(groupsOf(model, 'owner-1/repo-2')).toEqual([{ feature: null, prs: rows('owner-1/repo-2', 10420, 10412, 9968) }])
  })

  it('is read from the GitHub default branch of each repository without a clone, in one query', async () => {
    await clone(path.join(home(), 'repos', 'repo-1'), 'git@github.com:owner-1/repo-1.git', GITHUB)
    const github = fakeGitHub([checkResponse(authoredFull, inboxFull)], {
      'owner-1/repo-1': UNDECLARED,
      // owner-1/repo-2 has no declaration on GitHub either.
      'owner-1/repo-3': NOT_FOUND,
      'owner-2/repo-4': {
        object: { text: DECLARED.object.text.replace('# Issue tracker: GitHub', '# Issue tracker: GitLab') },
      },
      'owner-1/repo-5': DECLARED,
    })
    const app = stunt(github)

    await app.check()

    expect(issueTrackers(await app.pageModel())).toEqual({
      'owner-1/repo-1': 'GitHub',
      'owner-1/repo-2': null,
      'owner-1/repo-3': null,
      'owner-2/repo-4': null,
      'owner-1/repo-5': 'GitHub',
    })
    expect(github.declarationCalls).toHaveLength(1)
    const { variables } = github.declarationCalls[0]
    const asked = Object.keys(variables)
      .filter((key) => key.startsWith('owner'))
      .map((key) => `${variables[key]}/${variables[key.replace('owner', 'name')]}`)
    expect(asked.toSorted()).toEqual(['owner-1/repo-2', 'owner-1/repo-3', 'owner-1/repo-5', 'owner-2/repo-4'])
  })

  it('fails a check on any other GitHub error reading a declaration', async () => {
    const github = fakeGitHub([checkResponse(authoredFull)])
    github.graphql = async (query, variables) => {
      if (query.startsWith('query Declarations')) return { errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }
      return fakeGitHub([checkResponse(authoredFull)]).graphql(query, variables)
    }

    await expect(stunt(github).check()).rejects.toThrow('API rate limit exceeded')
  })

  it.each([
    [{ cloneRoot: 'repos' }, 'cloneRoot must be an absolute path or start at ~/'],
    [{ cloneRoot: 7 }, 'cloneRoot must be an absolute path or start at ~/'],
    [{ clones: ['/repos/repo-1'] }, 'clones must map each "owner/repo" to an absolute path or one starting at ~/'],
    [{ clones: { 'repo-1': '/repos/repo-1' } }, 'clones must map each "owner/repo" to an absolute path or one starting at ~/'],
    [{ clones: { 'owner-1/repo-1': 'repo-1' } }, 'clones must map each "owner/repo" to an absolute path or one starting at ~/'],
  ])('fails a check when the config holds %j, naming the config file', async (config, message) => {
    await writeConfig(config)

    await expect(stunt(fakeGitHub([checkResponse(authoredFull)])).check()).rejects.toThrow(
      `config file ${configPath()}: ${message}`
    )
  })
})

// The rows of `numbers` in `repository` after a check of
// authored-prs-full.json at NOW, in that order.
function rows (repository: string, ...numbers: number[]) {
  const prs = ALL_AUTHORED.repositories
    .find((candidate) => candidate.name === repository)
    ?.authoredPRs.flatMap((group) => group.prs)
  return numbers.map((number) => {
    const row = prs?.find((pr) => pr.number === number)
    if (row === undefined) throw new Error(`no Authored PR row for ${repository}#${number}`)
    return row
  })
}

// The Authored PR groups of `repository` in `model`.
function groupsOf (model: Awaited<ReturnType<typeof modelOf>>, repository: string) {
  return model.repositories.find((candidate) => candidate.name === repository)?.authoredPRs
}

// The Local Markdown Features, as a group holds them: with no issue.
const CART_PENDING_CHANGES = { name: 'Cart pending changes', issue: null }
const OCI_BRAINTREE = { name: 'Oci braintree', issue: null }

describe('Feature grouping in a Local Markdown repository', () => {
  const LOCAL_MARKDOWN = '# Issue tracker: Local Markdown\n\nIssues and specs for this repo live as markdown files in `.scratch/`.\n'

  // Makes a Local Markdown clone of `repository` under ~/repos, and gives its
  // path.
  async function localMarkdownClone (repository: string) {
    const at = path.join(home(), 'repos', repository)
    await clone(at, `git@github.com:${repository}.git`, LOCAL_MARKDOWN)
    return at
  }

  // A Ticket naming its PR in its header, the way the implement skills write
  // it.
  function ticket (title: string, pr: number) {
    return `# ${title}\n\nStatus: ready-for-agent\n\n**PR:** #${pr} (merged 2026-10-26, squash \`f921607e9\`)\n\n## What to build\n\nThe change.\n`
  }

  it("groups an Authored PR under the Feature, named after it, whose Ticket's PR line names it, with Unfiled first", async () => {
    const at = await localMarkdownClone('owner-2/repo-4')
    await scratch(at, 'cart-pending-changes/spec.md', '# Cart pending changes\n')
    await scratch(at, 'cart-pending-changes/issues/01-reconcile-payment-step-registries.md', ticket('01. Reconcile', 25))
    const app = stunt(fakeGitHub([checkResponse(authoredFull)]))

    await app.check()

    expect(groupsOf(await app.pageModel(), 'owner-2/repo-4')).toEqual([
      { feature: null, prs: rows('owner-2/repo-4', 28, 27) },
      { feature: CART_PENDING_CHANGES, prs: rows('owner-2/repo-4', 25) },
    ])
  })

  it('links a PR by a PR line anywhere in a Ticket, and by no other mention in a Ticket or spec', async () => {
    const at = await localMarkdownClone('owner-2/repo-4')
    await scratch(
      at,
      'cart-pending-changes/spec.md',
      '# Cart pending changes\n\n**PR:** #28\n\n- History: the flag was introduced in PR #28.\n'
    )
    await scratch(at, 'cart-pending-changes/map.md', '# Cart pending changes\n\n**PR:** #28\n')
    await scratch(
      at,
      'cart-pending-changes/issues/01-reconcile-payment-step-registries.md',
      '# 01. Reconcile\n\nStacked on #27\n\nThe change, see **PR:** #28.\n\n## Comments\n\n2026-10-26: shipped in PR #27.\n\n**PR:** #25\n'
    )
    await scratch(at, 'cart-pending-changes/issues/notes.md', '**PR:** #27\n')
    const app = stunt(fakeGitHub([checkResponse(authoredFull)]))

    await app.check()

    expect(groupsOf(await app.pageModel(), 'owner-2/repo-4')).toEqual([
      { feature: null, prs: rows('owner-2/repo-4', 28, 27) },
      { feature: CART_PENDING_CHANGES, prs: rows('owner-2/repo-4', 25) },
    ])
  })

  it("orders Features by name, and each Feature's PRs by Ticket number", async () => {
    const at = await localMarkdownClone('owner-1/repo-2')
    // #10412 was updated after #9968, but its Ticket comes later.
    await scratch(at, 'cart-pending-changes/issues/99-reconcile.md', ticket('99. Reconcile', 9968))
    await scratch(at, 'cart-pending-changes/issues/100-registry.md', ticket('100. Registry', 10412))
    // #10420 was updated last of all.
    await scratch(at, 'oci-braintree/issues/01-skip-stripe-steps.md', ticket('01. Skip Stripe steps', 10420))
    const app = stunt(fakeGitHub([checkResponse(authoredFull)]))

    await app.check()

    expect(groupsOf(await app.pageModel(), 'owner-1/repo-2')).toEqual([
      { feature: CART_PENDING_CHANGES, prs: rows('owner-1/repo-2', 9968, 10412) },
      { feature: OCI_BRAINTREE, prs: rows('owner-1/repo-2', 10420) },
    ])
  })

  it('keeps a PR two Tickets link under the first Feature by name', async () => {
    const at = await localMarkdownClone('owner-1/repo-2')
    await scratch(at, 'oci-braintree/issues/01-skip-stripe-steps.md', ticket('01. Skip Stripe steps', 10420))
    await scratch(at, 'cart-pending-changes/issues/02-registry.md', ticket('02. Registry', 10420))
    const app = stunt(fakeGitHub([checkResponse(authoredFull)]))

    await app.check()

    expect(groupsOf(await app.pageModel(), 'owner-1/repo-2')).toEqual([
      { feature: null, prs: rows('owner-1/repo-2', 10412, 9968) },
      { feature: CART_PENDING_CHANGES, prs: rows('owner-1/repo-2', 10420) },
    ])
  })

  it('orders a PR two Tickets of one Feature link by the lower Ticket number', async () => {
    const at = await localMarkdownClone('owner-1/repo-2')
    // #10412 was updated after #9968.
    await scratch(at, 'cart-pending-changes/issues/01-reconcile.md', ticket('01. Reconcile', 9968))
    await scratch(at, 'cart-pending-changes/issues/02-registry.md', ticket('02. Registry', 10412))
    await scratch(at, 'cart-pending-changes/issues/03-follow-up.md', ticket('03. Follow up', 9968))
    const app = stunt(fakeGitHub([checkResponse(authoredFull)]))

    await app.check()

    expect(groupsOf(await app.pageModel(), 'owner-1/repo-2')).toEqual([
      { feature: null, prs: rows('owner-1/repo-2', 10420) },
      { feature: CART_PENDING_CHANGES, prs: rows('owner-1/repo-2', 9968, 10412) },
    ])
  })

  it('leaves the Review inbox not grouped by Feature, though a Ticket links its PR', async () => {
    const inbox = inboxRows(await modelOf(checkResponse(authoredFull, inboxFull)), 'owner-1/repo-2')
    const at = await localMarkdownClone('owner-1/repo-2')
    await scratch(at, 'cart-pending-changes/issues/01-reconcile.md', ticket('01. Reconcile', 10419))
    await scratch(at, 'cart-pending-changes/issues/02-registry.md', ticket('02. Registry', 10420))
    const app = stunt(fakeGitHub([checkResponse(authoredFull, inboxFull)]))

    await app.check()

    const model = await app.pageModel()
    expect(inboxRows(model, 'owner-1/repo-2')).toEqual(inbox)
    expect(inbox.map((pr) => pr.number)).toContain(10419)
    expect(groupsOf(model, 'owner-1/repo-2')).toEqual([
      { feature: null, prs: rows('owner-1/repo-2', 10412, 9968) },
      { feature: CART_PENDING_CHANGES, prs: rows('owner-1/repo-2', 10420) },
    ])
  })

  it("leaves every Authored PR Unfiled in a GitHub repository's clone, though a Ticket links its PR", async () => {
    const at = path.join(home(), 'repos', 'owner-2', 'repo-4')
    await clone(at, 'git@github.com:owner-2/repo-4.git', DECLARED.object.text)
    await scratch(at, 'cart-pending-changes/issues/01-reconcile.md', ticket('01. Reconcile', 25))
    const app = stunt(fakeGitHub([checkResponse(authoredFull)]))

    await app.check()

    const model = await app.pageModel()
    expect(issueTrackers(model)).toMatchObject({ 'owner-2/repo-4': 'GitHub' })
    expect(groupsOf(model, 'owner-2/repo-4')).toEqual([{ feature: null, prs: rows('owner-2/repo-4', 28, 27, 25) }])
  })
})

describe('Feature grouping in a Local Markdown repository without a clone', () => {
  // owner-2/repo-4 has no clone and declares Local Markdown on its default
  // branch.
  const LOCAL_MARKDOWN_TRACKER = {
    'owner-2/repo-4': { object: { text: '# Issue tracker: Local Markdown\n\nIssues and specs live in `.scratch/`.\n' } },
  }

  it('groups an Authored PR under the Feature whose Ticket on the default branch links it, named after it, in Ticket order, Unfiled first', async () => {
    const github = fakeGitHub([checkResponse(authoredFull)], LOCAL_MARKDOWN_TRACKER, {}, {
      'owner-2/repo-4': SCRATCHED,
    })
    const app = stunt(github)

    await app.check()

    // #28 is named only by `notes.md`, a file in `issues` that is not a
    // Ticket.
    expect(groupsOf(await app.pageModel(), 'owner-2/repo-4')).toEqual([
      { feature: null, prs: rows('owner-2/repo-4', 28) },
      { feature: CART_PENDING_CHANGES, prs: rows('owner-2/repo-4', 25, 27) },
    ])
  })

  it('orders Features by name', async () => {
    const tree = structuredClone(SCRATCHED)
    // The recorded oci-braintree Ticket links no PR; here it links #28, which
    // was updated after #25 and #27.
    const ociTicket = tree.object.entries
      .find((entry) => entry.name === 'oci-braintree')
      ?.object.entries?.find((entry) => entry.name === 'issues')
      ?.object.entries?.find((entry) => entry.name === '01-skip-stripe-steps.md')
    if (ociTicket === undefined) throw new Error('no recorded oci-braintree Ticket')
    ociTicket.object.text += '\n**PR:** #28\n'
    const app = stunt(
      fakeGitHub([checkResponse(authoredFull)], LOCAL_MARKDOWN_TRACKER, {}, { 'owner-2/repo-4': tree })
    )

    await app.check()

    expect(groupsOf(await app.pageModel(), 'owner-2/repo-4')).toEqual([
      { feature: CART_PENDING_CHANGES, prs: rows('owner-2/repo-4', 25, 27) },
      { feature: OCI_BRAINTREE, prs: rows('owner-2/repo-4', 28) },
    ])
  })

  it.each([
    ['has no .scratch on its default branch', UNSCRATCHED],
    ['is one GitHub does not find', NOT_FOUND],
    ['is one the token may not read', FORBIDDEN],
  ] as const)('leaves every Authored PR Unfiled in a repository that %s', async (_, tree) => {
    const app = stunt(
      fakeGitHub([checkResponse(authoredFull)], LOCAL_MARKDOWN_TRACKER, {}, { 'owner-2/repo-4': tree })
    )

    await app.check()

    const model = await app.pageModel()
    expect(issueTrackers(model)).toMatchObject({ 'owner-2/repo-4': 'Local Markdown' })
    expect(groupsOf(model, 'owner-2/repo-4')).toEqual([{ feature: null, prs: rows('owner-2/repo-4', 28, 27, 25) }])
  })

  it('reads every Local Markdown repository without a clone in one query, and one with a clone only from its working tree', async () => {
    // owner-1/repo-2 has a clone whose working tree links #10420; its default
    // branch, here, links #25 and #27, which are not its PRs.
    const at = path.join(home(), 'repos', 'owner-1', 'repo-2')
    await clone(at, 'git@github.com:owner-1/repo-2.git', LOCAL_MARKDOWN_TRACKER['owner-2/repo-4'].object.text)
    await scratch(at, 'oci-braintree/issues/01-skip-stripe-steps.md', '# 01. Skip Stripe steps\n\n**PR:** #10420\n')
    const github = fakeGitHub(
      [checkResponse(authoredFull)],
      { ...LOCAL_MARKDOWN_TRACKER, 'owner-1/repo-3': LOCAL_MARKDOWN_TRACKER['owner-2/repo-4'] },
      {},
      { 'owner-2/repo-4': SCRATCHED, 'owner-1/repo-2': SCRATCHED }
    )
    const app = stunt(github)

    await app.check()

    const model = await app.pageModel()
    expect(groupsOf(model, 'owner-1/repo-2')).toEqual([
      { feature: null, prs: rows('owner-1/repo-2', 10412, 9968) },
      { feature: OCI_BRAINTREE, prs: rows('owner-1/repo-2', 10420) },
    ])
    expect(groupsOf(model, 'owner-2/repo-4')).toEqual([
      { feature: null, prs: rows('owner-2/repo-4', 28) },
      { feature: CART_PENDING_CHANGES, prs: rows('owner-2/repo-4', 25, 27) },
    ])
    expect(github.scratchCalls).toHaveLength(1)
    const { variables } = github.scratchCalls[0]
    const asked = Object.keys(variables)
      .filter((key) => key.startsWith('owner'))
      .map((key) => `${variables[key]}/${variables[key.replace('owner', 'name')]}`)
    expect(asked.toSorted()).toEqual(['owner-1/repo-3', 'owner-2/repo-4'])
  })

  it('asks GitHub for no .scratch tree when every Local Markdown repository has a clone', async () => {
    await clone(
      path.join(home(), 'repos', 'owner-2', 'repo-4'),
      'git@github.com:owner-2/repo-4.git',
      LOCAL_MARKDOWN_TRACKER['owner-2/repo-4'].object.text
    )
    const github = fakeGitHub([checkResponse(authoredFull)], { 'owner-1/repo-2': DECLARED })

    await stunt(github).check()

    expect(github.scratchCalls).toEqual([])
  })

  it('asks GitHub for no .scratch tree of a repository with only Review inbox PRs', async () => {
    // owner-1/repo-5 has Review inbox PRs and no Authored PR.
    const github = fakeGitHub([checkResponse(authoredFull, inboxFull)], {
      'owner-1/repo-5': LOCAL_MARKDOWN_TRACKER['owner-2/repo-4'],
    })

    await stunt(github).check()

    expect(github.scratchCalls).toEqual([])
  })

  it('fails a check on any other GitHub error reading a .scratch tree', async () => {
    const github = fakeGitHub([checkResponse(authoredFull)], LOCAL_MARKDOWN_TRACKER)
    const answer = github.graphql
    github.graphql = async (query, variables) => {
      if (query.startsWith('query Scratch')) return { errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }
      return answer(query, variables)
    }

    await expect(stunt(github).check()).rejects.toThrow('API rate limit exceeded')
  })
})

describe('Feature grouping in a GitHub repository', () => {
  // owner-1/repo-2 has no clone and declares GitHub on its default branch.
  const GITHUB_TRACKER = { 'owner-1/repo-2': DECLARED }

  // The Feature named `name` at issue `number` of owner-1/repo-2, as a group
  // holds it.
  function featureAt (number: number, name: string) {
    return { name, issue: { url: `https://github.com/owner-1/repo-2/issues/${number}`, number } }
  }

  // The recorded Feature #1.
  const FEATURE_1 = featureAt(1, 'Feature 1')

  // Gives a recorded PR `body`.
  function withBody (body: string) {
    return (pr: object) => Object.assign(pr, { body })
  }

  it('groups a PR under the parent, named after it, of the issue its body closes, with Unfiled first', async () => {
    const response = withPR(10420, withBody('## What\n\nThe change.\n\nCloses #12\n'))
    const app = stunt(
      fakeGitHub([checkResponse(response)], GITHUB_TRACKER, { 'owner-1/repo-2#12': PARENTED })
    )

    await app.check()

    expect(groupsOf(await app.pageModel(), 'owner-1/repo-2')).toEqual([
      { feature: null, prs: rows('owner-1/repo-2', 10412, 9968) },
      { feature: FEATURE_1, prs: rows('owner-1/repo-2', 10420) },
    ])
  })

  it("holds a Feature's issue in the repository it is in, when that is not its PRs' repository", async () => {
    const response = withPR(10420, withBody('Closes #12'))
    const parent = { ...PARENTED.parent, url: 'https://github.com/owner-2/repo-4/issues/7' }
    const app = stunt(
      fakeGitHub([checkResponse(response)], GITHUB_TRACKER, {
        'owner-1/repo-2#12': { ...PARENTED, parent } as Ticket,
      })
    )

    await app.check()

    expect(groupsOf(await app.pageModel(), 'owner-1/repo-2')).toEqual([
      { feature: null, prs: rows('owner-1/repo-2', 10412, 9968) },
      {
        feature: { name: 'Feature 1', issue: { url: 'https://github.com/owner-2/repo-4/issues/7', number: 7 } },
        prs: rows('owner-1/repo-2', 10420),
      },
    ])
  })

  it('makes an issue with no parent the Feature, named after it, of a PR whose body says it is part of it', async () => {
    const response = withPR(9968, withBody('Part of #1\n\n## What\n\nThe change.\n'))
    const app = stunt(
      fakeGitHub([checkResponse(response)], GITHUB_TRACKER, { 'owner-1/repo-2#1': PARENTLESS })
    )

    await app.check()

    expect(groupsOf(await app.pageModel(), 'owner-1/repo-2')).toEqual([
      { feature: null, prs: rows('owner-1/repo-2', 10420, 10412) },
      { feature: FEATURE_1, prs: rows('owner-1/repo-2', 9968) },
    ])
  })

  it("orders a Feature's PRs by the order of its Tickets, a PR naming the Feature itself last", async () => {
    const response = structuredClone(authoredFull)
    // #10420 was updated last, #9968 first, but #3 comes before #12 among
    // Feature 1's Tickets.
    withBody('Closes #12')(response.data.authored.nodes.find((pr) => pr.number === 10420) as object)
    withBody('Part of #1')(response.data.authored.nodes.find((pr) => pr.number === 10412) as object)
    withBody('Closes #3')(response.data.authored.nodes.find((pr) => pr.number === 9968) as object)
    const app = stunt(
      fakeGitHub([checkResponse(response)], GITHUB_TRACKER, {
        'owner-1/repo-2#12': PARENTED,
        'owner-1/repo-2#1': PARENTLESS,
        'owner-1/repo-2#3': { ...PARENTED, url: 'https://github.com/owner-1/repo-2/issues/3', title: 'Ticket 2' },
      })
    )

    await app.check()

    expect(groupsOf(await app.pageModel(), 'owner-1/repo-2')).toEqual([
      { feature: FEATURE_1, prs: rows('owner-1/repo-2', 9968, 10420, 10412) },
    ])
  })

  it("orders a Feature's PRs by its Tickets the token may read, leaving out a sub-issue it may not read", async () => {
    const response = structuredClone(authoredFull)
    withBody('Closes #12')(response.data.authored.nodes.find((pr) => pr.number === 10420) as object)
    withBody('Part of #1')(response.data.authored.nodes.find((pr) => pr.number === 10412) as object)
    withBody('Closes #3')(response.data.authored.nodes.find((pr) => pr.number === 9968) as object)
    // Feature 1's first sub-issue, before #3 and #12, is one the token may not read.
    const parent = { ...PARENTED.parent, subIssues: { nodes: [null, ...PARENTED.parent.subIssues.nodes] } }
    const app = stunt(
      fakeGitHub([checkResponse(response)], GITHUB_TRACKER, {
        'owner-1/repo-2#12': { ...PARENTED, parent } as Ticket,
        'owner-1/repo-2#1': PARENTLESS,
        'owner-1/repo-2#3': { ...PARENTED, url: 'https://github.com/owner-1/repo-2/issues/3', title: 'Ticket 2', parent } as Ticket,
      })
    )

    await app.check()

    expect(groupsOf(await app.pageModel(), 'owner-1/repo-2')).toEqual([
      { feature: FEATURE_1, prs: rows('owner-1/repo-2', 9968, 10420, 10412) },
    ])
  })

  it('orders Features by name, ignoring case, numbers in it by value, and Features of one name by their most recently updated PR', async () => {
    const response = structuredClone(authoredFull)
    // #10420 was updated last, then #10412, then #9968.
    withBody('Closes #20')(response.data.authored.nodes.find((pr) => pr.number === 10420) as object)
    withBody('Closes #12')(response.data.authored.nodes.find((pr) => pr.number === 10412) as object)
    withBody('Closes #30')(response.data.authored.nodes.find((pr) => pr.number === 9968) as object)
    // Ticket `ticket` under the Feature at issue `parent`, named `title`. Each
    // Feature keeps Feature 1's recorded Tickets, which order nothing here.
    const ticketUnder = (ticket: number, parent: number, title: string) => ({
      ...PARENTED,
      url: `https://github.com/owner-1/repo-2/issues/${ticket}`,
      title: `Ticket ${ticket}`,
      parent: { ...PARENTED.parent, url: `https://github.com/owner-1/repo-2/issues/${parent}`, title },
    })
    const app = stunt(
      fakeGitHub([checkResponse(response)], GITHUB_TRACKER, {
        'owner-1/repo-2#12': ticketUnder(12, 1, 'feature 2'),
        'owner-1/repo-2#20': ticketUnder(20, 15, 'Feature 2'),
        'owner-1/repo-2#30': ticketUnder(30, 16, 'Feature 10'),
      })
    )

    await app.check()

    expect(groupsOf(await app.pageModel(), 'owner-1/repo-2')).toEqual([
      { feature: featureAt(15, 'Feature 2'), prs: rows('owner-1/repo-2', 10420) },
      { feature: featureAt(1, 'feature 2'), prs: rows('owner-1/repo-2', 10412) },
      { feature: featureAt(16, 'Feature 10'), prs: rows('owner-1/repo-2', 9968) },
    ])
  })

  it('groups the Review inbox by Feature the same way, Unfiled first, oldest request first', async () => {
    const inbox = inboxRows(await modelOf(checkResponse(authoredFull, inboxFull)), 'owner-1/repo-2')
    const row = (number: number) => inbox.find((pr) => pr.number === number)
    const response = structuredClone(inboxFull)
    // #10404 was updated last, then #10306, then #10255, then #10419.
    withBody('Closes #20')(response.data.inbox.nodes.find((pr) => pr.number === 10404) as object)
    withBody('Closes #12')(response.data.inbox.nodes.find((pr) => pr.number === 10306) as object)
    withBody('Closes #3')(response.data.inbox.nodes.find((pr) => pr.number === 10419) as object)
    const app = stunt(
      fakeGitHub([checkResponse(authoredFull, response)], GITHUB_TRACKER, {
        'owner-1/repo-2#12': PARENTED,
        'owner-1/repo-2#3': { ...PARENTED, url: 'https://github.com/owner-1/repo-2/issues/3', title: 'Ticket 2' },
        'owner-1/repo-2#20': { ...PARENTLESS, url: 'https://github.com/owner-1/repo-2/issues/20', title: 'Feature 2' },
      })
    )

    await app.check()

    const model = await app.pageModel()
    expect(model.repositories.find((repository) => repository.name === 'owner-1/repo-2')?.reviewInbox).toEqual([
      { feature: null, prs: [row(10255)] },
      { feature: FEATURE_1, prs: [row(10419), row(10306)] },
      { feature: featureAt(20, 'Feature 2'), prs: [row(10404)] },
    ])
  })

  it('asks GitHub for every Ticket the PRs of GitHub repositories name in one query, each once', async () => {
    const authored = structuredClone(authoredFull)
    const inbox = structuredClone(inboxFull)
    withBody('Closes #12')(authored.data.authored.nodes.find((pr) => pr.number === 10420) as object)
    withBody('Part of #1')(authored.data.authored.nodes.find((pr) => pr.number === 10412) as object)
    withBody('Closes #12')(inbox.data.inbox.nodes.find((pr) => pr.number === 10419) as object)
    // owner-2/repo-4 declares no Issue tracker.
    withBody('Closes #12')(authored.data.authored.nodes.find((pr) => pr.number === 25) as object)
    const github = fakeGitHub([checkResponse(authored, inbox)], GITHUB_TRACKER, {
      'owner-1/repo-2#12': PARENTED,
      'owner-1/repo-2#1': PARENTLESS,
    })

    await stunt(github).check()

    expect(github.ticketCalls).toHaveLength(1)
    const { variables } = github.ticketCalls[0]
    const asked = Object.keys(variables)
      .filter((key) => key.startsWith('owner'))
      .map((key) => `${variables[key]}/${variables[key.replace('owner', 'name')]}#${variables[key.replace('owner', 'number')]}`)
    expect(asked.toSorted()).toEqual(['owner-1/repo-2#1', 'owner-1/repo-2#12'])
  })

  it('asks GitHub for no Ticket when no PR names one', async () => {
    const github = fakeGitHub([checkResponse(authoredFull, inboxFull)], GITHUB_TRACKER)

    await stunt(github).check()

    expect(github.ticketCalls).toEqual([])
  })

  it('links a PR by its first Closes or Part of line, in any case, and by no other mention of an issue', async () => {
    const response = structuredClone(authoredFull)
    withBody('Fixes #12\n\nThis closes #12, see Closes #12.\n\n- Closes #12\n\nCloses owner-1/repo-2#12\n')(
      response.data.authored.nodes.find((pr) => pr.number === 10420) as object
    )
    withBody('## What\n\nPart of #1\nCloses #12\n')(response.data.authored.nodes.find((pr) => pr.number === 10412) as object)
    withBody('closes #12\n')(response.data.authored.nodes.find((pr) => pr.number === 9968) as object)
    const github = fakeGitHub([checkResponse(response)], GITHUB_TRACKER, {
      'owner-1/repo-2#1': PARENTLESS,
      'owner-1/repo-2#12': PARENTED,
    })
    const app = stunt(github)

    await app.check()

    expect(groupsOf(await app.pageModel(), 'owner-1/repo-2')).toEqual([
      { feature: null, prs: rows('owner-1/repo-2', 10420) },
      { feature: FEATURE_1, prs: rows('owner-1/repo-2', 9968, 10412) },
    ])
  })

  it('leaves a PR Unfiled when GitHub does not find the issue its body names', async () => {
    const response = withPR(10420, withBody('Closes #99999'))
    const app = stunt(
      fakeGitHub([checkResponse(response)], GITHUB_TRACKER, { 'owner-1/repo-2#99999': NOT_FOUND })
    )

    await app.check()

    expect(groupsOf(await app.pageModel(), 'owner-1/repo-2')).toEqual([
      { feature: null, prs: rows('owner-1/repo-2', 10420, 10412, 9968) },
    ])
  })

  it('leaves a PR Unfiled when the token may not read the repository of the issue its body names', async () => {
    const response = withPR(10420, withBody('Closes #12'))
    const app = stunt(fakeGitHub([checkResponse(response)], GITHUB_TRACKER, { 'owner-1/repo-2#12': FORBIDDEN }))

    await app.check()

    expect(groupsOf(await app.pageModel(), 'owner-1/repo-2')).toEqual([
      { feature: null, prs: rows('owner-1/repo-2', 10420, 10412, 9968) },
    ])
  })

  it('fails a check on any other GitHub error reading Tickets', async () => {
    const response = withPR(10420, withBody('Closes #12'))
    const github = fakeGitHub([checkResponse(response)], GITHUB_TRACKER)
    const answer = github.graphql
    github.graphql = async (query, variables) => {
      if (query.startsWith('query Tickets')) return { errors: [{ type: 'RATE_LIMITED', message: 'API rate limit exceeded' }] }
      return answer(query, variables)
    }

    await expect(stunt(github).check()).rejects.toThrow('API rate limit exceeded')
  })
})

describe('Stacked PRs', () => {
  // An open PR of owner-1/repo-2, unless another repository is given, based on
  // branch `base`, with head branch `head`, in a fork when `isCrossRepository`.
  type GivenPR = {
    number: number;
    base: string;
    head: string;
    isCrossRepository?: boolean;
    repository?: string;
    updatedAt?: string;
    body?: string;
  }

  // `prs` as GitHub returns them, everything not given as in `recorded`.
  function stackable (recorded: object, prs: GivenPR[]) {
    return prs.map(({ base, head, isCrossRepository = false, repository = 'owner-1/repo-2', ...given }) => ({
      ...recorded,
      ...given,
      repository: { nameWithOwner: repository },
      baseRefName: base,
      headRefName: head,
      isCrossRepository,
    }))
  }

  // A response whose Authored PRs are `prs`.
  function authoredStack (...prs: GivenPR[]): Recorded {
    const [recorded] = authoredFull.data.authored.nodes
    return { data: { ...authoredFull.data, authored: { ...authoredFull.data.authored, nodes: stackable(recorded, prs) } } }
  }

  // A response whose Review inbox is `prs`, all requested at the same time.
  function inboxStack (...prs: GivenPR[]): Recorded {
    const [recorded] = inboxFull.data.inbox.nodes
    return { data: { ...inboxFull.data, inbox: { ...inboxFull.data.inbox, nodes: stackable(recorded, prs) } } }
  }

  // Each group's PRs under its Feature's name, each by its number and how deep
  // it is nested.
  function nesting (groups: { feature: { name: string } | null; prs: { number: number; depth: number }[] }[] = []) {
    return groups.map(({ feature, prs }) => [feature?.name ?? null, prs.map(({ number, depth }) => [number, depth])])
  }

  // The nesting on each of owner-1/repo-2's tabs in `model`.
  function tabs (model: Awaited<ReturnType<typeof modelOf>>) {
    const repository = model.repositories.find(({ name }) => name === 'owner-1/repo-2')
    return { authoredPRs: nesting(repository?.authoredPRs), reviewInbox: nesting(repository?.reviewInbox) }
  }

  // #2 and #3 are stacked on #1, and #4 on #3.
  const STACK: GivenPR[] = [
    { number: 4, base: 'write', head: 'batch', updatedAt: '2026-10-31T12:00:00Z' },
    { number: 3, base: 'store', head: 'write', updatedAt: '2026-10-28T12:00:00Z' },
    { number: 2, base: 'store', head: 'read', updatedAt: '2026-10-30T12:00:00Z' },
    { number: 1, base: 'main', head: 'store', updatedAt: '2026-10-29T12:00:00Z' },
  ]
  const NESTED = [[null, [[1, 0], [2, 1], [3, 1], [4, 2]]]]

  it('show under their Parent PR among the Authored PRs, at any depth, those of one Parent PR by number', async () => {
    expect(tabs(await modelOf(checkResponse(authoredStack(...STACK)))).authoredPRs).toEqual(NESTED)
  })

  it('show under their Parent PR in the Review inbox', async () => {
    expect(tabs(await modelOf(checkResponse(NO_AUTHORED, inboxStack(...STACK)))).reviewInbox).toEqual(NESTED)
  })

  it('leave the counts as they are without them', async () => {
    const model = await modelOf(checkResponse(authoredStack(...STACK)))

    expect(model.repositories[0].counts).toEqual({ authoredPRs: 4, reviewInbox: 0 })
  })

  it('do not move their stack, which is placed by when its top-level PR was updated', async () => {
    const authored = authoredStack(
      { number: 1, base: 'main', head: 'store', updatedAt: '2026-10-29T12:00:00Z' },
      { number: 2, base: 'store', head: 'read', updatedAt: '2026-10-31T12:00:00Z' },
      { number: 3, base: 'main', head: 'docs', updatedAt: '2026-10-30T12:00:00Z' }
    )

    expect(tabs(await modelOf(checkResponse(authored))).authoredPRs).toEqual([[null, [[3, 0], [1, 0], [2, 1]]]])
  })

  it('are top-level on a tab that does not list their Parent PR', async () => {
    const authored = authoredStack(
      { number: 1, base: 'main', head: 'store' },
      { number: 4, base: 'read', head: 'cache' }
    )
    const inbox = inboxStack({ number: 2, base: 'store', head: 'read' }, { number: 3, base: 'merged', head: 'docs' })

    const { authoredPRs, reviewInbox } = tabs(await modelOf(checkResponse(authored, inbox)))

    expect(authoredPRs).toEqual([[null, [[1, 0], [4, 0]]]])
    expect(reviewInbox).toEqual([[null, [[2, 0], [3, 0]]]])
  })

  it('are never stacked on a PR from a fork, whatever its branch is named, but can be from one', async () => {
    const authored = authoredStack(
      { number: 1, base: 'main', head: 'main', isCrossRepository: true },
      { number: 2, base: 'main', head: 'store' },
      { number: 3, base: 'store', head: 'read', isCrossRepository: true }
    )

    expect(tabs(await modelOf(checkResponse(authored))).authoredPRs).toEqual([[null, [[1, 0], [2, 0], [3, 1]]]])
  })

  it('are not stacked on a PR of another repository with the branch they are based on', async () => {
    const authored = authoredStack(
      { number: 1, base: 'main', head: 'store', repository: 'owner-1/repo-1' },
      { number: 2, base: 'store', head: 'read' }
    )

    const model = await modelOf(checkResponse(authored))

    expect(model.repositories.map(({ name, authoredPRs }) => [name, nesting(authoredPRs)])).toEqual([
      ['owner-1/repo-1', [[null, [[1, 0]]]]],
      ['owner-1/repo-2', [[null, [[2, 0]]]]],
    ])
  })

  it('are stacked on the lowest-numbered of the PRs sharing the branch they are based on', async () => {
    const authored = authoredStack(
      { number: 2, base: 'main', head: 'store' },
      { number: 3, base: 'release', head: 'store' },
      { number: 4, base: 'store', head: 'read' }
    )

    expect(tabs(await modelOf(checkResponse(authored))).authoredPRs).toEqual([[null, [[2, 0], [4, 1], [3, 0]]]])
  })

  it('are top-level when the lowest-numbered PR sharing the branch they are based on is on the other tab', async () => {
    const authored = authoredStack({ number: 1, base: 'main', head: 'store' })
    const inbox = inboxStack({ number: 2, base: 'release', head: 'store' }, { number: 3, base: 'store', head: 'read' })

    expect(tabs(await modelOf(checkResponse(authored, inbox))).reviewInbox).toEqual([[null, [[2, 0], [3, 0]]]])
  })

  it('in a loop all show once, under the lowest-numbered of them, with any PR stacked on the loop', async () => {
    const authored = authoredStack(
      { number: 1, base: 'c', head: 'docs' },
      { number: 2, base: 'd', head: 'b' },
      { number: 3, base: 'b', head: 'c' },
      { number: 4, base: 'c', head: 'd' }
    )

    expect(tabs(await modelOf(checkResponse(authored))).authoredPRs).toEqual([[null, [[2, 0], [3, 1], [1, 2], [4, 2]]]])
  })

  it('in a loop a tab lists only part of show under those Parent PRs it lists', async () => {
    const authored = authoredStack({ number: 1, base: 'b', head: 'a' }, { number: 2, base: 'c', head: 'b' })
    const inbox = inboxStack({ number: 3, base: 'a', head: 'c' })

    expect(tabs(await modelOf(checkResponse(authored, inbox)))).toEqual({
      authoredPRs: [[null, [[2, 0], [1, 1]]]],
      reviewInbox: [[null, [[3, 0]]]],
    })
  })

  // #12 is a Ticket of Feature 1, and #20 a Feature with no Tickets.
  const FEATURES: Record<string, Ticket> = {
    'owner-1/repo-2#12': PARENTED,
    'owner-1/repo-2#20': { ...PARENTLESS, url: 'https://github.com/owner-1/repo-2/issues/20', title: 'Feature 2' },
  }

  it.each<['authoredPRs' | 'reviewInbox', (...prs: GivenPR[]) => unknown]>([
    ['authoredPRs', (...prs) => checkResponse(authoredStack(...prs))],
    ['reviewInbox', (...prs) => checkResponse(NO_AUTHORED, inboxStack(...prs))],
  ])("show in their Parent PR's group in %s, whatever Feature they ship, leaving no heading without PRs", async (tab, response) => {
    const inGroupsOf = async (...prs: GivenPR[]) => {
      const dataDir = await mkdtemp(path.join(dir, 'grouped-'))
      const github = fakeGitHub([response(...prs)], { 'owner-1/repo-2': DECLARED }, FEATURES)
      const app = openStunt({ github, dataDir, configPath: configPath(), home: home(), clock: { now: () => NOW } })
      await app.check()
      return tabs(await app.pageModel())[tab]
    }

    expect(
      await inGroupsOf(
        { number: 1, base: 'main', head: 'store', body: 'Closes #12' },
        { number: 2, base: 'store', head: 'read', body: 'Closes #20' },
        { number: 3, base: 'read', head: 'cache', body: '' }
      )
    ).toEqual([['Feature 1', [[1, 0], [2, 1], [3, 2]]]])
    expect(
      await inGroupsOf(
        { number: 1, base: 'main', head: 'store', body: '' },
        { number: 2, base: 'store', head: 'read', body: 'Closes #12' }
      )
    ).toEqual([[null, [[1, 0], [2, 1]]]])
  })

  it.each<['authoredPRs' | 'reviewInbox', (...prs: GivenPR[]) => unknown]>([
    ['authoredPRs', (...prs) => checkResponse(authoredStack(...prs))],
    ['reviewInbox', (...prs) => checkResponse(NO_AUTHORED, inboxStack(...prs))],
  ])('are never stacked in %s on a PR from the default branch, such as a release, which can be a Stacked PR itself', async (tab, response) => {
    const prs = [
      { number: 49, base: 'live', head: 'production', body: '' },
      { number: 50, base: 'production', head: 'main', body: '' },
      { number: 51, base: 'main', head: 'store', body: 'Closes #12' },
      { number: 52, base: 'main', head: 'docs', body: 'Closes #20' },
    ]
    const app = stunt(fakeGitHub([response(...prs)], { 'owner-1/repo-2': DECLARED }, FEATURES))

    await app.check()

    expect(tabs(await app.pageModel())[tab]).toEqual([
      [null, [[49, 0], [50, 1]]],
      ['Feature 1', [[51, 0]]],
      ['Feature 2', [[52, 0]]],
    ])
  })

  it('show under their Parent PR when the token may not read the default branch', async () => {
    const response = checkResponse(authoredStack(...STACK)) as unknown as {
      data: { authored: { nodes: { repository: { defaultBranchRef?: null } }[] } };
    }
    const errors = response.data.authored.nodes.map(({ repository }, index) => {
      repository.defaultBranchRef = null
      return forbidden(['authored', 'nodes', index, 'repository', 'defaultBranchRef'])
    })

    expect(tabs(await modelOf({ ...response, errors })).authoredPRs).toEqual(NESTED)
  })

  it("are in their own Feature's group on a tab that does not list their Parent PR", async () => {
    const authored = authoredStack({ number: 2, base: 'store', head: 'read', body: 'Closes #12' })
    const inbox = inboxStack({ number: 1, base: 'main', head: 'store', body: 'Closes #20' })
    const app = stunt(fakeGitHub([checkResponse(authored, inbox)], { 'owner-1/repo-2': DECLARED }, FEATURES))

    await app.check()

    expect(tabs(await app.pageModel())).toEqual({
      authoredPRs: [['Feature 1', [[2, 0]]]],
      reviewInbox: [['Feature 2', [[1, 0]]]],
    })
  })

  it("do not move their stack in a Feature, which is placed by its top-level PR's Ticket", async () => {
    // Among Feature 1's Tickets #3 comes before #12, and a PR naming Feature 1
    // itself comes last.
    const authored = authoredStack(
      { number: 1, base: 'main', head: 'store', body: 'Part of #1' },
      { number: 2, base: 'store', head: 'read', body: 'Closes #3' },
      { number: 5, base: 'main', head: 'docs', body: 'Closes #12' }
    )
    const app = stunt(
      fakeGitHub([checkResponse(authored)], { 'owner-1/repo-2': DECLARED }, {
        ...FEATURES,
        'owner-1/repo-2#1': PARENTLESS,
        'owner-1/repo-2#3': { ...PARENTED, url: 'https://github.com/owner-1/repo-2/issues/3', title: 'Ticket 2' },
      })
    )

    await app.check()

    expect(tabs(await app.pageModel()).authoredPRs).toEqual([['Feature 1', [[5, 0], [1, 0], [2, 1]]]])
  })

  it('leave top-level PRs the default order ties as GitHub lists them', async () => {
    const inbox = inboxStack({ number: 20, base: 'main', head: 'store' }, { number: 10, base: 'main', head: 'docs' })

    expect(tabs(await modelOf(checkResponse(NO_AUTHORED, inbox))).reviewInbox).toEqual([[null, [[20, 0], [10, 0]]]])
  })

  it('count toward the most recently updated PR that Features of one name are ordered by', async () => {
    const authored = authoredStack(
      { number: 1, base: 'main', head: 'store', body: 'Closes #20', updatedAt: '2026-10-28T12:00:00Z' },
      { number: 2, base: 'store', head: 'read', body: '', updatedAt: '2026-10-31T12:00:00Z' },
      { number: 3, base: 'main', head: 'docs', body: 'Closes #21', updatedAt: '2026-10-30T12:00:00Z' }
    )
    const feature = (number: number): Ticket => ({
      ...PARENTLESS,
      url: `https://github.com/owner-1/repo-2/issues/${number}`,
      title: 'Feature 2',
    })
    const app = stunt(
      fakeGitHub([checkResponse(authored)], { 'owner-1/repo-2': DECLARED }, {
        'owner-1/repo-2#20': feature(20),
        'owner-1/repo-2#21': feature(21),
      })
    )

    await app.check()

    expect(tabs(await app.pageModel()).authoredPRs).toEqual([
      ['Feature 2', [[1, 0], [2, 1]]],
      ['Feature 2', [[3, 0]]],
    ])
  })

  it('in a state saved before branches were read are top-level until the next check', async () => {
    const stack = [
      { number: 1, base: 'main', head: 'store' },
      { number: 2, base: 'store', head: 'read' },
    ]
    const requested = [
      { number: 3, base: 'main', head: 'docs' },
      { number: 4, base: 'docs', head: 'guide' },
    ]
    const response = checkResponse(authoredStack(...stack), inboxStack(...requested))
    const app = stunt(fakeGitHub([response, response]))
    await app.check()
    const { authoredPRs, reviewInbox, ...saved } = await savedState()
    const withoutBranches = (prs: unknown) => (prs as { branches: unknown }[]).map(({ branches: _branches, ...pr }) => pr)
    await writeFile(
      path.join(dir, 'data', 'state.json'),
      JSON.stringify({ ...saved, authoredPRs: withoutBranches(authoredPRs), reviewInbox: withoutBranches(reviewInbox) })
    )

    expect(tabs(await app.pageModel())).toEqual({
      authoredPRs: [[null, [[1, 0], [2, 0]]]],
      reviewInbox: [[null, [[3, 0], [4, 0]]]],
    })

    await app.check()

    expect(tabs(await app.pageModel())).toEqual({
      authoredPRs: [[null, [[1, 0], [2, 1]]]],
      reviewInbox: [[null, [[3, 0], [4, 1]]]],
    })
  })
})

describe('checking on a schedule', () => {
  beforeEach(() => {
    // Only the schedule's timers are fake; file system work runs for real.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  // Waits for real file system work until the schedule reaches a state.
  async function until (condition: () => boolean) {
    for (let turn = 0; turn < 1000 && !condition(); turn++) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    expect(condition()).toBe(true)
  }

  // Waits until `count` checks have finished and the next one is scheduled.
  function checked (github: { calls: GraphQLCall[] }, count: number) {
    return until(() => github.calls.length === count && vi.getTimerCount() === 1)
  }

  it('checks at once, then every 60 seconds by default', async () => {
    const github = fakeGitHub([checkResponse(authoredFull), checkResponse(authoredFull)])

    const { stop } = await stunt(github).start()
    await checked(github, 1)
    await vi.advanceTimersByTimeAsync(59_999)
    expect(github.calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await checked(github, 2)

    stop()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('checks at the interval set in the config', async () => {
    await writeConfig({ checkIntervalSeconds: 120 })
    const github = fakeGitHub([checkResponse(authoredFull), checkResponse(authoredFull)])

    const { stop } = await stunt(github).start()
    await checked(github, 1)
    await vi.advanceTimersByTimeAsync(119_999)
    expect(github.calls).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(1)
    await checked(github, 2)

    stop()
  })

  it("tells the listener each check's Notifications, once the check is stored", async () => {
    const inbox = inboxHolding(368)
    const github = fakeGitHub([checkResponse(NO_AUTHORED, inbox), checkResponse(NO_AUTHORED, inbox)])
    const app = stunt(github)
    const heard: { titles: string[]; repositories: number }[] = []

    const { stop } = await app.start(async (notifications) => {
      const model = await app.pageModel()
      heard.push({
        titles: notifications.map((notification) => notification.title),
        repositories: model.repositories.length,
      })
    })
    await checked(github, 1)
    await until(() => heard.length === 1)
    await vi.advanceTimersByTimeAsync(60_000)
    await checked(github, 2)
    await until(() => heard.length === 2)

    expect(heard).toEqual([
      { titles: ['owner-1/repo-3#368: Review request by user-2'], repositories: 1 },
      { titles: [], repositories: 1 },
    ])
    stop()
  })

  it('keeps checking after a check fails', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const github = fakeGitHub([])

    const { stop } = await stunt(github).start()
    await checked(github, 1)
    await vi.advanceTimersByTimeAsync(60_000)
    await checked(github, 2)

    expect(logged).toHaveBeenCalledWith('stunt: check failed:', expect.any(Error))
    stop()
  })

  it('checks now when asked to, without waiting for the interval', async () => {
    const github = fakeGitHub([checkResponse(authoredFull), checkResponse(authoredFull)])

    const { stop, checkNow } = await stunt(github).start()
    await checked(github, 1)
    await checkNow()

    expect(github.calls).toHaveLength(2)
    stop()
  })

  it('checks next one interval after checking now', async () => {
    const github = fakeGitHub([checkResponse(authoredFull), checkResponse(authoredFull), checkResponse(authoredFull)])

    const { stop, checkNow } = await stunt(github).start()
    await checked(github, 1)
    await vi.advanceTimersByTimeAsync(30_000)
    await checkNow()
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(59_999)
    expect(github.calls).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1)
    await checked(github, 3)

    stop()
  })

  it('joins the check running when asked to check now', async () => {
    const github = fakeGitHub([checkResponse(authoredFull), checkResponse(authoredFull)])
    const heard: number[] = []

    const { stop, checkNow } = await stunt(github).start(() => heard.push(github.calls.length))
    await checkNow()

    expect(github.calls).toHaveLength(1)
    expect(heard).toEqual([1])
    expect(vi.getTimerCount()).toBe(1)
    stop()
  })

  it('fails to check now when the check fails, and keeps checking', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const github = fakeGitHub([checkResponse(authoredFull)])

    const { stop, checkNow } = await stunt(github).start()
    await checked(github, 1)

    await expect(checkNow()).rejects.toThrow('no recorded response left')
    expect(vi.getTimerCount()).toBe(1)
    stop()
  })

  it('refuses to check now once stopped', async () => {
    const github = fakeGitHub([checkResponse(authoredFull), checkResponse(authoredFull)])

    const { stop, checkNow } = await stunt(github).start()
    await checked(github, 1)
    stop()

    await expect(checkNow()).rejects.toThrow('checking has stopped')
    expect(github.calls).toHaveLength(1)
  })

  // The search a check query of `call` makes for Authored PRs, telling a
  // Repository check's query from a check's.
  function searchOf (call: GraphQLCall) {
    return call.variables.authoredSearch
  }

  it('checks a repository when asked to, telling the listener, and checks next on time', async () => {
    const later = checkResponse(NO_AUTHORED, inboxHolding(368, 10419))
    const github = fakeGitHub([checkResponse(NO_AUTHORED, inboxHolding(368)), inRepository(later, 'owner-1/repo-2'), later])
    const heard: string[][] = []

    const { stop, checkRepository } = await stunt(github).start((notifications) =>
      heard.push(notifications.map((notification) => notification.title))
    )
    await checked(github, 1)
    await vi.advanceTimersByTimeAsync(30_000)
    await checkRepository('owner-1/repo-2')

    expect(heard).toEqual([
      ['owner-1/repo-3#368: Review request by user-2'],
      ['owner-1/repo-2#10419: Review request by user-5'],
    ])
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(29_999)
    expect(github.calls.map(searchOf)).toEqual([
      'is:pr is:open author:@me',
      'is:pr is:open author:@me repo:owner-1/repo-2',
    ])
    await vi.advanceTimersByTimeAsync(1)
    await checked(github, 3)

    stop()
  })

  it('tells the listener the repository a Repository check covered, and none for a check', async () => {
    const response = checkResponse(authoredFull)
    const github = fakeGitHub([response, inRepository(response, 'owner-1/repo-2'), response])
    const heard: (string | undefined)[] = []

    const { stop, checkNow, checkRepository } = await stunt(github).start((_, repository) => heard.push(repository))
    await checked(github, 1)
    await checkRepository('owner-1/repo-2')
    await checkNow()

    expect(heard).toEqual([undefined, 'owner-1/repo-2', undefined])
    stop()
  })

  it('joins the check running when asked to check a repository', async () => {
    const github = fakeGitHub([checkResponse(authoredFull), checkResponse(authoredFull)])
    const heard: number[] = []

    const { stop, checkRepository } = await stunt(github).start(() => heard.push(github.calls.length))
    await checkRepository('owner-1/repo-2')

    expect(github.calls).toHaveLength(1)
    expect(heard).toEqual([1])
    stop()
  })

  it('joins the check of a repository running when asked to check it again', async () => {
    const response = inRepository(checkResponse(authoredFull), 'owner-1/repo-2')
    const github = fakeGitHub([checkResponse(authoredFull), response, response])
    const heard: number[] = []

    const { stop, checkRepository } = await stunt(github).start(() => heard.push(github.calls.length))
    await checked(github, 1)
    await Promise.all([checkRepository('owner-1/repo-2'), checkRepository('Owner-1/Repo-2')])

    expect(github.calls).toHaveLength(2)
    expect(heard).toEqual([1, 2])
    stop()
  })

  // `github`, holding its answers to check queries from when `hold` is called
  // until the release it returns is, so the checks asking stay running.
  function holdable (github: GitHubClient) {
    let gate = Promise.resolve()
    const client: GitHubClient = {
      async graphql (query, variables) {
        const answer = github.graphql(query, variables)
        if (query.startsWith('query Check')) await gate
        return answer
      },
    }
    function hold () {
      let release = () => {}
      gate = new Promise((resolve) => (release = resolve))
      return release
    }
    return { client, hold }
  }

  // Lets real file system work run for a while.
  async function settle () {
    for (let turn = 0; turn < 100; turn++) await new Promise((resolve) => setImmediate(resolve))
  }

  // The check response `response`, restricted to the repository a
  // Repository check query asks about.
  function answering (response: { data: Record<string, unknown> }) {
    return (variables: Record<string, unknown>) =>
      inRepository(response, String(variables.authoredSearch).split('repo:')[1])
  }

  const ALL = 'is:pr is:open author:@me'
  const REPO_1 = 'is:pr is:open author:@me repo:owner-1/repo-1'
  const REPO_2 = 'is:pr is:open author:@me repo:owner-1/repo-2'

  it('checks two repositories at once', async () => {
    const response = checkResponse(authoredFull)
    const github = fakeGitHub([response, answering(response), answering(response)])
    const { client, hold } = holdable(github)

    const { stop, checkRepository } = await stunt(client).start()
    await checked(github, 1)
    const release = hold()
    const both = Promise.all([checkRepository('owner-1/repo-1'), checkRepository('owner-1/repo-2')])
    await until(() => github.calls.length === 3)
    release()
    await both

    expect(github.calls.slice(1).map(searchOf).toSorted()).toEqual([REPO_1, REPO_2])
    stop()
  })

  it('checks once the checks of repositories running are done', async () => {
    const response = checkResponse(authoredFull)
    const github = fakeGitHub([response, answering(response), response])
    const { client, hold } = holdable(github)

    const { stop, checkNow, checkRepository } = await stunt(client).start()
    await checked(github, 1)
    const release = hold()
    const repositoryChecked = checkRepository('owner-1/repo-1')
    await until(() => github.calls.length === 2)
    const checkedNow = checkNow()
    await settle()
    expect(github.calls).toHaveLength(2)
    release()
    await Promise.all([repositoryChecked, checkedNow])

    expect(github.calls.map(searchOf)).toEqual([ALL, REPO_1, ALL])
    stop()
  })

  it('joins the check waiting for the checks of repositories when asked to check another repository', async () => {
    const response = checkResponse(authoredFull)
    const github = fakeGitHub([response, answering(response), response, answering(response)])
    const { client, hold } = holdable(github)

    const { stop, checkNow, checkRepository } = await stunt(client).start()
    await checked(github, 1)
    const release = hold()
    const repositoryChecked = checkRepository('owner-1/repo-1')
    await until(() => github.calls.length === 2)
    const checkedNow = checkNow()
    const otherChecked = checkRepository('owner-1/repo-2')
    release()
    await Promise.all([repositoryChecked, checkedNow, otherChecked])

    expect(github.calls.map(searchOf)).toEqual([ALL, REPO_1, ALL])
    stop()
  })

  it('fails to check a repository when its check fails, logging it, and keeps checking on time', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    const github = fakeGitHub([checkResponse(authoredFull)])

    const { stop, checkRepository } = await stunt(github).start()
    await checked(github, 1)

    await expect(checkRepository('owner-1/repo-2')).rejects.toThrow('no recorded response left')
    expect(logged).toHaveBeenCalledWith('stunt: Repository check of owner-1/repo-2 failed:', expect.any(Error))
    expect(vi.getTimerCount()).toBe(1)
    stop()
  })

  it('refuses to check a repository once stopped', async () => {
    const github = fakeGitHub([checkResponse(authoredFull), checkResponse(authoredFull)])

    const { stop, checkRepository } = await stunt(github).start()
    await checked(github, 1)
    stop()

    await expect(checkRepository('owner-1/repo-2')).rejects.toThrow('checking has stopped')
    expect(github.calls).toHaveLength(1)
  })

  it.each([[0], [1.5], ['60']])(
    'refuses to start with a check interval of %j, naming the config file',
    async (checkIntervalSeconds) => {
      await writeConfig({ checkIntervalSeconds })

      await expect(stunt(fakeGitHub([])).start()).rejects.toThrow(
        `config file ${configPath()}: checkIntervalSeconds must be a whole number of seconds above 0`
      )
    }
  )

  it('refuses to start with a config file that is not valid JSON', async () => {
    await mkdir(path.dirname(configPath()), { recursive: true })
    await writeFile(configPath(), '{ not json')

    await expect(stunt(fakeGitHub([])).start()).rejects.toThrow(
      `config file ${configPath()} is not valid JSON`
    )
  })
})
