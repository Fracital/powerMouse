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

test('rewriteCssUrls preserves absolute http/https/fragment/data/blob URLs and blocks unsafe schemes', async () => {
	const { rewriteCssUrls } = await loadScopedCSS();
	const base = 'https://example.com/assets/app.css';

	assert.equal(
		rewriteCssUrls('url(https://cdn.example/img.png)', base),
		'url("https://cdn.example/img.png")',
	);
	assert.equal(
		rewriteCssUrls('url(http://cdn.example/img.png)', base),
		'url("http://cdn.example/img.png")',
	);
	assert.equal(rewriteCssUrls('url(#grad-1)', base), 'url("#grad-1")');
	assert.equal(
		rewriteCssUrls('url(data:image/png;base64,AA==)', base),
		'url("data:image/png;base64,AA==")',
	);
	assert.equal(
		rewriteCssUrls('url(blob:https://example.com/1234)', base),
		'url("blob:https://example.com/1234")',
	);
	assert.equal(
		rewriteCssUrls('url(a.png)', base),
		'url("https://example.com/assets/a.png")',
	);
	assert.equal(
		rewriteCssUrls('url(../img/b.png)', base),
		'url("https://example.com/img/b.png")',
	);
	assert.equal(
		rewriteCssUrls('url(javascript:alert(1))', base),
		'url("data:,")',
	);
	assert.equal(
		rewriteCssUrls('url(data:text/html,<script>)', base),
		'url("data:,")',
	);
	assert.equal(
		rewriteCssUrls('url(\\6a avascript:alert(1))', base),
		'url("data:,")',
	);
});
