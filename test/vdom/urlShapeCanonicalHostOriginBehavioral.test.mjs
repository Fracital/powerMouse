import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadUrlShape() {
	const built = await esbuild.build({
		entryPoints: ['src/urlShape.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('fastCanonicalHost and fastCanonicalOrigin match URL parser for canonical URLs and return null on fallbacks', async () => {
	const { fastCanonicalHost, fastCanonicalOrigin } = await loadUrlShape();

	const canonical = [
		'https://example.com',
		'https://example.com/',
		'https://cdn.example.com/a/b.js?v=1#h',
		'http://sub.example.org/p',
		'http://a.b.c-d.example.net?x=1',
	];
	for (const url of canonical) {
		const parsed = new URL(url);
		assert.equal(fastCanonicalHost(url), parsed.hostname, `host for ${url}`);
		assert.equal(fastCanonicalOrigin(url), parsed.origin, `origin for ${url}`);
	}

	const portedDns = [
		'https://example.com:443/path',
		'https://example.com:8443/path',
		'http://example.com:80/path',
	];
	for (const url of portedDns) {
		assert.equal(
			fastCanonicalHost(url),
			new URL(url).hostname,
			`expected fast host for ${url}`,
		);
		assert.equal(
			fastCanonicalOrigin(url),
			null,
			`expected null origin for ${url}`,
		);
	}
	const wsOrigins = ['ws://example.com/sock', 'wss://example.com/sock'];
	for (const url of wsOrigins) {
		assert.equal(fastCanonicalHost(url), null, `expected null host for ${url}`);
		assert.equal(
			fastCanonicalOrigin(url),
			new URL(url).origin,
			`origin for ${url}`,
		);
	}
	const fallbacks = [
		'https://EXAMPLE.COM/path',
		'http://127.0.0.1:8080/path',
		'http://0x7f.1/path',
		'https://[::1]:8443/path',
		'https://user:pass@example.com/path',
		'https://example.com./path',
		'https:///missing-host',
		'data:text/plain,hello',
		'not-a-url',
		'',
	];
	for (const url of fallbacks) {
		assert.equal(fastCanonicalHost(url), null, `expected null host for ${url}`);
		assert.equal(
			fastCanonicalOrigin(url),
			null,
			`expected null origin for ${url}`,
		);
	}
});
