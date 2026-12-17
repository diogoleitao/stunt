// 400 days, the longest a browser keeps a cookie.
const MAX_AGE_SECONDS = 400 * 24 * 60 * 60

// A cookie that keeps a browser's choice for every page, lapsing 400 days
// after it was last written.
export function keptCookie (name: string, value: string): string {
  return `${name}=${value}; path=/; max-age=${MAX_AGE_SECONDS}; samesite=lax`
}
