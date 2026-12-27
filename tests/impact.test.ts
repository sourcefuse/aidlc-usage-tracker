// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  AidlcWorkspace,
  buildImpactReport,
  buildReport,
  escapeHtml,
  generatePeriodReport,
  type ImpactReport,
  jsonForHtml,
  type PeriodRange,
  type Report,
  type RosterMember,
  renderImpactHtml,
} from "../src/index.ts";
import {
  block,
  CANARY,
  DEV_A,
  DEV_B,
  intentAudit,
  type Person,
  registry,
  session,
  shard,
  stageDone,
  started,
  TestRepo,
  usage,
  workflowDone,
} from "./helpers.ts";

const UNTIL = new Date("2026-03-31T23:59:59.999Z");
const build = (repo: TestRepo, roster: RosterMember[] | null = null): Report =>
  JSON.parse(
    JSON.stringify(
      buildReport(AidlcWorkspace.open(repo.dir), { since: new Date("2026-01-01T00:00:00Z"), until: UNTIL, roster }),
    ),
  );
const impact = (r: Report, range: PeriodRange, extra: { hideDeveloperNames?: boolean } = {}): ImpactReport =>
  buildImpactReport(r, range, { project: "Acme portal", generatedAt: "2026-04-01T08:00:00.000Z", ...extra });

const ROSTER: RosterMember[] = [
  { name: "Alice", github: null, emails: [DEV_A.email] },
  { name: "Bob", github: null, emails: [DEV_B.email] },
  { name: "Carol", github: null, emails: ["carol@example.com"] },
];
const OUTSIDER: Person = { name: "Contractor", email: "contractor@example.com" };

/**
 * Dev A completes i1 in January and works on i2 into March; Dev B completes i3 in February;
 * a contractor who is not on the roster completes i4 in March. Carol never uses AI-DLC.
 */
function team(): TestRepo {
  return new TestRepo()
    .write(
      "aidlc/spaces/default/intents/intents.json",
      registry([
        { uuid: "u-1", slug: "checkout-redesign", dirName: "i1", status: "complete" },
        { uuid: "u-3", slug: "search-fix", dirName: "i3", status: "complete" },
      ]),
    )
    .write(
      intentAudit("i1", "a.md"),
      shard(
        started("2026-01-05T09:00:00Z"),
        session("2026-01-05T09:00:01Z"),
        stageDone("2026-01-05T11:00:00Z", "requirements-analysis", usage(10, 100, 1000, 10, "1.00")),
        workflowDone("2026-01-06T09:00:00Z", usage(20, 200, 2000, 20, "2.00")),
      ),
    )
    .write(
      intentAudit("i2", "a.md"),
      shard(
        started("2026-02-20T09:00:00Z"),
        stageDone("2026-02-20T10:00:00Z", "requirements-analysis", usage(5, 50, 500, 5, "0.50")),
        session("2026-03-10T09:00:00Z"),
        stageDone("2026-03-10T10:00:00Z", "code-generation", usage(5, 50, 500, 5, "0.75")),
      ),
    )
    .commit(DEV_A, "feat: a")
    .write(
      intentAudit("i3", "b.md"),
      shard(
        started("2026-02-02T09:00:00Z"),
        stageDone("2026-02-02T12:00:00Z", "code-generation", usage(1, 10, 100, 1, "0.40")),
        workflowDone("2026-02-03T09:00:00Z", usage(2, 20, 200, 2, "0.80")),
      ),
    )
    .commit(DEV_B, "fix: b")
    .write(
      intentAudit("i4", "c.md"),
      shard(started("2026-03-02T09:00:00Z"), workflowDone("2026-03-02T15:00:00Z", usage(1, 1, 1, 1, "0.10"))),
    )
    .commit(OUTSIDER, "feat: c");
}

describe("engineering impact payload", () => {
  const r = build(team(), ROSTER);
  const range = { from: "2026-01-01", to: "2026-03-31" };
  const out = impact(r, range);
  const period = generatePeriodReport(r, range);

  it("reconciles exactly with the period analytics", () => {
    assert.deepEqual(out.period, period.period);
    assert.deepEqual(out.delivery.usage, period.project.usage);
    assert.equal(out.delivery.implementations_worked_on, period.project.implementations_worked_on);
    assert.equal(out.delivery.completed_in_period, period.project.implementations_completed);
    assert.equal(out.adoption.active_in_period, period.project.active_developers);
    assert.deepEqual(out.adoption.weekly, period.project.weekly);
    assert.equal(out.register.length, period.implementations.length);
    for (const dev of out.developers) {
      const source = period.developers.find((d) => d.developer === dev.developer);
      assert.deepEqual(dev.usage, source?.usage);
    }
  });

  it("splits the period into calendar months that add up to the period", () => {
    assert.deepEqual(
      out.adoption.monthly.map((m) => [m.month, m.days_in_period, m.implementations_completed]),
      [
        ["2026-01", 31, 1],
        ["2026-02", 28, 1],
        ["2026-03", 31, 1],
      ],
    );
    const monthlyCost = out.adoption.monthly.reduce((a, m) => a + (m.usage.usage?.costUsd ?? 0), 0);
    assert.equal(Math.round(monthlyCost * 100), Math.round((out.delivery.usage.usage?.costUsd ?? 0) * 100));
    // Each month matches the analytics for that month on its own.
    const feb = generatePeriodReport(r, { from: "2026-02-01", to: "2026-02-28" }).project;
    assert.equal(out.adoption.monthly[1].active_developers, feb.active_developers);
  });

  it("measures adoption against eligible (roster) developers and keeps outsiders' usage", () => {
    assert.equal(out.adoption.eligibility_basis, "roster");
    assert.equal(out.adoption.eligible_developers, 3);
    assert.equal(out.adoption.adopted_as_of_cutoff, 2);
    assert.equal(out.adoption.adopted_pct, 66.67);
    assert.equal(out.adoption.active_not_eligible_in_period, 1);
    const contractor = out.developers.find((d) => d.developer === "Contractor");
    assert.equal(contractor?.eligible, false);
    assert.equal(contractor?.usage.usage?.costUsd, 0.1);
    assert.ok(out.developers.some((d) => d.developer === "Carol" && d.status === "no_recorded_activity"));
  });

  it("reports recent participation for the last 30 days of the period only", () => {
    assert.deepEqual([out.adoption.recent.from, out.adoption.recent.to], ["2026-03-02", "2026-03-31"]);
    // Dev A (i2 in March) is the only eligible developer active then; the contractor isn't eligible.
    assert.equal(out.adoption.recent.active_eligible, 1);
    assert.equal(out.adoption.recent.active_developers, 2);
  });

  it("uses the whole period as the recent window when the period is shorter than 30 days", () => {
    const short = impact(r, { from: "2026-03-01", to: "2026-03-10" });
    assert.deepEqual([short.adoption.recent.from, short.adoption.recent.days], ["2026-03-01", 10]);
  });

  it("lists every implementation in the register, completed first, with elapsed time to completion", () => {
    assert.deepEqual(
      out.register.map((i) => [i.slug, i.completed_in_period, i.elapsed_hours]),
      [
        ["i4", true, 6],
        ["search-fix", true, 24],
        ["checkout-redesign", true, 24],
        ["i2", false, null],
      ],
    );
    assert.equal(out.delivery.elapsed_hours_completed.median, 24);
    assert.equal(out.delivery.registered, 2);
    assert.equal(out.delivery.unregistered, 2);
  });

  it("marks tickets, work types and engineering evidence unavailable, never zero", () => {
    assert.equal(out.delivery.tickets.available, false);
    assert.equal(out.delivery.tickets.referenced, null);
    assert.equal(out.delivery.work_types.breakdown, null);
    assert.equal(out.engineering_evidence.available, false);
    assert.equal(out.engineering_evidence.tests_executed, null);
    assert.ok(out.register.every((i) => i.ticket === null && i.work_type === null && i.evidence === null));
  });

  it("respects a historical cutoff: later completions are not counted", () => {
    const cut = build(team(), ROSTER);
    const jan = impact(cut, { from: "2026-01-01", to: "2026-02-02" });
    const searchFix = jan.register.find((i) => i.slug === "search-fix");
    assert.equal(searchFix?.completed_in_period, false);
    assert.equal(searchFix?.completed_at, null);
    assert.equal(searchFix?.elapsed_hours, null);
    // The registry now says complete, but at the cutoff it had only started.
    assert.equal(searchFix?.status, "in-flight");
    assert.equal(searchFix?.started_at, "2026-02-02T09:00:00.000Z");
    assert.deepEqual(
      jan.delivery.by_status.find((s) => s.status === "in-flight"),
      { status: "in-flight", implementations: 1 },
    );
    // Bob had started by the cutoff, so he counts as adopted; nobody from March does.
    assert.equal(jan.adoption.adopted_as_of_cutoff, 2);
    assert.equal(jan.adoption.active_not_eligible_in_period, 0);
  });

  it("without a roster, has no eligible denominator and no percentages", () => {
    const open = impact(build(team()), range);
    assert.equal(open.adoption.eligibility_basis, "observed");
    assert.equal(open.adoption.eligible_developers, null);
    assert.equal(open.adoption.adopted_pct, null);
    assert.equal(open.adoption.recent.active_pct, null);
    assert.ok(open.limitations.some((l) => /No team roster/.test(l)));
    // Eligibility is unknown, not "no".
    assert.ok(open.developers.length > 0);
    assert.ok(open.developers.every((d) => d.eligible === null));
    assert.ok(!/<td[^>]*>No<\/td>/.test(renderImpactHtml(open)));
  });

  it("handles a sparse period with no activity at all", () => {
    const empty = impact(r, { from: "2025-06-01", to: "2025-06-30" });
    assert.equal(empty.coverage.empty, true);
    assert.equal(empty.register.length, 0);
    assert.equal(empty.delivery.usage.usage, null);
    assert.equal(empty.adoption.adopted_as_of_cutoff, 0);
    assert.ok(empty.limitations.some((l) => /No AI-DLC activity/.test(l)));
    assert.match(renderImpactHtml(empty), /Nothing recorded in this period/);
  });

  it("never includes email addresses, even with names shown", () => {
    const text = JSON.stringify(out) + renderImpactHtml(out);
    assert.ok(!text.includes("@example.com"));
    assert.ok(text.includes("Alice"));
  });

  it("hides developer names everywhere when asked", () => {
    const hidden = impact(r, range, { hideDeveloperNames: true });
    const text = JSON.stringify(hidden) + renderImpactHtml(hidden);
    for (const secret of ["Dev A", "Dev B", "Alice", "Bob", "Carol", "Contractor", "example.com"]) {
      assert.ok(!text.includes(secret), `${secret} leaked`);
    }
    assert.ok(hidden.developers.every((d) => /^Developer \d+$/.test(d.developer)));
    assert.ok(hidden.register.flatMap((i) => i.contributors).every((c) => /^Developer \d+$/.test(c)));
    assert.equal(hidden.privacy.developer_names, "hidden");
  });
});

describe("engineering impact as of a historical cutoff", () => {
  // i1 completes in January, is restarted in March and completes again.
  const repo = new TestRepo()
    .write(
      "aidlc/spaces/default/intents/intents.json",
      registry([{ uuid: "u-1", slug: "rework", dirName: "i1", status: "complete" }]),
    )
    .write(
      intentAudit("i1", "a.md"),
      shard(
        started("2026-01-05T09:00:00Z"),
        workflowDone("2026-01-06T21:00:00Z", usage(1, 1, 1, 1, "0.10")),
        started("2026-03-01T09:00:00Z"),
        workflowDone("2026-03-05T09:00:00Z", usage(2, 2, 2, 2, "0.20")),
      ),
    )
    .commit(DEV_A, "feat: rework");
  const r = build(repo);

  it("uses the completion inside the period, not a later one", () => {
    const jan = impact(r, { from: "2026-01-01", to: "2026-01-31" });
    const entry = jan.register[0];
    assert.equal(entry.completed_in_period, true);
    assert.equal(entry.completed_at, "2026-01-06T21:00:00.000Z");
    assert.equal(entry.elapsed_hours, 36);
    assert.equal(entry.status, "complete");
    assert.deepEqual(jan.delivery.elapsed_hours_completed, { implementations: 1, median: 36, total: 36 });
  });

  it("matches the main report when the cutoff is after the last record", () => {
    const all = impact(r, { from: "2026-01-01", to: "2026-03-31" });
    const intent = r.intents[0];
    assert.equal(all.register[0].completed_at, intent.completed_at);
    assert.equal(all.register[0].elapsed_hours, intent.elapsed_hours);
    assert.equal(all.register[0].status, intent.status);
  });
});

describe("engineering impact with intent metadata", () => {
  const evil = `<img src=x onerror="alert(1)">`;
  const withMetadata = (fields: (i: number) => Partial<Report["intents"][number]>): Report => {
    const r = build(team(), ROSTER);
    r.intents = r.intents.map((intent, i) => ({ ...intent, ...fields(i) }));
    return r;
  };
  const range = { from: "2026-01-01", to: "2026-03-31" };

  it("reports tickets, work types and flows when metadata provides them", () => {
    const tickets = ["ACME-1", "ACME-1", null, evil];
    const r = withMetadata((i) => ({
      ticket: tickets[i] ?? null,
      work_type: i % 2 ? "bugfix" : "feature",
      flow: i === 0 ? null : "standard",
    }));
    const out = impact(r, range);
    assert.equal(out.delivery.tickets.available, true);
    assert.equal(out.delivery.tickets.reason, null);
    assert.equal(out.delivery.tickets.referenced, new Set(out.register.flatMap((e) => e.ticket ?? [])).size);
    assert.equal(out.delivery.tickets.without_ticket, out.register.filter((e) => e.ticket === null).length);
    const types = out.delivery.work_types.breakdown ?? [];
    assert.equal(
      types.reduce((a, t) => a + t.implementations, 0),
      out.register.length,
    );
    // An intent with metadata but no flow is not counted in the breakdown.
    const flows = out.delivery.flows.breakdown ?? [];
    assert.equal(
      flows.reduce((a, f) => a + f.implementations, 0),
      out.register.filter((e) => e.flow !== null).length,
    );
    assert.ok(!out.limitations.some((l) => /intent metadata/.test(l)));

    const html = renderImpactHtml(out);
    assert.match(html, /<th[^>]*>Ticket<\/th>/);
    assert.match(html, /<th[^>]*>Flow<\/th>/);
    assert.match(html, /Distinct ticket references/);
    assert.ok(!html.includes(evil), "ticket text is escaped");
    assert.match(html, />None</);
  });

  it("keeps fields that metadata doesn't provide unavailable", () => {
    const out = impact(
      withMetadata(() => ({ ticket: null })),
      range,
    );
    assert.equal(out.delivery.tickets.available, true);
    assert.equal(out.delivery.tickets.referenced, 0);
    assert.equal(out.delivery.work_types.available, false);
    assert.equal(out.delivery.work_types.breakdown, null);
    assert.equal(out.delivery.flows.available, false);
    assert.ok(out.limitations.some((l) => /intent metadata/.test(l)));
    assert.match(renderImpactHtml(out), /Unavailable\.<\/strong> Ticket references, work types and AI-DLC flows/);
  });
});

describe("engineering impact HTML", () => {
  const r = build(team(), ROSTER);
  const out = impact(r, { from: "2026-01-01", to: "2026-03-31" });
  const html = renderImpactHtml(out);

  it("is one self-contained document with no external resources or scripts", () => {
    assert.match(html, /^<!doctype html>/);
    assert.match(html, /Content-Security-Policy" content="default-src 'none';[^"]*script-src 'none'/);
    assert.ok(!/<script(?![^>]*type="application\/json")/i.test(html), "no executable script");
    assert.ok(!/\b(?:src|href)\s*=/i.test(html), "no linked resources");
    assert.ok(!/https?:\/\//i.test(html), "no URLs");
    assert.ok(!/@import|url\(/i.test(html), "no CSS imports");
  });

  it("shows the same figures as the payload", () => {
    const metric = (name: string) => new RegExp(`data-metric="${name}">([^<]*)`).exec(html)?.[1];
    assert.equal(metric("eligible_developers"), "3");
    assert.equal(metric("implementations_worked_on"), String(out.delivery.implementations_worked_on));
    assert.equal(metric("completed_in_period"), String(out.delivery.completed_in_period));
    assert.equal(metric("cost_usd"), `$${out.delivery.usage.usage?.costUsd?.toFixed(2)}`);
    assert.match(html, /2026-01-01<\/span>|2026-01-01 to 2026-03-31/);
    // The embedded data is the payload itself.
    const data = /<script type="application\/json" id="engineering-impact-data">([^<]*)<\/script>/.exec(html)?.[1];
    assert.deepEqual(JSON.parse(data as string), out);
  });

  it("puts definitions and limitations before the implementation register, which comes last", () => {
    const order = ["summary", "adoption", "delivery", "developers", "engineering-evidence", "about", "register"].map(
      (id) => html.indexOf(`<section id="${id}">`),
    );
    assert.deepEqual(
      order,
      [...order].sort((a, b) => a - b),
    );
    assert.ok(order.every((i) => i > 0));
  });

  it("labels missing data unavailable instead of zero", () => {
    assert.match(html, /Unavailable\.<\/strong> Test, coverage/);
    assert.match(html, /Ticket references, work types and AI-DLC flows come from intent metadata/);
    assert.match(html, /Ticket references, work types, AI-DLC flows, engineering evidence are not yet extracted/);
  });

  it("says the tracker doesn't extract the data yet, not that the records lack it", () => {
    const text = [...out.limitations, out.delivery.tickets.reason, out.engineering_evidence.reason].join(" ");
    assert.match(text, /does not yet (extract|perform)/);
    assert.ok(!/don't provide|isn't recorded/.test(text + html));
  });

  it("keeps the print layout rules: repeated headers, unbroken rows and the register on new pages", () => {
    assert.match(html, /@page\{size:A4/);
    assert.match(html, /thead\{display:table-header-group\}/);
    assert.match(html, /tr,figure,\.kpi[^{]*\{break-inside:avoid/);
    assert.match(html, /section#register\{break-before:page/);
  });

  it("never contains free text from audit records", () => {
    assert.ok(!html.includes(CANARY));
  });
});

describe("engineering impact HTML safety", () => {
  const evil = `</script><img src=x onerror="alert(1)">&<b>"'`;
  const repo = new TestRepo()
    .write(
      "aidlc/spaces/default/intents/intents.json",
      registry([{ uuid: `u-${evil}`, slug: evil, dirName: "i1", status: evil }]),
    )
    .write(intentAudit("i1", "a.md"), shard(started("2026-01-05T09:00:00Z"), session("2026-01-05T09:00:01Z")))
    .commit({ name: `Eve ${evil}`, email: "eve@example.com" }, "feat: x");
  const out = buildImpactReport(build(repo), { from: "2026-01-01", to: "2026-01-31" }, { project: `Proj ${evil}` });
  const html = renderImpactHtml(out);

  it("escapes repository-controlled text in every place it appears", () => {
    assert.ok(!html.includes("<img"));
    assert.ok(!html.includes("<b>"));
    assert.ok(!html.includes('onerror="'));
    assert.ok(html.includes(escapeHtml(evil)));
  });

  it("cannot break out of the embedded JSON", () => {
    const body = html.slice(html.indexOf('id="engineering-impact-data">'));
    assert.equal(body.match(/<\/script>/g)?.length, 1);
    const data = /id="engineering-impact-data">([^<]*)<\/script>/.exec(html)?.[1] as string;
    assert.equal(JSON.parse(data).register[0].slug, evil);
    assert.equal(jsonForHtml(" </script>&"), '"\\u2028\\u003c/script\\u003e\\u0026"');
  });
});

describe("long implementation registers", () => {
  it("renders every row of a long history", () => {
    let repo = new TestRepo();
    for (let i = 0; i < 120; i++) {
      const id = `i${String(i).padStart(3, "0")}`;
      const dayOfYear = new Date(Date.UTC(2026, 0, 1 + (i % 85), 9)).toISOString();
      repo = repo.write(
        intentAudit(id, "a.md"),
        shard(
          started(dayOfYear),
          i % 3 ? stageDone(dayOfYear.replace("T09", "T10"), "code-generation") : workflowDone(dayOfYear),
        ),
      );
    }
    repo.commit(DEV_A, "feat: many");
    const out = impact(build(repo), { from: "2026-01-01", to: "2026-03-31" });
    const html = renderImpactHtml(out);
    assert.equal(out.register.length, 120);
    assert.equal((html.match(/<span class="slug">/g) ?? []).length, 120);
    assert.equal(out.delivery.completed_in_period, 40);
    assert.equal(out.adoption.weekly.length, 14);
  });
});

it("a stage completion block with free text is reported without that text", () => {
  const repo = new TestRepo()
    .write(
      intentAudit("i1", "a.md"),
      shard(
        block("Stage Completion", {
          Timestamp: "2026-01-02T00:00:00Z",
          Event: "STAGE_COMPLETED",
          Stage: "x",
          Details: CANARY,
        }),
      ),
    )
    .commit(DEV_A, "a");
  const html = renderImpactHtml(impact(build(repo), { from: "2026-01-01", to: "2026-01-31" }));
  assert.ok(!html.includes(CANARY));
});
