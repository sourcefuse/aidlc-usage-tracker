# AI-DLC Usage Tracker

[![CI](https://github.com/sourcefuse/aidlc-usage-tracker/actions/workflows/ci.yml/badge.svg)](https://github.com/sourcefuse/aidlc-usage-tracker/actions/workflows/ci.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/sourcefuse/aidlc-usage-tracker/badge)](https://scorecard.dev/viewer/?uri=github.com/sourcefuse/aidlc-usage-tracker)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![AWS AI-DLC](https://img.shields.io/badge/AWS%20AI--DLC-2.10.0%20%E2%80%93%202.11.1-FF9900)](#compatibility)

**A community extension for [AWS AI-DLC](https://github.com/awslabs/aidlc-workflows).** It provides
team-level **adoption** and **token/cost** reporting, built entirely from the audit records AI-DLC
already commits to your repository.

> **Status: experimental (v0).** The output format may change before v1.

The tracker answers two questions:

1. **Who on the team is using AI-DLC, and who isn't?**
2. **What did each implementation (AI-DLC intent) cost in tokens and estimated USD?**

There is nothing to install on developer machines: no hooks, agents, databases or external services.
A GitHub Action reads `main` whenever AI-DLC work is merged, and uploads CSV and JSON reports as a workflow artifact.

## How it works

```text
Developer runs AI-DLC ─► commits aidlc/ (incl. audit/*.md) on a branch ─► PR ─► merged to main
                                                                                   │
Workflow in the same repo (on merge) ─► this action reads main ─► reports as an artifact
```

AI-DLC writes one audit file per clone (`aidlc/spaces/<space>/intents/<intent>/audit/<host>-<clone>.md`).
When a stage or workflow completes, AI-DLC records the clone's cumulative token usage and list-price cost
in that file. The tracker:

- **Counts only the latest snapshot.** The figures are cumulative, so only the latest snapshot per stage
  and per workflow counts. A revisited stage is never double-counted.
- **Takes one total per audit file.** It uses the larger of the latest workflow total and the sum of the
  latest stage snapshots. The stage sum can be larger when the intent was reopened after completing.
- **Sums audit files per intent.** Each audit file comes from a separate, non-overlapping local ledger.
- **Attributes each file to its git author** (`git log --no-merges`). Squash merges credit the PR author,
  and with merge commits the merger is never credited.
- **Reads only an allow-list of fields:** event, timestamp, stage and usage numbers. Free-text fields can
  contain prompts or client requirements and are never read.

## Setup

Set this up once per project, in the repository where the team's AI-DLC workspace (`aidlc/`) lives.
It takes about 10 minutes.

### Prerequisites

- **AI-DLC run through Claude Code.** This is the only harness for which AI-DLC records token usage.
- **The repository commits `aidlc/`, including every `audit/` folder.** AI-DLC's own generated
  `.gitignore` already does this. Keep it as generated, and never commit `aidlc/.aidlc-sessions/`.
- **Stories reach `main` through pull requests.** Squash, merge-commit and rebase merges all work.
- **GitHub Actions is enabled** for the repository. No secrets or tokens are needed.

### Step 1: Add the workflow

Copy [`templates/aidlc-usage-report.yml`](templates/aidlc-usage-report.yml) to
`.github/workflows/aidlc-usage-report.yml` in your AI-DLC repository:

```yaml
name: AI-DLC usage report

on:
  push:
    branches: [main]
    paths:
      - "aidlc/spaces/*/intents/intents.json"
      - "aidlc/spaces/*/intents/**/audit/*.md" # intent-level and space-level audit files
      - ".aidlc-usage/team.json"
  workflow_dispatch:
  # Optional weekly snapshot, e.g. for a Monday review:
  # schedule:
  #   - cron: "0 2 * * 1"

permissions: {}

concurrency:
  group: aidlc-usage-report
  cancel-in-progress: true

jobs:
  report:
    name: Generate usage report
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          ref: main
          fetch-depth: 0 # full history is needed to attribute work to developers
          persist-credentials: false
      - uses: sourcefuse/aidlc-usage-tracker@ba3c481053062d78f44ffcdd2b8f587dc2661983 # v0.1.0
        with:
          since: 30d
```

Points to note:

- **When it runs:** when a file the report reads changes on `main`, or on demand. Those files are the
  intent registry, the AI-DLC audit files and the roster. Changes to the knowledge base, codekb, memory or
  stage artifacts don't trigger a run, because they never change the report. If you pass a custom
  `roster` path, add it to `paths`.
- **Weekly snapshot (optional):** activity columns such as `active_days` and `roster_status` cover the
  period ending when the report ran. In weeks with no merges, the latest report stays as of the last
  merge. Uncomment `schedule` to also get a fresh report every Monday.
- **`fetch-depth: 0` is required.** Without full history the action cannot tell who did the work.
- **Pinning:** the action is pinned to a release's full commit SHA rather than a tag. A tag can be moved
  to different code, so a SHA guarantees you run exactly the release you reviewed. Step 3 keeps it up to date.

### Step 2: Add the team roster (recommended)

Create `.aidlc-usage/team.json` to track people expected to use AI-DLC and contributors whose roles are
known. A roster lets you include eligible people with no recorded usage in adoption metrics.

```json
{
  "members": [
    {
      "name": "Ada Lovelace",
      "github": "ada-l",
      "emails": ["ada@example.com"],
      "memberships": [
        { "role": "developer", "eligible_for_adoption": true, "from": "2026-09-01", "until": "2026-12-01" },
        { "role": "developer", "eligible_for_adoption": true, "from": "2027-01-04" }
      ]
    }
  ]
}
```

- **`name`** is how the person appears in the reports.
- **`emails`** lists every address the person commits with (`git config user.email`).
- **`github`** is the person's GitHub login. It is used when commits come from a
  `…@users.noreply.github.com` address, as with web-UI squash merges.
- **`memberships`** lists non-overlapping intervals. Dates use `YYYY-MM-DD` in UTC. The `from` day is
  included and the `until` day is excluded. Omit `until` for an ongoing interval. Keep departed members
  in the roster with their closed intervals so earlier reports can still use them. Add another interval
  when someone rejoins or changes role or eligibility.
- **`eligible_for_adoption`** is required in each interval and is `true` or `false`. It alone controls who
  counts towards adoption. **`role`** is an optional label. Unknown fields in an interval are rejected.
- **Legacy roster entries** without `memberships` are assumed eligible across all dates. Reports flag
  that assumption. An explicit empty array records zero membership intervals.

Authors who match nobody appear as `unmatched`. Add their address to the right member. Use one roster
entry per GitHub identity or email when configuring memberships. See [`examples/team.json`](examples/team.json)
for an example with a former developer, a current developer and an architect who is ineligible for adoption.

### Step 3: Keep the action up to date

Enable Dependabot for GitHub Actions in your AI-DLC repository, so you get a PR that bumps the pinned
SHA whenever a new tracker release is published. Add `.github/dependabot.yml`, or merge this entry into
an existing one:

```yaml
version: 2
updates:
  - package-ecosystem: github-actions
    directory: /
    schedule:
      interval: weekly
```

If you'd rather receive every v0 release automatically without review, use
`sourcefuse/aidlc-usage-tracker@v0` instead of the SHA. It's convenient, but it trusts every future v0
release unseen.

### Step 4: Run it and check the output

1. Go to **Actions → AI-DLC usage report → Run workflow**.
2. When the run finishes, download the **`aidlc-usage-report`** artifact from the run's summary page.
3. Check that:
   - everyone on the roster appears;
   - no one is `unmatched` (if someone is, add their email to the roster);
   - the run log shows no `warning:` lines, except the one about assumed membership if some roster entries
     have no `memberships`.

### Step 5: Review the roster every month (optional)

People join and leave, and a roster is easy to forget. This separate workflow compares everyone whose
commits were merged in the last month with the roster, whether or not they used AI-DLC, and opens a pull
request when the roster needs changes.

1. Under **Settings → Actions → General**, turn on **Allow GitHub Actions to create and approve pull requests**.
   An organisation can restrict this setting, so you may need an admin.
2. Copy [`templates/aidlc-roster-review.yml`](templates/aidlc-roster-review.yml) to
   `.github/workflows/aidlc-roster-review.yml`. It needs a release that includes `roster-review`, and the
   usage report should run the same release, because v0.1.0 ignores `memberships`.
3. To require a lead's approval, add `/.aidlc-usage/team.json` to `CODEOWNERS` and require code owner review on `main`.

It runs on the 1st of each month. You can also run it from the **Actions** tab for any completed month. To
build a roster from past months, start with the oldest and merge each pull request before the next run.

| Found in the month's commits                                          | What the pull request proposes                                                                                   |
| --------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Someone who isn't on the roster                                       | A new entry, from the day of their first commit                                                                  |
| A member whose memberships have all ended                             | A new interval with their last `role`. Earlier intervals are kept                                                |
| An unlisted address that GitHub links to a member                     | The address, added to that member                                                                                |
| A current member with no commits, including one who has yet to commit | Nothing. They are listed for information, with their last commit, because a quiet month doesn't end a membership |

**Every new interval starts as `eligible_for_adoption: false`,** because commits don't show who is expected to
use AI-DLC. The pull request lists these people under _Confirm eligibility and start date_ or _Confirm
returning members_. Anyone left as `false` isn't counted in the adoption figures until someone corrects the roster.

- **Editing:** change the roster on the pull request's branch, `aidlc-usage/roster-review`. Later runs only
  add to it. They keep your edits and don't bring back people you removed from that pull request. Running a
  month again rewrites that month's section of the description, so put notes above it or in a comment.
- **Changes that don't fit:** if the pull request is older than the roster on `main`, or lists someone twice, a
  change may not fit. It is then listed under _Check by hand_ and the other changes still go ahead.
- **One pull request:** a later month is added to the pull request if it is still open. Running a month again
  after you closed its pull request doesn't propose the same changes again.
- **People who aren't on the team:** keep them with `eligible_for_adoption: false`. If you delete them, they
  are proposed again in a later month when they commit.
- **Months without changes** leave only a workflow summary, including members with no commits.
- **What counts:** commits by when they were merged, by author. Merge commits, bots and `Co-authored-by` lines
  don't count, as in the usage report. Git doesn't record when a commit was pushed, so work pushed straight to
  `main` goes by its commit dates. If it was pushed in a later month, it can be missed or counted in the wrong month.
- **Checks on the pull request:** with the default token, GitHub waits for someone with write access to choose
  **Approve workflows to run**. Pass a GitHub App token as `token` to avoid that.

| Input     | Default        | Description                                                          |
| --------- | -------------- | -------------------------------------------------------------------- |
| `path`    | `.`            | Checked-out repository, on its default branch and with full history. |
| `month`   | Last month     | Completed month to review, as `YYYY-MM` in UTC.                      |
| `dry-run` | `false`        | Only write the workflow summary, without calling the GitHub API.     |
| `token`   | `github.token` | Needs `contents: write` and `pull-requests: write`.                  |

Output: `pull-request-url`, the open roster pull request, or empty when there is none.

To preview a review locally, run `node src/roster-cli.ts --repo <path>`. It writes `summary.md` and sends nothing.

### Troubleshooting

| Symptom                                                      | Likely cause and fix                                                                                                                            |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `No aidlc/spaces directory found`                            | `aidlc/` isn't committed on `main`, or `path` points at the wrong folder.                                                                       |
| Everything is `(unattributed)`, or a "shallow clone" warning | The checkout is missing `fetch-depth: 0`.                                                                                                       |
| A teammate shows as `unmatched`                              | They commit with an email that isn't in the roster. Add it.                                                                                     |
| A teammate shows as `no_usage_recorded` but uses AI-DLC      | Their work isn't merged to `main` yet, or their `audit/` files weren't committed.                                                               |
| Usage cells are blank                                        | The intent hasn't completed a stage yet, it was run outside Claude Code, or AI-DLC usage tracking is disabled (`AIDLC_DISABLE_USAGE_TRACKING`). |

### What developers do from now on

- **One intent per story.** Run AI-DLC through Claude Code, with one intent per user story, on your own
  branch and in your own clone.
- **Commit `aidlc/` with your story.** Include the `audit/*.md` files, and **push at the end of every
  working session**.
- **Merge to `main`.** Work is counted once its PR is merged.
- **Finish the AI-DLC workflow,** so the intent's full cost is recorded.
- **Commit with your work email,** or make sure the roster lists the address you use.
- **Leave audit files alone.** Don't edit, delete or rewrite them, and don't commit another developer's.
  Never paste their contents anywhere public: they contain prompts.

## Action inputs and outputs

| Input             | Default                                    | Description                                                        |
| ----------------- | ------------------------------------------ | ------------------------------------------------------------------ |
| `path`            | `.`                                        | Checked-out AI-DLC repository.                                     |
| `since`           | `30d`                                      | Start of the activity period: `<n>d` or an ISO date.               |
| `roster`          | `<path>/.aidlc-usage/team.json` if present | Team roster JSON.                                                  |
| `output-dir`      | `$RUNNER_TEMP/aidlc-usage-report`          | Report directory, outside the checkout.                            |
| `upload-artifact` | `true`                                     | Upload the reports as an artifact.                                 |
| `artifact-name`   | `aidlc-usage-report`                       | Artifact name.                                                     |
| `retention-days`  | `90`                                       | Artifact retention, subject to repository and organisation limits. |

Output: `report-dir`, the directory holding the reports.

## Reports

All costs are AI-DLC's **estimates at list price**, not your bill. Missing values are **blank, never 0**.

### `developer-usage.csv`: one row per person

- **`roster_status`** is one of six values:
  - `active`: AI-DLC activity during the period;
  - `inactive_in_period`: activity only before the period;
  - `no_usage_recorded`: on the roster, with no activity in the merged records on `main`;
  - `former` / `ineligible`: no activity in the period, and `memberships` say the person has left or isn't
    expected to use AI-DLC at its end;
  - `unmatched`: an author who isn't on the roster.

  `no_usage_recorded` means _nothing was found on `main`_. It doesn't prove someone never used AI-DLC.
- **Activity for the period:** `active_days` and `sessions` (`SESSION_STARTED` and `SESSION_RESUMED` events).
  `first_activity` and `last_activity` cover all time.
- **Lifetime totals:** `intents_participated_lifetime`, `intents_completed_lifetime`, and the `lifetime_*` token and cost columns.

### `implementation-usage.csv`: one row per intent

- **Identity and status:** `intent_id`, `slug`, `status` (`in-flight` / `complete` / `archived` / `parked`) and `contributors`.
- **Timing:** `started_at`, `completed_at` and `elapsed_hours`. Elapsed time is wall clock, not effort.
- **Usage:** input, output, cache-read and cache-write tokens; `est_cost_usd_list_price`; `cost_has_unpriced`.
- **`usage_partial`** is true while the intent is in progress or was reopened after completing.
- **`unstaged_tokens`** is usage recorded outside any stage.
- **`flags`** can contain:
  - `unregistered`: missing from `intents.json`;
  - `reopened`;
  - `usage_decreased`: a local ledger was reset; the latest value is used;
  - `discrepancy`.

### `implementation-developer-usage.csv`: one row per intent and developer

Each intent's rows sum exactly to its row in `implementation-usage.csv`. Usage in an audit file with more
than one author goes to an `(ambiguous)` row, and usage in a file with no attributable author goes to
`(unattributed)`. Neither is ever guessed.

### `usage-report.json`

This is the normalised source of all three CSVs, for dashboards or other integrations (`schema_version: 1`).

The additive `adoption` summary uses the inclusive UTC dates of `period.since` and `period.until`.
It contains the same membership metrics as `project.adoption` in the shared analytics API.
Existing CSV columns and JSON fields are unchanged for rosters without `memberships`.

To report as of an earlier date, pass `--until` to the CLI:

```bash
node aidlc-usage-tracker/src/cli.ts --repo path/to/your-aidlc-repo --since 2026-09-01 --until 2026-09-30 --out ./report
```

Both days are included, and `--since 30d` counts back from `--until`. Period activity and `adoption` use that
date, including each person's eligibility on it. Lifetime usage, implementation status and `history` still
cover everything merged so far, and `generated_at` is still the time of the run. The shared analytics API
does the same for any range with [`generatePeriodReport`](#period-analytics).

#### `history`: all-time activity for date-range dashboards

`history` holds every merged audit record's activity across **all dates**, whatever `--since` is set to,
so a dashboard can filter any date range without re-reading the audit files. It was added without changing
any existing field, and the CSVs are unchanged. Every developer object also gains a `developer_id`.

| Field                             | Contents                                                                                                                                                                                                                |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `roster_configured`               | Whether a roster was used. Without one, people with no activity can't be listed.                                                                                                                                        |
| `first_event_at`, `last_event_at` | Range of all recorded audit events.                                                                                                                                                                                     |
| `developers[]`                    | Everyone in `developers`, including roster members with no recorded usage: `developer_id`, `developer`, `github`, `emails`, `on_roster`, `first_activity`, `last_activity`.                                             |
| `events[]`                        | Every session (`SESSION_STARTED`, `SESSION_RESUMED`), stage (`STAGE_STARTED`, `STAGE_COMPLETED`) and workflow (`WORKFLOW_STARTED` / `_PARKED` / `_UNPARKED` / `_COMPLETED`) event: `at`, `event`, `stage`, `stage_key`. |
| `activity_days[]`                 | One row per audit file and UTC day, counting **every** event type: `day`, `events`, `first_at`, `last_at`. Use it for adoption ("any recorded AI-DLC activity").                                                        |
| `usage_snapshots[]`               | Every cumulative usage snapshot as recorded, repeats included: `at`, `scope` (`stage` / `workflow`), `stage`, `stage_key` and `usage` (tokens, `costUsd`, `hasUnpriced`).                                               |

Developer rows include `memberships` when explicitly configured in the roster.

Each `events`, `activity_days` and `usage_snapshots` row also carries:

- **Who:** `developer_id`, `developer` and `attribution`. Ambiguous and unattributed rows have
  `developer_id: null` and the `(ambiguous)` or `(unattributed)` bucket as `developer`. They are never
  assigned to a person.
- **Where:** `space`, `intent_id` (registry UUID, otherwise the directory name; `null` for space-level files),
  `intent_dir` and `audit_file`, which joins to `audit_files[].path`.

`developer_id` is the stable key for joining; `developer` is only a display label. The id is
`github:<login>` (lower-cased) when a GitHub login is known, from the roster's `github` field or a GitHub
noreply email. Otherwise it's the alphabetically first lower-cased email, so reordering a roster's emails
doesn't change it. A roster member with neither gets `roster:<name>`. Labels are unique: roster members who
share a name are shown as `Name (login)`, or `Name (email)` without a login, and a label that is still
taken gets a ` (#2)`-style suffix. Two people are never merged because their labels match.

`stage` is the stage name, or `null` when the name isn't a plain identifier and is left out. `stage_key`
always identifies the stage within its audit file: the stage name, or `#1`, `#2`… (in order of first
appearance in that file) when the name is left out. Group snapshots by `stage_key`, not `stage`.

History events and snapshots include `record_index`, the zero-based audit record index within the file.
It links a usage snapshot to its completion and gives the order when timestamps tie. Older reports
may omit it. Analytics marks usage partial if those reports leave completion coverage ambiguous.

Usage snapshots are **cumulative per audit file**, so don't sum them. To reproduce the report's usage for one
audit file up to a date:

1. Take the latest `workflow` snapshot at or before the date, and the latest `stage` snapshot per `stage_key`.
   Ignore stage snapshots whose `stage_key` is `null` (no stage recorded).
2. Add up the latest stage snapshots (tokens and cost) into a stage total.
3. Compare token totals (`input + output + cacheRead + cacheWrite`). Use the stage total if its token total
   is **strictly larger** than the workflow's; otherwise use the workflow snapshot, so a tie goes to the
   workflow. With only one of the two, use that one.

A file's usage counts toward an intent when it has an `intent_id`. A drop between snapshots means the local
ledger was reset.

Timestamps are UTC. A row with no recorded activity in a range means **no recorded usage** on `main`, not
that the person didn't use AI-DLC. Free-text audit fields are never included, and stage names that aren't
plain identifiers are left blank.

## Period analytics

`src/analytics.ts` calculates project, developer and implementation metrics for any date range from a
report's `history`, without re-reading audit files or regenerating the report. It imports nothing from
Node.js, so a dashboard can bundle it and run the same code in the browser on a downloaded
`usage-report.json`.

```ts
import { generatePeriodReport } from "./src/analytics.ts";

const report = JSON.parse(await (await fetch("usage-report.json")).text());
generatePeriodReport(report, "30d"); // or "7d", "90d", "all"
generatePeriodReport(report, { from: "2026-01-01", to: "2026-03-31" });
```

### Periods

- **Periods are whole UTC days, with both ends included.** `{ from: "2026-01-01", to: "2026-01-31" }` covers
  `2026-01-01T00:00:00Z` up to, but not including, `2026-02-01T00:00:00Z`. Timestamps and `Date`s are
  truncated to their UTC day. Timestamps need a `Z` or `±hh:mm` offset, so the day never depends on the
  machine's timezone.
- **Presets end on the report's `generated_at` day** (or `options.now`): `7d` is that day and the six before
  it. `all` runs from the first to the last recorded event.
- **Invalid dates (such as `2026-02-30`), timestamps without an offset, and a start after the end are
  rejected** with a `RangeError`. So are periods longer than both 3,660 days and the recorded history, so
  `all` and any range within the history always work.
- **A period without activity returns zeros, not an error.** `coverage` says whether the period lies
  outside the recorded history.

### Metric definitions

| Metric                      | Definition                                                                                                                                                                         |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Active developer            | An attributed developer with **any** recorded audit event in the period.                                                                                                           |
| `team_size`, `adoption_pct` | Members eligible on the cutoff day, and the share of them with eligible activity in the period. The same as `eligible_at_cutoff` and `recent_participation` in `project.adoption`. |
| `previously_active`         | Activity before the period but none in it. Counted among members eligible on the cutoff day, or among all known developers without a roster.                                       |
| `no_recorded_activity`      | Nothing recorded on `main` up to the end of the period. This doesn't prove the person didn't use AI-DLC.                                                                           |
| Developer `status`          | `active`, `previously_active` or `no_recorded_activity`, by the same rules.                                                                                                        |
| Sessions, milestones        | `SESSION_STARTED` / `SESSION_RESUMED`, workflow start, park, unpark and complete, and stage start and complete events in the period.                                               |
| Implementations worked on   | Intents with any activity in the period, including ones started before it (`started_before_period`).                                                                               |
| Implementations completed   | Intents with a `WORKFLOW_COMPLETED` event in the period. A developer's count covers intents they were active on in the period.                                                     |
| `current_status`            | The intent's status when the report was generated, not during the period.                                                                                                          |
| `daily`, `weekly`           | Every day of the period, and ISO weeks starting on Monday. Edge weeks give their `days_in_period`.                                                                                 |

Ambiguous and unattributed activity is never counted as a developer. It is reported in
`project.data_quality`, `project.ambiguous_usage` and `project.unattributed_usage`, and as its own
`by_developer` rows.

### Membership-aware adoption

`project.adoption.as_of` is the last UTC day of the selected period, including for earlier reports.
For the `all` preset, it is the report's `generated_at` day (or `options.now`), so the current team stays
correct when nobody has recorded activity recently. A qualifying activity
is any attributed audit event recorded on a day when the person was eligible. Missing activity means no
recorded usage. All recorded activity, implementations, tokens and costs continue to count in project totals.

| Field                                           | Who counts                                                                                                                                                              |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eligible_at_cutoff`                            | Distinct roster identities eligible on the cutoff day.                                                                                                                  |
| `lifetime_adoption`                             | Among those eligible at cutoff, the share with activity in any eligible interval through that day. Activity in earlier eligible intervals counts for returning members. |
| `recent_participation`                          | Among those eligible at cutoff, the share with eligible activity inside the selected period.                                                                            |
| `historical_participation`, `weekly`, `monthly` | Among distinct people eligible on at least one day in the period or bucket, the share with eligible activity there.                                                     |

Someone eligible for part of a bucket counts once. Weeks start on Monday and months follow the UTC
calendar. Each bucket gives its inclusive `from` and `to` dates clipped to the selected period.

Each rate includes `numerator`, `denominator` and `percentage`. A missing roster gives a `null`
denominator and percentage. A configured roster with an empty eligible cohort gives a zero denominator
and a `null` percentage.

The `developers` list joins to `history.developers` on `developer_id` and gives the classification and
role as of the cutoff, plus the `membership_source` (`explicit`, `assumed`, or `null`). `former` means an
eligible interval ended and no interval covers the cutoff. `ineligible` means an explicit interval
covers the cutoff with eligibility set to `false`. `unmatched` means no entry in a configured roster
matched the author. `unclassified` covers authors without a roster and roster entries with neither a
current interval nor prior eligibility. `warnings` lists any assumption about historical membership.

### Usage for a period

AI-DLC snapshots are cumulative, so summing them double-counts. For each audit file, the tracker works out
the ledger just before the period and at its end, using the same rules as the lifetime totals (latest
snapshot per stage and per workflow, the larger of the two). It then reports the difference. Consecutive
periods add up to the lifetime total, and `all` equals it. Lifetime figures stay in separate
`lifetime_usage` fields.

Period usage is the **recorded change** in the snapshots, not exactly what was used on those dates: usage
shows up when a stage or workflow completes. `usage: null` means unavailable, never 0. `partial: true`
comes with one or more flags:

| Flag                     | Meaning                                                                                                                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `usage_pending`          | Activity after the file's last snapshot in the period. With no snapshot at all, usage is `null`.                                                                                                                               |
| `usage_missing`          | A stage or workflow completed in the period without a covering snapshot. The selected workflow total covers stages through its snapshot. A stage snapshot covers completions for that stage through its snapshot.              |
| `baseline_missing`       | The opening ledger lacks a snapshot for prior activity that the closing ledger may include. This can happen when one stage has a baseline and the earlier usage for another stage first appears in the period.                 |
| `ledger_reset`           | A snapshot fell below an earlier one of the same stage or workflow after the baseline, in any counter (input, output, cache read, cache write or cost), even if the token total rose. It isn't reconstructed; usage is `null`. |
| `usage_decreased`        | A reset with no earlier baseline. The latest snapshot is used, as in the lifetime totals.                                                                                                                                      |
| `inconsistent_snapshots` | A field would be negative, for example when the ledger switches between the stage and workflow totals. Usage is `null`.                                                                                                        |

Project usage covers implementation audit files only, so it reconciles with the sum of implementations.
Cost is the change in the priced portion, and `hasUnpriced` carries over from the ledger.

## Run it locally

You need Node.js 22.18 or later. There's no `npm install` and no build step:

```sh
git clone https://github.com/sourcefuse/aidlc-usage-tracker
node aidlc-usage-tracker/src/cli.ts --repo path/to/your-aidlc-repo --since 30d --out ./report
```

## Limitations

1. **Only merged work counts.** Usage appears after the PR reaches `main`. Push `aidlc/` with every story.
2. **Usage arrives when a stage or workflow completes.** Work in progress shows activity but partial or blank usage.
3. **Shared intents can be partial.** A contributor who didn't complete the workflow contributes only their
   completed-stage snapshots.
4. **Ledger resets are not reconstructed.** The latest snapshot is used and the intent is flagged `usage_decreased`.
5. **Identity is the git author.** It is self-declared. A squash merge credits the PR author, and
   `Co-authored-by` trailers are ignored.
6. **Only the Claude Code harness writes usage in AI-DLC.** Other harnesses show activity with blank usage.
7. **Usage in the CSVs is lifetime only.** It isn't split by period. `usage-report.json` keeps every
   timestamped snapshot in `history.usage_snapshots` for period-based accounting.
8. **Claude Code used outside AI-DLC is not detected.**
9. **Worktree/swarm audit merges (`AUDIT_MERGED`) are untested.** Latest-snapshot accounting is
   duplicate-safe, but no real data with them has been verified.

## Compatibility

- Tested on audit records written by **AWS AI-DLC v2.10.0**.
- The format was checked against the **v2.11.1** source.

If a future AI-DLC release changes the audit format, the affected usage cells stay blank (never 0)
rather than failing silently. Please open an issue.

## Security and privacy

The reporter treats the repository it reads as untrusted input.

- **Allow-listed reads only.** It reads only `aidlc/spaces/<space>/intents/intents.json`,
  `…/intents/audit/*.md`, `…/intents/<intent>/audit/*.md` and `.aidlc-usage/team.json`.
- **No symlinks or odd names.** Symbolic links are never followed, at any level. Hidden or unusual
  file names are ignored.
- **Size and count limits.** File sizes and counts are capped.
- **Free text is never read.** Only an allow-list of fields is parsed out of each audit block.
- **Safe git calls.** git runs without a shell, with fixed arguments, a literal pathspec, and no pager or
  diff drivers.
- **Safe writes.** Output goes only to the four report files. They are created through `O_NOFOLLOW`
  with owner-only permissions, and never inside `aidlc/`.
- **Runtime sandbox.** In the GitHub Action, Node's
  [permission model](https://nodejs.org/api/permissions.html) enforces the same boundary at runtime:
  the process can read only its own source, the repository and the roster, and can write only to the
  output directory.

The optional [monthly roster review](#step-5-review-the-roster-every-month-optional) is a separate action with
its own permissions. It reads commit authors and dates across the repository, but no file other than the roster.
It uses the GitHub API to look up accounts, and writes only `.aidlc-usage/team.json` on its own branch, for you
to merge. Its pull request and summary show names and email addresses to anyone who can read the repository.

See [SECURITY.md](SECURITY.md). Reports include developer names and emails from git history, and are
visible to anyone who can read the repository's Actions artifacts. Treat your AI-DLC repository as
confidential: its committed audit records contain prompts.

## Contributing and releases

See [CONTRIBUTING.md](CONTRIBUTING.md).

- **Code layout:** the source lives in small modules under `src/`:
  - `workspace.ts`: sandboxed reads;
  - `audit.ts`: parsing;
  - `accounting.ts`: the accounting rules;
  - `git.ts`: attribution;
  - `report.ts`: assembling the report;
  - `output.ts`: CSV, JSON and safe writes;
  - `cli.ts`: the command line;
  - `roster-*.ts`, `commits.ts`, `json-edit.ts`: the monthly roster review;
  - `index.ts`: the public API.
- **Commit checks:** husky runs commitlint on commit messages locally, and CI checks the PR title with `amannn/action-semantic-pull-request`.
- **Merging:** PRs are squash-merged with Conventional Commit titles.
- **Releasing:** releases are tag-only (`vX.Y.Z` plus a floating `v0`) and created from a manual workflow
  with [release-it](https://github.com/release-it/release-it). Release notes are on the
  [Releases](https://github.com/sourcefuse/aidlc-usage-tracker/releases) page.

## Acknowledgements

This project builds on [AWS AI-DLC (AI-Driven Development Life Cycle)](https://github.com/awslabs/aidlc-workflows)
by Amazon Web Services. All usage accounting (token counting, pricing and audit records) is done by
AI-DLC itself; this tracker only reads and aggregates what AI-DLC records. Thanks to the AI-DLC
maintainers and contributors.

AWS and AI-DLC are trademarks of Amazon.com, Inc. or its affiliates. This is an independent community
project by SourceFuse. It is not affiliated with, sponsored by or endorsed by Amazon Web Services.

## License

[MIT](LICENSE) © 2026 SourceFuse
