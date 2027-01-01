import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const built = esbuild.buildSync({
	entryPoints: [path.resolve('src/vdom/ScopedCSS.ts')],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { rewriteCssUrls, scopeCSS } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('rewriteCssUrls handles non-URL values, url(), image-set(), and escaped url()', () => {
	const base = 'https://example.test/css/app.css';
	const resolver = (u) => `https://proxy.test/${encodeURIComponent(u)}`;
	assert.equal(
		rewriteCssUrls('rgb(10, 20, 30)', base, resolver),
		'rgb(10, 20, 30)',
	);
	assert.equal(
		rewriteCssUrls('url(a.png)', base, resolver),
		`url("${resolver('a.png')}")`,
	);
	assert.equal(
		rewriteCssUrls('\\75 rl(b.png)', base, resolver),
		`url("${resolver('b.png')}")`,
	);
	assert.equal(
		rewriteCssUrls('image-set("c.png" 1x)', base, resolver),
		`image-set("${resolver('c.png')}" 1x)`,
	);
});

test('scopeCSS emits declarations with !important, non-URL functions, and escaped URLs accurately', () => {
	const css =
		'.a { color: rgb(1, 2, 3) !important; width: calc(100% - 10px); background: \\75 rl(x.png); }';
	const out = scopeCSS(css, {
		instanceId: 's1',
		baseUrl: 'https://example.test/css/app.css',
		resolveUrl: (u) => `https://proxy.test/${encodeURIComponent(u)}`,
	});
	assert.ok(out.css.includes('color: rgb(1, 2, 3) !important;'));
	assert.ok(out.css.includes('width: calc(100% - 10px);'));
	assert.ok(out.css.includes('https://proxy.test/x.png'));
});
