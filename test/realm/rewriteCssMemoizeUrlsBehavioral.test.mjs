import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRewriter() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { modifyCSS, rewriteCSSValueURLs } from './src/rewriteCSS.ts';
				export { default as StompURL } from './src/StompURL.ts';
				export { Base64Codec } from './src/Codecs.ts';
			`,
			resolveDir: path.resolve('.'),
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

test('modifyCSS routes duplicate url() entries identically and preserves local/data URLs', async () => {
	const { modifyCSS, rewriteCSSValueURLs, StompURL, Base64Codec } =
		await loadRewriter();
	const codec = new Base64Codec();
	const base = new StompURL(
		'https://example.test/static/app.css',
		codec,
		'/stomp/abc/',
	);

	const css = [
		'.a { background-image: url("/img/bg.png"); }',
		'.b { background-image: url("/img/bg.png"); }',
		'.c { mask: url(#clip-shape); }',
		'.d { mask: url(#clip-shape); }',
		'.e { background-image: url("data:image/gif;base64,R0lGODlhAQABAAAAACw="); }',
		'@import url("/static/theme.css");',
	].join('\n');

	const out = modifyCSS(css, base, 'stylesheet');
	const matches = out.match(/\/stomp\/abc\/[^"')]+/g) ?? [];
	assert.ok(matches.length >= 2);
	// Duplicate binary URLs must rewrite identically.
	assert.equal(matches[0], matches[1]);
	assert.match(out, /url\(#clip-shape\)/);
	assert.match(out, /data:image\/gif;base64,/);

	const val = rewriteCSSValueURLs(
		'url("/img/bg.png"), url("/img/bg.png"), url(#clip-shape)',
		base,
	);
	const valMatches = val.match(/\/stomp\/abc\/[^")]*/g) ?? [];
	assert.equal(valMatches.length, 2);
	assert.equal(valMatches[0], valMatches[1]);
});
