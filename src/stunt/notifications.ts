import type { AssignedPR, Review, ReviewInboxPR } from '../github/prs.ts'
import { requestTime } from './request-time.ts'

// The desktop announcement of one new Review request, or of one review
// someone else submitted on an Assigned PR.
export type Notification = {
  // What it announces, told apart from everything else ever announced.
  id: string;
  kind: 'review request' | 'review';
  repository: string;
  // The PR and who made the request, such as
  // "owner/repo#42: Review request by octocat", a request too old for the
  // check to have read naming no one; or the PR, review state, and reviewer,
  // such as "owner/repo#42: approved by octocat".
  title: string;
  // The PR's title.
  body: string;
}

// A review submitted on an Assigned PR.
export type SubmittedReview = { pr: AssignedPR; review: Review }

// A review to announce: one already dismissed when first seen never is.
type AnnouncedState = Exclude<Review['state'], 'DISMISSED'>
export type ReviewToAnnounce = { pr: AssignedPR; review: Review & { state: AnnouncedState } }

// A Review request's identity: its PR and when it was made, so a re-request
// is a new Review request.
export function reviewRequestId (pr: ReviewInboxPR): string {
  return `${pr.repository}#${pr.number} ${pr.request?.requestedAt ?? 'unknown'}`
}

// A review's identity: its PR, author, and submission time, as GitHub gives
// a review no id the query reads.
export function reviewId ({ pr, review }: SubmittedReview): string {
  return `${pr.repository}#${pr.number} ${review.author} ${review.submittedAt}`
}

// How a Notification names a review's state.
const REVIEW_STATE_NAME: Record<AnnouncedState, string> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes requested',
  COMMENTED: 'commented',
}

// A Notification's id starts with its kind, so a Review request and a review
// never share one.
function reviewRequestNotification (pr: ReviewInboxPR): Notification {
  const kind = 'review request'
  const requested = `${pr.repository}#${pr.number}: Review request`
  return {
    id: `${kind} ${reviewRequestId(pr)}`,
    kind,
    repository: pr.repository,
    title: pr.request === null ? requested : `${requested} by ${pr.request.by}`,
    body: pr.title,
  }
}

function reviewNotification (submitted: ReviewToAnnounce): Notification {
  const kind = 'review'
  const { pr, review } = submitted
  return {
    id: `${kind} ${reviewId(submitted)}`,
    kind,
    repository: pr.repository,
    title: `${pr.repository}#${pr.number}: ${REVIEW_STATE_NAME[review.state]} by ${review.author}`,
    body: pr.title,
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
