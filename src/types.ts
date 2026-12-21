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
