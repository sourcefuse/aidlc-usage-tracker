// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

// Focused tests for `buildHistory`, using in-memory audit records instead of git repositories.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { accountShard, addUsage, tokenTotal } from "../src/accounting.ts";
import { buildHistory, People, type Shard } from "../src/report.ts";
import type { AuditEvent, History, HistoryUsageSnapshot, Identity, RosterMember, Usage } from "../src/types.ts";

const u = (tokens: number, cost: number | null = tokens / 100): Usage => ({
  input: tokens,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  costUsd: cost,
  hasUnpriced: false,
});

/** Events get their array position as `index` unless one is given. */
function events(...rows: [string, string, (string | null)?, (Usage | null)?, number?][]): AuditEvent[] {
  return rows.map(([timestamp, event, stage = null, usage = null, index], i) => ({
    timestamp,
    event,
    stage,
    usage,
    index: index ?? i,
  }));
}

const person = (name: string, email: string, login: string | null = null): Identity => ({
  key: login ? `github:${login.toLowerCase()}` : email,
  email,
  login,
  name,
});
const DEV_A = person("Dev A", "dev.a@example.com");
const DEV_B = person("Dev B", "dev.b@example.com");

function shard(path: string, evs: AuditEvent[], authors: Identity[] = [DEV_A], intentDir: string | null = "i1"): Shard {
  return {
    path,
    space: "default",
    intentDir,
    events: evs,
    account: accountShard(evs),
    authors,
    attribution: authors.length === 1 ? "attributed" : authors.length > 1 ? "ambiguous" : "unattributed",
  };
}

function history(shards: Shard[], roster: RosterMember[] | null = null): History {
  return buildHistory(shards, new People(roster), new Map(), [], roster !== null);
}

/** The reconciliation rule documented in the README, applied to one audit file's snapshots. */
function reconcile(snapshots: HistoryUsageSnapshot[]): Usage | null {
  let workflow: Usage | null = null;
  const latestStage = new Map<string, Usage>();
  for (const s of snapshots) {
    if (s.scope === "workflow") workflow = s.usage;
    else if (s.stage_key !== null) latestStage.set(s.stage_key, s.usage);
  }
  let stages: Usage | null = null;
  for (const usage of latestStage.values()) stages = addUsage(stages, usage);
  if (!workflow) return stages;
  return stages && tokenTotal(stages) > tokenTotal(workflow) ? stages : workflow;
}

describe("buildHistory", () => {
  it("splits activity days exactly at UTC midnight", () => {
    const h = history([
      shard(
        "a.md",
        events(
          ["2026-01-01T00:00:00.000Z", "SESSION_STARTED"],
          ["2026-01-01T23:59:59.999Z", "HUMAN_TURN"],
          ["2026-01-02T00:00:00.000Z", "SESSION_RESUMED"],
        ),
      ),
    ]);
    assert.deepEqual(
      h.activity_days.map((d) => [d.day, d.events, d.first_at, d.last_at]),
      [
        ["2026-01-01", 2, "2026-01-01T00:00:00.000Z", "2026-01-01T23:59:59.999Z"],
        ["2026-01-02", 1, "2026-01-02T00:00:00.000Z", "2026-01-02T00:00:00.000Z"],
      ],
    );
    assert.equal(h.first_event_at, "2026-01-01T00:00:00.000Z");
    assert.equal(h.last_event_at, "2026-01-02T00:00:00.000Z");
    assert.deepEqual(
      h.events.map((e) => e.event),
      ["SESSION_STARTED", "SESSION_RESUMED"],
      "only session and lifecycle events are kept individually",
    );
  });

  it("orders equal timestamps by position in the file, then by audit file order", () => {
    const at = "2026-01-05T10:00:00.000Z";
    const h = history([
      shard(
        "a.md",
        // Listed out of order: the record position (`index`) decides, not array order.
        events(
          [at, "STAGE_COMPLETED", "design", u(20), 1],
          [at, "STAGE_COMPLETED", "design", u(10), 0],
          [at, "WORKFLOW_COMPLETED", null, u(25), 2],
        ),
      ),
      shard("b.md", events([at, "STAGE_COMPLETED", "build", u(5)]), [DEV_B]),
      shard("c.md", events(["2026-01-05T09:00:00.000Z", "STAGE_COMPLETED", "plan", u(1)])),
    ]);
    assert.deepEqual(
      h.usage_snapshots.map((s) => [s.audit_file, s.scope, s.stage, s.usage.input]),
      [
        ["c.md", "stage", "plan", 1],
        ["a.md", "stage", "design", 10],
        ["a.md", "stage", "design", 20],
        ["a.md", "workflow", null, 25],
        ["b.md", "stage", "build", 5],
      ],
    );
    assert.deepEqual(
      h.events.map((e) => [e.audit_file, e.event, e.developer]),
      [
        ["c.md", "STAGE_COMPLETED", "Dev A"],
        ["a.md", "STAGE_COMPLETED", "Dev A"],
        ["a.md", "STAGE_COMPLETED", "Dev A"],
        ["a.md", "WORKFLOW_COMPLETED", "Dev A"],
        ["b.md", "STAGE_COMPLETED", "Dev B"],
      ],
    );
  });

  it("groups snapshots by stage_key, keeping redacted stages apart", () => {
    const h = history([
      shard(
        "a.md",
        events(
          ["2026-01-01T00:00:00.000Z", "STAGE_STARTED", "Secret stage: alpha"],
          ["2026-01-01T01:00:00.000Z", "STAGE_COMPLETED", "Secret stage: alpha", u(10)],
          ["2026-01-01T02:00:00.000Z", "STAGE_COMPLETED", "Secret stage: beta", u(20)],
          ["2026-01-01T03:00:00.000Z", "STAGE_COMPLETED", "Secret stage: alpha", u(15)],
          ["2026-01-01T04:00:00.000Z", "STAGE_COMPLETED", "code-generation", u(5)],
          ["2026-01-01T05:00:00.000Z", "STAGE_COMPLETED", "no-usage"],
          ["2026-01-01T06:00:00.000Z", "WORKFLOW_COMPLETED", null, u(30)],
        ),
      ),
      // Keys are per file: the same redacted name starts again at #1 elsewhere.
      shard("b.md", events(["2026-01-02T00:00:00.000Z", "STAGE_COMPLETED", "Secret stage: beta", u(7)])),
    ]);
    assert.deepEqual(
      h.usage_snapshots.map((s) => [s.audit_file, s.scope, s.stage, s.stage_key, s.usage.input]),
      [
        ["a.md", "stage", null, "#1", 10],
        ["a.md", "stage", null, "#2", 20],
        ["a.md", "stage", null, "#1", 15],
        ["a.md", "stage", "code-generation", "code-generation", 5],
        ["a.md", "workflow", null, null, 30],
        ["b.md", "stage", null, "#1", 7],
      ],
      "a stage completion without usage records no snapshot",
    );
    assert.deepEqual(
      h.events.filter((e) => e.audit_file === "a.md").map((e) => [e.event, e.stage, e.stage_key]),
      [
        ["STAGE_STARTED", null, "#1"],
        ["STAGE_COMPLETED", null, "#1"],
        ["STAGE_COMPLETED", null, "#2"],
        ["STAGE_COMPLETED", null, "#1"],
        ["STAGE_COMPLETED", "code-generation", "code-generation"],
        ["STAGE_COMPLETED", "no-usage", "no-usage"],
        ["WORKFLOW_COMPLETED", null, null],
      ],
    );
    assert.ok(!JSON.stringify(h).includes("Secret"), "redacted names never appear");
  });

  it("reproduces each file's accounted total with the documented reconciliation rule", () => {
    const cases = [
      // Stages larger than the workflow (redacted stages included): stages win.
      events(
        ["2026-01-01T01:00:00.000Z", "STAGE_COMPLETED", "Secret: a", u(10)],
        ["2026-01-01T02:00:00.000Z", "STAGE_COMPLETED", "Secret: b", u(20)],
        ["2026-01-01T03:00:00.000Z", "WORKFLOW_COMPLETED", null, u(25)],
      ),
      // A tie: the workflow wins.
      events(
        ["2026-01-01T01:00:00.000Z", "STAGE_COMPLETED", "plan", u(10, 1)],
        ["2026-01-01T02:00:00.000Z", "WORKFLOW_COMPLETED", null, u(10, 2)],
      ),
      // Workflow larger, with a repeated stage snapshot: latest per stage only.
      events(
        ["2026-01-01T01:00:00.000Z", "STAGE_COMPLETED", "plan", u(10)],
        ["2026-01-01T02:00:00.000Z", "STAGE_COMPLETED", "plan", u(12)],
        ["2026-01-01T03:00:00.000Z", "WORKFLOW_COMPLETED", null, u(40)],
      ),
      // Stages only.
      events(["2026-01-01T01:00:00.000Z", "STAGE_COMPLETED", "plan", u(3)]),
    ];
    const shards = cases.map((evs, i) => shard(`f${i}.md`, evs));
    const h = history(shards);
    for (const s of shards) {
      const mine = h.usage_snapshots.filter((x) => x.audit_file === s.path);
      assert.deepEqual(reconcile(mine), s.account.total, s.path);
    }
    assert.equal(shards[1].account.total?.costUsd, 2, "tie goes to the workflow");
  });

  it("keeps roster members who share a name separate", () => {
    const roster: RosterMember[] = [
      { name: "Alex", github: "alex-one", emails: [] },
      { name: "Alex", github: "alex-two", emails: [] },
      { name: "Sam", github: null, emails: ["sam@example.com"] },
    ];
    const one = person("Alex", "1+alex-one@users.noreply.github.com", "alex-one");
    const two = person("Alex", "2+alex-two@users.noreply.github.com", "alex-two");
    const people = new People(roster);
    const h = buildHistory(
      [
        shard("one.md", events(["2026-01-01T00:00:00.000Z", "SESSION_STARTED"]), [one]),
        shard("two.md", events(["2026-01-02T00:00:00.000Z", "SESSION_STARTED"]), [two]),
      ],
      people,
      new Map(),
      [],
      true,
    );
    assert.deepEqual(
      h.events.map((e) => [e.audit_file, e.developer, e.developer_id]),
      [
        ["one.md", "Alex (alex-one)", "github:alex-one"],
        ["two.md", "Alex (alex-two)", "github:alex-two"],
      ],
    );
    assert.deepEqual(
      [...people.entries].map(([id, e]) => [id, e.label]),
      [
        ["github:alex-one", "Alex (alex-one)"],
        ["github:alex-two", "Alex (alex-two)"],
        ["sam@example.com", "Sam"],
      ],
    );
  });

  it("never lets a display label clash merge people", () => {
    // A fallback label that is already a roster name must not overwrite that member.
    const roster: RosterMember[] = [
      { name: "Alex (#3)", github: "alex-three", emails: [] },
      { name: "Alex (alex-one)", github: "alex-zero", emails: [] },
      { name: "Alex", github: "alex-one", emails: [] },
      { name: "Alex", github: "alex-two", emails: [] },
    ];
    const people = new People(roster);
    const ids = ["alex-three", "alex-zero", "alex-one", "alex-two"].map((login, i) =>
      people.resolve(person("Alex", `${i}+${login}@users.noreply.github.com`, login)),
    );
    assert.deepEqual(ids, ["github:alex-three", "github:alex-zero", "github:alex-one", "github:alex-two"]);
    const labels = ids.map((id) => people.label(id));
    assert.equal(new Set(labels).size, 4, `labels are unique: ${labels.join(", ")}`);
    assert.equal(people.entries.size, 4);
  });

  it("gives non-roster people with a taken name their own entry", () => {
    const people = new People([{ name: "Dev A", github: null, emails: ["lead@example.com"] }]);
    const a = people.resolve(DEV_A);
    assert.equal(a, "dev.a@example.com");
    assert.equal(people.label(a), "dev.a@example.com", "the roster member keeps the name");
    assert.equal(people.label(people.resolve(person("Lead", "lead@example.com"))), "Dev A");
  });

  it("derives roster ids from the GitHub identity, independent of email order", () => {
    const id = (emails: string[], github: string | null = null) =>
      [...new People([{ name: "Pat", github, emails }]).entries.keys()][0];
    assert.equal(id(["b@example.com", "a@example.com"]), id(["a@example.com", "b@example.com"]));
    assert.equal(id(["b@example.com", "a@example.com"]), "a@example.com");
    assert.equal(id(["pat@example.com", "123+Pat-GH@users.noreply.github.com"]), "github:pat-gh");
    assert.equal(id(["pat@example.com"], "Pat-GH"), "github:pat-gh");
    // The login from a noreply email also matches commits made under another noreply address.
    const people = new People([{ name: "Pat", github: null, emails: ["123+pat-gh@users.noreply.github.com"] }]);
    const commit = person("Pat (laptop)", "pat-gh@users.noreply.github.com", "pat-gh");
    assert.equal(people.resolve(commit), "github:pat-gh");
    assert.equal(people.label("github:pat-gh"), "Pat");
    assert.equal(people.entries.size, 1);
  });

  it("keeps ids unique for same-name roster members without a login or email", () => {
    const people = new People([
      { name: "Kim", github: null, emails: [] },
      { name: "Kim", github: null, emails: [] },
    ]);
    assert.deepEqual(
      [...people.entries].map(([id, e]) => [id, e.label]),
      [
        ["roster:Kim", "Kim"],
        ["roster:Kim#2", "Kim (#2)"],
      ],
    );
  });
});
