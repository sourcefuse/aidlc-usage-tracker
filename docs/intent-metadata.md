# Adding intent metadata to your AI-DLC repository

This guide is for teams that run AI-DLC and want their usage reports to say what each piece of work was:
its title, tickets, work type and so on. It also covers tools that write or read this data.

**All of it is optional.** The usage report works on a plain AI-DLC repository. Without this file, or with
only some of its keys, the report is still generated and the missing details show as `unknown`.

## Quick start

1. In the intent's directory, next to `aidlc-state.md`, create `intent-metadata.json`:

   ```text
   aidlc/spaces/<space>/intents/<intent>/intent-metadata.json
   ```

2. Add whatever you know. This is a complete, valid file:

   ```json
   {
     "title": "Bulk export for invoices",
     "tickets": ["PROJ-101"],
     "work_type": "feature"
   }
   ```

3. Commit it with the rest of `aidlc/`. It's used once it reaches `main`.

**Don't add your own keys to AI-DLC's files** (`audit/*.md`, `intents.json`, `aidlc-state.md`). AI-DLC owns
those, and the tracker ignores keys it doesn't know there.

## What happens when something is missing or wrong

Nothing here stops the report or changes its adoption, activity, token or cost figures.

| Situation                                                      | Result                                                                      |
| -------------------------------------------------------------- | --------------------------------------------------------------------------- |
| No `intent-metadata.json`                                      | AI-DLC's own files are used where possible. Other fields are `unknown`.     |
| A key is left out                                              | The same, for that field only.                                              |
| A key has an invalid value                                     | That value is skipped and listed in `issues`. Other keys are used.          |
| A key the tracker doesn't know                                 | Ignored. `issues` includes `unknown_fields`, which helps catch typos.       |
| The file isn't valid JSON, or is over 64 KB                    | The file is ignored, with a warning in the run log.                         |
| `schema_version` isn't supported                               | The file is ignored, with a warning in the run log.                         |
| `space` or `intent_id` is present but names a different intent | The file is ignored, with a warning. It was probably copied from elsewhere. |
| AI-DLC's own files lack a scope, repositories or requirements  | Those fields are `unknown`.                                                 |

## Keys

Leave out a key you don't know. Don't use `0`, `""` or `null` as a placeholder: `0` means a counted zero, and
the others are invalid.

| Key                        | Value                                                                                                              |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `title`                    | One line, up to 120 characters. **Shown in reports.**                                                              |
| `summary`                  | One line, up to 500 characters. Left out of reports unless summaries are enabled.                                  |
| `tickets`                  | List of ids (`"PROJ-101"`) or objects (`{ "id": "101", "namespace": "jira" }`). `[]` means the work has no ticket. |
| `initiative`               | `{ "id": "PROJ-90", "name": "Finance self-service" }`. `name` is optional and **shown in reports**.                |
| `parent_intent_id`         | The intent this one continues.                                                                                     |
| `work_type`                | `feature`, `defect`, `refactor`, `security`, `performance`, `maintenance`, `documentation`, `test` or `other`      |
| `outcome_type`             | `implementation`, `investigation`, `design`, `review`, `documentation` or `other`                                  |
| `workflow`                 | Identifier of the flow you followed, if it isn't the AI-DLC scope.                                                 |
| `requirements.summary`     | One line, up to 500 characters. Left out of reports unless summaries are enabled.                                  |
| `planned.services`         | List of service names.                                                                                             |
| `observed.units_completed` | Number of units built.                                                                                             |
| `observed.api_changes`     | `true` or `false`                                                                                                  |
| `observed.schema_changes`  | `true` or `false`                                                                                                  |

You can usually leave these out, because they are read from AI-DLC's own files when available. If you do set
one and it disagrees, your value is used and the field is marked `conflicting`.

| Key                                                      | Value                            |
| -------------------------------------------------------- | -------------------------------- |
| `scope`                                                  | AI-DLC scope name                |
| `usage_mode`                                             | `autonomous` or `gated`          |
| `requirements.functional`, `requirements.non_functional` | Number of top-level requirements |
| `planned.units`                                          | Number of planned units          |
| `planned.repos`, `observed.repos_modified`               | List of repository names         |

These describe the file itself:

| Key              | When it's left out             | Why set it                                                                                                                           |
| ---------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------ |
| `schema_version` | Treated as `1`                 | Tools should always write it, so that a future version is never misread.                                                             |
| `space`          | Taken from the file's location | Catches a file copied into the wrong space.                                                                                          |
| `intent_id`      | Taken from the file's location | Catches a file copied from another intent. Use the `uuid` in `intents.json`, or the directory name if the intent isn't listed there. |

Names (scope, workflow, services, repositories) use letters, digits, `.`, `_` and `-`, up to 128 characters.
Ticket and initiative ids can also contain `#` and `/`, up to 64 characters. Lists hold up to 100 items.

A file that uses most keys:

```json
{
  "$schema": "https://raw.githubusercontent.com/sourcefuse/aidlc-usage-tracker/main/schemas/intent-metadata.v1.schema.json",
  "schema_version": 1,
  "space": "default",
  "intent_id": "0190-sample-1",
  "title": "Bulk export for invoices",
  "summary": "Adds a CSV export to the invoice list, with a background job for large exports.",
  "tickets": [{ "id": "PROJ-101", "namespace": "jira" }, "PROJ-102"],
  "initiative": { "id": "PROJ-90", "name": "Finance self-service" },
  "work_type": "feature",
  "outcome_type": "implementation",
  "requirements": { "summary": "Export any filtered invoice list." },
  "planned": { "services": ["invoice-service"] },
  "observed": { "units_completed": 2, "api_changes": true, "schema_changes": false }
}
```

With `$schema` set, editors that support JSON Schema, such as VS Code, can suggest keys and flag mistakes. The
tracker itself never downloads it.

## Ways to write the file

- **By hand**, when you start or finish an intent.
- **From your own tooling**, such as a script that copies the ticket id and type from your issue tracker. Follow
  the [JSON Schema](../schemas/intent-metadata.v1.schema.json) and write `schema_version`, `space` and `intent_id`.
- **Through AI-DLC**, by asking for it in your space's team rules, `aidlc/spaces/<space>/memory/team.md`:

  ```markdown
  When requirements are approved, create `intent-metadata.json` in the intent's directory with `title`,
  `tickets` and `work_type`. `work_type` is one of: feature, defect, refactor, security, performance,
  maintenance, documentation, test, other. Use only facts I have given you, and leave out any key you
  don't know. Never put client-confidential details in `title`.
  ```

  This is a suggestion to adapt, not something the tracker needs. An agent can get details wrong, so review the
  file like any other change.

## Before you commit: privacy

Reports can be shared outside the team. `title` and `initiative.name` are always shown. `summary` and
`requirements.summary` appear only when the report is generated with `--include-summaries`, or with the Action's
`include-summaries: "true"`. All of them are readable by anyone who can read the repository, so never include
secrets or personal data.

## Check your file

Run the report locally and look at the intent's `metadata`:

```sh
node aidlc-usage-tracker/src/cli.ts --repo path/to/your-aidlc-repo --out ./report
```

In `report/usage-report.json`, `file_status` should be `valid` and `issues` should be empty. Codes such as
`invalid_field:work_type` name the field to fix.

If you copied the workflow before this feature was added, add the new `paths` from the
[workflow template](../templates/aidlc-usage-report.yml), so that a change to this file alone also triggers a report.

## Reading the data

For dashboards and scripts, each intent in `usage-report.json` has a `metadata` object. Every field is always
present there, with a `value` and a `status`:

```js
const { fields } = report.intents[0].metadata ?? {}; // reports from older tracker versions have no metadata
const { value, status } = fields?.work_type ?? { value: null, status: "unknown" };
const label = value ?? "Not recorded"; // never show an unknown value as 0 or "none"
```

See [Intent metadata](../README.md#intent-metadata) in the README for the statuses, sources, coverage counts and
date-range behaviour.

## Versioning

This repository owns the schema. New optional keys can be added within version 1, and readers ignore keys they
don't know. Removing a key or changing its meaning needs a new `schema_version`.
