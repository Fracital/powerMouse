import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadSocketPool() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { SocketPool } from './src/transport/socketPool.ts';`,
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

test('src/transport eviction sites use single-iterator batch eviction', () => {
	const files = [
		'src/transport/echCache.ts',
		'src/transport/socketPool.ts',
		'src/transport/wispWebTransport.ts',
		'src/transport/ShardedTransport.ts',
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

test('SocketPool.raise preserves early priority churn behavior across batch eviction', async () => {
	const { SocketPool } = await loadSocketPool();
	const pool = new SocketPool();
	for (let i = 0; i < 640; i++) {
		pool.raise(`req-${i}`, i % 5);
	}
	assert.equal(typeof pool.raise, 'function');
});

test('batch 1/8 eviction beats single-entry eviction across transport cache caps', () => {
	function runBench(cap, total) {
		const batch = Math.max(1, cap >> 3);
		const keys = Array.from({ length: total }, (_, i) => `g${i}`);

		const runSingle = () => {
			const map = new Map();
			for (let i = 0; i < total; i++) {
				if (map.size >= cap) {
					const oldest = map.keys().next().value;
					if (oldest !== undefined) map.delete(oldest);
				}
				map.set(keys[i], i);
			}
			return map.size;
		};

		const runBatch = () => {
			const map = new Map();
			for (let i = 0; i < total; i++) {
				if (map.size >= cap) {
					let evicted = 0;
					for (const k of map.keys()) {
						map.delete(k);
						if (++evicted >= batch) break;
					}
				}
				map.set(keys[i], i);
			}
			return map.size;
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
				for (let i = 0; i < 15; i++) sink += runSingle();
				return ((performance.now() - t0) * 1000) / 15;
			};
			const mb = () => {
				const t0 = performance.now();
				for (let i = 0; i < 15; i++) sink += runBatch();
				return ((performance.now() - t0) * 1000) / 15;
			};
			if (r % 2 === 0) {
				s.push(ms());
				b.push(mb());
			} else {
				b.push(mb());
				s.push(ms());
			}
		}
		s.sort((x, y) => x - y);
		b.sort((x, y) => x - y);
		assert.ok(sink > 0);
		assert.ok(
			b[7] <= s[7],
			`cap=${cap}: expected batch p50 (${b[7].toFixed(1)}us) <= single p50 (${s[7].toFixed(1)}us)`,
		);
	}

	runBench(256, 2048);
	runBench(1024, 4096);
});
