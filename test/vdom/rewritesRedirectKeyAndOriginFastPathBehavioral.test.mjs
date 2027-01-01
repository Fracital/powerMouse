import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadUrlShape() {
	const result = await esbuild.build({
		entryPoints: ['src/urlShape.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('fastHttpStripHash matches URL hash stripping and rejects unsafe inputs', async () => {
	const { fastHttpStripHash, fastCanonicalOrigin } = await loadUrlShape();
	const cases = [
		'https://example.com',
		'https://example.com/a/b?x=1#frag',
		'http://sub.example.com/path#',
		'https://example.com/a/%2e/b',
		'https://example.com/a/%2E/b',
		'https://example.com/a/%2e%2e/b',
		'https://example.com/a/.%2e/b',
		'https://example.com/a/%2e./b',
		'https://example.com/a/%2e#f',
		'https://example.com/a/%2e?x=1',
		"https://example.com/path?a='b'#frag",
		'https://example.com/a/../b',
		'https://example.com/a/./b',
		'https://example.com/a"b',
		'https://example.com/a<b>c',
		'https://example.com/a`b',
		'https://example.com/a{b}c',
		'https://example.com/a\\b',
		'https://xn--bcher-kva.example/a#h',
		'https://example.com:8443/a#h',
		'https://EXAMPLE.COM/a#h',
	];
	for (const input of cases) {
		const u = new URL(input);
		const orig = u.origin;
		u.hash = '';
		const fast = fastHttpStripHash(input);
		if (fast !== null) assert.equal(fast, u.href, `mismatch for ${input}`);
		const fastOrig = fastCanonicalOrigin(input);
		if (fastOrig !== null) assert.equal(fastOrig, orig, `origin for ${input}`);
	}
	assert.equal(fastHttpStripHash('https://example.com/a/%2e%2e/b'), null);
	assert.equal(fastHttpStripHash("https://example.com/path?a='b'"), null);
	assert.equal(fastHttpStripHash('https://example.com/a/../b'), null);
	assert.equal(
		fastHttpStripHash('https://example.com/a/b?x=1#frag'),
		'https://example.com/a/b?x=1',
	);
	assert.equal(
		fastHttpStripHash('https://example.com'),
		'https://example.com/',
	);
});
