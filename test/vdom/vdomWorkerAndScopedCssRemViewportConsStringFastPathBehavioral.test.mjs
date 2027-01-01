import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadScopedCss() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					scopeViewportUnitsInValue,
					scopeRemUnitsInValue,
					scopeCSS,
				} from './src/vdom/ScopedCSS.ts';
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

test('ScopedCSS viewport, rem, and custom-prop cons-string loops preserve exact output', async () => {
	const { scopeViewportUnitsInValue, scopeRemUnitsInValue, scopeCSS } =
		await loadScopedCss();

	assert.equal(
		scopeViewportUnitsInValue('100vh 50vw 12px "10vh"'),
		'100cqh 50cqw 12px "10vh"',
	);
	assert.equal(
		scopeRemUnitsInValue('1.5rem 2rem 10px "3rem"'),
		'calc(1.5 * var(--vdom-rem, 16px)) calc(2 * var(--vdom-rem, 16px)) 10px "3rem"',
	);
	const out = scopeCSS(
		'.box { width: 50vw; padding: 1.25rem; color: var(--fg); }',
		{
			instanceId: 'w1099',
			scopeViewportUnits: true,
			scopeRemUnits: true,
			namespaceCustomProps: true,
		},
	);
	assert.ok(out.css.includes('50cqw'));
	assert.ok(out.css.includes('--vdom-rem'));
	assert.ok(out.css.includes('--vdom-w1099-fg'));
});

test('cons-string += beats parts.push()+join("") on 200-unit value rewrite', async () => {
	const { scopeRemUnitsInValue } = await loadScopedCss();
	const sample = Array.from({ length: 80 }, (_, i) => `${i + 1}rem`).join(' ');
	const expected = scopeRemUnitsInValue(sample);
	assert.ok(expected.includes('calc(80 * var(--vdom-rem, 16px))'));

	const tokens = Array.from(
		{ length: 80 },
		(_, i) => `calc(${i + 1} * var(--vdom-rem, 16px)) `,
	);
	const runParts = () => {
		const p = [];
		for (let i = 0; i < tokens.length; i++) p.push(tokens[i]);
		return p.join('');
	};
	const runCons = () => {
		let o = '';
		for (let i = 0; i < tokens.length; i++) o += tokens[i];
		return o;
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
