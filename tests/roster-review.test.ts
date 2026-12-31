// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { readMergedCommits } from "../src/commits.ts";
import { type AdoptionReport, AidlcWorkspace, buildReport, parseRoster } from "../src/index.ts";
import { appendJson } from "../src/json-edit.ts";
import { main } from "../src/roster-cli.ts";
import { renderReview } from "../src/roster-markdown.ts";
import { type Account, hasProposals, proposeRoster, reviewMonth, reviewRoster } from "../src/roster-review.ts";
import { DEV_A, DEV_B, intentAudit, LEAD, type Person, session, shard, TestRepo } from "./helpers.ts";

const NOW = new Date("2027-01-01T03:00:00Z");
const DECEMBER = reviewMonth("2026-12", NOW);
const DEV_C: Person = { name: "Dev C", email: "dev.c@example.com" };
const noreply = (login: string, name = login): Person => ({ name, email: `1+${login}@users.noreply.github.com` });

const work = (repo: TestRepo, author: Person, date: string, authored = date) => {
  repo.git(["commit", "-q", "--allow-empty", "-m", "work", `--date=${authored}`], author, author, date);
  return repo;
};
const roster = (...members: object[]) => parseRoster({ members }, "team.json");
const member = (person: Person, ...memberships: object[]) => ({
  name: person.name,
  emails: [person.email],
  memberships,
});
const since = (from: string, until?: string, extra: object = {}) => ({
  eligible_for_adoption: true,
  from,
  ...(until ? { until } : {}),
  ...extra,
});
const review = (repo: TestRepo, members: ReturnType<typeof roster> | null, accounts?: Record<string, Account>) => {
  const history = readMergedCommits(repo.dir, DECEMBER.from, DECEMBER.to, NOW);
  const emails = new Map(history.merged.map((c) => [c.sha, c.author.email]));
  const lookup = accounts && (async (sha: string) => accounts[emails.get(sha) as string] ?? null);
  return reviewRoster(members, history, DECEMBER, lookup ?? null);
};
const names = (people: { name: string }[]) => people.map((p) => p.name);

describe("review month", () => {
  it("defaults to the last completed month, across a year boundary", () => {
    assert.equal(reviewMonth(undefined, NOW).month, "2026-12");
    assert.equal(reviewMonth("", new Date("2026-03-31T23:59:59Z")).month, "2026-02");
    assert.deepEqual(reviewMonth("2024-02", NOW), {
      month: "2024-02",
      from: new Date("2024-02-01T00:00:00Z"),
      to: new Date("2024-03-01T00:00:00Z"),
    });
  });

  it("rejects malformed months and months that aren't over", () => {
    for (const value of ["2026-13", "2026-1", "december", "2026-12-01"]) {
      assert.throws(() => reviewMonth(value, NOW), /Invalid --month/);
    }
    assert.throws(() => reviewMonth("2027-01", NOW), /not over yet/);
    assert.equal(reviewMonth("2026-12", new Date("2027-01-01T00:00:00Z")).month, "2026-12");
  });
});

describe("commits merged in a month", () => {
  const merged = (repo: TestRepo) =>
    readMergedCommits(repo.dir, DECEMBER.from, DECEMBER.to, NOW).merged.map((c) => `${c.author.name} ${c.day}`);

  it("includes the first second of the month and excludes the first second of the next", () => {
    const repo = new TestRepo();
    work(repo, DEV_A, "2026-11-30T23:59:59Z");
    work(repo, DEV_B, "2026-12-01T00:00:00Z");
    work(repo, DEV_C, "2026-12-31T23:59:59Z");
    work(repo, LEAD, "2027-01-01T00:00:00Z");
    assert.deepEqual(merged(repo), ["Dev C 2026-12-31", "Dev B 2026-12-01"]);
  });

  it("counts a branch in the month it was merged, and never credits the person who merged it", () => {
    const repo = work(new TestRepo(), LEAD, "2026-10-01T00:00:00Z");
    repo.git(["switch", "-q", "-c", "feature"]);
    work(repo, DEV_A, "2026-11-20T10:00:00Z");
    repo.git(["switch", "-q", "main"]);
    repo.git(["merge", "-q", "--no-ff", "-m", "Merge feature", "feature"], DEV_B, DEV_B, "2026-12-02T10:00:00Z");
    assert.deepEqual(merged(repo), ["Dev A 2026-11-20"]);
  });

  it("does not let an old commit pushed directly hide newer work beneath it", () => {
    const repo = work(new TestRepo(), LEAD, "2026-10-01T00:00:00Z");
    work(repo, DEV_A, "2026-12-03T00:00:00Z");
    work(repo, DEV_B, "2026-11-10T00:00:00Z");
    assert.deepEqual(merged(repo), ["Dev B 2026-11-10", "Dev A 2026-12-03"]);
  });

  it("ignores commit dates in the future", () => {
    const repo = work(new TestRepo(), LEAD, "2026-10-01T00:00:00Z");
    work(repo, DEV_A, "2026-12-03T00:00:00Z");
    work(repo, DEV_B, "2031-01-01T00:00:00Z");
    work(repo, DEV_C, "2026-12-05T00:00:00Z", "2031-01-01T00:00:00Z");
    assert.deepEqual(merged(repo), ["Dev C 2026-12-31", "Dev B 2026-12-31", "Dev A 2026-12-03"]);
  });

  it("excludes bots", () => {
    const repo = work(new TestRepo(), DEV_A, "2026-12-03T00:00:00Z");
    work(repo, { name: "dependabot[bot]", email: "bot@example.com" }, "2026-12-04T00:00:00Z");
    work(repo, noreply("renovate[bot]", "Renovate"), "2026-12-04T00:00:00Z");
    assert.deepEqual(merged(repo), ["Dev A 2026-12-03"]);
  });

  it("refuses shallow clones and folders without commits", () => {
    const repo = work(work(new TestRepo(), DEV_A, "2026-11-03T00:00:00Z"), DEV_A, "2026-12-03T00:00:00Z");
    const shallow = mkdtempSync(join(tmpdir(), "aidlc-shallow-"));
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${repo.dir}`, shallow]);
    assert.throws(() => readMergedCommits(shallow, DECEMBER.from, DECEMBER.to, NOW), /fetch-depth: 0/);
    assert.throws(() => readMergedCommits(new TestRepo().dir, DECEMBER.from, DECEMBER.to, NOW), /with commits/);
  });
});

describe("roster comparison", () => {
  it("proposes unmatched contributors and lists quiet members separately", async () => {
    const repo = work(new TestRepo(), DEV_B, "2026-10-05T00:00:00Z");
    work(repo, DEV_A, "2026-12-03T00:00:00Z");
    work(repo, DEV_C, "2026-12-04T00:00:00Z");
    work(repo, DEV_C, "2026-12-20T00:00:00Z");
    const r = await review(
      repo,
      roster(
        member(DEV_A, since("2026-10-01")),
        { name: "Legacy", github: "legacy" },
        member(DEV_B, since("2026-10-01")),
        {
          name: "Not Started",
          github: "new-starter",
          memberships: [since("2026-12-15")],
        },
      ),
    );
    assert.equal(r.commits, 3);
    assert.deepEqual(
      r.contributors.map(({ name, github, emails, first, latest, commits }) => ({
        name,
        github,
        emails,
        first,
        latest,
        commits,
      })),
      [{ name: "Dev C", github: null, emails: [DEV_C.email], first: "2026-12-04", latest: "2026-12-20", commits: 2 }],
    );
    assert.deepEqual(r.quiet, [
      { name: "Dev B", last_commit: "2026-10-05" },
      { name: "Legacy", last_commit: null },
      { name: "Not Started", last_commit: null },
    ]);
    assert.deepEqual([r.returning, r.emails], [[], []]);
  });

  it("does not flag people who had left, or who hadn't joined, by the end of the month", async () => {
    const repo = work(new TestRepo(), DEV_A, "2026-12-03T00:00:00Z");
    const r = await review(
      repo,
      roster(
        member(DEV_A, since("2026-10-01")),
        member(DEV_B, since("2026-10-01", "2026-12-31")),
        member(DEV_C, since("2027-01-01")),
        member(LEAD),
      ),
    );
    assert.deepEqual(r.quiet, []);
    assert.equal(hasProposals(r), false);
  });

  it("matches known email aliases and noreply addresses to one member", async () => {
    const repo = work(new TestRepo(), DEV_A, "2026-12-03T00:00:00Z");
    work(repo, { name: "Dev A", email: "Personal@Example.org" }, "2026-12-04T00:00:00Z");
    work(repo, noreply("dev-a"), "2026-12-05T00:00:00Z");
    const r = await review(
      repo,
      roster({
        name: "Dev A",
        github: "@Dev-A",
        emails: [DEV_A.email, "personal@example.org"],
        memberships: [since("2026-10-01")],
      }),
    );
    assert.equal(hasProposals(r), false);
    assert.deepEqual(r.quiet, []);
  });

  it("uses GitHub accounts to merge aliases, find existing members and exclude bots", async () => {
    const repo = work(new TestRepo(), DEV_A, "2026-12-03T00:00:00Z");
    work(repo, DEV_C, "2026-12-04T00:00:00Z");
    work(repo, noreply("dev-c", "Dev C (web)"), "2026-12-06T00:00:00Z");
    work(repo, noreply("old-c", "Dev C"), "2026-12-05T00:00:00Z");
    work(repo, { name: "CI", email: "ci@example.com" }, "2026-12-07T00:00:00Z");
    const c = { login: "Dev-C", bot: false };
    const r = await review(repo, roster({ name: "Dev A", github: "dev-a" }), {
      [DEV_A.email]: { login: "Dev-A", bot: false },
      [DEV_C.email]: c,
      [noreply("dev-c").email]: c,
      [noreply("old-c").email]: c,
      "ci@example.com": { login: "ci-app", bot: true },
    });
    assert.deepEqual(names(r.contributors), ["Dev C (web)"]);
    const [person] = r.contributors;
    assert.equal(person.github, "Dev-C");
    assert.deepEqual(person.emails.toSorted(), [noreply("old-c").email, DEV_C.email]);
    assert.deepEqual([person.first, person.latest, person.commits], ["2026-12-04", "2026-12-06", 3]);
    assert.deepEqual(
      r.emails.map((e) => [e.name, e.author.email]),
      [["Dev A", DEV_A.email]],
    );
    assert.deepEqual(r.quiet, []);
    assert.equal(r.commits, 4);
  });

  it("recognises a second login that a member lists only as a noreply address", async () => {
    const second = noreply("dev-a-home").email;
    const repo = work(new TestRepo(), { name: "Dev A", email: "a@home.example" }, "2026-12-03T00:00:00Z");
    work(repo, { name: "Dev A", email: "dev-a-home@users.noreply.github.com" }, "2026-12-04T00:00:00Z");
    work(repo, DEV_C, "2026-12-05T00:00:00Z");
    const members = [{ name: "Dev A", github: "dev-a-work", emails: [second], memberships: [since("2026-10-01")] }];
    const r = await review(repo, roster(...members), { "a@home.example": { login: "dev-a-home", bot: false } });
    assert.deepEqual([names(r.contributors), r.quiet], [["Dev C"], []]);
    const { text, unplaced } = proposeRoster(JSON.stringify({ members }), r);
    assert.deepEqual(unplaced, []);
    assert.deepEqual(
      JSON.parse(text).members.map((m: { emails: string[] }) => m.emails.toSorted()),
      [[second, "a@home.example", "dev-a-home@users.noreply.github.com"].toSorted(), [DEV_C.email]],
    );
  });

  it("proposes a new interval only for work done after a membership ended", async () => {
    const repo = work(new TestRepo(), LEAD, "2026-10-01T00:00:00Z");
    work(repo, DEV_A, "2026-12-02T00:00:00Z", "2026-11-28T00:00:00Z"); // late merge
    work(repo, DEV_B, "2026-12-01T00:00:00Z"); // `until` is exclusive, so this is after it
    work(repo, DEV_B, "2026-12-09T00:00:00Z");
    work(repo, DEV_C, "2026-12-09T00:00:00Z"); // before a membership that is already planned
    work(repo, LEAD, "2026-12-10T00:00:00Z"); // on the roster without any interval
    const r = await review(
      repo,
      roster(
        member(DEV_A, since("2026-09-01", "2026-12-01")),
        member(DEV_B, since("2026-09-01", "2026-12-01", { role: "developer" })),
        member(DEV_C, since("2027-01-04")),
        member(LEAD),
      ),
    );
    assert.deepEqual(
      r.returning.map(({ name, ended, role, first, latest, commits }) => ({
        name,
        ended,
        role,
        first,
        latest,
        commits,
      })),
      [
        {
          name: "Dev B",
          ended: "2026-12-01",
          role: "developer",
          first: "2026-12-01",
          latest: "2026-12-09",
          commits: 2,
        },
        { name: "Lead", ended: null, role: undefined, first: "2026-12-10", latest: "2026-12-10", commits: 1 },
      ],
    );
  });
});

describe("proposed roster", () => {
  const TEXT = `{
  "note": "kept",
  "members": [
    {
      "name": "Dev B",
      "emails": ["dev.b@example.com"],
      "memberships": [
        { "role": "developer", "eligible_for_adoption": true, "from": "2026-09-01", "until": "2026-12-01" }
      ]
    },
    {
      "name": "Lead",
      "github": "lead"
    }
  ]
}
`;
  const sample = async () => {
    const repo = work(new TestRepo(), DEV_B, "2026-12-09T00:00:00Z");
    work(repo, DEV_C, "2026-12-04T00:00:00Z");
    work(repo, LEAD, "2026-12-05T00:00:00Z");
    return review(repo, parseRoster(JSON.parse(TEXT), "team.json"), {
      [LEAD.email]: { login: "lead", bot: false },
      [DEV_C.email]: { login: "dev-c", bot: false },
    });
  };

  it("adds only the proposals, as not eligible, and keeps every other character", async () => {
    const { text, changed, removed } = proposeRoster(TEXT, await sample());
    assert.equal(changed, true);
    assert.deepEqual(removed, []);
    assert.equal(
      text,
      TEXT.replace(
        `"until": "2026-12-01" }\n`,
        `"until": "2026-12-01" },\n        { "role": "developer", "eligible_for_adoption": false, "from": "2026-12-09" }\n`,
      ).replace(
        `"github": "lead"\n    }\n`,
        `"github": "lead",\n      "emails": ["lead@example.com"]\n    },\n    {\n      "name": "Dev C",\n      "github": "dev-c",\n      "emails": ["dev.c@example.com"],\n      "memberships": [{ "eligible_for_adoption": false, "from": "2026-12-04" }]\n    }\n`,
      ),
    );
  });

  it("changes nothing when run again on its own result", async () => {
    const r = await sample();
    const { text, keys } = proposeRoster(TEXT, r);
    assert.deepEqual(proposeRoster(text, r, new Set(keys)), { text, changed: false, keys, removed: [], unplaced: [] });
  });

  it("keeps reviewer edits and doesn't bring back what a reviewer removed", async () => {
    const r = await sample();
    const { text, keys } = proposeRoster(TEXT, r);
    const decided = new Set(keys);
    const declined = proposeRoster(TEXT, r, decided);
    assert.equal(declined.text, TEXT);
    assert.deepEqual(declined.removed.toSorted(), ["Dev B", "Dev C", "Lead"]);
    for (const [from, until] of [
      ["2026-12-07", "2026-12-20"],
      ["2026-12-01", "2026-12-08"], // ends before the first commit, which the reviewer knew about
    ]) {
      const edited = text
        .replace(`false, "from": "2026-12-04"`, `true, "from": "2026-11-16"`)
        .replace(`false, "from": "2026-12-09"`, `true, "from": "${from}", "until": "${until}"`);
      const again = proposeRoster(edited, r, decided);
      assert.deepEqual([again.text, again.removed, again.unplaced], [edited, [], []]);
    }
  });

  it("creates a roster when there is none", async () => {
    const repo = work(new TestRepo(), DEV_C, "2026-12-04T00:00:00Z");
    const { text } = proposeRoster(null, await review(repo, null));
    assert.equal(
      text,
      `{\n  "members": [\n    {\n      "name": "Dev C",\n      "emails": ["dev.c@example.com"],\n      "memberships": [{ "eligible_for_adoption": false, "from": "2026-12-04" }]\n    }\n  ]\n}\n`,
    );
  });

  it("reports an invalid roster instead of overwriting it", async () => {
    const r = await sample();
    assert.throws(() => proposeRoster("{ oops", r), /team\.json is not valid JSON/);
    assert.throws(() => proposeRoster("[]", r), /"members" array/);
  });

  it("is read by the usage report, which counts new people only once they are made eligible", async () => {
    const repo = new TestRepo()
      .write(intentAudit("i1", "c.md"), shard(session("2026-12-10T00:00:00Z")))
      .commit(DEV_C, "feat: c", DEV_C, "2026-12-10T00:00:00Z");
    const proposed = proposeRoster(null, await review(repo, null)).text;
    const adoption = (text: string) =>
      buildReport(AidlcWorkspace.open(repo.dir), {
        since: DECEMBER.from,
        until: new Date(DECEMBER.to.getTime() - 1),
        roster: parseRoster(JSON.parse(text), "team.json"),
      }).adoption as AdoptionReport;
    assert.equal(adoption(proposed).developers[0].classification, "ineligible");
    assert.equal(adoption(proposed).eligible_at_cutoff, 0);
    const approved = adoption(proposed.replace("false", "true"));
    assert.deepEqual(approved.recent_participation, { numerator: 1, denominator: 1, percentage: 100 });
    assert.equal(approved.developers[0].role, null);
  });
});

describe("JSON editing", () => {
  const add = (text: string, path: (string | number)[], value: unknown) => appendJson(text, path, value);

  it("follows the layout already used in the document", () => {
    assert.equal(add('{"a":[1]}', ["a"], 2), '{"a":[1, 2]}');
    assert.equal(add('{ "a": [] }', ["a"], { b: 1 }), '{ "a": [{ "b": 1 }] }');
    assert.equal(add('{ "a": [ ] }', ["a"], "x"), '{ "a": ["x"] }');
    assert.equal(
      add('{\r\n\t"a": [\r\n\t\t{\r\n\t\t\t"b": 1\r\n\t\t}\r\n\t]\r\n}\r\n', ["a"], { b: 2 }),
      '{\r\n\t"a": [\r\n\t\t{\r\n\t\t\t"b": 1\r\n\t\t},\r\n\t\t{\r\n\t\t\t"b": 2\r\n\t\t}\r\n\t]\r\n}\r\n',
    );
    assert.equal(add('{ "m": [{ "n": 1 }] }', ["m", 0, "e"], "x"), '{ "m": [{ "n": 1, "e": ["x"] }] }');
  });

  it("is not confused by brackets, quotes or escapes inside strings", () => {
    const text = '{ "x": "]}\\"[{\\\\", "a": [ { "s": "a,]b" }, "\\\\" ], "z": null }';
    assert.equal(add(text, ["a"], "n"), text.replace('"\\\\" ]', '"\\\\", "n" ]'));
  });

  it("falls back to reformatting when the document can't be edited in place", () => {
    assert.equal(add('{"m":{"e":"text"}}', ["m", "e"], "x"), '{\n  "m": {\n    "e": [\n      "x"\n    ]\n  }\n}\n');
    assert.deepEqual(JSON.parse(add('{"a":[1],"a":[2]}', ["a"], 3)), { a: [2, 3] });
  });
});

describe("rendered review", () => {
  const source = { repository: "acme/app", branch: "main", commit: "0123456789abcdef" };

  it("shows untrusted names as plain text", async () => {
    const repo = work(
      new TestRepo(),
      { name: "@org/team `x` | [a](http://e.example) \u202Eevil", email: "x|`@example.com" },
      "2026-12-04T00:00:00Z",
    );
    const text = renderReview(await review(repo, null), source, { tableSize: 10_000 });
    const row = text.split("\n").find((line) => line.includes("@org/team")) as string;
    assert.equal(
      row,
      "| `@org/team x [a](http://e.example) evil` | Unknown | `x @example.com` | 2026-12-04 | 2026-12-04 | 1 |",
    );
  });

  it("says how many rows a long table leaves out", async () => {
    const repo = new TestRepo();
    for (const n of [1, 2, 3]) work(repo, { name: `Dev ${n}`, email: `dev${n}@example.com` }, "2026-12-04T00:00:00Z");
    const text = renderReview(await review(repo, null), source, { tableSize: 100 });
    assert.match(text, /\(3\)/);
    assert.match(text, /`Dev 1`/);
    assert.match(text, /…and 2 more/);
    assert.doesNotMatch(text, /`Dev 2`/);
  });
});

describe("roster review command", () => {
  const src = fileURLToPath(new URL("../src/", import.meta.url));

  it("runs offline under Node's permission model and writes only the summary", () => {
    const repo = work(new TestRepo(), DEV_C, "2026-11-04T00:00:00Z");
    repo.write(".aidlc-usage/team.json", JSON.stringify({ members: [member(DEV_A, since("2026-10-01"))] }));
    const out = realpathSync(mkdtempSync(join(tmpdir(), "aidlc-roster-out-")));
    const dir = realpathSync(repo.dir);
    execFileSync(process.execPath, [
      "--permission",
      `--allow-fs-read=${src}`,
      `--allow-fs-read=${dir}`,
      `--allow-fs-read=${out}`,
      `--allow-fs-write=${out}`,
      "--allow-child-process",
      join(src, "roster-cli.ts"),
      "--repo",
      dir,
      "--month",
      "2026-11",
      "--out",
      out,
    ]);
    assert.deepEqual(readdirSync(out), ["summary.md"]);
    const summary = readFileSync(join(out, "summary.md"), "utf8");
    assert.match(summary, /Dry run/);
    assert.match(summary, /Confirm eligibility and start date \(1\)[\s\S]*`Dev C`/);
    assert.match(summary, /no commits \(1\)[\s\S]*`Dev A` \| None found/);
    assert.equal(repo.git(["status", "--porcelain"]).trim(), "?? .aidlc-usage/");
  });

  it("needs a token and repository to open a pull request, and refuses to write into aidlc/", async () => {
    const repo = work(new TestRepo(), DEV_C, "2026-12-04T00:00:00Z");
    const args = ["--repo", repo.dir, "--month", "2026-12"];
    await assert.rejects(main([...args, "--open-pr"], { env: {}, now: NOW }), /needs GITHUB_TOKEN/);
    await assert.rejects(
      main([...args, "--out", join(repo.dir, "aidlc", "x")], { env: {}, now: NOW }),
      /must not be inside/,
    );
  });
});
