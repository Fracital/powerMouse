import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { parseCssColor } from './src/vdom/mdnCanvasGraphics.ts';
				export { patternToRegExp, matchesPattern, matchesGlobs } from './src/extensions/match.ts';
			`,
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

test('parseCssColor, patternToRegExp, and matchesGlobs preserve parity across batch eviction churn', async () => {
	const { parseCssColor, patternToRegExp, matchesPattern, matchesGlobs } =
		await loadModules();

	for (let i = 0; i < 640; i++) {
		const r = i & 255;
		const g = (i * 3) & 255;
		const b = (i * 7) & 255;
		const parsed = parseCssColor(`rgb(${r},${g},${b})`);
		assert.deepEqual(parsed, { r, g, b, a: 1 });
	}
	assert.deepEqual(parseCssColor('rgb(0,0,0)'), { r: 0, g: 0, b: 0, a: 1 });
	assert.deepEqual(parseCssColor('rgb(255,0,128)'), {
		r: 255,
		g: 0,
		b: 128,
		a: 1,
	});

	for (let i = 0; i < 4700; i++) {
		const pat = `https://host${i}.example.com/p/*`;
		const re = patternToRegExp(pat);
		assert.ok(re instanceof RegExp);
		assert.equal(re.test(`https://host${i}.example.com/p/ok`), true);
		assert.equal(re.test(`https://other.example.com/p/ok`), false);
	}
	assert.equal(
		matchesPattern(
			'https://host0.example.com/p/*',
			'https://host0.example.com/p/after',
		),
		true,
	);
	assert.equal(patternToRegExp('invalid://example.com/*'), null);

	for (let i = 0; i < 1250; i++) {
		const glob = `https://g${i}.example.com/*`;
		assert.equal(
			matchesGlobs([glob], undefined, `https://g${i}.example.com/a`),
			true,
		);
		assert.equal(
			matchesGlobs([glob], undefined, `https://other.example.com/a`),
			false,
		);
	}
	assert.equal(
		matchesGlobs(
			['https://g0.example.com/*'],
			undefined,
			'https://g0.example.com/b',
		),
		true,
	);
});

test('batch 1/8 eviction beats single-entry keys().next().value eviction on churn', () => {
	const total = 4608;
	const cap = 512;
	const batch = cap >> 3;
	const keys = Array.from({ length: total }, (_, i) => `k${i}`);

	function runSingle() {
		const map = new Map();
		for (let i = 0; i < total; i++) {
			if (map.size >= cap) {
				const oldest = map.keys().next().value;
				if (oldest !== undefined) map.delete(oldest);
			}
			map.set(keys[i], i);
		}
		return map.size;
	}

	function runBatch() {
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
	}

	for (let i = 0; i < 30; i++) {
		runSingle();
		runBatch();
	}

	const singleTimes = [];
	const batchTimes = [];
	let sink = 0;
	for (let r = 0; r < 15; r++) {
		const measSingle = () => {
			const t0 = performance.now();
			for (let i = 0; i < 20; i++) sink += runSingle();
			return ((performance.now() - t0) * 1000) / 20;
		};
		const measBatch = () => {
			const t0 = performance.now();
			for (let i = 0; i < 20; i++) sink += runBatch();
			return ((performance.now() - t0) * 1000) / 20;
		};
		if (r % 2 === 0) {
			singleTimes.push(measSingle());
			batchTimes.push(measBatch());
		} else {
			batchTimes.push(measBatch());
			singleTimes.push(measSingle());
		}
	}
	singleTimes.sort((a, b) => a - b);
	batchTimes.sort((a, b) => a - b);
	assert.ok(sink > 0);
	assert.ok(
		batchTimes[7] <= singleTimes[7],
		`expected batch p50 (${batchTimes[7].toFixed(1)}us) <= single p50 (${singleTimes[7].toFixed(1)}us)`,
	);
});
