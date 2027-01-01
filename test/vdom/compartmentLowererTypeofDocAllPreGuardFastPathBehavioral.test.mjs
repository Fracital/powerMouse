import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadLowerer(sourceOverride) {
	const dir = path.join(process.cwd(), 'src/realm');
	const source =
		sourceOverride ??
		fs.readFileSync(path.join(dir, 'compartmentLowerer.ts'), 'utf8');
	const res = await esbuild.build({
		stdin: {
			contents: source,
			resolveDir: dir,
			loader: 'ts',
			sourcefile: 'compartmentLowerer.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(res.outputFiles[0].text).toString('base64')}`
	);
}

function pct(values, p) {
	const s = [...values].sort((a, b) => a - b);
	return s[Math.min(s.length - 1, Math.floor(s.length * p))];
}

test('rewriteTypeofDocumentAll pre-guard skips tokenization on non-matching bundles with exact parity', async () => {
	const newSrc = fs.readFileSync(
		path.join(process.cwd(), 'src/realm/compartmentLowerer.ts'),
		'utf8',
	);
	assert.match(newSrc, /const TYPEOF_DOC_ALL_PRE_RE =/);

	const oldSrc = newSrc.replace(
		/if \(\s*!code\.includes\('typeof'\) \|\|\s*!code\.includes\('all'\) \|\|\s*!TYPEOF_DOC_ALL_PRE_RE\.test\(code\)\s*\) \{/,
		`if (!code.includes('typeof') || !code.includes('all')) {`,
	);
	assert.notEqual(oldSrc, newSrc);

	const [oldMod, newMod] = await Promise.all([
		loadLowerer(oldSrc),
		loadLowerer(newSrc),
	]);

	const cases = [
		'typeof document.all',
		'typeof(document.all)',
		'typeof document?.all',
		'typeof document. all',
		'typeof document./*c*/all',
		"typeof document['all']",
		'typeof document["all"]',
		"typeof document[/*c*/'all']",
		'typeof document?.["all"]',
		'typeof fn.call === "function" && allow && install && fallback',
		'function run(a){ return typeof a === "object" ? a.call(this, fallback) : allow; }',
		'typeof x.allow + typeof y.allocator + typeof z.call',
		'const all = 1; typeof all',
		'typeof "document.all"',
	];
	for (const code of cases) {
		assert.equal(
			newMod.rewriteTypeofDocumentAll(code),
			oldMod.rewriteTypeofDocumentAll(code),
			`parity mismatch for: ${code}`,
		);
	}

	// Self-contained functional checks.
	assert.notEqual(
		newMod.rewriteTypeofDocumentAll('typeof document.all'),
		'typeof document.all',
	);
	assert.notEqual(
		newMod.rewriteTypeofDocumentAll("typeof document['all']"),
		"typeof document['all']",
	);
	assert.notEqual(
		newMod.rewriteTypeofDocumentAll('typeof document./*c*/all'),
		'typeof document./*c*/all',
	);
	assert.equal(
		newMod.rewriteTypeofDocumentAll(
			'typeof fn.call === "function" && fallback',
		),
		'typeof fn.call === "function" && fallback',
	);

	// 15r paired/rotated A/B benchmark on realistic bundle text with call/allow/install/fallback.
	const bundle =
		'function f(x){return typeof x==="function"?x.call(null,allow,install,fallback):0;}\n'.repeat(
			120,
		);
	const oT = [];
	const nT = [];
	let oSink = 0;
	let nSink = 0;
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const fn =
				w === 0
					? oldMod.rewriteTypeofDocumentAll
					: newMod.rewriteTypeofDocumentAll;
			const t0 = performance.now();
			let acc = 0;
			for (let i = 0; i < 20; i++) acc += fn(bundle).length;
			const dt = ((performance.now() - t0) * 1000) / 20;
			if (w === 0) {
				oT.push(dt);
				oSink += acc;
			} else {
				nT.push(dt);
				nSink += acc;
			}
		}
	}
	assert.equal(nSink, oSink);
	assert.ok(pct(nT, 0.5) < pct(oT, 0.5));
});
