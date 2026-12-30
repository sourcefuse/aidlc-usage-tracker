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
  /** Scope set by WORKFLOW_STARTED or SCOPE_CHANGED; absent when not a plain identifier. */
  scope?: string;
  /** Repositories recorded by WORKFLOW_STARTED or INTENT_REPOS_CHANGED, sorted. */
  repos?: string[];
  /** Construction mode set by AUTONOMY_MODE_SET. */
  usageMode?: UsageMode;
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
  /** Omitted for legacy members whose eligibility is assumed across all dates. */
  memberships?: MembershipInterval[];
}

export interface MembershipInterval {
  role: string;
  eligible_for_adoption: boolean;
  /** Inclusive UTC day (`YYYY-MM-DD`). */
  from: string;
  /** Exclusive UTC day (`YYYY-MM-DD`), or omitted for ongoing membership. */
  until?: string;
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
  /** Null for registered intents without audit files. */
  stages_completed: number | null;
  usage: Usage | null;
  usage_partial: boolean;
  unstaged_tokens: number | null;
  flags: string[];
  by_developer: { developer: string; attribution: Attribution; usage: Usage | null }[];
  /** What the work was, as currently recorded. Older saved reports omit it; additive. */
  metadata?: IntentMetadata;
}

// ---------------------------------------------------------------------------
// Intent metadata (src/metadata.ts)
// ---------------------------------------------------------------------------

export type UsageMode = "autonomous" | "gated";
export type WorkType =
  "feature" | "defect" | "refactor" | "security" | "performance" | "maintenance" | "documentation" | "test" | "other";
export type OutcomeType = "implementation" | "investigation" | "design" | "review" | "documentation" | "other";

export interface TicketReference {
  id: string;
  /** Tracker or project the id belongs to, when recorded. */
  namespace: string | null;
}

export interface InitiativeReference {
  id: string;
  name: string | null;
}

export type MetadataSourceKind =
  "metadata_file" | "registry" | "audit" | "requirements_traceability" | "requirements" | "units" | "source_manifests";

export interface MetadataSource {
  kind: MetadataSourceKind;
  /** Repository-relative path; `source_manifests` uses `*` for the unit. */
  path: string;
  /**
   * When the evidence existed: the event timestamp for `audit`, otherwise the last commit that
   * changed the file. Null when unknown (for example, an uncommitted file).
   */
  evidence_at: string | null;
}

/**
 * - `known`: a valid value was found.
 * - `unknown`: no supported source has the value. Never means zero or none.
 * - `invalid`: `intent-metadata.json` has an invalid value and there is no native one.
 * - `conflicting`: sources disagree. `value` is the preferred source's; the others are in `alternatives`.
 */
export type MetadataStatus = "known" | "unknown" | "invalid" | "conflicting";

export interface MetadataField<T> {
  value: T | null;
  status: MetadataStatus;
  source: MetadataSource | null;
  alternatives?: { value: T; source: MetadataSource }[];
  /** True when the text exists but was left out of the report (see `--include-summaries`). */
  withheld?: true;
}

export interface MetadataValues {
  title: string;
  summary: string;
  tickets: TicketReference[];
  initiative: InitiativeReference;
  parent_intent_id: string;
  scope: string;
  workflow: string;
  work_type: WorkType;
  outcome_type: OutcomeType;
  usage_mode: UsageMode;
  requirements_summary: string;
  /** Top-level requirements; sub-requirements such as FR1.2 count as part of FR1. */
  functional_requirements: number;
  non_functional_requirements: number;
  /** Planned, not necessarily built. */
  units_planned: number;
  units_completed: number;
  services: string[];
  /** Planned scope. */
  repos_in_scope: string[];
  /** Repositories the units' manifests say they changed. */
  repos_modified: string[];
  api_changes: boolean;
  schema_changes: boolean;
}

export type MetadataFieldName = keyof MetadataValues;

export type MetadataFileStatus = "absent" | "valid" | "invalid" | "unsupported_version" | "identity_mismatch";

export interface IntentMetadata {
  /** State of the optional `intent-metadata.json`. */
  file_status: MetadataFileStatus;
  fields: { [K in MetadataFieldName]: MetadataField<MetadataValues[K]> };
  /** Problems found, as stable codes such as `invalid_field:title` or `conflict:scope`. */
  issues: string[];
}

export type MetadataStatusCounts = Record<MetadataStatus, number>;

/** Lifetime coverage across all intents in the report, independent of `period`. */
export interface MetadataCoverage {
  intents: number;
  /** Registered intents without audit files. */
  metadata_only: number;
  /** Audited intents missing from the registry. */
  unregistered: number;
  /** Completed intents with and without a recorded completion time. Undated ones belong to no period. */
  completions: { dated: number; undated: number };
  files: Record<MetadataFileStatus, number>;
  fields: Record<MetadataFieldName, MetadataStatusCounts>;
}

/**
 * - `as_of_cutoff`: the evidence existed by the end of the period.
 * - `current_only`: the value is today's; it changed later or its date is unknown.
 */
export type MetadataTiming = "as_of_cutoff" | "current_only";

export type PeriodMetadata = {
  [K in MetadataFieldName]: MetadataField<MetadataValues[K]> & { timing: MetadataTiming | null };
};

/** A dated change to a metadata value recorded in an audit file. */
export type HistoryMetadataEvent = HistoryLocation & { at: string; record_index: number } & (
    | { field: "scope"; value: string }
    | { field: "usage_mode"; value: UsageMode }
    | { field: "repos_in_scope"; value: string[] }
  );

export interface DeveloperReport {
  /** Stable identifier (see `HistoryDeveloper.developer_id`). Added in v0.2; additive. */
  developer_id: string;
  developer: string;
  github: string | null;
  emails: string[];
  roster_status: "active" | "inactive_in_period" | "no_usage_recorded" | "former" | "ineligible" | "unmatched";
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
  /** Adoption for the report's UTC date range. Older saved reports may omit it. */
  adoption?: AdoptionReport;
  /** Metadata availability across all intents. Older saved reports may omit it. */
  metadata_coverage?: MetadataCoverage;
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
  /** Explicit roster history. Absent on legacy roster members and unmatched authors. */
  memberships?: MembershipInterval[];
  first_activity: string | null;
  last_activity: string | null;
}

/** One timestamped session, stage or workflow lifecycle event. */
export interface HistoryEvent extends HistoryOwner, HistoryLocation {
  at: string;
  /** Zero-based audit record index within the file. Older reports may omit it. */
  record_index?: number;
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
  /** Index of the completion event that recorded this snapshot. Older reports may omit it. */
  record_index?: number;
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
  /** Dated scope, mode and repository changes, oldest first. Older reports may omit it. */
  metadata_events?: HistoryMetadataEvent[];
}

export interface AdoptionRate {
  numerator: number;
  /** Null when no roster is available, zero when there are no eligible members. */
  denominator: number | null;
  percentage: number | null;
}

/** Historical participation for the part of a UTC week or month that falls in the requested period. */
export interface AdoptionBucket extends AdoptionRate {
  from: string;
  to: string;
}

export interface AdoptionDeveloper {
  developer_id: string;
  classification: "eligible" | "former" | "ineligible" | "unmatched" | "unclassified";
  membership_source: "explicit" | "assumed" | null;
  /** Role in effect on the cutoff day when explicitly known. */
  role: string | null;
}

export interface AdoptionReport {
  /** Inclusive UTC days for recent and historical participation. */
  period: { from: string; to: string };
  /** Inclusive UTC cutoff for current eligibility and lifetime adoption. Can be after `period.to` for `all`. */
  as_of: string;
  eligible_at_cutoff: number | null;
  lifetime_adoption: AdoptionRate;
  recent_participation: AdoptionRate;
  historical_participation: AdoptionRate;
  weekly: AdoptionBucket[];
  monthly: AdoptionBucket[];
  developers: AdoptionDeveloper[];
  warnings: string[];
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
  /** Metadata at the end of the period; null for reports saved without it. */
  metadata: PeriodMetadata | null;
}

export interface PeriodProject {
  /** Members eligible at the cutoff (all of a legacy roster); null without a roster. */
  team_size: number | null;
  /** Attributed developers (on the roster or not) with activity in the period. */
  active_developers: number;
  active_on_roster: number | null;
  active_not_on_roster: number;
  /** Same as `adoption.recent_participation.percentage`. */
  adoption_pct: number | null;
  adoption: AdoptionReport;
  /** Counted among members eligible at the cutoff when a roster is configured, otherwise among all known developers. */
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
