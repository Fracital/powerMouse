import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFilterHeaders() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					locationURL,
					filterNativeRequestHeaders,
					filterResponseHeaders,
					browserBytes,
					REDIRECT_STATUSES,
				} from './server/filterHeaders';
				export { default as StompURL } from './StompURL';
				export { default as GenericCodec } from './Codecs';
			`,
			resolveDir: path.resolve('src'),
			sourcefile: 'filterHeadersEntry.ts',
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('filterResponseHeaders strips security/encoding headers, rewrites redirect Location, and preserves non-redirect Location', async () => {
	const {
		filterResponseHeaders,
		filterNativeRequestHeaders,
		REDIRECT_STATUSES,
		StompURL,
		GenericCodec,
	} = await loadFilterHeaders();

	assert.deepEqual(REDIRECT_STATUSES, [301, 302, 303, 307, 308]);

	const codec = new GenericCodec();
	const url = new StompURL('https://example.com/start', codec, '/stomp/id/');

	const resHeaders = new Headers({
		location: 'https://other.example/next',
		'content-type': 'text/html, text/html; charset=utf-8',
		'content-security-policy': "default-src 'self'",
		'strict-transport-security': 'max-age=31536000',
		'set-cookie': 'sid=abc; HttpOnly',
		'x-content-type-options': 'nosniff',
		'x-keep': 'yes',
	});

	const seen = [];
	const transform = (target) => {
		seen.push(target.url.href);
		return `/routed/${encodeURIComponent(target.url.href)}`;
	};

	const redirectOut = filterResponseHeaders(resHeaders, 302, url, transform);
	assert.deepEqual(seen, ['https://other.example/next']);
	assert.equal(
		redirectOut.get('location'),
		'/routed/https%3A%2F%2Fother.example%2Fnext',
	);
	assert.equal(redirectOut.get('content-security-policy'), null);
	assert.equal(redirectOut.get('strict-transport-security'), null);
	assert.equal(redirectOut.get('set-cookie'), null);
	assert.equal(redirectOut.get('x-content-type-options'), null);
	assert.equal(redirectOut.get('x-keep'), 'yes');
	assert.equal(redirectOut.get('content-type'), 'text/html; charset=utf-8');

	// 201 Created Location is preserved verbatim (not rewritten)
	const createdOut = filterResponseHeaders(resHeaders, 201, url, transform);
	assert.equal(createdOut.get('location'), 'https://other.example/next');

	// Additional filter hook runs on both request and response helpers
	const reqOut = filterNativeRequestHeaders(
		new Headers({ 'x-req': '1' }),
		url,
		(_orig, filtered) => filtered.set('x-added', '2'),
	);
	assert.equal(reqOut.get('x-req'), '1');
	assert.equal(reqOut.get('x-added'), '2');
});

test('locationURL escapes high bytes and browserBytes rewrites non-ASCII Content-Disposition', async () => {
	const { locationURL, browserBytes } = await loadFilterHeaders();
	const base = new URL('https://example.com/dir/file.txt');

	const high = locationURL('/path/\xe2\x98\x83', base);
	assert.ok(high);
	assert.equal(high.pathname, '/path/%E2%98%83');
	assert.equal(locationURL('http://[::1', base), null);

	const out = new Headers({
		'content-disposition': 'attachment; filename="r\xe9sum\xe9.pdf"',
	});
	browserBytes(out, base, false);
	const disp = out.get('content-disposition');
	assert.ok(disp);
	assert.ok(disp.includes('filename*=UTF-8'));

	const navHeaders = new Headers({ 'content-disposition': 'attachment' });
	browserBytes(navHeaders, base, true);
	assert.ok(navHeaders.get('content-disposition')?.includes('file.txt'));
});
