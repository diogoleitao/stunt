// Orders PRs most recently updated first.
export function latestUpdateFirst (a: { updatedAt: string }, b: { updatedAt: string }): number {
  return Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
}
