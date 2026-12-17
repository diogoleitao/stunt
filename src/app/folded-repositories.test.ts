import { describe, expect, it } from 'vitest'
import { type ColumnRepository, foldedCookie, foldedValue, isFolded, toggleFolded } from './folded-repositories.ts'

const billing: ColumnRepository = { column: 'needsAttention', name: 'acme/billing' }
const web: ColumnRepository = { column: 'needsAttention', name: 'acme/web.app' }

describe('the repositories a browser folded, from its cookie', () => {
  it('are none when the browser never folded one', () => {
    expect(isFolded(undefined, billing)).toBe(false)
    expect(isFolded('', billing)).toBe(false)
  })

  it('are folded, and unfolded again, one at a time', () => {
    const both = toggleFolded(toggleFolded(undefined, billing), web)
    expect(isFolded(both, billing)).toBe(true)
    expect(isFolded(both, web)).toBe(true)

    const onlyWeb = toggleFolded(both, billing)
    expect(isFolded(onlyWeb, billing)).toBe(false)
    expect(isFolded(onlyWeb, web)).toBe(true)
    expect(toggleFolded(onlyWeb, web)).toBe('')
  })

  it('are folded in their own column only', () => {
    const folded = toggleFolded(undefined, billing)
    expect(isFolded(folded, { ...billing, column: 'waitingOnOthers' })).toBe(false)
  })

  it('do not include one whose name only starts the same', () => {
    const folded = toggleFolded(undefined, { ...billing, name: 'acme/billing-api' })
    expect(isFolded(folded, billing)).toBe(false)
  })
})

describe('the cookie that keeps the folded repositories', () => {
  it('holds them for every page for 400 days, the longest a browser keeps a cookie', () => {
    expect(foldedCookie(toggleFolded(undefined, billing))).toBe(
      'stunt-folded=needsAttention:acme/billing; path=/; max-age=34560000; samesite=lax'
    )
  })

  it("is read from among the browser's other cookies", () => {
    expect(foldedValue('stunt-theme=dark; stunt-folded=needsAttention:acme/billing')).toBe('needsAttention:acme/billing')
    expect(foldedValue('stunt-theme=dark')).toBeUndefined()
    expect(foldedValue('')).toBeUndefined()
  })
})
