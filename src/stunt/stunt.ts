import { locateClones } from '../clones/clones.ts'
import { readConfig } from '../config/config.ts'
import { openStore, type State } from '../data/store.ts'
import type { GitHubClient } from '../github/client.ts'
import { type AuthoredPR, fetchPRs, type PRRef, type ReviewInboxPR } from '../github/prs.ts'
import { fetchThreadReplies } from '../github/reviews.ts'
import { readFeatureLinks } from './features.ts'
import { readIssueTrackers } from './issue-trackers.ts'
import {
  type Notification,
  notifications,
  reviewRequestId,
  reviewRequestRepository,
  type ReviewToAnnounce,
  type SubmittedReview,
} from './notifications.ts'
import { type PageModel, pageModel } from './page-model.ts'

export type Clock = { now(): Date }

export type Schedule = { stop(): void; checkNow(): Promise<void>; checkRepository(repository: string): Promise<void> }

export type StuntOptions = {
  github: GitHubClient;
  dataDir: string;
  configPath: string;
  // The home directory, which holds the default clone root.
  home: string;
  clock: Clock;
}

// The key a repository is told apart by: its `owner/repo`, lowercased,
// because GitHub's names ignore case.
function repositoryKey (repository: string): string {
  return repository.toLowerCase()
}

// A PR's identity: its repository and number.
function prId ({ repository, number }: PRRef): string {
  return `${repository}#${number}`
}

// The reviews submitted on Authored PR `pr`, each with its PR.
function submittedReviews (pr: AuthoredPR): SubmittedReview[] {
  return pr.reviews.map((review) => ({ pr, review }))
}

// The ids of every review submitted on `prs`.
function reviewIds (prs: AuthoredPR[]): string[] {
  return prs.flatMap((pr) => pr.reviews.map((review) => review.id))
}

// The reviews someone other than `viewer` submitted on `authoredPRs` that
// `state` does not record as announced, leaving out those already dismissed.
// Only a PR `state` already holds as an Authored PR has any: those on a PR
// the first time it is seen are recorded without a Notification, and so is
// every review when `state` has no record of announced reviews.
function newReviews (state: State, authoredPRs: AuthoredPR[], viewer: string): ReviewToAnnounce[] {
  if (state.announcedReviews === undefined) return []
  const announced = new Set(state.announcedReviews)
  const known = new Set(state.authoredPRs.map(prId))
  return authoredPRs
    .filter((pr) => known.has(prId(pr)))
    .flatMap(submittedReviews)
    .filter((submitted): submitted is ReviewToAnnounce =>
      submitted.review.author !== viewer &&
      submitted.review.state !== 'DISMISSED' &&
      !announced.has(submitted.review.id)
    )
}

// The ids of the Review requests `kept` and those of `inbox`, each once.
function announcedIds (kept: string[], inbox: ReviewInboxPR[]): string[] {
  return [...new Set([...kept, ...inbox.map(reviewRequestId)])]
}

export function openStunt ({ github, dataDir, configPath, home, clock }: StuntOptions) {
  const store = openStore(dataDir)

  // Asks GitHub once for what changed, of `repository` alone when given, and
  // reads the Issue tracker of each repository it saw and the Features its PRs
  // ship. Asks once more, only when it saw new comment reviews, which of them
  // are replies in threads. `reviewsToAnnounce` gives the new reviews in a
  // state, those replies left out. `inboxSkipped` tells whether the Review
  // inbox search skipped a PR the token may not read.
  async function look (repository?: string) {
    const config = await readConfig(configPath, home)
    const { viewer, prs, inboxSkipped } = await fetchPRs(github, repository)
    const comments = newReviews(await store.load(), prs.authoredPRs, viewer).filter(
      ({ review }) => review.state === 'COMMENTED'
    )
    const threadReplies = await fetchThreadReplies(github, comments.map(({ review }) => review.id))
    const reviewsToAnnounce = (state: State) =>
      newReviews(state, prs.authoredPRs, viewer).filter(({ review }) => !threadReplies.has(review.id))
    const repositories = new Set([...prs.authoredPRs, ...prs.reviewInbox].map((pr) => pr.repository))
    const clones = await locateClones(config)
    const issueTrackers = await readIssueTrackers(github, [...repositories], clones)
    const featureLinks = await readFeatureLinks(github, prs, issueTrackers, clones)
    return { prs, inboxSkipped, reviewsToAnnounce, issueTrackers, featureLinks }
  }

  // Looks at every repository and stores what it saw. Resolves to the
  // Notifications announcing the Review requests and reviews not announced
  // before. A Review request whose PR the Review inbox search skipped stays
  // announced, so it is not announced again once its PR can be read.
  async function check (): Promise<Notification[]> {
    const checkedAt = clock.now().toISOString()
    const { prs, inboxSkipped, reviewsToAnnounce, issueTrackers, featureLinks } = await look()
    let unannounced: ReviewInboxPR[] = []
    let unannouncedReviews: ReviewToAnnounce[] = []
    await store.update((state) => {
      const announced = new Set(state.announced)
      unannounced = prs.reviewInbox.filter((pr) => !announced.has(reviewRequestId(pr)))
      unannouncedReviews = reviewsToAnnounce(state)
      return {
        checkedAt,
        ...prs,
        announced: announcedIds(inboxSkipped ? state.announced : [], prs.reviewInbox),
        announcedReviews: reviewIds(prs.authoredPRs),
        issueTrackers,
        featureLinks,
      }
    })
    return notifications(unannounced, unannouncedReviews)
  }

  // A Repository check: looks at `repository`, as `owner/repo`, and stores
  // what it saw of it in place of what the last check saw of it, leaving every
  // other repository and the check time as they were. Resolves to the
  // Notifications announcing its Review requests and reviews not announced
  // before. A state with no record of announced reviews keeps none, so the
  // next check records every review. Its repository's Review requests stay
  // announced when the Review inbox search skipped a PR, as in a check.
  async function checkRepository (repository: string): Promise<Notification[]> {
    const { prs, inboxSkipped, reviewsToAnnounce, issueTrackers, featureLinks } = await look(repository)
    const other = (name: string) => repositoryKey(name) !== repositoryKey(repository)
    const others = <Value>(byRepository: Record<string, Value>) =>
      Object.fromEntries(Object.entries(byRepository).filter(([name]) => other(name)))
    let unannounced: ReviewInboxPR[] = []
    let unannouncedReviews: ReviewToAnnounce[] = []
    await store.update((state) => {
      const announced = new Set(state.announced)
      unannounced = prs.reviewInbox.filter((pr) => !announced.has(reviewRequestId(pr)))
      unannouncedReviews = reviewsToAnnounce(state)
      const otherInbox = state.reviewInbox.filter((pr) => other(pr.repository))
      const kept = state.announced.filter((id) => inboxSkipped || other(reviewRequestRepository(id)))
      const otherAuthored = state.authoredPRs.filter((pr) => other(pr.repository))
      const otherReviews = new Set(reviewIds(otherAuthored))
      return {
        ...state,
        authoredPRs: [...otherAuthored, ...prs.authoredPRs],
        reviewInbox: [...otherInbox, ...prs.reviewInbox],
        announced: announcedIds(kept, prs.reviewInbox),
        announcedReviews:
          state.announcedReviews === undefined
            ? undefined
            : [...state.announcedReviews.filter((id) => otherReviews.has(id)), ...reviewIds(prs.authoredPRs)],
        issueTrackers: { ...others(state.issueTrackers), ...issueTrackers },
        featureLinks: { ...others(state.featureLinks), ...featureLinks },
      }
    })
    return notifications(unannounced, unannouncedReviews)
  }

  return {
    check,
    checkRepository,

    async pageModel (): Promise<PageModel> {
      return pageModel(await store.load(), clock.now())
    },

    // Checks now, then once per check interval, timed from the end of the
    // previous check so two never run at once, telling `onChecked` each
    // stored check's Notifications. A failed check, or a failure of
    // `onChecked`, is logged and the next check runs on time. Resolves to the
    // schedule: `stop` stops checking, `checkNow` checks at once, and
    // `checkRepository` makes a Repository check, telling `onChecked` its
    // Notifications and its repository, and leaving the next check on time.
    async start (
      onChecked: (notifications: Notification[], repository?: string) => void = () => {}
    ): Promise<Schedule> {
      const { checkIntervalSeconds } = await readConfig(configPath, home)
      let stopped = false
      let timer: ReturnType<typeof setTimeout> | undefined

      // The check running now, or waiting for the Repository checks running
      // to finish, which a check or Repository check asked for meanwhile
      // joins.
      let running: Promise<void> | undefined

      // The Repository checks running now, by repository, which a Repository
      // check of the same repository asked for meanwhile joins. Those of
      // different repositories run at once.
      const repositoryChecks = new Map<string, Promise<void>>()

      // Checks with `checking`, then tells `onChecked` its Notifications and
      // `repository`, the one a Repository check covered. Rejects with the
      // check's error, logged after `failure`.
      const checkAndTell = async (checking: () => Promise<Notification[]>, failure: string, repository?: string) => {
        let notifications: Notification[]
        try {
          notifications = await checking()
        } catch (error) {
          console.error(failure, error)
          throw error
        }
        try {
          onChecked(notifications, repository)
        } catch (error) {
          console.error("stunt: telling a check's Notifications failed:", error)
        }
      }

      // Rejects with the check's error once the next check is scheduled.
      const run = async () => {
        try {
          // So a repository is never looked at by two checks at once. A
          // failed Repository check is its asker's to handle.
          await Promise.allSettled(repositoryChecks.values())
          await checkAndTell(check, 'stunt: check failed:')
        } finally {
          // Done before scheduling, so a check asked for from here on starts
          // anew instead of joining this one and cancelling the next.
          running = undefined
          if (!stopped) timer = setTimeout(checkOnTime, checkIntervalSeconds * 1000)
        }
      }
      const runOnce = () => (running ??= run())

      // A failed check on time is already logged.
      const checkOnTime = () => { runOnce().catch(() => {}) }
      checkOnTime()

      return {
        stop () {
          stopped = true
          clearTimeout(timer)
        },
        async checkNow () {
          if (stopped) throw new Error('checking has stopped')
          if (running === undefined) clearTimeout(timer)
          await runOnce()
        },
        async checkRepository (repository) {
          if (stopped) throw new Error('checking has stopped')
          // A check covers the repository too.
          if (running !== undefined) return running
          const key = repositoryKey(repository)
          let checking = repositoryChecks.get(key)
          if (checking === undefined) {
            checking = checkAndTell(
              () => checkRepository(repository),
              `stunt: Repository check of ${repository} failed:`,
              repository
            ).finally(() => repositoryChecks.delete(key))
            repositoryChecks.set(key, checking)
          }
          await checking
        },
      }
    },
  }
}
