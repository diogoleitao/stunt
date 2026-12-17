import type { Dashboard } from '../stunt/dashboard.ts'
import { keptCookie } from './kept-cookie.ts'

// The cookie that keeps the repositories a browser folded on the dashboard, so
// the server renders them folded.
export const FOLDED_COOKIE = 'stunt-folded'

// A repository in one of the dashboard's columns: each column folds it apart
// from the others.
export type ColumnRepository = { column: keyof Dashboard; name: string }

// No column, owner or repository name holds a colon or a bar, and a cookie
// needs neither escaped.
const SEPARATOR = '|'

function entry ({ column, name }: ColumnRepository): string {
  return `${column}:${name}`
}

function entries (value: string | undefined): string[] {
  return (value ?? '').split(SEPARATOR).filter((folded) => folded !== '')
}

// Whether `value`, the cookie's, has `repository` folded.
export function isFolded (value: string | undefined, repository: ColumnRepository): boolean {
  return entries(value).includes(entry(repository))
}

// The cookie's value once `repository` is folded, or unfolded if `value` has
// it folded, leaving every other repository as it is.
export function toggleFolded (value: string | undefined, repository: ColumnRepository): string {
  const others = entries(value).filter((folded) => folded !== entry(repository))
  return (isFolded(value, repository) ? others : [...others, entry(repository)]).join(SEPARATOR)
}

// The folded cookie's value among `cookies`, as document.cookie lists them.
export function foldedValue (cookies: string): string | undefined {
  const prefix = `${FOLDED_COOKIE}=`
  return cookies.split('; ').find((cookie) => cookie.startsWith(prefix))?.slice(prefix.length)
}

// The cookie that keeps `value` for every page.
export function foldedCookie (value: string): string {
  return keptCookie(FOLDED_COOKIE, value)
}
