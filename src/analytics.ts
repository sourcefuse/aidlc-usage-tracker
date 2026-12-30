// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

/**
 * Date-range analytics over a report's normalised `history` (see README "Period analytics").
 *
 * Platform-independent: this module imports nothing from Node.js, so the same calculations
 * run in the CLI, in tests and in a browser dashboard that loaded `usage-report.json`.
 *
 * Periods are whole UTC days, `from` and `to` inclusive. Usage for a period is the change in
 * each audit file's cumulative ledger between the start and the end of the period, where the
 * ledger at an instant is exactly the lifetime accounting (`accountShard`) applied to the
 * snapshots recorded before it. Period figures therefore telescope: consecutive periods add
 * up to the lifetime total wherever no ledger reset intervenes.
 */
import { accountShard, addUsage } from "./accounting.ts";
import { isCalendarDay } from "./dates.ts";
import { metadataAt } from "./metadata.ts";
import type {
  AdoptionBucket,
  AdoptionDeveloper,
  AdoptionRate,
  AdoptionReport,
  AuditEvent,
  History,
  HistoryActivityDay,
  HistoryDeveloper,
  HistoryEvent,
  HistoryLocation,
  HistoryOwner,
  HistoryUsageSnapshot,
  MembershipInterval,
  PeriodDay,
  PeriodDeveloper,
  PeriodDeveloperStatus,
  PeriodEventCounts,
  PeriodImplementation,
  PeriodPreset,
  PeriodRange,
  PeriodReport,
  PeriodStageActivity,
  PeriodUsage,
  PeriodWeek,
  Report,
  Usage,
} from "./types.ts";

/** The parts of `usage-report.json` the analytics read. */
export type PeriodReportInput = Pick<Report, "generated_at" | "history" | "intents" | "developers">;

export interface PeriodOptions {
  /** Anchor day for presets; defaults to the report's `generated_at`. */
  now?: string | Date;
}

const DAY_MS = 86_400_000;
const MAX_PERIOD_DAYS = 3_660;
const PRESET_DAYS: Record<Exclude<PeriodPreset, "all">, number> = { "7d": 7, "30d": 30, "90d": 90 };
/** An ISO timestamp with an explicit `Z` or `±hh:mm` offset, so its UTC day never depends on the host. */
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/i;
const UNNAMED_STAGE = "(unnamed)";

const EVENT_FIELDS: Record<string, keyof PeriodEventCounts> = {
  SESSION_STARTED: "sessions_started",
  SESSION_RESUMED: "sessions_resumed",
  WORKFLOW_STARTED: "workflows_started",
  WORKFLOW_PARKED: "workflows_parked",
  WORKFLOW_UNPARKED: "workflows_unparked",
  WORKFLOW_COMPLETED: "workflows_completed",
  STAGE_STARTED: "stages_started",
  STAGE_COMPLETED: "stages_completed",
};

/** Resolves a preset or explicit range to inclusive UTC days, validating it. */
export function resolvePeriod(
  input: Pick<Report, "generated_at" | "history">,
  spec: PeriodPreset | PeriodRange,
  options: PeriodOptions = {},
): { from: string; to: string } {
  let from: string;
  let to: string;
  if (typeof spec === "string") {
    const anchor = toDay(options.now ?? input.generated_at, "now");
    if (spec === "all") {
      from = input.history.first_event_at ? toDay(input.history.first_event_at, "history") : anchor;
      to = input.history.last_event_at ? toDay(input.history.last_event_at, "history") : anchor;
    } else if (Object.hasOwn(PRESET_DAYS, spec)) {
      to = anchor;
      from = addDays(anchor, 1 - PRESET_DAYS[spec]);
    } else {
      throw new RangeError(`Unknown period preset: ${String(spec)} (use 7d, 30d, 90d or all)`);
    }
  } else {
    from = toDay(spec.from, "from");
    to = toDay(spec.to, "to");
  }
  if (from > to) throw new RangeError(`Period start ${from} is after its end ${to}.`);
  // Any range as long as the retained history is allowed, however long that history is.
  const { first_event_at: first, last_event_at: last } = input.history;
  const historyDays = first && last ? dayIndex(toDay(last, "history")) - dayIndex(toDay(first, "history")) + 1 : 0;
  const limit = Math.max(MAX_PERIOD_DAYS, historyDays);
  if (dayIndex(to) - dayIndex(from) + 1 > limit) {
    throw new RangeError(`Periods are limited to ${limit} days (the longer of ${MAX_PERIOD_DAYS} and the history).`);
  }
  return { from, to };
}

/** Calculates project, developer and implementation metrics for one period. */
export function generatePeriodReport(
  input: PeriodReportInput,
  spec: PeriodPreset | PeriodRange = "30d",
  options: PeriodOptions = {},
): PeriodReport {
  const h = input.history;
  if (!h) throw new Error("The report has no history; regenerate it with a tracker version that writes `history`.");
  const { from, to } = resolvePeriod(input, spec, options);
  const start = `${from}T00:00:00.000Z`;
  const end = `${addDays(to, 1)}T00:00:00.000Z`;
  const window: Window = { from, to, start, end };
  const inDays = (day: string) => day >= from && day <= to;
  const inPeriod = (at: string) => at >= start && at < end;

  const files = indexFiles(h.activity_days, h.usage_snapshots, h.events);
  const periodDays = h.activity_days.filter((d) => inDays(d.day));
  const periodEvents = h.events.filter((e) => inPeriod(e.at));
  const fileUsage = new Map<string, FileUsage>();
  for (const [path, file] of files) {
    const result = accountFile(file, window);
    if (result) fileUsage.set(path, result);
  }
  const intentFileUsage = (keep: (f: FileInfo) => boolean) =>
    combine([...fileUsage].filter(([path]) => keep(files.get(path) as FileInfo)).map(([, u]) => u));

  // Developers -------------------------------------------------------------------------
  const earliestDay = new Map<string, string>();
  for (const d of h.activity_days) {
    if (!d.developer_id) continue;
    const known = earliestDay.get(d.developer_id);
    if (known === undefined || d.day < known) earliestDay.set(d.developer_id, d.day);
  }
  const completedIntents = new Set(
    periodEvents.filter((e) => e.event === "WORKFLOW_COMPLETED" && e.intent_dir).map(intentKey),
  );
  const lifetimeById = new Map(input.developers.map((d) => [d.developer_id, d.lifetime_usage]));

  const developers: PeriodDeveloper[] = h.developers.map((d) => {
    const days = periodDays.filter((a) => a.developer_id === d.developer_id);
    const events = periodEvents.filter((e) => e.developer_id === d.developer_id);
    const intents = new Set(days.filter((a) => a.intent_dir).map(intentKey));
    const first = earliestDay.get(d.developer_id);
    const status: PeriodDeveloperStatus =
      days.length > 0 ? "active" : first !== undefined && first < from ? "previously_active" : "no_recorded_activity";
    return {
      developer_id: d.developer_id,
      developer: d.developer,
      on_roster: d.on_roster,
      status,
      active_days: new Set(days.map((a) => a.day)).size,
      first_activity: minOf(days.map((a) => a.first_at)),
      last_activity: maxOf(days.map((a) => a.last_at)),
      events: sum(days.map((a) => a.events)),
      milestones: countEvents(events),
      implementations: intents.size,
      implementations_completed: [...intents].filter((k) => completedIntents.has(k)).length,
      daily_activity: [
        ...groupSum(
          days,
          (a) => a.day,
          (a) => a.events,
        ),
      ].map(([day, events]) => ({ day, events })),
      usage: intentFileUsage((f) => f.location.intent_dir !== null && f.owner.developer_id === d.developer_id),
      lifetime_usage: lifetimeById.get(d.developer_id) ?? null,
    };
  });

  // Implementations --------------------------------------------------------------------
  const intentMeta = new Map(input.intents.map((i) => [`${i.space}\u0000${i.dir_name}`, i]));
  const byIntent = new Map<string, HistoryActivityDay[]>();
  for (const d of periodDays) {
    if (d.intent_dir) byIntent.set(intentKey(d), [...(byIntent.get(intentKey(d)) ?? []), d]);
  }
  const implementations: PeriodImplementation[] = [...byIntent]
    .sort(([a], [b]) => compare(a, b))
    .map(([key, days]) => {
      const { space, intent_dir } = days[0];
      const dir = intent_dir as string;
      const meta = intentMeta.get(key);
      const events = periodEvents.filter((e) => e.space === space && e.intent_dir === dir);
      const milestones = countEvents(events);
      const owners = new Map<string, { owner: HistoryOwner; events: number; files: Set<string> }>();
      for (const d of days) {
        const k = ownerKey(d);
        const row = owners.get(k) ?? { owner: ownerOf(d), events: 0, files: new Set<string>() };
        row.events += d.events;
        row.files.add(d.audit_file);
        owners.set(k, row);
      }
      const usageOf = (paths: Iterable<string>) => combine([...paths].flatMap((p) => fileUsage.get(p) ?? []));
      return {
        space,
        intent_id: meta?.intent_id ?? days[0].intent_id ?? dir,
        slug: meta?.slug ?? dir,
        dir_name: dir,
        registered: meta?.registered ?? false,
        current_status: meta?.status ?? "unknown",
        started_before_period: h.activity_days.some((a) => a.space === space && a.intent_dir === dir && a.day < from),
        completed_in_period: milestones.workflows_completed > 0,
        first_activity: minOf(days.map((a) => a.first_at)) as string,
        last_activity: maxOf(days.map((a) => a.last_at)) as string,
        contributors: [...new Set(days.filter((a) => a.attribution === "attributed").map((a) => a.developer))].sort(),
        events: sum(days.map((a) => a.events)),
        milestones,
        stages: stageActivity(events),
        usage: usageOf(new Set(days.map((a) => a.audit_file))),
        by_developer: [...owners.values()]
          .sort((a, b) => compare(a.owner.developer, b.owner.developer))
          .map((o) => ({ ...o.owner, events: o.events, usage: usageOf(o.files) })),
        lifetime_usage: meta?.usage ?? null,
        lifetime_usage_partial: meta?.usage_partial ?? false,
        metadata: meta?.metadata
          ? metadataAt(
              meta.metadata,
              (h.metadata_events ?? []).filter((e) => e.space === space && e.intent_dir === dir),
              end,
            )
          : null,
      };
    });

  // Project ----------------------------------------------------------------------------
  const rosterConfigured = h.roster_configured;
  // `all` ends at the last recorded event, but the current team is the one on the report date.
  const today = toDay(options.now ?? input.generated_at, "now");
  const adoption = calculateAdoption(h, { from, to }, spec === "all" && today > to ? today : to);
  // Legacy roster members are always eligible, so these match the whole roster unless memberships are configured.
  const eligible = new Set(
    adoption.developers.filter((d) => d.classification === "eligible").map((d) => d.developer_id),
  );
  const pool = rosterConfigured ? developers.filter((d) => eligible.has(d.developer_id)) : developers;
  const active = developers.filter((d) => d.status === "active");
  const activeOnRoster = active.filter((d) => d.on_roster).length;

  const warnings = [...adoption.warnings];
  if (h.first_event_at === null) warnings.push("The report has no recorded AI-DLC activity.");
  else if (end <= h.first_event_at || (h.last_event_at !== null && start > h.last_event_at)) {
    warnings.push("The period lies outside the recorded history.");
  }

  const project: PeriodReport["project"] = {
    team_size: adoption.eligible_at_cutoff,
    active_developers: active.length,
    active_on_roster: rosterConfigured ? activeOnRoster : null,
    active_not_on_roster: active.filter((d) => !d.on_roster).length,
    adoption_pct: adoption.recent_participation.percentage,
    adoption,
    previously_active: pool.filter((d) => d.status === "previously_active").length,
    no_recorded_activity: pool.filter((d) => d.status === "no_recorded_activity").length,
    events: sum(periodDays.map((a) => a.events)),
    milestones: countEvents(periodEvents),
    implementations_worked_on: implementations.length,
    implementations_completed: implementations.filter((i) => i.completed_in_period).length,
    stages: stageActivity(periodEvents),
    ...trends(window, periodDays, periodEvents),
    usage: intentFileUsage((f) => f.location.intent_dir !== null),
    ambiguous_usage: intentFileUsage((f) => f.location.intent_dir !== null && f.owner.attribution === "ambiguous"),
    unattributed_usage: intentFileUsage(
      (f) => f.location.intent_dir !== null && f.owner.attribution === "unattributed",
    ),
    data_quality: {
      ambiguous_events: sum(periodDays.filter((a) => a.attribution === "ambiguous").map((a) => a.events)),
      unattributed_events: sum(periodDays.filter((a) => a.attribution === "unattributed").map((a) => a.events)),
      unregistered_implementations: implementations.filter((i) => !i.registered).length,
    },
  };

  return {
    period: { from, to, days: dayIndex(to) - dayIndex(from) + 1, start, end },
    coverage: {
      history_from: h.first_event_at,
      history_to: h.last_event_at,
      starts_before_history: h.first_event_at === null || start < h.first_event_at,
      ends_after_history: h.last_event_at === null || end > h.last_event_at,
      empty: periodDays.length === 0,
    },
    roster_configured: rosterConfigured,
    project,
    developers,
    implementations,
    warnings,
  };
}

// ---------------------------------------------------------------------------------------
// Membership and adoption
// ---------------------------------------------------------------------------------------

type DayRange = AdoptionReport["period"];

interface MemberActivity {
  /** Undefined for a legacy member assumed eligible on all days. */
  eligibleIntervals: MembershipInterval[] | undefined;
  eligibleAtCutoff: boolean;
  lifetime: boolean;
  weeks: Set<string>;
  months: Set<string>;
}

/**
 * Shared by the normalised report and date-range analytics. Ranges are inclusive UTC days.
 * `asOf` is the cutoff for the current team and must not be before the end of the period.
 */
export function calculateAdoption(history: History, period: DayRange, asOf: string = period.to): AdoptionReport {
  const { from, to } = period;
  const rosterConfigured = history.roster_configured;
  const roster = new Map<string, MemberActivity>();
  const developers = history.developers.map((d) => {
    const classification = classifyMembership(d, asOf, rosterConfigured);
    if (classification.membership_source !== null) {
      roster.set(d.developer_id, {
        eligibleIntervals: d.memberships?.filter((m) => m.eligible_for_adoption),
        eligibleAtCutoff: classification.classification === "eligible",
        lifetime: false,
        weeks: new Set(),
        months: new Set(),
      });
    }
    return classification;
  });

  for (const day of history.activity_days) {
    if (day.attribution !== "attributed" || day.developer_id === null || day.day > asOf) continue;
    const member = roster.get(day.developer_id);
    if (!member || (member.eligibleIntervals && !member.eligibleIntervals.some((m) => inMembership(m, day.day)))) {
      continue;
    }
    member.lifetime = true;
    if (day.day >= from && day.day <= to) {
      member.weeks.add(weekStart(day.day));
      member.months.add(day.day.slice(0, 7));
    }
  }

  const currentMembers = [...roster.values()].filter((m) => m.eligibleAtCutoff);
  const eligible = rosterConfigured ? currentMembers.length : null;
  const recent = (member: MemberActivity) => member.weeks.size > 0;
  const historical = (range: DayRange, participated: (member: MemberActivity) => boolean): AdoptionRate => {
    let denominator = 0;
    let numerator = 0;
    if (range.from <= range.to) {
      for (const member of roster.values()) {
        const intervals = member.eligibleIntervals;
        if (intervals && !intervals.some((m) => m.from <= range.to && beforeMembershipEnd(m, range.from))) continue;
        denominator++;
        if (participated(member)) numerator++;
      }
    }
    return adoptionRate(numerator, rosterConfigured ? denominator : null);
  };

  const warnings: string[] = [];
  if (!rosterConfigured) {
    warnings.push("No roster configured: adoption percentages are unavailable.");
  }
  const assumed = history.developers.filter((d) => roster.has(d.developer_id) && d.memberships === undefined);
  if (assumed.length) {
    const names = assumed.map((d) => d.developer).join(", ");
    warnings.push(
      `Historical membership is assumed for ${assumed.length} roster entries without memberships: ${names}.`,
    );
  }

  return {
    period,
    as_of: asOf,
    eligible_at_cutoff: eligible,
    lifetime_adoption: adoptionRate(currentMembers.filter((m) => m.lifetime).length, eligible),
    recent_participation: adoptionRate(currentMembers.filter(recent).length, eligible),
    historical_participation: historical(period, recent),
    weekly: adoptionBuckets(period, "week", (range) => {
      const key = weekStart(range.from);
      return historical(range, (m) => m.weeks.has(key));
    }),
    monthly: adoptionBuckets(period, "month", (range) => {
      const key = range.from.slice(0, 7);
      return historical(range, (m) => m.months.has(key));
    }),
    developers,
    warnings,
  };
}

function classifyMembership(d: HistoryDeveloper, cutoff: string, rosterConfigured: boolean): AdoptionDeveloper {
  const developer_id = d.developer_id;
  if (!rosterConfigured || !d.on_roster) {
    return {
      developer_id,
      classification: rosterConfigured ? "unmatched" : "unclassified",
      membership_source: null,
      role: null,
    };
  }
  if (d.memberships === undefined) {
    return { developer_id, classification: "eligible", membership_source: "assumed", role: null };
  }
  const membership = d.memberships.find((m) => inMembership(m, cutoff));
  let classification: AdoptionDeveloper["classification"] = "unclassified";
  if (membership) classification = membership.eligible_for_adoption ? "eligible" : "ineligible";
  else if (d.memberships.some((m) => m.eligible_for_adoption && m.from < cutoff)) classification = "former";
  return { developer_id, classification, membership_source: "explicit", role: membership?.role ?? null };
}

function beforeMembershipEnd(m: MembershipInterval, day: string): boolean {
  return m.until === undefined || day < m.until;
}

function inMembership(m: MembershipInterval, day: string): boolean {
  return m.from <= day && beforeMembershipEnd(m, day);
}

function adoptionRate(numerator: number, denominator: number | null): AdoptionRate {
  return { numerator, denominator, percentage: denominator ? round((numerator / denominator) * 100, 2) : null };
}

function adoptionBuckets(
  period: DayRange,
  unit: "week" | "month",
  calculate: (period: DayRange) => AdoptionRate,
): AdoptionBucket[] {
  const buckets: AdoptionBucket[] = [];
  const cutoff = Date.parse(`${period.to}T00:00:00.000Z`);
  for (let from = period.from; from <= period.to; ) {
    const end = new Date(`${from}T00:00:00.000Z`);
    if (unit === "week") end.setUTCDate(end.getUTCDate() + 6 - mondayOffset(end));
    else end.setUTCMonth(end.getUTCMonth() + 1, 0);
    const to = new Date(Math.min(end.getTime(), cutoff)).toISOString().slice(0, 10);
    buckets.push({ from, to, ...calculate({ from, to }) });
    if (to === period.to) break;
    from = addDays(to, 1);
  }
  return buckets;
}

// ---------------------------------------------------------------------------------------
// Usage accounting
// ---------------------------------------------------------------------------------------

interface Window {
  from: string;
  to: string;
  start: string;
  end: string;
}

interface FileInfo {
  owner: HistoryOwner;
  location: HistoryLocation;
  days: HistoryActivityDay[];
  snapshots: HistoryUsageSnapshot[];
  /** Stage and workflow completion events, which should each be covered by a snapshot. */
  completions: HistoryEvent[];
}

interface FileUsage {
  usage: Usage | null;
  flags: Set<string>;
}

function indexFiles(
  days: HistoryActivityDay[],
  snapshots: HistoryUsageSnapshot[],
  events: HistoryEvent[],
): Map<string, FileInfo> {
  const files = new Map<string, FileInfo>();
  const get = (row: HistoryActivityDay | HistoryUsageSnapshot | HistoryEvent) => {
    let file = files.get(row.audit_file);
    if (!file) {
      file = { owner: ownerOf(row), location: locationOf(row), days: [], snapshots: [], completions: [] };
      files.set(row.audit_file, file);
    }
    return file;
  };
  for (const d of days) get(d).days.push(d);
  for (const s of snapshots) {
    // Match the lifetime ledger: a stage snapshot needs a stage identity.
    if (s.scope === "workflow" || s.stage_key !== null) get(s).snapshots.push(s);
  }
  for (const e of events) {
    // Stage completions without a stage aren't accounted, as in the lifetime totals.
    const counted = e.event === "WORKFLOW_COMPLETED" || (e.event === "STAGE_COMPLETED" && e.stage_key !== null);
    if (counted) get(e).completions.push(e);
  }
  const byRecordOrder = (a: HistoryEvent | HistoryUsageSnapshot, b: HistoryEvent | HistoryUsageSnapshot) =>
    compare(a.at, b.at) || (a.record_index ?? -1) - (b.record_index ?? -1);
  for (const f of files.values()) {
    f.snapshots.sort(byRecordOrder);
    f.completions.sort(byRecordOrder);
  }
  return files;
}

/**
 * Usage one audit file recorded in the period, or null when the file has no activity in it.
 *
 * - Baseline: the ledger just before the period; end: the ledger at the end of the period.
 * - `baseline_missing`: the opening ledger lacks usage for earlier activity that the closing
 *   ledger may include (an upper bound).
 * - `usage_pending`: activity after the last snapshot in the period; that usage is not recorded
 *   yet. With no snapshot in the period at all, usage is unavailable (null), never 0.
 * - `usage_missing`: a completion in the period has no covering snapshot. A workflow total
 *   selected by the ledger also covers stage completions through that snapshot.
 * - A snapshot lower than the previous one in its scope means the ledger was reset. Across a
 *   baseline that cannot be reconstructed: `ledger_reset` and null. Without a baseline the
 *   latest values are used as the lifetime accounting does: `usage_decreased`.
 * - A negative difference in any field: `inconsistent_snapshots` and null.
 */
function accountFile(file: FileInfo, w: Window): FileUsage | null {
  const days = file.days.filter((d) => d.day >= w.from && d.day <= w.to);
  if (days.length === 0) return null;
  const flags = new Set<string>();
  const before = file.snapshots.filter((s) => s.at < w.start);
  const upTo = file.snapshots.filter((s) => s.at < w.end);
  const within = upTo.slice(before.length);
  const completions = file.completions.filter((e) => e.at >= w.start && e.at < w.end);
  if (within.length === 0) {
    if (completions.length > 0) flags.add("usage_missing");
    flags.add("usage_pending");
    return { usage: null, flags };
  }
  if ((within.at(-1) as HistoryUsageSnapshot).at < (maxOf(days.map((d) => d.last_at)) as string)) {
    flags.add("usage_pending");
  }
  const baseline = ledgerAt(before);
  const closing = ledgerAt(upTo);
  if (uncoveredScopes(completions, within, closing.workflow).size > 0) flags.add("usage_missing");
  const priorCompletions = file.completions.filter((e) => e.at < w.start);
  const uncoveredAtStart = uncoveredScopes(priorCompletions, before, baseline.workflow);
  const includesEarlierUsage = closing.workflow
    ? closing.workflow.at >= w.start && uncoveredAtStart.size > 0
    : within.some((s) => s.scope === "stage" && uncoveredAtStart.has(scopeOf(s)));
  if (includesEarlierUsage || (baseline.total === null && file.days.some((d) => d.day < w.from))) {
    flags.add("baseline_missing");
  }
  if (decreased(before, within)) {
    if (before.length > 0) {
      flags.add("ledger_reset");
      return { usage: null, flags };
    }
    flags.add("usage_decreased");
  }
  const usage = subtract(closing.total, baseline.total);
  if (!usage) flags.add("inconsistent_snapshots");
  return { usage, flags };
}

/** The lifetime ledger total and its workflow snapshot when the workflow supplies the total. */
function ledgerAt(snapshots: HistoryUsageSnapshot[]): { total: Usage | null; workflow?: HistoryUsageSnapshot } {
  const events: AuditEvent[] = snapshots.map((s, index) => ({
    event: s.scope === "stage" ? "STAGE_COMPLETED" : "WORKFLOW_COMPLETED",
    timestamp: s.at,
    // stage_key, not stage: redacted stage names are null but must stay distinct.
    stage: s.stage_key,
    usage: s.usage,
    index,
  }));
  const { total, unstagedTokens } = accountShard(events);
  // The lifetime ledger chooses the workflow when it exists and has at least as many tokens as the stage sum.
  const workflow =
    unstagedTokens !== null && unstagedTokens >= 0 ? snapshots.findLast((s) => s.scope === "workflow") : undefined;
  return { total, workflow };
}

/** Accounting scope of a snapshot or completion event: the workflow, or one stage. */
const scopeOf = (s: HistoryUsageSnapshot | HistoryEvent) =>
  ("scope" in s ? s.scope === "workflow" : s.event === "WORKFLOW_COMPLETED") ? "workflow" : `stage:${s.stage_key}`;

/** Keeps the latest record per scope and the number of records tied at its timestamp. */
function latestByScope<T extends HistoryUsageSnapshot | HistoryEvent>(records: T[]) {
  const latest = new Map<string, { record: T; count: number }>();
  for (const record of records) {
    const scope = scopeOf(record);
    const prior = latest.get(scope);
    latest.set(scope, { record, count: prior && prior.record.at === record.at ? prior.count + 1 : 1 });
  }
  return latest;
}

function uncoveredScopes(
  completions: HistoryEvent[],
  snapshots: HistoryUsageSnapshot[],
  workflow: HistoryUsageSnapshot | undefined,
): Set<string> {
  const uncovered = new Set<string>();
  const latestSnapshots = latestByScope(snapshots);
  for (const [scope, completion] of latestByScope(completions)) {
    if (scope !== "workflow" && workflow && coversCompletion(workflow, completion.record, false)) continue;
    const snapshot = latestSnapshots.get(scope);
    // Older reports can prove an equal-time match when each completion has its own snapshot.
    if (!snapshot || !coversCompletion(snapshot.record, completion.record, snapshot.count >= completion.count)) {
      uncovered.add(scope);
    }
  }
  return uncovered;
}

function coversCompletion(
  snapshot: HistoryUsageSnapshot,
  completion: HistoryEvent,
  legacyTieCovered: boolean,
): boolean {
  if (snapshot.at !== completion.at) return snapshot.at > completion.at;
  if (snapshot.record_index === undefined || completion.record_index === undefined) return legacyTieCovered;
  return snapshot.record_index >= completion.record_index;
}

/** True when any cumulative counter falls between consecutive snapshots of the same scope. */
function decreased(before: HistoryUsageSnapshot[], within: HistoryUsageSnapshot[]): boolean {
  const latest = new Map<string, Usage>();
  for (const s of before) latest.set(scopeOf(s), s.usage);
  for (const s of within) {
    const previous = latest.get(scopeOf(s));
    if (previous && counterDropped(previous, s.usage)) return true;
    latest.set(scopeOf(s), s.usage);
  }
  return false;
}

function counterDropped(previous: Usage, next: Usage): boolean {
  return (
    next.input < previous.input ||
    next.output < previous.output ||
    next.cacheRead < previous.cacheRead ||
    next.cacheWrite < previous.cacheWrite ||
    (next.costUsd !== null && previous.costUsd !== null && next.costUsd < previous.costUsd)
  );
}

/** `end - base`; null when any field would be negative (inconsistent snapshots). */
function subtract(end: Usage | null, base: Usage | null): Usage | null {
  if (!end) return null;
  if (!base) return { ...end };
  const diff = {
    input: end.input - base.input,
    output: end.output - base.output,
    cacheRead: end.cacheRead - base.cacheRead,
    cacheWrite: end.cacheWrite - base.cacheWrite,
  };
  if (Object.values(diff).some((v) => v < 0)) return null;
  // Cost of a scope with no priced portion is unknown, not 0, but contributes no priced cost.
  const cost = end.costUsd === null ? null : round(end.costUsd - (base.costUsd ?? 0), 6);
  if (cost !== null && cost < 0) return null;
  return { ...diff, costUsd: cost, hasUnpriced: end.hasUnpriced };
}

function combine(parts: FileUsage[]): PeriodUsage {
  let usage: Usage | null = null;
  const flags = new Set<string>();
  for (const p of parts) {
    usage = addUsage(usage, p.usage);
    for (const f of p.flags) flags.add(f);
  }
  if (usage?.costUsd != null) usage = { ...usage, costUsd: round(usage.costUsd, 6) };
  return { usage, partial: flags.size > 0, flags: [...flags].sort() };
}

// ---------------------------------------------------------------------------------------
// Activity helpers
// ---------------------------------------------------------------------------------------

function trends(
  w: Window,
  days: HistoryActivityDay[],
  events: HistoryEvent[],
): { daily: PeriodDay[]; weekly: PeriodWeek[] } {
  const daily = new Map<string, PeriodDay & { ids: Set<string> }>();
  for (let day = w.from; day <= w.to; day = addDays(day, 1)) {
    daily.set(day, { day, active_developers: 0, events: 0, sessions: 0, stages_completed: 0, ids: new Set() });
  }
  for (const d of days) {
    const row = daily.get(d.day) as PeriodDay & { ids: Set<string> };
    row.events += d.events;
    if (d.developer_id) row.ids.add(d.developer_id);
  }
  for (const e of events) {
    const row = daily.get(e.at.slice(0, 10)) as PeriodDay & { ids: Set<string> };
    if (e.event === "SESSION_STARTED" || e.event === "SESSION_RESUMED") row.sessions++;
    if (e.event === "STAGE_COMPLETED") row.stages_completed++;
  }
  const weekly = new Map<string, PeriodWeek & { ids: Set<string> }>();
  for (const row of daily.values()) {
    const start = weekStart(row.day);
    const week = weekly.get(start) ?? {
      week_start: start,
      days_in_period: 0,
      active_developers: 0,
      events: 0,
      sessions: 0,
      stages_completed: 0,
      ids: new Set<string>(),
    };
    week.days_in_period++;
    week.events += row.events;
    week.sessions += row.sessions;
    week.stages_completed += row.stages_completed;
    for (const id of row.ids) week.ids.add(id);
    weekly.set(start, week);
  }
  const strip = <T extends { ids: Set<string>; active_developers: number }>({ ids, ...rest }: T) => ({
    ...rest,
    active_developers: ids.size,
  });
  return { daily: [...daily.values()].map(strip), weekly: [...weekly.values()].map(strip) };
}

function countEvents(events: HistoryEvent[]): PeriodEventCounts {
  const counts: PeriodEventCounts = {
    sessions_started: 0,
    sessions_resumed: 0,
    workflows_started: 0,
    workflows_parked: 0,
    workflows_unparked: 0,
    workflows_completed: 0,
    stages_started: 0,
    stages_completed: 0,
  };
  for (const e of events) {
    const field = EVENT_FIELDS[e.event];
    if (field) counts[field]++;
  }
  return counts;
}

function stageActivity(events: HistoryEvent[]): PeriodStageActivity[] {
  const stages = new Map<string, PeriodStageActivity>();
  for (const e of events) {
    if (e.event !== "STAGE_STARTED" && e.event !== "STAGE_COMPLETED") continue;
    const stage = e.stage ?? UNNAMED_STAGE;
    const row = stages.get(stage) ?? { stage, started: 0, completed: 0 };
    if (e.event === "STAGE_STARTED") row.started++;
    else row.completed++;
    stages.set(stage, row);
  }
  return [...stages.values()].sort((a, b) => compare(a.stage, b.stage));
}

const intentKey = (r: HistoryLocation) => `${r.space}\u0000${r.intent_dir}`;
const ownerKey = (r: HistoryOwner) => r.developer_id ?? r.developer;
const ownerOf = (r: HistoryOwner): HistoryOwner => ({
  developer_id: r.developer_id,
  developer: r.developer,
  attribution: r.attribution,
});
const locationOf = (r: HistoryLocation): HistoryLocation => ({
  space: r.space,
  intent_id: r.intent_id,
  intent_dir: r.intent_dir,
  audit_file: r.audit_file,
});

function groupSum<T>(rows: T[], key: (r: T) => string, value: (r: T) => number): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of [...rows].sort((a, b) => compare(key(a), key(b)))) out.set(key(r), (out.get(key(r)) ?? 0) + value(r));
  return out;
}

// ---------------------------------------------------------------------------------------
// Dates and numbers
// ---------------------------------------------------------------------------------------

/** UTC day of a `YYYY-MM-DD` date, an ISO timestamp or a Date; rejects anything else. */
function toDay(value: string | Date, name: string): string {
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new RangeError(`Invalid ${name} date.`);
    return value.toISOString().slice(0, 10);
  }
  if (isCalendarDay(value)) return value;
  const match = typeof value === "string" ? TIMESTAMP.exec(value) : null;
  // The calendar date is checked as written, so `2026-02-30T…` is rejected rather than rolled over.
  if (match && isCalendarDay(match[1])) {
    const parsed = new Date(value as string);
    if (!Number.isNaN(parsed.getTime())) return parsed.toISOString().slice(0, 10);
  }
  throw new RangeError(
    `Invalid ${name} date: ${String(value)} (use YYYY-MM-DD or an ISO timestamp with Z or a ±hh:mm offset).`,
  );
}

function mondayOffset(date: Date): number {
  return (date.getUTCDay() + 6) % 7;
}

function weekStart(day: string): string {
  return addDays(day, -mondayOffset(new Date(`${day}T00:00:00.000Z`)));
}

function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00.000Z`) + n * DAY_MS).toISOString().slice(0, 10);
}

function dayIndex(day: string): number {
  return Date.parse(`${day}T00:00:00.000Z`) / DAY_MS;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function minOf(values: string[]): string | null {
  return values.length ? values.reduce((a, b) => (compare(b, a) < 0 ? b : a)) : null;
}

function maxOf(values: string[]): string | null {
  return values.length ? values.reduce((a, b) => (compare(b, a) > 0 ? b : a)) : null;
}

function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

function round(n: number, places: number): number {
  const f = 10 ** places;
  return Math.round(n * f) / f;
}
