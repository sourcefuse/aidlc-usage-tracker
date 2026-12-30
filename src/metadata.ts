// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

/**
 * Intent metadata: validates the optional `intent-metadata.json`, reads the few native AI-DLC
 * artifacts whose structure is reliable, and merges them field by field.
 *
 * Platform-independent (no Node.js imports). Everything here is untrusted repository content, so
 * a value is either valid or unknown. Nothing is inferred from prose, and problems are reported as
 * codes that never quote the content.
 */
import type {
  HistoryMetadataEvent,
  InitiativeReference,
  IntentMetadata,
  IntentReport,
  MetadataCoverage,
  MetadataField,
  MetadataFieldName,
  MetadataFileStatus,
  MetadataSource,
  MetadataStatusCounts,
  MetadataValues,
  OutcomeType,
  PeriodMetadata,
  TicketReference,
  UsageMode,
  WorkType,
} from "./types.ts";

/** Version of the `intent-metadata.json` contract (`schemas/intent-metadata.v1.schema.json`). */
export const METADATA_SCHEMA_VERSION = 1;

export const WORK_TYPES: readonly WorkType[] = [
  "feature",
  "defect",
  "refactor",
  "security",
  "performance",
  "maintenance",
  "documentation",
  "test",
  "other",
];
export const OUTCOME_TYPES: readonly OutcomeType[] = [
  "implementation",
  "investigation",
  "design",
  "review",
  "documentation",
  "other",
];
export const USAGE_MODES: readonly UsageMode[] = ["autonomous", "gated"];
export const METADATA_LIMITS = { title: 120, summary: 500, items: 100, count: 100_000 } as const;

/** Scope, repository and unit names are plain identifiers; anything else is dropped, not echoed. */
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TICKET_ID = /^[A-Za-z0-9#][A-Za-z0-9._#/-]{0,63}$/;
/** Control characters, line breaks and bidirectional overrides. */
const UNSAFE_TEXT = /[\p{Cc}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069]/u;

/** Field order of the report. */
const FIELD_NAMES: readonly MetadataFieldName[] = [
  "title",
  "summary",
  "tickets",
  "initiative",
  "parent_intent_id",
  "scope",
  "workflow",
  "work_type",
  "outcome_type",
  "usage_mode",
  "requirements_summary",
  "functional_requirements",
  "non_functional_requirements",
  "units_planned",
  "units_completed",
  "services",
  "repos_in_scope",
  "repos_modified",
  "api_changes",
  "schema_changes",
];
const SUMMARY_FIELDS = ["summary", "requirements_summary"] as const;

// ---------------------------------------------------------------------------------------
// Value parsers: return undefined for anything invalid
// ---------------------------------------------------------------------------------------

type Parser<T> = (value: unknown) => T | undefined;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export const parseIdentifier: Parser<string> = (v) => (typeof v === "string" && IDENTIFIER.test(v) ? v : undefined);

/** A list of identifiers, sorted and without duplicates; invalid as a whole if any item is. */
export const parseIdentifiers: Parser<string[]> = (v) => {
  if (!Array.isArray(v) || v.length > METADATA_LIMITS.items || v.some((i) => parseIdentifier(i) === undefined)) {
    return undefined;
  }
  return [...new Set(v as string[])].sort();
};

const text =
  (max: number): Parser<string> =>
  (v) =>
    typeof v === "string" && v.trim() !== "" && [...v].length <= max && !UNSAFE_TEXT.test(v) ? v.trim() : undefined;

const oneOf =
  <T extends string>(allowed: readonly T[]): Parser<T> =>
  (v) =>
    allowed.find((a) => a === v);

const count: Parser<number> = (v) =>
  Number.isInteger(v) && (v as number) >= 0 && (v as number) <= METADATA_LIMITS.count ? (v as number) : undefined;

const flag: Parser<boolean> = (v) => (typeof v === "boolean" ? v : undefined);

const parseTicket: Parser<TicketReference> = (v) => {
  const { id, namespace = null } = isObject(v) ? v : { id: v };
  if (typeof id !== "string" || !TICKET_ID.test(id)) return undefined;
  if (namespace !== null && parseIdentifier(namespace) === undefined) return undefined;
  return { id, namespace: namespace as string | null };
};

const parseTickets: Parser<TicketReference[]> = (v) => {
  if (!Array.isArray(v) || v.length > METADATA_LIMITS.items) return undefined;
  const tickets = new Map<string, TicketReference>();
  for (const item of v) {
    const ticket = parseTicket(item);
    if (!ticket) return undefined;
    tickets.set(JSON.stringify([ticket.namespace, ticket.id]), ticket);
  }
  return [...tickets.values()];
};

const parseInitiative: Parser<InitiativeReference> = (v) => {
  if (!isObject(v) || typeof v.id !== "string" || !TICKET_ID.test(v.id)) return undefined;
  if (v.name === undefined || v.name === null) return { id: v.id, name: null };
  const name = text(METADATA_LIMITS.title)(v.name);
  return name === undefined ? undefined : { id: v.id, name };
};

/** Where each field lives in `intent-metadata.json`, and how it is validated. */
const FILE_FIELDS: {
  [K in MetadataFieldName]: { path: [string] | [string, string]; parse: Parser<MetadataValues[K]> };
} = {
  title: { path: ["title"], parse: text(METADATA_LIMITS.title) },
  summary: { path: ["summary"], parse: text(METADATA_LIMITS.summary) },
  tickets: { path: ["tickets"], parse: parseTickets },
  initiative: { path: ["initiative"], parse: parseInitiative },
  parent_intent_id: { path: ["parent_intent_id"], parse: parseIdentifier },
  scope: { path: ["scope"], parse: parseIdentifier },
  workflow: { path: ["workflow"], parse: parseIdentifier },
  work_type: { path: ["work_type"], parse: oneOf(WORK_TYPES) },
  outcome_type: { path: ["outcome_type"], parse: oneOf(OUTCOME_TYPES) },
  usage_mode: { path: ["usage_mode"], parse: oneOf(USAGE_MODES) },
  requirements_summary: { path: ["requirements", "summary"], parse: text(METADATA_LIMITS.summary) },
  functional_requirements: { path: ["requirements", "functional"], parse: count },
  non_functional_requirements: { path: ["requirements", "non_functional"], parse: count },
  units_planned: { path: ["planned", "units"], parse: count },
  units_completed: { path: ["observed", "units_completed"], parse: count },
  services: { path: ["planned", "services"], parse: parseIdentifiers },
  repos_in_scope: { path: ["planned", "repos"], parse: parseIdentifiers },
  repos_modified: { path: ["observed", "repos_modified"], parse: parseIdentifiers },
  api_changes: { path: ["observed", "api_changes"], parse: flag },
  schema_changes: { path: ["observed", "schema_changes"], parse: flag },
};
const FILE_KEYS = new Set([
  "$schema",
  "schema_version",
  "space",
  "intent_id",
  ...Object.values(FILE_FIELDS).map((f) => f.path.join(".")),
]);
const FILE_GROUPS = new Set(Object.values(FILE_FIELDS).flatMap((f) => (f.path.length > 1 ? [f.path[0]] : [])));

// ---------------------------------------------------------------------------------------
// intent-metadata.json
// ---------------------------------------------------------------------------------------

export interface MetadataFileResult {
  status: Exclude<MetadataFileStatus, "absent">;
  values: Partial<MetadataValues>;
  invalid: Set<MetadataFieldName>;
  /** True when the file has fields this version doesn't know; they are ignored. */
  unknownFields: boolean;
}

/**
 * Validates one `intent-metadata.json` against the intent whose directory it was found in. Every key
 * is optional: a missing version means 1 and a missing identity is the directory's. A version or
 * identity that is present must be right, otherwise the whole file is ignored.
 */
export function parseMetadataFile(content: string, identity: { space: string; intentId: string }): MetadataFileResult {
  const result: MetadataFileResult = { status: "invalid", values: {}, invalid: new Set(), unknownFields: false };
  const document = parseJson(content);
  if (!isObject(document)) return result;
  const { schema_version: version = 1, space = identity.space, intent_id: intentId = identity.intentId } = document;
  if (!Number.isInteger(version)) return result;
  if (version !== METADATA_SCHEMA_VERSION) return { ...result, status: "unsupported_version" };
  if (space !== identity.space || intentId !== identity.intentId) {
    return { ...result, status: "identity_mismatch" };
  }
  result.status = "valid";
  for (const name of FIELD_NAMES) readFileField(document, name, result);
  for (const [key, value] of Object.entries(document)) {
    if (FILE_GROUPS.has(key)) {
      if (isObject(value) && Object.keys(value).some((k) => !FILE_KEYS.has(`${key}.${k}`))) result.unknownFields = true;
    } else if (!FILE_KEYS.has(key)) result.unknownFields = true;
  }
  return result;
}

function readFileField<K extends MetadataFieldName>(
  document: Record<string, unknown>,
  name: K,
  result: MetadataFileResult,
): void {
  const { path, parse } = FILE_FIELDS[name];
  let raw: unknown = document[path[0]];
  if (raw === undefined) return;
  if (path.length > 1) {
    if (!isObject(raw)) {
      result.invalid.add(name);
      return;
    }
    raw = raw[path[1] as string];
    if (raw === undefined) return;
  }
  const value = parse(raw);
  if (value === undefined) result.invalid.add(name);
  else (result.values as Partial<Record<K, MetadataValues[K]>>)[name] = value;
}

function parseJson(content: string): unknown {
  try {
    return JSON.parse(content);
  } catch {
    return undefined; // The parser's message quotes the content, so it is never passed on.
  }
}

// ---------------------------------------------------------------------------------------
// Native artifacts: return null when the content can't be read reliably
// ---------------------------------------------------------------------------------------

/** A null count is unknown. */
export interface RequirementCounts {
  functional: number | null;
  nonFunctional: number | null;
}

/** `requirements-analysis/traceability.json`: the full list of requirement ids with their kind. */
export function parseRequirementsTraceability(content: string): RequirementCounts | null {
  const document = parseJson(content);
  if (!isObject(document) || document.stage !== "requirements-analysis" || !Array.isArray(document.ids)) return null;
  const kinds = new Map<string, string>();
  for (const row of document.ids) {
    if (!isObject(row) || typeof row.id !== "string" || row.id === "" || kinds.has(row.id)) return null;
    if (row.kind !== "functional" && row.kind !== "non-functional") return null;
    kinds.set(row.id, row.kind);
  }
  if (kinds.size === 0) return null;
  const counts = { functional: 0, nonFunctional: 0 };
  for (const row of document.ids as { id: string; kind: string; of?: unknown }[]) {
    if (row.of !== undefined) {
      // A sub-requirement is counted through its parent, which must be listed.
      if (typeof row.of !== "string" || row.of === row.id || !kinds.has(row.of)) return null;
      continue;
    }
    if (row.kind === "functional") counts.functional++;
    else counts.nonFunctional++;
  }
  return counts;
}

// These run on untrusted documents of up to 2 MB, so each must stay linear: whole tokens are matched
// first and checked separately, rather than with lookaheads or lazy spans that rescan the input.
/** An id that opens a heading, a list item or a table row defines a requirement. */
const REQUIREMENT_DEFINITION = /^\s*(?:#{2,6}\s+|[-*]\s+|\|\s*)[*`]*(N?FR-?\d[\w.]*)/;
const REQUIREMENT_ID = /^N?FR-?\d+(?:\.\d+)?$/;
/** Anything that looks like a requirement id, including forms this parser doesn't support. */
const REQUIREMENT_MENTION = /\bN?FR(?:-?\d|-[A-Z]+-?\d)[\w.]*/g;

/**
 * Counts `FR{n}` / `NFR{n}` ids defined in `requirements.md`. If the document mentions an id it
 * doesn't define in a recognised place, the count would be a guess, so it is unknown. A kind with
 * no ids at all is also unknown: the requirements may simply not be numbered.
 */
export function parseRequirementsMarkdown(content: string): RequirementCounts | null {
  const defined = new Set<string>();
  const mentioned = new Set<string>();
  let fenced = false;
  for (const line of content.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    for (const [id] of line.matchAll(REQUIREMENT_MENTION)) mentioned.add(trimDots(id));
    const definition = trimDots(REQUIREMENT_DEFINITION.exec(line)?.[1] ?? "");
    if (REQUIREMENT_ID.test(definition)) defined.add(definition);
  }
  if (fenced || defined.size === 0 || [...mentioned].some((id) => !defined.has(id))) return null;
  const roots = new Set([...defined].map((id) => id.replace(/\.\d+$/, "")));
  const functional = [...roots].filter((id) => id.startsWith("F")).length;
  return { functional: functional || null, nonFunctional: roots.size - functional || null };
}

/** Drops the full stops that end a sentence rather than an id. */
function trimDots(token: string): string {
  let end = token.length;
  while (token[end - 1] === ".") end--;
  return token.slice(0, end);
}

/** The lines of each closed fenced `yaml` block. */
function yamlBlocks(content: string): string[][] {
  const blocks: string[][] = [];
  let open: { yaml: boolean; lines: string[] } | null = null;
  for (const line of content.split(/\r?\n/)) {
    if (!open) {
      if (line.startsWith("```")) open = { yaml: /^```ya?ml[ \t]*$/.test(line), lines: [] };
    } else if (/^```[ \t]*$/.test(line)) {
      if (open.yaml) blocks.push(open.lines);
      open = null;
    } else open.lines.push(line);
  }
  return blocks;
}

/** Number of units in the required `units:` YAML block of `unit-of-work-dependency.md`. */
export function parseUnitCount(content: string): number | null {
  const blocks = yamlBlocks(content)
    .map((lines) => lines.filter((line) => line.trim() !== "" && !line.trimStart().startsWith("#")))
    .filter((lines) => lines[0]?.trimEnd() === "units:");
  if (blocks.length !== 1) return null;
  const lines = blocks[0].slice(1);
  const indent = /^( *)- /.exec(lines[0] ?? "")?.[1];
  if (indent === undefined) return null;
  const names = new Set<string>();
  for (const line of lines) {
    const depth = line.length - line.trimStart().length;
    if (depth > indent.length) continue;
    const name = /^ *- name:[ \t]*(["']?)([A-Za-z0-9][A-Za-z0-9._-]*)\1[ \t]*(?:#.*)?$/.exec(line)?.[2];
    if (depth !== indent.length || name === undefined || names.has(name)) return null;
    names.add(name);
  }
  return names.size;
}

/**
 * Repositories claimed by the units' `source-manifest.json` files. A path without a `repo` belongs
 * to the only repository in scope; with several in scope it can't be placed, so the result is null.
 */
export function parseSourceManifests(contents: string[], reposInScope: string[] | null): string[] | null {
  const repos = new Set<string>();
  for (const content of contents) {
    const document = parseJson(content);
    if (!isObject(document) || document.stage !== "code-generation" || document.version !== 1) return null;
    if (!Array.isArray(document.writes)) return null;
    for (const write of document.writes) {
      if (!isObject(write) || typeof write.path !== "string") return null;
      const only = reposInScope?.length === 1 && !write.path.includes("@checkout/") ? reposInScope[0] : undefined;
      const repo = write.repo === undefined ? only : parseIdentifier(write.repo);
      if (repo === undefined) return null;
      repos.add(repo);
    }
  }
  return contents.length > 0 ? [...repos].sort() : null;
}

// ---------------------------------------------------------------------------------------
// Merging
// ---------------------------------------------------------------------------------------

/** One artifact as read from the workspace; `content` is null when it exists but can't be read. */
export interface Artifact {
  path: string;
  content: string | null;
  evidenceAt: string | null;
}

export interface MetadataInputs {
  space: string;
  intentId: string;
  metadataFile: Artifact | null;
  registry: { path: string; evidenceAt: string | null; scope: unknown; repos: unknown } | null;
  /** This intent's dated changes, oldest first. */
  events: HistoryMetadataEvent[];
  requirementsTraceability: Artifact | null;
  requirements: Artifact | null;
  unitDependencies: Artifact | null;
  sourceManifests: Artifact[];
  sourceManifestsPath: string;
  includeSummaries: boolean;
}

type Candidate<T> = { value: T; source: MetadataSource };
type Candidates = { [K in MetadataFieldName]?: Candidate<MetadataValues[K]>[] };

/** Builds one intent's metadata: the metadata file first, then native sources in order. */
export function buildIntentMetadata(input: MetadataInputs): IntentMetadata {
  const candidates: Candidates = {};
  const issues = new Set<string>();
  const add = <K extends MetadataFieldName>(
    name: K,
    value: MetadataValues[K] | null | undefined,
    source: MetadataSource,
  ) => {
    if (value === null || value === undefined) return;
    const list = (candidates[name] ?? []) as Candidate<MetadataValues[K]>[];
    list.push({ value, source });
    (candidates as Record<K, Candidate<MetadataValues[K]>[]>)[name] = list;
  };
  const sourceOf = (kind: MetadataSource["kind"], a: { path: string; evidenceAt: string | null }): MetadataSource => ({
    kind,
    path: a.path,
    evidence_at: a.evidenceAt,
  });

  // The metadata file.
  let fileStatus: MetadataFileStatus = "absent";
  let invalid = new Set<MetadataFieldName>();
  if (input.metadataFile) {
    const { content } = input.metadataFile;
    const file = content === null ? null : parseMetadataFile(content, input);
    fileStatus = file?.status ?? "invalid";
    if (file?.status === "valid") {
      const source = sourceOf("metadata_file", input.metadataFile);
      for (const name of FIELD_NAMES) add(name, file.values[name] as never, source);
      invalid = file.invalid;
      for (const name of invalid) issues.add(`invalid_field:${name}`);
      if (file.unknownFields) issues.add("unknown_fields");
    } else issues.add(`metadata_file_${fileStatus}`);
  }

  // Registry, then the latest dated change of each field.
  if (input.registry) {
    const source = sourceOf("registry", input.registry);
    add("scope", parseIdentifier(input.registry.scope), source);
    add("repos_in_scope", parseIdentifiers(input.registry.repos), source);
  }
  for (const field of ["scope", "usage_mode", "repos_in_scope"] as const) {
    const event = input.events.findLast((e) => e.field === field);
    if (event) add(field, event.value as never, eventSource(event));
  }

  // Requirements: the id list when valid, otherwise the ids in the document.
  let counts: RequirementCounts | null = null;
  let countsFrom: MetadataSource | null = null;
  if (input.requirementsTraceability) {
    counts = parseWith(input.requirementsTraceability, parseRequirementsTraceability);
    countsFrom = sourceOf("requirements_traceability", input.requirementsTraceability);
    if (!counts) issues.add("requirements_traceability_unusable");
  }
  if (!counts && input.requirements) {
    counts = parseWith(input.requirements, parseRequirementsMarkdown);
    countsFrom = sourceOf("requirements", input.requirements);
    if (!counts) issues.add("requirements_not_countable");
  }
  if (counts && countsFrom) {
    add("functional_requirements", counts.functional, countsFrom);
    add("non_functional_requirements", counts.nonFunctional, countsFrom);
  }

  if (input.unitDependencies) {
    const units = parseWith(input.unitDependencies, parseUnitCount);
    if (units === null) issues.add("units_unusable");
    add("units_planned", units, sourceOf("units", input.unitDependencies));
  }

  if (input.sourceManifests.length > 0) {
    const contents = input.sourceManifests.flatMap((m) => m.content ?? []);
    const complete = contents.length === input.sourceManifests.length;
    const repos = complete ? parseSourceManifests(contents, candidates.repos_in_scope?.[0]?.value ?? null) : null;
    if (!repos) issues.add("source_manifests_unusable");
    const dates = input.sourceManifests.map((m) => m.evidenceAt);
    const latest = dates.includes(null) ? null : ((dates as string[]).sort().at(-1) ?? null);
    add("repos_modified", repos, {
      kind: "source_manifests",
      path: input.sourceManifestsPath,
      evidence_at: latest,
    });
  }

  const fields = Object.fromEntries(
    FIELD_NAMES.map((name) => [name, resolve(candidates[name] as Candidate<unknown>[] | undefined, invalid.has(name))]),
  ) as unknown as IntentMetadata["fields"];
  for (const name of FIELD_NAMES) if (fields[name].status === "conflicting") issues.add(`conflict:${name}`);
  if (!input.includeSummaries) {
    for (const name of SUMMARY_FIELDS) {
      if (fields[name].value !== null) fields[name] = { ...fields[name], value: null, withheld: true };
    }
  }
  return { file_status: fileStatus, fields, issues: [...issues].sort() };
}

function parseWith<T>(artifact: Artifact, parse: (content: string) => T | null): T | null {
  return artifact.content === null ? null : parse(artifact.content);
}

function eventSource(event: HistoryMetadataEvent): MetadataSource {
  return { kind: "audit", path: event.audit_file, evidence_at: event.at };
}

function resolve<T>(candidates: Candidate<T>[] | undefined, invalid: boolean): MetadataField<T> {
  if (!candidates?.length) return { value: null, status: invalid ? "invalid" : "unknown", source: null };
  const [preferred, ...others] = candidates;
  const alternatives = others.filter((c) => JSON.stringify(c.value) !== JSON.stringify(preferred.value));
  return alternatives.length > 0
    ? { ...preferred, status: "conflicting", alternatives }
    : { ...preferred, status: "known" };
}

// ---------------------------------------------------------------------------------------
// Coverage and historical cutoff
// ---------------------------------------------------------------------------------------

export function metadataCoverage(intents: IntentReport[]): MetadataCoverage {
  const emptyCounts = (): MetadataStatusCounts => ({ known: 0, unknown: 0, invalid: 0, conflicting: 0 });
  const coverage: MetadataCoverage = {
    intents: intents.length,
    metadata_only: 0,
    unregistered: 0,
    completions: { dated: 0, undated: 0 },
    files: { absent: 0, valid: 0, invalid: 0, unsupported_version: 0, identity_mismatch: 0 },
    fields: Object.fromEntries(FIELD_NAMES.map((n) => [n, emptyCounts()])) as MetadataCoverage["fields"],
  };
  for (const intent of intents) {
    if (intent.flags.includes("metadata_only")) coverage.metadata_only++;
    if (!intent.registered) coverage.unregistered++;
    if (intent.status === "complete") coverage.completions[intent.completed_at ? "dated" : "undated"]++;
    if (!intent.metadata) continue;
    coverage.files[intent.metadata.file_status]++;
    for (const name of FIELD_NAMES) coverage.fields[name][intent.metadata.fields[name].status]++;
  }
  return coverage;
}

/**
 * Metadata as evidenced before `end` (exclusive ISO instant). Values whose evidence is later or
 * undated stay visible but are marked `current_only`. Scope, mode and repositories fall back to
 * the audit event in force at the cutoff.
 */
export function metadataAt(metadata: IntentMetadata, events: HistoryMetadataEvent[], end: string): PeriodMetadata {
  const inTime = (s: MetadataSource) => s.evidence_at !== null && s.evidence_at < end;
  const at = <T>(name: MetadataFieldName, field: MetadataField<T>): PeriodMetadata[MetadataFieldName] => {
    if (field.source && inTime(field.source)) {
      const { alternatives, ...rest } = field;
      const known = alternatives?.filter((a) => inTime(a.source)) ?? [];
      const dated = known.length > 0 ? { ...rest, alternatives: known } : { ...rest, status: "known" as const };
      return { ...dated, timing: "as_of_cutoff" } as PeriodMetadata[MetadataFieldName];
    }
    const event = events.findLast((e) => e.field === name && e.at < end);
    if (event) {
      const dated = { value: event.value, status: "known", source: eventSource(event), timing: "as_of_cutoff" };
      return dated as PeriodMetadata[MetadataFieldName];
    }
    return { ...field, timing: field.source ? "current_only" : null } as PeriodMetadata[MetadataFieldName];
  };
  return Object.fromEntries(
    FIELD_NAMES.map((n) => [n, at(n, metadata.fields[n] as MetadataField<unknown>)]),
  ) as unknown as PeriodMetadata;
}
