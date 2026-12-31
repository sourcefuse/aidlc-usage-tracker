// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";
import { main } from "../src/roster-cli.ts";
import { DEV_A, DEV_B, type Person, TestRepo } from "./helpers.ts";

const BRANCH = "aidlc-usage/roster-review";
const ROSTER = ".aidlc-usage/team.json";
const DEV_C: Person = { name: "Dev C", email: "dev.c@example.com" };
const DEV_D: Person = { name: "Dev D", email: "dev.d@example.com" };

interface Pull {
  number: number;
  state: string;
  title: string;
  base: string;
  body: string;
  html_url: string;
  head: { repo: { full_name: string } | null };
}

/** The parts of the GitHub REST API the review uses, over in-memory state. */
class FakeGitHub {
  readonly repo: TestRepo;
  readonly pulls: Pull[] = [];
  readonly accounts: Record<string, { login: string; type: string }> = {};
  /** Roster content by branch. Absent means the branch doesn't exist; null means it has no roster. */
  readonly branches = new Map<string, string | null>([["main", null]]);
  readonly writes: string[] = [];
  private readonly emails = new Map<string, string>();
  /** Errors to return, by `METHOD /path`. */
  readonly failures: Record<string, [number, string]> = {};
  /** How the checked-out commit compares with main. */
  compared = "identical";
  beforeWrite = () => {};

  constructor(repo: TestRepo) {
    this.repo = repo;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const prefix = "/repos/acme/app";
    assert.equal(url.origin, "https://api.github.test");
    assert.ok(url.pathname.startsWith(prefix));
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer t0ken");
    const path = url.pathname.slice(prefix.length);
    const failure = this.failures[`${method} ${path}`];
    const [status, body] = failure
      ? [failure[0], { message: failure[1] }]
      : this.handle(method, path, url.searchParams, init?.body ? JSON.parse(String(init.body)) : {});
    if (method !== "GET") this.writes.push(`${method} ${path}`);
    return Response.json(body, { status });
  };

  private handle(
    method: string,
    path: string,
    query: URLSearchParams,
    body: Record<string, string>,
  ): [number, unknown] {
    const file = `/contents/${ROSTER}`;
    if (method === "GET" && path.startsWith("/commits/")) {
      const sha = path.slice("/commits/".length);
      if (!this.emails.has(sha)) {
        const log = this.repo.git(["log", "--format=%H %ae"]).trim().split("\n");
        for (const line of log) this.emails.set(line.slice(0, 40), line.slice(41));
      }
      return [200, { author: this.accounts[this.emails.get(sha) as string] ?? null }];
    }
    const head = this.repo.git(["rev-parse", "HEAD"]).trim();
    if (method === "GET" && path === "") return [200, { default_branch: "main" }];
    if (method === "GET" && path === `/compare/main...${head}`) return [200, { status: this.compared }];
    if (method === "GET" && path === file) {
      const ref = query.get("ref") as string;
      const text = this.branches.get(ref === head ? "main" : ref) ?? null;
      if (text === null) return [404, { message: "Not Found" }];
      // GitHub wraps base64 content at 60 characters.
      const content = Buffer.from(text).toString("base64").replace(/.{60}/g, "$&\n");
      return [200, { type: "file", encoding: "base64", content, sha: blob(text) }];
    }
    if (method === "PUT" && path === file) {
      this.beforeWrite();
      const current = this.branches.get(body.branch);
      if (current === undefined) return [404, { message: "Branch not found" }];
      if (current !== null && body.sha === undefined) return [422, { message: '"sha" wasn\'t supplied.' }];
      if (current !== null && body.sha !== blob(current)) return [409, { message: "does not match" }];
      this.branches.set(body.branch, Buffer.from(body.content, "base64").toString());
      return [200, {}];
    }
    if (method === "POST" && path === "/git/refs") {
      const branch = body.ref.replace("refs/heads/", "");
      if (this.branches.has(branch)) return [422, { message: "Reference already exists" }];
      return this.point(branch, body.sha, head);
    }
    if (method === "PATCH" && path === `/git/refs/heads/${BRANCH}`) {
      if (!body.force) return [422, { message: "Update is not a fast forward" }];
      return this.point(BRANCH, body.sha, head);
    }
    if (method === "GET" && path === "/pulls") {
      assert.equal(query.get("head"), `acme:${BRANCH}`);
      assert.equal(query.get("state"), "all");
      return [200, this.pulls.toReversed()];
    }
    if (method === "POST" && path === "/pulls") {
      if (this.open()) return [422, { message: "A pull request already exists" }];
      assert.ok(body.body.length <= 65_536, "GitHub rejects longer descriptions");
      const number = this.pulls.length + 1;
      const pull = { number, state: "open", title: body.title, base: body.base, body: body.body };
      const created = {
        ...pull,
        html_url: `https://github.test/acme/app/pull/${number}`,
        head: { repo: { full_name: "Acme/App" } },
      };
      this.pulls.push(created);
      return [201, created];
    }
    const pull = this.pulls.find((p) => method === "PATCH" && path === `/pulls/${p.number}`);
    if (pull) {
      assert.ok(body.body.length <= 65_536, "GitHub rejects longer descriptions");
      pull.body = body.body;
      return [200, pull];
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  }

  private point(branch: string, sha: string, head: string): [number, unknown] {
    assert.equal(sha, head);
    this.branches.set(branch, this.branches.get("main") ?? null);
    return [201, {}];
  }

  open(): Pull | undefined {
    return this.pulls.find((p) => p.state === "open");
  }

  members(): { name: string; emails?: string[]; memberships?: { eligible_for_adoption: boolean; from: string }[] }[] {
    return JSON.parse(this.branches.get(BRANCH) as string).members;
  }

  edit(change: (text: string) => string): void {
    this.branches.set(BRANCH, change(this.branches.get(BRANCH) as string));
  }

  close(merge: boolean): void {
    const pull = this.open() as Pull;
    pull.state = "closed";
    if (merge) this.branches.set("main", this.branches.get(BRANCH) as string);
  }
}

const blob = (text: string) => `blob-${Buffer.from(text).toString("base64url")}`;
const interval = (from: string, until?: string) => ({ eligible_for_adoption: true, from, ...(until ? { until } : {}) });
const roster = (...people: Person[]) =>
  `${JSON.stringify(
    {
      members: people.map((p) => ({
        name: p.name,
        emails: [p.email],
        memberships: [interval("2026-01-01")],
      })),
    },
    null,
    2,
  )}\n`;

describe("roster pull request", () => {
  let repo: TestRepo;
  let github: FakeGitHub;

  const commit = (author: Person, date: string) =>
    repo.git(["commit", "-q", "--allow-empty", "-m", "work"], author, author, date);
  const run = async (month = "2026-11") => {
    const out = mkdtempSync(join(tmpdir(), "aidlc-roster-pr-"));
    const env = { GITHUB_TOKEN: "t0ken", GITHUB_REPOSITORY: "acme/app", GITHUB_API_URL: "https://api.github.test" };
    const write = process.stdout.write;
    process.stdout.write = () => true;
    let error: Error | null = null;
    try {
      await main(["--repo", repo.dir, "--month", month, "--out", out, "--open-pr"], {
        env,
        fetch: github.fetch,
        now: new Date("2027-01-01T03:00:00Z"),
      });
    } catch (e) {
      error = e as Error;
    } finally {
      process.stdout.write = write;
    }
    const read = (file: string) => {
      try {
        return readFileSync(join(out, file), "utf8");
      } catch {
        return null;
      }
    };
    return { error, summary: read("summary.md") ?? "", url: read("pull-request-url") };
  };

  const names = () => github.members().map((m) => m.name);

  beforeEach(() => {
    repo = new TestRepo();
    github = new FakeGitHub(repo);
    github.branches.set("main", roster(DEV_A, DEV_B));
    commit(DEV_A, "2026-11-03T00:00:00Z");
    commit(DEV_C, "2026-11-05T00:00:00Z");
  });

  it("opens one pull request with the proposals and the quiet members", async () => {
    const { error, summary, url } = await run();
    assert.equal(error, null);
    assert.deepEqual(github.writes, ["POST /git/refs", `PUT /contents/${ROSTER}`, "POST /pulls"]);
    const pull = github.open() as Pull;
    assert.deepEqual([pull.title, pull.base], ["chore: review the AI-DLC team roster", "main"]);
    assert.match(pull.body, /Confirm eligibility and start date \(1\)[\s\S]*`Dev C`/);
    assert.match(pull.body, /no commits \(1\)[\s\S]*`Dev B`/);
    assert.match(pull.body, /`main` in `acme\/app` from 2026-11-01 to 2026-11-30/);
    assert.deepEqual(github.members().at(-1), {
      name: "Dev C",
      emails: [DEV_C.email],
      memberships: [{ eligible_for_adoption: false, from: "2026-11-05" }],
    });
    assert.equal(github.branches.get("main"), roster(DEV_A, DEV_B));
    assert.equal(url, pull.html_url);
    assert.match(summary, /Opened \[#1\]/);
  });

  it("writes nothing on a rerun, and keeps the reviewer's roster edits and description", async () => {
    await run();
    github.edit((text) => text.replace("false", "true").replace("2026-11-05", "2026-10-26"));
    const pull = github.open() as Pull;
    // GitHub's editor saves descriptions with CRLF line endings.
    pull.body = `Checked with the team.\n\n${pull.body}\nThanks!\n`.replaceAll("\n", "\r\n");
    const [edited, body] = [github.branches.get(BRANCH), pull.body.replaceAll("\r\n", "\n")];
    github.writes.length = 0;
    const { summary } = await run();
    assert.equal(github.pulls.length, 1);
    assert.equal(github.branches.get(BRANCH), edited);
    assert.equal(pull.body.replaceAll("\r\n", "\n"), body);
    assert.ok(!github.writes.some((w) => w.startsWith("PUT") || w.startsWith("POST")));
    assert.match(summary, /already has these changes/);
  });

  it("does not bring back someone a reviewer removed from the open pull request", async () => {
    await run();
    github.edit(() => roster(DEV_A, DEV_B));
    const { summary } = await run();
    assert.equal(github.branches.get(BRANCH), roster(DEV_A, DEV_B));
    assert.match(summary, /#1\]\S* is open for review\. Nothing was added[\s\S]*Not proposed again[^\n]*`Dev C`/);
    commit(DEV_C, "2026-12-05T00:00:00Z");
    commit(DEV_D, "2026-12-06T00:00:00Z");
    await run("2026-12");
    assert.deepEqual(names(), ["Dev A", "Dev B", "Dev D"]);
  });

  it("adds a later month to the pull request that is still open", async () => {
    await run();
    commit(DEV_D, "2026-12-06T00:00:00Z");
    const { summary } = await run("2026-12");
    assert.match(summary, /Added to \[#1\]/);
    assert.equal(github.pulls.length, 1);
    assert.deepEqual(names(), ["Dev A", "Dev B", "Dev C", "Dev D"]);
    const months = () => [...(github.open() as Pull).body.matchAll(/## Roster review for (\S+)/g)].map((m) => m[1]);
    assert.deepEqual(months(), ["2026-11", "2026-12"]);
    await run();
    assert.deepEqual(months(), ["2026-11", "2026-12"]);
  });

  it("leaves only a summary when there is nothing to propose", async () => {
    github.branches.set("main", roster(DEV_A, DEV_B, DEV_C));
    const { summary, url } = await run();
    assert.deepEqual(github.writes, []);
    assert.equal(url, "");
    assert.match(summary, /No roster changes to propose\.\n/);
    assert.match(summary, /no commits \(1\)[\s\S]*`Dev B`/);
  });

  it("respects a declined review for its month, and starts afresh for the next", async () => {
    await run();
    github.close(false);
    github.writes.length = 0;
    const { summary, url } = await run();
    assert.deepEqual([github.writes, url], [[], ""]);
    assert.match(summary, /already declined/);
    commit(DEV_C, "2026-12-05T00:00:00Z");
    await run("2026-12");
    assert.deepEqual([github.pulls.length, github.open()?.number], [2, 2]);
    assert.ok(github.writes.includes(`PATCH /git/refs/heads/${BRANCH}`));
    assert.equal(github.members().at(-1)?.memberships?.[0].from, "2026-12-05");
  });

  it("proposes nothing more once the pull request is merged", async () => {
    await run();
    github.close(true);
    github.writes.length = 0;
    await run();
    assert.deepEqual(github.writes, []);
  });

  it("resolves GitHub accounts, and creates the roster when there is none", async () => {
    github.branches.set("main", null);
    github.accounts[DEV_A.email] = { login: "ci-app[bot]", type: "Bot" };
    github.accounts[DEV_C.email] = { login: "Dev-C", type: "User" };
    await run();
    assert.deepEqual(github.members(), [
      {
        name: "Dev C",
        github: "Dev-C",
        emails: [DEV_C.email],
        memberships: [{ eligible_for_adoption: false, from: "2026-11-05" }],
      },
    ]);
  });

  it("stops without overwriting when a reviewer saves an edit during the run", async () => {
    await run();
    commit(DEV_D, "2026-12-06T00:00:00Z");
    github.beforeWrite = () => github.edit((text) => text.replace("false", "true"));
    const { error, summary } = await run("2026-12");
    assert.match(String(error), /changed while the review was running/);
    assert.equal(github.members().at(-1)?.memberships?.[0].eligible_for_adoption, true);
    assert.match(summary, /could not be opened or updated/);
    github.beforeWrite = () => {};
    assert.equal((await run("2026-12")).error, null);
    assert.deepEqual(names(), ["Dev A", "Dev B", "Dev C", "Dev D"]);
  });

  it("explains a missing permission, still writes the summary, and recovers on the next run", async () => {
    github.failures["POST /pulls"] = [403, "GitHub Actions is not permitted to create or approve pull requests."];
    const { error, summary } = await run();
    assert.match(String(error), /not permitted[\s\S]*Settings > Actions > General/);
    assert.doesNotMatch(String(error), /t0ken/);
    assert.match(summary, /`Dev C`/);
    delete github.failures["POST /pulls"];
    assert.equal((await run()).error, null);
    assert.equal(github.pulls.length, 1);
  });

  it("asks for a fix instead of touching a roster that a reviewer left invalid", async () => {
    await run();
    github.edit((text) => text.replace("false", '"maybe"'));
    const before = github.branches.get(BRANCH);
    const { error } = await run();
    assert.match(String(error), /Fix the roster on aidlc-usage\/roster-review first[\s\S]*eligible_for_adoption/);
    assert.equal(github.branches.get(BRANCH), before);
  });

  it("reviews only commits that are on the default branch", async () => {
    for (const status of ["ahead", "diverged"]) {
      github.compared = status;
      assert.match(String((await run()).error), /isn't on main/);
    }
    assert.deepEqual(github.writes, []);
    github.compared = "behind";
    assert.equal((await run()).error, null);
  });

  it("stops when the approved roster can't be read", async () => {
    github.failures[`GET /contents/${ROSTER}`] = [500, "Server Error"];
    assert.match(String((await run()).error), /\(500\): Server Error/);
    assert.deepEqual(github.writes, []);
  });

  it("describes new contributors, returning members and new addresses, each from the first commit", async () => {
    const members = [
      { name: "Dev A", github: "dev-a", memberships: [interval("2026-01-01")] },
      { name: "Dev B", emails: [DEV_B.email], memberships: [interval("2026-01-01", "2026-06-01")] },
    ];
    github.branches.set("main", JSON.stringify({ members }));
    github.accounts[DEV_A.email] = { login: "dev-a", type: "User" };
    for (const day of ["10", "20"]) for (const person of [DEV_B, DEV_C]) commit(person, `2026-11-${day}T00:00:00Z`);
    await run();
    const { body } = github.open() as Pull;
    assert.match(body, /^Commits merged into this repository suggest/);
    assert.match(body, /Confirm eligibility and start date \(1\)[\s\S]*`Dev C` .* 2026-11-05 \| 2026-11-20 \| 3 \|/);
    assert.match(
      body,
      /Confirm returning members \(1\)[\s\S]*`Dev B` \| 2026-06-01 \| 2026-11-10 \| 2026-11-20 \| 2 \|/,
    );
    assert.match(body, /Confirm new email addresses \(1\)[\s\S]*`Dev A` \| `dev.a@example.com` \|/);
    const starts = github.members().map((m) => m.memberships?.at(-1)?.from);
    assert.deepEqual(starts, ["2026-01-01", "2026-11-10", "2026-11-05"]);
  });

  it("proposes an address for a member without memberships, and nothing else", async () => {
    github.branches.set(
      "main",
      JSON.stringify({
        members: [
          { name: "Dev A", github: "dev-a" },
          { name: "Dev C", emails: [DEV_C.email] },
        ],
      }),
    );
    github.accounts[DEV_A.email] = { login: "dev-a", type: "User" };
    await run();
    assert.deepEqual(github.members()[0], { name: "Dev A", github: "dev-a", emails: [DEV_A.email] });
    assert.doesNotMatch((github.open() as Pull).body, /### Confirm (eligibility|returning)/);
  });

  it("points to a pull request that is still open in a month without changes", async () => {
    await run();
    commit(DEV_A, "2026-12-05T00:00:00Z");
    github.writes.length = 0;
    const { summary, url } = await run("2026-12");
    assert.deepEqual([github.writes, url], [[], github.open()?.html_url]);
    assert.match(summary, /No roster changes to propose\. \[#1\]\S* from an earlier review is still open/);
  });

  it("adds a new address to someone proposed in an earlier month, unless a reviewer removed it", async () => {
    const home: Person = { name: "Dev C", email: "c@home.example" };
    github.accounts[DEV_C.email] = github.accounts[home.email] = { login: "dev-c", type: "User" };
    await run();
    commit(home, "2026-12-05T00:00:00Z");
    assert.match((await run("2026-12")).summary, /Added to \[#1\]/);
    assert.deepEqual(github.members().at(-1)?.emails, [DEV_C.email, home.email]);
    github.edit((text) => text.replace(`, "${home.email}"`, ""));
    await run("2026-12");
    assert.deepEqual(github.members().at(-1)?.emails, [DEV_C.email]);
  });

  it("asks for a manual check when a proposed newcomer turns out to be a member, without holding up others", async () => {
    github.branches.set(
      "main",
      JSON.stringify({
        members: [
          { name: "Dev A", emails: [DEV_A.email] },
          { name: "Charlie", github: "dev-c" },
        ],
      }),
    );
    await run();
    github.accounts[DEV_C.email] = { login: "dev-c", type: "User" };
    commit(DEV_C, "2026-12-05T00:00:00Z");
    commit(DEV_D, "2026-12-06T00:00:00Z");
    const { error, summary } = await run("2026-12");
    assert.equal(error, null);
    assert.match(summary, /Check by hand: `Charlie`/);
    assert.deepEqual(names(), ["Dev A", "Charlie", "Dev C", "Dev D"]);
  });

  it("doesn't blame a reviewer for what an outdated branch can't take, and adds it once the branch is updated", async () => {
    await run();
    const current = JSON.parse(roster(DEV_A, DEV_B));
    current.members.push({ name: "Dev D", github: "dev-d" });
    github.branches.set("main", JSON.stringify(current));
    github.accounts[DEV_D.email] = { login: "dev-d", type: "User" };
    commit(DEV_D, "2026-12-06T00:00:00Z");
    const outdated = await run("2026-12");
    assert.match(outdated.summary, /#1\]\S* is open for review\. Nothing was added[\s\S]*Check by hand: `Dev D`/);
    assert.doesNotMatch(outdated.summary, /Not proposed again/);
    github.branches.set(BRANCH, JSON.stringify(current));
    await run("2026-12");
    assert.deepEqual(github.members().at(-1), { name: "Dev D", github: "dev-d", emails: [DEV_D.email] });
  });

  it("proposes a second return while the first is still in the open pull request", async () => {
    const member = (...memberships: object[]) =>
      JSON.stringify({ members: [{ name: "Dev C", emails: [DEV_C.email], memberships }] });
    github.branches.set("main", member(interval("2026-01-01", "2026-06-01")));
    await run();
    const [first, stay] = [interval("2026-01-01", "2026-06-01"), interval("2026-11-05", "2026-11-20")];
    github.edit(() => member(first, stay));
    commit(DEV_C, "2026-12-10T00:00:00Z");
    const { summary } = await run("2026-12");
    assert.doesNotMatch(summary, /Not proposed again/);
    const starts = () => github.members()[0].memberships?.map((m) => m.from);
    assert.deepEqual(starts(), ["2026-01-01", "2026-11-05", "2026-12-10"]);
    // Deleting the interval, rather than ending it, declines every return in this pull request.
    github.edit(() => member(first));
    await run("2026-12");
    assert.deepEqual(starts(), ["2026-01-01"]);
  });

  it("proposes a newcomer's second stay after a reviewer ended the first in the open pull request", async () => {
    await run();
    github.edit((text) => text.replace(`"from": "2026-11-05"`, `"from": "2026-11-05", "until": "2026-11-20"`));
    commit(DEV_C, "2026-12-10T00:00:00Z");
    await run("2026-12");
    assert.deepEqual(
      github
        .members()
        .at(-1)
        ?.memberships?.map((m) => m.from),
      ["2026-11-05", "2026-12-10"],
    );
  });

  it("doesn't bring back a return that a reviewer deleted, even in a later month", async () => {
    const left = JSON.stringify({
      members: [{ name: "Dev C", emails: [DEV_C.email], memberships: [interval("2026-01-01", "2026-06-01")] }],
    });
    github.branches.set("main", left);
    await run();
    github.edit(() => left);
    commit(DEV_C, "2026-12-10T00:00:00Z");
    commit(DEV_A, "2026-12-11T00:00:00Z");
    const { summary } = await run("2026-12");
    assert.match(summary, /Not proposed again[^\n]*`Dev C`/);
    assert.equal(github.members()[0].memberships?.length, 1);
  });

  it("asks for a manual check of returns that an outdated branch can't take", async () => {
    await run();
    const main = JSON.parse(roster(DEV_A, DEV_B, DEV_D));
    for (const m of main.members.slice(1)) m.memberships = [interval("2026-01-01", "2026-12-01")];
    github.branches.set("main", JSON.stringify(main));
    for (const person of [DEV_B, DEV_D]) commit(person, "2026-12-10T00:00:00Z");
    const { summary } = await run("2026-12");
    assert.match(summary, /Check by hand: `Dev B`, `Dev D`/);
    assert.doesNotMatch(summary, /Not proposed again/);
  });

  describe("when GitHub links a newcomer's address after they were proposed", () => {
    const web: Person = { name: "Dev C", email: "1+dev-c@users.noreply.github.com" };
    const link = () => {
      github.accounts[DEV_C.email] = github.accounts[web.email] = { login: "dev-c", type: "User" };
    };

    it("adds the login to their entry, so later work matches it", async () => {
      await run();
      link();
      await run();
      commit(web, "2026-12-05T00:00:00Z");
      const { summary } = await run("2026-12");
      assert.doesNotMatch(summary, /Not proposed again|Check by hand/);
      assert.deepEqual(names(), ["Dev A", "Dev B", "Dev C"]);
      assert.deepEqual(github.members().at(-1)?.emails, [DEV_C.email, "dev-c@users.noreply.github.com"]);
    });

    it("doesn't bring them back if a reviewer had removed them", async () => {
      await run();
      github.edit(() => roster(DEV_A, DEV_B));
      link();
      await run();
      commit(web, "2026-12-05T00:00:00Z");
      assert.match((await run("2026-12")).summary, /Not proposed again[^\n]*`Dev C`/);
      assert.deepEqual(names(), ["Dev A", "Dev B"]);
    });

    it("adds the address to the member they turn out to be, once the duplicate is deleted", async () => {
      const members = [
        { name: "Dev A", emails: [DEV_A.email] },
        { name: "Charlie", github: "dev-c" },
      ];
      github.branches.set("main", JSON.stringify({ members }));
      await run();
      link();
      assert.match((await run()).summary, /Check by hand: `Charlie`/);
      github.edit(() => JSON.stringify({ members }));
      await run();
      assert.deepEqual(github.members()[1], { name: "Charlie", github: "dev-c", emails: [DEV_C.email] });
    });
  });

  it("says so when a reviewer merged two entries but left out the login", async () => {
    github.accounts[DEV_C.email] = { login: "dev-c", type: "User" };
    await run();
    github.edit(() => {
      const document = JSON.parse(roster(DEV_A, DEV_B));
      document.members[1].emails.push(DEV_C.email);
      return JSON.stringify(document);
    });
    commit(DEV_C, "2026-12-05T00:00:00Z");
    assert.match((await run("2026-12")).summary, /Not proposed again[^\n]*`Dev C`/);
  });

  it("adds the exact noreply address when a reviewer merged two accounts into one entry", async () => {
    const [first, second] = ["dev-c", "dev-c-home"].map((login) => ({
      name: login,
      email: `1+${login}@users.noreply.github.com`,
    }));
    for (const person of [first, second]) commit(person, "2026-11-06T00:00:00Z");
    await run();
    github.edit(() => {
      const document = JSON.parse(roster(DEV_A, DEV_B, DEV_C));
      Object.assign(document.members[2], { github: "dev-c", emails: ["dev-c-home@users.noreply.github.com"] });
      return JSON.stringify(document);
    });
    commit(second, "2026-12-05T00:00:00Z");
    const { summary } = await run("2026-12");
    assert.doesNotMatch(summary, /Not proposed again|Check by hand/);
    assert.deepEqual(github.members()[2].emails, ["dev-c-home@users.noreply.github.com", second.email]);
  });

  it("doesn't propose an address again after a reviewer deleted it and merged", async () => {
    github.accounts[DEV_C.email] = { login: "dev-c", type: "User" };
    await run();
    github.edit((text) => text.replace(`\n      "emails": ["${DEV_C.email}"],`, ""));
    github.close(true);
    const { summary } = await run();
    assert.equal(github.pulls.length, 1);
    assert.match(summary, /already declined/);
  });

  it("keeps a reviewer's text next to a section whose closing marker was deleted", async () => {
    await run();
    const pull = github.open() as Pull;
    pull.body = `${pull.body.replace("<!-- /aidlc-roster-review 2026-11 -->", "")}\nA reviewer's note.\n`;
    await run();
    await run();
    assert.match(pull.body, /A reviewer's note\./);
  });

  it("shortens the description to GitHub's limit without dropping anyone from the roster", async () => {
    const stream = Array.from({ length: 600 }, (_, n) => {
      const person = `Contributor ${n} ${"x".repeat(80)} <contributor-${n}@example.com> 1794300000 +0000`;
      const parent = n === 0 ? "from refs/heads/main^0\n" : "";
      return `commit refs/heads/main\nauthor ${person}\ncommitter ${person}\ndata 4\nwork\n${parent}`;
    });
    execFileSync("git", ["-C", repo.dir, "fast-import", "--quiet"], { input: stream.join("\n") });
    await run();
    const { body } = github.open() as Pull;
    assert.match(body, /Confirm eligibility and start date \(601\)[\s\S]*…and \d+ more/);
    assert.match(body, /`Dev B`/);
    assert.equal(github.members().length, 603);
    assert.match((await run()).summary, /already has these changes/);
  });
});
