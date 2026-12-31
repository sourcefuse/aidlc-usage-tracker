// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

/** Reads who authored the work merged into the checked-out branch during a period, for the roster review. */
import { git } from "./git.ts";
import { isBot, normaliseIdentity } from "./identity.ts";
import type { Identity } from "./types.ts";

export interface Commit {
  sha: string;
  author: Identity;
  /** UTC day the work was authored. It can be earlier than the day it was merged. */
  day: string;
}

export interface MergedCommits {
  /** The checked-out commit and branch. */
  head: string;
  branch: string;
  /** Commits merged during the period, newest first. */
  merged: Commit[];
  /** Commits merged before the period, newest first. Read only when called. */
  earlier: () => Commit[];
}

/**
 * Selects commits by when they reached the branch, not by their own date: a commit made in
 * November and merged in December belongs to December. `from` is inclusive, `to` exclusive.
 */
export function readMergedCommits(repo: string, from: Date, to: Date, now: Date = new Date()): MergedCommits {
  const mainline = git(repo, ["log", "--first-parent", "--format=%H %ct"]);
  if (!mainline) throw new Error("Not a git repository with commits, or git is unavailable.");
  if (git(repo, ["rev-parse", "--is-shallow-repository"])?.trim() !== "false") {
    throw new Error("The roster review needs the full history. Check out with fetch-depth: 0.");
  }
  const mainlineCommits = mainline.trim().split("\n");
  let start: string | null = null;
  let end: string | null = null;
  let landed = 0;
  for (const line of mainlineCommits.toReversed()) {
    const [sha, seconds] = line.split(" ");
    const committed = Number(seconds) * 1000;
    // Nothing lands before its parent. Without this, a directly pushed commit with an old date would
    // hide the newer work beneath it. Dates in the future come from a wrong clock and are ignored.
    if (committed <= now.getTime()) landed = Math.max(landed, committed);
    if (landed < from.getTime()) start = sha;
    if (landed < to.getTime()) end = sha;
  }
  return {
    head: mainlineCommits[0].split(" ")[0],
    branch: git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() || "HEAD",
    merged: end === null || end === start ? [] : readCommits(repo, start === null ? end : `${start}..${end}`, to),
    earlier: () => (start === null ? [] : readCommits(repo, start, from)),
  };
}

/** Non-merge commits by people. As in the usage report, a merge commit's author only merged the work. */
function readCommits(repo: string, range: string, before: Date): Commit[] {
  const out = git(repo, ["log", "--no-merges", "--format=%H%x09%at%x09%ct%x09%ae%x09%an", range, "--"]);
  if (out === null) throw new Error("Could not read the commit history.");
  const commits: Commit[] = [];
  for (const line of out.split("\n")) {
    if (!line) continue;
    const [sha, authored, committed, email = "", ...name] = line.split("\t");
    const author = normaliseIdentity(email, name.join(" "));
    // Without an email there is nothing a roster entry could match.
    if (!author.email || isBot(email, author.name)) continue;
    const time = (Number(authored) || Number(committed)) * 1000;
    commits.push({ sha, author, day: utcDay(Math.min(time, before.getTime() - 1)) });
  }
  return commits;
}

function utcDay(time: number): string {
  return new Date(time).toISOString().slice(0, 10);
}
