import Link from 'next/link'
import { connection } from 'next/server'
import type { DashboardBadge, DashboardColumn, DashboardPR } from '../stunt/dashboard.ts'
import { appStunt } from './app-stunt.ts'
import { BADGE_TONES } from './badge-tones.ts'
import { Badge } from './badge.tsx'
import { CIDot } from './ci-dot.tsx'
import { PulsingCount } from './pulsing-count.tsx'
import { repositoryHref } from './repository-href.ts'

const BADGE_STYLES: Record<DashboardBadge['kind'], string> = {
  'merge conflict': BADGE_TONES.red,
  'changes requested': BADGE_TONES.red,
  'review requested': BADGE_TONES.amber,
  comment: BADGE_TONES.yellow,
  approved: BADGE_TONES.green,
  'no one requested': BADGE_TONES.grey,
  waiting: BADGE_TONES.dashed,
}

// The dashboard: every PR that is not a draft, in the column of whose step is
// next, side by side, or stacked in a narrow window.
export default async function DashboardPage () {
  await connection()
  const { checkedAt, dashboard } = await appStunt().pageModel()

  return (
    <div className='flex flex-col gap-6'>
      <h1 className='text-2xl font-semibold tracking-tight'>Dashboard</h1>
      {checkedAt === undefined
        ? (
            <p className='text-muted-foreground'>Waiting for the first check.</p>
          )
        : (
            <div className='grid items-start gap-x-6 gap-y-10 lg:grid-cols-3'>
              <Column title='Needs attention' column={dashboard.needsAttention} empty='Nothing needs your attention.' />
              <Column title='Waiting on others' column={dashboard.waitingOnOthers} empty='Nothing is waiting on others.' />
              <Column title='To merge' column={dashboard.toMerge} empty='Nothing to merge.' />
            </div>
          )}
    </div>
  )
}

function Column ({ title, column, empty }: { title: string; column: DashboardColumn; empty: string }) {
  return (
    <section className='flex min-w-0 flex-col gap-4'>
      <h2 className='flex items-baseline gap-2 text-lg font-medium'>
        {title}
        <PulsingCount value={column.count} className='text-sm text-muted-foreground tabular-nums' />
      </h2>
      {column.repositories.length === 0 && <p className='text-sm text-muted-foreground'>{empty}</p>}
      {column.repositories.map(({ name, hasPage, prs }) => (
        <section key={name} className='flex flex-col gap-2'>
          <h3 className='text-sm font-medium wrap-anywhere text-muted-foreground'>
            {hasPage
              ? (
                  <Link href={repositoryHref(name)} className='hover:underline'>
                    {name}
                  </Link>
                )
              : name}
          </h3>
          <ul className='flex flex-col gap-2'>
            {prs.map((pr) => (
              <li key={pr.number}>
                <Card pr={pr} />
              </li>
            ))}
          </ul>
        </section>
      ))}
    </section>
  )
}

function Card ({ pr }: { pr: DashboardPR }) {
  return (
    <div className='flex flex-col gap-1.5 rounded-lg border bg-card p-3 text-sm text-card-foreground'>
      <div className='flex items-center gap-1.5 text-muted-foreground tabular-nums'>
        <CIDot url={pr.url} ciStatus={pr.ciStatus} />#{pr.number}
      </div>
      <a href={pr.url} target='_blank' rel='noreferrer' className='font-medium wrap-anywhere hover:underline'>
        {pr.title}
      </a>
      <div className='flex flex-wrap gap-1'>
        {pr.badges.map(({ kind, text }) => (
          <Badge key={kind} className={`shrink wrap-anywhere ${BADGE_STYLES[kind]}`}>{text}</Badge>
        ))}
      </div>
    </div>
  )
}
