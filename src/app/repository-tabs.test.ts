import { describe, expect, it } from 'vitest'
import type { RepositoryModel } from '../stunt/page-model.ts'
import { repositoryTabs } from './repository-tabs.ts'

function selectedBy (search: string, counts = { authoredPRs: 1, reviewInbox: 1 }) {
  return repositoryTabs({
    name: 'owner/repo',
    counts,
    searchParams: new URLSearchParams(search),
  })
    .filter((row) => row.selected)
    .map((row) => row.tab)
}

describe("a repository page's tabs", () => {
  it('lists Authored PRs then Review inbox, with their counts and links, Authored PRs selected with no tab', () => {
    expect(
      repositoryTabs({
        name: 'owner/repo',
        counts: { authoredPRs: 3, reviewInbox: 0 },
        searchParams: new URLSearchParams(),
      })
    ).toEqual([
      {
        tab: 'authored-prs',
        label: 'Authored PRs',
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

    expect(disabledBy({ authoredPRs: 0, reviewInbox: 2 })).toEqual([
      ['authored-prs', true],
      ['review-inbox', false],
    ])
    expect(disabledBy({ authoredPRs: 1, reviewInbox: 1 })).toEqual([
      ['authored-prs', false],
      ['review-inbox', false],
    ])
    expect(disabledBy({ authoredPRs: 0, reviewInbox: 0 })).toEqual([
      ['authored-prs', true],
      ['review-inbox', true],
    ])
  })

  it('counts zero Authored PRs', () => {
    const tabs = repositoryTabs({
      name: 'owner/repo',
      counts: { authoredPRs: 0, reviewInbox: 2 },
      searchParams: new URLSearchParams(),
    })

    expect(tabs.map((row) => [row.tab, row.count])).toEqual([
      ['authored-prs', 0],
      ['review-inbox', 2],
    ])
  })

  it('selects only Review inbox with tab review-inbox', () => {
    expect(selectedBy('tab=review-inbox')).toEqual(['review-inbox'])
    expect(selectedBy('other=1&tab=review-inbox')).toEqual(['review-inbox'])
  })

  it('selects only Authored PRs with an unknown, empty, differently cased, or repeated tab', () => {
    expect(selectedBy('tab=authored-prs')).toEqual(['authored-prs'])
    expect(selectedBy('tab=nope')).toEqual(['authored-prs'])
    expect(selectedBy('tab=')).toEqual(['authored-prs'])
    expect(selectedBy('tab=Review-Inbox')).toEqual(['authored-prs'])
    expect(selectedBy('tab=review-inbox&tab=review-inbox')).toEqual(['authored-prs'])
  })

  it('selects Authored PRs with tab assigned-prs, from links made before Authored PRs replaced Assigned PRs', () => {
    expect(selectedBy('tab=assigned-prs')).toEqual(['authored-prs'])
  })

  it("selects the other tab when the URL's tab has no PRs and the other has some", () => {
    expect(selectedBy('', { authoredPRs: 0, reviewInbox: 2 })).toEqual(['review-inbox'])
    expect(selectedBy('tab=review-inbox', { authoredPRs: 3, reviewInbox: 0 })).toEqual(['authored-prs'])
    expect(selectedBy('tab=nope', { authoredPRs: 0, reviewInbox: 1 })).toEqual(['review-inbox'])
    expect(selectedBy('tab=review-inbox&tab=review-inbox', { authoredPRs: 0, reviewInbox: 1 })).toEqual([
      'review-inbox',
    ])
  })

  it("keeps the URL's tab when neither tab has PRs", () => {
    expect(selectedBy('', { authoredPRs: 0, reviewInbox: 0 })).toEqual(['authored-prs'])
    expect(selectedBy('tab=review-inbox', { authoredPRs: 0, reviewInbox: 0 })).toEqual(['review-inbox'])
  })

  it("keeps the URL's tab when it has PRs, whatever the other tab holds", () => {
    expect(selectedBy('', { authoredPRs: 1, reviewInbox: 0 })).toEqual(['authored-prs'])
    expect(selectedBy('tab=review-inbox', { authoredPRs: 0, reviewInbox: 1 })).toEqual(['review-inbox'])
  })
})
