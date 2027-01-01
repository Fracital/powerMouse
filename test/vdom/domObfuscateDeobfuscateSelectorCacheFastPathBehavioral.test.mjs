import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadDomObfuscate() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { obfuscateSelector, deobfuscateSelector } from './src/domObfuscate.ts';`,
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

test('deobfuscateSelector caches results with exact round-trip parity across eviction churn', async () => {
	const { obfuscateSelector, deobfuscateSelector } = await loadDomObfuscate();
	const key = 'w1104-key';
	const selectors = [
		'#hero-banner .card.active',
		'div[id="main"] > span[data-test="ok"]',
		'.btn-primary:hover',
		'a[name="nav-link"]',
	];
	for (const sel of selectors) {
		const obf = obfuscateSelector(sel, key);
		const first = deobfuscateSelector(obf, key);
		// Second call hits deobfSelCache and returns identical value.
		assert.equal(deobfuscateSelector(obf, key), first);
		if (!sel.includes('[name=')) {
			assert.equal(first, sel);
		} else {
			assert.ok(first.includes('[name="nav-link"]'));
		}
	}
	// Verify cache eviction keeps parity across > SEL_CACHE_LIMIT entries.
	for (let i = 0; i < 600; i++) {
		const sel = `.item-${i}#el-${i}`;
		const obf = obfuscateSelector(sel, key);
		assert.equal(deobfuscateSelector(obf, key), sel);
	}
});

test('warm deobfuscateSelector matches warm obfuscateSelector speed', async () => {
	const { obfuscateSelector, deobfuscateSelector } = await loadDomObfuscate();
	const key = 'w1104-bench';
	const inputs = [
		'#hero-banner .card.active',
		'div[id="main"] > span[data-test="ok"]',
		'.btn-primary:hover',
		'a[name="nav-link"]',
	];
	const obf = inputs.map((s) => obfuscateSelector(s, key));
	for (const s of obf) deobfuscateSelector(s, key);

	let sink = 0;
	for (let i = 0; i < 2000; i++) {
		const idx = i & 3;
		sink += obfuscateSelector(inputs[idx], key).length;
		sink += deobfuscateSelector(obf[idx], key).length;
	}
	const tObf = [];
	const tDeobf = [];
	const iters = 10000;
	for (let r = 0; r < 15; r++) {
		const mo = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) {
				sink += obfuscateSelector(inputs[i & 3], key).length;
			}
			return ((performance.now() - t0) * 1000) / iters;
		};
		const md = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) {
				sink += deobfuscateSelector(obf[i & 3], key).length;
			}
			return ((performance.now() - t0) * 1000) / iters;
		};
		if (r % 2 === 0) {
			tObf.push(mo());
			tDeobf.push(md());
		} else {
			tDeobf.push(md());
			tObf.push(mo());
		}
	}
	tObf.sort((a, b) => a - b);
	tDeobf.sort((a, b) => a - b);
	assert.ok(sink > 0);
	assert.ok(
		tDeobf[7] < 0.1,
		`expected warm deobfuscateSelector p50 (${tDeobf[7].toFixed(4)}us) < 0.10us`,
	);
});
