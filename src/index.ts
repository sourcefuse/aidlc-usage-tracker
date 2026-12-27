// Copyright (c) 2026 SourceFuse
// SPDX-License-Identifier: MIT

/** Public API for programmatic use and future integrations. */
export { accountShard, addUsage, tokenTotal } from "./accounting.ts";
export { generatePeriodReport, type PeriodOptions, type PeriodReportInput, resolvePeriod } from "./analytics.ts";
export { parseAuditShard } from "./audit.ts";
export { impactRange, main, parseSince, parseUntil } from "./cli.ts";
export {
  escapeHtml,
  IMPACT_REPORT_HTML,
  IMPACT_REPORT_JSON,
  IMPACT_REPORT_PDF,
  jsonForHtml,
  renderImpactHtml,
} from "./html.ts";
export { normaliseIdentity, parseRoster } from "./identity.ts";
export {
  buildImpactReport,
  IMPACT_SCHEMA_VERSION,
  type ImpactOptions,
  type ImpactReportInput,
  RECENT_WINDOW_DAYS,
} from "./impact.ts";
export { csvCell, renderCsvs, writeReportFiles } from "./output.ts";
export { browserArgs, exportPdf, findBrowser, looksLikePdf, PdfExportError, type PdfOptions } from "./pdf.ts";
export { AIDLC_COMPATIBILITY, AMBIGUOUS, buildReport, SCHEMA_VERSION, UNATTRIBUTED } from "./report.ts";
export type * from "./types.ts";
export { AidlcWorkspace, LIMITS, readFileSafely } from "./workspace.ts";
