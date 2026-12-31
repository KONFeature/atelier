# Agent review

A GitHub Action that has coding agents review each pull request in an Atelier
sandbox, on every push, and posts their findings as one review.

The job starts a sandbox from the repository's prebuild, at the PR's head, as
an Atelier [service account](../../docs/service-accounts.md). Tasks of the
sandbox's coding agent (pi) review what the PR brings, from its merge base to
its head, at the same time (or one after the other: `parallel`), each with its
own parallel sub-agents. All read the repository's AGENTS.md rules. One looks
for issues: correctness, security, data, deploy impact and tests. One looks
for improvements: performance, duplicated code, and the repository's
conventions. With `security-models`, a third audits security, once per model
(a small follow-up, alone).
Each writes its findings to a file. The job posts the issues, with the audit's
findings, as a review from `github-actions[bot]` as soon as those agents are
done, adds the improvements to that review once theirs is, then destroys the
sandbox.

## Usage

```yaml
name: Agent review

on:
  pull_request:
    types: [opened, reopened, ready_for_review, synchronize, closed]

permissions:
  contents: read

# A newer push cancels the review in progress, and closing the PR cancels it
# too.
concurrency:
  group: agent-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  review:
    # Drafts wait for ready_for_review. A closed PR's run only cleans up.
    if: github.event.action == 'closed' || !github.event.pull_request.draft
    runs-on: ubuntu-latest
    # The sandbox's boot (10 minutes at most), the agents (40), the posting.
    timeout-minutes: 60
    permissions:
      contents: read
      pull-requests: write
    steps:
      - uses: KONFeature/atelier/actions/agent-review@main
        with:
          atelier-url: https://atelier.example.com
          api-key: ${{ secrets.ATELIER_REVIEWER_API_KEY }}
      # Cancelled mid-review (a newer push, the timeout): the step above could
      # not destroy its sandbox. This one does.
      - if: cancelled()
        uses: KONFeature/atelier/actions/agent-review@main
        with:
          atelier-url: https://atelier.example.com
          api-key: ${{ secrets.ATELIER_REVIEWER_API_KEY }}
          mode: cleanup-head
```

To audit security too, on two models, when a PR touches the server or the
workflows:

```yaml
      - uses: KONFeature/atelier/actions/agent-review@main
        with:
          atelier-url: https://atelier.example.com
          api-key: ${{ secrets.ATELIER_REVIEWER_API_KEY }}
          security-models: |
            anthropic/claude-opus-latest
            openai/gpt-5
          security-paths: |
            apps/server/**
            .github/workflows/**
            !**/*.md
```

Pin a release tag or a commit SHA instead of `@main` to choose when the action
changes.

The action runs on `pull_request` events only. A pull request from a fork is
skipped with a notice: it gets no secret, Atelier can't boot its branch, and
its code would run with the secrets of the account's org. So is a Dependabot
run, which gets no secret either. Any other run without the API key fails and
says why.

### Inputs

| Input | Default | What it is |
|-------|---------|------------|
| `atelier-url` | required | Base URL of the Atelier server |
| `api-key` | required | The service account's API key (`mcp` scope), from a secret |
| `mode` | `review`, or `cleanup` on a `closed` event | `cleanup` destroys the PR's review sandboxes and deletes the progress comment. `cleanup-head` goes in the `if: cancelled()` step |
| `image` | `dev-base` | Base image the sandbox boots on. Atelier reuses the repository's prebuild on it |
| `subagents` | `auto` | `auto`: the issues' and improvements' agents each alone on a diff of at most 500 changed lines (lockfiles aside), sub-agents suggested on a bigger one (the agent decides). `always` or `never` to choose; `never` rules out the security audit |
| `allowed-findings` | | How many minor issues, minor security findings and improvements per category a review reports, for a diff of up to 600 changed lines (*What it reports*) |
| `reviewer-model` | | The issues' and improvements' sub-agents' model, `provider/model` as pi-subagents names it (*Customise*) |
| `security-models` | | Models the security audit runs on, `provider/model`, comma- or line-separated: one full audit each, in parallel (not on a small follow-up: *How a review goes*). Empty: no audit |
| `security-paths` | | Globs, one per line, from the repository's root. `!` excludes and the last match wins, as in a workflow's `paths`; the glob syntax is Bun's (`**/*.ts`, not `**.ts`). A leading `/` or `./`, a trailing `/` or a list of exclusions only is refused. The audit runs when the PR changes a matching file, or renames one in or out. Empty: any change. Needs `security-models` |
| `toolboxes` | | Toolboxes of the sandbox's org (the account's default) on top of its auto-included ones, comma- or line-separated selectors (*Customise*) |
| `instructions` | | Text added to the agents' prompts (*Customise*) |
| `instructions-file` | `REVIEW.md` | Instructions read on the PR's target branch, when the file is there. Empty to read none |
| `parallel` | `true` | The agents at the same time, each with the whole `agent-timeout-minutes`, when the sandbox's pi-acp allows it (*How a review goes*). `false`: one after the other |
| `agent-timeout-minutes` | `40` | The agents' time for one review: each agent's at the same time, all together one after the other. Give the job about 20 minutes more |
| `bun-version` | `1.4.4` | Bun version the action runs on |

The review is posted with the job's own `GITHUB_TOKEN`, hence
`pull-requests: write`. Later runs find the earlier reviews and the progress
comment by that account, `github-actions[bot]`.

## Setup on Atelier

1. **An org for the reviewer.** A service account gets every secret of its
   org, and its sandboxes run the PR's code: the prebuild's build steps run
   again on the PR's branch. Give it an org that holds only what the review
   needs, such as the model keys: with `security-models`, one for each
   provider named there.
2. **Its coding agent.** On a big diff the prompts have pi delegate to its
   `reviewer` sub-agent (pi-subagents' built-in one), so the org's sandboxes
   need pi with [pi-subagents](https://github.com/nicobailon/pi-subagents) 0.91
   or later, unless `subagents` is `never`. The agents are ACP sessions of the
   same pi install. To run them at the same time, its ACP bridge must be
   [`@konfeature/pi-acp`](https://github.com/KONFeature/pi-acp), a fork of
   pi-acp that keeps several sessions; with upstream pi-acp they run one
   after the other. The console's Library suggests a pi toolbox that has both.
   Make it auto-included in the org.
3. **A service account** in that org, with a read-only GitHub credential.
   For a GitHub App, narrow its token with
   `"permissions": { "contents": "read", "pull_requests": "read", "metadata": "read" }`:
   the default is write. The agent can then fetch but not push or comment, and
   only the job posts.
4. **An API key** for the account, with the `mcp` scope (the default for a
   service account). Store it as an Actions secret of the repository. On
   GitHub's free plan, an organization secret reaches a private repository's
   workflows as an empty string.
5. **A prebuild of the repository** on the `image`. Without one, the first
   review bakes it, which can take longer than the 10 minutes a sandbox has to
   boot. A PR's sandbox boots from it, switched to the PR's branch.

People in the account's org can watch the agents work: the progress comment
links to the sandbox's session in the console (sign in with GitHub).

## How a review goes

The sub-agents read files but can't run git, so the job first writes the diff
into the sandbox, one patch per file (`src/diff-files.sh`). Then it runs its
tasks there, at the same time or one after the other (below), each an agent
with its own context, sub-agents and file:

- **Issues** (`src/prompt.ts`): bugs, security, data and migrations, deploy
  impact, tests, and the repository's rules. Its findings are rated critical,
  major or minor.
- **Security** (`src/security.ts`, only with `security-models`): the agent
  first works out the context (what the feature does, what it exposes and to
  whom), then launches one full audit per model, in parallel, each told the
  same thing and nothing of the others' results. It merges what they found,
  checks each finding in the code, and classifies it: severity (critical and
  major block), threat, CWE when one fits, and the models that found it. A
  small follow-up it does alone (below). The issues' agent is told to leave
  security to it.
- **Improvements** (`src/improvements.ts`): what would make the code faster
  (`performance`), less duplicated, against what the whole repository already
  has (`duplication`), or closer to the way the repository does things
  (`conventions`), without being a bug. Its findings have a category instead
  of a severity, and never block. A performance problem that breaks something,
  or a rule broken with real consequences, is the issues' agent's. Running
  after the others, it's told what they reported, so as not to report it
  again.

Apart, none weighs a bug against a nicer loop. All share the sandbox, its
boot and the diff files.

The audit runs when the PR changes a file matching `security-paths` (any file
when empty), and reads the whole diff. The state keeps the last head a full
audit (every model) covered, and the last audit's summary. From then on, it
runs when a matching file changed since the earlier review, and reads what
changed since that last full audit:

- at most 150 changed lines (lockfiles aside): the security agent does it
  alone, without sub-agents. It rules on the earlier security findings, then
  audits those changes, and the review says *Security follow-up* by one agent;
- more: one audit per model, as the first time, on those changes. Each also
  gets the earlier report, so as not to spend its time finding it again.

A follow-up done alone doesn't move that head: the lines of small pushes add
up until they pass 150, and every model then reads them all. So a change split
into small pushes is still audited by every model once it's big enough. Unless
the last audit failed, a push with no matching file, or no push at all, doesn't
audit again.

When the audit doesn't run, the issues' agent rules on its open findings and
looks at security like the rest, and the job puts a notice on the run if
`security-paths` is set. If the audit fails, or a model's audit is missing,
the review says security wasn't fully audited right under its verdict, which
then never reads LGTM or ✅, and the next audit reads the whole PR, on every
model. So does one after a review too big to keep its open findings, or when
the audited commit can't be fetched any more (a force-push).

The audit's agent reads the repository's security documents (SECURITY.md,
threat models) as they were at the merge base, so a PR can't set the rules
it's audited by.

With `parallel` (the default), the agents run at the same
time, each with the whole `agent-timeout-minutes`, when the sandbox's pi-acp,
which Atelier talks to pi through, keeps several sessions: the job checks
that `~/.local/bin/pi-acp` is `@konfeature/pi-acp`'s. Upstream pi-acp keeps
one live session, and a new one closes the others, killing their turn. With
it, or with `parallel: false`, the agents run one after the other: the
issues' agent, then the audit, then the improvements' one. The first two have
up to 70% of the time between them, split evenly (without an audit, the issues'
agent has all of the 70%), and the improvements' agent has what's left and is
told what the others reported. Running at the same time, it isn't, so two
agents can now and then report the same thing. An agent that shows no tool
call and no reply in its first 5 minutes is taken for dead (its process can
die without a word), not waited for until the time is up.

So that no one waits for the improvements to see the issues, the PR gets the
review in steps. The issues do wait for the audit, since the verdict counts
both:

1. a progress comment while the issues' agent and the audit work;
2. the review of issues and security findings, with its comments and verdict,
   in place of that comment, as soon as both are done. A line says the
   improvements are on the way;
3. the same review with the improvements added to its body, once their agent
   is done; or, if it failed or the run stopped, with a line saying they
   weren't reviewed. The next review then looks for them across the whole PR.

At the same time, when the improvements' agent is done first, the review is
posted once, with both.

With `subagents: auto`, a diff of at most 500 changed lines, lockfiles aside,
is reviewed by each agent alone: sub-agents start cold, and cost more than
they find there. A full audit always uses them, one per model. On a bigger diff,
sub-agents are suggested, not required: the issues' and improvements' agents
each decide whether to use them and how many, and read the rest
themselves. As a guide, the issues' agent gets about one per 2,000 changed lines,
at most 12, and the improvements' agent one per category, split by area past
5,000 lines, at most 9.

The review says whether it blocks: 🛑 *Blocking* with any critical or major
finding, ✅ *Not blocking* with only minor ones, or LGTM, with the counts per
severity. ⚠️ replaces ✅ and LGTM when security wasn't fully audited. Each critical or major finding is a comment on its line of the diff.
A finding on a line the diff doesn't show is listed in the review's body. Minor
findings are listed collapsed at its end, never as comments: they're the
author's to take or leave. Under each finding, collapsed, is its evidence: how
the agent confirmed it, for whoever doubts it, and for a security finding, the
models that found it (none for a follow-up done alone).

- **What it reports.** The first review reports the critical and major
  findings, and a few minor ones and improvements, the most worth making.
  `allowed-findings` sets how many of each kind for a diff of up to 600
  changed lines; a bigger diff gets more, by the square root of its size
  (`src/limits.ts`):

  | Changed lines | ≤ 600 | 1,200 | 2,400 | 5,000 | 10,000 | 20,000 |
  |---|---:|---:|---:|---:|---:|---:|
  | `minor` (5) | 5 | 7 | 10 | 14 | 20 | 29 |
  | `security` (3) | 3 | 4 | 6 | 9 | 12 | 17 |
  | each category (3) | 3 | 4 | 6 | 9 | 12 | 17 |

  `security` limits the audit's minor findings, which are hardening. Each
  later review looks at the whole PR again for issues, but reports only new
  critical and major ones (so does the audit, on what it looks at): a new
  round of small things on every push never ends. It looks for new
  improvements in what changed since the earlier review only, in proportion to
  its size: 3 per category per 600 changed lines, at least one when anything
  changed, and no more than a first review of that size. That is when the
  earlier review looked for improvements: after one whose improvements' agent
  failed, or one by an earlier version of this action, it looks for them in
  the whole PR, as a first review would. The agents are told to weigh a fix
  against its cost, and to suggest a follow-up rather than new machinery for
  an unlikely case. The job drops the findings past these limits (`resolve` in
  `src/memory.ts`). The job's log keeps them, in the review files. A problem
  the PR didn't bring is left out unless the PR makes it worse: a critical one
  is named in the summary, as pre-existing.
- **Improvements** are listed collapsed after the minor findings, by
  category, under their agent's summary, never as comments. With none, the
  review has its agent's summary in a line, or says why it didn't run.
- **While it runs**, a comment on the PR links to the sandbox's agent sessions
  on Atelier. The review of issues replaces it. A review that fails, or is
  cancelled or times out with no newer push before that, leaves the comment
  saying so, as does one
  cancelled by a push to a PR that is a draft now (no run reviews a draft). The
  next run takes it over, and closing the PR deletes it (`src/progress.ts`).
- **It's an agent's opinion.** It comments, never approves or requests
  changes, and a finding can be wrong.
- **Each review follows from the earlier one** (`src/memory.ts`). Findings have
  ids (F1, F2…) that stay the same across reviews. A review hides in its body
  the findings still open, the ones dismissed and the head it saw. The next
  review gets them, the replies on each finding's thread, the PR's comments
  since (and every earlier one that names an open finding), and the diff since
  that head, on the PR's files only so that a rebase doesn't count. Those it
  has put back as at the base since are included: that can be a guard removed.
  It rules on each earlier finding (fixed, still open, dismissed: *Since the
  review of* in its body), reviews what changed since in depth, then the whole
  PR again for issues. Each agent rules on its own kind of earlier findings (without an
  audit, the issues' agent takes the security ones). A force-push can drop the
  earlier head: that review then compares the findings with the head, without
  a delta, and looks for improvements in the whole PR.
- **To dismiss a finding**, reply on its thread that it's deferred, intended or
  won't be fixed. A minor finding or an improvement has no thread: comment on
  the PR with its id. The next review dismisses it without weighing the
  reason, which is the author's call. Only the PR's author and the repository's owners, its
  organization's members and its collaborators (GitHub's
  `author_association`) can: anyone else's comments don't reach the review.
- **Each review replaces the earlier ones.** Once it's posted, their summaries
  and comments are collapsed as outdated, not deleted, so the PR keeps every
  review. The job's log has each review file whole (`review file:`,
  `security file:`, `improvements file:`).
- **The sandbox** is destroyed after the review, or when the PR closes. Every
  review sandbox carries the PR in its metadata, so the PR's next run destroys
  any that a dead job left. Atelier can't destroy a sandbox still being created
  (a missing prebuild is baked first): the job waits up to 5 minutes for it to
  exist. The review step leaves its sandbox's id for the `cleanup-head` step,
  since Atelier doesn't list such a sandbox yet.

## Customise

- **Instructions.** `instructions`, and the file `instructions-file`
  (`REVIEW.md`) when the repository has one, are added to every agent's
  prompts: what to focus on or leave out, how to write, the review's language.
  They can't replace them: the review files' schema, what the severities and
  categories mean, the limits on findings and "change nothing" are what the
  job relies on. The file is read on the PR's target branch, so a PR can't
  change the rules it's reviewed by: a change to it applies once merged. The
  agents also read the repository's AGENTS.md files, at the PR's head.
- **What it reports.** `allowed-findings`, one `kind: number` per line or
  comma-separated, on top of the defaults:

  ```yaml
  allowed-findings: |
    minor: 8
    performance: 5
    conventions: 0
  ```

  A kind at 0 is not reported (`security: 0` keeps the audit, without its
  hardening findings), and a category at 0 is not looked for: the issues'
  agent keeps it then. With `performance`, `duplication` and `conventions` all
  at 0, the improvements' agent doesn't run. The next review dismisses the
  open improvements of a category turned off.
- **The sub-agents' model.** `reviewer-model` is given to each sub-agent of
  the issues' and improvements' agents (pi-subagents' `model`,
  `provider/model`). The audit's sub-agents run on `security-models`. The org's
  secrets need each provider's key: a sub-agent that can't start leaves its
  part unreviewed, and the review's summary says so.
- **The security audit.** `security-models` and `security-paths`, as in
  *Usage*. The first audit costs one full audit of the diff per model, on top
  of the coordinating agent's own work. A later push that matches costs that
  agent alone, until the changes since the last full audit pass 150 lines:
  then one audit per model of those changes.
- **The agents' model** is their toolbox's, not the action's: Atelier has no
  call to pick one, and every task's agent runs on it (the audit's coordinator
  included). Make a toolbox whose pi settings file sets it and pass it in
  `toolboxes`. A toolbox listed there comes after the org's auto-included ones,
  so its file at the same path wins. Toolboxes are applied at boot and don't
  change which prebuild the sandbox boots from.

## Measure

`src/stats.ts` counts what became of the findings on a repository's merged
PRs, per severity of issue, for security findings (a row of their own,
`security`) and per category of improvement: fixed, dismissed, or still open
at merge, and how many reviews each PR took. It reads the state each review
hides, nothing else, so it counts PRs merged before it was run too:

```sh
GITHUB_TOKEN=$(gh auth token) bun actions/agent-review/src/stats.ts owner/repo 200
```

The number is how many closed PRs to read (100 by default). It prints a
markdown table, which a scheduled workflow can append to
`$GITHUB_STEP_SUMMARY`. *Fixed* is the agent's ruling at the review after the
fix, not a person's. Many findings dismissed is noise, worth a line in
`REVIEW.md`, or a lower number in `allowed-findings` for their kind. A share
fixed that drops after a change to the prompts, the models, `subagents` or
`allowed-findings` says the change made reviews worse.

## Security

- Whoever can push a branch to the repository runs code in the reviewer's
  sandbox, with the org's secrets, as with any CI job that holds secrets.
- Comments from people outside the repository (on a public one) don't reach the
  agent: they could dismiss a finding or steer it.
- On a public repository, the audit's findings are public, like the rest of the
  review and the job's log, as soon as they're posted. A critical flaw that
  was there before the PR is named in the summary by its file, without how to
  exploit it.
- What the agent writes is untrusted: a PR can try to steer it. The job only
  posts it as a comment. Its @mentions notify no one, its raw HTML is shown as
  text, and its open code fences are closed (`quiet` in
  `../shared/src/markdown.ts`).
- The sandbox's GitHub token should be read only (*Setup on Atelier*, step 3).

## Run it locally

A dry run reviews a PR and prints the review instead of posting it, and leaves
the PR's comments alone. Its sandboxes are apart from the CI's (their own name
and metadata), so neither destroys the other's. Any token that reads the PR will do:

```sh
ATELIER_URL=https://atelier.example.com ATELIER_API_KEY=atl_... \
  GITHUB_TOKEN=$(gh auth token) GITHUB_REPOSITORY=owner/repo PR_NUMBER=42 \
  bun actions/agent-review/src/main.ts dry-run
```

## Develop

The action runs `src/main.ts` with Bun, with no install and no build: the
code has no dependency. It shares Atelier's MCP client, the GitHub client and
the job's helpers with the [dependency update](../agent-bump/README.md), from
`../shared/src/`, imported by relative path: a workflow that uses the action
gets the whole repository. Its tests run with the rest (`bun run test` at the
repository's root), and CI shellchecks `src/diff-files.sh`.

Later runs read back the markers the action leaves in reviews and comments
(`<!-- agent-review-... -->`). Changing one makes every open PR forget its
earlier reviews.
