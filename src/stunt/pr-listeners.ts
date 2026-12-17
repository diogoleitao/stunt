import { ANSWER_LIMIT_SECONDS, type Gh, ghOutput } from '../github/gh.ts'
import type { CheckedPRs, PRRef } from '../github/prs.ts'
import type { Clock } from './stunt.ts'

const REVIEW_SUBMITTED = 'com.github.pull_request.review.submitted.v1'
const STATE_CHANGED = 'com.github.pull_request.state.changed.v1'

// The events each PR is listened to for.
const AUTHORED_EVENTS = [REVIEW_SUBMITTED, STATE_CHANGED]
const INBOX_EVENTS = [STATE_CHANGED]

// The status lines of `gh event listen` that matter here, as gh prints them
// on stderr: its event stream attached, the first time or again, the note
// after it, and a failure it goes on from by itself.
const ATTACHED = /^Listening for events/
const ATTACHED_NOTE = /^Changes made (before|since) /
const RETRYING = /, retrying: /

// How `gh event listen` says why it ended: the account holds all the
// subscriptions it may, or listening is not to be had at all, from a gh
// without the command, or as this preview command no longer takes what it is
// given, or for an account not enrolled in the preview.
const AT_LIMIT = /subscription limit/i
const UNAVAILABLE = /^unknown (command|flag)|not_enabled|not enabled for this account/i

// GitHub not finding what was asked for: the PR, or, once the preview is
// withdrawn, event subscriptions themselves.
const NOT_FOUND = /HTTP (404|410)\b/

// More than any account may hold; gh lists 30 unless told.
const ALL_SUBSCRIPTIONS = 1000

// How long listeners that were refused, or got no answer, are set aside.
const SET_ASIDE_MS = 10 * 60_000

type Subscription = { id: string; resourceUrl: string; eventTypes: string[] }

// A PR to listen to, and its `gh event listen` process while one runs.
type PRListener = {
  pr: PRRef;
  url: string;
  eventTypes: string[];
  process?: { kill(): void };
  // Whether it exited and was started again since the last check.
  restarted: boolean;
  // Whether it starts again only after the next check.
  waiting: boolean;
  // Whether it was refused a subscription, or got no answer, and starts again
  // only once those set aside are tried again.
  setAside: boolean;
}

// Every PR in `prs` as a listener to start, in the order they get a place
// under the account's subscription limit: Authored PRs, then Review inbox PRs,
// the most recently updated first. No PR is both, as GitHub lets no one
// request a review from a PR's author.
function listenersOf ({ authoredPRs, reviewInbox }: CheckedPRs): PRListener[] {
  const listener = (eventTypes: string[]) => ({ repository, number, url }: PRRef & { url: string }): PRListener =>
    ({ pr: { repository, number }, url, eventTypes, restarted: false, waiting: false, setAside: false })
  const latestFirst = (a: { updatedAt: string }, b: { updatedAt: string }) =>
    Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
  return [
    ...authoredPRs.toSorted(latestFirst).map(listener(AUTHORED_EVENTS)),
    ...reviewInbox.toSorted(latestFirst).map(listener(INBOX_EVENTS)),
  ]
}

// A listener's identity, and its subscription's: the PR and the events. A PR
// listened to for other events, as when `gh auth switch` makes its author the
// viewer, has another listener.
function listenerKey ({ url, eventTypes }: PRListener): string {
  return [url, ...eventTypes].join(' ')
}

// Listens to PRs through `gh event listen`, one process per PR, calling
// `onChange` with the PR on each event, and each time a listener attaches,
// since no change made before that is ever reported.
export function openPRListeners (gh: Gh, clock: Clock, onChange: (pr: PRRef) => void) {
  // The PRs to listen to, in the order they get listeners.
  let listeners = new Map<string, PRListener>()
  // The deletions of subscriptions still running.
  const deletions = new Set<Promise<void>>()
  let starting = false
  // Whether this gh or account cannot listen at all, for as long as stunt runs.
  let unavailable = false
  // Whether GitHub found no event subscriptions at all since the last check.
  // It may be out of reach for a while only, which gh words the same.
  let missing = false
  let stopped = false

  // When the listeners set aside are tried again, while there are any.
  let retryAt: number | undefined
  function setAside (listener: PRListener) {
    listener.setAside = true
    retryAt ??= clock.now().getTime() + SET_ASIDE_MS
  }
  function retrySetAside () {
    for (const listener of listeners.values()) listener.setAside = false
    retryAt = undefined
  }

  // The message for each `key` is logged once, as listeners can end for the
  // same reason at every check.
  const logged = new Set<string>()
  function logOnce (message: string, key: string) {
    if (logged.has(key)) return
    logged.add(key)
    console.error(message)
  }

  // Deletes the subscription `listener` leaves behind, so it no longer counts
  // against the account's limit, and one set aside can take its place. One for
  // other events of the same PR belongs to another tool.
  async function deleteSubscription ({ url, eventTypes }: PRListener) {
    try {
      const listed = await ghOutput(gh, [
        'event', 'subscription', 'list',
        '--json', 'id,resourceUrl,eventTypes',
        '--limit', String(ALL_SUBSCRIPTIONS),
      ])
      const own = (JSON.parse(listed) as Subscription[]).filter(
        (subscription) =>
          subscription.resourceUrl.toLowerCase() === url.toLowerCase() &&
          subscription.eventTypes.toSorted().join() === eventTypes.toSorted().join()
      )
      for (const { id } of own) await ghOutput(gh, ['event', 'subscription', 'delete', id])
      if (own.length > 0) retrySetAside()
    } catch (error) {
      console.error(`stunt: deleting the event subscription of ${url} failed:`, error)
    }
  }

  // Whether GitHub has no event subscriptions at all, asked when it does not
  // find a PR to listen to, as gh words both the same.
  async function areSubscriptionsMissing (): Promise<boolean> {
    try {
      await ghOutput(gh, ['event', 'subscription', 'list', '--json', 'id', '--limit', '1'])
      return false
    } catch (error) {
      return NOT_FOUND.test(String(error))
    }
  }

  // Decides what becomes of `listener`, whose process exited by itself with
  // `lines` last on stderr.
  async function ended (listener: PRListener, lines: string[]) {
    const reason = lines.slice(0, 3).join(' ').trim() || 'gh gave no reason'
    const isUnavailable = UNAVAILABLE.test(reason)
    if (isUnavailable || (NOT_FOUND.test(reason) && await areSubscriptionsMissing())) {
      if (isUnavailable) unavailable = true
      else missing = true
      logOnce(`stunt: cannot listen to PR events, so changes show at the next check: ${reason}`, 'unavailable')
    } else if (AT_LIMIT.test(reason)) {
      setAside(listener)
      logOnce(`stunt: at the event subscription limit, so changes to some PRs show at the next check: ${reason}`, 'limit')
    } else {
      // Started again at once, but only once until the next check, so one
      // that keeps exiting does not keep spending requests.
      listener.waiting = listener.restarted
      listener.restarted = true
      logOnce(`stunt: listening to ${listener.url} ended: ${reason}`, reason)
    }
  }

  // Starts `listener`. Resolves once it has its subscription, or is waiting
  // for GitHub to answer, or has exited or been killed, as it is when it says
  // nothing for too long, so it does not hold up the others.
  function start (listener: PRListener): Promise<void> {
    return new Promise((resolve) => {
      const limit = setTimeout(() => {
        kill(listener)
        setAside(listener)
        logOnce(
          `stunt: listening to ${listener.url} got no answer within ${ANSWER_LIMIT_SECONDS} seconds, so its changes show at the next check`,
          'no answer'
        )
      }, ANSWER_LIMIT_SECONDS * 1000)
      const begun = () => {
        clearTimeout(limit)
        resolve()
      }
      // What it said since it last attached, other than that it is retrying.
      let lines: string[] = []
      // Not once it was killed, though it may still print and then exits.
      const isCurrent = () => listener.process === process
      const child = gh.run(
        ['event', 'listen', '--resource', listener.url, '--event', listener.eventTypes.join(), '--follow'],
        {
          stdout: () => { if (isCurrent()) onChange(listener.pr) },
          stderr (line) {
            if (RETRYING.test(line)) {
              begun()
            } else if (ATTACHED.test(line)) {
              lines = []
              begun()
              if (isCurrent()) onChange(listener.pr)
            } else if (!ATTACHED_NOTE.test(line)) {
              lines.push(line)
            }
          },
          async exit () {
            clearTimeout(limit)
            if (isCurrent()) {
              await ended(listener, lines)
              if (isCurrent()) listener.process = undefined
            }
            resolve()
            startMissing()
          },
        }
      )
      const process = {
        kill () {
          begun()
          child.kill()
        },
      }
      listener.process = process
    })
  }

  function kill (listener: PRListener) {
    const { process } = listener
    listener.process = undefined
    process?.kill()
  }

  // Starts every listener that is not running, one at a time, so the first
  // ones get the places left under the subscription limit. One refused does
  // not stop the rest: a subscription left by an earlier run is used again
  // even at the limit.
  async function startMissing () {
    if (starting) return
    starting = true
    try {
      for (;;) {
        // So the places they free can be taken, and a PR that comes back does
        // not use the subscription being deleted. Others can start meanwhile.
        while (deletions.size > 0) await Promise.all(deletions)
        const next = [...listeners.values()].find(
          (listener) => listener.process === undefined && !listener.waiting && !listener.setAside
        )
        if (next === undefined || stopped || unavailable || missing) return
        await start(next)
      }
    } finally {
      starting = false
    }
  }

  return {
    // Listens to every PR in `prs` from now on, and to no other, deleting the
    // subscriptions of those that left. When `retry`, as after a check of
    // every repository, listeners that keep exiting are tried again, as are
    // those set aside once it is time.
    listenTo (prs: CheckedPRs, retry: boolean) {
      if (stopped) return
      const previous = listeners
      listeners = new Map(
        listenersOf(prs).map((listener) => {
          const key = listenerKey(listener)
          return [key, previous.get(key) ?? listener]
        })
      )
      for (const [key, listener] of previous) {
        if (listeners.has(key)) continue
        kill(listener)
        if (unavailable) continue
        const deletion = deleteSubscription(listener).finally(() => deletions.delete(deletion))
        deletions.add(deletion)
      }
      if (retry) {
        missing = false
        for (const listener of listeners.values()) listener.restarted = listener.waiting = false
        if (retryAt !== undefined && clock.now().getTime() >= retryAt) retrySetAside()
      }
      startMissing()
    },

    stop () {
      stopped = true
      for (const listener of listeners.values()) kill(listener)
    },
  }
}
