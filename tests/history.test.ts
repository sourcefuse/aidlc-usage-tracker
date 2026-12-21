// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  AidlcWorkspace,
  AMBIGUOUS,
  buildReport,
  type Report,
  type RosterMember,
  renderCsvs,
  UNATTRIBUTED,
} from "../src/index.ts";
import {
  block,
  CANARY,
  DEV_A,
  DEV_B,
  humanTurn,
  intentAudit,
  LEAD,
  registry,
  session,
  shard,
  spaceAudit,
  stageDone,
  started,
  TestRepo,
  usage,
  workflowDone,
} from "./helpers.ts";

// A deliberately narrow period: history must ignore it.
const SINCE = new Date("2026-02-01T00:00:00Z");
const UNTIL = new Date("2026-02-02T00:00:00Z");
const report = (repo: TestRepo, roster: RosterMember[] | null = null): Report =>
  buildReport(AidlcWorkspace.open(repo.dir), { since: SINCE, until: UNTIL, roster });
const otherSpaceAudit = (intent: string, file: string) => `aidlc/spaces/platform/intents/${intent}/audit/${file}`;

describe("history", () => {
  it("retains activity from all dates, across developers, spaces and a shared intent", () => {
    const repo = new TestRepo()
      .write(
        "aidlc/spaces/default/intents/intents.json",
        registry([{ uuid: "u-shared", slug: "shared", dirName: "shared", status: "in-flight" }]),
      )
      .write(
        intentAudit("shared", "dev-a.md"),
        shard(
          session("2025-06-01T09:00:00Z"),
          started("2025-06-01T09:01:00Z"),
          stageDone("2025-06-01T10:00:00Z", "requirements-analysis", usage(1, 1, 1, 1, "1.00")),
        ),
      )
      .commit(DEV_A, "feat: a")
      .write(
        intentAudit("shared", "dev-b.md"),
        shard(session("2026-01-15T09:00:00Z"), stageDone("2026-01-15T10:00:00Z", "code-generation")),
      )
      .commit(DEV_B, "feat: b")
      .write(otherSpaceAudit("infra", "dev-b.md"), shard(session("2026-02-10T09:00:00Z")))
      .commit(DEV_B, "feat: infra");
    const h = report(repo).history;

    assert.equal(h.first_event_at, "2025-06-01T09:00:00.000Z");
    assert.equal(h.last_event_at, "2026-02-10T09:00:00.000Z");
    assert.deepEqual(
      h.events.map((e) => [e.at.slice(0, 10), e.developer_id, e.space, e.intent_id, e.event, e.stage]),
      [
        ["2025-06-01", "dev.a@example.com", "default", "u-shared", "SESSION_STARTED", null],
        ["2025-06-01", "dev.a@example.com", "default", "u-shared", "WORKFLOW_STARTED", null],
        ["2025-06-01", "dev.a@example.com", "default", "u-shared", "STAGE_COMPLETED", "requirements-analysis"],
        ["2026-01-15", "dev.b@example.com", "default", "u-shared", "SESSION_STARTED", null],
        ["2026-01-15", "dev.b@example.com", "default", "u-shared", "STAGE_COMPLETED", "code-generation"],
        ["2026-02-10", "dev.b@example.com", "platform", "infra", "SESSION_STARTED", null],
      ],
    );
    assert.deepEqual(
      h.developers.map((d) => [d.developer_id, d.developer, d.first_activity]),
      [
        ["dev.a@example.com", "Dev A", "2025-06-01T09:00:00.000Z"],
        ["dev.b@example.com", "Dev B", "2026-01-15T09:00:00.000Z"],
      ],
    );
    assert.equal(h.roster_configured, false);
  });

  it("counts every event type in activity_days and splits days at UTC midnight", () => {
    const repo = new TestRepo()
      .write(
        intentAudit("i1", "a.md"),
        shard(
          humanTurn("2026-01-10T23:59:59Z"),
          block("Sensor", { Timestamp: "2026-01-10T23:59:59.999Z", Event: "SENSOR_PASSED" }),
          humanTurn("2026-01-11T00:00:00Z"),
          // Offset timestamps are normalised to UTC before bucketing.
          humanTurn("2026-01-11T01:30:00+02:00"),
        ),
      )
      .commit(DEV_A, "feat: a");
    const h = report(repo).history;
    assert.deepEqual(h.events, [], "free-form activity is not a milestone event");
    assert.deepEqual(
      h.activity_days.map((d) => [d.day, d.events, d.first_at, d.last_at, d.developer_id]),
      [
        // 01:30+02:00 is 23:30Z on the 10th, so it lands on the 10th and becomes first_at.
        ["2026-01-10", 3, "2026-01-10T23:30:00.000Z", "2026-01-10T23:59:59.999Z", "dev.a@example.com"],
        ["2026-01-11", 1, "2026-01-11T00:00:00.000Z", "2026-01-11T00:00:00.000Z", "dev.a@example.com"],
      ],
    );
  });

  it("keeps repeated and reopened usage snapshots without changing cumulative accounting", () => {
    const repo = new TestRepo()
      .write(
        intentAudit("i1", "a.md"),
        shard(
          started("2026-01-02T00:00:00Z"),
          stageDone("2026-01-02T01:00:00Z", "code-generation", usage(10, 100, 1000, 10, "1.00")),
          stageDone("2026-01-02T02:00:00Z", "code-generation", usage(20, 200, 2000, 20, "2.00")),
          workflowDone("2026-01-02T03:00:00Z", usage(25, 250, 2500, 25, "2.50")),
          // Reopened after completion.
          stageDone("2026-01-05T01:00:00Z", "code-generation", usage(30, 300, 3000, 30, "3.00")),
        ),
      )
      .commit(DEV_A, "feat: a");
    const r = report(repo);
    assert.deepEqual(
      r.history.usage_snapshots.map((s) => [s.at.slice(0, 13), s.scope, s.stage, s.usage.costUsd, s.audit_file]),
      [
        ["2026-01-02T01", "stage", "code-generation", 1, intentAudit("i1", "a.md")],
        ["2026-01-02T02", "stage", "code-generation", 2, intentAudit("i1", "a.md")],
        ["2026-01-02T03", "workflow", null, 2.5, intentAudit("i1", "a.md")],
        ["2026-01-05T01", "stage", "code-generation", 3, intentAudit("i1", "a.md")],
      ],
    );
    assert.equal(r.history.events.filter((e) => e.event === "STAGE_COMPLETED").length, 3);
    // The existing lifetime accounting is unchanged: latest stage snapshot wins after reopening.
    assert.equal(r.intents[0].usage?.costUsd, 3);
    assert.deepEqual(r.intents[0].flags, ["reopened", "unregistered"]);
  });

  it("records no snapshot when usage is missing, and keeps unpriced indicators", () => {
    const repo = new TestRepo()
      .write(
        intentAudit("i1", "a.md"),
        shard(
          stageDone("2026-01-02T01:00:00Z", "requirements-analysis"),
          stageDone("2026-01-02T02:00:00Z", "code-generation", usage(1, 1, 1, 1, "null")),
        ),
      )
      .commit(DEV_A, "feat: a");
    const h = report(repo).history;
    assert.equal(h.events.length, 2);
    assert.equal(h.usage_snapshots.length, 1);
    assert.equal(h.usage_snapshots[0].usage.costUsd, null);
    assert.equal(h.usage_snapshots[0].usage.hasUnpriced, true);
  });

  it("keeps roster members without usage visible and uses stable ids", () => {
    const repo = new TestRepo()
      .write(intentAudit("i1", "a.md"), shard(session("2026-01-10T00:00:00Z")))
      .commit({ name: "Dev A (laptop)", email: "12345+dev-a@users.noreply.github.com" }, "feat: a")
      .write(intentAudit("i1", "x.md"), shard(session("2026-01-11T00:00:00Z")))
      .commit({ name: "Stranger", email: "stranger@example.com" }, "feat: x");
    const roster: RosterMember[] = [
      { name: "Alice", github: "Dev-A", emails: [] },
      { name: "Bob", github: null, emails: ["bob@example.com"] },
      { name: "Carol", github: null, emails: [] },
    ];
    const r = report(repo, roster);
    assert.equal(r.history.roster_configured, true);
    assert.deepEqual(
      r.history.developers.map((d) => [d.developer, d.developer_id, d.on_roster, d.last_activity]),
      [
        ["Alice", "github:dev-a", true, "2026-01-10T00:00:00.000Z"],
        ["Bob", "bob@example.com", true, null],
        ["Carol", "roster:Carol", true, null],
        ["Stranger", "stranger@example.com", false, "2026-01-11T00:00:00.000Z"],
      ],
    );
    assert.deepEqual(
      r.developers.map((d) => d.developer_id),
      r.history.developers.map((d) => d.developer_id),
    );
    assert.deepEqual(
      r.history.events.map((e) => e.developer_id),
      ["github:dev-a", "stranger@example.com"],
    );
  });

  it("keeps ambiguous and unattributed records separately identifiable", () => {
    const repo = new TestRepo()
      .write(intentAudit("i1", "shared.md"), shard(session("2026-01-02T00:00:00Z")))
      .commit(DEV_A, "feat: a")
      .write(intentAudit("i1", "shared.md"), shard(session("2026-01-02T00:00:00Z"), session("2026-01-03T00:00:00Z")))
      .commit(DEV_B, "feat: b")
      .write(spaceAudit("bot.md"), shard(session("2026-01-04T00:00:00Z")))
      .commit({ name: "dependabot[bot]", email: "bot@example.com" }, "chore: bot");
    const h = report(repo).history;
    assert.deepEqual(
      h.events.map((e) => [e.developer_id, e.developer, e.attribution, e.intent_id]),
      [
        [null, AMBIGUOUS, "ambiguous", "i1"],
        [null, AMBIGUOUS, "ambiguous", "i1"],
        [null, UNATTRIBUTED, "unattributed", null],
      ],
    );
    assert.deepEqual(h.developers, [], "nobody is guessed");
  });

  it("validates against the sanitised real-format AI-DLC fixture without leaking free text", () => {
    const text = readFileSync(new URL("./fixtures/real-format/dev-a-laptop-0a1b2c3d4e5f.md", import.meta.url), "utf8");
    const repo = new TestRepo().write(intentAudit("i1", "dev-a-laptop-0a1b2c3d4e5f.md"), text).commit(LEAD, "feat: a");
    const r = report(repo);
    const h = r.history;
    // Counts taken independently from the fixture (grep of the Event lines).
    assert.equal(
      h.activity_days.reduce((n, d) => n + d.events, 0),
      1224,
    );
    assert.deepEqual(
      h.activity_days.map((d) => d.day),
      ["2026-02-02", "2026-02-03", "2026-02-07"],
    );
    const count = (event: string) => h.events.filter((e) => e.event === event).length;
    assert.equal(count("STAGE_STARTED"), 18);
    assert.equal(count("STAGE_COMPLETED"), 12);
    assert.equal(count("WORKFLOW_STARTED"), 1);
    assert.equal(count("WORKFLOW_COMPLETED"), 3);
    assert.equal(count("SESSION_RESUMED"), 4);
    assert.equal(h.events.length, 38);
    assert.equal(h.usage_snapshots.filter((s) => s.scope === "stage").length, 9);
    assert.equal(h.usage_snapshots.filter((s) => s.scope === "workflow").length, 3);
    // The latest workflow snapshot is the figure the lifetime accounting reports.
    const latestWorkflow = h.usage_snapshots.filter((s) => s.scope === "workflow").at(-1);
    assert.deepEqual(latestWorkflow?.usage, r.intents[0].usage);

    const files = renderCsvs(r);
    for (const [name, content] of Object.entries(files))
      assert.ok(!content.includes(CANARY), `${name} leaks free text`);
  });

  it("keeps the existing CSV columns unchanged", () => {
    const repo = new TestRepo()
      .write(intentAudit("i1", "a.md"), shard(session("2026-01-02T00:00:00Z")))
      .commit(DEV_A, "feat: a");
    const headers = Object.fromEntries(
      Object.entries(renderCsvs(report(repo)))
        .filter(([name]) => name.endsWith(".csv"))
        .map(([name, content]) => [name, content.split("\n")[0]]),
    );
    assert.deepEqual(headers, {
      "developer-usage.csv":
        "developer,github,emails,roster_status,period_start,period_end,first_activity,last_activity,active_days,sessions,intents_participated_lifetime,intents_completed_lifetime,lifetime_input_tokens,lifetime_output_tokens,lifetime_cache_read_tokens,lifetime_cache_write_tokens,lifetime_est_cost_usd_list_price,lifetime_cost_has_unpriced",
      "implementation-usage.csv":
        "space,intent_id,slug,status,contributors,started_at,completed_at,elapsed_hours,stages_completed,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,est_cost_usd_list_price,cost_has_unpriced,usage_partial,unstaged_tokens,flags",
      "implementation-developer-usage.csv":
        "space,intent_id,slug,developer,attribution,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,est_cost_usd_list_price,cost_has_unpriced",
    });
  });
});
