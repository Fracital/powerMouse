import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadMatch() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { matchesPattern, matchesAny, scriptMatches, hostPermitted } from './src/extensions/match.ts';`,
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

test('matchesPattern fast path matches simple http/https URLs without calling URL constructor', async () => {
	const { matchesPattern, matchesAny } = await loadMatch();
	const OrigURL = globalThis.URL;
	let urlCalls = 0;
	globalThis.URL = class CountingURL extends OrigURL {
		constructor(...args) {
			urlCalls++;
			super(...args);
		}
	};
	try {
		assert.equal(
			matchesPattern(
				'https://example.com/a/b?c=1',
				'https://example.com/a/b?c=1',
			),
			true,
		);
		assert.equal(
			matchesAny(
				['http://sub.example.com/*', 'https://other.example/*'],
				'http://sub.example.com/path/to/file.js?v=2',
			),
			true,
		);
		assert.equal(
			matchesPattern('https://localhost/*', 'https://localhost/index.html'),
			true,
		);
		assert.equal(urlCalls, 0);

		// Edge cases fall back to URL constructor for exact normalization
		assert.equal(
			matchesPattern(
				'https://example.com/b',
				'https://user:pass@EXAMPLE.COM:443/a/../b#frag',
			),
			true,
		);
		assert.equal(
			matchesPattern('http://example.com/', 'http://example.com:80'),
			true,
		);
		assert.equal(
			matchesPattern('https://example.com/c', 'https://example.com/./c'),
			true,
		);
		assert.equal(
			matchesPattern('http://127.0.0.1/x', 'http://127.0.0.1/x'),
			true,
		);
		assert.equal(
			matchesPattern('https://example.com/x', 'https://example.com/x#hash'),
			true,
		);
		assert.equal(
			matchesPattern('https://example.com/*', 'not-a-valid-url'),
			false,
		);
		assert.ok(urlCalls >= 6);
	} finally {
		globalThis.URL = OrigURL;
	}
});
