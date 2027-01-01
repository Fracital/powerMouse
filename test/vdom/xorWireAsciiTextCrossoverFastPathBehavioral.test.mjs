import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const built = esbuild.buildSync({
	entryPoints: [path.resolve('src/xorWire.ts')],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { asciiText } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('asciiText matches String.fromCharCode across the 48B and 512B crossovers', () => {
	const lengths = [
		0, 1, 2, 3, 4, 5, 15, 31, 32, 47, 48, 49, 64, 128, 256, 511, 512, 513, 2048,
	];
	for (const len of lengths) {
		const bytes = new Uint8Array(len + 5);
		let expected = '';
		for (let i = 0; i < len; i++) {
			const code = 32 + (i % 95);
			bytes[i] = code;
			expected += String.fromCharCode(code);
		}
		bytes.fill(0x78, len);
		assert.equal(
			asciiText(bytes.subarray(0, len)),
			expected,
			`full len=${len}`,
		);
		assert.equal(asciiText(bytes, len), expected, `bounded len=${len}`);
	}
});

test('asciiText handles SharedArrayBuffer-backed views without throwing', () => {
	const sab = new SharedArrayBuffer(128);
	const view = new Uint8Array(sab);
	let expected = '';
	for (let i = 0; i < view.length; i++) {
		const code = 65 + (i % 26);
		view[i] = code;
		expected += String.fromCharCode(code);
	}
	assert.equal(asciiText(view), expected);
	assert.equal(asciiText(view, 64), expected.slice(0, 64));
});
