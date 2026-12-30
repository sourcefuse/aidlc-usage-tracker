// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

/**
 * Read-only git queries. git is invoked without a shell, with fixed arguments, a literal
 * pathspec limited to `aidlc/spaces`, no pager, no external diff or textconv drivers,
 * no optional locks and a timeout, so repository contents cannot inject options or commands.
 */
import { execFileSync } from "node:child_process";
import { isBot, normaliseIdentity } from "./identity.ts";
import type { Identity } from "./types.ts";

const SAFE_CONFIG = [
  "-c",
  "core.quotePath=false",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.pager=cat",
  "--no-pager",
  "--literal-pathspecs",
];

function git(repo: string, args: string[]): string | null {
  try {
    return execFileSync("git", ["-C", repo, ...SAFE_CONFIG, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 256 * 1024 * 1024,
      timeout: 120_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat" },
    });
  } catch {
    return null;
  }
}

export interface GitInfo {
  /** Repository-relative path -> distinct human authors of non-merge commits touching it. */
  authors: Map<string, Identity[]> | null;
  /** Repository-relative path -> ISO time of the last non-merge commit that changed it. */
  changedAt: Map<string, string>;
  ref: string | null;
  commit: string | null;
  shallow: boolean;
}

export function readGitInfo(repo: string): GitInfo {
  return {
    ...readFileHistory(repo),
    ref: git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim() || null,
    commit: git(repo, ["rev-parse", "HEAD"])?.trim() || null,
    shallow: git(repo, ["rev-parse", "--is-shallow-repository"])?.trim() === "true",
  };
}

/**
 * `--no-merges` skips merge commits, whose author is whoever merged the PR; squash merges
 * keep the PR author. Bot authors are ignored, but their commits still date a file.
 */
function readFileHistory(repo: string): Pick<GitInfo, "authors" | "changedAt"> {
  const out = git(repo, [
    "log",
    "--no-merges",
    "--no-ext-diff",
    "--no-textconv",
    "--format=%x00%cI%x09%ae%x09%an",
    "--name-only",
    "--",
    "aidlc/spaces",
  ]);
  const changedAt = new Map<string, string>();
  if (out === null) return { authors: null, changedAt };
  const authors = new Map<string, Map<string, Identity>>();
  let current: Identity | null = null;
  let committedAt = "";
  for (const line of out.split("\n")) {
    if (line.startsWith("\0")) {
      const [date = "", email = "", name = ""] = line.slice(1).split("\t");
      const time = Date.parse(date);
      committedAt = Number.isNaN(time) ? "" : new Date(time).toISOString();
      current = isBot(email, name) ? null : normaliseIdentity(email, name);
    } else if (line) {
      if (committedAt > (changedAt.get(line) ?? "")) changedAt.set(line, committedAt);
      if (!current) continue;
      const byKey = authors.get(line) ?? new Map<string, Identity>();
      byKey.set(current.key, current);
      authors.set(line, byKey);
    }
  }
  return { authors: new Map([...authors].map(([path, byKey]) => [path, [...byKey.values()]])), changedAt };
}
