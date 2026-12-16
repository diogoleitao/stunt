import type { Branches } from '../github/prs.ts'

export type StackablePR = { number: number; branches: Branches | null }

// A top-level PR, and the PRs of its stack in the order they show: itself
// first, then each Stacked PR after its Parent PR, one level deeper.
export type Stack<PR> = { top: PR; prs: { pr: PR; depth: number }[] }

// The number of each Stacked PR's Parent PR, by the Stacked PR's own number,
// among `prs`, open PRs of one repository. Of several PRs sharing a head
// branch, the lowest-numbered is the Parent PR. A branch in a fork is not the
// repository's branch of that name, so a PR from a fork is never one. Nor is a
// PR from the default branch, such as a release: PRs are based on that branch
// to merge into it, not to build on the release.
export function parentPRs (prs: StackablePR[]): Map<number, number> {
  const byHead = new Map<string, number>()
  for (const { number, branches } of prs) {
    if (branches === null || branches.fromFork || branches.fromDefault) continue
    byHead.set(branches.head, Math.min(number, byHead.get(branches.head) ?? number))
  }
  const parents = new Map<number, number>()
  for (const { number, branches } of prs) {
    const parent = branches === null ? undefined : byHead.get(branches.base)
    if (parent !== undefined) parents.set(number, parent)
  }
  return parents
}

// Whether PR `number` is the lowest-numbered of PRs stacked on each other in a
// loop. A PR only stacked on a loop is not in it.
function isLowestInLoop (number: number, parents: Map<number, number>): boolean {
  const seen = new Set<number>()
  let at = parents.get(number)
  while (at !== undefined && at > number && !seen.has(at)) {
    seen.add(at)
    at = parents.get(at)
  }
  return at === number
}

// `prs` as stacks, in the order of their top-level PRs among `prs`, each
// Stacked PR under its Parent PR in `parents`, those with the same Parent PR by
// number. A PR whose Parent PR is not among `prs` is
// top-level, and so is the lowest-numbered of PRs stacked in a loop.
export function stacksOf<PR extends StackablePR> (prs: PR[], parents: Map<number, number>): Stack<PR>[] {
  const among = new Set(prs.map((pr) => pr.number))
  const parentsAmong = new Map([...parents].filter(([, parent]) => among.has(parent)))
  const tops: PR[] = []
  const stacked = new Map<number, PR[]>()
  for (const pr of prs) {
    const parent = parentsAmong.get(pr.number)
    if (parent === undefined || isLowestInLoop(pr.number, parentsAmong)) tops.push(pr)
    else stacked.set(parent, [...(stacked.get(parent) ?? []), pr])
  }
  const nested = (pr: PR, depth: number): Stack<PR>['prs'] => [
    { pr, depth },
    ...(stacked.get(pr.number) ?? [])
      .toSorted((a, b) => a.number - b.number)
      .flatMap((stackedPR) => nested(stackedPR, depth + 1)),
  ]
  return tops.map((top) => ({ top, prs: nested(top, 0) }))
}
