import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function loadCssUrls() {
	const entry = path.join(ROOT, 'src/cssURLs.ts');
	const result = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entry)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/cssURLs.ts restoreCSSValueURLs preserves unrouted, local, and data URLs and restores routed tokens', async () => {
	const { restoreCSSValueURLs } = await loadCssUrls();

	// Unrouted, local fragment, and data URLs stay intact without throwing
	assert.equal(restoreCSSValueURLs('none'), 'none');
	assert.equal(restoreCSSValueURLs('url(#gradient)'), 'url(#gradient)');
	assert.equal(restoreCSSValueURLs('url("#gradient")'), 'url("#gradient")');
	assert.equal(
		restoreCSSValueURLs('url("data:image/svg+xml,<svg/>")'),
		'url("data:image/svg+xml,<svg/>")',
	);
	assert.equal(
		restoreCSSValueURLs('url("https://cdn.example/a.png")'),
		'url("https://cdn.example/a.png")',
	);

	// Routed URL with percent-encoded kept token restores serialized form
	assert.equal(
		restoreCSSValueURLs('url("/stomp/k/binary/abc#url(%22a.png%22)")'),
		'url("a.png")',
	);

	// asWritten preserves original token formatting
	assert.equal(
		restoreCSSValueURLs(
			"url('/stomp/k/binary/abc#url(%27a.png%27)')",
			undefined,
			true,
		),
		"url('a.png')",
	);

	// Bare routed URL with escaped parens restores asWritten
	assert.equal(
		restoreCSSValueURLs('url(/stomp/k/binary/abc#url\\(bg.png\\))'),
		'url(bg.png)',
	);

	// resolve callback wins when it returns a URL
	assert.equal(
		restoreCSSValueURLs('url("/stomp/k/binary/abc#url(a.png)")', (text) =>
			text.includes('binary/abc') ? 'https://origin.example/a.png' : null,
		),
		'url("https://origin.example/a.png")',
	);

	// Mixed value: local URL stays intact, routed URL is restored
	assert.equal(
		restoreCSSValueURLs(
			'url(#mask), url("/stomp/k/binary/abc#url(sprite.png)")',
		),
		'url(#mask), url("sprite.png")',
	);
});
