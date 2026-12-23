#!/usr/bin/env node
/**
 * Pre-flight release check for powerMouse's server-side remote worker.
 *
 * Enforces the V8-free js2wasm cutover contract:
 * 1. Local target binary must not link libnode or libv8 (`ldd` assertion).
 * 2. With `--edge`, inspects the live `edge` host:
 *    - Default mode (informational stopgap-aware): exits 0 if `edge` is either
 *      cleanly on the expected V8 stopgap (`STOMP_RW_ENGINE=v8` + `libnode` +
 *      `/health` `c11-v8` + journal `engine=v8`) or cleanly on V8-free js2wasm
 *      (no `STOMP_RW_ENGINE=v8` + V8-free binary + `/health` `c11-js2wasm` +
 *      journal `engine=js2wasm`). Exits 1 on any regression or inconsistent state.
 *    - Strict cutover mode (`--expect-js2wasm`): exits 1 on any V8 finding
 *      (`STOMP_RW_ENGINE=v8`, `libnode`/`libv8`, `/health` != `c11-js2wasm`,
 *      journal != `js2wasm`).
 *
 * Usage:
 *   node scripts/check-remote-worker-preflight.mjs [--binary <path>] [--edge] [--expect-js2wasm] [--host edge]
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
let binaryPath = 'native/stomp-remote-worker/stomp-remote-worker';
let checkEdge = false;
let expectJs2wasm = false;
let edgeHost = 'edge';

for (let i = 0; i < args.length; i += 1) {
	const arg = args[i];
	if (arg === '--binary' && args[i + 1]) {
		binaryPath = args[++i];
	} else if (arg === '--edge') {
		checkEdge = true;
	} else if (arg === '--expect-js2wasm') {
		expectJs2wasm = true;
	} else if (arg === '--host' && args[i + 1]) {
		edgeHost = args[++i];
	} else if (arg === '--help' || arg === '-h') {
		console.log(
			'Usage: node scripts/check-remote-worker-preflight.mjs [--binary <path>] [--edge] [--expect-js2wasm] [--host <host>]',
		);
		process.exit(0);
	}
}

const regressions = [];
const cutoverFindings = [];
const V8_LIB_RE = /\b(libnode|libv8)\b/i;

function sha256File(filePath) {
	return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function run(cmd, cmdArgs) {
	return execFileSync(cmd, cmdArgs, {
		encoding: 'utf8',
		stdio: ['ignore', 'pipe', 'pipe'],
	});
}

function parseLddV8(lddText) {
	return lddText
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter((l) => V8_LIB_RE.test(l));
}

// 1. Local binary ldd assertion (always strict: local default target must be V8-free)
const absBin = resolve(binaryPath);
if (!existsSync(absBin)) {
	regressions.push(`local binary missing: ${absBin}`);
} else {
	const size = statSync(absBin).size;
	const hash = sha256File(absBin);
	let lddOut = '';
	try {
		lddOut = run('ldd', [absBin]);
	} catch (err) {
		regressions.push(
			`local binary ldd failed for ${absBin}: ${err?.message || err}`,
		);
	}
	const v8Lines = lddOut ? parseLddV8(lddOut) : [];
	const v8Free = Boolean(lddOut) && v8Lines.length === 0;
	if (v8Lines.length > 0) {
		regressions.push(
			`local ${binaryPath}: links V8/Node shared library (${v8Lines.join('; ')})`,
		);
	}
	console.log(
		`[local] ${binaryPath} size=${size} sha256=${hash} ldd_v8_free=${v8Free}`,
	);
}

// 2. Optional live edge checks
if (checkEdge) {
	let unitPinsV8 = null;
	let edgeV8Libs = null;
	let healthEngine = null;
	let journalEngine = null;

	try {
		const unitText = run('ssh', [
			edgeHost,
			'systemctl cat stomp-remote-worker.service',
		]);
		const envV8Lines = unitText
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter((l) => /STOMP_RW_ENGINE\s*=\s*v8\b/i.test(l));
		unitPinsV8 = envV8Lines.length > 0;
		if (unitPinsV8) {
			cutoverFindings.push(
				`${edgeHost} unit pins V8 engine: ${envV8Lines.join('; ')}`,
			);
		}
		console.log(`[edge] unit STOMP_RW_ENGINE=v8 present=${unitPinsV8}`);
	} catch (err) {
		regressions.push(
			`${edgeHost} systemctl cat failed: ${err?.message || err}`,
		);
	}

	try {
		const edgeBinInfo = run('ssh', [
			edgeHost,
			'sha256sum /opt/stomp-remote-worker/stomp-remote-worker && ldd /opt/stomp-remote-worker/stomp-remote-worker',
		]);
		const [shaLine, ...lddRest] = edgeBinInfo.split(/\r?\n/);
		const edgeSha = (shaLine || '').trim().split(/\s+/)[0] || 'unknown';
		edgeV8Libs = parseLddV8(lddRest.join('\n'));
		const edgeV8Free = edgeV8Libs.length === 0;
		if (!edgeV8Free) {
			cutoverFindings.push(
				`${edgeHost}:/opt/stomp-remote-worker/stomp-remote-worker: links V8/Node shared library (${edgeV8Libs.join('; ')})`,
			);
		}
		console.log(
			`[edge] active binary sha256=${edgeSha} ldd_v8_free=${edgeV8Free}`,
		);
	} catch (err) {
		regressions.push(
			`${edgeHost} active binary ldd/sha256 failed: ${err?.message || err}`,
		);
	}

	try {
		const healthRaw = run('ssh', [
			edgeHost,
			'curl -sf http://127.0.0.1:8091/health',
		]).trim();
		const health = JSON.parse(healthRaw);
		healthEngine = String(health.engine || '');
		console.log(
			`[edge] /health engine=${healthEngine} sessions=${health.sessions} rssMb=${health.rssMb} uptimeSec=${health.uptimeSec}`,
		);
		if (healthEngine !== 'c11-js2wasm' && healthEngine !== 'c11-v8') {
			regressions.push(
				`${edgeHost} /health engine is "${healthEngine}" (expected "c11-js2wasm" or stopgap "c11-v8")`,
			);
		} else if (healthEngine !== 'c11-js2wasm') {
			cutoverFindings.push(
				`${edgeHost} /health engine is "${healthEngine}" (expected "c11-js2wasm" for V8-free cutover)`,
			);
		}
	} catch (err) {
		regressions.push(
			`${edgeHost} /health probe failed: ${err?.message || err}`,
		);
	}

	try {
		const journalOut = run('ssh', [
			edgeHost,
			'journalctl -u stomp-remote-worker.service -n 50 --no-pager',
		]);
		const listenLines = journalOut
			.split(/\r?\n/)
			.filter((l) => /listening on .*\(engine=/.test(l));
		const lastListen = listenLines.at(-1) || '';
		const match = lastListen.match(/\(engine=([^)]+)\)/);
		journalEngine = match ? match[1] : 'unknown';
		console.log(`[edge] journal latest engine=${journalEngine}`);
		if (journalEngine !== 'js2wasm' && journalEngine !== 'v8') {
			regressions.push(
				`${edgeHost} journal engine is "${journalEngine}" (expected "js2wasm" or stopgap "v8")`,
			);
		} else if (journalEngine !== 'js2wasm') {
			cutoverFindings.push(
				`${edgeHost} journal engine is "${journalEngine}" (expected "js2wasm" for V8-free cutover)`,
			);
		}
	} catch (err) {
		regressions.push(
			`${edgeHost} journal check failed: ${err?.message || err}`,
		);
	}

	// Consistency check: catch mixed/regressed states even in stopgap-aware mode.
	if (
		unitPinsV8 !== null &&
		edgeV8Libs !== null &&
		healthEngine !== null &&
		journalEngine !== null
	) {
		const isCleanV8Stopgap =
			unitPinsV8 &&
			edgeV8Libs.length > 0 &&
			healthEngine === 'c11-v8' &&
			journalEngine === 'v8';
		const isCleanJs2wasm =
			!unitPinsV8 &&
			edgeV8Libs.length === 0 &&
			healthEngine === 'c11-js2wasm' &&
			journalEngine === 'js2wasm';
		if (!isCleanV8Stopgap && !isCleanJs2wasm) {
			regressions.push(
				`${edgeHost} inconsistent engine state: unitPinsV8=${unitPinsV8}, lddV8Libs=${edgeV8Libs.length}, health=${healthEngine}, journal=${journalEngine}`,
			);
		} else if (isCleanV8Stopgap && !expectJs2wasm) {
			console.log(
				`\n[edge] INFO: V8 stopgap is consistently active (${cutoverFindings.length} cutover findings; pass --expect-js2wasm to enforce V8-free cutover).`,
			);
		}
	}
}

if (regressions.length > 0) {
	console.error('\nPRE-FLIGHT REGRESSIONS (blocking):');
	for (const r of regressions) {
		console.error(`  - ${r}`);
	}
	process.exit(1);
}

if (expectJs2wasm && cutoverFindings.length > 0) {
	console.error('\nPRE-FLIGHT CUTOVER FINDINGS (--expect-js2wasm blocking):');
	for (const f of cutoverFindings) {
		console.error(`  - ${f}`);
	}
	process.exit(1);
}

console.log('\nPRE-FLIGHT PASS.');
