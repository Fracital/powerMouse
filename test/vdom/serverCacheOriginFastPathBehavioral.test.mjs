import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCache() {
	const built = await esbuild.build({
		entryPoints: ['src/server/cache.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('MemoryCache.origin fast path matches URL.origin across canonical and edge-case keys', async () => {
	const { MemoryCache } = await loadCache();

	const cases = [
		'https://site.example cors https://cdn.example.com/a/b.js',
		'https://site.example no-cors http://sub.example.org/p?x=1#h',
		'https://site.example cors https://example.com',
		'https://site.example cors https://EXAMPLE.COM/path',
		'https://site.example cors https://example.com:443/path',
		'https://site.example cors https://example.com:8443/path',
		'https://site.example cors http://example.com:80/path',
		'https://site.example cors http://example.com:8080/path',
		'https://site.example cors http://127.0.0.1:8080/path',
		'https://site.example cors http://0x7f.1/path',
		'https://site.example cors http://999.999.999.999/path',
		'https://site.example cors https://[::1]:8443/path',
		'https://site.example cors https://user:pass@example.com/path',
		'https://site.example cors https://example.com./path',
		'https://site.example cors https:///missing-host',
		'https://site.example cors data:text/plain,hello',
		'https://site.example cors not-a-url',
		'nospaces',
		'onespace https://example.com/a',
	];

	for (const key of cases) {
		const url = key.slice(key.indexOf(' ', key.indexOf(' ') + 1) + 1);
		let expected;
		try {
			expected = new URL(url).origin;
		} catch {
			expected = null;
		}
		assert.equal(MemoryCache.origin(key), expected, `mismatch for key: ${key}`);
	}
});
