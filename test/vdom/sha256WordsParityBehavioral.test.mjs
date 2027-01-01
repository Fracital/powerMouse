import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadSha() {
	const result = await esbuild.build({
		entryPoints: ['src/sha.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { digest, digestBytes, sha256Hex } = await loadSha();

describe('src/sha sha256 scalar state parity', () => {
	test('sha256Hex and digest match node:crypto across empty, single-block, multi-block, and UTF-8 inputs', () => {
		const samples = [
			'',
			'abc',
			'a'.repeat(55),
			'a'.repeat(56),
			'a'.repeat(64),
			'a'.repeat(88),
			'x'.repeat(2000),
			'hello 🌍 unicode \u00e9',
		];
		for (const s of samples) {
			const expectedHex = createHash('sha256').update(s).digest('hex');
			const expectedB64 = createHash('sha256').update(s).digest('base64');
			assert.equal(sha256Hex(s), expectedHex);
			assert.equal(digest('sha256', s), expectedB64);
		}
		const bytes = new Uint8Array(130);
		for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 37 + 11) & 255;
		assert.equal(
			digestBytes('sha256', bytes),
			createHash('sha256').update(bytes).digest('base64'),
		);
	});
});
