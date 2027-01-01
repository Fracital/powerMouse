import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/vdom/ScopedCSS.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { rewriteCssUrls } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('rewriteCssUrls defaultResolveUrl canonical http/https fast path matches URL resolution', () => {
	const base = 'https://www.example.com/app/styles.css';

	// Canonical HTTPS and HTTP CDN URLs return verbatim
	assert.equal(
		rewriteCssUrls(
			'url(https://cdn.example.com/assets/hero.webp?v=2#frag)',
			base,
		),
		'url("https://cdn.example.com/assets/hero.webp?v=2#frag")',
	);
	assert.equal(
		rewriteCssUrls('url(http://static.example.org/font.woff2)', base),
		'url("http://static.example.org/font.woff2")',
	);

	// Fallback cases must still normalize identically via new URL()
	assert.equal(
		rewriteCssUrls('url(https://CDN.EXAMPLE.COM/img.png)', base),
		'url("https://cdn.example.com/img.png")',
	);
	assert.equal(
		rewriteCssUrls('url(https://cdn.example.com:443/img.png)', base),
		'url("https://cdn.example.com/img.png")',
	);
	assert.equal(
		rewriteCssUrls('url(https://cdn.example.com/a/../b.png)', base),
		'url("https://cdn.example.com/b.png")',
	);
	assert.equal(
		rewriteCssUrls('url(https://cdn.example.com)', base),
		'url("https://cdn.example.com/")',
	);
	assert.equal(
		rewriteCssUrls('url(/local/logo.svg)', base),
		'url("https://www.example.com/local/logo.svg")',
	);
	assert.equal(
		rewriteCssUrls('url(javascript:alert(1))', base),
		'url("data:,")',
	);
});
