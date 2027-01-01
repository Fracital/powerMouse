import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadDirectCache() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { DirectCache } from './src/direct/cache.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		'#' +
		++harnessId;
	return import(url);
}

test('blocker, direct cache, and networkRuntime use single-iterator eviction', () => {
	const files = [
		'src/blocker/csp.ts',
		'src/blocker/procedural.ts',
		'src/direct/cache.ts',
		'src/devtools/domains/networkRuntime.ts',
	];
	for (const rel of files) {
		const text = fs.readFileSync(path.join(rootDir, rel), 'utf8');
		assert.equal(
			text.includes('keys().next().value'),
			false,
			`expected no keys().next().value in ${rel}`,
		);
	}
});

test('DirectCache enforces maxBytes via single-iterator LRU eviction', async () => {
	const { DirectCache } = await loadDirectCache();
	const cache = new DirectCache(100, 60_000);
	for (let i = 0; i < 10; i++) {
		cache.set(`https://example.com/${i}`, {
			body: new ArrayBuffer(20),
			contentType: 'text/plain',
			size: 20,
			expiresAt: 0,
		});
	}
	const stats = cache.stats();
	assert.equal(stats.bytesCached, 100);
	assert.equal(stats.entries, 5);
	assert.equal(cache.get('https://example.com/0'), undefined);
	assert.ok(cache.get('https://example.com/9'));
});

test('batch 1/8 eviction beats single-entry eviction on 64 and 256 caps', () => {
	function benchCap(cap, total) {
		const batch = Math.max(1, cap >> 3);
		const keys = Array.from({ length: total }, (_, i) => `k${i}`);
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
		for (let i = 0; i < 20; i++) {
			runSingle();
			runBatch();
		}
		const s = [];
		const b = [];
		let sink = 0;
		for (let r = 0; r < 15; r++) {
			const ms = () => {
				const t0 = performance.now();
				for (let i = 0; i < 20; i++) sink += runSingle();
				return ((performance.now() - t0) * 1000) / 20;
			};
			const mb = () => {
				const t0 = performance.now();
				for (let i = 0; i < 20; i++) sink += runBatch();
				return ((performance.now() - t0) * 1000) / 20;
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
			b[7] <= s[7],
			`cap=${cap}: expected batch p50 (${b[7].toFixed(1)}us) <= single p50 (${s[7].toFixed(1)}us)`,
		);
	}
	benchCap(64, 1024);
	benchCap(256, 2048);
});
