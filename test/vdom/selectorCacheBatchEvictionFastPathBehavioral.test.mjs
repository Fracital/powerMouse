import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadParseSelectorList(sourceOverride) {
	const dir = path.join(ROOT, 'src/vdom');
	const source =
		sourceOverride ??
		fs.readFileSync(path.join(dir, 'SelectorEngine.ts'), 'utf8');
	const result = await esbuild.build({
		stdin: {
			contents: `${source}\n`,
			resolveDir: dir,
			loader: 'ts',
			sourcefile: 'SelectorEngine.ts',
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
	return (await import(dataUrl)).parseSelectorList;
}

test('SelectorEngine parseSelectorList batch-evicts selectorCache when full with exact parity', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/SelectorEngine.ts'),
		'utf8',
	);
	assert.doesNotMatch(newSrc, /selectorCache\.keys\(\)\.next\(\)\.value/);
	assert.match(newSrc, /for \(const oldKey of selectorCache\.keys\(\)\)/);

	const oldSrc = newSrc.replace(
		/const evictCount = Math\.max\(1, MAX_CACHE_SIZE >> 3\);[\s\S]*?if \(\+\+removed >= evictCount\) break;\s*\}/,
		'const firstKey = selectorCache.keys().next().value;\n\t\t\tif (firstKey !== undefined) selectorCache.delete(firstKey);',
	);

	const newFn = await loadParseSelectorList(newSrc);
	const oldFn = await loadParseSelectorList(oldSrc);

	// Parity across complex selectors
	for (const sel of [
		'div.card > span.title',
		'article:not(.featured)[data-k="0"]',
		'ul li:nth-child(2n+1)',
		'section:has(> p#intro)',
	]) {
		assert.deepEqual(newFn(sel), oldFn(sel), sel);
	}

	// Fill past MAX_CACHE_SIZE (2048) and verify repeated lookups remain valid
	const total = 3000;
	for (let i = 0; i < total; i++) {
		const res = newFn(`div.item-${i}[data-i="${i}"]`);
		assert.equal(res.length, 1);
	}
	assert.deepEqual(
		newFn('div.item-2999[data-i="2999"]'),
		oldFn('div.item-2999[data-i="2999"]'),
	);

	// 15-round paired rotated A/B check across full-cache misses
	const sels = Array.from(
		{ length: 512 },
		(_, i) => `div.k${i}[data-v="${i}"]`,
	);
	const oT = [];
	const nT = [];
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const fn = w === 0 ? oldFn : newFn;
			const t0 = performance.now();
			let acc = 0;
			for (let i = 0; i < sels.length; i++) acc += fn(sels[i]).length;
			const dt = ((performance.now() - t0) * 1000) / sels.length;
			assert.ok(acc === sels.length);
			(w === 0 ? oT : nT).push(dt);
		}
	}
	const med = (a) => {
		const s = [...a].sort((x, y) => x - y);
		return s[Math.floor(s.length / 2)];
	};
	assert.ok(med(nT) > 0 && med(oT) > 0);
});
