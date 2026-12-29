// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AidlcWorkspace, buildReport, generatePeriodReport, main, parseRoster, type Report } from "../src/index.ts";
import {
  DEV_A,
  DEV_B,
  humanTurn,
  intentAudit,
  LEAD,
  session,
  shard,
  started,
  TestRepo,
  usage,
  workflowDone,
} from "./helpers.ts";

const membership = (from: string, until?: string, eligible_for_adoption = true, role = "developer") => ({
  role,
  eligible_for_adoption,
  from,
  ...(until === undefined ? {} : { until }),
});

describe("roster membership validation", () => {
  const parse = (memberships: unknown) => parseRoster({ members: [{ name: "Developer", memberships }] }, "team.json");

  it("accepts unsorted adjacent intervals, an ongoing interval, and an explicit empty history", () => {
    const first = membership("2024-02-29", "2024-04-01", false, "architect");
    const next = membership("2024-04-01");
    assert.deepEqual(parse([next, first])[0].memberships, [first, next]);
    assert.deepEqual(parse([])[0].memberships, []);
    assert.equal(parse(undefined)[0].memberships, undefined);
  });

  it("reports invalid values with their roster member and field or conflicting interval", () => {
    const valid = membership("2026-02-01", "2026-02-10");
    for (const [value, message] of [
      [null, /member #1 .* memberships must be an array/],
      [[null], /memberships\[0\] must be an object/],
      [[{ ...valid, role: " " }], /memberships\[0\]\.role/],
      [[{ ...valid, eligible_for_adoption: "true" }], /memberships\[0\]\.eligible_for_adoption/],
      [[{ ...valid, from: "2026-02-29" }], /memberships\[0\]\.from/],
      [[{ ...valid, from: "2026-02-01T00:00:00Z" }], /memberships\[0\]\.from/],
      [[{ ...valid, until: null }], /memberships\[0\]\.until/],
      [[{ ...membership("2026-02-01"), untill: "2026-02-10" }], /memberships\[0\] has an unknown field "untill"/],
      [[membership("2026-02-10", "2026-02-09")], /until must be after/],
      [[membership("2026-02-10", "2026-02-10")], /until must be after/],
      [[membership("2026-02-09"), valid], /memberships\[0\] overlaps memberships\[1\]/],
      [[membership("2026-01-01"), valid], /memberships\[1\] overlaps memberships\[0\]/],
    ] as const) {
      assert.throws(() => parse(value), message);
    }
  });

  it("rejects shared email and GitHub aliases when membership metadata is configured", () => {
    const first = { name: "First", github: "@Shared", emails: ["a@example.com"] };
    for (const emails of [["A@Example.com"], ["123+shared@users.noreply.github.com"]]) {
      const second = { name: "Second", emails };
      assert.equal(parseRoster({ members: [first, second] }, "legacy.json").length, 2);
      assert.throws(
        () => parseRoster({ members: [first, { ...second, memberships: [membership("2026-01-01")] }] }, "team.json"),
        /members #1 and #2 share identity/,
      );
    }
  });
});

describe("membership-aware adoption from the normalised report", () => {
  const joining = { name: DEV_A.name, email: "joining@example.com" };
  const stranger = { name: "Stranger", email: "stranger@example.com" };
  const roster = [
    {
      name: DEV_A.name,
      emails: [DEV_A.email],
      memberships: [
        membership("2026-01-01", "2026-01-12", false, "architect"),
        membership("2026-01-12", "2026-01-15"),
        membership("2026-01-20", "2026-02-01"),
        membership("2026-02-10"),
      ],
    },
    { name: DEV_B.name, emails: [DEV_B.email], memberships: [membership("2026-01-20", "2026-02-01")] },
    { name: LEAD.name, emails: [LEAD.email], memberships: [membership("2026-01-01", undefined, false)] },
    {
      name: joining.name,
      emails: [joining.email],
      memberships: [membership("2026-02-07", undefined, true, "architect")],
    },
  ];
  const log = (file: string, intent = "i1") => intentAudit(intent, `${file}.md`);
  const completed = (day: string, cost: string) => workflowDone(`${day}T23:59:59Z`, usage(100, 10, 0, 0, cost));
  const firstShared = started("2026-01-20T00:00:00Z");
  const repo = new TestRepo()
    .write(
      log("a"),
      shard(
        ...[
          "2026-01-11T23:59:59Z",
          "2026-01-12T00:00:00Z",
          "2026-01-18T00:00:00Z",
          "2026-02-01T00:00:00Z",
          "2026-02-09T23:59:59Z",
          "2026-02-13T00:00:00Z",
        ].map(humanTurn),
      ),
    )
    .write(log("shared"), shard(firstShared))
    .commit(DEV_A, "feat: a")
    .write(log("b", "i2"), shard(completed("2026-01-31", "2")))
    .commit(DEV_B, "feat: b")
    .write(log("lead"), shard(completed("2026-02-04", "1.5")))
    .write(log("shared"), shard(firstShared, completed("2026-02-12", "0.25")))
    .commit(LEAD, "feat: lead and shared log")
    .write(log("joining"), shard(session("2026-02-06T23:59:59Z")))
    .commit(joining, "feat: before joining")
    .write(log("stranger"), shard(completed("2026-02-11", "0.5")))
    .commit(stranger, "feat: outside contributor")
    .write(log("unattributed"), shard(completed("2026-02-11", "0.75")))
    .write(".aidlc-usage/team.json", JSON.stringify({ members: roster }));

  const from = "2026-01-10";
  const to = "2026-02-12";
  const until = new Date(`${to}T12:00:00Z`);
  const workspace = AidlcWorkspace.open(repo.dir);
  const build = (since: string, cutoff: Date, members = roster) =>
    buildReport(workspace, { since: new Date(since), until: cutoff, roster: parseRoster({ members }, "team.json") });
  const report = build(from, until);
  const analytics = (from: string, to = from, input = report) =>
    generatePeriodReport(input, { from, to }).project.adoption;
  const rate = (numerator: number, denominator: number | null, percentage: number | null) => ({
    numerator,
    denominator,
    percentage,
  });

  it("uses the same calculation in the CLI JSON and the shared analytics API", () => {
    const out = join(repo.dir, "out");
    assert.equal(main(["--repo", repo.dir, "--out", out, "--since", from], until), 0);
    const json: Report = JSON.parse(readFileSync(join(out, "usage-report.json"), "utf8"));
    const adoption = analytics(from, to, json);
    assert.deepEqual(json.adoption, adoption);
    assert.deepEqual(adoption.period, { from, to });
    assert.equal(adoption.as_of, to);
    assert.equal(adoption.eligible_at_cutoff, 2);
    assert.deepEqual(adoption.lifetime_adoption, rate(1, 2, 50));
    assert.deepEqual(adoption.recent_participation, rate(1, 2, 50));
    assert.deepEqual(adoption.historical_participation, rate(2, 3, 66.67));
    assert.deepEqual(
      json.history.developers.find((d) => d.developer_id === DEV_A.email)?.memberships,
      roster[0].memberships,
    );
    const classifications = new Map(adoption.developers.map((d) => [d.developer_id, d.classification]));
    assert.deepEqual(
      [...classifications].sort(),
      [
        [DEV_A.email, "eligible"],
        [DEV_B.email, "former"],
        [joining.email, "eligible"],
        [LEAD.email, "ineligible"],
        [stranger.email, "unmatched"],
      ].sort(),
    );
    assert.equal(adoption.developers.find((d) => d.developer_id === joining.email)?.role, "architect");
  });

  it("regenerates an earlier report from the CLI with --until", () => {
    const out = join(repo.dir, "out-earlier");
    const run = (...args: string[]) => main(["--repo", repo.dir, "--out", out, ...args], until);
    assert.equal(run("--since", from, "--until", "2026-01-31"), 0);
    const json: Report = JSON.parse(readFileSync(join(out, "usage-report.json"), "utf8"));
    assert.deepEqual(json.adoption, analytics(from, "2026-01-31"));
    assert.equal(json.period.until, "2026-01-31T23:59:59.999Z");
    assert.equal(json.generated_at, until.toISOString());
    const active = json.developers.filter((d) => d.roster_status === "active").map((d) => d.developer_id);
    assert.deepEqual(active.sort(), [DEV_A.email, DEV_B.email].sort());
    assert.deepEqual(json.history, report.history);
    assert.throws(() => run("--since", "2026-02-01", "--until", "2026-01-31"), /is after --until/);
  });

  it("leaves former and ineligible members out of the older team metrics and statuses", () => {
    const project = generatePeriodReport(report, { from: "2026-02-10", to }).project;
    assert.equal(project.team_size, 2);
    assert.equal(project.adoption_pct, 0);
    assert.equal(project.previously_active, 2);
    assert.equal(project.no_recorded_activity, 0);
    const later = build("2026-02-10", until);
    const statuses = (r: Report) => new Map(r.developers.map((d) => [d.developer_id, d.roster_status]));
    assert.equal(statuses(later).get(DEV_B.email), "former");
    assert.equal(statuses(later).get(LEAD.email), "ineligible");
    assert.equal(statuses(later).get(DEV_A.email), "inactive_in_period");
    assert.equal(statuses(report).get(DEV_B.email), "active", "activity in the period is still shown");
    const legacy = build(
      "2026-02-10",
      until,
      roster.map(({ memberships: _, ...m }) => m as (typeof roster)[number]),
    );
    assert.equal(statuses(legacy).get(DEV_B.email), "inactive_in_period");
    assert.equal(generatePeriodReport(legacy, { from: "2026-02-10", to }).project.team_size, 4);
  });

  it("uses eligibility at earlier cutoffs and counts any event on the inclusive start day", () => {
    assert.deepEqual(analytics("2026-01-11").lifetime_adoption, rate(0, 0, null));
    const joiningDay = analytics("2026-01-12");
    assert.deepEqual(joiningDay.recent_participation, rate(1, 1, 100));
    assert.equal(joiningDay.developers.find((d) => d.developer_id === DEV_A.email)?.role, "developer");
    assert.deepEqual(analytics("2026-01-18").historical_participation, rate(0, 0, null));
    assert.deepEqual(analytics("2026-01-31").lifetime_adoption, rate(2, 2, 100));
    assert.deepEqual(analytics("2026-02-01").historical_participation, rate(0, 0, null));
    const earlier = build(from, new Date("2026-01-31T08:00:00Z"));
    assert.deepEqual(earlier.adoption, analytics(from, "2026-01-31"));
    assert.deepEqual(analytics("2026-02-07").lifetime_adoption, rate(0, 1, 0));
    assert.deepEqual(analytics("2026-02-10").lifetime_adoption, rate(1, 2, 50));
    assert.deepEqual(analytics("2026-02-01", to).recent_participation, rate(0, 2, 0));
    assert.deepEqual(analytics("2026-02-01", "2026-02-13").recent_participation, rate(1, 2, 50));
  });

  it("uses the report date, not the last activity day, as the cutoff for all", () => {
    const members = [
      { ...roster[0], memberships: [membership("2026-01-12", "2026-02-20")] },
      { ...roster[1], memberships: [membership("2026-02-20")] },
    ];
    const quiet = build(from, new Date("2026-03-01T12:00:00Z"), members);
    const all = generatePeriodReport(quiet, "all").project.adoption;
    assert.deepEqual(all.period, { from: "2026-01-11", to: "2026-02-13" });
    assert.equal(all.as_of, "2026-03-01");
    assert.deepEqual(all.lifetime_adoption, rate(0, 1, 0));
    assert.deepEqual(all.historical_participation, rate(1, 1, 100));
    assert.equal(all.developers.find((d) => d.developer_id === DEV_A.email)?.classification, "former");
    const earlier = generatePeriodReport(quiet, "all", { now: "2026-02-15" }).project.adoption;
    assert.equal(earlier.as_of, "2026-02-15");
    assert.deepEqual(earlier.lifetime_adoption, rate(1, 1, 100));
  });

  it("clips historical weeks and months and counts each eligible person once per bucket", () => {
    const adoption = analytics("2026-01-30", to);
    assert.deepEqual(adoption.historical_participation, rate(1, 3, 33.33));
    assert.deepEqual(adoption.weekly, [
      { from: "2026-01-30", to: "2026-02-01", ...rate(1, 2, 50) },
      { from: "2026-02-02", to: "2026-02-08", ...rate(0, 1, 0) },
      { from: "2026-02-09", to, ...rate(0, 2, 0) },
    ]);
    assert.deepEqual(adoption.monthly, [
      { from: "2026-01-30", to: "2026-01-31", ...rate(1, 2, 50) },
      { from: "2026-02-01", to, ...rate(0, 2, 0) },
    ]);
    assert.deepEqual(analytics("2026-01-10", "2026-01-31").monthly[0], {
      from,
      to: "2026-01-31",
      ...rate(2, 2, 100),
    });
  });

  it("preserves accounting for former, ineligible, unmatched, ambiguous and unattributed contributors", () => {
    const spec = { from, to };
    const noRoster = buildReport(workspace, { since: new Date(from), until, roster: null });
    const withRoster = generatePeriodReport(report, spec);
    const withoutRoster = generatePeriodReport(noRoster, spec);
    for (const key of [
      "usage",
      "events",
      "milestones",
      "implementations_completed",
      "implementations_worked_on",
    ] as const) {
      assert.deepEqual(withRoster.project[key], withoutRoster.project[key]);
    }
    assert.equal(withRoster.project.usage.usage?.costUsd, 5);
    assert.equal(withRoster.project.ambiguous_usage.usage?.costUsd, 0.25);
    assert.equal(withRoster.project.unattributed_usage.usage?.costUsd, 0.75);
    assert.equal(withRoster.developers.find((d) => d.developer_id === DEV_B.email)?.usage.usage?.costUsd, 2);
    assert.deepEqual(withoutRoster.project.adoption.lifetime_adoption, rate(0, null, null));
    assert.ok(withoutRoster.project.adoption.developers.every((d) => d.classification === "unclassified"));
    assert.ok(withoutRoster.warnings.some((warning) => warning.includes("No roster")));
  });

  it("validates memberships supplied directly to the report builder", () => {
    assert.throws(
      () =>
        buildReport(workspace, {
          since: new Date(from),
          until,
          roster: [{ name: "Bad", github: null, emails: [], memberships: [membership("2026-02-30")] }],
        }),
      /options\.roster member #1 .*memberships\[0\]\.from/,
    );
  });

  it("distinguishes an empty roster from a missing roster", () => {
    const empty = analytics(from, to, build(from, until, []));
    assert.equal(empty.eligible_at_cutoff, 0);
    assert.deepEqual(empty.lifetime_adoption, rate(0, 0, null));
    assert.deepEqual(empty.historical_participation, rate(0, 0, null));
    assert.ok(empty.developers.every((d) => d.classification === "unmatched"));
  });
});
