'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { Tabs } from 'radix-ui'
import { type ReactNode, useEffect, useRef } from 'react'
import type { RepositoryModel } from '../stunt/page-model.ts'
import { PulsingCount } from './pulsing-count.tsx'
import type { RepositoryTab } from './repository-href.ts'
import { repositoryTabs, urlTab } from './repository-tabs.ts'

// A repository page's tabs, each labelled with its count, showing the panel of
// the selected tab. A tab with no PRs is disabled. Switching tabs replaces the
// URL with the tab's link in place, so the tab shows at once and Back leaves
// the page rather than the tab. When the selected tab is not the one the URL
// asks for, because that one has no PRs, the URL is replaced with the selected
// tab's link too. Both panels stay mounted, so rows opened in one are still
// open on coming back to it.
export function RepositoryPageTabs ({
  name,
  counts,
  panels,
}: {
  name: string;
  counts: RepositoryModel['counts'];
  panels: Record<RepositoryTab, ReactNode>;
}) {
  const router = useRouter()
  const searchParams = useSearchParams()
  const asked = urlTab(searchParams)
  const tabs = repositoryTabs({ name, counts, searchParams })
  const selectedRow = tabs.find((row) => row.selected)
  const selected = selectedRow?.tab
  const selectedHref = selectedRow?.href
  const switched = useRef(false)

  // Replacing the URL, by a click or below, discards a live update's refresh
  // still in flight, which would leave the sidebar's counts out of date, so
  // refresh again once the new URL is on screen. Refreshing in the same event
  // as a click would hold the new tab back until the refresh returns.
  useEffect(() => {
    if (!switched.current) return
    switched.current = false
    router.refresh()
  }, [selected, asked, router])

  // The URL's tab has no PRs and the other tab has some, so the other tab
  // shows: make the URL name it, so a PR arriving on the URL's old tab doesn't
  // move the page back. On a full page load this runs before Next.js tracks
  // history.replaceState, so only the router can replace the URL here.
  useEffect(() => {
    if (selectedHref === undefined || selected === asked) return
    switched.current = true
    router.replace(selectedHref, { scroll: false })
  }, [selected, selectedHref, asked, router])

  function selectTab (tab: string) {
    const row = tabs.find((candidate) => candidate.tab === tab)
    if (row === undefined) return
    switched.current = true
    window.history.replaceState(null, '', row.href)
  }

  return (
    <Tabs.Root
      value={selected}
      onValueChange={selectTab}
      className='flex flex-col gap-4'
    >
      <Tabs.List className='flex gap-4 border-b'>
        {tabs.map((row) => (
          <Tabs.Trigger
            key={row.tab}
            value={row.tab}
            disabled={row.disabled}
            className='-mb-px flex items-center gap-1 rounded-t-md border-b-2 border-transparent px-1 pb-2 text-sm font-medium text-muted-foreground outline-none enabled:hover:text-foreground focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-default disabled:opacity-50 data-[state=active]:border-foreground data-[state=active]:text-foreground'
          >
            {row.label}
            <span className='font-normal text-muted-foreground tabular-nums'>
              (<PulsingCount key={name} value={row.count} />)
            </span>
          </Tabs.Trigger>
        ))}
      </Tabs.List>
      {tabs.map((row) => (
        <Tabs.Content
          key={row.tab}
          value={row.tab}
          forceMount
          className='outline-none data-[state=inactive]:hidden'
        >
          {panels[row.tab]}
        </Tabs.Content>
      ))}
    </Tabs.Root>
  )
}
