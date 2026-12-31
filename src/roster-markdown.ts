// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

/** Renders a roster review as Markdown, for the pull request and the workflow summary. */
import { ROSTER_PATH, type RosterReview } from "./roster-review.ts";

export interface ReviewSource {
  /** `owner/name`, or null outside GitHub. */
  repository: string | null;
  branch: string;
  commit: string;
}

export interface RenderOptions {
  /** What happened to the proposals, as a Markdown sentence. */
  status?: string;
  /** People whose proposal a reviewer removed, and whose proposal needs a manual check. */
  removed?: string[];
  unplaced?: string[];
  /** Upper bound on the characters used by each table. */
  tableSize: number;
}

export function renderReview(review: RosterReview, source: ReviewSource, options: RenderOptions): string {
  const { month, contributors, returning, emails, quiet } = review;
  const lastDay = new Date(month.to.getTime() - 1).toISOString().slice(0, 10);
  const where = source.repository ? `${code(source.branch)} in ${code(source.repository)}` : code(source.branch);
  const table = (header: string[], rows: string[][]) => renderTable(header, rows, options.tableSize);
  const parts = [
    `## Roster review for ${month.month}`,
    `Compares ${code(ROSTER_PATH)} with the commits merged into ${where} from ${month.from.toISOString().slice(0, 10)} to ${lastDay} (UTC), as of ${code(source.commit.slice(0, 12))}. Commits reviewed: ${review.commits}, without merge commits and bots. Commit dates show when work was authored, which can be before the month it was merged.`,
  ];
  if (options.status) parts.push(options.status);

  if (contributors.length > 0) {
    parts.push(
      `### Confirm eligibility and start date (${contributors.length})`,
      "These contributors aren't on the approved roster. Each is proposed as `eligible_for_adoption: false`, starting on the day of their first commit, unless they were already in the pull request or a reviewer removed them. **Anyone left as `false` isn't counted in the adoption figures.**",
      table(
        ["Contributor", "GitHub", "Emails", "First commit", "Latest commit", "Commits"],
        contributors.map((c) => [
          code(c.name),
          c.github ? code(c.github) : "Unknown",
          c.emails.map(code).join(" ") || "None needed",
          c.first,
          c.latest,
          String(c.commits),
        ]),
      ),
    );
  }
  if (returning.length > 0) {
    parts.push(
      `### Confirm returning members (${returning.length})`,
      "These roster members committed when no membership was recorded for them. Each is proposed with a new interval, also as `eligible_for_adoption: false`, unless one was already in the pull request or a reviewer removed it. Their earlier intervals are unchanged.",
      table(
        ["Member", "Last membership ended", "First commit since", "Latest commit", "Commits"],
        returning.map((r) => [code(r.name), r.ended ?? "None recorded", r.first, r.latest, String(r.commits)]),
      ),
    );
  }
  if (emails.length > 0) {
    parts.push(
      `### Confirm new email addresses (${emails.length})`,
      "These addresses belong to the GitHub accounts of roster members, but the roster doesn't list them. Until it does, the usage report shows this work as `unmatched`.",
      table(
        ["Member", "Email"],
        emails.map((e) => [code(e.name), code(e.author.email)]),
      ),
    );
  }
  if (quiet.length > 0) {
    parts.push(
      `### Roster members with no commits (${quiet.length})`,
      "For information only: nothing is proposed for them, because a quiet month doesn't mean someone left. If someone did leave, set `until` on their current interval.",
      table(
        ["Member", "Last commit before this month"],
        quiet.map((q) => [code(q.name), q.last_commit ?? "None found"]),
      ),
    );
  }
  if (options.unplaced?.length) {
    parts.push(
      `**Check by hand: ${options.unplaced.map(code).join(", ")}.** Their changes couldn't be added, because the roster in the pull request is older than the approved one or lists them under another entry.`,
    );
  }
  if (options.removed?.length) {
    parts.push(
      `Not proposed again, because a reviewer removed or declined them: ${options.removed.map(code).join(", ")}.`,
    );
  }
  return `${parts.join("\n\n")}\n`;
}

function renderTable(header: string[], rows: string[][], size: number): string {
  const lines = [header, header.map(() => "---"), ...rows].map((cells) => `| ${cells.join(" | ")} |`);
  let shown = 2;
  let length = 0;
  while (shown < lines.length && length + lines[shown].length <= size) length += lines[shown++].length + 1;
  const hidden = lines.length - shown;
  const more = hidden > 0 ? `\n\n…and ${hidden} more, not listed here to keep this short.` : "";
  return `${lines.slice(0, shown).join("\n")}${more}`;
}

/**
 * Untrusted text as inline code, where GitHub renders no markup, links or mentions. Characters
 * that could end the code span or the table cell become spaces, as do invisible ones.
 */
function code(value: string): string {
  const text = value
    .replace(/[`|\\\p{C}\s]+/gu, " ")
    .trim()
    .slice(0, 100);
  return `\`${text || "?"}\``;
}
