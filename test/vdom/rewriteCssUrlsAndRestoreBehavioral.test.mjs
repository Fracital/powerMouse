import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { XORCodec } from './src/Codecs.ts';
				export { default as StompURL } from './src/StompURL.ts';
				export { modifyCSS, rewriteCSSValueURLs, restoreCSSValueURLs } from './src/rewriteCSS.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('rewriteCSSValueURLs and modifyCSS route relative url() and preserve data/fragment URLs', async () => {
	const { XORCodec, StompURL, modifyCSS, rewriteCSSValueURLs } =
		await loadModules();
	const codec = new XORCodec('k');
	const base = new StompURL(
		'https://example.com/styles/app.css',
		codec,
		'/stomp/t1/',
	);

	// Declaration with no URL returns unchanged.
	const plain = 'color: red; margin: 0;';
	assert.equal(modifyCSS(plain, base, 'declarationList'), plain);

	// Relative url() is routed through /stomp/t1/binary/.
	const routed = rewriteCSSValueURLs('url("../img/logo.png")', base);
	assert.ok(routed.includes('/stomp/t1/binary/'), routed);
	assert.ok(routed.includes('#url('), routed);

	// Hash fragment and data: URLs stay untouched.
	const frag = 'url("#clip-shape")';
	assert.equal(rewriteCSSValueURLs(frag, base), frag);

	const dataUrl = 'url("data:image/svg+xml,<svg/>")';
	assert.equal(rewriteCSSValueURLs(dataUrl, base), dataUrl);

	// Escaped quote inside url() value still routes.
	const css =
		'.a { background: url("/bg.png"); } .b { clip-path: url("#mask"); }';
	const out = modifyCSS(css, base, 'stylesheet');
	assert.ok(out.includes('/stomp/t1/binary/'), out);
	assert.ok(out.includes('url("#mask")'), out);
});

test('restoreCSSValueURLs restores original CSS url() token after routing', async () => {
	const { XORCodec, StompURL, rewriteCSSValueURLs, restoreCSSValueURLs } =
		await loadModules();
	const codec = new XORCodec('k');
	const base = new StompURL(
		'https://example.com/dir/page.html',
		codec,
		'/stomp/t2/',
	);

	const original = 'url("../assets/hero.webp")';
	const rewritten = rewriteCSSValueURLs(original, base);
	assert.ok(rewritten.includes('/stomp/t2/binary/'), rewritten);
	assert.equal(restoreCSSValueURLs(rewritten, undefined, true), original);
});
