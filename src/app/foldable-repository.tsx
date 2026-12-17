'use client'

import { ChevronRight } from 'lucide-react'
import Link from 'next/link'
import { type ReactNode, useSyncExternalStore } from 'react'
import { cn } from '@/lib/utils'
import type { Dashboard } from '../stunt/dashboard.ts'
import { foldedCookie, foldedValue, isFolded, withFolded } from './folded-repositories.ts'
import { PulsingCount } from './pulsing-count.tsx'
import { repositoryHref } from './repository-href.ts'

const listeners = new Set<() => void>()

function subscribeToFolds (onChange: () => void) {
  listeners.add(onChange)
  return () => listeners.delete(onChange)
}

// A repository in a column of the dashboard, with how many PRs it has there.
// Its heading folds and unfolds its PRs, `children`, except the name, which
// links to its page if it has one. The cookie alone holds what is folded, read
// again at every toggle so a fold made in another tab is kept. A toggle sets
// the opposite of what this tab shows, as another tab may have folded or
// unfolded it since this one rendered. `foldedOnServer` is whether the page
// came with it folded.
export function FoldableRepository ({
  column,
  name,
  hasPage,
  count,
  foldedOnServer,
  children,
}: {
  column: keyof Dashboard;
  name: string;
  hasPage: boolean;
  count: number;
  foldedOnServer: boolean;
  children: ReactNode;
}) {
  const folded = useSyncExternalStore(
    subscribeToFolds,
    () => isFolded(foldedValue(document.cookie), { column, name }),
    () => foldedOnServer
  )

  function toggle () {
    document.cookie = foldedCookie(withFolded(foldedValue(document.cookie), { column, name }, !folded))
    for (const listener of listeners) listener()
  }

  return (
    <section className='flex flex-col gap-1'>
      <h3
        className='-ml-1 flex cursor-pointer items-center gap-1.5 rounded-md p-1 text-sm font-medium text-muted-foreground hover:bg-muted'
        onClick={toggle}
      >
        <button
          type='button'
          aria-expanded={!folded}
          aria-label={`${folded ? 'Unfold' : 'Fold'} ${name}`}
          className='shrink-0 cursor-pointer rounded-sm outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50'
          onClick={(event) => {
            event.stopPropagation()
            toggle()
          }}
        >
          <ChevronRight className={cn('size-4 transition-transform', !folded && 'rotate-90')} />
        </button>
        {hasPage
          ? (
              <Link
                href={repositoryHref(name)}
                className='wrap-anywhere hover:underline'
                onClick={(event) => event.stopPropagation()}
              >
                {name}
              </Link>
            )
          : <span className='wrap-anywhere'>{name}</span>}
        <PulsingCount value={count} className='text-xs font-normal tabular-nums' />
      </h3>
      {!folded && children}
    </section>
  )
}
