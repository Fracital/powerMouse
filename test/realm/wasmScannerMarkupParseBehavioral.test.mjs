import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);

async function loadScannerWithCore() {
	const entry = `
		export { scanMarkup, SCANNER } from './src/wasm/scanner.ts';
		export { CORE, adoptModule } from './src/wasm/thread.ts';
	`;
	const res = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: path.resolve('.'),
			sourcefile: 'scanner-entry.ts',
			loader: 'ts',
		},
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', res.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	const wasmBytes = fs.readFileSync(path.resolve('dist/core.wasm'));
	const wasmModule = new WebAssembly.Module(wasmBytes);
	mod.exports.adoptModule(mod.exports.CORE, wasmModule);
	return mod.exports;
}

test('scanMarkup parses real core.wasm markup scan output accurately', async () => {
	const { scanMarkup } = await loadScannerWithCore();

	const markup =
		'<!doctype html><html><head>' +
		'<base href="https://example.com/">' +
		'<style>.a{color:red}</style>' +
		'<script type="module">console.log(1)</script>' +
		'</head><body>' +
		'<script src="/app.js" defer></script>' +
		'<style media="screen">.b{margin:0}</style>' +
		'</body></html>';

	const result = scanMarkup(markup);
	assert.ok(result !== null);
	assert.equal(result.base, true);
	assert.equal(result.scripts.length, 2);
	assert.equal(result.styles.length, 2);

	assert.equal(
		markup.slice(result.scripts[0][0], result.scripts[0][1]),
		' type="module"',
	);
	assert.equal(
		markup.slice(result.scripts[0][2], result.scripts[0][3]),
		'console.log(1)',
	);
	assert.equal(
		markup.slice(result.scripts[1][0], result.scripts[1][1]),
		' src="/app.js" defer',
	);
	assert.equal(markup.slice(result.scripts[1][2], result.scripts[1][3]), '');

	assert.equal(markup.slice(result.styles[0][0], result.styles[0][1]), '');
	assert.equal(
		markup.slice(result.styles[0][2], result.styles[0][3]),
		'.a{color:red}',
	);
	assert.equal(
		markup.slice(result.styles[1][0], result.styles[1][1]),
		' media="screen"',
	);
	assert.equal(
		markup.slice(result.styles[1][2], result.styles[1][3]),
		'.b{margin:0}',
	);

	// Markup without <base>, <script>, or <style>.
	const plain = scanMarkup('<html><body><p>hello</p></body></html>');
	assert.deepEqual(plain, { base: false, scripts: [], styles: [] });
});
