import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadHelpers() {
	const src = await readFile('src/controller/extensions.ts', 'utf8');
	const result = await esbuild.build({
		stdin: {
			contents: src + '\nexport { matchesFilterRegex, urlMatches };',
			resolveDir: process.cwd() + '/src/controller',
			sourcefile: 'extensions.ts',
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

test('controller extensions urlMatches and matchesFilterRegex cache compiled regexes and evict cleanly past 256 entries', async () => {
	const { matchesFilterRegex, urlMatches } = await loadHelpers();

	// <all_urls> matches web/socket/ftp/file schemes only.
	assert.equal(urlMatches('<all_urls>', 'https://example.com/a'), true);
	assert.equal(urlMatches('<all_urls>', 'wss://example.com/ws'), true);
	assert.equal(urlMatches('<all_urls>', 'chrome://settings'), false);

	// Repeated wildcard, scheme, port, and fragment-stripping checks.
	for (let i = 0; i < 4; i++) {
		assert.equal(
			urlMatches(
				'*://*.example.com/app/*',
				'https://sub.example.com:8443/app/home#top',
			),
			true,
		);
		assert.equal(
			urlMatches('*://*.example.com/app/*', 'https://other.test/app/home'),
			false,
		);
		assert.equal(urlMatches('not-a-pattern', 'https://example.com/'), false);
		assert.equal(
			matchesFilterRegex(
				'^https://example\\.com/api/v\\d+/',
				'https://example.com/api/v2/items',
			),
			true,
		);
		assert.equal(
			matchesFilterRegex('[unclosed', 'https://example.com/'),
			false,
		);
	}

	// Fill beyond the 256-entry cache limit for both caches and confirm accuracy.
	for (let i = 0; i < 280; i++) {
		const pattern = `https://host-${i}.example.com/p/*`;
		assert.equal(
			urlMatches(pattern, `https://host-${i}.example.com/p/1#h`),
			true,
		);
		assert.equal(
			urlMatches(pattern, `https://host-${i}.example.com/q/1`),
			false,
		);
		const rePattern = `^https://r-${i}\\.example\\.com/`;
		assert.equal(
			matchesFilterRegex(rePattern, `https://r-${i}.example.com/ok`),
			true,
		);
		assert.equal(matchesFilterRegex(rePattern, `https://other.test/ok`), false);
	}
	assert.equal(
		urlMatches(
			'https://host-0.example.com/p/*',
			'https://host-0.example.com/p/2',
		),
		true,
	);
	assert.equal(
		matchesFilterRegex(
			'^https://r-0\\.example\\.com/',
			'https://r-0.example.com/ok',
		),
		true,
	);
});
