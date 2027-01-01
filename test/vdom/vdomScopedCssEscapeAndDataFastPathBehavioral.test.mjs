import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadScopedCSS() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/ScopedCSS.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('defaultResolveUrl fast-paths resolved http/https URLs while blocking unsafe non-http base resolutions', async () => {
	const { rewriteCssUrls } = await loadScopedCSS();
	assert.equal(
		rewriteCssUrls('url(../img/logo.png)', 'https://example.com/css/app.css'),
		'url("https://example.com/img/logo.png")',
	);
	assert.equal(
		rewriteCssUrls('url(icon.svg)', 'http://example.com/static/'),
		'url("http://example.com/static/icon.svg")',
	);
	assert.equal(
		rewriteCssUrls('url(//cdn.example.com/a.webp)', 'https://example.com/'),
		'url("https://cdn.example.com/a.webp")',
	);
	assert.equal(
		rewriteCssUrls('url(vbscript:msgbox(1))', 'https://example.com/'),
		'url("data:,")',
	);
	assert.equal(
		rewriteCssUrls('url(data:image/svg+xml,<svg/>)', 'https://example.com/'),
		'url("data:image/svg+xml,<svg/>")',
	);
	assert.equal(
		rewriteCssUrls(
			'url(data:text/javascript,alert(1))',
			'https://example.com/',
		),
		'url("data:,")',
	);
});
