import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWorkers(sourceOverride) {
	const dir = path.join(process.cwd(), 'src/realm');
	const source =
		sourceOverride ??
		fs.readFileSync(path.join(dir, 'mdnIndexedDbAndWorkers.ts'), 'utf8');
	const res = await esbuild.build({
		stdin: {
			contents: source,
			resolveDir: dir,
			loader: 'ts',
			sourcefile: 'mdnIndexedDbAndWorkers.ts',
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

test('worker classic and ESM pre-guards skip full scan on false-positive bundles with exact parity', async () => {
	const newSrc = fs.readFileSync(
		path.join(process.cwd(), 'src/realm/mdnIndexedDbAndWorkers.ts'),
		'utf8',
	);
	assert.match(newSrc, /const WORKER_IMPORT_CALL_RE =/);
	assert.match(newSrc, /const WORKER_ESM_KW_RE =/);
	assert.match(newSrc, /const WORKER_ESM_IMPORT_KW_RE =/);

	const oldSrc = newSrc
		.replace(
			`\tif (code.length >= 256 && !WORKER_IMPORT_CALL_RE.test(code)) return code;\n`,
			'',
		)
		.replace(
			/\tif \(\s*code\.length >= 256 &&\s*!\(nestedOnly\s*\? WORKER_ESM_IMPORT_KW_RE\.test\(code\)\s*: WORKER_ESM_KW_RE\.test\(code\)\)\s*\) \{\s*return code;\s*\}\n/,
			'',
		);
	assert.notEqual(oldSrc, newSrc);

	const [oldMod, newMod] = await Promise.all([
		loadWorkers(oldSrc),
		loadWorkers(newSrc),
	]);

	const pad = 'const _x = 1; '.repeat(30);
	const cases = [
		`import('./a.js');`,
		`${pad}import('./a.js');`,
		`${pad}import /* comment */ ('./a.js');`,
		`${pad}const s = "!important"; const imported = 1; const exported = 2;`,
		`${pad}export const v = 42;`,
		`${pad}import.meta.url;`,
	];
	for (const code of cases) {
		assert.equal(
			newMod.rewriteWorkerClassicDynamicImports(code, '__imp'),
			oldMod.rewriteWorkerClassicDynamicImports(code, '__imp'),
		);
		assert.equal(
			newMod.transformWorkerEsmToAsyncBody(code, false),
			oldMod.transformWorkerEsmToAsyncBody(code, false),
		);
		assert.equal(
			newMod.transformWorkerEsmToAsyncBody(code, true),
			oldMod.transformWorkerEsmToAsyncBody(code, true),
		);
	}

	// Self-contained functional checks.
	assert.match(
		newMod.rewriteWorkerClassicDynamicImports(
			`${pad}import('./a.js');`,
			'__imp',
		),
		/__imp\('\.\/a\.js'\)/,
	);
	assert.match(
		newMod.transformWorkerEsmToAsyncBody(`${pad}export const v = 1;`, false),
		/exports\.v/,
	);

	// 15r paired/rotated A/B benchmark on false-positive bundles.
	const falsePos =
		'const css = "color:red !important"; const imported = 1; const exported = 2;\n'.repeat(
			150,
		);
	for (const [label, call] of [
		[
			'classic_falsePos',
			(m) => m.rewriteWorkerClassicDynamicImports(falsePos, '__imp'),
		],
		['esm_falsePos', (m) => m.transformWorkerEsmToAsyncBody(falsePos, false)],
	]) {
		const oT = [];
		const nT = [];
		let oSink = 0;
		let nSink = 0;
		for (let r = 0; r < 15; r++) {
			for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
				const m = w === 0 ? oldMod : newMod;
				const t0 = performance.now();
				let acc = 0;
				for (let i = 0; i < 15; i++) acc += call(m).length;
				const dt = ((performance.now() - t0) * 1000) / 15;
				if (w === 0) {
					oT.push(dt);
					oSink += acc;
				} else {
					nT.push(dt);
					nSink += acc;
				}
			}
		}
		assert.equal(nSink, oSink, `sink mismatch ${label}`);
		assert.ok(pct(nT, 0.5) < pct(oT, 0.5), `expected speedup for ${label}`);
	}
});
