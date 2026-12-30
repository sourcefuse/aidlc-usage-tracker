# Security policy

## Supported versions

Only the latest release of the current major version (today: `v0`) receives security fixes.

## Reporting a vulnerability

Please **do not** open a public issue. Report privately through
[GitHub private vulnerability reporting](https://github.com/sourcefuse/aidlc-usage-tracker/security/advisories/new).

Include what you found, how to reproduce it, and its impact. We aim to acknowledge reports within
3 business days and to agree a disclosure date with you once a fix is ready.

## What this project does with your data

- It only **reads** the repository it runs in. It never writes to it, pushes, or calls any network service.
- It reads only allow-listed paths under `aidlc/spaces/` (plus `.aidlc-usage/team.json`). It never follows
  symbolic links and caps file sizes. In the GitHub Action, Node's permission model enforces that boundary
  at runtime.
- It reads an allow-list of audit fields (event names, timestamps, stage names, usage numbers, and scope,
  repository and mode names that are plain identifiers).
  Free-text audit fields, which can contain prompts or client requirements, are never read into the output.
- It takes only identifiers and counts from requirements, unit and manifest files. The optional
  `intent-metadata.json` is the one source of free text: its titles and initiative names are reported, and its
  summaries only when `include-summaries` is enabled.
- Reports contain developer names and email addresses taken from git history. They are uploaded only
  as workflow artifacts of _your_ repository, visible to whoever can read that repository's Actions runs.

## Hardening in this repository

- Every third-party GitHub Action is pinned to a full commit SHA and kept current by Dependabot.
- Workflows default to `permissions: {}` and grant the minimum per job. They are audited by
  [zizmor](https://docs.zizmor.sh/), CodeQL and OpenSSF Scorecard.
- Releases are tag-only, created by a manual workflow with the short-lived `GITHUB_TOKEN`. No
  long-lived release credentials exist. Semver tags are protected from being moved or deleted.
