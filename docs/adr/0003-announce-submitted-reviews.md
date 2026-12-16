# Announce submitted reviews

Partly superseded by ADR-0004: Authored PRs replace Assigned PRs, and Pending review is removed.

The `pr-monitor` skill, which ADR-0002 relied on to announce reviews, thread replies, and conversation comments on Assigned PRs, is no longer in use, so stunt announces reviews itself. A Notification now announces one new Review request, or one review someone else submitted on an Assigned PR, each once, instead of bundling a repository's new Review requests into one alert. Thread replies, conversation comments, and merges or closes stay unannounced, as none of them was asked for. GitHub returns each single thread reply as a review of its own, so stunt asks what each new comment review holds and leaves the replies out.

## Consequences

- stunt remembers which reviews it has announced, as it already does for Review requests, so a review is not announced again at the next Check.
- A Check that finds many new items sends one Notification per item rather than one per repository.
