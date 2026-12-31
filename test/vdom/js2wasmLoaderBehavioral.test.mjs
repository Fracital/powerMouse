import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					compileJsWithRust,
					liftScopesWithRust,
					resetJs2WasmInstance,
				} from './src/vdom/js2wasmLoader.ts';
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

test('js2wasmLoader compiles JS to valid WASM, lifts scopes, and re-instantiates after reset', async () => {
	const { compileJsWithRust, liftScopesWithRust, resetJs2WasmInstance } =
		await loadModule();

	const compiled = compileJsWithRust(
		'function add(a, b) { return a + b; } add(1, 2);',
		'https://app.test/a.js',
	);
	assert.ok(compiled);
	assert.ok(compiled.wasmBinary instanceof Uint8Array);
	assert.ok(compiled.wasmBinary.byteLength > 8);
	// WASM magic header: \0asm
	assert.deepEqual(
		[...compiled.wasmBinary.slice(0, 4)],
		[0x00, 0x61, 0x73, 0x6d],
	);
	assert.equal(WebAssembly.validate(compiled.wasmBinary), true);
	assert.ok(compiled.functionCount >= 1);

	const lifted = liftScopesWithRust(
		'function work() { return 42; }',
		'script-1',
	);
	assert.ok(lifted);
	assert.equal(typeof lifted.code, 'string');
	assert.equal(typeof lifted.lifted, 'boolean');
	assert.equal(Array.isArray(lifted.fnIds), true);

	// resetJs2WasmInstance clears live instance; next call re-instantiates cleanly
	resetJs2WasmInstance();
	const compiled2 = compileJsWithRust('const x = 1;', 'https://app.test/b.js');
	assert.ok(compiled2);
	assert.equal(WebAssembly.validate(compiled2.wasmBinary), true);
});
