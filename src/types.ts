// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

/** Token usage and estimated cost recorded by AI-DLC for one scope (stage, workflow, shard or intent). */
export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Priced portion in USD; null when no portion could be priced. */
  costUsd: number | null;
  /** True when some tokens came from a model without a known price. */
  hasUnpriced: boolean;
}

/** One audit event, reduced to the allow-listed fields the tracker needs. */
export interface AuditEvent {
  event: string;
  timestamp: string;
  stage: string | null;
  usage: Usage | null;
  /** Position in the shard, used as a stable tie-breaker for equal timestamps. */
  index: number;
}

/** Accounting result for one audit shard (one clone's ledger). */
export interface ShardAccount {
  total: Usage | null;
  /** Workflow total minus stage total, in tokens; null without a workflow total. */
  unstagedTokens: number | null;
  stagesCompleted: Set<string>;
  flags: Set<string>;
  firstStartedAt: string | null;
  lastCompletedAt: string | null;
  lastStageCompletedAt: string | null;
  activity: string[];
  sessions: string[];
}

export interface Identity {
  /** Stable key: `github:<login>` for noreply addresses, otherwise the email. */
  key: string;
  email: string;
  login: string | null;
  name: string;
}

export interface RosterMember {
  name: string;
  github: string | null;
  emails: string[];
}

export type Attribution = "attributed" | "ambiguous" | "unattributed";

export interface IntentReport {
  space: string;
  intent_id: string;
  slug: string;
  dir_name: string;
  registered: boolean;
  status: string;
  contributors: string[];
  started_at: string | null;
  completed_at: string | null;
  elapsed_hours: number | null;
  stages_completed: number;
  usage: Usage | null;
  usage_partial: boolean;
  unstaged_tokens: number | null;
  flags: string[];
  by_developer: { developer: string; attribution: Attribution; usage: Usage | null }[];
  /**
   * Intent metadata (#21). Absent (`undefined`) until metadata extraction exists; `null` when it ran
   * and the intent has no value. The impact report treats absent as unavailable, never as none.
   */
  ticket?: string | null;
  work_type?: string | null;
  flow?: string | null;
}

export interface DeveloperReport {
  /** Stable identifier (see `HistoryDeveloper.developer_id`). Added in v0.2; additive. */
  developer_id: string;
  developer: string;
  github: string | null;
  emails: string[];
  roster_status: "active" | "inactive_in_period" | "no_usage_recorded" | "unmatched";
  first_activity: string | null;
  last_activity: string | null;
  active_days: number;
  sessions: number;
  intents_participated_lifetime: number;
  intents_completed_lifetime: number;
  lifetime_usage: Usage | null;
}

export interface AuditFileReport {
  path: string;
  space: string;
  intent_dir: string | null;
  attribution: Attribution;
  authors: string[];
  usage: Usage | null;
  flags: string[];
}

export interface Report {
  schema_version: number;
  generated_at: string;
  source: { repo: string | null; ref: string | null; commit: string | null; shallow: boolean };
  aidlc_compatibility: { records_tested: string; format_checked: string };
  period: { since: string; until: string };
  warnings: string[];
  intents: IntentReport[];
  developers: DeveloperReport[];
  audit_files: AuditFileReport[];
  /** All-time normalised history, independent of `period`. Added in v0.2; additive. */
  history: History;
}

/**
 * Who a history record belongs to. Attributed records carry the developer's stable id;
 * ambiguous and unattributed records have a null id and the `(ambiguous)` /
 * `(unattributed)` bucket as `developer`, so they are never merged into a person.
 */
export interface HistoryOwner {
  developer_id: string | null;
  developer: string;
  attribution: Attribution;
}

/** Where a history record was recorded: the space, the intent (null at space level) and the audit file. */
export interface HistoryLocation {
  space: string;
  /** Registry UUID when registered, otherwise the intent directory name; null for space-level files. */
  intent_id: string | null;
  intent_dir: string | null;
  /** Repository-relative audit file path; joins to `audit_files[].path`. */
  audit_file: string;
}

export interface HistoryDeveloper {
  /**
   * Stable identifier: `github:<login>` when a GitHub login is known, otherwise the
   * lower-cased email, otherwise `roster:<name>` for roster members with neither.
   */
  developer_id: string;
  developer: string;
  github: string | null;
  emails: string[];
  on_roster: boolean;
  first_activity: string | null;
  last_activity: string | null;
}

/** One timestamped session, stage or workflow lifecycle event. */
export interface HistoryEvent extends HistoryOwner, HistoryLocation {
  at: string;
  event: string;
  /** Stage name, or null when there is none or it isn't a plain identifier (redacted). */
  stage: string | null;
  /** Groups a stage within its audit file even when `stage` is redacted; see `HistoryUsageSnapshot`. */
  stage_key: string | null;
}

/** All recorded audit events of one audit file on one UTC day, of any event type. */
export interface HistoryActivityDay extends HistoryOwner, HistoryLocation {
  /** UTC calendar day, `YYYY-MM-DD`. */
  day: string;
  events: number;
  first_at: string;
  last_at: string;
}

/** One cumulative usage snapshot exactly as recorded (repeated snapshots are all kept). */
export interface HistoryUsageSnapshot extends HistoryOwner, HistoryLocation {
  at: string;
  /** `stage` for STAGE_COMPLETED snapshots, `workflow` for WORKFLOW_COMPLETED snapshots. */
  scope: "stage" | "workflow";
  stage: string | null;
  /**
   * Stage identity within `audit_file`: the stage name, or `#1`, `#2`… (in order of first
   * appearance in the file) when the name is redacted. Null for workflow snapshots.
   */
  stage_key: string | null;
  usage: Usage;
}

export interface History {
  roster_configured: boolean;
  first_event_at: string | null;
  last_event_at: string | null;
  developers: HistoryDeveloper[];
  events: HistoryEvent[];
  activity_days: HistoryActivityDay[];
  usage_snapshots: HistoryUsageSnapshot[];
}

// ---------------------------------------------------------------------------
// Period analytics (src/analytics.ts)
// ---------------------------------------------------------------------------

/** Named periods ending on the anchor day (inclusive), or all available history. */
export type PeriodPreset = "7d" | "30d" | "90d" | "all";

/** Inclusive range of whole UTC days; each bound is a `YYYY-MM-DD` date or an ISO timestamp (truncated to its UTC day). */
export interface PeriodRange {
  from: string | Date;
  to: string | Date;
}

/**
 * Usage recorded in a period: the change in cumulative snapshots, not necessarily the exact
 * consumption on those dates. `usage` is null when nothing could be calculated reliably.
 */
export interface PeriodUsage {
  usage: Usage | null;
  /** True when some contributing audit file's figure is missing, a lower or upper bound, or pending. */
  partial: boolean;
  /**
   * Data-quality flags of the contributing audit files:
   * `baseline_missing`, `usage_pending`, `ledger_reset`, `usage_decreased`, `inconsistent_snapshots`.
   */
  flags: string[];
}

export interface PeriodEventCounts {
  sessions_started: number;
  sessions_resumed: number;
  workflows_started: number;
  workflows_parked: number;
  workflows_unparked: number;
  workflows_completed: number;
  stages_started: number;
  stages_completed: number;
}

export interface PeriodStageActivity {
  stage: string;
  started: number;
  completed: number;
}

export interface PeriodDay {
  day: string;
  active_developers: number;
  events: number;
  sessions: number;
  stages_completed: number;
}

export interface PeriodWeek {
  /** Monday of the ISO week (UTC). */
  week_start: string;
  /** Days of this week that fall inside the period (partial weeks at the edges). */
  days_in_period: number;
  active_developers: number;
  events: number;
  sessions: number;
  stages_completed: number;
}

export type PeriodDeveloperStatus = "active" | "previously_active" | "no_recorded_activity";

export interface PeriodDeveloper {
  developer_id: string;
  developer: string;
  on_roster: boolean;
  /**
   * `active`: recorded activity in the period; `previously_active`: activity only before it;
   * `no_recorded_activity`: nothing recorded on `main` up to the end of the period.
   */
  status: PeriodDeveloperStatus;
  active_days: number;
  first_activity: string | null;
  last_activity: string | null;
  events: number;
  milestones: PeriodEventCounts;
  implementations: number;
  implementations_completed: number;
  daily_activity: { day: string; events: number }[];
  usage: PeriodUsage;
  /** Lifetime usage from the main report, for comparison. Never mixed into `usage`. */
  lifetime_usage: Usage | null;
}

export interface PeriodImplementationDeveloper extends HistoryOwner {
  events: number;
  usage: PeriodUsage;
}

export interface PeriodImplementation {
  space: string;
  intent_id: string;
  slug: string;
  dir_name: string;
  registered: boolean;
  /** Status as of report generation, not as of the period. */
  current_status: string;
  started_before_period: boolean;
  completed_in_period: boolean;
  first_activity: string;
  last_activity: string;
  /** Attributed developers active on this implementation in the period. */
  contributors: string[];
  events: number;
  milestones: PeriodEventCounts;
  stages: PeriodStageActivity[];
  usage: PeriodUsage;
  by_developer: PeriodImplementationDeveloper[];
  lifetime_usage: Usage | null;
  lifetime_usage_partial: boolean;
}

export interface PeriodProject {
  /** Roster size; null without a roster. */
  team_size: number | null;
  /** Attributed developers (on the roster or not) with activity in the period. */
  active_developers: number;
  active_on_roster: number | null;
  active_not_on_roster: number;
  /** `active_on_roster / team_size` as a percentage; null without a roster or with an empty one. */
  adoption_pct: number | null;
  /** Counted among roster members when a roster is configured, otherwise among all known developers. */
  previously_active: number;
  no_recorded_activity: number;
  events: number;
  milestones: PeriodEventCounts;
  implementations_worked_on: number;
  implementations_completed: number;
  stages: PeriodStageActivity[];
  daily: PeriodDay[];
  weekly: PeriodWeek[];
  usage: PeriodUsage;
  /** Parts of `usage` from audit files with more than one or no attributable author. */
  ambiguous_usage: PeriodUsage;
  unattributed_usage: PeriodUsage;
  data_quality: {
    ambiguous_events: number;
    unattributed_events: number;
    unregistered_implementations: number;
  };
}

export interface PeriodReport {
  period: {
    from: string;
    to: string;
    days: number;
    /** Inclusive start instant. */
    start: string;
    /** Exclusive end instant (midnight after `to`). */
    end: string;
  };
  coverage: {
    history_from: string | null;
    history_to: string | null;
    /** True when the period starts before the first recorded event (nothing earlier exists). */
    starts_before_history: boolean;
    /** True when the period ends after the last recorded event. */
    ends_after_history: boolean;
    /** True when no audit event falls in the period. */
    empty: boolean;
  };
  roster_configured: boolean;
  project: PeriodProject;
  developers: PeriodDeveloper[];
  implementations: PeriodImplementation[];
  warnings: string[];
}

// ---------------------------------------------------------------------------
// Engineering impact report (src/impact.ts, rendered by src/html.ts)
// ---------------------------------------------------------------------------

/** A metric that may be unavailable: `value` is null when it isn't recorded, never 0. */
export interface ImpactAvailability {
  available: boolean;
  /** Why the data is unavailable; null when it is available. */
  reason: string | null;
}

export interface ImpactMonth {
  /** Calendar month, `YYYY-MM`. */
  month: string;
  /** Days of the month inside the reporting period (partial months at the edges). */
  from: string;
  to: string;
  days_in_period: number;
  active_developers: number;
  /** Active eligible (roster) developers; null without a roster. */
  active_eligible: number | null;
  implementations_worked_on: number;
  implementations_completed: number;
  stages_completed: number;
  usage: PeriodUsage;
}

/** A developer as the impact report shows them: by name only, never by email or id. */
export interface ImpactDeveloper {
  developer: string;
  /** On the roster; null without a roster, when eligibility is unknown. */
  eligible: boolean | null;
  status: PeriodDeveloperStatus;
  active_days: number;
  sessions: number;
  implementations: number;
  implementations_completed: number;
  /** Usage of the audit files attributed to this developer alone. */
  usage: PeriodUsage;
}

export interface ImpactRegisterEntry {
  space: string;
  intent_id: string;
  slug: string;
  registered: boolean;
  /**
   * Ticket reference from intent metadata; null when there is none or metadata is unavailable.
   * An intent is not a ticket.
   */
  ticket: string | null;
  /** Work type and AI-DLC flow from intent metadata; null when unrecorded or unavailable. */
  work_type: string | null;
  flow: string | null;
  /**
   * Status at the end of the period. The registry's status when nothing was recorded for the
   * implementation after the period, otherwise derived from its workflow events up to the cutoff
   * (`complete`, `parked` or `in-flight`).
   */
  status: string;
  started_before_period: boolean;
  completed_in_period: boolean;
  /** First workflow start and last workflow completion up to the end of the period; null when none. */
  started_at: string | null;
  completed_at: string | null;
  /** Wall-clock hours from `started_at` to `completed_at`; null when either is missing. */
  elapsed_hours: number | null;
  contributors: string[];
  stages_completed: number;
  usage: PeriodUsage;
  /** Engineering evidence (tests, coverage); null until evidence extraction provides it. */
  evidence: null;
}

export interface ImpactReport {
  impact_schema_version: number;
  generated_at: string;
  project: { name: string };
  source: Report["source"];
  aidlc_compatibility: Report["aidlc_compatibility"];
  period: PeriodReport["period"];
  coverage: PeriodReport["coverage"];
  privacy: { developer_names: "shown" | "hidden" };
  adoption: {
    /** `roster`: eligible developers are the current roster; `observed`: no roster, so no denominator. */
    eligibility_basis: "roster" | "observed";
    eligible_developers: number | null;
    /** Eligible developers with any recorded activity up to the end of the period. */
    adopted_as_of_cutoff: number;
    adopted_pct: number | null;
    active_in_period: number;
    active_eligible_in_period: number | null;
    active_not_eligible_in_period: number;
    recent: {
      from: string;
      to: string;
      days: number;
      active_developers: number;
      active_eligible: number | null;
      active_pct: number | null;
    };
    monthly: ImpactMonth[];
    weekly: PeriodWeek[];
  };
  delivery: {
    implementations_worked_on: number;
    registered: number;
    unregistered: number;
    started_in_period: number;
    completed_in_period: number;
    not_completed_in_period: number;
    /** Count of worked-on implementations by status at the end of the period (see `ImpactRegisterEntry.status`). */
    by_status: { status: string; implementations: number }[];
    workflows_started: number;
    workflows_completed: number;
    stages_completed: number;
    stages: PeriodStageActivity[];
    elapsed_hours_completed: { implementations: number; median: number | null; total: number | null };
    usage: PeriodUsage;
    ambiguous_usage: PeriodUsage;
    unattributed_usage: PeriodUsage;
    /** `referenced`: distinct ticket references; `without_ticket`: implementations with metadata but no ticket. */
    tickets: ImpactAvailability & { referenced: number | null; without_ticket: number | null };
    work_types: ImpactAvailability & { breakdown: { work_type: string; implementations: number }[] | null };
    flows: ImpactAvailability & { breakdown: { flow: string; implementations: number }[] | null };
  };
  developers: ImpactDeveloper[];
  data_quality: PeriodProject["data_quality"];
  /**
   * Provisional: a placeholder until engineering evidence extraction (#22) exists. Its fields may
   * change when that lands, with an `impact_schema_version` bump.
   */
  engineering_evidence: ImpactAvailability & {
    tests_added_or_modified: number | null;
    tests_executed: number | null;
    coverage_pct: number | null;
    requirements_traced: number | null;
  };
  register: ImpactRegisterEntry[];
  definitions: { term: string; definition: string }[];
  limitations: string[];
  warnings: string[];
}
