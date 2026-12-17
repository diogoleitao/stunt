'use client'

import { cn } from '@/lib/utils'
import type { CIStatus } from '../stunt/page-model.ts'

const CI_DOT_STYLES: Record<CIStatus, string> = {
  passing: 'bg-emerald-500',
  pending: 'bg-amber-400',
  failing: 'bg-destructive',
}

// The PR's CI status as a dot opening its CI runs on GitHub, without opening
// or closing the table row it is in. Nothing when it has no CI status.
export function CIDot ({ url, ciStatus }: { url: string; ciStatus: CIStatus | null }) {
  if (ciStatus === null) return null
  const label = `CI ${ciStatus}`
  return (
    <a
      href={`${url}/checks`}
      target='_blank'
      rel='noreferrer'
      title={label}
      aria-label={label}
      className={cn('inline-block size-2 shrink-0 rounded-full', CI_DOT_STYLES[ciStatus])}
      onClick={(event) => event.stopPropagation()}
    />
  )
}
