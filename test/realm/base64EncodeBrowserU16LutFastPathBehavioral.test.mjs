import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadBrowserBase64() {
	const built = await esbuild.build({
		entryPoints: ['src/base64.ts'],
		bundle: true,
		format: 'cjs',
		platform: 'neutral',
		write: false,
	});
	const RealBuffer = Buffer;
	const desc = Object.getOwnPropertyDescriptor(globalThis, 'Buffer');
	const fn = new Function('module', 'exports', built.outputFiles[0].text);
	const mod = { exports: {} };
	Object.defineProperty(globalThis, 'Buffer', {
		value: undefined,
		configurable: true,
		writable: true,
	});
	try {
		fn(mod, mod.exports);
	} finally {
		if (desc) {
			Object.defineProperty(globalThis, 'Buffer', desc);
		} else {
			Object.defineProperty(globalThis, 'Buffer', {
				value: RealBuffer,
				configurable: true,
				writable: true,
			});
		}
	}
	return { ...mod.exports, RealBuffer };
}

test('base64 browser fallback encodes with Uint16Array pair LUT and matches Buffer across padding and sizes', async () => {
	const src = readFileSync('src/base64.ts', 'utf8');
	assert.ok(src.includes('getAlphabetPairU16'));
	assert.ok(!src.includes('getAlphabetPairs('));

	const { encodeBase64, decodeBase64, RealBuffer } = await loadBrowserBase64();
	const sizes = [
		0, 1, 2, 3, 47, 48, 49, 50, 51, 52, 511, 512, 513, 4096, 16385, 65536,
		220000,
	];
	for (const size of sizes) {
		const bytes = new Uint8Array(size);
		for (let i = 0; i < size; i++) {
			bytes[i] = (i * 73 + 19) & 255;
		}
		const expected = RealBuffer.from(bytes).toString('base64');
		const got = encodeBase64(bytes);
		assert.equal(got, expected, `encode mismatch at size=${size}`);
		assert.deepEqual(
			decodeBase64(got),
			bytes,
			`decode mismatch at size=${size}`,
		);
	}

	// Verify subarray byteOffset handling
	const outer = new Uint8Array(600);
	for (let i = 0; i < outer.length; i++) outer[i] = (i * 31 + 7) & 255;
	const sub = outer.subarray(17, 518);
	assert.equal(
		encodeBase64(sub),
		RealBuffer.from(sub.buffer, sub.byteOffset, sub.byteLength).toString(
			'base64',
		),
	);
});
