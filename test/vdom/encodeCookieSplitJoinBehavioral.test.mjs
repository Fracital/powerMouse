import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/encodeCookie.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const {
	SYNC_CHUNK,
	validCookie,
	encodeCookie,
	decodeCookie,
	splitAnswer,
	joinAnswer,
} = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#encode-cookie-w769`
);

test('encodeCookie and decodeCookie roundtrip ASCII, percent escapes, punctuation, and Unicode', () => {
	const samples = [
		'',
		'simple-value_123',
		'hello world; a=1, b=2',
		'100% encoded %20 %u0041',
		'c_p_o_w_!#$%&()*+-./:<>?@[]^_`{|}~',
		'cafe \u00e9 \u4e2d\u6587 \ud83d\ude80',
	];

	for (const sample of samples) {
		const encoded = encodeCookie(sample);
		assert.equal(decodeCookie(encoded), sample);
	}
	assert.equal(validCookie(encodeCookie('simple-value_123')), true);

	assert.equal(validCookie('has space'), false);
	assert.equal(validCookie('has;semi'), false);
	assert.equal(validCookie('\u4e2d'), false);
});

test('splitAnswer and joinAnswer roundtrip boundary lengths and reject incomplete cookies', () => {
	assert.equal(SYNC_CHUNK, 4000);
	const lengths = [0, 1, 100, 3994, 3995, 4000, 4001, 12017];
	for (const len of lengths) {
		const payload = 'a'.repeat(len);
		const parts = splitAnswer('ans', payload);
		assert.ok(parts.length >= 1);
		assert.equal(parts[parts.length - 1][0], 'ans');
		const cookieHeader = parts.map(([k, v]) => `${k}=${v}`).join('; ');
		const joined = joinAnswer(cookieHeader, 'ans');
		assert.ok(joined, `expected joined answer for length ${len}`);
		assert.equal(joined.value, payload);
		assert.equal(joined.names.length, parts.length);
		assert.equal(joined.names[0], 'ans');

		if (parts.length > 1) {
			const missingChunk = parts
				.slice(1)
				.map(([k, v]) => `${k}=${v}`)
				.join('; ');
			assert.equal(joinAnswer(missingChunk, 'ans'), null);
		}
	}

	assert.equal(joinAnswer('other=1', 'ans'), null);
	assert.equal(joinAnswer('ans=badcount', 'ans'), null);
	assert.equal(joinAnswer('ans=x,abc', 'ans'), null);
	assert.equal(joinAnswer('xans=0,wrong; ans=0,right', 'ans')?.value, 'right');
});
