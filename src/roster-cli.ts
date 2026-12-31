// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

/** Command-line entry point of the roster review: `node src/roster-cli.ts --repo <path> [--month 2026-01] [--open-pr]`. */
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { readMergedCommits } from "./commits.ts";
import { parseRoster } from "./identity.ts";
import { writeReportFiles } from "./output.ts";
import { type ReviewSource, renderReview } from "./roster-markdown.ts";
import { GitHub, type PublishResult, publishReview, readApprovedRoster } from "./roster-pull-request.ts";
import { hasProposals, ROSTER_PATH, reviewMonth, reviewRoster } from "./roster-review.ts";
import { AidlcWorkspace } from "./workspace.ts";

/** Keeps the workflow summary well below GitHub's 1 MiB limit. */
const SUMMARY_TABLE = 60_000;

const HELP = `Usage: node src/roster-cli.ts [options]

Compares the people whose commits were merged during a month with .aidlc-usage/team.json.
Writes summary.md and, with --open-pr, opens or updates a pull request with the roster changes.

Options:
  --repo <path>      Repository to review, with its default branch checked out (default: current directory)
  --month <YYYY-MM>  Completed month to review, in UTC (default: last month)
  --out <dir>        Output directory (default: ./aidlc-roster-review); must be outside <repo>/aidlc
  --open-pr          Use the GitHub API to resolve logins and propose the changes. Needs GITHUB_TOKEN
                     and GITHUB_REPOSITORY. Without it, nothing leaves the machine.
  -h, --help         Show this help
`;

export interface RosterCliOptions {
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  now?: Date;
}

export async function main(argv: string[], options: RosterCliOptions = {}): Promise<number> {
  const { env = process.env, now = new Date() } = options;
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: "string", default: "." },
      month: { type: "string" },
      out: { type: "string", default: "aidlc-roster-review" },
      "open-pr": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    strict: true,
  });
  if (values.help) {
    process.stdout.write(HELP);
    return 0;
  }

  const month = reviewMonth(values.month, now);
  const workspace = AidlcWorkspace.open(values.repo);
  const out = resolve(values.out);
  if (workspace.isInsideAidlcData(out)) throw new Error("--out must not be inside the repository's aidlc/ directory.");
  const history = readMergedCommits(workspace.root, month.from, month.to, now);

  if (!values["open-pr"]) {
    const document = workspace.readDefaultRoster();
    const roster = document === undefined ? null : parseRoster(document, ROSTER_PATH);
    const review = await reviewRoster(roster, history, month, null);
    const source = { repository: env.GITHUB_REPOSITORY || null, branch: history.branch, commit: history.head };
    const status = hasProposals(review)
      ? "Dry run: no pull request was opened, and email addresses weren't looked up on GitHub."
      : "No roster changes to propose.";
    writeReportFiles(out, { "summary.md": renderReview(review, source, { status, tableSize: SUMMARY_TABLE }) });
    process.stdout.write(`Wrote the ${month.month} roster review to ${out}\n`);
    return 0;
  }

  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repository, GITHUB_API_URL: apiUrl } = env;
  if (!token || !repository) throw new Error("--open-pr needs GITHUB_TOKEN and GITHUB_REPOSITORY.");
  const github = new GitHub({ repository, token, apiUrl: apiUrl || undefined, fetch: options.fetch });
  const branch = await github.defaultBranch();
  if (!(await github.contains(branch, history.head))) {
    throw new Error(`The checked-out commit isn't on ${branch}. Check out the default branch.`);
  }
  const { file, roster } = await readApprovedRoster(github, history.head);
  const review = await reviewRoster(roster, history, month, (sha) => github.account(sha));
  const source: ReviewSource = { repository, branch, commit: history.head };
  const write = (result: PublishResult) =>
    writeReportFiles(out, {
      "summary.md": renderReview(review, source, { ...result, tableSize: SUMMARY_TABLE }),
      "pull-request-url": result.url ?? "",
    });
  try {
    const result = await publishReview(github, review, source, file);
    write(result);
    process.stdout.write(`${result.status}\n`);
  } catch (error) {
    const status = "**The pull request could not be opened or updated.** See the job log.";
    write({ url: null, status, removed: [], unplaced: [] });
    throw error;
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
