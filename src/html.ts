// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

/**
 * Renders the engineering impact report as one self-contained HTML file.
 *
 * - Everything is inline: styles, SVG charts and the report data. A Content-Security-Policy
 *   blocks every network request, script and external resource, so the file opens offline
 *   from disk and stays inert even if a value slipped past escaping.
 * - Every value from the repository is HTML-escaped; the embedded JSON is escaped so it
 *   cannot close its `<script type="application/json">` element.
 * - Print CSS lays the report out for A4/Letter: repeated table headers, no rows or charts
 *   split across pages, and the implementation register on its own pages at the end.
 *
 * Platform-independent: imports nothing from Node.js.
 */
import type { ImpactReport, PeriodUsage, Usage } from "./types.ts";

export const IMPACT_REPORT_HTML = "engineering-impact-report.html";
export const IMPACT_REPORT_JSON = "engineering-impact-report.json";
export const IMPACT_REPORT_PDF = "engineering-impact-report.pdf";

const CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src 'none'; script-src 'none'; connect-src 'none'; base-uri 'none'; form-action 'none'";

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** Escapes text for HTML element content and quoted attribute values. */
export function escapeHtml(value: string | number): string {
  return String(value).replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]);
}

/** JSON that is safe inside `<script type="application/json">`: no `<`, `>`, `&` or line separators. */
export function jsonForHtml(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

// ---------------------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------------------

const INT = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const DEC = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const USD = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const NA = '<span class="na">Unavailable</span>';
const NOT_RECORDED = '<span class="muted">Not recorded</span>';
const int = (n: number) => INT.format(n);
const pct = (n: number | null) => (n === null ? NA : `${DEC.format(n)}%`);
const day = (iso: string | null) => (iso ? escapeHtml(iso.slice(0, 10)) : NA);
const dateTime = (iso: string) => `${escapeHtml(iso.slice(0, 10))} ${escapeHtml(iso.slice(11, 16))} UTC`;
const tokens = (u: Usage) => u.input + u.output + u.cacheRead + u.cacheWrite;
const partialMark = (u: PeriodUsage) => (u.partial ? '<sup class="partial" title="Partial figure">*</sup>' : "");

function hours(h: number | null): string {
  if (h === null) return NA;
  return h < 48 ? `${DEC.format(h)} h` : `${DEC.format(h / 24)} days`;
}

function cost(u: PeriodUsage): string {
  if (!u.usage || u.usage.costUsd === null) return NA;
  return `$${USD.format(u.usage.costUsd)}${partialMark(u)}`;
}

function tokenCount(u: PeriodUsage): string {
  return u.usage ? `${int(tokens(u.usage))}${partialMark(u)}` : NA;
}

/** A plain number, or "Unavailable" when null: missing data is never shown as 0. */
const num = (n: number | null) => (n === null ? NA : int(n));

// ---------------------------------------------------------------------------------------
// Charts
// ---------------------------------------------------------------------------------------

interface Bar {
  label: string;
  value: number;
}

/** A vertical bar chart as inline SVG with an accessible description and a data table fallback. */
function barChart(title: string, unit: string, bars: Bar[]): string {
  const W = 680;
  const H = 230;
  const left = 44;
  const right = 8;
  const top = 16;
  const bottom = 40;
  const plotW = W - left - right;
  const plotH = H - top - bottom;
  const max = niceMax(Math.max(0, ...bars.map((b) => b.value)));
  const slot = bars.length ? plotW / bars.length : plotW;
  const barW = Math.max(1, Math.min(42, slot * 0.7));
  const labelEvery = Math.max(1, Math.ceil(bars.length / 14));
  const y = (v: number) => top + plotH - (max ? (v / max) * plotH : 0);
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(max * f));

  const grid = [...new Set(ticks)]
    .map(
      (t) =>
        `<line class="grid" x1="${left}" x2="${W - right}" y1="${y(t)}" y2="${y(t)}"/>` +
        `<text class="axis" x="${left - 6}" y="${y(t) + 4}" text-anchor="end">${int(t)}</text>`,
    )
    .join("");
  const rects = bars
    .map((b, i) => {
      const x = left + i * slot + (slot - barW) / 2;
      const label =
        i % labelEvery === 0
          ? `<text class="axis" x="${x + barW / 2}" y="${H - bottom + 16}" text-anchor="middle">${escapeHtml(b.label)}</text>`
          : "";
      const value =
        bars.length <= 16 && b.value > 0
          ? `<text class="value" x="${x + barW / 2}" y="${y(b.value) - 4}" text-anchor="middle">${int(b.value)}</text>`
          : "";
      return `<rect class="bar" x="${x}" y="${y(b.value)}" width="${barW}" height="${top + plotH - y(b.value)}"><title>${escapeHtml(b.label)}: ${int(b.value)} ${escapeHtml(unit)}</title></rect>${value}${label}`;
    })
    .join("");
  const summary = bars.map((b) => `${b.label}: ${b.value}`).join(", ");
  return `<figure class="chart">
<figcaption>${escapeHtml(title)}</figcaption>
<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(`${title}. ${summary || "No data"}`)}" preserveAspectRatio="xMidYMid meet">
${grid}${rects}<line class="baseline" x1="${left}" x2="${W - right}" y1="${top + plotH}" y2="${top + plotH}"/>
${bars.length ? "" : `<text class="axis" x="${W / 2}" y="${top + plotH / 2}" text-anchor="middle">No data in this period</text>`}
</svg>
</figure>`;
}

function niceMax(v: number): number {
  if (v <= 4) return 4;
  const mag = 10 ** Math.floor(Math.log10(v));
  for (const step of [1, 2, 2.5, 5, 10]) {
    if (step * mag >= v) return step * mag;
  }
  return 10 * mag;
}

// ---------------------------------------------------------------------------------------
// Sections
// ---------------------------------------------------------------------------------------

function table(head: string[], rows: string[][], className = ""): string {
  if (!rows.length) return '<p class="empty">Nothing recorded in this period.</p>';
  return `<table${className ? ` class="${className}"` : ""}>
<thead><tr>${head.map((h) => `<th scope="col">${h}</th>`).join("")}</tr></thead>
<tbody>
${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("\n")}
</tbody>
</table>`;
}

function kpi(label: string, value: string, note: string, metric: string): string {
  return `<div class="kpi"><div class="kpi-label">${label}</div><div class="kpi-value" data-metric="${metric}">${value}</div><div class="kpi-note">${note}</div></div>`;
}

function unavailable(reason: string): string {
  return `<p class="notice"><strong>Unavailable.</strong> ${escapeHtml(reason)}</p>`;
}

function header(r: ImpactReport): string {
  const s = r.source;
  const commit = s.commit ? escapeHtml(s.commit.slice(0, 12)) : NA;
  const source = [s.repo ? escapeHtml(s.repo) : null, s.ref ? escapeHtml(s.ref) : null].filter(Boolean).join(" @ ");
  return `<header class="report-header">
<p class="eyebrow">AI-DLC engineering impact report</p>
<h1>${escapeHtml(r.project.name)}</h1>
<dl class="meta">
<div><dt>Reporting period</dt><dd data-metric="period">${day(r.period.from)} to ${day(r.period.to)} <span class="muted">(${int(r.period.days)} days, UTC)</span></dd></div>
<div><dt>Data available</dt><dd>${r.coverage.history_from ? `${day(r.coverage.history_from)} to ${day(r.coverage.history_to)}` : NA}</dd></div>
<div><dt>Generated</dt><dd>${dateTime(r.generated_at)}</dd></div>
<div><dt>Source revision</dt><dd>${source ? `${source}, ` : ""}commit <code>${commit}</code>${s.shallow ? ' <span class="muted">(shallow clone)</span>' : ""}</dd></div>
</dl>
</header>`;
}

function summary(r: ImpactReport): string {
  const a = r.adoption;
  const d = r.delivery;
  const eligible = a.eligible_developers;
  const lines: string[] = [];
  if (eligible !== null) {
    lines.push(
      `${int(a.adopted_as_of_cutoff)} of ${int(eligible)} eligible developers (${pct(a.adopted_pct)}) had used AI-DLC by ${day(r.period.to)}.`,
    );
    lines.push(
      `${int(a.recent.active_eligible ?? 0)} eligible developers (${pct(a.recent.active_pct)}) were active between ${day(a.recent.from)} and ${day(a.recent.to)}.`,
    );
  } else {
    lines.push(
      `${int(a.active_in_period)} developers were active in the period. With no team roster, there is no eligible-developer denominator.`,
    );
  }
  lines.push(
    `${int(d.implementations_worked_on)} implementations had AI-DLC activity in the period and ${int(d.completed_in_period)} completed their workflow.`,
  );
  if (d.elapsed_hours_completed.median !== null) {
    lines.push(
      `Completed implementations took a median of ${hours(d.elapsed_hours_completed.median)} wall-clock time from first start to completion.`,
    );
  }
  lines.push(
    "Developer-side engineering evidence (tests, coverage) is not yet recorded, so no shift-left impact is reported.",
  );

  return `<section id="summary">
<h2>Executive summary</h2>
<div class="kpis">
${kpi("Eligible developers", num(eligible), a.eligibility_basis === "roster" ? "Current team roster" : "No roster configured", "eligible_developers")}
${kpi("Adopted as of cutoff", eligible === null ? NA : `${int(a.adopted_as_of_cutoff)} <small>(${pct(a.adopted_pct)})</small>`, `Any recorded use by ${day(r.period.to)}`, "adopted_as_of_cutoff")}
${kpi("Recent participation", eligible === null ? int(a.recent.active_developers) : `${int(a.recent.active_eligible ?? 0)} <small>(${pct(a.recent.active_pct)})</small>`, `Active ${day(a.recent.from)} to ${day(a.recent.to)}`, "recent_active")}
${kpi("Implementations worked on", int(d.implementations_worked_on), "Intents with activity in the period", "implementations_worked_on")}
${kpi("Implementations completed", int(d.completed_in_period), "Workflow completed in the period", "completed_in_period")}
${kpi("Estimated AI cost", cost(d.usage), "AI-DLC list-price estimate", "cost_usd")}
</div>
<ul class="narrative">${lines.map((l) => `<li>${l}</li>`).join("")}</ul>
</section>`;
}

function adoption(r: ImpactReport): string {
  const a = r.adoption;
  const weekly = a.weekly.map((w) => ({ label: w.week_start.slice(5), value: w.active_developers }));
  return `<section id="adoption">
<h2>Adoption and trends</h2>
${table(
  ["Measure", "Value", "Basis"],
  [
    [
      "Eligible developers",
      num(a.eligible_developers),
      a.eligibility_basis === "roster" ? "Current roster" : "No roster",
    ],
    [
      "Adopted as of cutoff",
      a.eligible_developers === null ? NA : int(a.adopted_as_of_cutoff),
      `Eligible developers with activity on or before ${day(r.period.to)}`,
    ],
    ["Adoption rate", pct(a.adopted_pct), "Adopted ÷ eligible"],
    [
      "Active in the period",
      int(a.active_in_period),
      a.active_eligible_in_period === null
        ? "All attributed developers"
        : `${int(a.active_eligible_in_period)} eligible, ${int(a.active_not_eligible_in_period)} not on the roster`,
    ],
    [
      `Recent participation (${int(a.recent.days)} days)`,
      a.recent.active_eligible === null ? int(a.recent.active_developers) : int(a.recent.active_eligible),
      `${day(a.recent.from)} to ${day(a.recent.to)}`,
    ],
  ],
  "compact",
)}
<p class="muted">Developers not on the roster are not counted in adoption, but their project usage is included in the project totals.</p>
<div class="charts">
${barChart(
  "Active developers per month",
  "developers",
  a.monthly.map((m) => ({ label: m.month, value: m.active_developers })),
)}
${barChart(
  "Implementations completed per month",
  "implementations",
  a.monthly.map((m) => ({ label: m.month, value: m.implementations_completed })),
)}
${barChart("Active developers per week (week starting)", "developers", weekly)}
</div>
${table(
  ["Month", "Days in period", "Active developers", "Worked on", "Completed", "Stages completed", "Tokens", "Est. cost"],
  a.monthly.map((m) => [
    escapeHtml(m.month),
    int(m.days_in_period),
    int(m.active_developers),
    int(m.implementations_worked_on),
    int(m.implementations_completed),
    int(m.stages_completed),
    tokenCount(m.usage),
    cost(m.usage),
  ]),
  "numeric",
)}
</section>`;
}

function delivery(r: ImpactReport): string {
  const d = r.delivery;
  return `<section id="delivery">
<h2>Delivery and engineering activity</h2>
${table(
  ["Measure", "Value"],
  [
    ["Implementations worked on", int(d.implementations_worked_on)],
    ["Registered in the intent registry", int(d.registered)],
    ["Audited but not registered", int(d.unregistered)],
    ["First started in the period", int(d.started_in_period)],
    ["Completed in the period", int(d.completed_in_period)],
    ["Not completed in the period", int(d.not_completed_in_period)],
    ["Workflows started / completed", `${int(d.workflows_started)} / ${int(d.workflows_completed)}`],
    ["Stages completed", int(d.stages_completed)],
    [
      "Median elapsed time to completion",
      `${hours(d.elapsed_hours_completed.median)} <span class="muted">(${int(d.elapsed_hours_completed.implementations)} completed)</span>`,
    ],
    ["Tokens recorded", tokenCount(d.usage)],
    ["Estimated AI cost", cost(d.usage)],
  ],
  "compact",
)}
<h3>Status at the end of the period</h3>
${table(
  ["Status", "Implementations"],
  d.by_status.map((s) => [escapeHtml(s.status), int(s.implementations)]),
  "compact",
)}
<h3>AI-DLC stages in the period</h3>
${table(
  ["Stage", "Started", "Completed"],
  d.stages.map((s) => [escapeHtml(s.stage), int(s.started), int(s.completed)]),
  "compact",
)}
<h3>Tickets, work types and flows</h3>
${metadata(d)}
</section>`;
}

/** Ticket, work type and flow figures, each shown once intent metadata provides it. */
function metadata(d: ImpactReport["delivery"]): string {
  const parts: string[] = [];
  if (d.tickets.available) {
    parts.push(
      table(
        ["Measure", "Value"],
        [
          ["Distinct ticket references", num(d.tickets.referenced)],
          ["Implementations without a ticket", num(d.tickets.without_ticket)],
        ],
        "compact",
      ),
    );
  }
  if (d.work_types.available && d.work_types.breakdown) {
    parts.push(
      table(
        ["Work type", "Implementations"],
        d.work_types.breakdown.map((w) => [escapeHtml(w.work_type), int(w.implementations)]),
        "compact",
      ),
    );
  }
  if (d.flows.available && d.flows.breakdown) {
    parts.push(
      table(
        ["AI-DLC flow", "Implementations"],
        d.flows.breakdown.map((f) => [escapeHtml(f.flow), int(f.implementations)]),
        "compact",
      ),
    );
  }
  const missing = [d.tickets, d.work_types, d.flows].find((m) => !m.available);
  if (missing) parts.push(unavailable(missing.reason ?? ""));
  return parts.join("\n");
}

function developers(r: ImpactReport): string {
  const d = r.delivery;
  const rows = r.developers.map((dev) => [
    escapeHtml(dev.developer),
    dev.eligible === null ? NA : dev.eligible ? "Yes" : "No",
    escapeHtml(dev.status.replace(/_/g, " ")),
    int(dev.active_days),
    int(dev.sessions),
    int(dev.implementations),
    int(dev.implementations_completed),
    cost(dev.usage),
  ]);
  for (const [label, u] of [
    ["Shared (several authors)", d.ambiguous_usage],
    ["Unattributed", d.unattributed_usage],
  ] as const) {
    if (u.usage) rows.push([`<em>${label}</em>`, "", "", "", "", "", "", cost(u)]);
  }
  return `<section id="developers">
<h2>Developer participation</h2>
<p class="muted">Counts show where AI-DLC was used. They are not a measure of individual capability or output. Shared work is credited to each participant's own audit records only, never duplicated across contributors.</p>
${table(
  [
    "Developer",
    "Eligible",
    "Status",
    "Active days",
    "Sessions",
    "Implementations",
    "Completed",
    "Est. cost (own records)",
  ],
  rows,
  "numeric",
)}
</section>`;
}

function evidence(r: ImpactReport): string {
  const e = r.engineering_evidence;
  return `<section id="engineering-evidence">
<h2>Developer-side shift-left engineering impact</h2>
${
  e.available
    ? table(
        ["Measure", "Value"],
        [
          ["Automated tests added or modified", num(e.tests_added_or_modified)],
          ["Automated tests executed", num(e.tests_executed)],
          ["Coverage", pct(e.coverage_pct)],
          ["Requirements traced to tests", num(e.requirements_traced)],
        ],
        "compact",
      )
    : unavailable(e.reason ?? "")
}
<p class="muted">This section describes developer-side testing evidence only. It does not describe QA team productivity.</p>
</section>`;
}

function about(r: ImpactReport): string {
  return `<section id="about">
<h2>Definitions and evidence limitations</h2>
<dl class="definitions">
${r.definitions.map((d) => `<dt>${escapeHtml(d.term)}</dt><dd>${escapeHtml(d.definition)}</dd>`).join("\n")}
</dl>
<h3>Limitations of this report</h3>
<ul>${r.limitations.map((l) => `<li>${escapeHtml(l)}</li>`).join("")}</ul>
${r.warnings.length ? `<h3>Warnings</h3><ul>${r.warnings.map((w) => `<li>${escapeHtml(w)}</li>`).join("")}</ul>` : ""}
<p class="muted">Figures marked <sup class="partial">*</sup> are partial. "Unavailable" means this report has no source for the figure; it never stands for zero. Records tested with AWS AI-DLC v${escapeHtml(r.aidlc_compatibility.records_tested)}.</p>
</section>`;
}

function register(r: ImpactReport): string {
  // Ticket, work type and evidence columns appear once any implementation has them; until then
  // one note says they are unavailable instead of a column of "Unavailable" on every row.
  const ticket = r.delivery.tickets.available;
  const workType = r.delivery.work_types.available;
  const flow = r.delivery.flows.available;
  const evidence = r.engineering_evidence.available;
  const head = [
    "Implementation",
    ...(ticket ? ["Ticket"] : []),
    ...(workType ? ["Work type"] : []),
    ...(flow ? ["Flow"] : []),
    "Status",
    "Completed",
    "Contributors",
    "Elapsed",
    "Stages",
    "Est. cost",
    ...(evidence ? ["Evidence"] : []),
  ];
  const missing = [
    ticket ? null : "ticket references",
    workType ? null : "work types",
    flow ? null : "AI-DLC flows",
    evidence ? null : "engineering evidence",
  ].filter(Boolean);
  return `<section id="register">
<h2>Implementation register</h2>
<p class="muted">Every implementation with AI-DLC activity in the reporting period, completed first.${
    missing.length
      ? ` ${capitalise(missing.join(", "))} are not yet extracted by this tracker, so they are not shown.`
      : ""
  }</p>
${table(
  head,
  r.register.map((i) => [
    `<span class="slug">${escapeHtml(i.slug)}</span><br><span class="muted id">${escapeHtml(i.space)} · ${escapeHtml(i.intent_id)}${i.registered ? "" : " · unregistered"}</span>`,
    // Metadata exists for these columns, so an empty cell means "none", not "unavailable".
    ...(ticket ? [i.ticket ? escapeHtml(i.ticket) : '<span class="muted">None</span>'] : []),
    ...(workType ? [i.work_type ? escapeHtml(i.work_type) : NOT_RECORDED] : []),
    ...(flow ? [i.flow ? escapeHtml(i.flow) : NOT_RECORDED] : []),
    escapeHtml(i.status),
    i.completed_in_period ? day(i.completed_at) : '<span class="muted">Not in period</span>',
    i.contributors.length ? i.contributors.map(escapeHtml).join(", ") : '<span class="muted">Unattributed</span>',
    hours(i.elapsed_hours),
    int(i.stages_completed),
    cost(i.usage),
    ...(evidence ? [NA] : []),
  ]),
  "register",
)}
</section>`;
}

const capitalise = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const STYLE = `
:root{color-scheme:light;--ink:#1b1f24;--muted:#5b6470;--line:#d9dee4;--soft:#f4f6f8;--accent:#2457a6;--accent-soft:#dbe6f6;--warn:#8a5a00;--warn-bg:#fff6e0}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:#fff;color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif}
main{max-width:1040px;margin:0 auto;padding:32px 16px 64px}
h1{font-size:28px;line-height:1.2;margin:4px 0 16px}
h2{font-size:20px;margin:40px 0 12px;padding-bottom:6px;border-bottom:2px solid var(--accent-soft)}
h3{font-size:15px;margin:24px 0 8px}
p,ul{margin:8px 0}
code{font:13px ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.eyebrow{margin:0;color:var(--accent);font-weight:600;text-transform:uppercase;letter-spacing:.06em;font-size:12px}
.meta{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:8px 24px;margin:0;padding:12px 16px;background:var(--soft);border-radius:8px}
.meta dt{font-size:12px;color:var(--muted)}.meta dd{margin:0}
.muted{color:var(--muted);font-size:13px}
.na{color:var(--muted);font-style:italic}
.partial{color:var(--warn);font-weight:700}
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:12px 0}
.kpi{border:1px solid var(--line);border-radius:8px;padding:12px}
.kpi-label{font-size:12px;color:var(--muted)}
.kpi-value{font-size:24px;font-weight:650;margin:2px 0}
.kpi-value small{font-size:14px;font-weight:500;color:var(--muted)}
.kpi-note{font-size:12px;color:var(--muted)}
.narrative li{margin:4px 0}
.notice{background:var(--warn-bg);border-left:4px solid var(--warn);padding:8px 12px;border-radius:4px}
.empty{color:var(--muted);font-style:italic}
table{width:100%;border-collapse:collapse;margin:8px 0 16px;font-size:13px}
th,td{text-align:left;vertical-align:top;padding:6px 8px;border-bottom:1px solid var(--line);overflow-wrap:break-word}
thead th{background:var(--soft);font-weight:600;border-bottom:2px solid var(--line)}
table.compact{max-width:720px}
table.numeric td:not(:first-child),table.numeric th:not(:first-child){text-align:right}
table.numeric td{white-space:nowrap}table.numeric td:first-child{white-space:normal;min-width:7em}
table.register th:first-child{width:32%}
.slug,.id{overflow-wrap:anywhere}
.slug{font-weight:600}.id{font-size:11px}
.charts{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:16px}
figure.chart{margin:8px 0;border:1px solid var(--line);border-radius:8px;padding:8px 8px 0}
figcaption{font-size:13px;font-weight:600;margin:0 4px 4px}
svg{width:100%;height:auto;display:block}
.bar{fill:var(--accent)}.grid{stroke:var(--line);stroke-width:1}.baseline{stroke:var(--muted);stroke-width:1}
.axis{fill:var(--muted);font-size:11px}.value{fill:var(--ink);font-size:11px}
.definitions dt{font-weight:600;margin-top:8px}.definitions dd{margin:0 0 4px}
footer{margin-top:48px;color:var(--muted);font-size:12px;border-top:1px solid var(--line);padding-top:12px}
@media (max-width:640px){main{padding:20px 16px 48px}h1{font-size:22px}table{font-size:12px}th,td{padding:4px 6px}}
@page{size:A4;margin:16mm 14mm 18mm}
@media print{
body{font-size:11pt;-webkit-print-color-adjust:exact;print-color-adjust:exact}
main{max-width:none;padding:0}
h2{break-after:avoid;page-break-after:avoid;margin-top:24px}
h3{break-after:avoid;page-break-after:avoid}
thead{display:table-header-group}
tr,figure,.kpi,.notice,.meta{break-inside:avoid;page-break-inside:avoid}
.charts{display:block}
figure.chart{margin:0 0 10px}
figure.chart svg{height:50mm;width:auto;max-width:100%;margin:0 auto}
section#register{break-before:page;page-break-before:always}
table{font-size:9pt}
a{color:inherit;text-decoration:none}
}`;

/** Renders the complete, self-contained HTML document. */
export function renderImpactHtml(r: ImpactReport): string {
  const title = `${r.project.name}: AI-DLC engineering impact, ${r.period.from} to ${r.period.to}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="generator" content="aidlc-usage-tracker">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
${header(r)}
${summary(r)}
${adoption(r)}
${delivery(r)}
${developers(r)}
${evidence(r)}
${about(r)}
${register(r)}
<footer>Generated by aidlc-usage-tracker from committed AWS AI-DLC audit records. The same figures are in ${IMPACT_REPORT_JSON} and embedded below for machine use.</footer>
</main>
<script type="application/json" id="engineering-impact-data">${jsonForHtml(r)}</script>
</body>
</html>
`;
}
