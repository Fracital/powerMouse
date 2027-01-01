import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFastCanonicalOrigin() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { fastCanonicalOrigin } from './src/urlShape.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return (await import(url)).fastCanonicalOrigin;
}

test('webstore isStoreURL uses fastCanonicalOrigin with exact URL fallback semantics', async () => {
	const src = fs.readFileSync('src/server/extensions/webstore.ts', 'utf8');
	assert.match(
		src,
		/import\s*\{\s*fastCanonicalOrigin\s*\}\s*from\s*'\.\.\/\.\.\/urlShape';/,
	);
	const match = src.match(
		/export function isStoreURL\(url: string\): boolean \{[\s\S]*?\n\}/,
	);
	assert.ok(match, 'expected isStoreURL definition in webstore.ts');
	assert.match(match[0], /fastCanonicalOrigin\(url\)/);

	const fastCanonicalOrigin = await loadFastCanonicalOrigin();
	let urlCalls = 0;
	const CountingURL = class extends URL {
		constructor(input) {
			urlCalls++;
			super(input);
		}
	};
	const body = match[0].replace(
		'export function isStoreURL(url: string): boolean',
		'function isStoreURL(url)',
	);
	const isStoreURL = new Function(
		'STORE_ORIGIN',
		'fastCanonicalOrigin',
		'URL',
		`${body}\nreturn isStoreURL;`,
	)('https://chromewebstore.google.com', fastCanonicalOrigin, CountingURL);

	// Fast path skips URL construction for canonical portless http(s) URLs.
	assert.equal(
		isStoreURL('https://chromewebstore.google.com/detail/abc'),
		true,
	);
	assert.equal(isStoreURL('https://chromewebstore.google.com'), true);
	assert.equal(
		isStoreURL('https://chromewebstore.google.com.evil.test/detail/abc'),
		false,
	);
	assert.equal(
		isStoreURL('http://chromewebstore.google.com/detail/abc'),
		false,
	);
	assert.equal(isStoreURL('https://example.com/a/very/long/path/here'), false);
	assert.equal(isStoreURL('https://short.test'), false);
	assert.equal(urlCalls, 0);

	// Non-canonical, userinfo, whitespace, and malformed URLs fall back cleanly.
	assert.equal(
		isStoreURL('https://CHROMEWEBSTORE.GOOGLE.COM:443/detail/abc'),
		true,
	);
	assert.equal(
		isStoreURL(' https://chromewebstore.google.com/detail/abc'),
		true,
	);
	assert.equal(
		isStoreURL('https://user:pass@chromewebstore.google.com/detail/abc'),
		true,
	);
	assert.equal(
		isStoreURL('https://chromewebstore.google.com:8443/detail/abc'),
		false,
	);
	assert.equal(
		isStoreURL('https://chromewebstore.google.com\\@evil.test/path'),
		true,
	);
	assert.equal(
		isStoreURL('https://evil.test\\@chromewebstore.google.com/path'),
		false,
	);
	assert.equal(urlCalls, 6);
});
