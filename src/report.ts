// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

/** Builds the normalised report from an AI-DLC workspace: intents, developers and audit files. */
import { accountShard, addUsage, byTime } from "./accounting.ts";
import { calculateAdoption } from "./analytics.ts";
import { parseAuditShard } from "./audit.ts";
import { type GitInfo, readGitInfo } from "./git.ts";
import { findRosterMember, rosterLogin, validateRosterMemberships } from "./identity.ts";
import { buildIntentMetadata, metadataCoverage } from "./metadata.ts";
import type {
  Attribution,
  AuditEvent,
  DeveloperReport,
  History,
  HistoryActivityDay,
  HistoryEvent,
  HistoryLocation,
  HistoryMetadataEvent,
  HistoryOwner,
  HistoryUsageSnapshot,
  Identity,
  IntentReport,
  MembershipInterval,
  Report,
  RosterMember,
  ShardAccount,
  Usage,
} from "./types.ts";
import { type AidlcWorkspace, type IntentFile, isIntentDirName } from "./workspace.ts";

export const SCHEMA_VERSION = 1;
export const AIDLC_COMPATIBILITY = { records_tested: "2.10.0", format_checked: "2.11.1" };
export const UNATTRIBUTED = "(unattributed)";
export const AMBIGUOUS = "(ambiguous)";

export interface ReportOptions {
  since: Date;
  until: Date;
  roster: RosterMember[] | null;
  /** When the report was produced; defaults to `until`. */
  generatedAt?: Date;
  /** Include the free-text summaries of `intent-metadata.json`; they are left out by default. */
  includeSummaries?: boolean;
}

/** One audit file with its parsed events, accounting and git attribution. Exported for tests. */
export interface Shard {
  path: string;
  space: string;
  intentDir: string | null;
  events: AuditEvent[];
  account: ShardAccount;
  authors: Identity[];
  attribution: Attribution;
}

interface RegistryRow {
  uuid: string | null;
  slug: string | null;
  status: string | null;
  /** Validated when metadata is built. */
  scope: unknown;
  repos: unknown;
}

const LIFECYCLE_EVENTS = new Set([
  "WORKFLOW_STARTED",
  "WORKFLOW_PARKED",
  "WORKFLOW_UNPARKED",
  "WORKFLOW_COMPLETED",
  "STAGE_STARTED",
  "STAGE_COMPLETED",
]);

/** Events kept individually in `history.events`; every event type still counts in `activity_days`. */
const HISTORY_EVENTS = new Set([...LIFECYCLE_EVENTS, "SESSION_STARTED", "SESSION_RESUMED"]);
/** AI-DLC stage identifiers are short slugs; anything else is dropped rather than echoed. */
const STAGE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function buildReport(workspace: AidlcWorkspace, options: ReportOptions): Report {
  const warnings: string[] = [];
  if (!workspace.hasAidlc()) warnings.push("No aidlc/spaces directory found; is this an AI-DLC repository?");
  const git = readGitInfo(workspace.root);
  if (!git.authors) warnings.push("Not a git repository or git is unavailable; all usage is unattributed.");
  if (git.shallow)
    warnings.push("Shallow clone detected; attribution may be incomplete. Check out with fetch-depth: 0.");

  const registries = new Map<string, Map<string, RegistryRow>>();
  const shards: Shard[] = [];
  for (const space of workspace.spaces()) {
    registries.set(space, toRegistry(workspace.readRegistry(space)));
    for (const file of workspace.shards(space)) {
      const events = parseAuditShard(file.text);
      const authors = git.authors?.get(file.path) ?? [];
      shards.push({
        path: file.path,
        space,
        intentDir: file.intentDir,
        events,
        account: accountShard(events),
        authors,
        attribution: authors.length === 1 ? "attributed" : authors.length > 1 ? "ambiguous" : "unattributed",
      });
    }
  }
  const people = new People(options.roster);
  const bucketOf = (s: Shard) =>
    s.attribution === "attributed"
      ? people.resolve(s.authors[0])
      : s.attribution === "ambiguous"
        ? AMBIGUOUS
        : UNATTRIBUTED;

  const { intents, statusByKey } = buildIntents(shards, registries, bucketOf, (b) => people.label(b));
  intents.push(...registryOnlyIntents(intents, registries, warnings));
  intents.sort((a, b) => `${a.space}/${a.dir_name}`.localeCompare(`${b.space}/${b.dir_name}`));
  const unregistered = intents.filter((i) => !i.registered).map((i) => `${i.space}/${i.dir_name}`);
  if (unregistered.length > 0) {
    warnings.push(
      `${unregistered.length} intents have audit files but are not in intents.json: ${unregistered.join(", ")}.`,
    );
  }
  const developers = buildDevelopers(shards, people, statusByKey, options);
  // Built last so People resolves identities in the same order as before history existed.
  const history = buildHistory(shards, people, registries, developers, options.roster !== null);
  attachMetadata(workspace, intents, registries, history, git, options.includeSummaries ?? false);
  // After every read, so that files skipped while reading metadata are listed too.
  warnings.push(...workspace.warnings);
  const since = options.since.toISOString();
  const until = options.until.toISOString();
  const adoption = calculateAdoption(history, { from: since.slice(0, 10), to: until.slice(0, 10) });
  warnings.push(...adoption.warnings);
  // People who left or are not expected to use AI-DLC should not read as missing usage.
  const classifications = new Map(adoption.developers.map((d) => [d.developer_id, d.classification]));
  for (const d of developers) {
    const classification = classifications.get(d.developer_id);
    if (d.roster_status !== "active" && (classification === "former" || classification === "ineligible")) {
      d.roster_status = classification;
    }
  }

  return {
    schema_version: SCHEMA_VERSION,
    generated_at: (options.generatedAt ?? options.until).toISOString(),
    source: { repo: process.env.GITHUB_REPOSITORY ?? null, ref: git.ref, commit: git.commit, shallow: git.shallow },
    aidlc_compatibility: AIDLC_COMPATIBILITY,
    period: { since, until },
    warnings,
    intents,
    developers,
    audit_files: shards.map((s) => ({
      path: s.path,
      space: s.space,
      intent_dir: s.intentDir,
      attribution: s.attribution,
      authors: s.authors.map((a) => a.login ?? a.email),
      usage: s.account.total,
      flags: [...s.account.flags].sort(),
    })),
    history,
    adoption,
    metadata_coverage: metadataCoverage(intents),
  };
}

/** Registered intents without audit files: listed with what the registry says and no usage. */
function registryOnlyIntents(
  audited: IntentReport[],
  registries: Map<string, Map<string, RegistryRow>>,
  warnings: string[],
): IntentReport[] {
  const known = new Set(audited.map((i) => `${i.space}/${i.dir_name}`));
  const out: IntentReport[] = [];
  for (const [space, rows] of registries) {
    let unusable = 0;
    for (const [dirName, row] of rows) {
      if (known.has(`${space}/${dirName}`)) continue;
      if (!isIntentDirName(dirName)) {
        unusable++;
        continue;
      }
      out.push({
        space,
        intent_id: row.uuid ?? dirName,
        slug: row.slug ?? dirName,
        dir_name: dirName,
        registered: true,
        status: row.status ?? "unknown",
        contributors: [],
        started_at: null,
        completed_at: null,
        elapsed_hours: null,
        stages_completed: null,
        usage: null,
        usage_partial: true,
        unstaged_tokens: null,
        flags: ["metadata_only"],
        by_developer: [],
      });
    }
    if (unusable > 0) {
      warnings.push(`Skipped ${unusable} intents in the ${space} registry whose directory name is not supported.`);
    }
  }
  return out;
}

function attachMetadata(
  workspace: AidlcWorkspace,
  intents: IntentReport[],
  registries: Map<string, Map<string, RegistryRow>>,
  history: History,
  git: GitInfo,
  includeSummaries: boolean,
): void {
  const artifact = (file: IntentFile | null) => file && { ...file, evidenceAt: git.changedAt.get(file.path) ?? null };
  for (const intent of intents) {
    const { space, dir_name: dir } = intent;
    const row = registries.get(space)?.get(dir);
    const registryPath = `aidlc/spaces/${space}/intents/intents.json`;
    intent.metadata = buildIntentMetadata({
      space,
      intentId: intent.intent_id,
      metadataFile: artifact(workspace.readIntentFile(space, dir, "metadata")),
      registry: row
        ? {
            path: registryPath,
            evidenceAt: git.changedAt.get(registryPath) ?? null,
            scope: row.scope,
            repos: row.repos,
          }
        : null,
      events: (history.metadata_events ?? []).filter((e) => e.space === space && e.intent_dir === dir),
      requirementsTraceability: artifact(workspace.readIntentFile(space, dir, "requirementsTraceability")),
      requirements: artifact(workspace.readIntentFile(space, dir, "requirements")),
      unitDependencies: artifact(workspace.readIntentFile(space, dir, "unitDependencies")),
      sourceManifests: workspace.readSourceManifests(space, dir).flatMap((f) => artifact(f) ?? []),
      sourceManifestsPath: `aidlc/spaces/${space}/intents/${dir}/construction/*/code-generation/source-manifest.json`,
      includeSummaries,
    });
    const { file_status } = intent.metadata;
    if (file_status !== "absent" && file_status !== "valid") {
      workspace.warnings.push(`Ignored intent-metadata.json of ${space}/${dir}: ${file_status.replaceAll("_", " ")}.`);
    }
  }
}

function toRegistry(document: unknown): Map<string, RegistryRow> {
  const rows = new Map<string, RegistryRow>();
  const list = Array.isArray(document)
    ? document
    : Array.isArray((document as { intents?: unknown } | null)?.intents)
      ? (document as { intents: unknown[] }).intents
      : [];
  const str = (v: unknown) => (typeof v === "string" && v.length > 0 && v.length <= 256 ? v : null);
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    const dirName = str(r.dirName);
    if (dirName) {
      rows.set(dirName, {
        uuid: str(r.uuid),
        slug: str(r.slug),
        status: str(r.status),
        scope: r.scope,
        repos: r.repos,
      });
    }
  }
  return rows;
}

interface PersonEntry {
  /** Display name, unique within the report; see `DeveloperReport.developer`. */
  label: string;
  github: string | null;
  emails: Set<string>;
  onRoster: boolean;
  memberships?: MembershipInterval[];
}

/**
 * Maps git identities to developers, roster members first. Entries are keyed by the stable
 * `developer_id`; display labels are only for presentation and are made unique separately,
 * so a label clash can never merge two people's activity.
 */
export class People {
  /** Keyed by `developer_id`. */
  readonly entries = new Map<string, PersonEntry>();
  private readonly byIdentity = new Map<string, string>();
  private readonly roster: RosterMember[] | null;
  private readonly memberIds = new Map<RosterMember, string>();
  private readonly labels = new Set<string>();

  constructor(roster: RosterMember[] | null) {
    this.roster = roster === null ? null : validateRosterMemberships(roster, "options.roster");
    const nameCount = new Map<string, number>();
    for (const m of this.roster ?? []) nameCount.set(m.name, (nameCount.get(m.name) ?? 0) + 1);
    for (const m of this.roster ?? []) {
      const login = rosterLogin(m);
      // Order-independent: the GitHub login if known, otherwise the alphabetically first email.
      const email = [...m.emails].sort()[0];
      const id = this.uniqueId(login ? `github:${login}` : (email ?? `roster:${m.name}`));
      const handle = m.github ?? login ?? email;
      const shared = (nameCount.get(m.name) ?? 0) > 1;
      const label = this.uniqueLabel(shared && handle ? `${m.name} (${handle})` : m.name);
      this.memberIds.set(m, id);
      this.entries.set(id, {
        label,
        github: m.github ?? login,
        emails: new Set(m.emails),
        onRoster: true,
        memberships: m.memberships,
      });
    }
  }

  /** Returns the person's `developer_id`. */
  resolve(identity: Identity): string {
    const known = this.byIdentity.get(identity.key);
    if (known) return known;
    const member = findRosterMember(this.roster, identity);
    let id = member ? (this.memberIds.get(member) as string) : identity.key;
    let entry = this.entries.get(id);
    if (!entry || (!member && entry.onRoster)) {
      if (entry) id = this.uniqueId(id);
      const base = identity.name || identity.login || identity.email;
      // Two different people with the same display name stay apart: fall back to the email.
      const label = this.uniqueLabel(this.labels.has(base) ? identity.email : base);
      entry = { label, github: null, emails: new Set<string>(), onRoster: false };
      this.entries.set(id, entry);
    }
    if (!identity.login) entry.emails.add(identity.email);
    entry.github ??= identity.login;
    this.byIdentity.set(identity.key, id);
    return id;
  }

  label(id: string): string {
    return this.entries.get(id)?.label ?? id;
  }

  private uniqueId(base: string): string {
    let id = base;
    for (let n = 2; this.entries.has(id); n++) id = `${base}#${n}`;
    return id;
  }

  private uniqueLabel(base: string): string {
    let label = base;
    for (let n = 2; this.labels.has(label); n++) label = `${base} (#${n})`;
    this.labels.add(label);
    return label;
  }
}

function buildIntents(
  shards: Shard[],
  registries: Map<string, Map<string, RegistryRow>>,
  bucketOf: (s: Shard) => string,
  labelOf: (bucket: string) => string,
): { intents: IntentReport[]; statusByKey: Map<string, string> } {
  const groups = new Map<string, Shard[]>();
  for (const s of shards) {
    if (s.intentDir) groups.set(`${s.space}/${s.intentDir}`, [...(groups.get(`${s.space}/${s.intentDir}`) ?? []), s]);
  }
  const statusByKey = new Map<string, string>();
  const intents: IntentReport[] = [];

  for (const [key, group] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    const { space, intentDir } = group[0];
    const dirName = intentDir as string;
    const row = registries.get(space)?.get(dirName);
    let usage: Usage | null = null;
    let unstaged: number | null = null;
    let startedAt: string | null = null;
    let completedAt: string | null = null;
    let lastStageAt: string | null = null;
    const flags = new Set<string>();
    const stages = new Set<string>();
    const byDev = new Map<string, { attribution: Attribution; usage: Usage | null }>();

    for (const s of group) {
      const a = s.account;
      usage = addUsage(usage, a.total);
      if (a.unstagedTokens !== null) unstaged = (unstaged ?? 0) + a.unstagedTokens;
      for (const f of a.flags) flags.add(f);
      for (const st of a.stagesCompleted) stages.add(st);
      startedAt = minIso(startedAt, a.firstStartedAt);
      completedAt = maxIso(completedAt, a.lastCompletedAt);
      lastStageAt = maxIso(lastStageAt, a.lastStageCompletedAt);
      const bucket = bucketOf(s);
      byDev.set(bucket, { attribution: s.attribution, usage: addUsage(byDev.get(bucket)?.usage ?? null, a.total) });
    }
    if (!row) flags.add("unregistered");

    let status = row?.status ?? (completedAt ? "complete" : "in-flight");
    if (status !== "complete" && status !== "archived" && endsParked(group)) status = "parked";
    statusByKey.set(key, status);

    intents.push({
      space,
      intent_id: row?.uuid ?? dirName,
      slug: row?.slug ?? dirName,
      dir_name: dirName,
      registered: Boolean(row),
      status,
      contributors: [...byDev.keys()]
        .filter((d) => d !== AMBIGUOUS && d !== UNATTRIBUTED)
        .map(labelOf)
        .sort(),
      started_at: startedAt,
      completed_at: completedAt,
      elapsed_hours:
        startedAt && completedAt ? round2((Date.parse(completedAt) - Date.parse(startedAt)) / 3_600_000) : null,
      stages_completed: stages.size,
      usage,
      usage_partial: !completedAt || (lastStageAt !== null && lastStageAt > completedAt),
      unstaged_tokens: unstaged,
      flags: [...flags].sort(),
      by_developer: [...byDev]
        .map(([bucket, v]) => ({ developer: labelOf(bucket), attribution: v.attribution, usage: v.usage }))
        .sort((a, b) => a.developer.localeCompare(b.developer)),
    });
  }
  return { intents, statusByKey };
}

function buildDevelopers(
  shards: Shard[],
  people: People,
  statusByKey: Map<string, string>,
  options: ReportOptions,
): DeveloperReport[] {
  const since = options.since.toISOString();
  const until = options.until.toISOString();
  const inPeriod = (t: string) => t >= since && t <= until;
  const stats = new Map<string, { activity: string[]; sessions: number; intents: Set<string>; usage: Usage | null }>();

  for (const s of shards) {
    if (s.attribution !== "attributed") continue;
    const dev = people.resolve(s.authors[0]);
    const st = stats.get(dev) ?? { activity: [], sessions: 0, intents: new Set<string>(), usage: null };
    st.activity.push(...s.account.activity);
    st.sessions += s.account.sessions.filter(inPeriod).length;
    if (s.intentDir) {
      st.intents.add(`${s.space}/${s.intentDir}`);
      st.usage = addUsage(st.usage, s.account.total);
    }
    stats.set(dev, st);
  }

  return [...people.entries]
    .sort(([, a], [, b]) => a.label.localeCompare(b.label))
    .map(([id, info]) => {
      const st = stats.get(id);
      const activity = [...(st?.activity ?? [])].sort();
      const recent = activity.filter(inPeriod);
      const intentKeys = [...(st?.intents ?? [])];
      return {
        developer_id: id,
        developer: info.label,
        github: info.github,
        emails: [...info.emails].sort(),
        roster_status:
          options.roster && !info.onRoster
            ? "unmatched"
            : recent.length > 0
              ? "active"
              : activity.length > 0
                ? "inactive_in_period"
                : "no_usage_recorded",
        first_activity: activity[0] ?? null,
        last_activity: activity.at(-1) ?? null,
        active_days: new Set(recent.map((t) => t.slice(0, 10))).size,
        sessions: st?.sessions ?? 0,
        intents_participated_lifetime: intentKeys.length,
        intents_completed_lifetime: intentKeys.filter((k) => statusByKey.get(k) === "complete").length,
        lifetime_usage: st?.usage ?? null,
      };
    });
}

/**
 * All-time history for date-filterable dashboards. Every record keeps its owner (stable id,
 * or the ambiguous/unattributed bucket) and location, so consumers can filter by any date
 * range and regroup by developer, intent or stage without re-reading the audit files.
 */
export function buildHistory(
  shards: Shard[],
  people: People,
  registries: Map<string, Map<string, RegistryRow>>,
  developers: DeveloperReport[],
  rosterConfigured: boolean,
): History {
  const events: HistoryEvent[] = [];
  const activityDays: HistoryActivityDay[] = [];
  const snapshots: HistoryUsageSnapshot[] = [];
  const metadataEvents: HistoryMetadataEvent[] = [];
  let first: string | null = null;
  let last: string | null = null;

  for (const s of shards) {
    const owner = ownerOf(s, people);
    const location: HistoryLocation = {
      space: s.space,
      intent_id: s.intentDir ? (registries.get(s.space)?.get(s.intentDir)?.uuid ?? s.intentDir) : null,
      intent_dir: s.intentDir,
      audit_file: s.path,
    };
    const days = new Map<string, HistoryActivityDay>();
    // Redacted stage names get an opaque per-file ordinal; `#` can't start a real stage name.
    const redactedKeys = new Map<string, string>();
    const keyOf = (raw: string): string => {
      if (STAGE_NAME.test(raw)) return raw;
      const key = redactedKeys.get(raw) ?? `#${redactedKeys.size + 1}`;
      redactedKeys.set(raw, key);
      return key;
    };
    for (const e of [...s.events].sort(byTime)) {
      first = minIso(first, e.timestamp);
      last = maxIso(last, e.timestamp);
      const day = e.timestamp.slice(0, 10);
      const row = days.get(day);
      if (row) {
        row.events++;
        row.last_at = e.timestamp;
      } else {
        days.set(day, { ...owner, ...location, day, events: 1, first_at: e.timestamp, last_at: e.timestamp });
      }
      if (s.intentDir) {
        const change = { ...location, at: e.timestamp, record_index: e.index };
        if (e.scope !== undefined) metadataEvents.push({ ...change, field: "scope", value: e.scope });
        if (e.usageMode !== undefined) metadataEvents.push({ ...change, field: "usage_mode", value: e.usageMode });
        if (e.repos !== undefined) metadataEvents.push({ ...change, field: "repos_in_scope", value: e.repos });
      }
      const stage = e.stage && STAGE_NAME.test(e.stage) ? e.stage : null;
      const stageKey = e.stage ? keyOf(e.stage) : null;
      if (HISTORY_EVENTS.has(e.event)) {
        events.push({
          ...owner,
          ...location,
          at: e.timestamp,
          record_index: e.index,
          event: e.event,
          stage,
          stage_key: stageKey,
        });
      }
      if (e.usage && (e.event === "STAGE_COMPLETED" || e.event === "WORKFLOW_COMPLETED")) {
        snapshots.push({
          ...owner,
          ...location,
          at: e.timestamp,
          record_index: e.index,
          scope: e.event === "STAGE_COMPLETED" ? "stage" : "workflow",
          stage,
          stage_key: e.event === "STAGE_COMPLETED" ? stageKey : null,
          usage: { ...e.usage },
        });
      }
    }
    activityDays.push(...days.values());
  }

  // Stable sorts: equal timestamps keep audit-file order, then position within the file.
  events.sort((a, b) => compareStrings(a.at, b.at));
  snapshots.sort((a, b) => compareStrings(a.at, b.at));
  metadataEvents.sort((a, b) => compareStrings(a.at, b.at));
  activityDays.sort((a, b) => compareStrings(a.day, b.day) || compareStrings(a.audit_file, b.audit_file));

  return {
    roster_configured: rosterConfigured,
    first_event_at: first,
    last_event_at: last,
    developers: developers.map((d) => {
      const person = people.entries.get(d.developer_id);
      return {
        developer_id: d.developer_id,
        developer: d.developer,
        github: d.github,
        emails: d.emails,
        on_roster: person?.onRoster ?? false,
        ...(person?.memberships === undefined ? {} : { memberships: person.memberships }),
        first_activity: d.first_activity,
        last_activity: d.last_activity,
      };
    }),
    events,
    activity_days: activityDays,
    usage_snapshots: snapshots,
    metadata_events: metadataEvents,
  };
}

function ownerOf(s: Shard, people: People): HistoryOwner {
  if (s.attribution !== "attributed") {
    return {
      developer_id: null,
      developer: s.attribution === "ambiguous" ? AMBIGUOUS : UNATTRIBUTED,
      attribution: s.attribution,
    };
  }
  const id = people.resolve(s.authors[0]);
  return { developer_id: id, developer: people.label(id), attribution: "attributed" };
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function endsParked(group: Shard[]): boolean {
  const lifecycle = group.flatMap((s) => s.events.filter((e) => LIFECYCLE_EVENTS.has(e.event))).sort(byTime);
  return lifecycle.at(-1)?.event === "WORKFLOW_PARKED";
}

function minIso(a: string | null, b: string | null): string | null {
  return a === null ? b : b === null ? a : b < a ? b : a;
}

function maxIso(a: string | null, b: string | null): string | null {
  return a === null ? b : b === null ? a : b > a ? b : a;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
