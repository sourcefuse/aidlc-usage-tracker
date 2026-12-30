// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  AidlcWorkspace,
  buildReport,
  generatePeriodReport,
  type PeriodReport,
  type PeriodUsage,
  type Report,
  type RosterMember,
  resolvePeriod,
} from "../src/index.ts";
import {
  block,
  DEV_A,
  DEV_B,
  humanTurn,
  intentAudit,
  LEAD,
  registry,
  session,
  shard,
  stageDone,
  started,
  TestRepo,
  usage,
  workflowDone,
} from "./helpers.ts";

const UNTIL = new Date("2026-03-01T12:00:00Z");
const build = (repo: TestRepo, roster: RosterMember[] | null = null): Report =>
  // Round-trip through JSON: analytics must work on the published file, as a dashboard would.
  JSON.parse(
    JSON.stringify(
      buildReport(AidlcWorkspace.open(repo.dir), { since: new Date("2026-02-01T00:00:00Z"), until: UNTIL, roster }),
    ),
  );
const period = (r: Report, from: string, to: string): PeriodReport => generatePeriodReport(r, { from, to });
const cost = (u: PeriodUsage) => u.usage?.costUsd ?? null;
const tokens = (u: PeriodUsage) =>
  u.usage ? u.usage.input + u.usage.output + u.usage.cacheRead + u.usage.cacheWrite : null;

/** One audit file in intent i1 by Dev A. */
const single = (...blocks: string[]) =>
  build(new TestRepo().write(intentAudit("i1", "a.md"), shard(...blocks)).commit(DEV_A, "feat: a"));

describe("period resolution", () => {
  const r = single(session("2026-01-05T10:00:00Z"), session("2026-02-20T10:00:00Z"));

  it("anchors presets to the report's generation day and counts it inclusively", () => {
    assert.deepEqual(resolvePeriod(r, "7d"), { from: "2026-02-23", to: "2026-03-01" });
    assert.deepEqual(resolvePeriod(r, "30d"), { from: "2026-01-31", to: "2026-03-01" });
    assert.deepEqual(resolvePeriod(r, "90d", { now: "2026-02-10" }), { from: "2025-11-13", to: "2026-02-10" });
    assert.deepEqual(resolvePeriod(r, "all"), { from: "2026-01-05", to: "2026-02-20" });
    assert.equal(generatePeriodReport(r, "7d").period.days, 7);
  });

  it("accepts dates, ISO timestamps and Date objects as whole UTC days", () => {
    assert.deepEqual(resolvePeriod(r, { from: "2026-01-05T23:30:00-02:00", to: new Date("2026-01-07T05:00:00Z") }), {
      from: "2026-01-06",
      to: "2026-01-07",
    });
  });

  it("rejects invalid and reversed ranges", () => {
    assert.throws(() => resolvePeriod(r, { from: "2026-02-30", to: "2026-03-01" }), RangeError);
    assert.throws(() => resolvePeriod(r, { from: "yesterday", to: "2026-03-01" }), RangeError);
    assert.throws(() => resolvePeriod(r, { from: "2026-03-02", to: "2026-03-01" }), RangeError);
    assert.throws(() => resolvePeriod(r, { from: "1990-01-01", to: "2026-03-01" }), RangeError);
    assert.throws(() => resolvePeriod(r, "14d" as never), RangeError);
  });

  it("rejects impossible dates and timestamps without an explicit offset", () => {
    for (const bad of ["2026-02-30T00:00:00Z", "2026-02-29", "2026-01-05T23:59:00", "2026-01-05T10:00:00.000"]) {
      assert.throws(() => resolvePeriod(r, { from: bad, to: "2026-03-01" }), RangeError, bad);
    }
    assert.throws(() => resolvePeriod(r, "7d", { now: "2026-01-05T23:59:00" }), RangeError);
    assert.deepEqual(resolvePeriod(r, { from: "2026-01-05T23:59:00+05:30", to: "2026-01-05T23:59:00-05:00" }), {
      from: "2026-01-05",
      to: "2026-01-06",
    });
    assert.deepEqual(resolvePeriod(r, { from: "2024-02-29", to: "2024-02-29T12:00Z" }), {
      from: "2024-02-29",
      to: "2024-02-29",
    });
  });

  it("lets all and ranges within a long history exceed 3,660 days", () => {
    const long = single(session("2010-01-01T00:00:00Z"), session("2026-02-20T00:00:00Z"));
    assert.deepEqual(resolvePeriod(long, "all"), { from: "2010-01-01", to: "2026-02-20" });
    assert.equal(generatePeriodReport(long, "all").project.milestones.sessions_started, 2);
    assert.deepEqual(resolvePeriod(long, { from: "2010-06-01", to: "2026-01-01" }), {
      from: "2010-06-01",
      to: "2026-01-01",
    });
    assert.throws(() => resolvePeriod(long, { from: "2009-01-01", to: "2026-03-01" }), RangeError);
  });

  it("refuses a report without history", () => {
    const { history: _, ...old } = r;
    assert.throws(() => generatePeriodReport(old as Report, "all"), /no history/);
  });
});

describe("period activity", () => {
  it("includes the first and last instant of the period and nothing outside it", () => {
    const r = single(
      session("2026-01-09T23:59:59.999Z"),
      session("2026-01-10T00:00:00Z"),
      session("2026-01-11T23:59:59.999Z"),
      session("2026-01-12T00:00:00Z"),
    );
    const p = period(r, "2026-01-10", "2026-01-11");
    assert.equal(p.period.start, "2026-01-10T00:00:00.000Z");
    assert.equal(p.period.end, "2026-01-12T00:00:00.000Z");
    assert.equal(p.project.milestones.sessions_started, 2);
    assert.equal(p.developers[0].first_activity, "2026-01-10T00:00:00.000Z");
    assert.equal(p.developers[0].last_activity, "2026-01-11T23:59:59.999Z");
    assert.deepEqual(
      p.project.daily.map((d) => [d.day, d.sessions, d.active_developers]),
      [
        ["2026-01-10", 1, 1],
        ["2026-01-11", 1, 1],
      ],
    );
  });

  it("returns an empty but complete report for a period without activity", () => {
    const r = single(session("2026-01-05T10:00:00Z"));
    const p = period(r, "2026-02-01", "2026-02-07");
    assert.equal(p.coverage.empty, true);
    assert.equal(p.project.active_developers, 0);
    assert.equal(p.project.previously_active, 1);
    assert.equal(p.project.daily.length, 7);
    assert.ok(p.project.daily.every((d) => d.events === 0));
    assert.deepEqual(p.project.usage, { usage: null, partial: false, flags: [] });
    assert.deepEqual(p.implementations, []);
    assert.equal(p.developers[0].status, "previously_active");
    assert.ok(p.warnings.some((w) => w.includes("outside the recorded history")));
  });

  it("counts any recorded activity, not just sessions or workflows", () => {
    const r = single(humanTurn("2026-01-05T10:00:00Z"));
    const p = period(r, "2026-01-05", "2026-01-05");
    assert.equal(p.project.active_developers, 1);
    assert.equal(p.project.events, 1);
    assert.equal(p.developers[0].status, "active");
  });

  it("groups weekly trends by ISO week with partial weeks at the edges", () => {
    const r = single(session("2026-01-07T10:00:00Z"), session("2026-01-13T10:00:00Z"));
    // 2026-01-07 is a Wednesday, 2026-01-13 a Tuesday.
    const p = period(r, "2026-01-07", "2026-01-13");
    assert.deepEqual(
      p.project.weekly.map((w) => [w.week_start, w.days_in_period, w.sessions, w.active_developers]),
      [
        ["2026-01-05", 5, 1, 1],
        ["2026-01-12", 2, 1, 1],
      ],
    );
  });
});

describe("adoption", () => {
  const repo = () =>
    new TestRepo()
      .write(intentAudit("i1", "alice.md"), shard(session("2026-02-10T00:00:00Z")))
      .commit(DEV_A, "feat: a")
      .write(intentAudit("i1", "bob.md"), shard(session("2026-01-05T00:00:00Z")))
      .commit(DEV_B, "feat: b")
      .write(intentAudit("i1", "stranger.md"), shard(session("2026-02-11T00:00:00Z")))
      .commit({ name: "Stranger", email: "stranger@example.com" }, "feat: x")
      .write(intentAudit("i1", "late.md"), shard(session("2026-02-25T00:00:00Z")))
      .commit(LEAD, "feat: late");

  it("measures adoption against the roster and lists members without activity", () => {
    const roster: RosterMember[] = [
      { name: "Alice", github: null, emails: [DEV_A.email] },
      { name: "Bob", github: null, emails: [DEV_B.email] },
      { name: "Carol", github: null, emails: ["carol@example.com"] },
      { name: "Lead", github: null, emails: [LEAD.email] },
    ];
    const report = build(repo(), roster);
    assert.ok(report.warnings.some((warning) => warning.includes("Historical membership is assumed for 4")));
    assert.ok(report.warnings.some((warning) => /without memberships: .*Carol/.test(warning)));
    delete report.adoption; // Older JSON has history without membership metadata or an adoption summary.
    const p = period(report, "2026-02-01", "2026-02-15");
    assert.equal(p.project.team_size, 4);
    assert.equal(p.project.active_on_roster, 1);
    assert.equal(p.project.active_not_on_roster, 1);
    assert.equal(p.project.active_developers, 2);
    assert.equal(p.project.adoption_pct, 25);
    const adoption = p.project.adoption;
    assert.equal(adoption.eligible_at_cutoff, 4);
    assert.deepEqual(adoption.lifetime_adoption, { numerator: 2, denominator: 4, percentage: 50 });
    assert.deepEqual(adoption.recent_participation, { numerator: 1, denominator: 4, percentage: 25 });
    assert.equal(adoption.developers.filter((d) => d.membership_source === "assumed").length, 4);
    assert.ok(p.warnings.some((warning) => warning.includes("Historical membership is assumed for 4")));
    assert.equal(p.project.previously_active, 1);
    // Carol never, and Lead only after the period ended.
    assert.equal(p.project.no_recorded_activity, 2);
    assert.deepEqual(
      p.developers.map((d) => [d.developer, d.status]),
      [
        ["Alice", "active"],
        ["Bob", "previously_active"],
        ["Carol", "no_recorded_activity"],
        ["Lead", "no_recorded_activity"],
        ["Stranger", "active"],
      ],
    );
  });

  it("reports observed participation without a roster", () => {
    const p = period(build(repo()), "2026-02-01", "2026-02-15");
    assert.equal(p.roster_configured, false);
    assert.equal(p.project.team_size, null);
    assert.equal(p.project.adoption_pct, null);
    assert.equal(p.project.active_on_roster, null);
    assert.equal(p.project.active_developers, 2);
    assert.ok(p.warnings.some((w) => w.includes("No roster")));
  });
});

describe("historical usage accounting", () => {
  // Stage snapshots on Jan 2 and Jan 5, workflow total on Jan 6, reopened stage on Jan 8.
  const ledger = () =>
    single(
      started("2026-01-02T00:00:00Z"),
      stageDone("2026-01-02T01:00:00Z", "requirements-analysis", usage(10, 100, 1000, 10, "1.00")),
      stageDone("2026-01-05T01:00:00Z", "code-generation", usage(10, 100, 1000, 10, "1.00")),
      workflowDone("2026-01-06T01:00:00Z", usage(25, 250, 2500, 25, "2.50")),
      stageDone("2026-01-08T01:00:00Z", "code-generation", usage(20, 200, 2000, 20, "2.00")),
    );

  it("never sums cumulative or overlapping stage and workflow snapshots", () => {
    const r = ledger();
    const all = generatePeriodReport(r, "all").project.usage;
    // Lifetime: the reopened stage sum (1.00 + 2.00) beats the workflow total (2.50).
    assert.equal(r.intents[0].usage?.costUsd, 3);
    assert.equal(cost(all), 3, "all history equals the lifetime figure");
    assert.equal(tokens(all), 3 * 1120);
    assert.deepEqual(all.flags, []);
  });

  it("telescopes: consecutive periods add up to the lifetime total", () => {
    const r = ledger();
    const parts = [
      ["2026-01-01", "2026-01-03"],
      ["2026-01-04", "2026-01-05"],
      ["2026-01-06", "2026-01-06"],
      ["2026-01-07", "2026-01-31"],
    ].map(([from, to]) => period(r, from, to).project.usage);
    assert.deepEqual(parts.map(cost), [1, 1, 0.5, 0.5]);
    assert.equal(
      parts.reduce((n, u) => n + (tokens(u) ?? 0), 0),
      tokens(generatePeriodReport(r, "all").project.usage),
    );
    assert.ok(
      parts.slice(1).every((u) => !u.flags.includes("baseline_missing")),
      "earlier snapshots are the baseline",
    );
  });

  it("keeps redacted stage names distinct when accounting period usage", () => {
    const r = single(
      stageDone("2026-01-02T01:00:00Z", "Stage one: secret", usage(1, 1, 1, 1, "1.00")),
      stageDone("2026-01-05T01:00:00Z", "Stage two: secret", usage(1, 1, 1, 1, "2.00")),
    );
    assert.deepEqual(
      r.history.usage_snapshots.map((s) => [s.stage, s.stage_key]),
      [
        [null, "#1"],
        [null, "#2"],
      ],
    );
    assert.equal(cost(generatePeriodReport(r, "all").project.usage), 3, "both stages count, as in the lifetime total");
    assert.equal(cost(period(r, "2026-01-04", "2026-01-05").project.usage), 2);
  });

  it("reports genuine zero, distinct from unavailable usage", () => {
    const r = single(
      stageDone("2026-01-02T01:00:00Z", "a", usage(1, 1, 1, 1, "1.00")),
      stageDone("2026-01-05T01:00:00Z", "a", usage(1, 1, 1, 1, "1.00")),
      session("2026-01-09T01:00:00Z"),
    );
    const zero = period(r, "2026-01-04", "2026-01-05").project.usage;
    assert.deepEqual(zero.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0, hasUnpriced: false });
    assert.deepEqual(zero.flags, []);
    const pending = period(r, "2026-01-09", "2026-01-09").project.usage;
    assert.equal(pending.usage, null, "activity without a snapshot is unavailable, not 0");
    assert.deepEqual(pending.flags, ["usage_pending"]);
  });

  it("flags activity after the last snapshot and a missing baseline", () => {
    const r = single(
      session("2026-01-02T00:00:00Z"),
      stageDone("2026-01-05T01:00:00Z", "a", usage(1, 1, 1, 1, "1.00")),
      session("2026-01-05T02:00:00Z"),
    );
    const p = period(r, "2026-01-04", "2026-01-06").project.usage;
    assert.equal(cost(p), 1);
    assert.equal(p.partial, true);
    assert.deepEqual(p.flags, ["baseline_missing", "usage_pending"]);
  });

  it("stays partial while a completed stage has no snapshot, even after another stage's", () => {
    const r = single(
      stageDone("2026-01-02T01:00:00Z", "a"),
      stageDone("2026-01-03T01:00:00Z", "b", usage(1, 1, 1, 1, "1.00")),
      stageDone("2026-01-08T01:00:00Z", "a", usage(2, 2, 2, 2, "2.00")),
    );
    const early = period(r, "2026-01-01", "2026-01-05").project.usage;
    assert.equal(cost(early), 1);
    assert.equal(early.partial, true);
    assert.deepEqual(early.flags, ["usage_missing"]);
    const all = generatePeriodReport(r, "all").project.usage;
    assert.deepEqual(all.flags, [], "a later snapshot for the same stage covers it");
    assert.equal(cost(all), 3);
    // A workflow that completes without usage isn't covered by stage snapshots either.
    const wf = single(
      workflowDone("2026-01-02T01:00:00Z"),
      stageDone("2026-01-02T02:00:00Z", "a", usage(1, 1, 1, 1, "1.00")),
    );
    assert.deepEqual(period(wf, "2026-01-02", "2026-01-02").project.usage.flags, ["usage_missing"]);
  });

  it("covers earlier stages when the workflow snapshot supplies the total", () => {
    const missing = stageDone("2026-01-02T01:00:00Z", "a");
    const workflow = workflowDone("2026-01-02T02:00:00Z", usage(2, 2, 2, 2, "2.00"));
    const covered = generatePeriodReport(single(missing, workflow), "all").project.usage;
    assert.equal(cost(covered), 2);
    assert.deepEqual(covered.flags, []);

    const reopened = stageDone("2026-01-02T03:00:00Z", "a");
    const uncovered = generatePeriodReport(single(missing, workflow, reopened), "all").project.usage;
    assert.deepEqual(uncovered.flags, ["usage_missing", "usage_pending"]);

    const largerStage = stageDone("2026-01-02T01:30:00Z", "b", usage(3, 3, 3, 3, "3.00"));
    const stageTotal = generatePeriodReport(single(missing, largerStage, workflow), "all").project.usage;
    assert.equal(cost(stageTotal), 3);
    assert.deepEqual(stageTotal.flags, ["usage_missing"]);
  });

  it("flags usage without a baseline for the scope that contributes it", () => {
    const missing = stageDone("2026-01-02T01:00:00Z", "a");
    const otherStage = stageDone("2026-01-02T02:00:00Z", "b", usage(1, 1, 1, 1, "1.00"));
    const first = stageDone("2026-01-05T01:00:00Z", "a", usage(2, 2, 2, 2, "2.00"));
    const gap = period(single(missing, otherStage, first), "2026-01-05", "2026-01-05").project.usage;
    assert.equal(cost(gap), 2);
    assert.deepEqual(gap.flags, ["baseline_missing"]);

    const workflow = workflowDone("2026-01-02T03:00:00Z", usage(1, 1, 1, 1, "1.00"));
    const covered = period(single(missing, otherStage, workflow, first), "2026-01-05", "2026-01-05").project.usage;
    assert.equal(cost(covered), 2);
    assert.deepEqual(covered.flags, []);

    const newWorkflow = workflowDone("2026-01-05T01:00:00Z", usage(3, 3, 3, 3, "3.00"));
    const aggregate = period(single(missing, otherStage, newWorkflow), "2026-01-05", "2026-01-05").project.usage;
    assert.equal(cost(aggregate), 2);
    assert.deepEqual(aggregate.flags, ["baseline_missing"]);
  });

  it("uses audit order to match completions and snapshots at the same timestamp", () => {
    const at = "2026-01-02T01:00:00Z";
    const missing = stageDone(at, "a");
    const recorded = stageDone(at, "a", usage(1, 1, 1, 1, "1.00"));
    const workflow = workflowDone(at, usage(1, 1, 1, 1, "1.00"));
    for (const snapshot of [recorded, workflow]) {
      const earlier = generatePeriodReport(single(missing, snapshot), "all").project.usage;
      const later = generatePeriodReport(single(snapshot, missing), "all").project.usage;
      assert.deepEqual(earlier.flags, []);
      assert.deepEqual(later.flags, ["usage_missing"]);
    }

    const oldReport = single(missing, recorded);
    assert.deepEqual(
      oldReport.history.events.map((event) => event.record_index),
      [0, 1],
    );
    assert.equal(oldReport.history.usage_snapshots[0].record_index, 1);
    for (const row of [...oldReport.history.events, ...oldReport.history.usage_snapshots]) delete row.record_index;
    assert.deepEqual(generatePeriodReport(oldReport, "all").project.usage.flags, ["usage_missing"]);
    oldReport.history.events.shift();
    assert.deepEqual(generatePeriodReport(oldReport, "all").project.usage.flags, []);
  });

  it("detects a drop in any single counter, not just the token total", () => {
    // Totals rise at every step (200 -> 215 -> 330), but input falls from 100 to 5.
    const blocks = [
      workflowDone("2026-01-02T01:00:00Z", usage(100, 100, 0, 0, "1.00")),
      workflowDone("2026-01-05T01:00:00Z", usage(5, 210, 0, 0, "1.10")),
      workflowDone("2026-01-06T01:00:00Z", usage(110, 220, 0, 0, "1.20")),
    ];
    const withBaseline = period(single(...blocks), "2026-01-04", "2026-01-06").project.usage;
    assert.equal(withBaseline.usage, null);
    assert.deepEqual(withBaseline.flags, ["ledger_reset"]);
    const noBaseline = generatePeriodReport(single(...blocks), "all").project.usage;
    assert.deepEqual(noBaseline.flags, ["usage_decreased"]);
    assert.equal(noBaseline.partial, true);
  });

  it("does not reconstruct usage across a ledger reset", () => {
    const r = single(
      stageDone("2026-01-02T01:00:00Z", "a", usage(10, 10, 10, 10, "5.00")),
      stageDone("2026-01-05T01:00:00Z", "a", usage(1, 1, 1, 1, "0.50")),
    );
    const reset = period(r, "2026-01-04", "2026-01-06").project.usage;
    assert.equal(reset.usage, null);
    assert.deepEqual(reset.flags, ["ledger_reset"]);
    // Without a baseline the latest snapshot is used, exactly as the lifetime accounting does.
    const all = generatePeriodReport(r, "all").project.usage;
    assert.equal(cost(all), r.intents[0].usage?.costUsd);
    assert.deepEqual(all.flags, ["usage_decreased"]);
  });

  it("ignores snapshots without a stage identity when accounting period usage", () => {
    const r = single(
      workflowDone("2026-01-02T01:00:00Z", usage(100, 0, 0, 0, "1.00")),
      stageDone("2026-01-03T01:00:00Z", "", usage(10, 0, 0, 0, "0.10")),
      stageDone("2026-01-05T01:00:00Z", "", usage(5, 0, 0, 0, "0.05")),
      workflowDone("2026-01-05T02:00:00Z", usage(120, 0, 0, 0, "1.20")),
    );
    const delta = period(r, "2026-01-05", "2026-01-05").project.usage;
    assert.equal(tokens(delta), 20);
    assert.equal(cost(delta), 0.2);
    assert.equal(delta.partial, false);
    assert.deepEqual(delta.flags, []);

    const unnamedOnly = period(r, "2026-01-03", "2026-01-03").project.usage;
    assert.deepEqual(unnamedOnly, { usage: null, partial: true, flags: ["usage_pending"] });
    assert.equal(r.history.usage_snapshots.filter((s) => s.scope === "stage" && s.stage_key === null).length, 2);
  });

  it("marks inconsistent snapshots instead of reporting negative usage", () => {
    const r = single(
      stageDone("2026-01-02T01:00:00Z", "a", usage(10, 10, 10, 10, "1.00")),
      // Another stage completes with a lower cost snapshot: total tokens rise, cost falls.
      stageDone("2026-01-05T01:00:00Z", "b", usage(1, 1, 1, 1, "0.00")),
      workflowDone("2026-01-05T02:00:00Z", usage(11, 11, 11, 11, "0.90")),
    );
    const p = period(r, "2026-01-04", "2026-01-06").project.usage;
    assert.equal(p.usage, null);
    assert.deepEqual(p.flags, ["inconsistent_snapshots"]);
  });

  it("keeps unpriced usage unpriced", () => {
    const r = single(
      stageDone("2026-01-02T01:00:00Z", "a", usage(1, 1, 1, 1, "1.00")),
      stageDone("2026-01-05T01:00:00Z", "b", usage(1, 1, 1, 1, "null")),
    );
    const p = period(r, "2026-01-04", "2026-01-06").project.usage;
    assert.equal(tokens(p), 4);
    assert.equal(p.usage?.costUsd, 0, "only the priced part of the ledger is costed");
    assert.equal(p.usage?.hasUnpriced, true);
  });
});

describe("implementations and reconciliation", () => {
  const repo = () =>
    new TestRepo()
      .write(
        "aidlc/spaces/default/intents/intents.json",
        registry([{ uuid: "u-1", slug: "one", dirName: "i1", status: "complete" }]),
      )
      .write(
        intentAudit("i1", "a.md"),
        shard(
          started("2026-01-10T00:00:00Z"),
          stageDone("2026-01-10T01:00:00Z", "requirements-analysis", usage(1, 1, 1, 1, "1.00")),
          stageDone("2026-02-03T01:00:00Z", "code-generation", usage(2, 2, 2, 2, "2.00")),
          workflowDone("2026-02-04T01:00:00Z", usage(3, 3, 3, 3, "3.00")),
        ),
      )
      .commit(DEV_A, "feat: a")
      .write(
        intentAudit("i1", "b.md"),
        shard(
          session("2026-02-02T00:00:00Z"),
          stageDone("2026-02-02T01:00:00Z", "build-and-test", usage(1, 1, 1, 1, "0.40")),
        ),
      )
      .commit(DEV_B, "feat: b")
      .write(intentAudit("i1", "shared.md"), shard(stageDone("2026-02-05T01:00:00Z", "x", usage(1, 1, 1, 1, "0.25"))))
      .commit(DEV_A, "feat: shared")
      .write(
        intentAudit("i1", "shared.md"),
        shard(
          stageDone("2026-02-05T01:00:00Z", "x", usage(1, 1, 1, 1, "0.25")),
          block("Human Turn", { Timestamp: "2026-02-05T02:00:00Z", Event: "HUMAN_TURN" }),
        ),
      )
      .commit(DEV_B, "feat: shared 2")
      .write(intentAudit("i2", "a.md"), shard(started("2026-01-12T00:00:00Z")))
      .commit(DEV_A, "feat: i2");

  it("includes implementations started earlier and separates current status from period activity", () => {
    const p = period(build(repo()), "2026-02-01", "2026-02-28");
    assert.deepEqual(
      p.implementations.map((i) => i.dir_name),
      ["i1"],
      "i2 had no activity in the period",
    );
    const i = p.implementations[0];
    assert.equal(i.intent_id, "u-1");
    assert.equal(i.current_status, "complete");
    assert.equal(i.started_before_period, true);
    assert.equal(i.completed_in_period, true);
    assert.equal(i.milestones.workflows_started, 0);
    assert.equal(i.milestones.workflows_completed, 1);
    assert.deepEqual(i.contributors, ["Dev A", "Dev B"]);
    assert.deepEqual(
      i.stages.map((s) => [s.stage, s.completed]),
      [
        ["build-and-test", 1],
        ["code-generation", 1],
        ["x", 1],
      ],
    );
    assert.equal(p.project.implementations_completed, 1);
    assert.equal(p.developers.find((d) => d.developer === "Dev A")?.implementations_completed, 1);
  });

  it("reconciles project, implementation, developer and ambiguous usage", () => {
    const r = build(repo());
    const p = period(r, "2026-02-01", "2026-02-28");
    const i = p.implementations[0];
    // Dev A: 3.00 - 1.00 baseline; Dev B: 0.40; ambiguous shared file: 0.25.
    assert.deepEqual(
      i.by_developer.map((d) => [d.developer, d.attribution, cost(d.usage)]),
      [
        ["(ambiguous)", "ambiguous", 0.25],
        ["Dev A", "attributed", 2],
        ["Dev B", "attributed", 0.4],
      ],
    );
    assert.equal(cost(i.usage), 2.65);
    assert.equal(cost(p.project.usage), 2.65);
    assert.equal(cost(p.project.ambiguous_usage), 0.25);
    assert.equal(p.project.unattributed_usage.usage, null);
    const devTotal = p.developers.reduce((n, d) => n + (cost(d.usage) ?? 0), 0);
    assert.equal(Math.round((devTotal + 0.25) * 100) / 100, cost(p.project.usage));
    assert.equal(p.project.data_quality.ambiguous_events, 2);
    // Period vs lifetime stay separate fields.
    assert.equal(i.lifetime_usage?.costUsd, 3.65);
    const before = period(r, "2026-01-01", "2026-01-31").project.usage;
    assert.equal(Math.round(((cost(before) ?? 0) + (cost(p.project.usage) ?? 0)) * 100) / 100, 3.65);
  });
});

describe("real-format fixture and portability", () => {
  it("reproduces lifetime usage for all history on the sanitised AI-DLC fixture", () => {
    const text = readFileSync(new URL("./fixtures/real-format/dev-a-laptop-0a1b2c3d4e5f.md", import.meta.url), "utf8");
    const r = build(new TestRepo().write(intentAudit("i1", "dev-a-laptop.md"), text).commit(DEV_A, "feat: a"));
    const all = generatePeriodReport(r, "all");
    assert.deepEqual(all.project.usage.usage, r.intents[0].usage);
    assert.deepEqual(all.project.usage.flags, []);
    assert.equal(all.project.events, 1224);
    assert.equal(all.project.milestones.stages_completed, 12);
    assert.equal(all.project.implementations_completed, 1);
    assert.equal(all.developers[0].active_days, 3);
    // Split at a day boundary: the two halves add up to the lifetime tokens.
    const first = period(r, "2026-02-02", "2026-02-03").project.usage;
    const second = period(r, "2026-02-04", "2026-02-07").project.usage;
    assert.deepEqual(second.flags, []);
    assert.equal((tokens(first) ?? 0) + (tokens(second) ?? 0), tokens(all.project.usage));
  });

  it("keeps the analytics free of Node.js imports so browsers can reuse them", () => {
    for (const file of ["analytics.ts", "accounting.ts", "dates.ts", "metadata.ts"]) {
      const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
      const imports = [...source.matchAll(/^import .* from "([^"]+)";$/gm)].map((m) => m[1]);
      assert.ok(
        imports.every((i) => ["./types.ts", "./accounting.ts", "./dates.ts", "./metadata.ts"].includes(i)),
        `${file} imports ${imports.join(", ")}`,
      );
    }
  });
});
