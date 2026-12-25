# Unattended issue work with Devin

A nightly GitHub Actions run takes one open issue, has Devin implement it, checks the result and merges it to `main`. No person looks at the change before it is merged; the next release candidate carries it.

## Decisions

- One run does everything: implementation, checks, review, pull request, merge
  - A pull request opened with `GITHUB_TOKEN` gets its CI in an approval-required state, so the checks run before it exists
  - A push made with it starts no workflow, and a workflow it starts by hand triggers no `workflow_run` when it ends, so the run starts CI and the release itself
  - Rejected: a GitHub App or a personal token. It would put a write key where jobs run
- At most one issue is merged per run
- Devin has the Devin key and no shell; whatever runs code has no key
  - Devin edits files in a container. Checks run in another container with no network and no credentials, and their output goes back to Devin as the next prompt
  - The key file is deleted as soon as Devin has read it, before the model's first turn: its read and grep tools reach the whole container, and a deny rule on the directory does not hold for grep. A session that ends with the file still there is thrown away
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
  R --> V["ci and guard<br/>from a clean checkout"]
  V -->|fails| F
  V --> M["merge<br/>pull request, squash"]
  M --> L["release<br/>start ci.yml, then release.yml, and wait for both"]
```

| job       | runs code from the change             | Devin key | writes to GitHub                |
| --------- | ------------------------------------- | --------- | ------------------------------- |
| pick      | no                                    | no        | no                              |
| work      | only in the container without network | yes       | no                              |
| ci, guard | yes                                   | no        | no                              |
| merge     | no                                    | no        | contents, pull requests, issues |
| release   | no                                    | no        | actions                         |
| report    | no                                    | no        | issues                          |
| stop      | no                                    | no        | actions                         |

It needs the secret `DEVIN_API_KEY` and the repository setting that lets GitHub Actions create pull requests.

## Which issues

- Labelled `effort/small`, or filed by the weekly `devin-review`
- Written by the repository owner, or by `github-actions` with the label `devin-review`. Anyone can open an issue on a public repository, and its text is a prompt here
- Not labelled `status/needs-discussion`, `status/blocked`, `status/in-progress`, `needs/information`, `type/test`, `type/documentation` or `type/chore`, and not mentioned by an open pull request
  - The last three types change no behaviour, so the guard below has nothing to hold on to
  - Pull requests from forks are ignored throughout, for the same reason as strangers' issues
- Highest priority first, newest first within a priority. A `devin-review` issue without a priority label takes the severity in its body
- Of the comments, only the owner's and this workflow's own are passed on

An issue that was given up is labelled `status/needs-discussion` (or `status/blocked` when an open pull request changes the same source file) with a comment saying why. Answer in a comment and remove the label to put it back.

## What a change has to pass

- It touches only `src/`, `tests/`, `docs/` except `docs/design/`, and `README.md`, at least one file under `src/`, and no hidden file, symlink or binary
- Under `tests/` it only adds. A test weakened tonight would be the one tomorrow's change is held to
  - This refuses every change that alters a recorded golden, and the goldens pin the requests a command sends as well as what it prints. Such an issue ends as `status/needs-discussion`
- The guard: the tests of `main` pass on the new source, and at least one new test runs and fails on the source of `main`. A test that cannot load there does not count
- Everything in `ci.yml`, the end-to-end run included
- No blocking finding from a Devin session that did not write the change. Its minor findings are kept in the pull request and followed up by nobody

## When it stops

- `main` is not green: the run fails without starting Devin
- `main` moved while the run was going: the run fails without merging, and the issue stays a candidate
- Three runs in a row that did not succeed, an issue given up included: the workflow disables itself. After fixing the cause, enable it and start one run by hand; a success resets the count
- A monitor outside GitHub watches the age of the last successful run, so it reports both a disabled workflow and a schedule that no longer fires

## Known limits

- Before anything leaves the job that has the key, it is searched for the key. That finds the key itself, not an encoded copy
- Between the last look at `main` and the merge there is a gap of up to a minute in which another merge is not noticed. CI on `main` still runs afterwards
- A pull request opened while the run is going is not compared with the change
- A wrong blocking finding costs the issue its turn. Nobody weighs the review
