import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

test('controller index and extensions batch-evict remaining caches without keys().next()', () => {
	const indexSrc = fs.readFileSync(
		path.join(rootDir, 'src/controller/index.ts'),
		'utf8',
	);
	assert.equal(
		indexSrc.includes('this.#shadowPrefetchHtml.keys().next()'),
		false,
	);
	assert.equal(indexSrc.includes('this.#hotWebSockets.keys().next()'), false);

	const extSrc = fs.readFileSync(
		path.join(rootDir, 'src/controller/extensions.ts'),
		'utf8',
	);
	assert.equal(extSrc.includes('frameIds.keys().next()'), false);
	assert.equal(extSrc.includes('clientWindows.keys().next()'), false);
	assert.equal(extSrc.includes('entries.keys().next()'), false);
	assert.equal(extSrc.includes('this.#failedFrames.keys().next()'), false);
});

test('batch 1/8 eviction beats single-entry eviction on 256 and 4096 caps', () => {
	function benchCap(cap, total) {
		const batch = Math.max(1, cap >> 3);
		const keys = Array.from({ length: total }, (_, i) => `c${i}`);
		const runSingle = () => {
			const m = new Map();
			for (let i = 0; i < total; i++) {
				if (m.size >= cap) {
					const oldest = m.keys().next().value;
					if (oldest !== undefined) m.delete(oldest);
				}
				m.set(keys[i], i);
			}
			return m.size;
		};
		const runBatch = () => {
			const m = new Map();
			for (let i = 0; i < total; i++) {
				if (m.size >= cap) {
					let evicted = 0;
					for (const k of m.keys()) {
						m.delete(k);
						if (++evicted >= batch) break;
					}
				}
				m.set(keys[i], i);
			}
			return m.size;
		};
		for (let i = 0; i < 10; i++) {
			runSingle();
			runBatch();
		}
		const s = [];
		const b = [];
		let sink = 0;
		for (let r = 0; r < 15; r++) {
			const ms = () => {
				const t0 = performance.now();
				for (let i = 0; i < 5; i++) sink += runSingle();
				return ((performance.now() - t0) * 1000) / 5;
			};
			const mb = () => {
				const t0 = performance.now();
				for (let i = 0; i < 5; i++) sink += runBatch();
				return ((performance.now() - t0) * 1000) / 5;
			};
			if (r % 2 === 0) {
				s.push(ms());
				b.push(mb());
			} else {
				b.push(mb());
				s.push(ms());
			}
		}
		s.sort((a, b) => a - b);
		b.sort((a, b) => a - b);
		assert.ok(sink > 0);
		assert.ok(
			b[7] < s[7],
			`cap=${cap}: expected batch p50 (${b[7].toFixed(1)}us) < single p50 (${s[7].toFixed(1)}us)`,
		);
	}
	benchCap(256, 2048);
	benchCap(4096, 8192);
});
