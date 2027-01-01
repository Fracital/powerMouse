import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function load(entry) {
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('encodeCookie roundtrip, validCookie, and splitAnswer/joinAnswer cover ASCII, BMP, escapes, and chunking', async () => {
	const {
		encodeCookie,
		decodeCookie,
		validCookie,
		splitAnswer,
		joinAnswer,
		SYNC_CHUNK,
	} = await load('src/encodeCookie.ts');

	const samples = [
		'',
		'plain-ascii_123',
		'a=1; b="2"\\3\x1c\x7f\x80\xff',
		'percent %25 %u0041 \u0100 \u2603 \ud8cc \ufffd',
		'emoji \u{1f600}',
	];
	for (const s of samples) {
		assert.equal(decodeCookie(encodeCookie(s)), s);
	}

	assert.equal(validCookie('abdefghijklmnqrstuvxyz0123456789'), true);
	assert.equal(validCookie('has space'), false);
	assert.equal(validCookie('has;semi'), false);
	assert.equal(validCookie('has\u00ffhigh'), false);

	// Small answer fits in a single chunk with prefix "0,".
	const small = splitAnswer('tok', 'abc');
	assert.deepEqual(small, [['tok', '0,abc']]);
	assert.deepEqual(joinAnswer('tok=0,abc', 'tok'), {
		value: 'abc',
		names: ['tok'],
	});

	// Multi-chunk answer crosses SYNC_CHUNK boundary cleanly and ignores prefix-colliding names.
	const payload = 'x'.repeat(SYNC_CHUNK * 2 + 5);
	const parts = splitAnswer('k', payload);
	assert.equal(parts.length, 3);
	const jar = 'xk=0,wrong; ' + parts.map(([n, v]) => `${n}=${v}`).join('; ');
	const joined = joinAnswer(jar, 'k');
	assert.ok(joined);
	assert.equal(joined.value, payload);
	assert.deepEqual(joined.names, ['k', 'k0', 'k1']);
	assert.equal(joinAnswer('k=1,onlyhead', 'k'), null);
});

test('byteString pastASCII, utf8Bytes, and utf8Text roundtrip ASCII, UTF-8, emoji, and reject invalid sequences', async () => {
	const { pastASCII, utf8Bytes, utf8Text } = await load('src/byteString.ts');

	assert.equal(pastASCII('hello world'), false);
	assert.equal(pastASCII('caf\u00e9'), true);

	assert.equal(utf8Bytes('ascii'), 'ascii');
	assert.equal(utf8Text('ascii'), 'ascii');

	for (const text of ['caf\u00e9', '\u2603', '\u{1f680}']) {
		const bytes = utf8Bytes(text);
		assert.equal(utf8Text(bytes), text);
	}

	// Lone surrogate encodes as U+FFFD UTF-8 bytes.
	assert.equal(utf8Text(utf8Bytes('\ud800')), '\ufffd');
	// Invalid UTF-8 byte sequence returns null.
	assert.equal(utf8Text('\xff\xfe'), null);
	// Code unit past U+00FF is not a valid byte string.
	assert.equal(utf8Text('\u0100'), null);
});
