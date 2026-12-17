import { cn } from '@/lib/utils'

// `state` is for a badge whose colour alone shows a state: it is the badge's
// tooltip, and is read out after its text.
export function Badge ({ className, state, children }: { className?: string; state?: string; children: string }) {
  return (
    <span
      title={state}
      className={cn('inline-flex shrink-0 rounded-md border px-1.5 py-0.5 text-xs font-medium', className)}
    >
      {children}
      {state !== undefined && <span className='sr-only'> {state}</span>}
    </span>
  )
}
