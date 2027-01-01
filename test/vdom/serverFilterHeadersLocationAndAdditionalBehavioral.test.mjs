import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const fh = await esbuild.build({
		entryPoints: [path.resolve('src/server/filterHeaders.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const su = await esbuild.build({
		entryPoints: [path.resolve('src/StompURL.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const load = (code) =>
		import(
			'data:text/javascript;base64,' + Buffer.from(code).toString('base64')
		);
	const [filterHeaders, stompUrlMod] = await Promise.all([
		load(fh.outputFiles[0].text),
		load(su.outputFiles[0].text),
	]);
	return { ...filterHeaders, StompURL: stompUrlMod.default };
}

test('filterNativeRequestHeaders clones headers and runs additionalFilter', async () => {
	const { filterNativeRequestHeaders, StompURL } = await loadModules();
	const src = new Headers({ 'x-a': '1', accept: '*/*' });
	const url = new StompURL(
		'https://example.com/page',
		{ encode: (s) => s, decode: (s) => s },
		'/stomp/',
	);
	const out = filterNativeRequestHeaders(src, url, (orig, filtered, u) => {
		assert.equal(orig.get('x-a'), '1');
		assert.equal(u.url.href, 'https://example.com/page');
		filtered.set('x-extra', 'yes');
		filtered.delete('x-a');
	});
	assert.equal(out.get('x-a'), null);
	assert.equal(out.get('x-extra'), 'yes');
	assert.equal(src.get('x-a'), '1');
});

test('filterResponseHeaders leaves unroutable Location intact, invokes additionalFilter, and exports REDIRECT_STATUSES', async () => {
	const { REDIRECT_STATUSES, filterResponseHeaders, locationURL, StompURL } =
		await loadModules();

	assert.deepEqual(REDIRECT_STATUSES, [301, 302, 303, 307, 308]);

	// High-byte Location escaping vs invalid URL
	const base = new URL('https://example.com/dir/page');
	const snowman = locationURL('/path/\xe2\x98\x83', base);
	assert.equal(snowman?.href, 'https://example.com/path/%E2%98%83');
	assert.equal(
		locationURL('/raw/\xff', base)?.href,
		'https://example.com/raw/%FF',
	);
	assert.equal(locationURL('http://[invalid', base), null);

	// transformRoute throwing leaves Location as sent
	const url = new StompURL(
		'https://example.com/old',
		{ encode: (s) => s, decode: (s) => s },
		'/stomp/',
	);
	const orig = new Headers({
		location: 'https://other.test/new',
		'content-type': 'not-a-mime, also-bad',
	});
	let sawAdditional = false;
	const filtered = filterResponseHeaders(
		orig,
		302,
		url,
		() => {
			throw new Error('unroutable');
		},
		(_orig, out) => {
			sawAdditional = true;
			out.set('x-after', '1');
		},
	);
	assert.equal(sawAdditional, true);
	assert.equal(filtered.get('location'), 'https://other.test/new');
	assert.equal(filtered.get('content-type'), 'not-a-mime');
	assert.equal(filtered.get('x-after'), '1');

	// Non-redirect keeps Location untouched even when transformRoute would rewrite it
	const nonRedir = filterResponseHeaders(
		new Headers({ location: 'https://other.test/created' }),
		201,
		url,
		() => '/stomp/rewritten',
	);
	assert.equal(nonRedir.get('location'), 'https://other.test/created');
});
