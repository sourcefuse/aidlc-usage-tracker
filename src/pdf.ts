// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

/**
 * Optional PDF export of the HTML report through a locally installed Chrome, Chromium or Edge
 * in headless mode. Nothing is downloaded or installed, and no npm dependency is needed.
 *
 * The browser runs as a child process with a throwaway profile, extensions and background
 * services disabled, every host name resolving to nothing and a dead proxy, so the conversion
 * cannot reach the network. The report's own Content-Security-Policy additionally forbids
 * scripts and every external resource. (Turning scripts off with a browser flag would also
 * stop headless Chrome from printing, so the CSP is what keeps the page inert.) The PDF is
 * written to a temporary name, checked, then renamed; on any failure nothing is left behind
 * and a `PdfExportError` explains what to do.
 */
import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_PDF_TIMEOUT_MS = 120_000;

export class PdfExportError extends Error {
  override name = "PdfExportError";
}

export interface PdfOptions {
  /** Browser executable; otherwise `AIDLC_PDF_BROWSER`, `CHROME_PATH`, then well-known locations. */
  browser?: string;
  timeoutMs?: number;
  /** Environment used to find the browser (defaults to `process.env`). */
  env?: NodeJS.ProcessEnv;
}

const BROWSER_NAMES = [
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
  "microsoft-edge",
  "microsoft-edge-stable",
];

const WELL_KNOWN = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];

const INSTALL_HINT =
  "Install Google Chrome, Chromium or Microsoft Edge, or pass its path with --pdf-browser (or AIDLC_PDF_BROWSER). " +
  "Alternatively, open the HTML report in a browser and use Print > Save as PDF.";

/** Finds a Chromium-based browser, or returns null. An explicit path is used as given. */
export function findBrowser(options: Pick<PdfOptions, "browser" | "env"> = {}): string | null {
  const env = options.env ?? process.env;
  const explicit = options.browser || env.AIDLC_PDF_BROWSER || env.CHROME_PATH;
  if (explicit) return explicit;
  const dirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  for (const name of BROWSER_NAMES) {
    for (const dir of dirs) {
      const candidate = join(dir, name);
      if (isFile(candidate)) return candidate;
    }
  }
  return WELL_KNOWN.find(isFile) ?? null;
}

/** Arguments for a headless, offline print of `htmlFile` to `pdfFile`. Exported for tests. */
export function browserArgs(htmlFile: string, pdfFile: string, profileDir: string, asRoot: boolean): string[] {
  return [
    "--headless",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-extensions",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-default-apps",
    "--disable-domain-reliability",
    "--disable-features=Translate,MediaRouter,OptimizationHints",
    "--metrics-recording-only",
    "--mute-audio",
    // No network: every host resolves to nothing and any connection goes to a closed local port.
    "--host-resolver-rules=MAP * ~NOTFOUND",
    "--proxy-server=http://127.0.0.1:9",
    "--proxy-bypass-list=<-loopback>",
    `--user-data-dir=${profileDir}`,
    "--no-pdf-header-footer",
    `--print-to-pdf=${pdfFile}`,
    // Chrome refuses to start as root with its sandbox; the page is our own inert HTML.
    ...(asRoot ? ["--no-sandbox"] : []),
    pathToFileURL(htmlFile).href,
  ];
}

/**
 * Prints `htmlFile` (in `outDir`) to `outDir/pdfName`. Temporary files live in `outDir`, so
 * this works where the process may write only there (Node's permission model in the Action).
 */
export function exportPdf(htmlFile: string, outDir: string, pdfName: string, options: PdfOptions = {}): string {
  const browser = findBrowser(options);
  if (!browser) throw new PdfExportError(`No Chrome, Chromium or Edge browser was found. ${INSTALL_HINT}`);

  const work = mkdtempSync(join(outDir, ".pdf-export-"));
  const tmpPdf = join(work, "report.pdf");
  const target = join(outDir, pdfName);
  try {
    const result = spawnSync(browser, browserArgs(htmlFile, tmpPdf, join(work, "profile"), process.getuid?.() === 0), {
      stdio: ["ignore", "ignore", "pipe"],
      timeout: options.timeoutMs ?? DEFAULT_PDF_TIMEOUT_MS,
      killSignal: "SIGKILL",
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (result.error) {
      const code = (result.error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EACCES") {
        throw new PdfExportError(`Cannot run the browser at ${browser} (${code}). ${INSTALL_HINT}`);
      }
      if (code === "ETIMEDOUT") {
        throw new PdfExportError(
          `The browser did not finish within ${(options.timeoutMs ?? DEFAULT_PDF_TIMEOUT_MS) / 1000}s.`,
        );
      }
      throw new PdfExportError(`The browser failed to start: ${result.error.message}`);
    }
    const output = result.status === 0 ? readOutput(tmpPdf) : "missing";
    if (output === "missing") {
      const detail = lastLines(result.stderr?.toString("utf8") ?? "");
      throw new PdfExportError(
        `The browser exited with ${result.signal ?? `status ${result.status}`} without writing a PDF.${detail ? ` Browser output: ${detail}` : ""}`,
      );
    }
    if (output === "invalid") throw new PdfExportError("The browser wrote a file that is not a valid PDF.");
    // Write exactly the bytes that were checked to a new owner-only file (like the other reports),
    // then rename it: the rename replaces a pre-planted symlink at the target rather than following it.
    const checked = join(work, "checked.pdf");
    writeFileSync(checked, output, { flag: "wx", mode: 0o600 });
    renameSync(checked, target);
    return target;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

/** Checks the PDF header and trailer: a truncated or empty file fails. */
export function looksLikePdf(file: string): boolean {
  return isPdf(readFileSync(file));
}

/**
 * Reads and validates the browser's output through one open descriptor, so the file can't be
 * swapped between checking and use. Returns the validated bytes.
 */
function readOutput(file: string): Buffer | "missing" | "invalid" {
  let fd: number;
  try {
    fd = openSync(file, "r");
  } catch {
    return "missing";
  }
  try {
    if (!fstatSync(fd).isFile()) return "missing";
    const bytes = readFileSync(fd);
    return isPdf(bytes) ? bytes : "invalid";
  } finally {
    closeSync(fd);
  }
}

function isPdf(bytes: Buffer): boolean {
  if (bytes.length < 64) return false;
  return (
    bytes.subarray(0, 5).toString("latin1") === "%PDF-" &&
    bytes
      .subarray(Math.max(0, bytes.length - 1024))
      .toString("latin1")
      .includes("%%EOF")
  );
}

function isFile(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isFile();
  } catch {
    return false;
  }
}

function lastLines(text: string): string {
  return text.trim().split("\n").slice(-3).join(" | ").slice(0, 500);
}
