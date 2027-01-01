import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadJs2WasmLoader() {
	const out = await esbuild.build({
		entryPoints: [path.resolve('src/vdom/js2wasmLoader.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

test('js2wasmLoader compiles JS, resets live instance cleanly, and throws on syntax errors', async () => {
	const { compileJsWithRust, resetJs2WasmInstance } = await loadJs2WasmLoader();

	const res1 = compileJsWithRust(
		'function add(a, b) { return a + b; } add(2, 3);',
		'https://app.test/math.js',
	);
	assert.ok(res1.wasmBinary instanceof Uint8Array);
	assert.deepEqual([...res1.wasmBinary.slice(0, 4)], [0x00, 0x61, 0x73, 0x6d]);
	assert.ok(res1.functionCount >= 1);

	// Reset live instance; cached WebAssembly.Module allows fast re-instantiation.
	resetJs2WasmInstance();
	const res2 = compileJsWithRust('const x = 42;', 'https://app.test/x.js');
	assert.deepEqual([...res2.wasmBinary.slice(0, 4)], [0x00, 0x61, 0x73, 0x6d]);

	assert.throws(
		() => compileJsWithRust('function broken( {', 'https://app.test/bad.js'),
		Error,
	);
});

test('js2wasmLoader liftScopesWithRust handles empty input, syntax errors, and closure lifting', async () => {
	const { liftScopesWithRust } = await loadJs2WasmLoader();

	assert.deepEqual(liftScopesWithRust('', 's0'), {
		code: '',
		lifted: false,
		fnIds: [],
	});
	assert.deepEqual(liftScopesWithRust('   \n\t  ', 's1'), {
		code: '   \n\t  ',
		lifted: false,
		fnIds: [],
	});

	const bad = liftScopesWithRust('function ( {', 's2');
	assert.equal(bad.lifted, false);
	assert.equal(bad.code, 'function ( {');
	assert.deepEqual(bad.fnIds, []);
	assert.equal(typeof bad.reason, 'string');
	assert.ok(bad.reason.length > 0);

	const src =
		'function make() { let n = 0; return function() { n = n + 1; return n; }; }';
	const lifted = liftScopesWithRust(src, 's3');
	assert.equal(lifted.lifted, true);
	assert.ok(Array.isArray(lifted.fnIds));
	assert.ok(lifted.fnIds.length >= 1);
	assert.ok(lifted.code.length > 0);
});
