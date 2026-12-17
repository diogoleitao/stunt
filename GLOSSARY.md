# stunt

A personal alternative to GitHub's pull request interfaces that shows the review state of PRs you are involved in, per repository, and announces new Review requests and the reviews others submit on your Authored PRs.

## Language

### Pull requests

**Authored PR**:
An open PR that you authored, drafts included, whoever is assigned to it.
_Avoid_: Assigned PR, My PR, own PR

**Review request**:
A direct request for you to review an open PR. Being requested again after you have already reviewed is a re-request, and counts as a new Review request.
_Avoid_: Review assignment

**Review inbox**:
The open PRs with a Review request you have not yet acted on by submitting a review.
_Avoid_: Review queue, to-review list

**Review status**:
A PR's overall review state: review required, approved, or changes requested.
_Avoid_: Review decision, approval state

**CI status**:
The combined result of every CI run and commit status reported on a PR's latest commit: passing, failing, or pending. A PR with nothing reported on its latest commit has no CI status.
_Avoid_: Checks, check status, build status

**Stacked PR**:
An open PR whose base branch is the head branch of another open PR in the same repository, its Parent PR.
_Avoid_: Child PR, dependent PR

**Parent PR**:
The open PR a Stacked PR is stacked on. It can be a Stacked PR itself, and several PRs can be stacked on it. A PR from the repository's default branch, such as a release, is never one.
_Avoid_: Base PR, upstream PR

### Features

**Issue tracker**:
Where a repository keeps its features and tickets, as declared by that repository's Matt Pocock skills setup. Each repository has its own.
_Avoid_: Backlog, project board

**Feature**:
A spec-sized unit of work in a repository's Issue tracker. Its tickets are shipped by PRs, and PRs are grouped under the Feature they ship, except that a Stacked PR shown under its Parent PR is in its Parent PR's group.
_Avoid_: Epic, project, initiative

**Ticket**:
One implementation issue belonging to a Feature.
_Avoid_: Task, story, sub-issue

**Unfiled**:
The group for PRs that cannot be linked to any Feature, and the Stacked PRs shown under them.
_Avoid_: Ungrouped, other, misc

### Notifications

**Notification**:
The desktop alert announcing one new Review request, or one review someone else submitted on an Authored PR. Each is announced once.
_Avoid_: Alert, ping

### Checks

**Check**:
One look at GitHub and the local clones for your Authored PRs, your Review inbox, each repository's Issue tracker, and the Features its PRs ship, across every repository. stunt runs one every `checkIntervalSeconds`, timed from the end of the last, and at once when you ask for one.
_Avoid_: Sync, refresh, poll, full check

**Repository check**:
A Check of a single repository, run when you ask for it from that repository's page. It leaves every other repository as the last Check saw it.
_Avoid_: Repo sync, sync per repo, partial check

**PR check**:
A Check of a single PR, run when GitHub reports a review submitted on it or a change of its state. It leaves every other PR as the last Check saw it.
_Avoid_: PR refresh, PR sync
