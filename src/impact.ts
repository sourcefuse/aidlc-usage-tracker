// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

/**
 * The engineering impact report payload (see README "Engineering impact report").
 *
 * Every figure comes from the period analytics (`generatePeriodReport`) and the main report;
 * this module only selects, groups and labels them, so the HTML report, its PDF export and a
 * dashboard reading `engineering-impact-report.json` all show the same numbers.
 *
 * Platform-independent: like `analytics.ts`, it imports nothing from Node.js.
 */
import { generatePeriodReport, type PeriodOptions } from "./analytics.ts";
import type {
  ImpactDeveloper,
  ImpactMonth,
  ImpactRegisterEntry,
  ImpactReport,
  IntentReport,
  PeriodDeveloper,
  PeriodPreset,
  PeriodRange,
  Report,
} from "./types.ts";

export const IMPACT_SCHEMA_VERSION = 1;
/** Length of the "recent participation" window ending on the last day of the period. */
export const RECENT_WINDOW_DAYS = 30;

/** The parts of `usage-report.json` the impact report reads. */
export type ImpactReportInput = Pick<
  Report,
  "generated_at" | "source" | "aidlc_compatibility" | "history" | "intents" | "developers"
>;

export interface ImpactOptions extends PeriodOptions {
  /** Project name shown in the report header. */
  project: string;
  /** Replace developer names with `Developer 1`, `Developer 2`… in the payload and the HTML. */
  hideDeveloperNames?: boolean;
  /** When the report was produced; defaults to the main report's `generated_at` (its cutoff). */
  generatedAt?: string;
}

const DAY_MS = 86_400_000;
const METADATA_REASON =
  "Ticket references, work types and AI-DLC flows need intent metadata, which these AI-DLC records don't provide.";
const EVIDENCE_REASON =
  "Test, coverage and requirements-to-test evidence needs engineering evidence extraction, which these AI-DLC records don't provide.";

/** Builds the engineering impact payload for one reporting period. */
export function buildImpactReport(
  input: ImpactReportInput,
  spec: PeriodPreset | PeriodRange,
  options: ImpactOptions,
): ImpactReport {
  const period = generatePeriodReport(input, spec, options);
  const { from, to } = period.period;
  const recentFrom = maxDay(from, addDays(to, 1 - RECENT_WINDOW_DAYS));
  const recent = generatePeriodReport(input, { from: recentFrom, to });
  const p = period.project;
  const rosterConfigured = period.roster_configured;

  // Adoption ----------------------------------------------------------------------------
  const eligible = (d: PeriodDeveloper) => (rosterConfigured ? d.on_roster : false);
  const pool = rosterConfigured ? period.developers.filter(eligible) : period.developers;
  const adopted = pool.filter((d) => d.status !== "no_recorded_activity").length;
  const eligibleCount = rosterConfigured ? pool.length : null;

  const monthly: ImpactMonth[] = monthsOf(from, to).map(([mFrom, mTo]) => {
    const m = generatePeriodReport(input, { from: mFrom, to: mTo }).project;
    return {
      month: mFrom.slice(0, 7),
      from: mFrom,
      to: mTo,
      days_in_period: dayIndex(mTo) - dayIndex(mFrom) + 1,
      active_developers: m.active_developers,
      active_eligible: m.active_on_roster,
      implementations_worked_on: m.implementations_worked_on,
      implementations_completed: m.implementations_completed,
      stages_completed: m.milestones.stages_completed,
      usage: m.usage,
    };
  });

  // Names --------------------------------------------------------------------------------
  // Eligible developers, plus anyone else active in the period (their usage still counts).
  const listed = period.developers.filter((d) => !rosterConfigured || d.on_roster || d.status === "active");
  const alias = new Map<string, string>();
  [...listed]
    .sort((a, b) => compare(a.developer_id, b.developer_id))
    .forEach((d, i) => {
      alias.set(d.developer, `Developer ${i + 1}`);
    });
  const name = (n: string) => (options.hideDeveloperNames ? (alias.get(n) ?? "Other developer") : n);

  const developers: ImpactDeveloper[] = listed.map((d) => ({
    developer: name(d.developer),
    eligible: eligible(d),
    status: d.status,
    active_days: d.active_days,
    sessions: d.milestones.sessions_started + d.milestones.sessions_resumed,
    implementations: d.implementations,
    implementations_completed: d.implementations_completed,
    usage: d.usage,
  }));
  developers.sort(
    (a, b) =>
      b.implementations - a.implementations || b.active_days - a.active_days || compare(a.developer, b.developer),
  );

  // Delivery and register ----------------------------------------------------------------
  const intents = new Map<string, IntentReport>(input.intents.map((i) => [`${i.space}\u0000${i.dir_name}`, i]));
  const register: ImpactRegisterEntry[] = period.implementations.map((impl) => {
    const meta = intents.get(`${impl.space}\u0000${impl.dir_name}`);
    const completedAt = meta?.completed_at ?? null;
    // Only a completion that happened by the end of the period counts towards elapsed time.
    const completedByCutoff = completedAt !== null && completedAt < period.period.end;
    return {
      space: impl.space,
      intent_id: impl.intent_id,
      slug: impl.slug,
      registered: impl.registered,
      ticket: null,
      work_type: null,
      flow: null,
      status: impl.current_status,
      started_before_period: impl.started_before_period,
      completed_in_period: impl.completed_in_period,
      started_at: meta?.started_at ?? null,
      completed_at: completedByCutoff ? completedAt : null,
      elapsed_hours: completedByCutoff ? (meta?.elapsed_hours ?? null) : null,
      contributors: impl.contributors.map(name).sort(),
      stages_completed: impl.milestones.stages_completed,
      usage: impl.usage,
      evidence: null,
    };
  });
  register.sort(
    (a, b) =>
      Number(b.completed_in_period) - Number(a.completed_in_period) ||
      compare(b.completed_at ?? "", a.completed_at ?? "") ||
      compare(a.space, b.space) ||
      compare(a.slug, b.slug),
  );

  const elapsed = register
    .filter((r) => r.completed_in_period && r.elapsed_hours !== null)
    .map((r) => r.elapsed_hours as number);
  const statusCounts = new Map<string, number>();
  for (const r of register) statusCounts.set(r.status, (statusCounts.get(r.status) ?? 0) + 1);

  return {
    impact_schema_version: IMPACT_SCHEMA_VERSION,
    generated_at: options.generatedAt ?? input.generated_at,
    project: { name: options.project },
    source: input.source,
    aidlc_compatibility: input.aidlc_compatibility,
    period: period.period,
    coverage: period.coverage,
    privacy: { developer_names: options.hideDeveloperNames ? "hidden" : "shown" },
    adoption: {
      eligibility_basis: rosterConfigured ? "roster" : "observed",
      eligible_developers: eligibleCount,
      adopted_as_of_cutoff: adopted,
      adopted_pct: eligibleCount ? round((adopted / eligibleCount) * 100, 2) : null,
      active_in_period: p.active_developers,
      active_eligible_in_period: p.active_on_roster,
      active_not_eligible_in_period: p.active_not_on_roster,
      recent: {
        from: recent.period.from,
        to: recent.period.to,
        days: recent.period.days,
        active_developers: recent.project.active_developers,
        active_eligible: recent.project.active_on_roster,
        active_pct: recent.project.adoption_pct,
      },
      monthly,
      weekly: p.weekly,
    },
    delivery: {
      implementations_worked_on: p.implementations_worked_on,
      registered: register.filter((r) => r.registered).length,
      unregistered: p.data_quality.unregistered_implementations,
      started_in_period: register.filter((r) => !r.started_before_period).length,
      completed_in_period: p.implementations_completed,
      not_completed_in_period: p.implementations_worked_on - p.implementations_completed,
      by_current_status: [...statusCounts]
        .sort(([a], [b]) => compare(a, b))
        .map(([status, implementations]) => ({ status, implementations })),
      workflows_started: p.milestones.workflows_started,
      workflows_completed: p.milestones.workflows_completed,
      stages_completed: p.milestones.stages_completed,
      stages: p.stages,
      elapsed_hours_completed: {
        implementations: elapsed.length,
        median: median(elapsed),
        total: elapsed.length
          ? round(
              elapsed.reduce((a, b) => a + b, 0),
              2,
            )
          : null,
      },
      usage: p.usage,
      ambiguous_usage: p.ambiguous_usage,
      unattributed_usage: p.unattributed_usage,
      tickets: { available: false, reason: METADATA_REASON, referenced: null },
      work_types: { available: false, reason: METADATA_REASON, breakdown: null },
      flows: { available: false, reason: METADATA_REASON, breakdown: null },
    },
    developers,
    data_quality: p.data_quality,
    engineering_evidence: {
      available: false,
      reason: EVIDENCE_REASON,
      tests_added_or_modified: null,
      tests_executed: null,
      coverage_pct: null,
      requirements_traced: null,
    },
    register,
    definitions: DEFINITIONS,
    limitations: limitations(period, rosterConfigured),
    warnings: period.warnings,
  };
}

const DEFINITIONS: ImpactReport["definitions"] = [
  {
    term: "Eligible developer",
    definition:
      "A member of the team roster (.aidlc-usage/team.json). The roster is the current team, not historical membership. Without a roster there is no denominator and percentages are unavailable.",
  },
  {
    term: "Adopted (as of cutoff)",
    definition:
      "An eligible developer with any AI-DLC activity recorded on main up to the last day of the reporting period.",
  },
  {
    term: "Active",
    definition:
      "A developer with any AI-DLC audit event recorded in the window, attributed to them through git history.",
  },
  {
    term: "Recent participation",
    definition: `Active developers in the last ${RECENT_WINDOW_DAYS} days of the reporting period (or the whole period when it is shorter).`,
  },
  {
    term: "Implementation (intent)",
    definition:
      "One AI-DLC intent: a unit of work with its own audit trail. An intent is not a ticket; one ticket can span several intents or none.",
  },
  {
    term: "Completed",
    definition: "An implementation whose AI-DLC workflow recorded a completion within the reporting period.",
  },
  {
    term: "Elapsed time",
    definition:
      "Wall-clock time from an implementation's first workflow start to its completion. It includes nights, weekends and waiting time, and is not effort.",
  },
  {
    term: "Token usage and cost",
    definition:
      "AI-DLC's own recorded token counts, and its cost estimates at list price. They are estimates, not a bill, and appear when a stage or workflow completes.",
  },
];

function limitations(period: ReturnType<typeof generatePeriodReport>, rosterConfigured: boolean): string[] {
  const out = [
    "Only work merged to main is counted, and identity is the git author of the audit records.",
    "Activity counts describe how AI-DLC was used. They do not measure individual capability, effort or productivity, and no productivity gain or loss is claimed.",
    "Token usage for a period is the recorded change in cumulative snapshots, which appear when stages and workflows complete.",
    METADATA_REASON,
    `${EVIDENCE_REASON} The engineering evidence section is therefore unavailable rather than zero.`,
  ];
  if (!rosterConfigured) {
    out.push("No team roster is configured, so eligible developers and adoption percentages are unavailable.");
  } else {
    out.push("Eligibility uses the current roster; people who joined or left during the period are not distinguished.");
  }
  if (period.coverage.empty) out.push("No AI-DLC activity was recorded in the reporting period.");
  if (period.coverage.starts_before_history) {
    out.push(
      `The reporting period starts before the first recorded activity (${period.coverage.history_from?.slice(0, 10) ?? "none"}); no earlier data exists.`,
    );
  }
  if (period.project.usage.partial) {
    out.push(`Some token and cost figures are partial (${period.project.usage.flags.join(", ")}); they are marked *.`);
  }
  const dq = period.project.data_quality;
  if (dq.ambiguous_events || dq.unattributed_events) {
    out.push(
      "Some activity could not be attributed to a single developer. It is counted for the project but never assigned to a person.",
    );
  }
  return out;
}

/** Calendar months overlapping `[from, to]`, each clipped to the period. */
function monthsOf(from: string, to: string): [string, string][] {
  const out: [string, string][] = [];
  let start = from;
  while (start <= to) {
    const [y, m] = start.split("-").map(Number);
    const nextMonth = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
    const end = minDay(addDays(nextMonth, -1), to);
    out.push([start, end]);
    start = nextMonth;
  }
  return out;
}

function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

function dayIndex(day: string): number {
  return Date.parse(`${day}T00:00:00.000Z`) / DAY_MS;
}

const maxDay = (a: string, b: string) => (a > b ? a : b);
const minDay = (a: string, b: string) => (a < b ? a : b);
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

function median(values: number[]): number | null {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return round(s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2, 2);
}

function round(n: number, places: number): number {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}
