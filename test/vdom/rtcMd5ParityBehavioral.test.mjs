import assert from 'node:assert/strict';
import crypto from 'node:crypto';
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

describe('rtc/md5 parity against node:crypto', () => {
	test('matches node:crypto md5 across block boundaries and sizes up to 16KB', () => {
		const lengths = [
			0, 1, 2, 3, 4, 7, 15, 16, 48, 54, 55, 56, 57, 63, 64, 65, 119, 120, 127,
			128, 129, 255, 256, 1024, 4096, 16384,
		];
		for (const len of lengths) {
			const input = new Uint8Array(len);
			for (let i = 0; i < len; i++) input[i] = (i * 31 + 17) & 0xff;
			const got = Buffer.from(md5(input)).toString('hex');
			const expected = crypto.createHash('md5').update(input).digest('hex');
			assert.equal(got, expected, `mismatch at length ${len}`);
		}
	});

	test('returns independent Uint8Array output buffers across sequential calls', () => {
		const a = md5(new Uint8Array([1, 2, 3]));
		const aHex = Buffer.from(a).toString('hex');
		const b = md5(new Uint8Array([4, 5, 6, 7]));
		assert.notEqual(a, b);
		assert.equal(Buffer.from(a).toString('hex'), aHex);
		assert.equal(
			Buffer.from(b).toString('hex'),
			crypto
				.createHash('md5')
				.update(new Uint8Array([4, 5, 6, 7]))
				.digest('hex'),
		);
	});
});
