import type { ReactNode } from 'react'
import { Table, TableBody, TableCell, TableRow } from '@/components/ui/table'
import { cn } from '@/lib/utils'
import type { FeatureGroup } from '../stunt/page-model.ts'

// PRs in one table, under a heading per Feature, or Unfiled, so their
// columns line up across groups. The heading of a Feature with an issue shows
// the issue's number and links to it. Each group repeats `header`, the row of
// column headings, `columns` wide, told whether it is a repeat of the first
// group's, and shows its PRs as `rows`. Two Features may share a name, so a
// repeated name is keyed by how many times it has come up.
export function FeatureGroups<Row> ({
  groups,
  columns,
  header,
  rows,
}: {
  groups: FeatureGroup<Row>[];
  columns: number;
  header: (repeat: boolean) => ReactNode;
  rows: (prs: Row[]) => ReactNode;
}) {
  const seen = new Map<string, number>()
  return (
    <Table>
      {groups.map((group, index) => {
        const name = group.feature?.name ?? 'Unfiled'
        const issue = group.feature?.issue ?? null
        const count = (seen.get(name) ?? 0) + 1
        seen.set(name, count)
        return (
          <TableBody key={JSON.stringify([name, count])}>
            <TableRow className='border-0 hover:bg-transparent'>
              <TableCell
                colSpan={columns}
                className={cn('px-0 pb-1 text-sm font-medium text-muted-foreground', index > 0 && 'pt-6')}
              >
                {issue === null
                  ? name
                  : (
                      <a href={issue.url} target='_blank' rel='noreferrer' className='hover:underline'>
                        {`${name} (#${issue.number})`}
                      </a>
                    )}
              </TableCell>
            </TableRow>
            {header(index > 0)}
            {rows(group.prs)}
          </TableBody>
        )
      })}
    </Table>
  )
}
