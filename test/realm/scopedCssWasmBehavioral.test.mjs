import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				initScopedCssWasm,
				isScopedCssWasmReady,
				setScopedCssWasmEnabled,
				scopeCssWithWasm,
			} from './src/vdom/scopedCssWasm.ts';
		`,
		resolveDir: process.cwd(),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
});

const mod = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const {
	initScopedCssWasm,
	isScopedCssWasmReady,
	setScopedCssWasmEnabled,
	scopeCssWithWasm,
} = mod;

function findWasmPath() {
	return ['dist/scopedCss.wasm', 'src/wasm/scopedCss.wasm'].find((p) =>
		fs.existsSync(p),
	);
}

describe('src/vdom/scopedCssWasm.ts behavioral', () => {
	test('initScopedCssWasm validates bytes and setScopedCssWasmEnabled toggles fast path', () => {
		assert.equal(initScopedCssWasm(new Uint8Array([1, 2, 3, 4])), false);

		const wasmPath = findWasmPath();
		assert.ok(wasmPath, 'expected real scopedCss.wasm binary to exist');
		assert.equal(initScopedCssWasm(fs.readFileSync(wasmPath)), true);
		assert.equal(isScopedCssWasmReady(), true);

		setScopedCssWasmEnabled(false);
		assert.equal(isScopedCssWasmReady(), false);
		assert.equal(
			scopeCssWithWasm(
				'body { color: red; }',
				{ instanceId: 't1' },
				'.scope',
				(u) => u,
				() => false,
				() => [],
			),
			null,
		);
		setScopedCssWasmEnabled(true);
		assert.equal(isScopedCssWasmReady(), true);
	});

	test('scopeCssWithWasm scopes rules, hoists font-faces, patches URLs, and lazily calls fallback parser', () => {
		const wasmPath = findWasmPath();
		assert.ok(wasmPath, 'expected real scopedCss.wasm binary to exist');
		assert.equal(initScopedCssWasm(fs.readFileSync(wasmPath)), true);

		let fallbackCalls = 0;
		const css = [
			'@font-face { font-family: "TestFont"; src: url("font.woff2"); }',
			'@keyframes spin { from { opacity: 0; } to { opacity: 1; } }',
			'body { background: url("bg.png"); color: #111; }',
			'.evil { background: url("javascript:alert(1)"); }',
		].join('\n');

		const res = scopeCssWithWasm(
			css,
			{
				instanceId: 'inst1',
				hoistFontFaces: true,
				baseUrl: 'https://example.test/assets/',
				resolveUrl: (raw, base) => new URL(raw, base).href,
				resolveFontUrl: (raw, base) => `${new URL(raw, base).href}?font=1`,
			},
			'.vdom-root',
			(raw) => raw,
			(raw) => raw.trim().toLowerCase().startsWith('javascript:'),
			() => {
				fallbackCalls++;
				return [{ type: 'rule', selector: 'body', declarations: [] }];
			},
		);

		assert.ok(res);
		assert.ok(res.css.includes('.vdom-root'));
		assert.ok(res.css.includes('https://example.test/assets/bg.png'));
		assert.ok(res.css.includes('data:,'));
		assert.ok(res.fontFacesCss.includes('font.woff2?font=1'));
		assert.ok(res.keyframes.has('spin'));
		assert.equal(fallbackCalls, 0);
		assert.equal(res.rules.length, 1);
		assert.equal(fallbackCalls, 1);
		assert.equal(res.rules.length, 1);
		assert.equal(fallbackCalls, 1);
	});
});
