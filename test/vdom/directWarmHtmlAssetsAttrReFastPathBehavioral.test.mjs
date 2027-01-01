import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadDirect() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { createDirectLoaderSync } from './src/direct/index.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('DirectLoader warmHtmlAssets resolves script, stylesheet, and lazy image URLs using precompiled attr regexes', async () => {
	const { createDirectLoaderSync } = await loadDirect();
	const loader = createDirectLoaderSync({
		transport: {
			async request() {
				throw new Error('unexpected transport call');
			},
		},
	});
	const seen = [];
	loader.fetchScript = async (url, isMod) => {
		seen.push(['script', url, isMod]);
	};
	loader.fetchStylesheet = async (url) => {
		seen.push(['style', url]);
	};
	loader.fetchRaw = async (url) => {
		seen.push(['raw', url]);
	};

	const html = [
		'<script type="module" src="/app.js"></script>',
		"<script src='/legacy.js'></script>",
		'<script src=data:text/javascript,1></script>',
		'<link rel="stylesheet" href="/main.css">',
		'<link rel="icon" href="/favicon.ico">',
		'<img data-src="/lazy1.png" src="/placeholder.png">',
		'<img data-lazy-src="/lazy2.png">',
		'<img src=/unquoted.png>',
	].join('');
	loader.warmHtmlAssets(
		html,
		'https://example.com/dir/page.html',
		new AbortController().signal,
	);
	assert.deepEqual(seen, [
		['script', 'https://example.com/app.js', true],
		['script', 'https://example.com/legacy.js', false],
		['style', 'https://example.com/main.css'],
		['raw', 'https://example.com/lazy1.png'],
		['raw', 'https://example.com/lazy2.png'],
		['raw', 'https://example.com/unquoted.png'],
	]);
});
