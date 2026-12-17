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

**Reviewed PR**:
An open PR someone else authored where your standing review is changes requested or a comment, and no Review request is pending for you.
_Avoid_: Involved PR, participated PR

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

### Dashboard

The dashboard's columns. Each PR that is not a draft is in at most one. An Authored PR that fits more than one is in Needs attention when it has changes requested, failing CI, or a merge conflict, else in To merge when it is approved, else in Needs attention.

**Needs attention**:
The PRs whose next step is yours: your Review inbox, and your Authored PRs that have feedback, failing CI, a merge conflict, or no one requested to review them.
_Avoid_: Your turn, action needed

**Waiting on others**:
The PRs whose next step is someone else's: your Authored PRs with a review still pending and no feedback, and your Reviewed PRs.
_Avoid_: Blocked, their turn

**To merge**:
Your approved Authored PRs with no changes requested, failing CI, or merge conflict.
_Avoid_: Ready to merge, mergeable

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
One look at GitHub and the local clones for your Authored PRs, your Review inbox, your Reviewed PRs, each repository's Issue tracker, and the Features its PRs ship, across every repository. stunt runs one every `checkIntervalSeconds`, timed from the end of the last, and at once when you ask for one.
_Avoid_: Sync, refresh, poll, full check

**Repository check**:
A Check of a single repository, run when you ask for it from that repository's page. It leaves every other repository as the last Check saw it.
_Avoid_: Repo sync, sync per repo, partial check

**PR check**:
A Check of a single PR, run when GitHub reports a review submitted on it or a change of its state. It leaves every other PR as the last Check saw it.
_Avoid_: PR refresh, PR sync
