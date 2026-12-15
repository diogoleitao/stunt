import { describe, expect, it } from 'vitest'
import type { RepositoryModel } from '../stunt/page-model.ts'
import { repositoryTabs } from './repository-tabs.ts'

function selectedBy (search: string, counts = { assignedPRs: 1, reviewInbox: 1 }) {
  return repositoryTabs({
    name: 'owner/repo',
    counts,
    searchParams: new URLSearchParams(search),
  })
    .filter((row) => row.selected)
    .map((row) => row.tab)
}

describe("a repository page's tabs", () => {
  it('lists Assigned PRs then Review inbox, with their counts and links, Assigned PRs selected with no tab', () => {
    expect(
      repositoryTabs({
        name: 'owner/repo',
        counts: { assignedPRs: 3, reviewInbox: 0 },
        searchParams: new URLSearchParams(),
      })
    ).toEqual([
      {
        tab: 'assigned-prs',
        label: 'Assigned PRs',
        count: 3,
        href: '/repos/owner/repo',
        selected: true,
        disabled: false,
      },
      {
        tab: 'review-inbox',
        label: 'Review inbox',
        count: 0,
        href: '/repos/owner/repo?tab=review-inbox',
        selected: false,
        disabled: true,
      },
    ])
  })

  it('disables a tab exactly when its count is zero', () => {
    const disabledBy = (counts: RepositoryModel['counts']) =>
      repositoryTabs({ name: 'owner/repo', counts, searchParams: new URLSearchParams() })
        .map((row) => [row.tab, row.disabled])

    expect(disabledBy({ assignedPRs: 0, reviewInbox: 2 })).toEqual([
      ['assigned-prs', true],
      ['review-inbox', false],
    ])
    expect(disabledBy({ assignedPRs: 1, reviewInbox: 1 })).toEqual([
      ['assigned-prs', false],
      ['review-inbox', false],
    ])
    expect(disabledBy({ assignedPRs: 0, reviewInbox: 0 })).toEqual([
      ['assigned-prs', true],
      ['review-inbox', true],
    ])
  })

  it('counts zero Assigned PRs', () => {
    const tabs = repositoryTabs({
      name: 'owner/repo',
      counts: { assignedPRs: 0, reviewInbox: 2 },
      searchParams: new URLSearchParams(),
    })

    expect(tabs.map((row) => [row.tab, row.count])).toEqual([
      ['assigned-prs', 0],
      ['review-inbox', 2],
    ])
  })

  it('selects only Review inbox with tab review-inbox', () => {
    expect(selectedBy('tab=review-inbox')).toEqual(['review-inbox'])
    expect(selectedBy('other=1&tab=review-inbox')).toEqual(['review-inbox'])
  })

  it('selects only Assigned PRs with an unknown, empty, differently cased, or repeated tab', () => {
    expect(selectedBy('tab=assigned-prs')).toEqual(['assigned-prs'])
    expect(selectedBy('tab=nope')).toEqual(['assigned-prs'])
    expect(selectedBy('tab=')).toEqual(['assigned-prs'])
    expect(selectedBy('tab=Review-Inbox')).toEqual(['assigned-prs'])
    expect(selectedBy('tab=review-inbox&tab=review-inbox')).toEqual(['assigned-prs'])
  })

  it("selects the other tab when the URL's tab has no PRs and the other has some", () => {
    expect(selectedBy('', { assignedPRs: 0, reviewInbox: 2 })).toEqual(['review-inbox'])
    expect(selectedBy('tab=review-inbox', { assignedPRs: 3, reviewInbox: 0 })).toEqual(['assigned-prs'])
    expect(selectedBy('tab=nope', { assignedPRs: 0, reviewInbox: 1 })).toEqual(['review-inbox'])
    expect(selectedBy('tab=review-inbox&tab=review-inbox', { assignedPRs: 0, reviewInbox: 1 })).toEqual([
      'review-inbox',
    ])
  })

  it("keeps the URL's tab when neither tab has PRs", () => {
    expect(selectedBy('', { assignedPRs: 0, reviewInbox: 0 })).toEqual(['assigned-prs'])
    expect(selectedBy('tab=review-inbox', { assignedPRs: 0, reviewInbox: 0 })).toEqual(['review-inbox'])
  })

  it("keeps the URL's tab when it has PRs, whatever the other tab holds", () => {
    expect(selectedBy('', { assignedPRs: 1, reviewInbox: 0 })).toEqual(['assigned-prs'])
    expect(selectedBy('tab=review-inbox', { assignedPRs: 0, reviewInbox: 1 })).toEqual(['review-inbox'])
  })
})
