import { homedir } from 'node:os'
import { defaultConfigPath } from '../config/config.ts'
import { defaultDataDir } from '../data/store.ts'
import { ghClient } from '../github/client.ts'
import { ghCLI } from '../github/gh.ts'
import type { Notification } from '../stunt/notifications.ts'
import { openStunt, type Schedule } from '../stunt/stunt.ts'

// The app's entry into stunt: the gh CLI's github.com account, the config
// under ~/.config/stunt/, the state under ~/.local/share/stunt/, the clones
// under ~/repos unless the config says otherwise, and the real clock.
export function appStunt () {
  const home = homedir()
  return openStunt({
    github: ghClient(),
    gh: ghCLI(),
    dataDir: defaultDataDir(home),
    configPath: defaultConfigPath(home),
    home,
    clock: { now: () => new Date() },
  })
}

// One stored check, for the tabs open when it ran: when it was sent to them,
// the Notifications it made, each with an id of its own, the repository a
// Repository check or PR check covered, unset for a check of every
// repository, and the number of the PR a PR check covered, unset for the
// others.
export type LiveUpdate = { sentAt: string; notifications: Notification[]; repository?: string; number?: number }

type Listener = (update: LiveUpdate) => void

const running = globalThis as { stuntSchedule?: Schedule; stuntListeners?: Set<Listener> }

// Kept on globalThis so the schedule and every open tab's stream share one
// set, across `next dev` reloads of this module too.
const listeners = (running.stuntListeners ??= new Set())

// Tells `listener` about every check from now on, until the returned function
// is called. Nothing is queued: a check made before it was added is never told.
export function listenToChecks (listener: Listener): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

// Starts the server's checks, once per process: `next dev` can load this
// module again without starting a second schedule.
export async function startChecking (): Promise<void> {
  if (running.stuntSchedule !== undefined) return
  running.stuntSchedule = await appStunt().start((notifications, repository, number) => {
    const update: LiveUpdate = { sentAt: new Date().toISOString(), notifications, repository, number }
    for (const listener of listeners) listener(update)
  })
  // `stunt stop` signals the gh processes listening to PRs too. Stopped here,
  // they are not started again while Next.js waits for open tabs to close.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, running.stuntSchedule.stop)
}

// Checks at once, joining the check running if there is one, and times the
// next check from its end. Rejects with the check's error, or when the
// server's checks have not started.
export async function checkNow (): Promise<void> {
  if (running.stuntSchedule === undefined) throw new Error('checking has not started')
  await running.stuntSchedule.checkNow()
}

// Makes a Repository check of `repository`, as `owner/repo`, joining the
// check running if there is one, and leaving the next check on time. Rejects
// with the check's error, or when the server's checks have not started.
export async function checkRepositoryNow (repository: string): Promise<void> {
  if (running.stuntSchedule === undefined) throw new Error('checking has not started')
  await running.stuntSchedule.checkRepository(repository)
}
