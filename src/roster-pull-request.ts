// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

/**
 * Opens or updates the roster pull request through the GitHub REST API. This is the only module
 * that uses the network, and the roster file on the review branch is the only file it writes.
 *
 * There is one branch and at most one open pull request. Reviewers edit the roster on that
 * branch, so each run starts from the branch's current content and only ever adds to it.
 */
import { type ReviewSource, renderReview } from "./roster-markdown.ts";
import {
  type Account,
  hasProposals,
  type ProposedRoster,
  parseRosterText,
  proposeRoster,
  ROSTER_PATH,
  type RosterReview,
} from "./roster-review.ts";

const REVIEW_BRANCH = "aidlc-usage/roster-review";
const TITLE = "chore: review the AI-DLC team roster";
/** GitHub rejects longer pull request descriptions. */
const MAX_BODY = 65_536;
const MAX_TABLE = 14_000;

const INSTRUCTIONS = `Commits merged into this repository suggest the roster changes in this pull request. They are evidence, not a decision, so please check each one before merging. Edit \`${ROSTER_PATH}\` on this branch to:

- set \`eligible_for_adoption\` to \`true\` for everyone expected to use AI-DLC;
- correct \`from\` to the day the person joined the project, and add a \`role\` if you want one;
- if someone is listed twice, move the addresses and \`github\` login to one entry and delete the other;
- delete anyone who shouldn't be on the roster. To stop someone being proposed each month they commit, keep them with \`eligible_for_adoption: false\`.

Later runs only add to the roster. They keep your edits to it and don't bring back what you delete here. Running a month again rewrites that month's section below, so put notes above it or in a comment. Keep the hidden comments in this description, because they record what was already proposed.`;

export interface GitHubOptions {
  repository: string;
  token: string;
  apiUrl?: string;
  fetch?: typeof fetch;
}

interface RosterFile {
  text: string;
  /** Blob to replace. GitHub rejects the update if the file has changed since it was read. */
  sha: string;
}

interface PullRequest {
  number: number;
  state: string;
  body: string | null;
  html_url: string;
  head: { repo: { full_name: string } | null };
}

export class GitHub {
  readonly repository: string;
  private readonly token: string;
  private readonly root: string;
  private readonly fetch: typeof fetch;

  constructor(options: GitHubOptions) {
    if (!/^[\w.-]+\/[\w.-]+$/.test(options.repository)) throw new Error(`Invalid repository: ${options.repository}`);
    this.repository = options.repository;
    this.token = options.token;
    this.root = `${options.apiUrl ?? "https://api.github.com"}/repos/${options.repository}`;
    this.fetch = options.fetch ?? fetch;
  }

  async defaultBranch(): Promise<string> {
    return (await this.request<{ default_branch: string }>("GET", "")).default_branch;
  }

  /** Whether `branch` contains `commit`. */
  async contains(branch: string, commit: string): Promise<boolean> {
    const path = `/compare/${encodeURIComponent(branch)}...${commit}?per_page=1`;
    const { status } = await this.request<{ status: string }>("GET", path);
    return status === "identical" || status === "behind";
  }

  /** The account GitHub links to the commit's author, or null when there is none. */
  async account(sha: string): Promise<Account | null> {
    const { author } = await this.request<{ author: { login?: string; type?: string } | null }>(
      "GET",
      `/commits/${sha}`,
    );
    return author?.login ? { login: author.login, bot: author.type === "Bot" } : null;
  }

  async readRoster(ref: string): Promise<RosterFile | null> {
    const path = `/contents/${ROSTER_PATH}?ref=${encodeURIComponent(ref)}`;
    const file = await this.request<{ type: string; encoding: string; content: string; sha: string } | null>(
      "GET",
      path,
      {
        missing: null,
      },
    );
    if (file === null) return null;
    if (file.type !== "file" || file.encoding !== "base64") throw new Error(`${ROSTER_PATH} is not a readable file.`);
    return { text: Buffer.from(file.content, "base64").toString("utf8"), sha: file.sha };
  }

  async writeRoster(text: string, replaces: RosterFile | null, message: string): Promise<void> {
    await this.request("PUT", `/contents/${ROSTER_PATH}`, {
      body: {
        message,
        content: Buffer.from(text, "utf8").toString("base64"),
        branch: REVIEW_BRANCH,
        ...(replaces ? { sha: replaces.sha } : {}),
      },
      hint: { 409: "The roster changed while the review was running. Run the workflow again." },
    });
  }

  /** Points the review branch at `commit`. Call it only when no pull request is open for the branch. */
  async resetReviewBranch(commit: string): Promise<void> {
    const created = await this.request("POST", "/git/refs", {
      body: { ref: `refs/heads/${REVIEW_BRANCH}`, sha: commit },
      exists: null,
    });
    // Left over from an earlier review that was merged, declined or interrupted.
    if (created === null) {
      await this.request("PATCH", `/git/refs/heads/${REVIEW_BRANCH}`, { body: { sha: commit, force: true } });
    }
  }

  /** Every pull request ever opened from the review branch, newest first. */
  async reviewPullRequests(): Promise<PullRequest[]> {
    const head = encodeURIComponent(`${this.repository.split("/")[0]}:${REVIEW_BRANCH}`);
    const path = `/pulls?state=all&sort=created&direction=desc&per_page=100&head=${head}`;
    const pulls = await this.request<PullRequest[]>("GET", path);
    return pulls.filter((p) => p.head.repo?.full_name.toLowerCase() === this.repository.toLowerCase());
  }

  async openPullRequest(base: string, body: string): Promise<PullRequest> {
    return this.request<PullRequest>("POST", "/pulls", {
      body: { title: TITLE, head: REVIEW_BRANCH, base, body },
      hint: {
        403: 'Check the job has "pull-requests: write", and that Settings > Actions > General allows GitHub Actions to create pull requests.',
      },
    });
  }

  async describePullRequest(number: number, body: string): Promise<void> {
    await this.request("PATCH", `/pulls/${number}`, { body: { body } });
  }

  /** `missing` and `exists` are returned for a 404 and for an "already exists" error, instead of failing. */
  private async request<T>(
    method: string,
    path: string,
    options: { body?: unknown; missing?: T; exists?: T; hint?: Record<number, string> } = {},
  ): Promise<T> {
    const response = await this.fetch(`${this.root}${path}`, {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${this.token}`,
        "user-agent": "aidlc-usage-tracker",
        "x-github-api-version": "2022-11-28",
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: AbortSignal.timeout(30_000),
    }).catch((error: Error) => {
      // fetch reports only "fetch failed"; the reason is in its cause.
      const reason = error.cause instanceof Error ? error.cause.message : error.message;
      throw new Error(`GitHub ${method} ${path.split("?")[0] || "/"} failed: ${reason}`);
    });
    if (response.ok) return (await response.json()) as T;
    const { message = response.statusText } = (await response.json().catch(() => ({}))) as { message?: string };
    if (response.status === 404 && options.missing !== undefined) return options.missing;
    if (response.status === 422 && options.exists !== undefined && /already exists/i.test(message))
      return options.exists;
    const hint = options.hint?.[response.status];
    throw new Error(
      `GitHub ${method} ${path.split("?")[0] || "/"} failed (${response.status}): ${message}${hint ? ` ${hint}` : ""}`,
    );
  }
}

export interface PublishResult {
  /** The open roster pull request, if there is one. */
  url: string | null;
  /** What happened, as a Markdown sentence. */
  status: string;
  removed: string[];
  unplaced: string[];
}

export async function publishReview(
  github: GitHub,
  review: RosterReview,
  source: ReviewSource,
  approved: RosterFile | null,
): Promise<PublishResult> {
  const pulls = await github.reviewPullRequests();
  const open = pulls.find((p) => p.state === "open");
  const link = (p: PullRequest) => `[#${p.number}](${p.html_url})`;
  if (!hasProposals(review)) {
    const pending = open ? ` ${link(open)} from an earlier review is still open.` : "";
    return {
      url: open?.html_url ?? null,
      status: `No roster changes to propose.${pending}`,
      removed: [],
      unplaced: [],
    };
  }

  // A reviewer's decision holds for as long as the pull request is open, and for the months it covered.
  const decided = new Set([
    ...readSections(open?.body).flatMap((s) => s.keys),
    ...pulls
      .filter((p) => p !== open)
      .flatMap((p) => readSections(p.body).filter((s) => s.month === review.month.month))
      .flatMap((s) => s.keys),
  ]);
  const file = open ? await github.readRoster(REVIEW_BRANCH) : approved;
  let proposed: ProposedRoster;
  try {
    proposed = proposeRoster(file?.text ?? null, review, decided);
  } catch (error) {
    throw new Error(`Fix the roster on ${open ? REVIEW_BRANCH : source.branch} first. ${(error as Error).message}`);
  }
  const { text, changed, removed, unplaced } = proposed;
  if (!open && !changed) {
    const status =
      unplaced.length > 0
        ? "No pull request was opened."
        : "Reviewers have already declined these changes for this month.";
    return { url: null, status, removed, unplaced };
  }

  if (!open) await github.resetReviewBranch(source.commit);
  if (changed) await github.writeRoster(text, file, `chore: propose roster changes for ${review.month.month}`);
  const body = describeReview(open?.body ?? INSTRUCTIONS, review, source, proposed);
  if (!open) {
    const created = await github.openPullRequest(source.branch, body);
    return { url: created.html_url, status: `Opened ${link(created)} for review.`, removed, unplaced };
  }
  if (body !== open.body) await github.describePullRequest(open.number, body);
  let status = `${link(open)} already has these changes.`;
  if (changed) status = `Added to ${link(open)}, which is open for review.`;
  else if (unplaced.length + removed.length > 0) status = `${link(open)} is open for review. Nothing was added to it.`;
  return { url: open.html_url, status, removed, unplaced };
}

export async function readApprovedRoster(github: GitHub, commit: string) {
  const file = await github.readRoster(commit);
  return { file, roster: file === null ? null : parseRosterText(file.text) };
}

/**
 * The description has one section per month, between hidden markers. A run replaces only the
 * section for its own month. The markers also record what was proposed, to tell what a
 * reviewer has since removed from the roster.
 */
const SECTION =
  /<!-- aidlc-roster-review (\d{4}-\d{2}) ([^>]*) -->(?:(?!<!-- aidlc-roster-review )[\s\S])*?<!-- \/aidlc-roster-review \1 -->/g;

function readSections(body: string | null | undefined): { month: string; keys: string[] }[] {
  return [...(body ?? "").matchAll(SECTION)].map(([, month, json]) => {
    try {
      const keys: unknown = JSON.parse(json);
      return { month, keys: Array.isArray(keys) ? keys.filter((k): k is string => typeof k === "string") : [] };
    } catch {
      return { month, keys: [] };
    }
  });
}

function describeReview(
  existing: string,
  review: RosterReview,
  source: ReviewSource,
  { keys, removed, unplaced }: ProposedRoster,
): string {
  const body = existing.replaceAll("\r\n", "\n");
  const { month } = review.month;
  // `>` is escaped so that an address can't close the comment.
  const record = JSON.stringify(keys).replaceAll(">", "\\u003e");
  const start = `<!-- aidlc-roster-review ${month} ${record} -->\n`;
  const end = `<!-- /aidlc-roster-review ${month} -->`;
  const previous = [...body.matchAll(SECTION)].find((m) => m[1] === month);
  const before = previous ? body.slice(0, previous.index) : `${body.trimEnd()}\n\n`;
  const after = previous ? body.slice(previous.index + previous[0].length) : "\n";

  const fixed = `${before}${start}${renderReview(review, source, { removed, unplaced, tableSize: 0 })}${end}${after}`;
  const tableSize = Math.min(MAX_TABLE, Math.floor((MAX_BODY - fixed.length) / 4));
  return `${before}${start}${renderReview(review, source, { removed, unplaced, tableSize })}${end}${after}`;
}
