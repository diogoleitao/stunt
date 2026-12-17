import { describe, expect, it } from 'vitest'
import { type ColumnRepository, foldedCookie, foldedValue, isFolded, withFolded } from './folded-repositories.ts'

const billing: ColumnRepository = { column: 'needsAttention', name: 'acme/billing' }
const web: ColumnRepository = { column: 'needsAttention', name: 'acme/web.app' }

describe('the repositories a browser folded, from its cookie', () => {
  it('are none when the browser never folded one', () => {
    expect(isFolded(undefined, billing)).toBe(false)
    expect(isFolded('', billing)).toBe(false)
  })

  it('are folded, and unfolded again, one at a time', () => {
    const both = withFolded(withFolded(undefined, billing, true), web, true)
    expect(isFolded(both, billing)).toBe(true)
    expect(isFolded(both, web)).toBe(true)

    const onlyWeb = withFolded(both, billing, false)
    expect(isFolded(onlyWeb, billing)).toBe(false)
    expect(isFolded(onlyWeb, web)).toBe(true)
    expect(withFolded(onlyWeb, web, false)).toBe('')
  })

  it('stay folded when folded again, or unfolded when unfolded again, as from a tab that missed the first', () => {
    const folded = withFolded(undefined, billing, true)
    expect(withFolded(folded, billing, true)).toBe(folded)
    expect(withFolded('', billing, false)).toBe('')
  })

  it('are folded in their own column only', () => {
    const folded = withFolded(undefined, billing, true)
    expect(isFolded(folded, { ...billing, column: 'waitingOnOthers' })).toBe(false)
  })

  it('do not include one whose name only starts the same', () => {
    const folded = withFolded(undefined, { ...billing, name: 'acme/billing-api' }, true)
    expect(isFolded(folded, billing)).toBe(false)
  })
})

describe('the cookie that keeps the folded repositories', () => {
  it('holds them for every page for 400 days, the longest a browser keeps a cookie', () => {
    expect(foldedCookie(withFolded(undefined, billing, true))).toBe(
      'stunt-folded=needsAttention:acme/billing; path=/; max-age=34560000; samesite=lax'
    )
  })

  it("is read from among the browser's other cookies", () => {
    expect(foldedValue('stunt-theme=dark; stunt-folded=needsAttention:acme/billing')).toBe('needsAttention:acme/billing')
    expect(foldedValue('stunt-theme=dark')).toBeUndefined()
    expect(foldedValue('')).toBeUndefined()
  })
})
