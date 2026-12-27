// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

/** Command-line entry point: `node src/cli.ts --repo <path> [--since 30d] [--roster file] [--out dir] [--html] [--pdf]`. */
import { rmSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { IMPACT_REPORT_HTML, IMPACT_REPORT_JSON, IMPACT_REPORT_PDF, renderImpactHtml } from "./html.ts";
import { parseRoster } from "./identity.ts";
import { buildImpactReport } from "./impact.ts";
import { renderCsvs, writeReportFiles } from "./output.ts";
import { exportPdf, PdfExportError } from "./pdf.ts";
import { buildReport } from "./report.ts";
import type { PeriodRange, RosterMember } from "./types.ts";
import { AidlcWorkspace, LIMITS, readFileSafely } from "./workspace.ts";

const DAY_MS = 86_400_000;
const RELATIVE = /^(\d{1,5})d$/;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

const HELP = `Usage: aidlc-usage-report [options]

Reads committed AWS AI-DLC audit records and writes usage-report.json plus CSV reports.

Options:
  --repo <path>           AI-DLC repository to read (default: current directory)
  --since <value>         Activity period start: "<n>d" or an ISO date (default: 30d)
  --until <date>          Period end (cutoff): an ISO date, inclusive, or timestamp (default: now)
  --roster <file>         Team roster JSON (default: <repo>/.aidlc-usage/team.json if present)
  --out <dir>             Output directory (default: ./aidlc-usage-report); must be outside <repo>/aidlc

Engineering impact report (optional):
  --html                  Also write ${IMPACT_REPORT_HTML} and ${IMPACT_REPORT_JSON}
  --pdf                   Also write ${IMPACT_REPORT_PDF} (implies --html; needs Chrome, Chromium or Edge)
  --pdf-browser <path>    Browser executable for --pdf (default: AIDLC_PDF_BROWSER, CHROME_PATH or auto-detect)
  --project-name <name>   Project name in the report header (default: GITHUB_REPOSITORY or the folder name)
  --hide-developer-names  Show developers as "Developer 1", "Developer 2"… in the impact report

  -h, --help              Show this help
`;

export function parseSince(value: string, until: Date): Date {
  const days = RELATIVE.exec(value);
  if (days) return new Date(until.getTime() - Number(days[1]) * DAY_MS);
  const date = new Date(value);
  if (!/^\d{4}-\d{2}-\d{2}/.test(value) || Number.isNaN(date.getTime())) {
    throw new Error(`Invalid --since value: ${value} (use e.g. 30d or 2026-01-31)`);
  }
  return date;
}

/** `--until`: a date covers that whole UTC day; a timestamp is used as given. */
export function parseUntil(value: string): Date {
  const date = DATE_ONLY.test(value) ? new Date(`${value}T23:59:59.999Z`) : new Date(value);
  // A date must name a real day: `2026-02-30` would otherwise roll over to March.
  const impossibleDay = DATE_ONLY.test(value) && !date.toISOString().startsWith(value);
  if (!/^\d{4}-\d{2}-\d{2}/.test(value) || Number.isNaN(date.getTime()) || impossibleDay) {
    throw new Error(`Invalid --until value: ${value} (use e.g. 2026-03-31)`);
  }
  return date;
}

/** The impact report's whole-day period: `<n>d` is the cutoff day and the n-1 days before it. */
export function impactRange(sinceValue: string, since: Date, until: Date): PeriodRange {
  const to = until.toISOString().slice(0, 10);
  const days = RELATIVE.exec(sinceValue);
  const from = days
    ? new Date(Date.parse(`${to}T00:00:00.000Z`) - (Math.max(1, Number(days[1])) - 1) * DAY_MS)
        .toISOString()
        .slice(0, 10)
    : since.toISOString().slice(0, 10);
  return { from, to };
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
      html: { type: "boolean", default: false },
      pdf: { type: "boolean", default: false },
      "pdf-browser": { type: "string" },
      "project-name": { type: "string" },
      "hide-developer-names": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const workspace = AidlcWorkspace.open(values.repo);
  const out = resolve(values.out);
  if (workspace.isInsideAidlcData(out)) throw new Error("--out must not be inside the repository's aidlc/ directory.");

  const until = values.until ? parseUntil(values.until) : now;
  const since = parseSince(values.since, until);
  const roster = loadRoster(workspace, values.roster);
  const report = buildReport(workspace, { since, until, roster });
  if (!roster) report.warnings.push("No roster found; members without activity cannot be listed.");
  const files = renderCsvs(report);

  const html = values.html || values.pdf;
  if (html) {
    const impact = buildImpactReport(report, impactRange(values.since, since, until), {
      project: values["project-name"] || report.source.repo || basename(resolve(values.repo)),
      hideDeveloperNames: values["hide-developer-names"],
      generatedAt: now.toISOString(),
    });
    files[IMPACT_REPORT_JSON] = `${JSON.stringify(impact, null, 2)}\n`;
    files[IMPACT_REPORT_HTML] = renderImpactHtml(impact);
  }
  // A PDF left over from an earlier run must never pass for this one.
  if (values.pdf) rmSync(join(out, IMPACT_REPORT_PDF), { force: true });
  writeReportFiles(out, files);

  for (const w of report.warnings) process.stderr.write(`warning: ${w}\n`);
  process.stdout.write(`Wrote ${report.intents.length} intents and ${report.developers.length} developers to ${out}\n`);
  if (html) process.stdout.write(`Wrote ${IMPACT_REPORT_HTML} and ${IMPACT_REPORT_JSON}\n`);

  if (values.pdf) {
    try {
      exportPdf(join(out, IMPACT_REPORT_HTML), out, IMPACT_REPORT_PDF, { browser: values["pdf-browser"] });
    } catch (error) {
      if (!(error instanceof PdfExportError)) throw error;
      throw new Error(
        `PDF export failed, so ${IMPACT_REPORT_PDF} was not written. The other reports, including ${IMPACT_REPORT_HTML}, were. ${error.message}`,
      );
    }
    process.stdout.write(`Wrote ${IMPACT_REPORT_PDF}\n`);
  }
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
