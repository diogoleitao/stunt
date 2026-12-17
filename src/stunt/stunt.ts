import { locateClones } from '../clones/clones.ts'
import { readConfig } from '../config/config.ts'
import { openStore, type State } from '../data/store.ts'
import type { GitHubClient } from '../github/client.ts'
import type { Gh } from '../github/gh.ts'
import {
  type AuthoredPR,
  type CheckedPRs,
  fetchPR,
  fetchPRs,
  type PRRef,
  type ReviewInboxPR,
} from '../github/prs.ts'
import { fetchThreadReplies } from '../github/reviews.ts'
import { readFeatureLinks } from './features.ts'
import { readIssueTrackers } from './issue-trackers.ts'
import {
  type Notification,
  notifications,
  reviewRequestId,
  reviewRequestPR,
  type ReviewToAnnounce,
  type SubmittedReview,
} from './notifications.ts'
import { type PageModel, pageModel } from './page-model.ts'
import { openPRListeners } from './pr-listeners.ts'

export type Clock = { now(): Date }

export type Schedule = {
  stop(): void;
  checkNow(): Promise<void>;
  checkRepository(repository: string): Promise<void>;
  checkPR(pr: PRRef): Promise<void>;
}

export type StuntOptions = {
  github: GitHubClient;
  // Runs the gh commands that listen to PR events.
  gh: Gh;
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
  return `${repositoryKey(repository)}#${number}`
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

// `authoredPRs`, each whose merge conflict GitHub has not worked out keeping
// the answer `state` has for it.
function withKnownConflicts (state: State, authoredPRs: AuthoredPR[]): AuthoredPR[] {
  const known = new Map(state.authoredPRs.map((pr) => [prId(pr), pr.mergeConflict]))
  return authoredPRs.map((pr) => ({ ...pr, mergeConflict: pr.mergeConflict ?? known.get(prId(pr)) ?? null }))
}

// The ids of the Review requests `kept` and those of `inbox`, each once.
function announcedIds (kept: string[], inbox: ReviewInboxPR[]): string[] {
  return [...new Set([...kept, ...inbox.map(reviewRequestId)])]
}

export function openStunt ({ github, gh, dataDir, configPath, home, clock }: StuntOptions) {
  const store = openStore(dataDir)

  // Gives the new reviews on `authoredPRs` in a state, replies in threads left
  // out. Asks GitHub which are replies, only when there are new comment
  // reviews.
  async function findReviewsToAnnounce (
    authoredPRs: AuthoredPR[],
    viewer: string
  ): Promise<(state: State) => ReviewToAnnounce[]> {
    const comments = newReviews(await store.load(), authoredPRs, viewer).filter(
      ({ review }) => review.state === 'COMMENTED'
    )
    const threadReplies = await fetchThreadReplies(github, comments.map(({ review }) => review.id))
    return (state) => newReviews(state, authoredPRs, viewer).filter(({ review }) => !threadReplies.has(review.id))
  }

  // Asks GitHub once for what changed, of `repository` alone when given, and
  // reads the Issue tracker of each repository with an Authored PR or a Review
  // inbox PR and the Features those PRs ship. `reviewsToAnnounce` gives the new
  // reviews in a state, and `inboxSkipped` tells whether the Review inbox
  // search skipped a PR the token may not read.
  async function look (repository?: string) {
    const config = await readConfig(configPath, home)
    const { viewer, prs, inboxSkipped } = await fetchPRs(github, repository)
    const reviewsToAnnounce = await findReviewsToAnnounce(prs.authoredPRs, viewer)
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
        authoredPRs: withKnownConflicts(state, prs.authoredPRs),
        announced: announcedIds(inboxSkipped ? state.announced : [], prs.reviewInbox),
        announcedReviews: reviewIds(prs.authoredPRs),
        issueTrackers,
        featureLinks,
      }
    })
    return notifications(unannounced, unannouncedReviews)
  }

  // Stores what a check of only some PRs saw of them, in place of what the
  // last check saw of them, leaving every PR that is `other` and the check
  // time as they were, then makes the changes `alsoChange` gives. Resolves to
  // the Notifications announcing the Review requests and reviews it saw that
  // were not announced before. A state with no record of announced reviews
  // keeps none, so the next check records every review. The Review requests of
  // the PRs checked stay announced when `inboxSkipped`, as in a check.
  async function storePartialCheck (
    other: (pr: PRRef) => boolean,
    { prs, reviewsToAnnounce, inboxSkipped }: {
      prs: CheckedPRs;
      reviewsToAnnounce: (state: State) => ReviewToAnnounce[];
      inboxSkipped: boolean;
    },
    alsoChange: (state: State) => Partial<State> = () => ({})
  ): Promise<Notification[]> {
    let unannounced: ReviewInboxPR[] = []
    let unannouncedReviews: ReviewToAnnounce[] = []
    await store.update((state) => {
      const announced = new Set(state.announced)
      unannounced = prs.reviewInbox.filter((pr) => !announced.has(reviewRequestId(pr)))
      unannouncedReviews = reviewsToAnnounce(state)
      const otherInbox = state.reviewInbox.filter(other)
      const kept = state.announced.filter((id) => inboxSkipped || other(reviewRequestPR(id)))
      const otherAuthored = state.authoredPRs.filter(other)
      const otherReviews = new Set(reviewIds(otherAuthored))
      return {
        ...state,
        authoredPRs: [...otherAuthored, ...withKnownConflicts(state, prs.authoredPRs)],
        reviewInbox: [...otherInbox, ...prs.reviewInbox],
        reviewedPRs: [...state.reviewedPRs.filter(other), ...prs.reviewedPRs],
        announced: announcedIds(kept, prs.reviewInbox),
        announcedReviews:
          state.announcedReviews === undefined
            ? undefined
            : [...state.announcedReviews.filter((id) => otherReviews.has(id)), ...reviewIds(prs.authoredPRs)],
        ...alsoChange(state),
      }
    })
    return notifications(unannounced, unannouncedReviews)
  }

  // A Repository check: looks at `repository`, as `owner/repo`, and replaces
  // what the last check saw of it. Resolves to its Notifications.
  async function checkRepository (repository: string): Promise<Notification[]> {
    const { issueTrackers, featureLinks, ...seen } = await look(repository)
    const other = (name: string) => repositoryKey(name) !== repositoryKey(repository)
    const others = <Value>(byRepository: Record<string, Value>) =>
      Object.fromEntries(Object.entries(byRepository).filter(([name]) => other(name)))
    return storePartialCheck((pr) => other(pr.repository), seen, (state) => ({
      issueTrackers: { ...others(state.issueTrackers), ...issueTrackers },
      featureLinks: { ...others(state.featureLinks), ...featureLinks },
    }))
  }

  // A PR check: looks at `pr` alone and replaces what the last check saw of
  // it, adding it to or removing it from the Authored PRs, the Review inbox,
  // and the Reviewed PRs. Resolves to its Notifications. It reads no Issue
  // tracker or Ticket, so it costs one query: until the next check, its PR
  // stays under the Feature the last check linked it to, or Unfiled.
  async function checkPR (pr: PRRef): Promise<Notification[]> {
    const { viewer, prs } = await fetchPR(github, pr)
    const reviewsToAnnounce = await findReviewsToAnnounce(prs.authoredPRs, viewer)
    return storePartialCheck(
      (candidate) => prId(candidate) !== prId(pr),
      { prs, reviewsToAnnounce, inboxSkipped: false }
    )
  }

  return {
    check,
    checkRepository,
    checkPR,

    async pageModel (): Promise<PageModel> {
      return pageModel(await store.load(), clock.now())
    },

    // Checks now, then once per check interval, timed from the end of the
    // previous check so two never run at once, telling `onChecked` each
    // stored check's Notifications. A failed check, or a failure of
    // `onChecked`, is logged and the next check runs on time. Resolves to the
    // schedule: `stop` stops checking, `checkNow` checks at once,
    // `checkRepository` makes a Repository check, telling `onChecked` its
    // Notifications and its repository, and `checkPR` makes a PR check,
    // telling it the PR's number too. Both leave the next check on time.
    // After every check, listens to the PRs stored for events, each of which
    // makes a PR check, until stopped.
    async start (
      onChecked: (notifications: Notification[], repository?: string, number?: number) => void = () => {}
    ): Promise<Schedule> {
      const { checkIntervalSeconds } = await readConfig(configPath, home)
      let stopped = false
      let timer: ReturnType<typeof setTimeout> | undefined

      // The check running now, or waiting for the Repository checks and PR
      // checks running to finish, which any check asked for meanwhile joins.
      let running: Promise<void> | undefined

      // The Repository checks running now, or waiting for the PR checks of
      // their repository running to finish, by repository, which a Repository
      // check of the same repository or a PR check in it asked for meanwhile
      // joins. Those of different repositories run at once.
      const repositoryChecks = new Map<string, Promise<void>>()

      // The PR checks running now, by PR, which a PR check of the same PR
      // asked for meanwhile joins. Those of different PRs run at once.
      const prChecks = new Map<string, Promise<void>>()

      // Joins the check under `key` in `checks`, or starts one with `start`,
      // kept there while it runs.
      const joinOrStart = (checks: Map<string, Promise<void>>, key: string, start: () => Promise<void>) => {
        let checking = checks.get(key)
        if (checking === undefined) {
          checking = start().finally(() => checks.delete(key))
          checks.set(key, checking)
        }
        return checking
      }

      // Checks with `checking`, then tells `onChecked` its Notifications,
      // `repository`, the one a Repository check or PR check covered, and
      // `number`, the PR a PR check covered. Rejects with the check's error,
      // logged after `failure`.
      const checkAndTell = async (
        checking: () => Promise<Notification[]>,
        failure: string,
        repository?: string,
        number?: number
      ) => {
        let notifications: Notification[]
        try {
          notifications = await checking()
        } catch (error) {
          console.error(failure, error)
          throw error
        }
        try {
          onChecked(notifications, repository, number)
        } catch (error) {
          console.error("stunt: telling a check's Notifications failed:", error)
        }
        listenToStoredPRs(repository === undefined)
      }

      // The check of every repository or the Repository check running now, or
      // waiting to, that covers `pr`.
      const checkCovering = (pr: PRRef) => running ?? repositoryChecks.get(repositoryKey(pr.repository))

      // The PRs to check once more when the check covering them now is done.
      const followUps = new Set<string>()

      // Runs a PR check of `pr`, which just changed. A check already running
      // may have read the PR before the change, so it is followed by one PR
      // check, for every change made meanwhile.
      const checkChangedPR = async (pr: PRRef) => {
        const id = prId(pr)
        const covering = checkCovering(pr) ?? prChecks.get(id)
        if (covering !== undefined) {
          if (followUps.has(id)) return
          followUps.add(id)
          await Promise.allSettled([covering])
          followUps.delete(id)
        }
        await schedule.checkPR(pr)
      }

      // A failed PR check is already logged, and the next check covers its PR,
      // as it does once stopped.
      const listeners = openPRListeners(gh, clock, (pr) => { checkChangedPR(pr).catch(() => {}) })

      // Listens to the Authored PRs and Review inbox PRs stored now, trying
      // listeners that ended again when `retry`.
      const listenToStoredPRs = (retry: boolean) => {
        store.load().then(
          (state) => listeners.listenTo(state, retry),
          (error) => console.error('stunt: listening to PR events failed:', error)
        )
      }

      // Rejects with the check's error once the next check is scheduled.
      const run = async () => {
        try {
          // So no PR is ever looked at by two checks at once. A failed
          // Repository check or PR check is its asker's to handle.
          await Promise.allSettled([...repositoryChecks.values(), ...prChecks.values()])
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

      const schedule: Schedule = {
        stop () {
          stopped = true
          clearTimeout(timer)
          listeners.stop()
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
          await joinOrStart(repositoryChecks, key, async () => {
            const ownPRs = [...prChecks].filter(([id]) => id.startsWith(`${key}#`))
            await Promise.allSettled(ownPRs.map(([, checking]) => checking))
            await checkAndTell(
              () => checkRepository(repository),
              `stunt: Repository check of ${repository} failed:`,
              repository
            )
          })
        },
        async checkPR (pr) {
          if (stopped) throw new Error('checking has stopped')
          const covering = checkCovering(pr)
          if (covering !== undefined) return covering
          await joinOrStart(prChecks, prId(pr), () =>
            checkAndTell(
              () => checkPR(pr),
              `stunt: PR check of ${pr.repository}#${pr.number} failed:`,
              pr.repository,
              pr.number
            )
          )
        },
      }
      checkOnTime()
      return schedule
    },
  }
}
