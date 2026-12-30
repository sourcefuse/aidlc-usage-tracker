// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

/** Command-line entry point: `node src/cli.ts --repo <path> [--since 30d] [--until date] [--roster file] [--out dir]`. */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isCalendarDay } from "./dates.ts";
import { parseRoster } from "./identity.ts";
import { renderCsvs, writeReportFiles } from "./output.ts";
import { buildReport } from "./report.ts";
import type { RosterMember } from "./types.ts";
import { AidlcWorkspace, LIMITS, readFileSafely } from "./workspace.ts";

const DAY_MS = 86_400_000;

const HELP = `Usage: aidlc-usage-report [options]

Reads committed AWS AI-DLC audit records and writes usage-report.json plus CSV reports.

Options:
  --repo <path>     AI-DLC repository to read (default: current directory)
  --since <value>   Activity period start: "<n>d" or an ISO date (default: 30d)
  --until <date>    Last UTC day of the period, YYYY-MM-DD (default: now); "<n>d" counts back from it
  --roster <file>   Team roster JSON (default: <repo>/.aidlc-usage/team.json if present)
  --out <dir>       Output directory (default: ./aidlc-usage-report); must be outside <repo>/aidlc
  --include-summaries
                    Include free-text summaries from intent-metadata.json (left out by default)
  -h, --help        Show this help
`;

export function parseSince(value: string, until: Date): Date {
  const days = /^(\d{1,5})d$/.exec(value);
  if (days) return new Date(until.getTime() - Number(days[1]) * DAY_MS);
  const date = new Date(value);
  if (!/^\d{4}-\d{2}-\d{2}/.test(value) || Number.isNaN(date.getTime())) {
    throw new Error(`Invalid --since value: ${value} (use e.g. 30d or 2026-01-31)`);
  }
  return date;
}

/** The end of the given UTC day, or `now` when that day is today. */
export function parseUntil(value: string, now: Date): Date {
  if (!isCalendarDay(value)) throw new Error(`Invalid --until value: ${value} (use a date such as 2026-01-31)`);
  if (value > now.toISOString().slice(0, 10)) throw new Error(`--until ${value} is in the future.`);
  return new Date(Math.min(Date.parse(`${value}T23:59:59.999Z`), now.getTime()));
}

function loadRoster(workspace: AidlcWorkspace, explicit: string | undefined): RosterMember[] | null {
  if (explicit) {
    const file = resolve(explicit);
    return parseRoster(JSON.parse(readFileSafely(file, LIMITS.maxJsonBytes)), explicit);
  }
  const document = workspace.readDefaultRoster();
  return document === undefined ? null : parseRoster(document, ".aidlc-usage/team.json");
}

export function main(argv: string[], now: Date = new Date()): number {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: "string", default: "." },
      since: { type: "string", default: "30d" },
      until: { type: "string" },
      roster: { type: "string" },
      out: { type: "string", default: "aidlc-usage-report" },
      "include-summaries": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const until = values.until === undefined ? now : parseUntil(values.until, now);
  const since = parseSince(values.since, until);
  if (values.until !== undefined && since > until) {
    throw new Error(`--since ${values.since} is after --until ${values.until}.`);
  }
  const workspace = AidlcWorkspace.open(values.repo);
  const out = resolve(values.out);
  if (workspace.isInsideAidlcData(out)) throw new Error("--out must not be inside the repository's aidlc/ directory.");

  const roster = loadRoster(workspace, values.roster);
  const report = buildReport(workspace, {
    since,
    until,
    roster,
    generatedAt: now,
    includeSummaries: values["include-summaries"],
  });
  writeReportFiles(out, renderCsvs(report));

  for (const w of report.warnings) process.stderr.write(`warning: ${w}\n`);
  process.stdout.write(`Wrote ${report.intents.length} intents and ${report.developers.length} developers to ${out}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
