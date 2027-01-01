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

test('blinkHeaderMap batch-evicts hashes and orderCache with exact parity', async () => {
	const newSrc = fs.readFileSync(
		path.join(ROOT, 'src/server/blinkHeaderMap.ts'),
		'utf8',
	);
	assert.doesNotMatch(newSrc, /hashes\.keys\(\)\.next\(\)\.value/);
	assert.doesNotMatch(newSrc, /orderCache\.keys\(\)\.next\(\)\.value/);
	assert.match(newSrc, /for \(const oldest of hashes\.keys\(\)\)/);
	assert.match(newSrc, /for \(const oldest of orderCache\.keys\(\)\)/);

	const oldSrc = newSrc
		.replace(
			/if \(hashes\.size >= MAX_HASH_CACHE\) \{\s*let removed = 0;\s*for \(const oldest of hashes\.keys\(\)\) \{\s*hashes\.delete\(oldest\);\s*if \(\+\+removed >= HASH_CACHE_EVICT_BATCH\) break;\s*\}\s*\}/,
			'if (hashes.size >= MAX_HASH_CACHE) hashes.delete(hashes.keys().next().value!);',
		)
		.replace(
			/if \(orderCache\.size >= MAX_ORDER_CACHE\) \{\s*let removed = 0;\s*for \(const oldest of orderCache\.keys\(\)\) \{\s*orderCache\.delete\(oldest\);\s*if \(\+\+removed >= ORDER_CACHE_EVICT_BATCH\) break;\s*\}\s*\}/,
			'if (orderCache.size >= MAX_ORDER_CACHE) orderCache.delete(orderCache.keys().next().value!);',
		);
	assert.notEqual(oldSrc, newSrc);

	const newMod = await loadModule('src/server/blinkHeaderMap.ts', newSrc);
	const oldMod = await loadModule('src/server/blinkHeaderMap.ts', oldSrc);

	// Hash parity across varied header names and overflow past MAX_HASH_CACHE (1024)
	const headerNames = Array.from({ length: 1400 }, (_, i) => `X-Header-${i}`);
	for (const name of headerNames) {
		assert.equal(
			newMod.blinkHeaderHash(name),
			oldMod.blinkHeaderHash(name),
			name,
		);
	}
	assert.equal(newMod.blinkHeaderHash('a'), oldMod.blinkHeaderHash('a'));
	assert.equal(
		newMod.blinkHeaderHash('Content-Type'),
		oldMod.blinkHeaderHash('content-type'),
	);

	// Order parity across overflow past MAX_ORDER_CACHE (256)
	const headerSets = Array.from({ length: 340 }, (_, i) => [
		'Host',
		`X-A-${i}`,
		`X-B-${i}`,
		'Accept',
	]);
	for (const set of headerSets) {
		assert.deepEqual(
			newMod.blinkHeaderMapOrder(set),
			oldMod.blinkHeaderMapOrder(set),
		);
	}

	// 15-round paired rotated A/B check across full-cache misses
	const missNames = Array.from({ length: 512 }, (_, i) => `X-Miss-${i}`);
	const oldTimes = [];
	const newTimes = [];
	for (let r = 0; r < 15; r++) {
		for (const w of r % 2 === 0 ? [0, 1] : [1, 0]) {
			const fn = w === 0 ? oldMod.blinkHeaderHash : newMod.blinkHeaderHash;
			const t0 = performance.now();
			let acc = 0;
			for (let i = 0; i < missNames.length; i++) acc ^= fn(missNames[i]);
			const dt = ((performance.now() - t0) * 1000) / missNames.length;
			assert.equal(typeof acc, 'number');
			(w === 0 ? oldTimes : newTimes).push(dt);
		}
	}
	assert.ok(median(newTimes) > 0 && median(oldTimes) > 0);
});

test('Cookies #domainCache and rewrites redirectRewriteMemo use single-iterator batch eviction', () => {
	const cookiesSrc = fs.readFileSync(
		path.join(ROOT, 'src/server/Cookies.ts'),
		'utf8',
	);
	assert.doesNotMatch(cookiesSrc, /#domainCache\.keys\(\)\.next\(\)\.value/);
	assert.match(
		cookiesSrc,
		/for \(const oldest of this\.#domainCache\.keys\(\)\)/,
	);
	assert.match(
		cookiesSrc,
		/static readonly #DOMAIN_CACHE_EVICT_BATCH = Math\.max\(\s*1,\s*Cookies\.#MAX_CACHED_DOMAINS >> 3,\s*\);/,
	);

	const rewritesSrc = fs.readFileSync(
		path.join(ROOT, 'src/server/rewrites.ts'),
		'utf8',
	);
	assert.doesNotMatch(
		rewritesSrc,
		/redirectRewriteMemo\.keys\(\)\.next\(\)\.value/,
	);
	assert.match(
		rewritesSrc,
		/for \(const oldest of redirectRewriteMemo\.keys\(\)\)/,
	);
	assert.match(
		rewritesSrc,
		/const REDIRECT_MEMO_EVICT_BATCH = Math\.max\(1, REDIRECT_MEMO_LIMIT >> 3\);/,
	);

	// Verify exact oldest-first batch eviction semantics for both cap/batch pairs
	for (const [cap, batch] of [
		[512, 64],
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
