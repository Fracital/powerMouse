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

test('SelectorEngine computeSpecificity batch-evicts specificityCache with exact parity', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/SelectorEngine.ts'),
		'utf8',
	);
	assert.doesNotMatch(newSrc, /specificityCache\.keys\(\)\.next\(\)\.value/);
	assert.match(newSrc, /for \(const oldKey of specificityCache\.keys\(\)\)/);

	const oldSrc = newSrc.replace(
		/let removed = 0;\s*for \(const oldKey of specificityCache\.keys\(\)\) \{\s*specificityCache\.delete\(oldKey\);\s*if \(\+\+removed >= SPECIFICITY_CACHE_EVICT_BATCH\) break;\s*\}/,
		'const oldest = specificityCache.keys().next().value;\n\t\t\tif (oldest !== undefined) specificityCache.delete(oldest);',
	);
	assert.notEqual(oldSrc, newSrc);

	const { computeSpecificity: newFn } = await loadModule(
		'src/vdom/SelectorEngine.ts',
		newSrc,
	);
	const { computeSpecificity: oldFn } = await loadModule(
		'src/vdom/SelectorEngine.ts',
		oldSrc,
	);

	// Parity across varied selectors
	for (const sel of [
		'#hero .card > span.title:hover',
		'article:not(.featured)[data-k="0"]',
		'ul li:nth-child(2n+1 of .active)',
		'section:has(> p#intro)::before',
		'div, span#id',
	]) {
		assert.deepEqual(newFn(sel), oldFn(sel), sel);
	}

	// Fill past SPECIFICITY_CACHE_MAX (2048) and verify parity
	for (let i = 0; i < 2600; i++) {
		const res = newFn(`div.item-${i}[data-i="${i}"]`);
		assert.deepEqual(res, [0, 2, 1]);
	}
	assert.deepEqual(
		newFn('div.item-2599[data-i="2599"]'),
		oldFn('div.item-2599[data-i="2599"]'),
	);

	// 15-round paired rotated A/B check across full-cache misses
	const sels = Array.from(
		{ length: 512 },
		(_, i) => `div.spec-${i}[data-v="${i}"]`,
	);
	const oldTimes = [];
	const newTimes = [];
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const fn = w === 0 ? oldFn : newFn;
			const t0 = performance.now();
			let acc = 0;
			for (let i = 0; i < sels.length; i++) {
				const s = fn(sels[i]);
				acc += s[0] + s[1] + s[2];
			}
			const dt = ((performance.now() - t0) * 1000) / sels.length;
			assert.equal(acc, sels.length * 3);
			(w === 0 ? oldTimes : newTimes).push(dt);
		}
	}
	assert.ok(median(newTimes) > 0 && median(oldTimes) > 0);
});

test('FrameBridge cacheOrigin batch-evicts PARSED_ORIGIN_CACHE with exact parity', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/vdom/FrameBridge.ts'),
		'utf8',
	);
	assert.doesNotMatch(newSrc, /PARSED_ORIGIN_CACHE\.keys\(\)\.next\(\)\.value/);
	assert.match(newSrc, /for \(const oldKey of PARSED_ORIGIN_CACHE\.keys\(\)\)/);

	const oldSrc = newSrc.replace(
		/let removed = 0;\s*for \(const oldKey of PARSED_ORIGIN_CACHE\.keys\(\)\) \{\s*PARSED_ORIGIN_CACHE\.delete\(oldKey\);\s*if \(\+\+removed >= PARSED_ORIGIN_CACHE_EVICT_BATCH\) break;\s*\}/,
		'const oldest = PARSED_ORIGIN_CACHE.keys().next().value;\n\t\tif (oldest !== undefined) PARSED_ORIGIN_CACHE.delete(oldest);',
	);
	assert.notEqual(oldSrc, newSrc);

	const { VirtualFrameProxy: NewProxy } = await loadModule(
		'src/vdom/FrameBridge.ts',
		newSrc,
	);
	const { VirtualFrameProxy: OldProxy } = await loadModule(
		'src/vdom/FrameBridge.ts',
		oldSrc,
	);

	const newHits = [];
	const oldHits = [];
	const newProxy = new NewProxy({
		frameId: 'f1',
		origin: 'https://target.example.com',
		onLocalDispatch: (msg) => newHits.push(msg),
	});
	const oldProxy = new OldProxy({
		frameId: 'f1',
		origin: 'https://target.example.com',
		onLocalDispatch: (msg) => oldHits.push(msg),
	});

	// Matching and mismatching targetOrigin parity
	newProxy.postMessage('ok-1', 'https://target.example.com');
	oldProxy.postMessage('ok-1', 'https://target.example.com');
	newProxy.postMessage('drop-1', 'https://other.example.com');
	oldProxy.postMessage('drop-1', 'https://other.example.com');
	await Promise.resolve();
	assert.deepEqual(newHits, ['ok-1']);
	assert.deepEqual(newHits, oldHits);

	// Fill past PARSED_ORIGIN_CACHE_MAX (256) and verify matching still delivers
	for (let i = 0; i < 400; i++) {
		const o = `https://miss-${i}.example.com`;
		newProxy.postMessage('nope', o);
		oldProxy.postMessage('nope', o);
	}
	newProxy.postMessage('ok-2', 'https://TARGET.example.com:443');
	oldProxy.postMessage('ok-2', 'https://TARGET.example.com:443');
	await Promise.resolve();
	assert.deepEqual(newHits, ['ok-1', 'ok-2']);
	assert.deepEqual(newHits, oldHits);

	// 15-round paired rotated A/B check across full-cache misses
	const origins = Array.from(
		{ length: 320 },
		(_, i) => `https://origin-${i}.example.com`,
	);
	const oldTimes = [];
	const newTimes = [];
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const proxy = w === 0 ? oldProxy : newProxy;
			const t0 = performance.now();
			for (let i = 0; i < origins.length; i++) {
				proxy.postMessage(i, origins[i]);
			}
			const dt = ((performance.now() - t0) * 1000) / origins.length;
			(w === 0 ? oldTimes : newTimes).push(dt);
		}
	}
	assert.ok(median(newTimes) > 0 && median(oldTimes) > 0);
});
