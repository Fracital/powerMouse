import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadCssUrl() {
	const entry = path.resolve('src/cssURL.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { isLocalURL, cssURLValue, serializeCSSURL, MAY_ROUTE } from ${JSON.stringify(entry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/cssURL.ts isLocalURL, cssURLValue, and serializeCSSURL', () => {
	it('identifies local fragment URLs and escapes quotes, backslashes, and controls in cssURLValue', async () => {
		const { isLocalURL, cssURLValue, MAY_ROUTE } = await loadCssUrl();

		assert.equal(isLocalURL('#grad'), true);
		assert.equal(isLocalURL('#'), true);
		assert.equal(isLocalURL('data:image/png;base64,aa'), false);
		assert.equal(isLocalURL('https://example.test/a.png'), false);
		assert.equal(isLocalURL(''), false);

		assert.equal(cssURLValue('a.png'), 'url("a.png")');
		assert.equal(cssURLValue('a"b\\c'), 'url("a\\"b\\\\c")');
		assert.equal(cssURLValue('a\0b\nc\x7fd'), 'url("a\uFFFDb\\a c\\7f d")');

		assert.equal(MAY_ROUTE.test('url(a.png)'), true);
		assert.equal(MAY_ROUTE.test('image-set("a.png" 1x)'), true);
		assert.equal(MAY_ROUTE.test('color: red'), false);
	});

	it('normalizes url() token quoting and unescapes CSS escapes in serializeCSSURL', async () => {
		const { serializeCSSURL } = await loadCssUrl();

		assert.equal(serializeCSSURL('url(a.png)'), 'url("a.png")');
		assert.equal(serializeCSSURL("URL(  'b.png'  )"), 'url("b.png")');
		assert.equal(serializeCSSURL('url("c\\41 d")'), 'url("cAd")');
		assert.equal(serializeCSSURL('url("bad\\0 x")'), 'url("bad\uFFFDx")');
		assert.equal(serializeCSSURL('not-a-url'), 'not-a-url');
		assert.equal(serializeCSSURL('u()'), 'u()');
	});
});
