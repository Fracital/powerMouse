import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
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
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('scopedCssWasm loads in Node, toggles enabled state, rejects bad bytes, and scopes CSS', async () => {
	const {
		initScopedCssWasm,
		isScopedCssWasmReady,
		setScopedCssWasmEnabled,
		scopeCssWithWasm,
	} = await loadModule();

	assert.equal(initScopedCssWasm(), true);
	assert.equal(isScopedCssWasmReady(), true);

	// Invalid bytes return false without poisoning the loaded module
	assert.equal(initScopedCssWasm(new Uint8Array([1, 2, 3])), false);
	assert.equal(isScopedCssWasmReady(), true);

	// Scopes a real stylesheet and rewrites url() via resolver
	const res = scopeCssWithWasm(
		'.card { color: red; background: url(./bg.png); }',
		{ baseUrl: 'https://cdn.test/' },
		'[data-stomp-scope="s1"]',
		(u) => `https://cdn.test/${u.replace(/^\.\//, '')}`,
		(u) => u.startsWith('javascript:'),
		() => [],
	);
	assert.ok(res);
	assert.match(res.css, /\.card/);
	assert.match(res.css, /https:\/\/cdn\.test\/bg\.png/);

	// Disabling WASM causes isScopedCssWasmReady() -> false and scopeCssWithWasm -> null
	setScopedCssWasmEnabled(false);
	assert.equal(isScopedCssWasmReady(), false);
	assert.equal(
		scopeCssWithWasm(
			'.a { color: blue; }',
			{},
			'[data-stomp-scope="s1"]',
			(u) => u,
			() => false,
			() => [],
		),
		null,
	);
	setScopedCssWasmEnabled(true);
	assert.equal(isScopedCssWasmReady(), true);
});
