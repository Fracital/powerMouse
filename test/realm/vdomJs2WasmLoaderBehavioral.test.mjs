import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadJs2WasmLoader() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/vdom/js2wasmLoader.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

const api = loadJs2WasmLoader();
const WASM_BYTES = fs.readFileSync(path.join(ROOT, 'src/wasm/js2wasm.wasm'));

test('js2wasmLoader initializes from bytes, compiles JS to valid WASM, and re-instantiates after reset', () => {
	api.initJs2Wasm(WASM_BYTES);

	const out1 = api.compileJsWithRust(
		'function add(a, b) { return a + b; }',
		'https://example.test/math.js',
	);
	assert.ok(out1.wasmBinary instanceof Uint8Array);
	assert.ok(out1.wasmBinary.byteLength > 8);
	assert.equal(out1.wasmBinary[0], 0x00);
	assert.equal(out1.wasmBinary[1], 0x61);
	assert.equal(out1.wasmBinary[2], 0x73);
	assert.equal(out1.wasmBinary[3], 0x6d);
	assert.ok(WebAssembly.validate(out1.wasmBinary));
	assert.ok(out1.functionCount >= 1);
	assert.ok(out1.debugInfo && typeof out1.debugInfo === 'object');

	api.resetJs2WasmInstance();

	const out2 = api.compileJsWithRust(
		'function mul(a, b) { return a * b; }',
		'https://example.test/mul.js',
	);
	assert.ok(WebAssembly.validate(out2.wasmBinary));
	assert.ok(out2.functionCount >= 1);
});

test('js2wasmLoader liftScopesWithRust handles blank input, valid functions, and syntax errors', () => {
	api.initJs2Wasm(WASM_BYTES);

	const blank = api.liftScopesWithRust('   \n\t ', 'blank-1');
	assert.deepEqual(blank, {
		code: '   \n\t ',
		lifted: false,
		fnIds: [],
	});

	const valid = api.liftScopesWithRust(
		'function greet(name) { const msg = "hi " + name; return msg; }',
		'greet-1',
	);
	assert.equal(typeof valid.code, 'string');
	assert.equal(typeof valid.lifted, 'boolean');
	assert.ok(Array.isArray(valid.fnIds));

	const badLift = api.liftScopesWithRust('function ( {', 'bad-1');
	assert.equal(badLift.lifted, false);
	assert.equal(badLift.code, 'function ( {');
	assert.deepEqual(badLift.fnIds, []);
	assert.ok(typeof badLift.reason === 'string' && badLift.reason.length > 0);

	assert.throws(
		() => api.compileJsWithRust('function ( {', 'https://example.test/bad.js'),
		Error,
	);
});
