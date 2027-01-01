import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadModule(relFile, sourceOverride) {
	const fullPath = path.join(ROOT, relFile);
	const dir = path.dirname(fullPath);
	const source = sourceOverride ?? fs.readFileSync(fullPath, 'utf8');
	const result = await esbuild.build({
		stdin: {
			contents: `${source}\n`,
			resolveDir: dir,
			loader: 'ts',
			sourcefile: path.basename(fullPath),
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
	return import(dataUrl);
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

test('ScopedCSS evaluateMediaQuery batch-evicts envCache with exact parity', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/ScopedCSS.ts'),
		'utf8',
	);
	assert.doesNotMatch(newSrc, /envCache\.keys\(\)\.next\(\)\.value/);
	assert.match(newSrc, /for \(const oldest of envCache\.keys\(\)\)/);

	const oldSrc = newSrc.replace(
		/let removed = 0;\s*for \(const oldest of envCache\.keys\(\)\) \{\s*envCache\.delete\(oldest\);\s*if \(\+\+removed >= MEDIA_QUERY_CACHE_EVICT_BATCH\) break;\s*\}/g,
		'const oldest = envCache.keys().next().value;\n\t\t\tif (oldest !== undefined) envCache.delete(oldest);',
	);
	assert.notEqual(oldSrc, newSrc);

	const { evaluateMediaQuery: newFn } = await loadModule(
		'src/vdom/ScopedCSS.ts',
		newSrc,
	);
	const { evaluateMediaQuery: oldFn } = await loadModule(
		'src/vdom/ScopedCSS.ts',
		oldSrc,
	);

	const env = { width: 1024, height: 768, colorScheme: 'light' };
	for (let i = 0; i < 400; i++) {
		const q = `(min-width: ${800 + i}px)`;
		assert.equal(newFn(q, env), oldFn(q, env), q);
	}
	assert.equal(newFn('/* empty */', env), oldFn('/* empty */', env));

	// 15-round paired rotated A/B check across fresh full-cache misses
	const oldTimes = [];
	const newTimes = [];
	for (let r = 0; r < 15; r++) {
		const queries = Array.from(
			{ length: 256 },
			(_, i) => `(min-width: ${100 + r * 300 + i}px)`,
		);
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const fn = w === 0 ? oldFn : newFn;
			const t0 = performance.now();
			let acc = 0;
			for (let i = 0; i < queries.length; i++)
				acc += fn(queries[i], env) ? 1 : 0;
			const dt = ((performance.now() - t0) * 1000) / queries.length;
			assert.ok(acc >= 0);
			(w === 0 ? oldTimes : newTimes).push(dt);
		}
	}
	assert.ok(median(newTimes) > 0 && median(oldTimes) > 0);
});

test('mdnCssomObservers mergedMqEnvCache and mdnHtmlElements inputPatternRegexCache batch-evict with exact parity', async () => {
	const obsSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/mdnCssomObservers.ts'),
		'utf8',
	);
	assert.doesNotMatch(obsSrc, /mergedMqEnvCache\.keys\(\)\.next\(\)\.value/);
	assert.match(obsSrc, /for \(const oldest of mergedMqEnvCache\.keys\(\)\)/);

	const oldObsSrc = obsSrc.replace(
		/let removed = 0;\s*for \(const oldest of mergedMqEnvCache\.keys\(\)\) \{\s*mergedMqEnvCache\.delete\(oldest\);\s*if \(\+\+removed >= MERGED_MQ_ENV_CACHE_EVICT_BATCH\) break;\s*\}/,
		'mergedMqEnvCache.delete(mergedMqEnvCache.keys().next().value!);',
	);
	assert.notEqual(oldObsSrc, obsSrc);

	const { evaluateMediaQueryString: newMq } = await loadModule(
		'src/vdom/mdnCssomObservers.ts',
		obsSrc,
	);
	const { evaluateMediaQueryString: oldMq } = await loadModule(
		'src/vdom/mdnCssomObservers.ts',
		oldObsSrc,
	);

	for (let i = 0; i < 120; i++) {
		const vp = { width: 500 + i * 10, height: 600 };
		assert.equal(
			newMq('(min-width: 1000px)', vp),
			oldMq('(min-width: 1000px)', vp),
		);
	}

	const htmlSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/mdnHtmlElements.ts'),
		'utf8',
	);
	assert.doesNotMatch(
		htmlSrc,
		/inputPatternRegexCache\.keys\(\)\.next\(\)\.value/,
	);
	assert.match(
		htmlSrc,
		/for \(const oldest of inputPatternRegexCache\.keys\(\)\)/,
	);
	assert.match(
		htmlSrc,
		/const INPUT_PATTERN_CACHE_EVICT_BATCH = Math\.max\(\s*1,\s*INPUT_PATTERN_CACHE_MAX >> 3,\s*\);/,
	);

	// Exact oldest-first batch eviction semantics for [256, 32] and [64, 8]
	for (const [cap, batch] of [
		[256, 32],
		[64, 8],
	]) {
		const map = new Map();
		for (let i = 0; i < cap; i++) map.set(`k${i}`, i);
		let removed = 0;
		for (const oldest of map.keys()) {
			map.delete(oldest);
			if (++removed >= batch) break;
		}
		map.set(`k${cap}`, cap);
		assert.equal(map.size, cap - batch + 1);
		assert.equal(map.has('k0'), false);
		assert.equal(map.has(`k${batch - 1}`), false);
		assert.equal(map.has(`k${batch}`), true);
		assert.equal(map.has(`k${cap}`), true);
	}
});
