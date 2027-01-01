import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadAttrs() {
	const built = await esbuild.build({
		entryPoints: ['src/direct/attrs.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('httpOriginOf matches URL.origin across canonical and edge-case URLs', async () => {
	const { httpOriginOf } = await loadAttrs();

	const urls = [
		'https://example.com',
		'https://example.com/',
		'https://cdn.example.com/a/b.js?v=1#h',
		'http://sub.example.org/p',
		'https://EXAMPLE.COM/path',
		'https://example.com:443/path',
		'https://example.com:8443/path',
		'http://example.com:80/path',
		'http://example.com:8080/path',
		'http://127.0.0.1:8080/path',
		'http://0x7f.1/path',
		'https://[::1]:8443/path',
		'https://user:pass@example.com/path',
		'https://example.com./path',
		'data:text/plain,hello',
		'about:blank',
	];

	for (const url of urls) {
		assert.equal(httpOriginOf(url), new URL(url).origin, `mismatch for ${url}`);
	}

	assert.throws(() => httpOriginOf('not-a-url'), TypeError);
	assert.throws(() => httpOriginOf('http://999.999.999.999/'), TypeError);
});
