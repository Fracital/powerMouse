import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadBytecodeEngine() {
	const result = await esbuild.build({
		entryPoints: ['src/realm/BytecodeEngine.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { sha256Bytes } = await loadBytecodeEngine();

describe('realm/BytecodeEngine sha256Bytes parity', () => {
	test('matches node:crypto sha256 across empty, block boundaries, 64B, 1KB, and 16KB', () => {
		const lengths = [0, 1, 55, 56, 63, 64, 65, 1024, 16384];
		for (const len of lengths) {
			const input = new Uint8Array(len);
			for (let i = 0; i < len; i++) input[i] = (i * 37 + 11) & 0xff;
			const got = Buffer.from(sha256Bytes(input)).toString('hex');
			const expected = crypto.createHash('sha256').update(input).digest('hex');
			assert.equal(got, expected, `mismatch at length ${len}`);
		}
		assert.equal(
			Buffer.from(sha256Bytes('hello')).toString('hex'),
			crypto.createHash('sha256').update('hello').digest('hex'),
		);
	});
});
