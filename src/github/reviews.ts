import type { GitHubClient } from './client.ts'
import { dataOf, type GraphQLError } from './graphql.ts'

// The most ids GitHub answers for in one query.
const MAX_IDS = 100

// What each review in `ids` holds. Asked apart from the check's own query,
// and only of new reviews: asking it there, of every review of every PR,
// would spend GitHub's hourly rate limit in minutes.
const REVIEWS_QUERY = `query Reviews($ids: [ID!]!) {
  nodes(ids: $ids) {
    ... on PullRequestReview {
      body
      comments(first: 1) {
        totalCount
        nodes { replyTo { id } }
      }
    }
  }
}`

type ReviewContent = {
  body: string;
  comments: { totalCount: number; nodes: { replyTo: { id: string } | null }[] };
}

// GitHub makes every single reply in a thread a review of its own, with no
// body and that reply as its only comment.
function isThreadReply ({ body, comments }: ReviewContent): boolean {
  return body === '' && comments.totalCount === 1 && comments.nodes[0].replyTo !== null
}

function isReviewNotFound (error: GraphQLError): boolean {
  return error.type === 'NOT_FOUND' && error.path?.[0] === 'nodes'
}

// Which of the comment reviews `ids` are only a reply in a thread. One GitHub
// no longer finds counts as one: a review goes away when its only comment is
// deleted.
export async function fetchThreadReplies (github: GitHubClient, ids: string[]): Promise<Set<string>> {
  const replies = new Set<string>()
  for (let start = 0; start < ids.length; start += MAX_IDS) {
    const asked = ids.slice(start, start + MAX_IDS)
    const data = dataOf<{ nodes: (ReviewContent | null)[] }>(
      await github.graphql(REVIEWS_QUERY, { ids: asked }),
      isReviewNotFound
    )
    if (data === undefined) throw new Error('GitHub GraphQL response has no reviews')
    asked.forEach((id, i) => {
      const content = data.nodes[i]
      if (content === null || isThreadReply(content)) replies.add(id)
    })
  }
  return replies
}
