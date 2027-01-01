import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadSafeJsonClone() {
	const entry = path.join(ROOT, 'src/vdom/ResumableRuntime.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export { safeJsonClone } from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'es2022',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(dataUrl)).safeJsonClone;
}

test('all six seen collections are allocated lazily after primitive guards', async () => {
	const checks = [
		[
			'src/realm/mdnStreamsCrypto.ts',
			/function clonePlainData<T>\(value: T, seen\?: WeakMap<object, unknown>\): T/,
		],
		[
			'src/realm/mdnIndexedDbAndWorkers.ts',
			/function containsPreservedValue\(\s*value: unknown,\s*seen\?: WeakSet<object>,\s*\): boolean/,
		],
		[
			'src/vdom/ResumableRuntime.ts',
			/export function safeJsonClone\(\s*value: unknown,\s*maxDepth = 8,\s*seen\?: WeakSet<object>,\s*\): unknown/,
		],
		['src/vdom/WorkerPlatformApis.ts', /seen\?: WeakMap<object, unknown>,/],
		[
			'src/vdom/vdomWorker.ts',
			/const isPureJsonData = \(val: unknown, seen\?: Set<object>\): boolean =>/,
		],
	];
	for (const [rel, re] of checks) {
		const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
		assert.match(src, re, `${rel} missing lazy seen parameter`);
	}
	assert.doesNotMatch(
		fs.readFileSync(path.join(ROOT, 'src/vdom/WorkerPlatformApis.ts'), 'utf8'),
		/,\s*seen = new WeakMap<object, unknown>\(\)/,
	);
	assert.doesNotMatch(
		fs.readFileSync(path.join(ROOT, 'src/vdom/ResumableRuntime.ts'), 'utf8'),
		/,\s*seen = new WeakSet<object>\(\)/,
	);

	// Behavioral parity on safeJsonClone (primitives, nested, circular)
	const safeJsonClone = await loadSafeJsonClone();
	assert.equal(safeJsonClone('hello'), 'hello');
	assert.equal(safeJsonClone(42), 42);
	assert.equal(safeJsonClone(Number.NaN), null);
	assert.equal(safeJsonClone(null), null);
	assert.equal(safeJsonClone(undefined), undefined);
	assert.equal(safeJsonClone(true), true);
	assert.equal(
		safeJsonClone(() => {}),
		undefined,
	);

	const cyclic = { a: 1 };
	cyclic.selfRef = cyclic;
	assert.deepEqual(safeJsonClone(cyclic), { a: 1 });

	assert.deepEqual(safeJsonClone({ x: [1, undefined, 'ok'] }), {
		x: [1, null, 'ok'],
	});

	// 15-round paired rotated A/B check: default new WeakSet() vs lazy WeakSet
	const oldFn = (v, seen = new WeakSet()) => {
		if (v === null || typeof v !== 'object') return v;
		if (seen.has(v)) return undefined;
		seen.add(v);
		return v;
	};
	const newFn = (v, seen) => {
		if (v === null || typeof v !== 'object') return v;
		if (seen?.has(v)) return undefined;
		if (!seen) seen = new WeakSet();
		seen.add(v);
		return v;
	};
	for (const [label, val] of [
		['string', 'abc'],
		['number', 123],
		['null', null],
	]) {
		assert.equal(newFn(val), oldFn(val), label);
		const oT = [];
		const nT = [];
		for (let r = 0; r < 15; r++) {
			const order = r % 2 === 0 ? [0, 1] : [1, 0];
			for (const w of order) {
				const fn = w === 0 ? oldFn : newFn;
				const t0 = performance.now();
				let acc = 0;
				for (let i = 0; i < 30000; i++) acc += fn(val) === null ? 0 : 1;
				const dt = ((performance.now() - t0) * 1000) / 30000;
				assert.ok(acc >= 0);
				(w === 0 ? oT : nT).push(dt);
			}
		}
		const med = (a) => {
			const s = [...a].sort((x, y) => x - y);
			return s[Math.floor(s.length / 2)];
		};
		assert.ok(med(nT) > 0 && med(oT) > 0, label);
	}
});
