import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const cssUrlsEntry = path.resolve('src/cssURLs.ts');
	const stompUrlEntry = path.resolve('src/StompURL.ts');
	const codecsEntry = path.resolve('src/Codecs.ts');
	const res = await esbuild.build({
		stdin: {
			contents: [
				`export { rewriteCSSValueURLs, restoreCSSValueURLs, preserveValue, originalOf } from ${JSON.stringify(cssUrlsEntry)};`,
				`export { default as StompURL } from ${JSON.stringify(stompUrlEntry)};`,
				`export { Base64Codec } from ${JSON.stringify(codecsEntry)};`,
			].join('\n'),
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

function makeBase(StompURL, Base64Codec) {
	return new StompURL(
		'https://example.test/page/index.html',
		new Base64Codec(),
		'/stomp/abc/',
	);
}

describe('src/cssURLs.ts rewriteCSSValueURLs and restoreCSSValueURLs', () => {
	it('takes the fast path on values without url tokens and leaves local/data URLs intact', async () => {
		const { rewriteCSSValueURLs, restoreCSSValueURLs, StompURL, Base64Codec } =
			await loadModules();
		const base = makeBase(StompURL, Base64Codec);

		assert.equal(rewriteCSSValueURLs('none', base), 'none');
		assert.equal(rewriteCSSValueURLs('1px solid red', base), '1px solid red');
		assert.equal(rewriteCSSValueURLs('url(#grad)', base), 'url(#grad)');
		assert.equal(
			rewriteCSSValueURLs('url(data:image/png;base64,AAAA)', base),
			'url(data:image/png;base64,AAAA)',
		);

		assert.equal(restoreCSSValueURLs('none'), 'none');
		assert.equal(restoreCSSValueURLs('url(#grad)'), 'url(#grad)');
	});

	it('rewrites url() values idempotently and restores original tokens', async () => {
		const { rewriteCSSValueURLs, restoreCSSValueURLs, StompURL, Base64Codec } =
			await loadModules();
		const base = makeBase(StompURL, Base64Codec);

		const input = 'image-set(url("bg.png") 1x, url(\'bg2.png\') 2x)';
		const once = rewriteCSSValueURLs(input, base);
		assert.ok(once.includes('/stomp/abc/binary/'));
		assert.ok(once.includes('#url(\\"bg.png\\")'));

		// Idempotent on second rewrite pass.
		const twice = rewriteCSSValueURLs(once, base);
		assert.equal(twice, once);

		// Restores browser-serialized url("...") tokens.
		const restored = restoreCSSValueURLs(once);
		assert.equal(restored, 'image-set(url("bg.png") 1x, url("bg2.png") 2x)');
	});
});
