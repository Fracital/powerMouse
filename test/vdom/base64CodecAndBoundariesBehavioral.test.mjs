import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadBase64() {
	const result = await esbuild.build({
		entryPoints: ['src/base64.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { encodeBase64, decodeBase64 } = await loadBase64();

describe('base64 encodeBase64 and decodeBase64 parity', () => {
	test('matches Node Buffer.toString("base64") across small, fast-path threshold (48B), and 1000B payloads', () => {
		const lengths = [0, 1, 2, 3, 4, 7, 46, 47, 48, 49, 50, 51, 999, 1000, 1001];
		for (const len of lengths) {
			const input = new Uint8Array(len);
			for (let i = 0; i < len; i++) input[i] = (i * 73 + 19) & 0xff;
			const encoded = encodeBase64(input);
			const expected = Buffer.from(input).toString('base64');
			assert.equal(encoded, expected, `encode mismatch at length ${len}`);

			const decoded = decodeBase64(encoded);
			assert.deepEqual(
				Array.from(decoded),
				Array.from(input),
				`decode mismatch at length ${len}`,
			);
		}
	});

	test('decodes unpadded base64 strings matching standard padded output', () => {
		for (const len of [1, 2, 4, 5, 49, 50]) {
			const input = new Uint8Array(len);
			for (let i = 0; i < len; i++) input[i] = (i * 41 + 3) & 0xff;
			const unpadded = Buffer.from(input).toString('base64').replace(/=+$/, '');
			assert.deepEqual(Array.from(decodeBase64(unpadded)), Array.from(input));
		}
	});
});
