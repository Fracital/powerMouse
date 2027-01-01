import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/vdom/JsToWasm.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { compileJsToWasm, clearCompiledWasmModuleCache } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('compileJsToWasm caches compiled output by scriptUrl and source and isolates caller mutations', () => {
	clearCompiledWasmModuleCache();
	const src = 'var x = 1 + 2; console.log(x);';
	const r1 = compileJsToWasm(src, { scriptUrl: 'https://example.com/a.js' });
	const r2 = compileJsToWasm(src, { scriptUrl: 'https://example.com/a.js' });
	assert.equal(r1.wasmHash, r2.wasmHash);
	assert.deepEqual(r1.wasmBinary, r2.wasmBinary);
	assert.equal(r1.functionCount, r2.functionCount);

	// Mutating caller binary must not corrupt cached entry
	const origByte = r2.wasmBinary[0];
	r2.wasmBinary[0] ^= 0xff;
	const r3 = compileJsToWasm(src, { scriptUrl: 'https://example.com/a.js' });
	assert.equal(r3.wasmBinary[0], origByte);

	// Distinct scriptUrl gets distinct debugInfo.scriptUrl
	const r4 = compileJsToWasm(src, { scriptUrl: 'https://example.com/b.js' });
	assert.equal(r4.debugInfo.scriptUrl, 'https://example.com/b.js');
	assert.equal(r3.debugInfo.scriptUrl, 'https://example.com/a.js');

	clearCompiledWasmModuleCache();
	const r5 = compileJsToWasm(src, { scriptUrl: 'https://example.com/a.js' });
	assert.equal(r5.wasmHash, r1.wasmHash);
});
