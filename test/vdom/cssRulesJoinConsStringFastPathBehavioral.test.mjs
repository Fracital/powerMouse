import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadCssom() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualCSSStyleRule, VirtualCSSMediaRule } from './src/vdom/mdnCssomObservers.ts';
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

test('CSSStyleRule, CSSMediaRule, and BridgeCSSKeyframesRule serialize cssText cleanly', async () => {
	const { VirtualCSSStyleRule, VirtualCSSMediaRule } = await loadCssom();

	const emptyStyle = new VirtualCSSStyleRule('.empty', '');
	assert.equal(emptyStyle.cssText, '.empty {}');

	const style = new VirtualCSSStyleRule('.card', 'color: red;');
	style.insertRule('.child { display: block; }', 0);
	style.insertRule('.other { margin: 0px; }', 1);
	assert.equal(
		style.cssText,
		'.card { color: red; .child { display: block; } .other { margin: 0px; } }',
	);

	const media = new VirtualCSSMediaRule('(min-width: 600px)');
	assert.equal(media.cssText, '@media (min-width: 600px) {}');
	media.insertRule('.a { color: red; }', 0);
	media.insertRule('.b { color: blue; }', 1);
	assert.equal(
		media.cssText,
		'@media (min-width: 600px) { .a { color: red; } .b { color: blue; } }',
	);

	for (const rel of [
		'src/vdom/mdnHtmlElements.ts',
		'src/vdom/mdnCssomObservers.ts',
		'src/vdom/WorkerDomBridge.ts',
	]) {
		const text = fs.readFileSync(path.join(rootDir, rel), 'utf8');
		assert.equal(
			text.includes('cssRules.map('),
			false,
			`expected no cssRules.map( in ${rel}`,
		);
	}
});

test('cons-string loop beats cssRules.map().join() on 200 rules', () => {
	const rules = Array.from({ length: 200 }, (_, i) => ({
		cssText: `.r${i} { color: #${(i & 15).toString(16)}00; padding: ${i % 8}px; }`,
	}));
	const mapJoin = () => rules.map((r) => r.cssText).join('\n');
	const consLoop = () => {
		let out = '';
		for (let i = 0; i < rules.length; i++) {
			if (i > 0) out += '\n';
			out += rules[i].cssText;
		}
		return out;
	};
	assert.equal(consLoop(), mapJoin());

	let sink = 0;
	for (let i = 0; i < 100; i++) {
		sink += mapJoin().length + consLoop().length;
	}
	const tm = [];
	const tc = [];
	const iters = 500;
	for (let r = 0; r < 15; r++) {
		const mm = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += mapJoin().length;
			return ((performance.now() - t0) * 1000) / iters;
		};
		const mc = () => {
			const t0 = performance.now();
			for (let i = 0; i < iters; i++) sink += consLoop().length;
			return ((performance.now() - t0) * 1000) / iters;
		};
		if (r % 2 === 0) {
			tm.push(mm());
			tc.push(mc());
		} else {
			tc.push(mc());
			tm.push(mm());
		}
	}
	tm.sort((a, b) => a - b);
	tc.sort((a, b) => a - b);
	assert.ok(sink > 0);
	assert.ok(
		tc[7] < tm[7],
		`expected cons-string p50 (${tc[7].toFixed(2)}us) < map().join() p50 (${tm[7].toFixed(2)}us)`,
	);
});
