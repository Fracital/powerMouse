import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadContext() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { copy, messageOf, urlFiltersMatch } from './src/extensions/runtime/context.ts';
				export { useNatives } from './src/extensions/runtime/natives.ts';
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

test('urlFiltersMatch covers host, path, query, scheme, port ranges, regex tolerance, and fragments', async () => {
	const { copy, messageOf, urlFiltersMatch, useNatives } = await loadContext();
	useNatives({ JSON });

	assert.equal(urlFiltersMatch([], 'https://a.test/'), true);
	assert.equal(urlFiltersMatch([{ hostEquals: 'a.test' }], 'not-a-url'), false);

	// hostContains matches with leading dot.
	assert.equal(
		urlFiltersMatch([{ hostContains: '.example.' }], 'https://example.com/'),
		true,
	);
	assert.equal(
		urlFiltersMatch([{ hostEquals: 'EXAMPLE.COM' }], 'https://example.com/'),
		true,
	);

	// Default port and port range matching.
	assert.equal(
		urlFiltersMatch([{ schemes: ['https'], ports: [443] }], 'https://a.test/'),
		true,
	);
	assert.equal(
		urlFiltersMatch([{ ports: [[8000, 9000]] }], 'http://a.test:8443/'),
		true,
	);
	assert.equal(
		urlFiltersMatch([{ ports: [[8000, 9000]] }], 'http://a.test:9001/'),
		false,
	);

	// Fragment is stripped for urlEquals/urlSuffix.
	assert.equal(
		urlFiltersMatch(
			[{ urlEquals: 'https://a.test/p?q=1' }],
			'https://a.test/p?q=1#frag',
		),
		true,
	);
	assert.equal(
		urlFiltersMatch(
			[{ originAndPathMatches: '^https://a\\.test/p$' }],
			'https://a.test/p?q=1#frag',
		),
		true,
	);
	// Invalid regex fails closed without throwing.
	assert.equal(
		urlFiltersMatch([{ urlMatches: '[unclosed' }], 'https://a.test/'),
		false,
	);

	assert.equal(messageOf(new Error('boom')), 'boom');
	assert.equal(messageOf('plain'), 'plain');
	assert.equal(copy(undefined), undefined);
	assert.equal(copy(null), null);
	assert.deepEqual(copy({ a: [1, 2] }), { a: [1, 2] });
});
