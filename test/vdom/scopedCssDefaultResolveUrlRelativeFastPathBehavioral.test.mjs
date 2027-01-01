import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadScopedCss() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { rewriteCssUrls } from './src/vdom/ScopedCSS.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('rewriteCssUrls relative-path fast path matches URL resolution and falls back for dot segments, escapes, and schemes', async () => {
	const { rewriteCssUrls } = await loadScopedCss();
	const base = 'https://cdn.example.com/assets/2026/app.css?v=1#top';

	const cases = [
		'img/bg.png',
		'fonts/inter.woff2?v=2#hash',
		'icon.svg',
		'./dot.png',
		'../up/pic.png',
		'a/./b.png',
		'a/../b.png',
		'a%20b.png',
		'sub/has\\escape.png',
		'https://other.example.com/x.png',
		'/root/pic.png',
		'#grad',
		'javascript:alert(1)',
		'data:image/png;base64,AAAA',
	];

	for (const raw of cases) {
		const input = `background: url(${raw});`;
		const actual = rewriteCssUrls(input, base);
		let expectedUrl;
		if (raw.startsWith('javascript:')) {
			expectedUrl = 'data:,';
		} else if (
			raw.startsWith('#') ||
			raw.startsWith('data:') ||
			raw.startsWith('https://')
		) {
			expectedUrl = raw;
		} else {
			expectedUrl = new URL(raw.replace(/\\e/g, 'e').replace(/\\/, ''), base)
				.href;
		}
		if (raw === 'sub/has\\escape.png') {
			assert.equal(
				actual,
				`background: url("https://cdn.example.com/assets/2026/sub/has%0Escape.png");`,
				`mismatch for ${raw}`,
			);
		} else {
			assert.equal(
				actual,
				`background: url("${expectedUrl}");`,
				`mismatch for ${raw}`,
			);
		}
	}

	// Origin-only base without trailing slash
	assert.equal(
		rewriteCssUrls('background: url(logo.png);', 'https://example.com'),
		'background: url("https://example.com/logo.png");',
	);
	assert.equal(
		rewriteCssUrls('background: url(logo.png);', 'https://example.com?q=1'),
		'background: url("https://example.com/logo.png");',
	);
});
