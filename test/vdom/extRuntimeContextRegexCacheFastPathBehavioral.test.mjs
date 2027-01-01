import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadContext() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { urlFiltersMatch } from './src/extensions/runtime/context.ts';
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

test('urlFiltersMatch caches compiled regexes, invalid patterns, and evicts cleanly past 256 entries', async () => {
	const { urlFiltersMatch } = await loadContext();

	// Repeated valid urlMatches and originAndPathMatches stay accurate and stateless.
	const urlFilter = [
		{ urlMatches: '^https://([a-z0-9-]+\\.)?example\\.com/api/v\\d+/' },
	];
	const originPathFilter = [
		{ originAndPathMatches: '^https://example\\.com/docs/[a-z]+$' },
	];
	for (let i = 0; i < 4; i++) {
		assert.equal(
			urlFiltersMatch(
				urlFilter,
				'https://sub.example.com/api/v2/items?x=1#top',
			),
			true,
		);
		assert.equal(
			urlFiltersMatch(urlFilter, 'https://other.test/api/v2/items'),
			false,
		);
		assert.equal(
			urlFiltersMatch(
				originPathFilter,
				'https://example.com/docs/intro?q=1#sec',
			),
			true,
		);
		assert.equal(
			urlFiltersMatch(originPathFilter, 'https://example.com/docs/123'),
			false,
		);
	}

	// Invalid regex patterns fail closed repeatedly without throwing.
	const badFilter = [{ urlMatches: '[unclosed' }];
	const badOriginPath = [{ originAndPathMatches: '(unclosed' }];
	for (let i = 0; i < 3; i++) {
		assert.equal(urlFiltersMatch(badFilter, 'https://example.com/'), false);
		assert.equal(urlFiltersMatch(badOriginPath, 'https://example.com/'), false);
	}

	// Fill beyond the 256-entry cache limit and confirm evicted and new patterns still match accurately.
	for (let i = 0; i < 280; i++) {
		const pattern = `^https://host-${i}\\.example\\.com/p$`;
		assert.equal(
			urlFiltersMatch(
				[{ urlMatches: pattern }],
				`https://host-${i}.example.com/p`,
			),
			true,
		);
		assert.equal(
			urlFiltersMatch(
				[{ urlMatches: pattern }],
				`https://host-${i}.example.com/q`,
			),
			false,
		);
	}
	assert.equal(
		urlFiltersMatch(
			[{ urlMatches: '^https://host-0\\.example\\.com/p$' }],
			'https://host-0.example.com/p',
		),
		true,
	);
	assert.equal(
		urlFiltersMatch(
			[{ urlMatches: '^https://host-279\\.example\\.com/p$' }],
			'https://host-279.example.com/p',
		),
		true,
	);
});
