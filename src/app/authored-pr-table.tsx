'use client'

import { ChevronRight } from 'lucide-react'
import { Fragment, useState } from 'react'
import { Button } from '@/components/ui/button'
import { TableCell, TableHead, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'
import type {
  AuthoredPRGroup,
  AuthoredPRRow,
  ReviewerRow,
  ReviewRow,
  ReviewStatus,
} from '../stunt/page-model.ts'
import { BADGE_TONES } from './badge-tones.ts'
import { Badge } from './badge.tsx'
import { CIDot } from './ci-dot.tsx'
import { FeatureGroups } from './feature-groups.tsx'
import { SortableHead } from './sortable-head.tsx'
import { type AuthoredPRColumn, nextSort, type Sort, sortedAuthoredPRs } from './sorted-groups.ts'
import { StackIndent } from './stack-indent.tsx'

const STATE_STYLES: Record<ReviewStatus | ReviewRow['state'] | ReviewerRow['state'], string> = {
  'review required': BADGE_TONES.grey,
  approved: BADGE_TONES.green,
  'changes requested': BADGE_TONES.red,
  commented: BADGE_TONES.yellow,
  dismissed: `${BADGE_TONES.grey} line-through`,
  pending: BADGE_TONES.dashed,
}

// A repository's Authored PRs, under their Feature headings, sorted within
// them by PR or Updated when that heading is clicked, each Stacked PR indented
// under its Parent PR. The colour of a reviewer's badge in a row shows where
// they stand. Opening a row shows each reviewer's latest review and who a
// review is still requested from.
export function AuthoredPRTable ({ groups }: { groups: AuthoredPRGroup[] }) {
  const [open, setOpen] = useState<ReadonlySet<number>>(new Set())
  const [sort, setSort] = useState<Sort<AuthoredPRColumn>>(null)
  const sortBy = (column: AuthoredPRColumn) => setSort((current) => nextSort(current, column))

  const toggle = (number: number) => {
    setOpen((current) => {
      const next = new Set(current)
      if (!next.delete(number)) next.add(number)
      return next
    })
  }

  return (
    <FeatureGroups
      groups={sortedAuthoredPRs(groups, sort)}
      columns={7}
      header={(repeat) => (
        <TableRow>
          <TableHead className='w-8' />
          <SortableHead column='pr' sort={sort} onSort={sortBy} repeat={repeat} className='w-20'>
            PR
          </SortableHead>
          <TableHead>Title</TableHead>
          <TableHead>Author</TableHead>
          <TableHead>Review status</TableHead>
          <TableHead>Reviewers</TableHead>
          <SortableHead column='updated' sort={sort} onSort={sortBy} repeat={repeat} className='text-right'>
            Updated
          </SortableHead>
        </TableRow>
      )}
      rows={(prs) =>
        prs.map((pr) => {
          const expanded = open.has(pr.number)
          return (
            <Fragment key={pr.number}>
              <TableRow className='cursor-pointer' onClick={() => toggle(pr.number)}>
                <TableCell className='pr-0'>
                  <Button
                    variant='ghost'
                    size='icon'
                    className='size-6'
                    aria-expanded={expanded}
                    aria-label={`${expanded ? 'Close' : 'Open'} reviews of #${pr.number}`}
                    onClick={(event) => {
                      event.stopPropagation()
                      toggle(pr.number)
                    }}
                  >
                    <ChevronRight className={cn('transition-transform', expanded && 'rotate-90')} />
                  </Button>
                </TableCell>
                <TableCell className='text-muted-foreground tabular-nums'>
                  <div className='flex items-center gap-1.5'>
                    <CIDot url={pr.url} ciStatus={pr.ciStatus} />#{pr.number}
                  </div>
                </TableCell>
                <TableCell className='max-w-0 w-full'>
                  <div className='flex items-center gap-2'>
                    <StackIndent depth={pr.depth} />
                    <a
                      href={pr.url}
                      target='_blank'
                      rel='noreferrer'
                      className='truncate font-medium hover:underline'
                      onClick={(event) => event.stopPropagation()}
                    >
                      {pr.title}
                    </a>
                    {pr.draft && <Badge className={BADGE_TONES.grey}>draft</Badge>}
                  </div>
                </TableCell>
                <TableCell className='text-muted-foreground'>{pr.author}</TableCell>
                <TableCell>
                  <Badge className={STATE_STYLES[pr.reviewStatus]}>{pr.reviewStatus}</Badge>
                </TableCell>
                <TableCell>
                  <Reviewers pr={pr} />
                </TableCell>
                <TableCell className='text-right text-muted-foreground'>{pr.updatedAgo}</TableCell>
              </TableRow>
              {expanded && (
                <TableRow className='hover:bg-transparent'>
                  <TableCell />
                  <TableCell colSpan={6} className='whitespace-normal'>
                    <ReviewDetail pr={pr} />
                  </TableCell>
                </TableRow>
              )}
            </Fragment>
          )
        })}
    />
  )
}

function Reviewers ({ pr }: { pr: AuthoredPRRow }) {
  return (
    <div className='flex flex-wrap gap-1'>
      {pr.reviewers.map(({ reviewer, state }) => (
        <Badge key={reviewer} className={STATE_STYLES[state]} state={state}>{reviewer}</Badge>
      ))}
      {pr.unreadableRequest && <Badge className={STATE_STYLES.pending} state='pending'>a reviewer</Badge>}
    </div>
  )
}

function ReviewDetail ({ pr }: { pr: AuthoredPRRow }) {
  return (
    <div className='grid gap-4 py-1 sm:grid-cols-2'>
      <div className='flex flex-col gap-1.5'>
        <h3 className='text-xs font-medium uppercase tracking-wide text-muted-foreground'>Reviews</h3>
        {pr.reviews.length === 0
          ? (
              <p className='text-muted-foreground'>No reviews yet.</p>
            )
          : (
              <ul className='flex flex-col gap-1'>
                {pr.reviews.map((review) => (
                  <li key={review.reviewer} className='flex items-center gap-2'>
                    <span className='font-medium'>{review.reviewer}</span>
                    <Badge className={STATE_STYLES[review.state]}>{review.state}</Badge>
                    <span className='ml-auto text-muted-foreground'>{review.submittedAgo}</span>
                  </li>
                ))}
              </ul>
            )}
      </div>
      <div className='flex flex-col gap-1.5'>
        <h3 className='text-xs font-medium uppercase tracking-wide text-muted-foreground'>Waiting on</h3>
        {pr.pendingReviewers.length === 0 && !pr.unreadableRequest
          ? (
              <p className='text-muted-foreground'>No one else requested.</p>
            )
          : (
              <ul className='flex flex-col gap-1'>
                {pr.pendingReviewers.map((reviewer) => (
                  <li key={reviewer} className='font-medium'>
                    {reviewer}
                  </li>
                ))}
                {pr.unreadableRequest && <li className='text-muted-foreground'>A reviewer stunt cannot name</li>}
              </ul>
            )}
      </div>
    </div>
  )
}
