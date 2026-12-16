# Listen to PR events through `gh event listen`

stunt runs one `gh event listen --follow` child process per Authored PR and Review inbox PR, and runs a PR check when one reports a review submitted or a change of state, so those changes show up and are announced within seconds instead of at the next Check. Events only make updates arrive sooner: the timed Check stays the source of truth, because events are lost while a stream is disconnected, are never replayed, exist only for PRs (none for Review requests), and depend on a preview the account must be enrolled in. stunt talks to event subscriptions through the gh CLI rather than the REST endpoints behind it, because the CLI is the interface GitHub offers for them, and stunt already depends on gh for its token.

## Considered Options

- **Calling `/event-subscriptions` directly**: one process and one HTTP stream per subscription inside the server, but tied to preview endpoints the REST docs do not cover.
- **Repository check per event**: reuses existing code, but costs up to four requests and local clone reads for a change to one PR.
- **Notifications API**: covers Review requests, which PR events do not, but is still polling; kept as a separate request.
- **Webhooks**: true push, but need admin rights on each repository and a public endpoint or forwarder.

## Consequences

- Each account holds a limited number of subscriptions. When the limit is reached, Authored PRs get listeners before Review inbox PRs, most recently updated first, and the rest rely on the timed Check. They are tried again when stunt deletes a subscription, and otherwise every 10 minutes rather than at each Check, so refusals do not use up GitHub's rate limits.
- gh sets no time limit on its requests, so stunt stops a `gh` command that gives no answer within 60 seconds, or it would hold up every listener after it.
- A listener is caught up with a PR check each time its stream attaches, since changes made before that are not reported.
