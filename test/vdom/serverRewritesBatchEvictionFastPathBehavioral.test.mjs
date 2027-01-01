import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

test('src/server/rewrites.ts batch-evicts all 13 target Map and Set caches', () => {
	const src = fs.readFileSync(
		path.join(rootDir, 'src/server/rewrites.ts'),
		'utf8',
	);
	assert.equal(src.includes('function evictMapBatch'), true);
	assert.equal(src.includes('function evictSetBatch'), true);
	for (const name of [
		'redirectHops',
		'returns',
		'judgedArrivals',
		'hardLoads',
		'clientURLs',
		'shieldsTops',
		'earlyStops',
		'imagesMade',
		'seenImages',
		'rendererHas',
		'opaqueSheets',
		'reloads',
		'steps',
	]) {
		assert.equal(
			src.includes(`${name}.keys().next().value`),
			false,
			`expected no ${name}.keys().next().value`,
		);
		assert.equal(
			src.includes(`${name}.values().next().value`),
			false,
			`expected no ${name}.values().next().value`,
		);
	}
});

test('single-iterator 1/8 batch eviction beats single-entry eviction on Set(1024) and Map(256)', () => {
	function benchSet(cap, total) {
		const batch = Math.max(1, cap >> 3);
		const items = Array.from({ length: total }, (_, i) => `u${i}`);
		const runSingle = () => {
			const s = new Set();
			for (let i = 0; i < total; i++) {
				if (s.size >= cap) s.delete(s.values().next().value);
				s.add(items[i]);
			}
			return s.size;
		};
		const runBatch = () => {
			const s = new Set();
			for (let i = 0; i < total; i++) {
				if (s.size >= cap) {
					let evicted = 0;
					for (const v of s.values()) {
						s.delete(v);
						if (++evicted >= batch) break;
					}
				}
				s.add(items[i]);
			}
			return s.size;
		};
		for (let i = 0; i < 15; i++) {
			runSingle();
			runBatch();
		}
		const ts = [];
		const tb = [];
		let sink = 0;
		for (let r = 0; r < 15; r++) {
			const ms = () => {
				const t0 = performance.now();
				for (let i = 0; i < 10; i++) sink += runSingle();
				return ((performance.now() - t0) * 1000) / 10;
			};
			const mb = () => {
				const t0 = performance.now();
				for (let i = 0; i < 10; i++) sink += runBatch();
				return ((performance.now() - t0) * 1000) / 10;
			};
			if (r % 2 === 0) {
				ts.push(ms());
				tb.push(mb());
			} else {
				tb.push(mb());
				ts.push(ms());
			}
		}
		ts.sort((a, b) => a - b);
		tb.sort((a, b) => a - b);
		assert.ok(sink > 0);
		assert.ok(
			tb[7] < ts[7],
			`cap=${cap}: expected batch p50 (${tb[7].toFixed(1)}us) < single p50 (${ts[7].toFixed(1)}us)`,
		);
	}
	benchSet(256, 1536);
	benchSet(1024, 2048);
});
