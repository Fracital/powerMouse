import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
let tempDir;
let loadPrecompiledVdomWasmModules;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-wasm-retry-'));
	const outFile = join(tempDir, 'wasmModules.mjs');
	await esbuild.build({
		stdin: {
			contents: `export { loadPrecompiledVdomWasmModules } from './src/vdom/wasmModules.ts';`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		outfile: outFile,
	});
	const mod = await import(pathToFileURL(outFile).href);
	loadPrecompiledVdomWasmModules = mod.loadPrecompiledVdomWasmModules;
});

after(() => {
	if (tempDir) rmSync(tempDir, { recursive: true, force: true });
	delete globalThis[Symbol.for('stomp.vdomWasmModules')];
});

test('loadPrecompiledVdomWasmModules clears loadPromise on partial failure and cancels non-ok body', async () => {
	delete globalThis[Symbol.for('stomp.vdomWasmModules')];
	const origFetch = globalThis.fetch;
	let failScoped = true;
	let cancelledNonOk = 0;

	const wasmBytes = {
		'lowerer.wasm': readFileSync(resolve(root, 'src/wasm/lowerer.wasm')),
		'scopedCss.wasm': readFileSync(resolve(root, 'src/wasm/scopedCss.wasm')),
		'vdomCore.wasm': readFileSync(resolve(root, 'src/wasm/vdomCore.wasm')),
	};

	globalThis.fetch = async (url) => {
		const name = String(url).split('/').pop();
		if (name === 'scopedCss.wasm' && failScoped) {
			return {
				ok: false,
				status: 503,
				body: {
					cancel() {
						cancelledNonOk++;
						return Promise.resolve();
					},
				},
			};
		}
		const bytes = wasmBytes[name];
		return new Response(bytes, {
			status: 200,
			headers: { 'content-type': 'application/wasm' },
		});
	};

	try {
		const first = await loadPrecompiledVdomWasmModules('/retry-scope/');
		assert.ok(first.lowerer instanceof WebAssembly.Module);
		assert.ok(first.vdomCore instanceof WebAssembly.Module);
		assert.equal(first.scopedCss, undefined);
		assert.ok(
			cancelledNonOk > 0,
			'expected non-ok response body to be cancelled',
		);

		failScoped = false;
		const second = await loadPrecompiledVdomWasmModules('/retry-scope/');
		assert.ok(second.lowerer instanceof WebAssembly.Module);
		assert.ok(second.scopedCss instanceof WebAssembly.Module);
		assert.ok(second.vdomCore instanceof WebAssembly.Module);
	} finally {
		globalThis.fetch = origFetch;
	}
});
