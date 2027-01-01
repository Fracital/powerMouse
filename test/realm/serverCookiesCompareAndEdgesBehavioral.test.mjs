import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCookies() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/server/Cookies.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

const mockSuffix = (host) => {
	if (host.endsWith('.com')) return 'com';
	if (host.endsWith('.example')) return 'example';
	return null;
};

test('compareCookies sorts longer paths first, then earlier creation', async () => {
	const { compareCookies } = await loadCookies();

	const list = [
		{ name: 'short', path: '/', created: 1 },
		{ name: 'longLate', path: '/a/b', created: 20 },
		{ name: 'longEarly', path: '/a/b', created: 5 },
		{ name: 'mid', path: '/a', created: 2 },
	];
	list.sort(compareCookies);
	assert.deepEqual(
		list.map((c) => c.name),
		['longEarly', 'longLate', 'mid', 'short'],
	);
});

test('parseCookie handles Max-Age=-1, nameless cookies, whitespace trimming, and CRLF truncation', async () => {
	const { parseCookie } = await loadCookies();
	const url = new URL('https://app.example/dir/page');
	const now = 1_700_000_000_000;

	// Max-Age=-1 expires immediately
	const expired = parseCookie('a=1; Max-Age=-1', url, now, mockSuffix);
	assert.ok(expired);
	assert.ok(expired.expires !== null && expired.expires <= now);

	// Nameless cookies (=val and bare value)
	const eqVal = parseCookie('=bare', url, now, mockSuffix);
	assert.ok(eqVal);
	assert.equal(eqVal.name, '');
	assert.equal(eqVal.value, 'bare');

	const onlyVal = parseCookie('onlyval', url, now, mockSuffix);
	assert.ok(onlyVal);
	assert.equal(onlyVal.name, '');
	assert.equal(onlyVal.value, 'onlyval');

	// Whitespace trimming
	const trimmed = parseCookie('  k = v  ;  Path=/  ', url, now, mockSuffix);
	assert.ok(trimmed);
	assert.equal(trimmed.name, 'k');
	assert.equal(trimmed.value, 'v');
	assert.equal(trimmed.path, '/');

	// CRLF truncation
	const crlf = parseCookie('a=1\r\nSet-Cookie: evil=2', url, now, mockSuffix);
	assert.ok(crlf);
	assert.equal(crlf.name, 'a');
	assert.equal(crlf.value, '1');
});
