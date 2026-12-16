# Show authored PRs, not assigned PRs

stunt showed a PR of yours only when GitHub listed you among its assignees. Many teams do not assign the author to their own PR, so a PR you opened and did not assign to yourself was not in stunt: you did not see its Review status, its CI status, or its reviewers, and stunt did not announce the reviews others submitted on it. The first tab of a repository page now lists your Authored PRs: every open PR you authored, drafts included, whoever is assigned to it. "You" is the user of the token stunt uses, the `gh` CLI user. A PR someone else authored that only lists you as an assignee no longer shows. A Review request for you still puts it in the Review inbox.

A Check searches `is:pr is:open author:@me` in place of `is:pr is:open assignee:@me`, and a Repository check adds `repo:<owner>/<repo>` as before. stunt trusts the search for authorship: a PR's author never changes, so the search index lag that stunt handles for merges and closes does not apply.

Pending review (ADR-0002) applied only to a PR someone else authored, so no Authored PR can be Pending review, and it is removed. The Reviewers column always shows where each reviewer stands.

## Considered Options

- **Search both authored and assigned PRs.** GitHub search cannot OR two qualifiers, so this needs two searches and a merge, and it keeps PRs of others in the tab that holds your own work.
- **Search `involves:@me`.** It returns every PR you authored, are assigned to, were mentioned in, or commented on, which is too many.

## Consequences

- A state saved with Assigned PRs loads them as Authored PRs, and the next save drops the old key. A PR that was both assigned and authored keeps the reviews announced on it (ADR-0003), and the reviews on a PR that shows for the first time are recorded with no Notification.
- A link to the old `assigned-prs` tab opens the Authored PRs tab.
- `author:@me` searches all of GitHub, so every open PR you authored shows, in any repository, old drafts and PRs to open-source projects included. Each new repository adds Issue tracker and Feature lookups to each Check. A repository filter can follow if this is too noisy.
