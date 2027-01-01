import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadEncodeCookie() {
	const entry = path.resolve('src/encodeCookie.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('encodeCookie/decodeCookie roundtrip bytes, literal %, BMP, surrogates, and validCookie', async () => {
	const { validCookie, encodeCookie, decodeCookie } = await loadEncodeCookie();

	assert.equal(validCookie(''), true);
	assert.equal(validCookie('abdefgh123'), true);
	assert.equal(validCookie(' '), false);
	assert.equal(validCookie(';'), false);
	assert.equal(validCookie('='), false);
	assert.equal(validCookie('\u00e9'), false);

	// Empty and already-valid ASCII return fast path
	assert.equal(encodeCookie(''), '');
	assert.equal(decodeCookie(''), '');
	assert.equal(encodeCookie('abdef123'), 'abdef123');
	assert.equal(decodeCookie('abdef123'), 'abdef123');

	// Full 0x00..0xff byte range
	const allBytes = Array.from({ length: 256 }, (_, i) =>
		String.fromCharCode(i),
	).join('');
	const encBytes = encodeCookie(allBytes);
	assert.ok(!encBytes.includes(';'));
	assert.equal(decodeCookie(encBytes), allBytes);

	// Literal %, %u escape confusion, BMP, surrogate pair, and lone surrogate
	const tricky = '100% %u0041 \u00ff \u0100 \u4e2d \ufffd \u{1f600} \ud800';
	const encTricky = encodeCookie(tricky);
	assert.equal(decodeCookie(encTricky), tricky);
	assert.equal(decodeCookie('%u0041%u4E2D%42%6f'), 'A\u4e2dBo');
});

test('splitAnswer and joinAnswer handle exact chunk boundaries, partial states, and prefix isolation', async () => {
	const { SYNC_CHUNK, splitAnswer, joinAnswer } = await loadEncodeCookie();

	const singleExact = 'a'.repeat(SYNC_CHUNK - 6);
	const singleCookies = splitAnswer('req', singleExact);
	assert.equal(singleCookies.length, 1);
	assert.equal(singleCookies[0][0], 'req');
	assert.equal(singleCookies[0][1], `0,${singleExact}`);

	// One char past single-cookie limit forces 2 cookies with main cookie last
	const twoMin = 'b'.repeat(SYNC_CHUNK - 5);
	const twoCookies = splitAnswer('req', twoMin);
	assert.equal(twoCookies.length, 2);
	assert.equal(twoCookies[0][0], 'req0');
	assert.equal(twoCookies[1][0], 'req');
	const cookieHeader = twoCookies.map(([k, v]) => `${k}=${v}`).join('; ');
	const joined = joinAnswer(cookieHeader, 'req');
	assert.ok(joined !== null);
	assert.equal(joined.value, twoMin);
	assert.deepEqual(joined.names, ['req', 'req0']);

	// Prefix collision must not match
	assert.equal(joinAnswer('myreq=0,bad; req=0,good', 'req')?.value, 'good');

	// Missing chunk or malformed header count returns null
	assert.equal(joinAnswer('other=1', 'req'), null);
	assert.equal(joinAnswer('req=1,headonly', 'req'), null);
	assert.equal(joinAnswer('req=nocomma', 'req'), null);
	assert.equal(joinAnswer('req=,emptycount', 'req'), null);
	assert.equal(joinAnswer('req=1x,badcount', 'req'), null);
});
