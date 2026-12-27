// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  browserArgs,
  exportPdf,
  findBrowser,
  IMPACT_REPORT_HTML,
  IMPACT_REPORT_JSON,
  IMPACT_REPORT_PDF,
  looksLikePdf,
  main,
  PdfExportError,
  parseUntil,
} from "../src/index.ts";
import {
  DEV_A,
  DEV_B,
  intentAudit,
  registry,
  session,
  shard,
  stageDone,
  started,
  TestRepo,
  usage,
  workflowDone,
} from "./helpers.ts";

const MINIMAL_PDF = `%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n${" ".repeat(40)}\n%%EOF\n`;

/** A stand-in browser: a shell script that does what `body` says with `$out`, the --print-to-pdf path. */
function fakeBrowser(body: string): string {
  const dir = mkdtempSync(join(tmpdir(), "aidlc-fake-browser-"));
  const file = join(dir, "chrome");
  writeFileSync(
    file,
    `#!/bin/sh\nfor a in "$@"; do case "$a" in --print-to-pdf=*) out="\${a#--print-to-pdf=}";; esac; done\necho "$@" > "${dir}/args"\n${body}\n`,
  );
  chmodSync(file, 0o755);
  return file;
}
const writesPdf = () => fakeBrowser(`printf '%s' '${MINIMAL_PDF}' > "$out"`);

const quietly = <T>(fn: () => T): T => {
  const write = process.stdout.write;
  process.stdout.write = () => true;
  try {
    return fn();
  } finally {
    process.stdout.write = write;
  }
};

function sampleRepo(): TestRepo {
  return new TestRepo()
    .write(
      "aidlc/spaces/default/intents/intents.json",
      registry([{ uuid: "u-1", slug: "checkout-redesign", dirName: "i1", status: "complete" }]),
    )
    .write(
      intentAudit("i1", "a.md"),
      shard(
        started("2026-01-05T09:00:00Z"),
        session("2026-01-05T09:00:01Z"),
        stageDone("2026-01-05T11:00:00Z", "code-generation", usage(10, 100, 1000, 10, "1.00")),
        workflowDone("2026-01-06T09:00:00Z", usage(20, 200, 2000, 20, "2.00")),
      ),
    )
    .commit(DEV_A, "feat: a")
    .write(intentAudit("i2", "b.md"), shard(started("2026-02-02T09:00:00Z"), session("2026-02-02T09:00:01Z")))
    .commit(DEV_B, "feat: b");
}

const run = (repo: TestRepo, out: string, ...extra: string[]) =>
  quietly(() =>
    main(
      ["--repo", repo.dir, "--out", out, "--since", "2026-01-01", "--until", "2026-02-28", ...extra],
      new Date("2026-04-01T00:00:00Z"),
    ),
  );

describe("impact report from the CLI", () => {
  it("writes nothing new by default, so existing outputs are unchanged", () => {
    const out = mkdtempSync(join(tmpdir(), "aidlc-out-"));
    assert.equal(run(sampleRepo(), out), 0);
    assert.deepEqual(readdirSync(out).sort(), [
      "developer-usage.csv",
      "implementation-developer-usage.csv",
      "implementation-usage.csv",
      "usage-report.json",
    ]);
  });

  it("--html adds the HTML report and its JSON payload for the requested period", () => {
    const out = mkdtempSync(join(tmpdir(), "aidlc-out-"));
    assert.equal(run(sampleRepo(), out, "--html", "--project-name", "Acme"), 0);
    assert.ok(existsSync(join(out, IMPACT_REPORT_HTML)));
    assert.ok(!existsSync(join(out, IMPACT_REPORT_PDF)));
    const payload = JSON.parse(readFileSync(join(out, IMPACT_REPORT_JSON), "utf8"));
    assert.deepEqual([payload.period.from, payload.period.to], ["2026-01-01", "2026-02-28"]);
    assert.equal(payload.project.name, "Acme");
    assert.equal(payload.generated_at, "2026-04-01T00:00:00.000Z");
    assert.equal(payload.delivery.completed_in_period, 1);
  });

  it("a relative --since covers exactly that many days, ending on the cutoff day", () => {
    const out = mkdtempSync(join(tmpdir(), "aidlc-out-"));
    quietly(() =>
      main(["--repo", sampleRepo().dir, "--out", out, "--since", "30d", "--until", "2026-02-28", "--html"]),
    );
    const payload = JSON.parse(readFileSync(join(out, IMPACT_REPORT_JSON), "utf8"));
    assert.deepEqual([payload.period.from, payload.period.to, payload.period.days], ["2026-01-30", "2026-02-28", 30]);
  });

  it("parses --until dates as the whole day and timestamps as given", () => {
    assert.equal(parseUntil("2026-03-31").toISOString(), "2026-03-31T23:59:59.999Z");
    assert.equal(parseUntil("2026-03-31T23:00:00-05:00").toISOString(), "2026-04-01T04:00:00.000Z");
    assert.throws(() => parseUntil("31/03/2026"), /--until/);
  });

  it("rejects an invalid --until", () => {
    assert.throws(
      () => run(sampleRepo(), mkdtempSync(join(tmpdir(), "aidlc-out-")), "--until", "2026-02-30"),
      /--until/,
    );
  });

  it("--pdf converts the HTML report with the given browser", () => {
    const out = mkdtempSync(join(tmpdir(), "aidlc-out-"));
    const browser = writesPdf();
    assert.equal(run(sampleRepo(), out, "--pdf", "--pdf-browser", browser), 0);
    assert.ok(looksLikePdf(join(out, IMPACT_REPORT_PDF)));
    assert.ok(existsSync(join(out, IMPACT_REPORT_HTML)), "--pdf implies --html");
    const args = readFileSync(join(browser, "..", "args"), "utf8");
    assert.ok(
      args.includes(`file://${realpathSync(out)}/${IMPACT_REPORT_HTML}`) || args.includes(`${IMPACT_REPORT_HTML}`),
    );
    // No temporary files are left behind.
    assert.deepEqual(
      readdirSync(out).filter((f) => f.startsWith(".")),
      [],
    );
  });

  it("when conversion fails, keeps the HTML, writes no PDF, removes a stale one and says so", () => {
    const out = mkdtempSync(join(tmpdir(), "aidlc-out-"));
    writeFileSync(join(out, IMPACT_REPORT_PDF), MINIMAL_PDF);
    const browser = fakeBrowser('echo "GPU process crashed" >&2; exit 3');
    assert.throws(
      () => run(sampleRepo(), out, "--pdf", "--pdf-browser", browser),
      (e: Error) =>
        /PDF export failed, so engineering-impact-report.pdf was not written/.test(e.message) &&
        /including engineering-impact-report.html, were/.test(e.message) &&
        /status 3/.test(e.message) &&
        /GPU process crashed/.test(e.message),
    );
    assert.ok(existsSync(join(out, IMPACT_REPORT_HTML)));
    assert.ok(existsSync(join(out, "usage-report.json")));
    assert.ok(!existsSync(join(out, IMPACT_REPORT_PDF)), "a stale PDF must not pass for this run");
    assert.deepEqual(
      readdirSync(out).filter((f) => f.startsWith(".")),
      [],
    );
  });

  it("says how to fix a missing browser, including Print to PDF", () => {
    const out = mkdtempSync(join(tmpdir(), "aidlc-out-"));
    assert.throws(
      () => run(sampleRepo(), out, "--pdf", "--pdf-browser", join(out, "no-such-chrome")),
      /Cannot run the browser .*ENOENT.*Install Google Chrome.*Print > Save as PDF/,
    );
    assert.ok(existsSync(join(out, IMPACT_REPORT_HTML)));
  });
});

describe("PDF conversion", () => {
  const html = () => {
    const dir = mkdtempSync(join(tmpdir(), "aidlc-pdf-"));
    writeFileSync(join(dir, "r.html"), "<!doctype html><p>x</p>");
    return dir;
  };

  it("rejects output that is not a PDF", () => {
    const dir = html();
    assert.throws(
      () => exportPdf(join(dir, "r.html"), dir, "r.pdf", { browser: fakeBrowser('echo "<html>" > "$out"') }),
      PdfExportError,
    );
    assert.ok(!existsSync(join(dir, "r.pdf")));
  });

  it("rejects a truncated PDF", () => {
    const dir = html();
    const truncated = MINIMAL_PDF.replace("%%EOF", "");
    assert.throws(
      () =>
        exportPdf(join(dir, "r.html"), dir, "r.pdf", { browser: fakeBrowser(`printf '%s' '${truncated}' > "$out"`) }),
      /not a valid PDF/,
    );
  });

  it("stops a browser that hangs", () => {
    const dir = html();
    assert.throws(
      () => exportPdf(join(dir, "r.html"), dir, "r.pdf", { browser: fakeBrowser("sleep 30"), timeoutMs: 500 }),
      /did not finish within 0.5s/,
    );
    assert.deepEqual(readdirSync(dir), ["r.html"]);
  });

  it("writes the PDF owner-readable only", () => {
    const dir = html();
    exportPdf(join(dir, "r.html"), dir, "r.pdf", { browser: writesPdf() });
    const mode = execFileSync(
      "stat",
      process.platform === "darwin" ? ["-f", "%Lp", join(dir, "r.pdf")] : ["-c", "%a", join(dir, "r.pdf")],
      {
        encoding: "utf8",
      },
    ).trim();
    assert.equal(mode, "600");
  });

  it("runs the browser offline, with a throwaway profile and without headers or footers", () => {
    const args = browserArgs("/r/report.html", "/r/out.pdf", "/r/profile", false);
    for (const flag of [
      "--headless",
      "--host-resolver-rules=MAP * ~NOTFOUND",
      "--proxy-server=http://127.0.0.1:9",
      "--disable-extensions",
      "--disable-background-networking",
      "--user-data-dir=/r/profile",
      "--no-pdf-header-footer",
      "--print-to-pdf=/r/out.pdf",
    ]) {
      assert.ok(args.includes(flag), flag);
    }
    assert.equal(args.at(-1), "file:///r/report.html");
    assert.ok(!args.includes("--no-sandbox"));
    assert.ok(browserArgs("/r/a.html", "/r/b.pdf", "/r/p", true).includes("--no-sandbox"));
  });

  it("finds the browser from --pdf-browser, AIDLC_PDF_BROWSER, CHROME_PATH, then PATH", () => {
    assert.equal(findBrowser({ browser: "/x/chrome", env: { AIDLC_PDF_BROWSER: "/y" } }), "/x/chrome");
    assert.equal(findBrowser({ env: { AIDLC_PDF_BROWSER: "/y", CHROME_PATH: "/z" } }), "/y");
    assert.equal(findBrowser({ env: { CHROME_PATH: "/z" } }), "/z");
    const dir = mkdtempSync(join(tmpdir(), "aidlc-path-"));
    writeFileSync(join(dir, "chromium"), "");
    assert.equal(findBrowser({ env: { PATH: dir } }), join(dir, "chromium"));
  });
});

describe("PDF export under Node's permission model", () => {
  it("writes the PDF when only the output directory is writable", () => {
    const repo = sampleRepo();
    const out = realpathSync(mkdtempSync(join(tmpdir(), "aidlc-perm-out-")));
    const srcDir = fileURLToPath(new URL("../src/", import.meta.url));
    const stdout = execFileSync(
      process.execPath,
      [
        "--permission",
        `--allow-fs-read=${srcDir}`,
        `--allow-fs-read=${realpathSync(repo.dir)}`,
        `--allow-fs-read=${out}`,
        `--allow-fs-write=${out}`,
        "--allow-child-process",
        join(srcDir, "cli.ts"),
        "--repo",
        realpathSync(repo.dir),
        "--out",
        out,
        "--since",
        "2026-01-01",
        "--pdf",
        "--pdf-browser",
        writesPdf(),
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    assert.match(stdout, /Wrote engineering-impact-report.pdf/);
    assert.ok(looksLikePdf(join(out, IMPACT_REPORT_PDF)));
  });
});

// ---------------------------------------------------------------------------------------
// With a real browser. Skipped unless Chrome/Chromium/Edge and poppler's pdftotext exist
// (CI installs both); they prove the PDF is searchable, paginated and matches the HTML.
// ---------------------------------------------------------------------------------------

const realBrowser = findBrowser();
const hasPdftotext = (() => {
  try {
    execFileSync("pdftotext", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();
const skip = !realBrowser || !hasPdftotext ? "needs Chrome/Chromium/Edge and pdftotext" : false;
const pdfText = (file: string) => execFileSync("pdftotext", ["-layout", file, "-"], { encoding: "utf8" });
const pages = (file: string) =>
  Number(/Pages:\s+(\d+)/.exec(execFileSync("pdfinfo", [file], { encoding: "utf8" }))?.[1]);

describe("PDF export with a real browser", { skip }, () => {
  it("produces a searchable, multi-page PDF whose figures match the HTML report", () => {
    let repo = sampleRepo();
    for (let i = 0; i < 80; i++) {
      const at = new Date(Date.UTC(2026, 0, 10 + (i % 40), 9)).toISOString();
      repo = repo.write(
        intentAudit(`long-${String(i).padStart(2, "0")}`, "a.md"),
        shard(started(at), workflowDone(at.replace("T09", "T15"))),
      );
    }
    repo.commit(DEV_A, "feat: many");
    const out = mkdtempSync(join(tmpdir(), "aidlc-real-pdf-"));
    assert.equal(run(repo, out, "--pdf", "--project-name", "Searchable Project"), 0);
    const file = join(out, IMPACT_REPORT_PDF);
    assert.ok(looksLikePdf(file));
    assert.ok(pages(file) >= 3, "long register spans several pages");

    const text = pdfText(file);
    const payload = JSON.parse(readFileSync(join(out, IMPACT_REPORT_JSON), "utf8"));
    assert.match(text, /Searchable Project/);
    assert.match(text, /Implementation register/);
    assert.match(text, /checkout-redesign/);
    assert.match(text, /long-79/, "the last register row is not clipped");
    assert.match(text, new RegExp(`\\$${payload.delivery.usage.usage.costUsd.toFixed(2)}`));
    // The register header repeats on every page it spans.
    const registerPages = text.split("\f").filter((p) => /long-\d\d/.test(p));
    assert.ok(registerPages.length >= 2);
    for (const page of registerPages) assert.match(page, /Implementation\s+Status\s+Completed/);
  });

  it("never runs scripts or loads remote resources from the page", () => {
    const dir = mkdtempSync(join(tmpdir(), "aidlc-real-csp-"));
    const page = (csp: boolean) =>
      `<!doctype html><html><head>${csp ? `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">` : ""}</head>` +
      `<body><p>static text</p><img src="http://127.0.0.1:9/x.png">` +
      `<script>document.body.insertAdjacentText("beforeend", "SCRIPT-RAN")</script></body></html>`;
    writeFileSync(join(dir, IMPACT_REPORT_HTML), page(true));
    exportPdf(join(dir, IMPACT_REPORT_HTML), dir, "with-csp.pdf");
    assert.match(pdfText(join(dir, "with-csp.pdf")), /static text/);
    assert.ok(!pdfText(join(dir, "with-csp.pdf")).includes("SCRIPT-RAN"));
    // Control: the same page without the CSP does run the script, so the check above is meaningful.
    writeFileSync(join(dir, IMPACT_REPORT_HTML), page(false));
    exportPdf(join(dir, IMPACT_REPORT_HTML), dir, "without-csp.pdf");
    assert.match(pdfText(join(dir, "without-csp.pdf")), /SCRIPT-RAN/);
  });

  it("keeps incomplete data labelled unavailable in the PDF", () => {
    const out = mkdtempSync(join(tmpdir(), "aidlc-real-na-"));
    assert.equal(run(sampleRepo(), out, "--pdf"), 0);
    const text = pdfText(join(out, IMPACT_REPORT_PDF));
    assert.match(text, /Unavailable\. Test, coverage/);
    assert.match(text, /Eligible developers\s+Unavailable/);
  });
});
