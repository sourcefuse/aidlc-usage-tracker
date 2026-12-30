// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AidlcWorkspace, buildReport, generatePeriodReport, main, renderCsvs } from "../src/index.ts";
import {
  METADATA_LIMITS,
  OUTCOME_TYPES,
  parseMetadataFile,
  parseRequirementsMarkdown,
  parseRequirementsTraceability,
  parseSourceManifests,
  parseUnitCount,
  USAGE_MODES,
  WORK_TYPES,
} from "../src/metadata.ts";
import type { Report } from "../src/types.ts";
import {
  block,
  CANARY,
  DEV_A,
  intentAudit,
  registry,
  session,
  shard,
  stageDone,
  TestRepo,
  usage,
  workflowDone,
} from "./helpers.ts";

const OPTIONS = { since: new Date("2026-01-01T00:00:00Z"), until: new Date("2026-03-31T00:00:00Z"), roster: null };
const ROOT = "aidlc/spaces/default/intents";
const IDENTITY = { space: "default", intentId: "u-1" };
const ROW = { uuid: "u-1", slug: "one", dirName: "i1", status: "complete", scope: "bugfix", repos: ["api", "ui"] };

const startedWith = (ts: string, fields: Record<string, string>) =>
  block("Workflow Start", { Timestamp: ts, Event: "WORKFLOW_STARTED", Request: CANARY, ...fields });
const changed = (ts: string, event: string, fields: Record<string, string>) =>
  block("Change", { Timestamp: ts, Event: event, Reason: CANARY, ...fields });
const metadataFile = (fields: Record<string, unknown> = {}, identity = { space: "default", intent_id: "u-1" }) =>
  JSON.stringify({ schema_version: 1, ...identity, ...fields });
const build = (repo: TestRepo, options = {}): Report =>
  buildReport(AidlcWorkspace.open(repo.dir), { ...OPTIONS, ...options });
const intent = (r: Report, dir = "i1", space = "default") => {
  const found = r.intents.find((i) => i.dir_name === dir && i.space === space);
  assert.ok(found?.metadata, `${space}/${dir} has metadata`);
  return { ...found, metadata: found.metadata };
};
const audited = () =>
  new TestRepo()
    .write(`${ROOT}/intents.json`, registry([ROW]))
    .write(
      intentAudit("i1", "a.md"),
      shard(
        startedWith("2026-01-05T09:00:00Z", { Scope: "bugfix", Repos: "api, ui" }),
        session("2026-01-05T09:00:05Z"),
        stageDone("2026-01-05T10:00:00Z", "code-generation", usage(1, 2, 3, 4, "1.00")),
        workflowDone("2026-01-06T10:00:00Z", usage(2, 3, 4, 5, "2.00")),
      ),
    );

const REQUIREMENTS = [
  "# Requirements",
  `Intent analysis ${CANARY}`,
  "## Functional requirements",
  "### FR1 Export",
  `- **FR1.1** ${CANARY}`,
  "- FR1.2: more",
  "- **FR2**: second, see FR1.1",
  "## Non-functional requirements",
  "| NFR1 | fast |",
].join("\n");
const TRACEABILITY = JSON.stringify({
  stage: "requirements-analysis",
  ids: [
    { id: "FR1", kind: "functional" },
    { id: "FR1.1", kind: "functional", of: "FR1" },
    { id: "FR2", kind: "functional" },
    { id: "FR3", kind: "functional" },
  ],
});
const UNITS = `Prose\n\n\`\`\`yaml\nunits:\n  - name: u1-api\n    kind: service\n    depends_on: []\n  - name: u2-ui\n    depends_on:\n      - u1-api\n\`\`\`\n`;
const manifest = (...writes: { path: string; repo?: string }[]) =>
  JSON.stringify({ stage: "code-generation", unit: "u1", version: 1, writes });

describe("published schema", () => {
  const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
  const schema = JSON.parse(read("schemas/intent-metadata.v1.schema.json"));

  it("agrees with the validator on enumerations and limits", () => {
    const p = schema.properties;
    assert.deepEqual(p.work_type.enum, WORK_TYPES);
    assert.deepEqual(p.outcome_type.enum, OUTCOME_TYPES);
    assert.deepEqual(p.usage_mode.enum, USAGE_MODES);
    assert.equal(p.title.maxLength, METADATA_LIMITS.title);
    assert.equal(p.summary.maxLength, METADATA_LIMITS.summary);
    assert.equal(p.tickets.maxItems, METADATA_LIMITS.items);
    assert.equal(schema.$defs.count.maximum, METADATA_LIMITS.count);
  });

  it("documents exactly the fields the validator knows", () => {
    const probe: Record<string, unknown> = { schema_version: 1, space: "default", intent_id: "u-1" };
    for (const [key, value] of Object.entries(schema.properties as Record<string, { properties?: object }>)) {
      if (key in probe) continue;
      const nested = ["requirements", "planned", "observed"].includes(key);
      probe[key] = nested ? Object.fromEntries(Object.keys(value.properties ?? {}).map((k) => [k, {}])) : {};
    }
    const result = parseMetadataFile(JSON.stringify(probe), IDENTITY);
    assert.equal(result.unknownFields, false);
    // `{}` is invalid for every field, so each documented field must be reported.
    assert.equal(result.invalid.size, 20);
  });

  it("accepts and rejects the same text as the validator", () => {
    const pattern = new RegExp(schema.properties.title.pattern, "u");
    for (const title of ["Export", " padded ", "日本語 👩‍💻", "a\u202Eb", "a\u0000b", "a\nb", "a\u2028b", "   "]) {
      const accepted = !parseMetadataFile(metadataFile({ title }), IDENTITY).invalid.has("title");
      assert.equal(pattern.test(title), accepted, JSON.stringify(title));
    }
  });

  it("has valid examples", () => {
    for (const name of ["intent-metadata.json", "intent-metadata.minimal.json"]) {
      const content = read(`examples/${name}`);
      const result = parseMetadataFile(content, {
        space: "default",
        intentId: JSON.parse(content).intent_id ?? "u-1",
      });
      assert.deepEqual([result.status, result.invalid.size, result.unknownFields], ["valid", 0, false], name);
    }
  });
});

describe("consumer guide", () => {
  const guide = readFileSync(new URL("../docs/intent-metadata.md", import.meta.url), "utf8");

  it("has only valid examples", () => {
    const blocks = [...guide.matchAll(/^ *```json\n([\s\S]*?)^ *```$/gm)].map((m) => m[1]);
    assert.equal(blocks.length, 2);
    for (const content of blocks) {
      const result = parseMetadataFile(content, { space: "default", intentId: "0190-sample-1" });
      assert.deepEqual([result.status, result.invalid.size, result.unknownFields], ["valid", 0, false]);
    }
  });

  it("documents every key and allowed value of the schema", () => {
    const { properties } = JSON.parse(
      readFileSync(new URL("../schemas/intent-metadata.v1.schema.json", import.meta.url), "utf8"),
    );
    const groups = ["requirements", "planned", "observed"];
    const keys = Object.keys(properties).flatMap((key) =>
      groups.includes(key) ? Object.keys(properties[key].properties).map((k) => `${key}.${k}`) : [key],
    );
    for (const name of [...keys, ...WORK_TYPES, ...OUTCOME_TYPES, ...USAGE_MODES]) {
      assert.ok(guide.includes(`\`${name}\``), `${name} is not documented`);
    }
  });
});

describe("intent-metadata.json", () => {
  it("rejects malformed, unsupported and mismatched files as a whole", () => {
    const status = (content: string) => parseMetadataFile(content, IDENTITY).status;
    assert.equal(status("{ nope"), "invalid");
    assert.equal(status("[]"), "invalid");
    assert.equal(status(JSON.stringify({ schema_version: "1" })), "invalid");
    assert.equal(
      status(JSON.stringify({ schema_version: 2, space: "default", intent_id: "u-1" })),
      "unsupported_version",
    );
    assert.equal(status(metadataFile({}, { space: "other", intent_id: "u-1" })), "identity_mismatch");
    assert.equal(status(metadataFile({}, { space: "default", intent_id: "u-2" })), "identity_mismatch");
  });

  it("needs no key at all: version and identity default to 1 and the file's location", () => {
    const parse = (value: object) => parseMetadataFile(JSON.stringify(value), IDENTITY);
    assert.deepEqual([parse({}).status, parse({}).values, parse({}).invalid.size], ["valid", {}, 0]);
    assert.deepEqual(parse({ work_type: "defect" }).values, { work_type: "defect" });
    assert.equal(parse({ intent_id: "u-2" }).status, "identity_mismatch", "still checked when present");
    assert.equal(parse({ space: "other" }).status, "identity_mismatch");
  });

  it("validates each field on its own", () => {
    const result = parseMetadataFile(
      metadataFile({
        title: "x".repeat(121),
        summary: "line one\nline two",
        work_type: "bugfix",
        tickets: ["PROJ-1", { id: "bad id" }],
        requirements: { functional: -1, non_functional: 2 },
        planned: "nope",
        observed: { api_changes: "yes", schema_changes: false },
        extra: 1,
      }),
      IDENTITY,
    );
    assert.equal(result.status, "valid");
    assert.deepEqual(
      [...result.invalid].sort(),
      [
        "api_changes",
        "functional_requirements",
        "repos_in_scope",
        "services",
        "summary",
        "tickets",
        "title",
        "units_planned",
        "work_type",
      ].sort(),
    );
    assert.deepEqual(result.values, { non_functional_requirements: 2, schema_changes: false });
    assert.equal(result.unknownFields, true);
  });

  it("rejects text with bidirectional overrides or control characters", () => {
    for (const title of ["a\u202Eb", "a\u0000b", "a\u2028b", "   "]) {
      assert.ok(parseMetadataFile(metadataFile({ title }), IDENTITY).invalid.has("title"), JSON.stringify(title));
    }
  });

  it("keeps multiple tickets, and tells no ticket from an unknown one", () => {
    const tickets = (value: unknown) => parseMetadataFile(metadataFile({ tickets: value }), IDENTITY).values.tickets;
    assert.deepEqual(tickets(["PROJ-1", { id: "PROJ-1", namespace: "jira" }, "PROJ-1", "org/repo#12"]), [
      { id: "PROJ-1", namespace: null },
      { id: "PROJ-1", namespace: "jira" },
      { id: "org/repo#12", namespace: null },
    ]);
    assert.deepEqual(tickets([]), []);
    assert.equal(parseMetadataFile(metadataFile(), IDENTITY).values.tickets, undefined);
  });
});

describe("native artifacts", () => {
  it("counts requirements from the traceability list", () => {
    assert.deepEqual(parseRequirementsTraceability(TRACEABILITY), { functional: 3, nonFunctional: 0 });
    const ids = (list: unknown) =>
      parseRequirementsTraceability(JSON.stringify({ stage: "requirements-analysis", ids: list }));
    assert.equal(ids([]), null);
    assert.equal(ids([{ id: "FR1", kind: "other" }]), null);
    assert.equal(ids([{ id: "FR1.1", kind: "functional", of: "FR1" }]), null, "parent not listed");
    assert.equal(
      ids([
        { id: "FR1", kind: "functional" },
        { id: "FR1", kind: "functional" },
      ]),
      null,
      "duplicate id",
    );
    assert.equal(parseRequirementsTraceability("not json"), null);
  });

  it("counts ids defined in requirements.md, or nothing when that would be a guess", () => {
    assert.deepEqual(parseRequirementsMarkdown(REQUIREMENTS), { functional: 2, nonFunctional: 1 });
    assert.equal(parseRequirementsMarkdown(`${REQUIREMENTS}\nAlso FR9 applies.`), null, "undefined id");
    assert.equal(parseRequirementsMarkdown(`${REQUIREMENTS}\n- FR-AUTH-1 other form`), null, "unsupported form");
    assert.equal(parseRequirementsMarkdown("The system must export invoices."), null, "prose");
    assert.deepEqual(parseRequirementsMarkdown("- FR1 a\n"), { functional: 1, nonFunctional: null }, "unknown, not 0");
    assert.deepEqual(parseRequirementsMarkdown("- FR1 a\n```\nFR7\n```\n"), { functional: 1, nonFunctional: null });
  });

  it("counts units in the dependency block", () => {
    assert.equal(parseUnitCount(UNITS), 2);
    assert.equal(parseUnitCount(UNITS.replaceAll("\n", "\r\n")), 2);
    assert.equal(parseUnitCount("no block"), null);
    assert.equal(parseUnitCount(UNITS + UNITS), null, "two blocks");
    assert.equal(parseUnitCount(UNITS.replace("name: u2-ui", "name: u1-api")), null, "duplicate");
    assert.equal(parseUnitCount(UNITS.replace("- name: u2-ui", "- kind: ui")), null, "unsupported layout");
  });

  it("ignores units shown in other or unclosed code blocks", () => {
    assert.equal(parseUnitCount(`\`\`\`text\nunits:\n  - name: x\n\`\`\`\n${UNITS}`), 2);
    assert.equal(parseUnitCount("```yaml\nunits:\n  - name: x\n"), null);
  });

  it("parses hostile documents in linear time (no ReDoS)", () => {
    const start = performance.now();
    assert.equal(parseRequirementsMarkdown(`- FR1${".".repeat(1_000_000)}x`), null);
    assert.equal(parseRequirementsMarkdown(`- FR${"1".repeat(1_000_000)}z`), null);
    assert.equal(parseUnitCount("```yaml\nunits:\n".repeat(60_000)), null);
    assert.ok(performance.now() - start < 2000);
  });

  it("reads modified repositories only when every path can be placed", () => {
    const a = manifest({ repo: "ui", path: "a.ts" });
    assert.deepEqual(parseSourceManifests([a, manifest({ repo: "api", path: "b.ts" })], null), ["api", "ui"]);
    assert.deepEqual(parseSourceManifests([manifest({ path: "a.ts" })], ["api"]), ["api"]);
    assert.equal(parseSourceManifests([manifest({ path: "a.ts" })], ["api", "ui"]), null);
    assert.equal(parseSourceManifests([a, "broken"], null), null);
    assert.equal(parseSourceManifests([], null), null);
  });
});

describe("intent metadata in the report", () => {
  it("reports explicit availability for vanilla AI-DLC data, without changing usage", () => {
    const r = build(audited().commit(DEV_A, "a"));
    const { metadata, usage: total } = intent(r);
    assert.equal(total?.costUsd, 2);
    assert.equal(metadata.file_status, "absent");
    assert.deepEqual(metadata.issues, []);
    assert.deepEqual([metadata.fields.scope.value, metadata.fields.scope.source?.kind], ["bugfix", "registry"]);
    assert.deepEqual(metadata.fields.repos_in_scope.value, ["api", "ui"]);
    assert.deepEqual(metadata.fields.work_type, { value: null, status: "unknown", source: null });
    assert.deepEqual(metadata.fields.functional_requirements, { value: null, status: "unknown", source: null });
    assert.deepEqual(r.metadata_coverage?.fields.scope, { known: 1, unknown: 0, invalid: 0, conflicting: 0 });
    assert.deepEqual(r.metadata_coverage?.completions, { dated: 1, undated: 0 });
  });

  it("works when AI-DLC's own files lack every metadata key", () => {
    const { scope: _scope, repos: _repos, ...bare } = ROW;
    const repo = new TestRepo()
      .write(`${ROOT}/intents.json`, registry([bare]))
      .write(
        intentAudit("i1", "a.md"),
        shard(
          startedWith("2026-01-05T09:00:00Z", {}),
          changed("2026-01-05T09:30:00Z", "SCOPE_CHANGED", {}),
          changed("2026-01-05T09:31:00Z", "INTENT_REPOS_CHANGED", {}),
          changed("2026-01-05T09:32:00Z", "AUTONOMY_MODE_SET", {}),
          workflowDone("2026-01-06T10:00:00Z", usage(2, 3, 4, 5, "2.00")),
        ),
      )
      .write(`${ROOT}/i1/intent-metadata.json`, "{}")
      .commit(DEV_A, "a");
    const r = build(repo);
    const { metadata, usage: total } = intent(r);
    assert.equal(total?.costUsd, 2);
    assert.deepEqual([metadata.file_status, metadata.issues], ["valid", []]);
    assert.deepEqual([...new Set(Object.values(metadata.fields).map((f) => f.status))], ["unknown"]);
    assert.deepEqual(r.history.metadata_events, []);
    assert.equal(generatePeriodReport(r, "all").implementations[0].metadata?.scope.timing, null);
  });

  it("extracts supported native fields, with provenance and no free text", () => {
    const repo = audited()
      .write(`${ROOT}/i1/inception/requirements-analysis/requirements.md`, REQUIREMENTS)
      .write(`${ROOT}/i1/inception/units-generation/unit-of-work-dependency.md`, UNITS)
      .write(`${ROOT}/i1/construction/u1/code-generation/source-manifest.json`, manifest({ repo: "api", path: CANARY }))
      .commit(DEV_A, "a");
    const r = build(repo);
    const f = intent(r).metadata.fields;
    assert.deepEqual([f.functional_requirements.value, f.non_functional_requirements.value], [2, 1]);
    assert.equal(f.functional_requirements.source?.path, `${ROOT}/i1/inception/requirements-analysis/requirements.md`);
    assert.ok(f.functional_requirements.source?.evidence_at);
    assert.equal(f.units_planned.value, 2);
    assert.deepEqual(f.repos_modified.value, ["api"]);
    assert.ok(!Object.values(renderCsvs(r)).join("").includes(CANARY));

    repo.write(`${ROOT}/i1/inception/requirements-analysis/traceability.json`, TRACEABILITY);
    const listed = intent(build(repo)).metadata.fields.functional_requirements;
    assert.deepEqual(
      [listed.value, listed.source?.kind, listed.source?.evidence_at],
      [3, "requirements_traceability", null],
    );
    repo.write(`${ROOT}/i1/inception/requirements-analysis/traceability.json`, "broken");
    const fallback = intent(build(repo)).metadata;
    assert.equal(fallback.fields.functional_requirements.value, 2);
    assert.deepEqual(fallback.issues, ["requirements_traceability_unusable"]);
  });

  it("prefers the metadata file and flags conflicts with native sources", () => {
    const repo = audited()
      .write(`${ROOT}/i1/intent-metadata.json`, metadataFile({ scope: "feature", work_type: "defect", title: "T" }))
      .commit(DEV_A, "a");
    const { fields, issues } = intent(build(repo)).metadata;
    assert.deepEqual([fields.scope.value, fields.scope.status], ["feature", "conflicting"]);
    assert.deepEqual(
      fields.scope.alternatives?.map((a) => [a.source.kind, a.value]),
      [
        ["registry", "bugfix"],
        ["audit", "bugfix"],
      ],
    );
    assert.deepEqual(issues, ["conflict:scope"]);
    assert.deepEqual([fields.work_type.value, fields.work_type.source?.kind], ["defect", "metadata_file"]);
    assert.equal(fields.title.value, "T");
  });

  it("falls back to native values for invalid fields, and marks the rest invalid", () => {
    const repo = audited()
      .write(`${ROOT}/i1/intent-metadata.json`, metadataFile({ scope: "not a scope", work_type: "??" }))
      .commit(DEV_A, "a");
    const { fields, issues } = intent(build(repo)).metadata;
    assert.deepEqual([fields.scope.value, fields.scope.status], ["bugfix", "known"]);
    assert.deepEqual([fields.work_type.value, fields.work_type.status], [null, "invalid"]);
    assert.deepEqual(issues, ["invalid_field:scope", "invalid_field:work_type"]);
  });

  it("never fails or quotes content when the metadata file is unusable", () => {
    for (const [content, status] of [
      [`{ ${CANARY}`, "invalid"],
      [metadataFile({ title: CANARY }, { space: "default", intent_id: "someone-else" }), "identity_mismatch"],
      [JSON.stringify({ schema_version: 9, title: CANARY }), "unsupported_version"],
      [metadataFile({ title: CANARY.repeat(5000) }), "invalid"],
    ]) {
      const r = build(audited().write(`${ROOT}/i1/intent-metadata.json`, content).commit(DEV_A, "a"));
      const { metadata, usage: total } = intent(r);
      assert.equal(metadata.file_status, status);
      assert.equal(total?.costUsd, 2);
      assert.equal(metadata.fields.scope.value, "bugfix");
      assert.ok(r.warnings.some((w) => w.includes("Ignored intent-metadata.json of default/i1")));
      assert.ok(!JSON.stringify(r).includes(CANARY));
    }
  });

  it("does not follow symlinks to metadata or artifacts", () => {
    const outside = join(mkdtempSync(join(tmpdir(), "aidlc-meta-")), "secret.json");
    writeFileSync(outside, metadataFile({ title: "OUTSIDE" }));
    const repo = audited();
    symlinkSync(outside, join(repo.dir, `${ROOT}/i1/intent-metadata.json`));
    repo.commit(DEV_A, "a");
    const r = build(repo);
    assert.equal(intent(r).metadata.file_status, "invalid");
    assert.ok(!JSON.stringify(r).includes("OUTSIDE"));
  });

  it("leaves summaries out unless they are asked for, and says they exist", () => {
    const repo = audited()
      .write(
        `${ROOT}/i1/intent-metadata.json`,
        metadataFile({ title: "Visible", summary: "HIDDEN-1", requirements: { summary: "HIDDEN-2" } }),
      )
      .commit(DEV_A, "a");
    const hidden = build(repo);
    assert.ok(!JSON.stringify(hidden).includes("HIDDEN"));
    const { summary, title } = intent(hidden).metadata.fields;
    assert.deepEqual([summary.value, summary.status, summary.withheld], [null, "known", true]);
    assert.equal(title.value, "Visible");
    assert.equal(intent(build(repo, { includeSummaries: true })).metadata.fields.summary.value, "HIDDEN-1");

    const written = (...args: string[]) => {
      const out = mkdtempSync(join(tmpdir(), "aidlc-meta-out-"));
      const { write } = process.stdout;
      const error = process.stderr.write;
      process.stdout.write = process.stderr.write = () => true;
      try {
        main(["--repo", repo.dir, "--out", out, ...args]);
      } finally {
        process.stdout.write = write;
        process.stderr.write = error;
      }
      return readFileSync(join(out, "usage-report.json"), "utf8");
    };
    assert.ok(!written().includes("HIDDEN"));
    assert.ok(written("--include-summaries").includes("HIDDEN-2"));
  });
});

describe("registry and audit reconciliation", () => {
  it("lists registered intents without audit files, without inventing usage", () => {
    const repo = new TestRepo()
      .write(
        `${ROOT}/intents.json`,
        registry([
          { ...ROW, dirName: "only-registered" },
          { ...ROW, uuid: "u-2", dirName: "../../escape" },
        ]),
      )
      .write(intentAudit("unregistered", "a.md"), shard(session("2026-01-05T00:00:00Z")))
      .commit(DEV_A, "a");
    const r = build(repo);
    assert.deepEqual(
      r.intents.map((i) => i.dir_name),
      ["only-registered", "unregistered"],
    );
    const only = intent(r, "only-registered");
    assert.deepEqual(only.flags, ["metadata_only"]);
    assert.deepEqual(
      [only.status, only.usage, only.completed_at, only.stages_completed, only.contributors],
      ["complete", null, null, null, []],
    );
    assert.equal(only.metadata.fields.scope.value, "bugfix");
    assert.ok(r.warnings.some((w) => w.includes("1 intents have audit files") && w.includes("default/unregistered")));
    assert.ok(r.warnings.some((w) => w.includes("Skipped 1 intents in the default registry")));
    assert.ok(!JSON.stringify(r).includes("escape"));

    const c = r.metadata_coverage;
    assert.deepEqual([c?.intents, c?.metadata_only, c?.unregistered], [2, 1, 1]);
    assert.deepEqual(c?.completions, { dated: 0, undated: 1 }, "undated completions are lifetime only");
    const p = generatePeriodReport(r, "all");
    assert.equal(p.project.implementations_completed, 0);
    assert.deepEqual(
      p.implementations.map((i) => i.dir_name),
      ["unregistered"],
    );
    const row = renderCsvs(r)["implementation-usage.csv"].split("\n")[1];
    assert.equal(row, "default,u-1,one,complete,,,,,,,,,,,,true,,metadata_only");
  });

  it("matches unregistered intents by directory name", () => {
    const repo = new TestRepo()
      .write(intentAudit("loose", "a.md"), shard(session("2026-01-05T00:00:00Z")))
      .write(
        `${ROOT}/loose/intent-metadata.json`,
        metadataFile({ work_type: "test" }, { space: "default", intent_id: "loose" }),
      )
      .commit(DEV_A, "a");
    assert.equal(intent(build(repo), "loose").metadata.fields.work_type.value, "test");
  });

  it("keeps the same directory name in two spaces apart", () => {
    const other = "aidlc/spaces/other/intents";
    const repo = audited()
      .write(`${other}/intents.json`, registry([{ ...ROW, scope: "feature" }]))
      .write(`${other}/i1/audit/a.md`, shard(startedWith("2026-01-05T09:00:00Z", { Scope: "feature" })))
      .write(
        `${other}/i1/intent-metadata.json`,
        metadataFile({ work_type: "feature" }, { space: "other", intent_id: "u-1" }),
      )
      .commit(DEV_A, "a");
    const r = build(repo);
    const [a, b] = [intent(r).metadata.fields, intent(r, "i1", "other").metadata.fields];
    assert.deepEqual([a.scope.value, a.work_type.value], ["bugfix", null]);
    assert.deepEqual([b.scope.value, b.scope.status, b.work_type.value], ["feature", "known", "feature"]);
  });
});

describe("historical cutoff", () => {
  const history = () =>
    new TestRepo()
      .write(`${ROOT}/intents.json`, registry([{ ...ROW, scope: "feature", repos: ["api", "ui"] }]))
      .write(
        intentAudit("i1", "a.md"),
        shard(
          startedWith("2026-01-05T09:00:00Z", { Scope: "bugfix", Repos: "api" }),
          changed("2026-02-10T09:00:00Z", "SCOPE_CHANGED", { "Old Scope": "bugfix", "New Scope": "feature" }),
          changed("2026-02-10T09:00:01Z", "INTENT_REPOS_CHANGED", { Repos: "api, ui" }),
          changed("2026-02-11T09:00:00Z", "AUTONOMY_MODE_SET", { Mode: "autonomous" }),
          changed("2026-02-12T09:00:00Z", "AUTONOMY_MODE_SET", { Mode: `gated ${CANARY}` }),
        ),
      )
      .write(`${ROOT}/i1/intent-metadata.json`, metadataFile({ work_type: "feature" }));
  const at = (r: Report, to: string) => {
    const metadata = generatePeriodReport(r, { from: "2026-01-01", to }).implementations[0].metadata;
    assert.ok(metadata);
    return metadata;
  };

  it("uses the scope, repositories and mode recorded by the end of the period", () => {
    const r = build(history().commit(DEV_A, "a", DEV_A, "2026-02-20T00:00:00Z"));
    const early = at(r, "2026-01-31");
    assert.deepEqual([early.scope.value, early.scope.timing], ["bugfix", "as_of_cutoff"]);
    assert.deepEqual(early.repos_in_scope.value, ["api"]);
    assert.deepEqual([early.usage_mode.value, early.usage_mode.timing], ["autonomous", "current_only"]);
    const late = at(r, "2026-02-28");
    assert.deepEqual([late.scope.value, late.scope.timing], ["feature", "as_of_cutoff"]);
    assert.deepEqual([late.usage_mode.value, late.usage_mode.timing], ["autonomous", "as_of_cutoff"]);
    assert.equal(late.title.timing, null);
  });

  it("never presents a later classification as known at the cutoff", () => {
    const r = build(history().commit(DEV_A, "a", DEV_A, "2026-02-20T00:00:00Z"));
    assert.equal(at(r, "2026-01-31").work_type.timing, "current_only");
    assert.equal(at(r, "2026-02-19").work_type.timing, "current_only");
    assert.equal(at(r, "2026-02-20").work_type.timing, "as_of_cutoff");
    const uncommitted = build(history());
    assert.equal(at(uncommitted, "2026-03-31").work_type.timing, "current_only");
  });

  it("still works on reports saved without metadata", () => {
    const r = JSON.parse(JSON.stringify(build(history()))) as Report;
    for (const i of r.intents) delete i.metadata;
    delete r.history.metadata_events;
    assert.equal(generatePeriodReport(r, "all").implementations[0].metadata, null);
  });
});
