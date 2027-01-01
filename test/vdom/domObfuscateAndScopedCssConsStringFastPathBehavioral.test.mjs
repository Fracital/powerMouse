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
				export { obfuscateCSS, deobfuscateCSS } from './src/domObfuscate.ts';
				export { scopeCSS } from './src/vdom/ScopedCSS.ts';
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

test('obfuscateCSS/deobfuscateCSS and scopeCSS preserve exact parity with cons-string loops', async () => {
	const { obfuscateCSS, deobfuscateCSS, scopeCSS } = await loadModules();
	const css =
		':root { --brand: #123; } html, body { margin: 0; } .card { color: var(--brand); background: url("bg.png"); } @media (min-width: 600px) { .card { padding: 8px; } } .nested { & .item { display: flex; } }';

	const key = 'w1098-test-key';
	const obf = obfuscateCSS(css, key, 'p');
	assert.equal(deobfuscateCSS(obf, key), css);

	const scoped = scopeCSS(css, {
		instanceId: 'inst1',
		baseUrl: 'https://example.com/app/',
		namespaceCustomProps: true,
	});
	assert.ok(scoped.css.includes('https://example.com/app/bg.png'));
	assert.ok(scoped.css.includes('--vdom-inst1-brand'));
});

test('cons-string += beats parts.push()+join("") on 120-rule stylesheet', () => {
	const chunks = Array.from(
		{ length: 120 },
		(_, i) =>
			`.c${i} { color: #${(i & 15).toString(16)}00; margin: ${i % 8}px; }`,
	);
	const runParts = () => {
		const parts = [];
		for (let i = 0; i < chunks.length; i++) {
			parts.push(chunks[i]);
		}
		return parts.join('');
	};
	const runCons = () => {
		let out = '';
		for (let i = 0; i < chunks.length; i++) {
			out += chunks[i];
		}
		return out;
	};
	assert.equal(runCons(), runParts());

	let sink = 0;
	for (let i = 0; i < 200; i++) {
		sink += runParts().length + runCons().length;
	}
	const tp = [];
	const tc = [];
	const iters = 1000;
	for (let r = 0; r < 15; r++) {
		const mp = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += runParts().length;
			return ((performance.now() - t0) * 1000) / iters;
		};
		const mc = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += runCons().length;
			return ((performance.now() - t0) * 1000) / iters;
		};
		if (r % 2 === 0) {
			tp.push(mp());
			tc.push(mc());
		} else {
			tc.push(mc());
			tp.push(mp());
		}
	}
	tp.sort((a, b) => a - b);
	tc.sort((a, b) => a - b);
	assert.ok(sink > 0);
	assert.ok(
		tc[7] < tp[7],
		`expected cons-string p50 (${tc[7].toFixed(2)}us) < parts.join p50 (${tp[7].toFixed(2)}us)`,
	);
});
