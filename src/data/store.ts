import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { ifExists, writeFileAtomically } from '../fs.ts'
import type { AuthoredPR, CheckedPRs } from '../github/prs.ts'
import type { FeatureLink } from '../stunt/features.ts'
import type { IssueTracker } from '../stunt/issue-trackers.ts'

// What the last check saw. Before the first check there is no checkedAt and
// no PR.
export type State = CheckedPRs & {
  checkedAt?: string;
  // The ids of the Review requests already announced, so none is announced
  // twice: those still in the Review inbox, and, when a check or Repository
  // check left out a PR the token may not read, every one announced before it
  // in the repositories it covered.
  announced: string[];
  // The ids of the reviews on Authored PRs already announced, or recorded as
  // announced without a Notification, so none is announced twice. A state
  // saved before reviews were announced has none, and its reviews are then
  // recorded without a Notification.
  announcedReviews?: string[];
  // The Issue tracker of each repository with an Authored PR or a Review inbox
  // PR that declares one stunt groups by.
  issueTrackers: Record<string, IssueTracker>;
  // The links of each Local Markdown repository's Authored PRs, and of each
  // GitHub repository's Authored PRs and Review inbox PRs, to Features.
  featureLinks: Record<string, FeatureLink[]>;
}

// An Authored PR as a state saved while Pending review existed holds it.
type SavedPR = AuthoredPR & { pendingReview?: unknown }

const EMPTY: State = {
  authoredPRs: [],
  reviewInbox: [],
  reviewedPRs: [],
  announced: [],
  issueTrackers: {},
  featureLinks: {},
}

export function defaultDataDir (home: string): string {
  return path.join(home, '.local', 'share', 'stunt')
}

// The last change queued on each state file. Kept on globalThis so every
// store on one file takes turns, across `next dev` reloads of this module too.
const queues = ((globalThis as { stuntStateQueues?: Map<string, Promise<unknown>> }).stuntStateQueues ??=
  new Map())

export function openStore (dataDir: string) {
  const statePath = path.join(dataDir, 'state.json')

  async function load (): Promise<State> {
    const text = await ifExists(readFile(statePath, 'utf8'))
    if (text === undefined) return EMPTY
    // A state saved before the Review inbox, Reviewed PRs, announced Review
    // requests, Issue trackers, or Feature links existed has none, and its
    // Authored PRs have no CI status, merge conflict, or unreadable request if
    // saved before those were read. One saved before announced reviews existed
    // has no record of them, left unset. One saved while Tasks existed holds
    // Tasks and a Baseline, which are left out. One saved while Assigned PRs
    // existed holds its PRs as Assigned PRs, each with Pending review, which is
    // left out. One saved before branches were read has PRs with none.
    const {
      tasks: _tasks,
      baseline: _baseline,
      assignedPRs,
      ...stored
    } = JSON.parse(text) as Partial<State> & {
      tasks?: unknown;
      baseline?: unknown;
      assignedPRs?: SavedPR[];
    }
    const state = { ...EMPTY, ...stored }
    const prs: SavedPR[] = stored.authoredPRs ?? assignedPRs ?? []
    return {
      ...state,
      authoredPRs: prs.map(({ pendingReview: _pendingReview, ...pr }) => ({
        ...pr,
        ciStatus: pr.ciStatus ?? null,
        mergeConflict: pr.mergeConflict ?? null,
        unreadableRequest: pr.unreadableRequest ?? false,
        branches: pr.branches ?? null,
      })),
      reviewInbox: state.reviewInbox.map((pr) => ({ ...pr, branches: pr.branches ?? null })),
    }
  }

  return {
    load,

    // Loads the state, changes it, and saves it, after every change queued
    // before it, so two changes never overwrite each other.
    update (change: (state: State) => State): Promise<void> {
      const previous = queues.get(statePath) ?? Promise.resolve()
      const next = previous
        .catch(() => {})
        .then(async () => {
          const state = change(await load())
          await writeFileAtomically(statePath, `${JSON.stringify(state, null, 2)}\n`)
        })
      queues.set(statePath, next)
      return next
    },
  }
}
