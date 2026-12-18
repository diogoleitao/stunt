import type { AuthoredPR, PRRef, Review, ReviewInboxPR } from '../github/prs.ts'
import { requestTime } from './request-time.ts'

// The desktop announcement of one new Review request, or of one review
// someone else submitted on an Authored PR.
export type Notification = {
  // What it announces, told apart from everything else ever announced.
  id: string;
  kind: 'review request' | 'review';
  repository: string;
  // The PR, such as "repo#42", without the repository's owner, as the desktop
  // cuts a long title short.
  title: string;
  // What happened to the PR, "Review request" or the review's state, such as
  // "Approved", then the PR's title on a line of its own.
  body: string;
}

// A review submitted on an Authored PR.
export type SubmittedReview = { pr: AuthoredPR; review: Review }

// A review to announce: one already dismissed when first seen never is.
type AnnouncedState = Exclude<Review['state'], 'DISMISSED'>
export type ReviewToAnnounce = { pr: AuthoredPR; review: Review & { state: AnnouncedState } }

// A Review request's identity: its PR and when it was made, so a re-request
// is a new Review request.
export function reviewRequestId (pr: ReviewInboxPR): string {
  return `${pr.repository}#${pr.number} ${pr.request?.requestedAt ?? 'unknown'}`
}

// The PR of the Review request with id `id`.
export function reviewRequestPR (id: string): PRRef {
  const [repository, numberAndTime] = id.split('#')
  return { repository, number: Number.parseInt(numberAndTime, 10) }
}

// How a Notification names a review's state.
const REVIEW_STATE_NAME: Record<AnnouncedState, string> = {
  APPROVED: 'Approved',
  CHANGES_REQUESTED: 'Changes requested',
  COMMENTED: 'Commented',
}

// How a Notification names a PR: "repo#42", without the repository's owner.
function prName ({ repository, number }: PRRef): string {
  return `${repository.slice(repository.indexOf('/') + 1)}#${number}`
}

// A Notification's id starts with its kind, so a Review request and a review
// never share one.
function reviewRequestNotification (pr: ReviewInboxPR): Notification {
  const kind = 'review request'
  return {
    id: `${kind} ${reviewRequestId(pr)}`,
    kind,
    repository: pr.repository,
    title: prName(pr),
    body: `Review request\n${pr.title}`,
  }
}

function reviewNotification ({ pr, review }: ReviewToAnnounce): Notification {
  const kind = 'review'
  return {
    id: `${kind} ${review.id}`,
    kind,
    repository: pr.repository,
    title: prName(pr),
    body: `${REVIEW_STATE_NAME[review.state]}\n${pr.title}`,
  }
}

// The Notifications announcing the Review requests of `prs`, by repository,
// oldest first, then the `reviews`, by repository, oldest first: one each.
export function notifications (prs: ReviewInboxPR[], reviews: ReviewToAnnounce[]): Notification[] {
  return [
    ...prs
      .toSorted((a, b) => a.repository.localeCompare(b.repository) || requestTime(a) - requestTime(b))
      .map(reviewRequestNotification),
    ...reviews
      .toSorted(
        (a, b) =>
          a.pr.repository.localeCompare(b.pr.repository) ||
          Date.parse(a.review.submittedAt) - Date.parse(b.review.submittedAt)
      )
      .map(reviewNotification),
  ]
}
