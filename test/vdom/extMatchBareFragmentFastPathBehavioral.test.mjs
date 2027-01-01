import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadMatch() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { matchesAny, matchesPattern, hostPermitted } from './src/extensions/match.ts';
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

test('matchesPattern, matchesAny, and hostPermitted handle fragment-bearing URLs with exact fallback parity', async () => {
	const { hostPermitted, matchesAny, matchesPattern } = await loadMatch();

	// Simple http/https URLs with fragments take the fast path and match without the fragment.
	assert.equal(
		matchesPattern(
			'https://example.com/docs/intro',
			'https://example.com/docs/intro#section-2',
		),
		true,
	);
	assert.equal(
		matchesPattern(
			'https://example.com/search?q=1',
			'https://example.com/search?q=1#results',
		),
		true,
	);
	assert.equal(
		matchesAny(
			['https://*.example.com/app/*'],
			'https://sub.example.com/app/home?v=2#top',
		),
		true,
	);
	assert.equal(
		matchesAny(
			['https://example.com/docs/*'],
			'https://example.com/other/page#docs',
		),
		false,
	);
	assert.equal(
		hostPermitted(
			['https://example.com/*'],
			'https://example.com/index.html#hero',
		),
		true,
	);

	// Empty fragment, missing slash before fragment, dot segments, credentials, and ports fall back safely.
	assert.equal(
		matchesPattern('https://example.com/', 'https://example.com/#'),
		true,
	);
	assert.equal(
		matchesPattern('https://example.com/', 'https://example.com#frag'),
		true,
	);
	assert.equal(
		matchesPattern('https://example.com/b', 'https://example.com/a/../b#frag'),
		true,
	);
	assert.equal(
		matchesPattern(
			'https://example.com/p',
			'https://user:pass@example.com/p#frag',
		),
		true,
	);
	assert.equal(
		matchesPattern('https://example.com/p', 'https://example.com:8443/p#frag'),
		true,
	);
	assert.equal(
		matchesPattern('https://example.com/*', 'not-a-url#frag'),
		false,
	);
});
