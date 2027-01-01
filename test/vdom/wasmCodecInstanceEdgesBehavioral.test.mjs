import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCodecInstance() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { codecInstance } from './src/wasm/codecInstance.ts';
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

test('codecInstance returns null on invalid base64url bytes', async () => {
	const { codecInstance } = await loadCodecInstance();
	const exportsOf = Object.getOwnPropertyDescriptor(
		WebAssembly.Instance.prototype,
		'exports',
	).get;
	const bufferOf = Object.getOwnPropertyDescriptor(
		WebAssembly.Memory.prototype,
		'buffer',
	).get;

	assert.equal(
		codecInstance(
			'not!valid!b64',
			'test',
			WebAssembly.Module,
			WebAssembly.Instance,
			exportsOf,
			bufferOf,
			Uint8Array,
		),
		null,
	);
});

test('codecInstance seals and opens ASCII, UTF-16, and >16KB payloads with real codec.wasm', async () => {
	const wasmPath = 'dist/codec.wasm';
	if (!fs.existsSync(wasmPath)) return;
	const { codecInstance } = await loadCodecInstance();
	const wasmBytes = fs.readFileSync(wasmPath);
	const b64url = wasmBytes
		.toString('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '');

	const exportsOf = Object.getOwnPropertyDescriptor(
		WebAssembly.Instance.prototype,
		'exports',
	).get;
	const bufferOf = Object.getOwnPropertyDescriptor(
		WebAssembly.Memory.prototype,
		'buffer',
	).get;

	const backend = codecInstance(
		b64url,
		'b1',
		WebAssembly.Module,
		WebAssembly.Instance,
		exportsOf,
		bufferOf,
		Uint8Array,
	);
	assert.ok(backend);
	assert.equal(backend.build, 'b1');

	const samples = [
		'',
		'https://example.com/path?a=1&b=2#h',
		'https://example.com/unicode/\u4e2d\u6587/\u{1f600}',
		'https://example.com/' + 'a'.repeat(20000),
	];

	for (const sample of samples) {
		const sealed = backend.seal(sample, 0x1234, 0x5678);
		assert.equal(backend.open(sealed, 0x1234, 0x5678), sample);
	}

	// Non-ASCII / invalid base64 input returns null.
	assert.equal(backend.open('bad!char', 0x1234, 0x5678), null);
	assert.equal(backend.open('\u00e9', 0x1234, 0x5678), null);
});
