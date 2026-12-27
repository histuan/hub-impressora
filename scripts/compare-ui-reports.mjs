#!/usr/bin/env node
/**
 * Compares two UI layout report JSON files matching scripts/ui-screenshots.mjs (PR #4):
 * Array<{ size, screen, overflowX, clipped, overlapped, covered, errors }>.
 *
 * Usage:
 *   node scripts/compare-ui-reports.mjs <base-report.json> <candidate-report.json> [--json]
 *   node scripts/compare-ui-reports.mjs --help
 *
 * Exit codes:
 *   0 - No regression (comparison complete, zero new or worsened problems).
 *   1 - Regression detected (one or more new or worsened problems).
 *   2 - Inconclusive (invalid args, unreadable/oversized/invalid JSON, schema error,
 *       duplicate (screen, size) key, or missing/extra (screen, size) entry).
 *
 * Privacy:
 *   Internal keys distinguish entries and resources accurately, while output prints only
 *   recognized technical labels (PR #4 screen/viewport slugs, CSS selectors, CSP directives,
 *   CSP keywords, known bundle entry names, HTTP status codes). Unrecognized screens,
 *   sizes, URLs, domains, paths, file names, error bodies, and DOM text are replaced by
 *   opaque SHA-256 digests and never echoed.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const EXIT_CODES = Object.freeze({
  OK: 0,
  REGRESSION: 1,
  INCONCLUSIVE: 2,
});

const MAX_REPORT_BYTES = 20 * 1024 * 1024;
const KEY_SEP = "\u0000";

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;
const SCREEN_SLUG_RE = /^\d{2}-[a-z0-9-]+$/;
const TECH_SIZE_RE = /^\d{2,5}x\d{2,5}(?:-font\d{2,3})?$/;
const SELECTOR_RE = /^[a-z][a-z0-9-]*(?:\.[a-z0-9_-]+){0,6}$/;
const DIRECTIVE_RE = /^[a-z][a-z0-9-]{0,40}$/;
const ASSET_EXT_RE = /\.(?:m?js|css)(?:\.map)?$/i;
const VITE_HASH_RE = /^[A-Za-z0-9_-]{8}$/;
const HASH_CHARS_RE = /^[A-Za-z0-9_-]{8,32}$/;
const NON_HYPHEN_HASH_RE = /^[A-Za-z0-9_]{8,32}$/;
const HEX_HASH_RE = /^(?:[0-9a-f]{8,32}|[0-9A-F]{8,32})$/;
const LINE_COL_RE = /:\d+(?::\d+)?$/;
const HTTP_STATUS_RE =
  /^Failed to load resource: the server responded with a status of (\d{3})\b/;

const KNOWN_SCREEN_TOKENS = new Set([
  "login",
  "dashboard",
  "upload",
  "bed",
  "confirm",
  "step1",
  "step2",
  "queue",
  "drawer",
  "printer",
  "detail",
  "history",
  "profile",
  "admin",
  "idle",
  "empty",
  "approved",
  "rejected",
  "printing",
  "fault",
]);

const CSP_DIRECTIVES = new Set([
  "base-uri",
  "child-src",
  "connect-src",
  "default-src",
  "fenced-frame-src",
  "font-src",
  "form-action",
  "frame-ancestors",
  "frame-src",
  "img-src",
  "manifest-src",
  "media-src",
  "object-src",
  "script-src",
  "script-src-attr",
  "script-src-elem",
  "style-src",
  "style-src-attr",
  "style-src-elem",
  "worker-src",
]);

const CSP_KEYWORDS = new Set([
  "eval",
  "inline",
  "wasm-eval",
  "trusted-types-sink",
  "trusted-types-policy",
  "data",
  "blob",
  "filesystem",
  "self",
]);

const HTML_TAGS = new Set([
  "a", "article", "aside", "b", "button", "canvas", "code", "dd", "details",
  "dialog", "div", "dl", "dt", "em", "fieldset", "figcaption", "figure", "footer",
  "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "i", "iframe", "img",
  "input", "label", "legend", "li", "main", "menu", "nav", "ol", "option", "output",
  "p", "pre", "progress", "section", "select", "small", "span", "strong", "summary",
  "svg", "table", "tbody", "td", "textarea", "tfoot", "th", "thead", "time", "tr", "ul",
]);

const KNOWN_UI_CLASSES = new Set([
  "badge", "b-err", "b-ok", "b-warn", "b-info", "bnav", "btn", "cam", "card",
  "chk", "danger", "drop", "kpi-strip", "login-form", "modal", "note-sub",
  "ph-head-acts", "picked-file", "pri", "queue-drawer", "report-card", "sec",
  "sm", "tab", "table", "temp-strip", "topbar", "xs",
]);

const TECH_BUNDLE_STEMS = new Set([
  "index",
  "main",
  "app",
  "vendor",
  "chunk",
  "worker",
  "entry",
  "runtime",
]);

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const ARRAY_FIELDS = ["clipped", "overlapped", "covered", "errors"];

function shortHash(value) {
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 10);
}

function safeScreenLabel(screen) {
  if (screen.length <= 40 && SCREEN_SLUG_RE.test(screen)) {
    const tokens = screen.slice(3).split("-");
    if (tokens.length > 0 && tokens.every((token) => KNOWN_SCREEN_TOKENS.has(token))) {
      return screen;
    }
  }
  return `screen#${shortHash(screen)}`;
}

function safeSizeLabel(size) {
  return size.length <= 32 && TECH_SIZE_RE.test(size)
    ? size
    : `size#${shortHash(size)}`;
}

function isLikelyHash(segment) {
  if (!HASH_CHARS_RE.test(segment)) return false;
  if (HEX_HASH_RE.test(segment)) return true;
  const classes =
    (/[a-z]/.test(segment) ? 1 : 0) +
    (/[A-Z]/.test(segment) ? 1 : 0) +
    (/[0-9]/.test(segment) ? 1 : 0);
  return classes >= 2;
}

function normalizeAssetName(filename) {
  const extMatch = ASSET_EXT_RE.exec(filename);
  if (!extMatch) return { normalized: filename, stem: null, ext: null, hashed: false };
  const ext = extMatch[0].toLowerCase();
  const stem = filename.slice(0, -ext.length);

  // Vite/Rollup default base64url hash: 8 chars after "-", which may be all-lower/upper for known stems or contain "-".
  if (stem.length >= 10 && stem[stem.length - 9] === "-") {
    const prefix = stem.slice(0, -9);
    const viteHash = stem.slice(-8);
    const knownStem = TECH_BUNDLE_STEMS.has(prefix.toLowerCase());
    if (
      prefix.length > 0 &&
      ((knownStem && VITE_HASH_RE.test(viteHash)) || isLikelyHash(viteHash))
    ) {
      const normPrefix = knownStem ? prefix.toLowerCase() : prefix;
      return { normalized: `${normPrefix}-<hash>${ext}`, stem: normPrefix, ext, hashed: true };
    }
  }

  for (const sep of ["-", "."]) {
    const idx = stem.lastIndexOf(sep);
    if (idx > 0) {
      const prefix = stem.slice(0, idx);
      const tail = stem.slice(idx + 1);
      if (NON_HYPHEN_HASH_RE.test(tail) && isLikelyHash(tail)) {
        const knownStem = TECH_BUNDLE_STEMS.has(prefix.toLowerCase());
        const normPrefix = knownStem ? prefix.toLowerCase() : prefix;
        return { normalized: `${normPrefix}${sep}<hash>${ext}`, stem: normPrefix, ext, hashed: true };
      }
    }
  }
  const knownStem = TECH_BUNDLE_STEMS.has(stem.toLowerCase());
  const normStem = knownStem ? stem.toLowerCase() : stem;
  return { normalized: `${normStem}${ext}`, stem: normStem, ext, hashed: false };
}

function normalizeBlockedResource(rawUri) {
  const trimmed = rawUri.trim();
  if (!trimmed) return { key: "(empty)", label: "(empty)" };
  if (CSP_KEYWORDS.has(trimmed)) return { key: trimmed, label: trimmed };

  const lower = trimmed.toLowerCase();
  if (lower.startsWith("blob:")) {
    try {
      const inner = new URL(trimmed.slice(5));
      const scope = LOCAL_HOSTS.has(inner.hostname.toLowerCase())
        ? "blob:local"
        : `blob:${inner.protocol}//${inner.host.toLowerCase()}`;
      return { key: scope, label: `blob#${shortHash(scope)}` };
    } catch {
      return { key: "blob", label: "blob" };
    }
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const host = parsed.hostname.toLowerCase();
      const origin = LOCAL_HOSTS.has(host)
        ? `${parsed.protocol}//127.0.0.1`
        : `${parsed.protocol}//${parsed.host.toLowerCase()}`;
      const parts = (parsed.pathname || "/").split("/");
      const last = parts[parts.length - 1];
      if (last) parts[parts.length - 1] = normalizeAssetName(last).normalized;
      const key = `${origin}${parts.join("/")}`;
      return { key, label: `url#${shortHash(key)}` };
    } catch {
      const digest = shortHash(trimmed);
      return { key: `resource|${digest}`, label: `resource#${digest}` };
    }
  }

  if (trimmed.startsWith("/")) {
    const withoutQuery = trimmed.split(/[?#]/, 1)[0];
    const parts = withoutQuery.split("/");
    const last = parts[parts.length - 1];
    if (last) parts[parts.length - 1] = normalizeAssetName(last).normalized;
    const key = parts.join("/");
    return { key, label: `path#${shortHash(key)}` };
  }

  const digest = shortHash(trimmed);
  return { key: `resource|${digest}`, label: `resource#${digest}` };
}

function normalizeCspSource(rawSource) {
  const trimmed = rawSource.trim();
  if (!trimmed) return { key: "(unknown)", label: "(unknown)" };
  const withoutQuery = trimmed.split(/[?#]/, 1)[0];
  const baseName = (withoutQuery.split("/").pop() ?? "").replace(LINE_COL_RE, "");
  if (!baseName) return { key: "(unknown)", label: "(unknown)" };

  const asset = normalizeAssetName(baseName);
  const key = asset.normalized;
  if (asset.stem && TECH_BUNDLE_STEMS.has(asset.stem.toLowerCase())) {
    return { key, label: key.toLowerCase() };
  }
  return { key, label: `source#${shortHash(key)}` };
}

function normalizeError(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith("[csp] ")) {
    const rest = trimmed.slice(6);
    const blockedIdx = rest.indexOf(" blocked ");
    const atIdx = blockedIdx >= 0 ? rest.lastIndexOf(" at ") : -1;
    const directive = blockedIdx > 0 ? rest.slice(0, blockedIdx).trim().toLowerCase() : "";
    if (atIdx >= blockedIdx + 9 && DIRECTIVE_RE.test(directive)) {
      const directiveLabel = CSP_DIRECTIVES.has(directive)
        ? directive
        : `directive#${shortHash(directive)}`;
      const resource = normalizeBlockedResource(rest.slice(blockedIdx + 9, atIdx));
      const source = normalizeCspSource(rest.slice(atIdx + 4));
      return {
        key: `csp|${directive}|${resource.key}|${source.key}`,
        summary: `csp: ${directiveLabel} blocked ${resource.label} at ${source.label}`,
      };
    }
    const digest = shortHash(trimmed);
    return { key: `csp-unparsed|${digest}`, summary: `csp: unparsed#${digest}` };
  }

  const httpMatch = HTTP_STATUS_RE.exec(trimmed);
  if (httpMatch) {
    return {
      key: `http|${httpMatch[1]}`,
      summary: `console: http-status ${httpMatch[1]}`,
    };
  }

  const digest = shortHash(trimmed);
  if (trimmed.startsWith("uncaught:")) {
    return { key: `uncaught|${digest}`, summary: `uncaught: error#${digest}` };
  }
  return { key: `console|${digest}`, summary: `console: error#${digest}` };
}

function parseDescribedSelector(segment) {
  const trimmed = segment.trim();
  const quoteIdx = trimmed.indexOf(' "');
  if (quoteIdx <= 0 || !trimmed.endsWith('"') || quoteIdx + 2 >= trimmed.length) {
    return null;
  }
  const selector = trimmed.slice(0, quoteIdx);
  if (selector.length > 80 || !SELECTOR_RE.test(selector)) return null;
  const [tag, ...classes] = selector.split(".");
  if (!HTML_TAGS.has(tag)) return null;
  const allKnown = classes.every((cls) => KNOWN_UI_CLASSES.has(cls));
  return {
    key: selector,
    label: allKnown ? selector : `${tag}#${shortHash(selector)}`,
  };
}

function splitRelation(raw, relation, allowOutsideViewport) {
  const marker = `" ${relation} `;
  for (let from = 0; from < raw.length; ) {
    const idx = raw.indexOf(marker, from);
    if (idx === -1) return null;
    const left = parseDescribedSelector(raw.slice(0, idx + 1));
    const rightRaw = raw.slice(idx + marker.length);
    if (left) {
      if (allowOutsideViewport && rightRaw.trim() === "nothing (outside the viewport)") {
        return {
          left,
          right: { key: "nothing (outside the viewport)", label: "nothing (outside the viewport)" },
        };
      }
      const right = parseDescribedSelector(rightRaw);
      if (right) return { left, right };
    }
    from = idx + 1;
  }
  return null;
}

function normalizeDom(category, raw) {
  const trimmed = raw.trim();
  if (category === "clipped") {
    const sel = parseDescribedSelector(trimmed);
    if (sel) return { key: `clipped|${sel.key}`, summary: `clipped: ${sel.label}` };
  } else if (category === "overlapped") {
    const pair = splitRelation(trimmed, "behind", false);
    if (pair) {
      return {
        key: `overlapped|${pair.left.key}|${pair.right.key}`,
        summary: `overlap: ${pair.left.label} behind ${pair.right.label}`,
      };
    }
  } else if (category === "covered") {
    const pair = splitRelation(trimmed, "under", true);
    if (pair) {
      return {
        key: `covered|${pair.left.key}|${pair.right.key}`,
        summary: `covered: ${pair.left.label} under ${pair.right.label}`,
      };
    }
  }
  const digest = shortHash(trimmed);
  const prefix = category === "overlapped" ? "overlap" : category;
  return { key: `${category}-unparsed|${digest}`, summary: `${prefix}: unparsed#${digest}` };
}

function isStringArray(value) {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (typeof value[i] !== "string") return false;
  }
  return true;
}

function isValidKeyString(value, maxLen) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxLen &&
    !CONTROL_CHAR_RE.test(value)
  );
}

function parseReport(data, side) {
  const issues = [];
  const map = new Map();

  if (!Array.isArray(data)) {
    issues.push({ code: "INVALID_ROOT", side, message: `${side} report root must be a JSON array` });
    return { map, entryCount: 0, issues };
  }
  if (data.length === 0) {
    issues.push({ code: "EMPTY_REPORT", side, message: `${side} report contains no entries` });
    return { map, entryCount: 0, issues };
  }

  for (let i = 0; i < data.length; i += 1) {
    const raw = data[i];
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      issues.push({ code: "INVALID_ENTRY", side, index: i, message: `${side}[${i}] must be a JSON object` });
      continue;
    }

    if (!isValidKeyString(raw.screen, 120)) {
      issues.push({ code: "INVALID_FIELD", side, index: i, field: "screen", message: `${side}[${i}] has an invalid "screen" string` });
      continue;
    }
    if (!isValidKeyString(raw.size, 80)) {
      issues.push({ code: "INVALID_FIELD", side, index: i, field: "size", message: `${side}[${i}] has an invalid "size" string` });
      continue;
    }

    const rawScreen = raw.screen.trim();
    const rawSize = raw.size.trim();
    const screen = safeScreenLabel(rawScreen);
    const size = safeSizeLabel(rawSize);

    if (typeof raw.overflowX !== "number" || !Number.isFinite(raw.overflowX)) {
      issues.push({
        code: "INVALID_FIELD",
        side,
        index: i,
        screen,
        size,
        field: "overflowX",
        message: `${side}[${i}] (${screen} @ ${size}) has an invalid "overflowX" number`,
      });
      continue;
    }

    const badArray = ARRAY_FIELDS.find((field) => !isStringArray(raw[field]));
    if (badArray) {
      issues.push({
        code: "INVALID_FIELD",
        side,
        index: i,
        screen,
        size,
        field: badArray,
        message: `${side}[${i}] (${screen} @ ${size}) has an invalid "${badArray}" string array`,
      });
      continue;
    }

    const key = `${rawScreen}${KEY_SEP}${rawSize}`;
    if (map.has(key)) {
      issues.push({
        code: "DUPLICATE_KEY",
        side,
        index: i,
        screen,
        size,
        message: `${side} contains duplicate entry for ${screen} @ ${size}`,
      });
      continue;
    }

    map.set(key, {
      screen,
      size,
      overflowX: raw.overflowX,
      clipped: raw.clipped,
      overlapped: raw.overlapped,
      covered: raw.covered,
      errors: raw.errors,
    });
  }

  return { map, entryCount: data.length, issues };
}

function countNormalized(items, normalizeFn, deduplicate) {
  const counts = new Map();
  for (const item of items) {
    const { key, summary } = normalizeFn(item);
    const prev = counts.get(key);
    if (!prev) {
      counts.set(key, { summary, count: 1 });
    } else if (!deduplicate) {
      prev.count += 1;
    }
  }
  return counts;
}

function diffCounts(baseMap, candMap, meta, buckets) {
  for (const key of new Set([...baseMap.keys(), ...candMap.keys()])) {
    const baseItem = baseMap.get(key);
    const candItem = candMap.get(key);
    const baseCount = baseItem?.count ?? 0;
    const candCount = candItem?.count ?? 0;
    const summary = candItem?.summary ?? baseItem.summary;
    const shared = Math.min(baseCount, candCount);

    if (shared > 0) {
      buckets.existingProblems.push({ screen: meta.screen, size: meta.size, category: meta.category, summary, count: shared });
    }
    if (candCount > baseCount) {
      buckets.newProblems.push({
        screen: meta.screen,
        size: meta.size,
        category: meta.category,
        summary,
        count: candCount - baseCount,
        ...(meta.newDetail ? { detail: meta.newDetail } : {}),
      });
    }
    if (baseCount > candCount) {
      buckets.resolvedProblems.push({
        screen: meta.screen,
        size: meta.size,
        category: meta.category,
        summary,
        count: baseCount - candCount,
        ...(meta.resolvedDetail ? { detail: meta.resolvedDetail } : {}),
      });
    }
  }
}

function compareOverflow(baseEntry, candEntry, buckets) {
  const { screen, size } = baseEntry;
  const baseOver = Math.max(0, baseEntry.overflowX);
  const candOver = Math.max(0, candEntry.overflowX);

  if (baseOver === 0 && candOver > 0) {
    buckets.newProblems.push({ screen, size, category: "overflowX", summary: `horizontal overflow (+${candOver}px)`, count: 1 });
  } else if (baseOver > 0 && candOver === 0) {
    buckets.resolvedProblems.push({ screen, size, category: "overflowX", summary: `horizontal overflow (was +${baseOver}px)`, count: 1 });
  } else if (baseOver > 0 && candOver > baseOver) {
    buckets.newProblems.push({
      screen,
      size,
      category: "overflowX",
      summary: `horizontal overflow worsened (+${baseOver}px -> +${candOver}px)`,
      count: 1,
    });
  } else if (baseOver > 0 && candOver > 0) {
    buckets.existingProblems.push({
      screen,
      size,
      category: "overflowX",
      summary: `horizontal overflow (+${candOver}px)`,
      count: 1,
      ...(candOver < baseOver ? { detail: `reduced (+${baseOver}px -> +${candOver}px)` } : {}),
    });
  }
}

function sortFinding(a, b) {
  return (
    a.screen.localeCompare(b.screen) ||
    a.size.localeCompare(b.size) ||
    a.category.localeCompare(b.category) ||
    a.summary.localeCompare(b.summary)
  );
}

function sortIssue(a, b) {
  return (
    (a.side ?? "").localeCompare(b.side ?? "") ||
    a.code.localeCompare(b.code) ||
    (a.screen ?? "").localeCompare(b.screen ?? "") ||
    (a.size ?? "").localeCompare(b.size ?? "") ||
    (a.index ?? -1) - (b.index ?? -1)
  );
}

function sumCounts(list) {
  return list.reduce((sum, item) => sum + item.count, 0);
}

export function compareReports(baseData, candidateData) {
  const baseParsed = parseReport(baseData, "base");
  const candParsed = parseReport(candidateData, "candidate");
  const inconclusive = [...baseParsed.issues, ...candParsed.issues];
  const buckets = { newProblems: [], resolvedProblems: [], existingProblems: [] };
  let matchedEntries = 0;

  for (const [key, baseEntry] of baseParsed.map) {
    const candEntry = candParsed.map.get(key);
    if (!candEntry) {
      inconclusive.push({
        code: "MISSING_IN_CANDIDATE",
        side: "candidate",
        screen: baseEntry.screen,
        size: baseEntry.size,
        message: `candidate is missing entry ${baseEntry.screen} @ ${baseEntry.size}`,
      });
      continue;
    }

    matchedEntries += 1;
    compareOverflow(baseEntry, candEntry, buckets);

    const { screen, size } = baseEntry;
    diffCounts(
      countNormalized(baseEntry.clipped, (item) => normalizeDom("clipped", item), false),
      countNormalized(candEntry.clipped, (item) => normalizeDom("clipped", item), false),
      {
        screen,
        size,
        category: "clipped",
        newDetail: candEntry.overflowX <= 0 ? "internal clipping with normal page width (overflowX <= 0)" : undefined,
        resolvedDetail: baseEntry.overflowX <= 0 ? "internal clipping with normal page width (overflowX <= 0)" : undefined,
      },
      buckets,
    );

    for (const category of ["overlapped", "covered"]) {
      diffCounts(
        countNormalized(baseEntry[category], (item) => normalizeDom(category, item), false),
        countNormalized(candEntry[category], (item) => normalizeDom(category, item), false),
        { screen, size, category },
        buckets,
      );
    }

    diffCounts(
      countNormalized(baseEntry.errors, normalizeError, true),
      countNormalized(candEntry.errors, normalizeError, true),
      { screen, size, category: "errors" },
      buckets,
    );
  }

  for (const [key, candEntry] of candParsed.map) {
    if (!baseParsed.map.has(key)) {
      inconclusive.push({
        code: "MISSING_IN_BASE",
        side: "base",
        screen: candEntry.screen,
        size: candEntry.size,
        message: `base is missing entry ${candEntry.screen} @ ${candEntry.size}`,
      });
    }
  }

  inconclusive.sort(sortIssue);
  buckets.newProblems.sort(sortFinding);
  buckets.resolvedProblems.sort(sortFinding);
  buckets.existingProblems.sort(sortFinding);

  const status =
    inconclusive.length > 0
      ? "inconclusive"
      : buckets.newProblems.length > 0
        ? "regression"
        : "ok";
  const exitCode =
    status === "inconclusive"
      ? EXIT_CODES.INCONCLUSIVE
      : status === "regression"
        ? EXIT_CODES.REGRESSION
        : EXIT_CODES.OK;

  return {
    status,
    exitCode,
    summary: {
      baseEntries: baseParsed.entryCount,
      candidateEntries: candParsed.entryCount,
      matchedEntries,
      newCount: sumCounts(buckets.newProblems),
      resolvedCount: sumCounts(buckets.resolvedProblems),
      existingCount: sumCounts(buckets.existingProblems),
      inconclusiveCount: inconclusive.length,
    },
    inconclusive,
    newProblems: buckets.newProblems,
    resolvedProblems: buckets.resolvedProblems,
    existingProblems: buckets.existingProblems,
  };
}

function readReportFile(filePath, side) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    return { ok: false, issue: { code: "FILE_READ_ERROR", side, message: `unable to read ${side} report (${err.code ?? "IO_ERROR"})` } };
  }
  if (!stat.isFile()) {
    return { ok: false, issue: { code: "FILE_READ_ERROR", side, message: `${side} report path is not a regular file` } };
  }
  if (stat.size > MAX_REPORT_BYTES) {
    return { ok: false, issue: { code: "FILE_TOO_LARGE", side, message: `${side} report exceeds ${MAX_REPORT_BYTES} bytes limit` } };
  }
  try {
    return { ok: true, data: JSON.parse(fs.readFileSync(filePath, "utf8")) };
  } catch (err) {
    const isSyntax = err instanceof SyntaxError;
    return {
      ok: false,
      issue: {
        code: isSyntax ? "INVALID_JSON" : "FILE_READ_ERROR",
        side,
        message: isSyntax ? `${side} report is not valid JSON` : `unable to read ${side} report (${err.code ?? "IO_ERROR"})`,
      },
    };
  }
}

export function compareReportFiles(basePath, candidatePath) {
  const baseRead = readReportFile(basePath, "base");
  const candRead = readReportFile(candidatePath, "candidate");
  if (!baseRead.ok || !candRead.ok) {
    const inconclusive = [baseRead.issue, candRead.issue].filter(Boolean);
    return {
      status: "inconclusive",
      exitCode: EXIT_CODES.INCONCLUSIVE,
      summary: {
        baseEntries: 0,
        candidateEntries: 0,
        matchedEntries: 0,
        newCount: 0,
        resolvedCount: 0,
        existingCount: 0,
        inconclusiveCount: inconclusive.length,
      },
      inconclusive,
      newProblems: [],
      resolvedProblems: [],
      existingProblems: [],
    };
  }
  return compareReports(baseRead.data, candRead.data);
}

function formatFinding(item) {
  const qty = item.count > 1 ? ` (x${item.count})` : "";
  const detail = item.detail ? ` [${item.detail}]` : "";
  return `- ${item.screen} @ ${item.size}: ${item.summary}${qty}${detail}`;
}

export function formatTextReport(result) {
  const labels = { ok: "NO REGRESSION", regression: "REGRESSION", inconclusive: "INCONCLUSIVE" };
  const { summary } = result;
  const lines = [
    `Status: ${labels[result.status]} (exit ${result.exitCode})`,
    `Entries: matched ${summary.matchedEntries} (base=${summary.baseEntries}, candidate=${summary.candidateEntries})`,
    `Findings: new=${summary.newCount}, resolved=${summary.resolvedCount}, existing=${summary.existingCount}, inconclusive=${summary.inconclusiveCount}`,
  ];

  if (result.inconclusive.length > 0) {
    lines.push("", "Inconclusive reasons:");
    for (const issue of result.inconclusive) {
      lines.push(`- [${issue.code}] ${issue.message}`);
    }
  }
  if (result.newProblems.length > 0) {
    lines.push("", "New problems:");
    for (const item of result.newProblems) lines.push(formatFinding(item));
  }
  if (result.resolvedProblems.length > 0) {
    lines.push("", "Resolved problems:");
    for (const item of result.resolvedProblems) lines.push(formatFinding(item));
  }
  if (result.existingProblems.length > 0) {
    lines.push("", "Pre-existing problems:");
    const grouped = new Map();
    for (const item of result.existingProblems) {
      const qty = item.count > 1 ? ` (x${item.count})` : "";
      const detail = item.detail ? ` [${item.detail}]` : "";
      const loc = `${item.screen} @ ${item.size}${qty}${detail}`;
      const list = grouped.get(item.summary);
      if (list) list.push(loc);
      else grouped.set(item.summary, [loc]);
    }
    for (const [summaryText, locs] of grouped) {
      lines.push(
        locs.length <= 4
          ? `- ${summaryText}: ${locs.join(", ")}`
          : `- ${summaryText}: ${locs.length} screen/viewport combinations`,
      );
    }
  }

  return `${lines.join("\n")}\n`;
}

const USAGE = [
  "Usage: node scripts/compare-ui-reports.mjs <base-report.json> <candidate-report.json> [--json]",
  "",
  "Exit codes:",
  "  0  No regression (comparison complete, zero new or worsened problems)",
  "  1  Regression detected (one or more new or worsened problems)",
  "  2  Inconclusive (invalid args, unreadable/invalid JSON, schema error, duplicate or missing screen/size)",
  "",
].join("\n");

export function runCli(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    return { exitCode: EXIT_CODES.OK, stdout: USAGE, stderr: "" };
  }

  let jsonMode = false;
  const files = [];
  for (const arg of argv) {
    if (arg === "--json") {
      jsonMode = true;
    } else if (arg.startsWith("-")) {
      return { exitCode: EXIT_CODES.INCONCLUSIVE, stdout: "", stderr: `Unknown option.\n${USAGE}` };
    } else {
      files.push(arg);
    }
  }
  if (files.length !== 2) {
    return { exitCode: EXIT_CODES.INCONCLUSIVE, stdout: "", stderr: `Expected two report paths.\n${USAGE}` };
  }

  const result = compareReportFiles(files[0], files[1]);
  const stdout = jsonMode ? `${JSON.stringify(result, null, 2)}\n` : formatTextReport(result);
  return { exitCode: result.exitCode, stdout, stderr: "" };
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectExecution()) {
  const { exitCode, stdout, stderr } = runCli(process.argv.slice(2));
  if (stdout) process.stdout.write(stdout);
  if (stderr) process.stderr.write(stderr);
  process.exitCode = exitCode;
}
