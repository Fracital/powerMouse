import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadRewriteCSS() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { modifyCSS, rewriteCSSValueURLs, restoreCSSValueURLs, routeCSS } from './src/rewriteCSS.ts';
				export { default as StompURL } from './src/StompURL.ts';
				export { parseConfig } from './src/config.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

function makePage(mod) {
	const config = mod.parseConfig(
		{ directory: '/stomp/', codec: 'generic' },
		'k',
	);
	return new mod.StompURL(
		'https://example.test/assets/app.css',
		config.codec,
		'/stomp/',
	);
}

test('rewriteCSSValueURLs skips told.by on non-URL fast path and triggers on URL(/escape', async () => {
	const mod = await loadRewriteCSS();
	const page = makePage(mod);

	const plainTold = {};
	assert.equal(
		mod.rewriteCSSValueURLs('1px solid #fff', page, plainTold),
		'1px solid #fff',
	);
	assert.equal(plainTold.by, undefined);

	const partialTold = {};
	assert.equal(
		mod.rewriteCSSValueURLs('url(not-closed', page, partialTold),
		'url(not-closed',
	);
	// Contains "url(" so hasUrlOrEscape enters scanner path.
	assert.equal(partialTold.by, 'wasm');

	const upperTold = {};
	const upperOut = mod.rewriteCSSValueURLs('URL("hero.png")', page, upperTold);
	assert.equal(upperTold.by, 'wasm');
	assert.match(upperOut, /\/stomp\/binary\//);

	const escTold = {};
	const escOut = mod.rewriteCSSValueURLs('u\\72l("icon.svg")', page, escTold);
	assert.equal(escTold.by, 'wasm');
	assert.match(escOut, /\/stomp\/binary\//);
});

test('rewriteCSSValueURLs is idempotent, skips already-routed URLs, and handles quoted/escaped targets', async () => {
	const mod = await loadRewriteCSS();
	const page = makePage(mod);

	const once = mod.rewriteCSSValueURLs(
		'image-set(url("bg.png") 1x, url(\'a\\)b.png\') 2x)',
		page,
	);
	const twice = mod.rewriteCSSValueURLs(once, page);
	assert.equal(twice, once);
	assert.match(once, /\/stomp\/binary\//);
	assert.match(once, /#url\(\\"bg\.png\\"\)/);

	// URL already under page.directory is left as written.
	const preRouted = 'url("/stomp/binary/already-routed")';
	assert.equal(mod.rewriteCSSValueURLs(preRouted, page), preRouted);

	// Escaped URL name \55RL( routes in fallback JS path.
	const hexUrl = mod.rewriteCSSValueURLs('\\55RL(tile.webp)', page);
	assert.match(hexUrl, /\/stomp\/binary\//);

	// Non-URL string with no "(" returns immediately.
	assert.equal(mod.rewriteCSSValueURLs('transparent', page), 'transparent');
});

test('restoreCSSValueURLs restores routed tokens, honors resolve callback, and supports asWritten', async () => {
	const mod = await loadRewriteCSS();
	const page = makePage(mod);

	assert.equal(mod.restoreCSSValueURLs('color: red'), 'color: red');

	const rewritten = mod.rewriteCSSValueURLs("url('logo.png')", page);
	assert.equal(mod.restoreCSSValueURLs(rewritten), 'url("logo.png")');
	assert.equal(
		mod.restoreCSSValueURLs(rewritten, undefined, true),
		"url('logo.png')",
	);

	// resolve callback overrides token restoration and serializes with CSSOM quotes.
	const resolved = mod.restoreCSSValueURLs(
		rewritten,
		() => 'https://example.test/assets/logo.png',
	);
	assert.equal(resolved, 'url("https://example.test/assets/logo.png")');

	// Unrouted url() without #url( marker is left unchanged.
	const plain = 'url("https://example.test/raw.png")';
	assert.equal(mod.restoreCSSValueURLs(plain), plain);
});

test('modifyCSS respects lazy MAY_ROUTE fast path and routeCSS rewrites data: stylesheets', async () => {
	const mod = await loadRewriteCSS();
	const page = makePage(mod);

	const lazyTold = {};
	const plainSheet = 'body { color: black; margin: 0; }';
	assert.equal(
		mod.modifyCSS(plainSheet, page, 'stylesheet', lazyTold),
		plainSheet,
	);
	assert.equal(lazyTold.by, undefined);

	const activeTold = {};
	const sheet = '@import url("reset.css"); .a { background: url(bg.png); }';
	const out = mod.modifyCSS(sheet, page, 'stylesheet', activeTold);
	assert.equal(activeTold.by, 'wasm');
	assert.match(out, /\/stomp\/binary\//);

	// routeCSS routes regular http(s) URLs under /stomp/css/.
	const cssRes = mod.StompURL.from(
		new URL('https://example.test/assets/theme.css'),
		page,
	);
	assert.match(mod.routeCSS(cssRes, page), /^\/stomp\/css\//);

	// routeCSS rewrites inline data:text/css stylesheets via registered modifyCSS.
	const dataRes = mod.StompURL.from(
		new URL('data:text/css,.x{background:url(dot.png)}'),
		page,
	);
	const dataOut = mod.routeCSS(dataRes, page);
	assert.match(dataOut, /^data:text\/css,/);
	assert.match(decodeURIComponent(dataOut), /\/stomp\/binary\//);
});
