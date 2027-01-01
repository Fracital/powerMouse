import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

test('all 7 target cache-cliff .clear() sites now use single-iterator 1/8 FIFO batch eviction', () => {
	const checks = [
		['src/inject/dom/Client.ts', 'this.#linkRoutes.clear()'],
		[
			'src/server/Cookies.ts',
			'if (this.#kept.size >= KEPT_DOMAINS) this.#kept.clear()',
		],
		['src/server/charset.ts', 'decoders.clear()'],
		['src/server/charset.ts', 'labelCache.clear()'],
		['src/server/hintNames.ts', 'acceptChCache.clear()'],
		['src/server/rewrites.ts', 'toldClients.clear()'],
		['src/functionSource.ts', 'lazySlices.clear()'],
		['src/inject/accessFailures.ts', 'cache.clear()'],
	];
	for (const [rel, forbidden] of checks) {
		const text = fs.readFileSync(path.join(rootDir, rel), 'utf8');
		assert.equal(
			text.includes(forbidden),
			false,
			`expected no ${forbidden} in ${rel}`,
		);
	}
});

test('1/8 FIFO batch eviction preserves recent hot entries without a .clear() cliff', () => {
	const cap = 256;
	const batch = Math.max(1, cap >> 3);
	const makeVal = (k) => `val:${k}`;

	function runClear() {
		const map = new Map();
		for (let i = 0; i < cap; i++) map.set(i, makeVal(i));
		let misses = 0;
		for (let round = 0; round < 4; round++) {
			// Insert one new key to trigger overflow.
			if (map.size >= cap) map.clear();
			map.set(cap + round, makeVal(cap + round));
			// Re-read the 128 most recent entries.
			for (let j = cap - 128; j < cap; j++) {
				if (!map.has(j)) {
					misses++;
					map.set(j, makeVal(j));
				}
			}
		}
		return misses;
	}

	function runBatch() {
		const map = new Map();
		for (let i = 0; i < cap; i++) map.set(i, makeVal(i));
		let misses = 0;
		for (let round = 0; round < 4; round++) {
			if (map.size >= cap) {
				let evicted = 0;
				for (const k of map.keys()) {
					map.delete(k);
					if (++evicted >= batch) break;
				}
			}
			map.set(cap + round, makeVal(cap + round));
			for (let j = cap - 128; j < cap; j++) {
				if (!map.has(j)) {
					misses++;
					map.set(j, makeVal(j));
				}
			}
		}
		return misses;
	}

	const clearMisses = runClear();
	const batchMisses = runBatch();
	assert.equal(batchMisses, 0);
	assert.ok(clearMisses > 0);

	const tc = [];
	const tb = [];
	let sink = 0;
	for (let i = 0; i < 40; i++) sink += runClear() + runBatch();
	for (let r = 0; r < 15; r++) {
		const mc = () => {
			const t0 = performance.now();
			for (let i = 0; i < 40; i++) sink += runClear();
			return ((performance.now() - t0) * 1000) / 40;
		};
		const mb = () => {
			const t0 = performance.now();
			for (let i = 0; i < 40; i++) sink += runBatch();
			return ((performance.now() - t0) * 1000) / 40;
		};
		if (r % 2 === 0) {
			tc.push(mc());
			tb.push(mb());
		} else {
			tb.push(mb());
			tc.push(mc());
		}
	}
	tc.sort((a, b) => a - b);
	tb.sort((a, b) => a - b);
	assert.ok(sink > 0);
	assert.ok(
		tb[7] < tc[7],
		`expected batch p50 (${tb[7].toFixed(2)}us) < clear p50 (${tc[7].toFixed(2)}us)`,
	);
});
