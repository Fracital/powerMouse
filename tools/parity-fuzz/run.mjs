#!/usr/bin/env node
// Differential fuzzer runner: evaluates each generated expression in real Node
// and in js2wasm (single expression per invocation), normalizes outputs,
// classifies differences, deduplicates findings, and saves failing corpus cases.

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { generateCases } from "./generate.mjs";

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const RELEASE_BIN = path.join(REPO_ROOT, "rust/js2wasm_cli/target/release/js2wasm");
const DEBUG_BIN = path.join(REPO_ROOT, "rust/js2wasm_cli/target/debug/js2wasm");
const CORPUS_DIR = path.join(REPO_ROOT, "tools/parity-fuzz/corpus");
const POLYFILL_FILES = [
  "native/stomp-remote-worker/rw_polyfills.js",
  "native/stomp-remote-worker/rw_bootstrap.js",
];

function loadPolyfillIndex() {
  const index = new Map(); // symbol -> Set<file>
  for (const rel of POLYFILL_FILES) {
    const abs = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const src = fs.readFileSync(abs, "utf8");
    const addSym = (sym) => {
      if (!index.has(sym)) index.set(sym, new Set());
      index.get(sym).add(rel);
    };
    for (const m of src.matchAll(/\b(?:g|globalThis|window|self)\.([A-Za-z0-9_$]+(?:\.prototype\.[A-Za-z0-9_$]+)?)\s*=/g)) {
      addSym(m[1]);
    }
    for (const m of src.matchAll(/\b(Array|String|Object|Number|Math|Date|RegExp|Map|Set|Promise|Symbol|JSON|Uint8Array|Int8Array|Int16Array|Uint16Array|Int32Array|Uint32Array|Float32Array|Float64Array|Uint8ClampedArray|Function)\.prototype\.([A-Za-z0-9_$]+)\s*=/g)) {
      addSym(`${m[1]}.prototype.${m[2]}`);
    }
    for (const m of src.matchAll(/\b(Array|String|Object|Number|Math|Date|RegExp|Map|Set|Promise|Symbol|JSON)\.([A-Za-z0-9_$]+)\s*=/g)) {
      addSym(`${m[1]}.${m[2]}`);
    }
  }
  return index;
}

function classifyOwnership(surface, polyfillIndex) {
  if (polyfillIndex.has(surface)) {
    return {
      ownership: "PRESENT-IN-POLYFILL",
      polyfillSources: Array.from(polyfillIndex.get(surface)),
    };
  }
  const base = surface.split(".")[0];
  if (polyfillIndex.has(base)) {
    return {
      ownership: "PRESENT-IN-POLYFILL",
      polyfillSources: Array.from(polyfillIndex.get(base)),
    };
  }
  return { ownership: "ENGINE-GAP", polyfillSources: [] };
}

function readLoadAvg() {
  try {
    return fs.readFileSync("/proc/loadavg", "utf8").trim();
  } catch {
    return "unavailable";
  }
}

async function runProcess(bin, args, timeoutMs = 8000) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      env: { ...process.env, NO_COLOR: "1" },
    });
    return { ok: true, code: 0, stdout: stdout ?? "", stderr: stderr ?? "", timedOut: false };
  } catch (err) {
    return {
      ok: false,
      code: typeof err.code === "number" ? err.code : 1,
      signal: err.signal || null,
      stdout: err.stdout ?? "",
      stderr: err.stderr ?? "",
      timedOut: Boolean(err.killed && err.signal === "SIGTERM"),
    };
  }
}

async function probeEngine() {
  const results = {};
  if (fs.existsSync(RELEASE_BIN)) {
    const stat = fs.statSync(RELEASE_BIN);
    const r = await runProcess(RELEASE_BIN, ["-p", "1+1"], 10000);
    results.release = {
      path: RELEASE_BIN,
      mtime: stat.mtime.toISOString(),
      ok: r.ok && r.stdout.trim() === "2",
      stdout: r.stdout.trim(),
      stderr: r.stderr.trim(),
      code: r.code,
    };
    if (results.release.ok) {
      return { bin: RELEASE_BIN, label: "release", mtime: stat.mtime.toISOString(), probe: results };
    }
  }
  if (fs.existsSync(DEBUG_BIN)) {
    const stat = fs.statSync(DEBUG_BIN);
    const d = await runProcess(DEBUG_BIN, ["-p", "1+1"], 10000);
    results.debug = {
      path: DEBUG_BIN,
      mtime: stat.mtime.toISOString(),
      ok: d.ok && d.stdout.trim() === "2",
      stdout: d.stdout.trim(),
      stderr: d.stderr.trim(),
      code: d.code,
    };
    if (results.debug.ok) {
      return { bin: DEBUG_BIN, label: "debug", mtime: stat.mtime.toISOString(), probe: results };
    }
  }
  throw new Error("Neither release nor debug js2wasm binary passed probe 1+1: " + JSON.stringify(results));
}

function extractErrorType(stderr, stdout, timedOut, signal) {
  if (timedOut) return "TIMEOUT";
  if (signal) return `SIGNAL:${signal}`;
  const combined = `${stderr}\n${stdout}`;
  // Standard JS error names (Node and js2wasm)
  const stdMatch = combined.match(
    /(?:Uncaught\s+)?(AggregateError|TypeError|RangeError|SyntaxError|ReferenceError|URIError|EvalError|DOMException|DataCloneError|RuntimeError|Error)(?::|\s|$)/
  );
  if (stdMatch) return stdMatch[1];
  // Panic or wasm trap
  if (/panicked at/i.test(combined)) return "RustPanic";
  if (/wasm trap/i.test(combined)) return "WasmTrap";
  return "UnknownError";
}

function parseValue(rawOut) {
  const s = rawOut.replace(/\r\n/g, "\n").trimEnd();
  if (s === "undefined") return { type: "undefined", raw: s };
  if (s === "null") return { type: "null", raw: s };
  if (s === "true" || s === "false") return { type: "boolean", raw: s };
  if (s === "NaN") return { type: "number", num: NaN, raw: s };
  if (s === "Infinity") return { type: "number", num: Infinity, raw: s };
  if (s === "-Infinity") return { type: "number", num: -Infinity, raw: s };
  if (s === "-0") return { type: "number", num: -0, raw: s };
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isNaN(n)) return { type: "number", num: n, raw: s };
  }
  if (/^-?\d+n$/.test(s)) return { type: "bigint", raw: s };
  if (/^Symbol\(.*\)$/.test(s)) return { type: "symbol", raw: s };
  // Normalize whitespace inside printed arrays/objects for inspect noise
  const norm = s.replace(/\s+/g, " ").trim();
  return { type: "other", raw: s, norm };
}

function compareRuns(nodeRes, engRes) {
  const nodeThrew = !nodeRes.ok;
  const engThrew = !engRes.ok;

  if (nodeThrew && engThrew) {
    const nErr = extractErrorType(nodeRes.stderr, nodeRes.stdout, nodeRes.timedOut, nodeRes.signal);
    const eErr = extractErrorType(engRes.stderr, engRes.stdout, engRes.timedOut, engRes.signal);
    if (nErr === eErr) {
      return { status: "MATCH", diffClass: null, nodeSummary: nErr, engSummary: eErr };
    }
    return { status: "DIFF", diffClass: "WRONG ERROR TYPE", nodeSummary: nErr, engSummary: eErr };
  }

  if (nodeThrew && !engThrew) {
    const nErr = extractErrorType(nodeRes.stderr, nodeRes.stdout, nodeRes.timedOut, nodeRes.signal);
    const eVal = parseValue(engRes.stdout);
    return {
      status: "DIFF",
      diffClass: "MISSING THROW",
      nodeSummary: nErr,
      engSummary: eVal.raw === "" ? '""' : eVal.raw.slice(0, 120),
    };
  }

  if (!nodeThrew && engThrew) {
    const nVal = parseValue(nodeRes.stdout);
    const eErr = extractErrorType(engRes.stderr, engRes.stdout, engRes.timedOut, engRes.signal);
    const firstErrLine = (engRes.stderr || engRes.stdout).trim().split("\n")[0] || eErr;
    return {
      status: "DIFF",
      diffClass: "OTHER",
      nodeSummary: nVal.raw === "" ? '""' : nVal.raw.slice(0, 120),
      engSummary: `${eErr} (${firstErrLine.slice(0, 100)})`,
    };
  }

  // Both exited 0
  const nVal = parseValue(nodeRes.stdout);
  const eVal = parseValue(engRes.stdout);

  // SILENT UNDEFINED: Node returns a defined value, engine returns undefined
  if (nVal.type !== "undefined" && eVal.type === "undefined") {
    return {
      status: "DIFF",
      diffClass: "SILENT UNDEFINED",
      nodeSummary: nVal.raw === "" ? '""' : nVal.raw.slice(0, 120),
      engSummary: "undefined",
    };
  }

  // Both numbers: compare with Object.is to handle -0, NaN, and float formatting
  if (nVal.type === "number" && eVal.type === "number") {
    if (Object.is(nVal.num, eVal.num)) {
      return { status: "MATCH", diffClass: null, nodeSummary: nVal.raw, engSummary: eVal.raw };
    }
    return { status: "DIFF", diffClass: "WRONG VALUE", nodeSummary: nVal.raw, engSummary: eVal.raw };
  }

  // Same primitive/other type
  if (nVal.type === eVal.type) {
    const eq = nVal.type === "other" ? nVal.norm === eVal.norm : nVal.raw === eVal.raw;
    if (eq) {
      return { status: "MATCH", diffClass: null, nodeSummary: nVal.raw, engSummary: eVal.raw };
    }
  }

  return {
    status: "DIFF",
    diffClass: "WRONG VALUE",
    nodeSummary: nVal.raw === "" ? '""' : nVal.raw.slice(0, 120),
    engSummary: eVal.raw === "" ? '""' : eVal.raw.slice(0, 120),
  };
}

async function evalCase(c, engineBin, tmpDir) {
  if (c.mode === "script") {
    const file = path.join(tmpDir, `case_${c.id}.js`);
    fs.writeFileSync(file, c.expr + "\n");
    try {
      const nodeRes = await runProcess("node", [file], 8000);
      const engRes = await runProcess(engineBin, [file], 8000);
      return { c, nodeRes, engRes, cmp: compareRuns(nodeRes, engRes) };
    } finally {
      try { fs.unlinkSync(file); } catch {}
    }
  } else {
    // Wrap expressions starting with "-" so neither CLI treats them as flags
    const exprArg = c.expr.startsWith("-") ? `(${c.expr})` : c.expr;
    const nodeRes = await runProcess("node", ["-p", exprArg], 8000);
    const engRes = await runProcess(engineBin, ["-p", exprArg], 8000);
    return { c, nodeRes, engRes, cmp: compareRuns(nodeRes, engRes) };
  }
}

function severityFor(diffClass) {
  switch (diffClass) {
    case "SILENT UNDEFINED": return "CRITICAL";
    case "MISSING THROW": return "HIGH";
    case "WRONG ERROR TYPE": return "MEDIUM";
    case "WRONG VALUE": return "MEDIUM";
    case "OTHER": return "HIGH";
    default: return "LOW";
  }
}

function isMultiArgCall(expr) {
  // Heuristic: top-level call with 3+ comma-separated arguments (2+ commas inside parens)
  const m = expr.match(/[A-Za-z0-9_$.]+\(([^()]*)\)/);
  if (!m) return false;
  const parts = m[1].split(",").filter((s) => s.trim().length > 0);
  return parts.length >= 3;
}

function blocksRealSite(category, surface, diffClass) {
  if (category === "Async" || category === "Generator") return "YES (breaks modern async/generator bundles)";
  if (diffClass === "SILENT UNDEFINED") {
    if (["escape", "unescape"].includes(surface)) return "LOW (legacy Annex B)";
    return "YES (silent wrong branch in real bundles)";
  }
  if (["Promise", "JSON", "TypedArray", "Array.prototype", "String.prototype", "Object", "RegExp", "Map/Set", "Symbol", "Function", "Language"].includes(category)) {
    return "YES";
  }
  if (category === "Globals" && ["URL", "URLSearchParams", "TextEncoder", "TextDecoder", "AbortController", "structuredClone", "parseInt", "parseFloat", "encodeURIComponent", "decodeURIComponent", "globalThis"].includes(surface)) {
    return "YES";
  }
  if (category === "Date" || category === "Number" || category === "Math") {
    return diffClass === "MISSING THROW" ? "PARTIAL (error-handling edge case)" : "YES";
  }
  return "PARTIAL";
}

async function main() {
  const args = process.argv.slice(2);
  let max = 750;
  let seed = 42;
  let concurrency = 2;
  let outJson = path.join(CORPUS_DIR, "results.json");

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--max" && args[i + 1]) max = Math.min(4000, Number(args[++i]));
    if (args[i] === "--seed" && args[i + 1]) seed = Number(args[++i]);
    if (args[i] === "--concurrency" && args[i + 1]) concurrency = Math.min(2, Math.max(1, Number(args[++i])));
    if (args[i] === "--out" && args[i + 1]) outJson = args[++i];
  }

  const loadBefore = readLoadAvg();
  const startTime = Date.now();
  const polyfillIndex = loadPolyfillIndex();
  const engine = await probeEngine();
  const cases = generateCases({ max, seed });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "parity-fuzz-"));
  const results = new Array(cases.length);
  let nextIdx = 0;
  let completed = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= cases.length) break;
      results[idx] = await evalCase(cases[idx], engine.bin, tmpDir);
      completed++;
      if (completed % 100 === 0 || completed === cases.length) {
        const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
        process.stderr.write(`[parity-fuzz] ${completed}/${cases.length} evaluated (${elapsed}s)\n`);
      }
    }
  }

  const workers = [];
  for (let w = 0; w < concurrency; w++) workers.push(worker());
  await Promise.all(workers);

  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}

  const loadAfter = readLoadAvg();
  const elapsedSec = Number(((Date.now() - startTime) / 1000).toFixed(2));

  // Aggregate counts
  const counts = {
    generated: cases.length,
    evaluated: results.length,
    MATCH: 0,
    "SILENT UNDEFINED": 0,
    "MISSING THROW": 0,
    "WRONG ERROR TYPE": 0,
    "WRONG VALUE": 0,
    OTHER: 0,
  };

  // Deduplicate findings by (surface, diffClass, normalized shape)
  // Group identical surface + diffClass + engine failure signature so 40 arg combos collapse to 1 finding
  const dedup = new Map();
  const rawFailures = [];

  for (const r of results) {
    if (r.cmp.status === "MATCH") {
      counts.MATCH++;
      continue;
    }
    counts[r.cmp.diffClass]++;
    rawFailures.push({
      id: r.c.id,
      category: r.c.category,
      surface: r.c.surface,
      shape: r.c.shape,
      expr: r.c.expr,
      mode: r.c.mode,
      diffClass: r.cmp.diffClass,
      nodeSummary: r.cmp.nodeSummary,
      engSummary: r.cmp.engSummary,
    });

    // Dedup key: surface + diffClass + (if SILENT UNDEFINED or MISSING THROW, collapse across all arg shapes;
    // for WRONG ERROR TYPE, include node/eng error pair; for WRONG VALUE / OTHER, group by surface + diffClass + engSummary pattern)
    let key;
    if (r.cmp.diffClass === "SILENT UNDEFINED") {
      key = `${r.c.surface}||${r.cmp.diffClass}`;
    } else if (r.cmp.diffClass === "MISSING THROW") {
      key = `${r.c.surface}||${r.cmp.diffClass}||${r.cmp.nodeSummary}`;
    } else if (r.cmp.diffClass === "WRONG ERROR TYPE") {
      key = `${r.c.surface}||${r.cmp.diffClass}||${r.cmp.nodeSummary}->${r.cmp.engSummary}`;
    } else if (r.cmp.diffClass === "OTHER") {
      const errTag = r.cmp.engSummary.split(" ")[0];
      key = `${r.c.surface}||${r.cmp.diffClass}||${errTag}`;
    } else {
      // WRONG VALUE: group by surface + shape category (e.g. NaN / wrong numeric / empty object)
      const valTag = r.cmp.engSummary === "NaN" ? "NaN" : r.cmp.engSummary === "{}" ? "{}" : r.c.shape;
      key = `${r.c.surface}||${r.cmp.diffClass}||${valTag}`;
    }

    if (!dedup.has(key)) {
      const own = classifyOwnership(r.c.surface, polyfillIndex);
      dedup.set(key, {
        key,
        category: r.c.category,
        surface: r.c.surface,
        shape: r.c.shape,
        expr: r.c.expr,
        mode: r.c.mode,
        diffClass: r.cmp.diffClass,
        severity: severityFor(r.cmp.diffClass),
        ownership: own.ownership,
        polyfillSources: own.polyfillSources,
        blocksRealSite: blocksRealSite(r.c.category, r.c.surface, r.cmp.diffClass),
        multiArgHostCall: isMultiArgCall(r.c.expr),
        nodeSummary: r.cmp.nodeSummary,
        engSummary: r.cmp.engSummary,
        hits: 1,
        examples: [r.c.expr],
      });
    } else {
      const entry = dedup.get(key);
      entry.hits++;
      if (isMultiArgCall(r.c.expr)) entry.multiArgHostCall = true;
      if (entry.examples.length < 5) entry.examples.push(r.c.expr);
    }
  }

  const findings = Array.from(dedup.values()).sort((a, b) => {
    const order = { "SILENT UNDEFINED": 0, "MISSING THROW": 1, "OTHER": 2, "WRONG ERROR TYPE": 3, "WRONG VALUE": 4 };
    if (order[a.diffClass] !== order[b.diffClass]) return order[a.diffClass] - order[b.diffClass];
    if (b.hits !== a.hits) return b.hits - a.hits;
    return a.surface.localeCompare(b.surface);
  });

  // Save corpus
  fs.mkdirSync(CORPUS_DIR, { recursive: true });
  const summary = {
    timestamp: new Date().toISOString(),
    nodeVersion: process.version,
    engine,
    method: "execFile -p <expr> for sync expressions (wrapping leading '-' in parens); temp file for async/microtask scripts",
    config: { max, seed, concurrency },
    loadBefore,
    loadAfter,
    elapsedSec,
    counts,
    uniqueFindingsCount: findings.length,
    findings,
    rawFailuresCount: rawFailures.length,
  };

  fs.writeFileSync(outJson, JSON.stringify(summary, null, 2) + "\n");
  fs.writeFileSync(path.join(CORPUS_DIR, "failures.json"), JSON.stringify(rawFailures, null, 2) + "\n");

  console.log(JSON.stringify({
    engine: engine.label,
    loadBefore,
    loadAfter,
    elapsedSec,
    counts,
    uniqueFindingsCount: findings.length,
    outJson,
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
