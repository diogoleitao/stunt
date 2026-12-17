import { CornerDownRight } from 'lucide-react'

// One level's indent: the width of the icon and the gap after it, so the icon
// of a PR stacked on a Stacked PR lines up with that PR's title.
const STEP_REM = 1.375

// What comes before the title of a PR nested `depth` levels deep: the indent,
// then an icon marking it as a Stacked PR. Nothing for a top-level PR.
export function StackIndent ({ depth }: { depth: number }) {
  if (depth === 0) return null
  return (
    <CornerDownRight
      role='img'
      aria-label='Stacked PR'
      className='size-3.5 shrink-0 text-muted-foreground'
      style={{ marginLeft: `${depth * STEP_REM}rem` }}
    />
  )
}
