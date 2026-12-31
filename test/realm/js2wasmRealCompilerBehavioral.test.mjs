import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	stdin: {
		contents: `
			export {
				initJs2Wasm,
				resetJs2WasmInstance,
				compileJsWithRust,
				liftScopesWithRust,
			} from './src/vdom/js2wasmLoader.ts';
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
	initJs2Wasm,
	resetJs2WasmInstance,
	compileJsWithRust,
	liftScopesWithRust,
} = mod;

describe('src/vdom/js2wasmLoader.ts real js2wasm.wasm behavioral', () => {
	test('compileJsWithRust emits valid wasm binary and throws on syntax errors', () => {
		const wasmPath = [
			'dist/js2wasm.wasm',
			'assets/js2wasm.wasm',
			'src/wasm/js2wasm.wasm',
		].find((p) => fs.existsSync(p));
		assert.ok(wasmPath, 'expected real js2wasm.wasm binary to exist');
		const raw = fs.readFileSync(wasmPath);
		initJs2Wasm(raw);

		const result = compileJsWithRust(
			'var greeting = "hello"; function add(a, b) { return a + b; } add(1, 2);',
			'https://example.test/app.js',
		);
		assert.ok(result.wasmBinary instanceof Uint8Array);
		assert.ok(result.wasmBinary.byteLength > 8);
		assert.deepEqual(
			Array.from(result.wasmBinary.slice(0, 4)),
			[0x00, 0x61, 0x73, 0x6d],
		);
		assert.equal(typeof result.functionCount, 'number');
		assert.ok(result.functionCount >= 1);
		assert.equal(typeof result.staticStringCount, 'number');
		assert.equal(typeof result.initialHeapTop, 'number');
		assert.ok(result.debugInfo && typeof result.debugInfo === 'object');
		assert.equal(WebAssembly.validate(result.wasmBinary), true);

		assert.throws(() =>
			compileJsWithRust('function broken( {', 'https://example.test/bad.js'),
		);
	});

	test('resetJs2WasmInstance reuses cached module for liftScopesWithRust and compileJsWithRust', () => {
		const wasmPath = [
			'dist/js2wasm.wasm',
			'assets/js2wasm.wasm',
			'src/wasm/js2wasm.wasm',
		].find((p) => fs.existsSync(p));
		assert.ok(wasmPath, 'expected real js2wasm.wasm binary to exist');
		initJs2Wasm(fs.readFileSync(wasmPath));
		resetJs2WasmInstance();

		const empty = liftScopesWithRust('   ', 'empty-script');
		assert.deepEqual(empty, { code: '   ', lifted: false, fnIds: [] });

		const lifted = liftScopesWithRust(
			'function counter() { let n = 0; return () => ++n; }',
			'counter-script',
		);
		assert.equal(typeof lifted.code, 'string');
		assert.equal(typeof lifted.lifted, 'boolean');
		assert.ok(Array.isArray(lifted.fnIds));

		const compiled = compileJsWithRust(
			'var value = 42; function double(x) { return x * 2; } double(value);',
			'https://example.test/mod.js',
		);
		assert.equal(WebAssembly.validate(compiled.wasmBinary), true);
	});
});
