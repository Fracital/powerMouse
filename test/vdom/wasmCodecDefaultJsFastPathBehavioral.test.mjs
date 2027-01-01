import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const built = esbuild.buildSync({
	stdin: {
		contents: `
			export {
				codecInModule,
				codecParts,
				openText,
				ownCodec,
				sealText,
				shareCodec,
			} from './src/wasm/codec.ts';
			export { codecInstance } from './src/wasm/codecInstance.ts';
		`,
		resolveDir: path.resolve('.'),
		loader: 'ts',
	},
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const {
	codecInModule,
	codecInstance,
	codecParts,
	openText,
	ownCodec,
	sealText,
	shareCodec,
} = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('wasm/codec defaults to pure JS xorWire even when codec.wasm bytes are available', () => {
	const wasmBytes = fs
		.readFileSync(path.resolve('dist/codec.wasm'))
		.toString('base64url');
	let bytesReads = 0;
	codecParts.bytes = () => {
		bytesReads++;
		return wasmBytes;
	};

	assert.equal(codecInModule(), false);
	assert.equal(ownCodec(), null);
	assert.equal(bytesReads, 0);

	const exportsOf = Object.getOwnPropertyDescriptor(
		WebAssembly.Instance.prototype,
		'exports',
	).get;
	const bufferOf = Object.getOwnPropertyDescriptor(
		WebAssembly.Memory.prototype,
		'buffer',
	).get;
	const wasmBackend = codecInstance(
		wasmBytes,
		'test',
		WebAssembly.Module,
		WebAssembly.Instance,
		exportsOf,
		bufferOf,
		Uint8Array,
	);
	assert.ok(wasmBackend);

	const a = 0x12345678;
	const b = 0x9abcdef0;
	const samples = [
		'',
		'https://example.com/path?a=1&b=2',
		'https://example.com/\u00e9\u4e2d\u6587\ud83d\ude00',
		'https://example.com/long/' + 'x'.repeat(17000),
	];
	for (const input of samples) {
		const jsSealed = sealText(input, a, b);
		const wasmSealed = wasmBackend.seal(input, a, b);
		assert.equal(jsSealed, wasmSealed);
		assert.equal(openText(jsSealed, a, b), input);
		assert.equal(wasmBackend.open(jsSealed, a, b), input);
	}
	assert.equal(bytesReads, 0);

	// Explicit shareCodec still takes precedence when registered.
	assert.equal(
		shareCodec(() => wasmBackend),
		true,
	);
	assert.equal(codecInModule(), true);
	assert.equal(sealText(samples[1], a, b), wasmBackend.seal(samples[1], a, b));
});
