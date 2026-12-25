# Unattended issue work with Devin

A nightly GitHub Actions run takes one open issue, has Devin implement it, checks the result and merges it to `main`. No person looks at the change before it is merged; the next release candidate carries it.

## Decisions

- One run does everything: implementation, checks, review, pull request, merge
  - A pull request opened with `GITHUB_TOKEN` gets its CI in an approval-required state, so the checks run before it exists
  - Rejected: a GitHub App or a personal token. It would put a write key where jobs run
- At most one issue is merged per night
- Devin has the Devin key and no shell; whatever runs code has no key
  - Devin edits files in a container. Checks run in another container with no network and no credentials, and their output goes back to Devin as the next prompt
  - Rejected: letting Devin run the tests itself. Any package the tests load could then read the key
- The workflow and its scripts live in this repository
  - Rejected for now: a reusable workflow. The checks are specific to this repository, and nothing else calls it yet

## A run

```mermaid
flowchart TB
  P["pick<br/>main is green, list the candidates"] --> I["work<br/>Devin edits, the checks answer"]
  I -->|"a decision is missing, cannot be reproduced, or an open PR is in the way"| N["next candidate, at most 3"]
  N --> I
  I --> R["work<br/>a second Devin reviews"]
  R -->|"blocking finding, first time"| I
  R -->|"blocking finding, second time"| F["report<br/>label and comment the issue"]
  R --> V["verify<br/>ci.yml and the guard, from a clean checkout"]
  V -->|fails| F
  V --> M["merge<br/>pull request, squash, dispatch ci"]
  M --> L["release.yml, as for any commit on main"]
```

| job    | runs code from the change             | Devin key | writes to GitHub                 |
| ------ | ------------------------------------- | --------- | -------------------------------- |
| pick   | no                                    | no        | no                               |
| work   | only in the container without network | yes       | no                               |
| verify | yes                                   | no        | no                               |
| merge  | no                                    | no        | contents, pull requests, actions |
| report | no                                    | no        | issues, actions                  |

## Which issues

- Labelled `effort/small`, or filed by the weekly `devin-review`
- Written by the repository owner, or by `github-actions` with the label `devin-review`. Anyone can open an issue on a public repository, and its text is a prompt here
- Not labelled `status/needs-discussion`, `status/blocked`, `status/in-progress`, `needs/information`, `type/test`, `type/documentation` or `type/chore`, and not mentioned by an open pull request
  - The last three types change no behaviour, so the guard below has nothing to hold on to
- Highest priority first, newest first within a priority
- Of the comments, only the owner's and this workflow's own are passed on

An issue that was given up is labelled `status/needs-discussion` (or `status/blocked` when an open pull request changes the same source file) with a comment saying why. Answer in a comment and remove the label to put it back.

## What a change has to pass

- It touches only `src/`, `tests/`, `docs/` and `README.md`, at least one file under `src/`, and no hidden file or symlink
- The guard: the tests of `main` pass on the new source, and the new tests fail on the source of `main`
  - The first is what allows editing test files: weakening one changes nothing, since the old copy still has to pass
  - It also refuses every change that alters a recorded golden. Such an issue ends as `status/needs-discussion`
- Everything in `ci.yml`, the end-to-end run included
- No blocking finding from a Devin session that did not write the change

## When it stops

- `main` is not green: the run fails without starting Devin
- `main` moved while the run was going: the run fails without merging, and the issue stays a candidate
- Three failed runs in a row: the workflow disables itself. After fixing the cause, enable it and start one run by hand; a success resets the count
- The outside monitor watches the age of the last successful run, so it reports both a disabled workflow and a schedule that no longer fires

## Known limits

- The Devin key reaches the model's context if it searches the whole container. The change, the outcome and the logs are searched for the key before they leave the job, which finds the key itself and not an encoded copy
- Between the last look at `main` and the merge there is a gap of a few seconds in which another merge is not noticed. CI on `main` still runs afterwards
- A wrong blocking finding costs the issue its turn. Nobody weighs the review
