import { cookies } from 'next/headers'
import { connection } from 'next/server'
import type { Dashboard, DashboardBadge, DashboardPR } from '../stunt/dashboard.ts'
import { appStunt } from './app-stunt.ts'
import { BADGE_TONES } from './badge-tones.ts'
import { Badge } from './badge.tsx'
import { CIDot } from './ci-dot.tsx'
import { FoldableRepository } from './foldable-repository.tsx'
import { FOLDED_COOKIE, isFolded } from './folded-repositories.ts'
import { PulsingCount } from './pulsing-count.tsx'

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
              <Column title='Needs attention' dashboard={dashboard} column='needsAttention' empty='Nothing needs your attention.' />
              <Column title='Waiting on others' dashboard={dashboard} column='waitingOnOthers' empty='Nothing is waiting on others.' />
              <Column title='To merge' dashboard={dashboard} column='toMerge' empty='Nothing to merge.' />
            </div>
          )}
    </div>
  )
}

async function Column ({
  title,
  dashboard,
  column,
  empty,
}: {
  title: string;
  dashboard: Dashboard;
  column: keyof Dashboard;
  empty: string;
}) {
  const { count, repositories } = dashboard[column]
  const folded = (await cookies()).get(FOLDED_COOKIE)?.value

  return (
    <section className='flex min-w-0 flex-col gap-3'>
      <h2 className='flex items-baseline gap-2 text-lg font-medium'>
        {title}
        <PulsingCount value={count} className='text-sm text-muted-foreground tabular-nums' />
      </h2>
      {repositories.length === 0 && <p className='text-sm text-muted-foreground'>{empty}</p>}
      {repositories.map(({ name, hasPage, prs }) => (
        <FoldableRepository
          key={name}
          column={column}
          name={name}
          hasPage={hasPage}
          count={prs.length}
          foldedOnServer={isFolded(folded, { column, name })}
        >
          <ul className='flex flex-col gap-2'>
            {prs.map((pr) => (
              <li key={pr.number}>
                <Card pr={pr} />
              </li>
            ))}
          </ul>
        </FoldableRepository>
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
