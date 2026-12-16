import { connection } from 'next/server'
import { AuthoredPRTable } from '../../../authored-pr-table.tsx'
import { appStunt } from '../../../app-stunt.ts'
import { CheckNowButton } from '../../../check-now-button.tsx'
import { RepositoryPageTabs } from '../../../repository-page-tabs.tsx'
import { ReviewInboxTable } from '../../../review-inbox-table.tsx'

export default async function RepositoryPage ({
  params,
}: {
  params: Promise<{ owner: string; repo: string }>;
}) {
  await connection()
  const { owner, repo } = await params
  const name = `${owner}/${repo}`
  const repository = (await appStunt().pageModel()).repositories.find(
    (candidate) => candidate.name === name
  )

  return (
    <div className='flex flex-col gap-6'>
      <div className='flex items-center gap-2'>
        <h1 className='text-2xl font-semibold tracking-tight'>
          <a href={`https://github.com/${name}`} target='_blank' rel='noreferrer' className='hover:underline'>
            {name}
          </a>
        </h1>
        <CheckNowButton repository={name} />
      </div>
      <RepositoryPageTabs
        name={name}
        counts={repository?.counts ?? { authoredPRs: 0, reviewInbox: 0 }}
        panels={{
          'authored-prs':
            repository === undefined || repository.authoredPRs.length === 0
              ? (
                  <p className='text-muted-foreground'>No Authored PRs in {name}.</p>
                )
              : (
                  <AuthoredPRTable groups={repository.authoredPRs} />
                ),
          'review-inbox':
            repository === undefined || repository.reviewInbox.length === 0
              ? (
                  <p className='text-muted-foreground'>Your Review inbox in {name} is empty.</p>
                )
              : (
                  <ReviewInboxTable groups={repository.reviewInbox} />
                ),
        }}
      />
    </div>
  )
}
