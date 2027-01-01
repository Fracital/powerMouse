import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadMd5() {
	const result = await esbuild.build({
		entryPoints: ['src/rtc/md5.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { md5 } = await loadMd5();

describe('src/rtc/md5 RFC 1321 block boundary parity', () => {
	test('matches node:crypto md5 across 0, 1, 3, 14, 55, 56, 63, 64, 65, and 129 bytes', () => {
		for (const len of [0, 1, 3, 14, 55, 56, 63, 64, 65, 129]) {
			const input = new Uint8Array(len);
			for (let i = 0; i < len; i++) input[i] = (i * 37 + 13) & 0xff;
			const expected = createHash('md5').update(input).digest();
			const actual = md5(input);
			assert.deepEqual(
				Array.from(actual),
				Array.from(expected),
				`md5 mismatch at length ${len}`,
			);
		}
	});
});
