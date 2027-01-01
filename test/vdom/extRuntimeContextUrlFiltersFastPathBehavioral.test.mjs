import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const built = await esbuild.build({
	entryPoints: ['src/extensions/runtime/context.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { urlFiltersMatch } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('urlFiltersMatch fast HTTP(S) parse path preserves exact semantics across fast and fallback URLs', () => {
	const href = 'https://sub.example.com/docs/guide?tab=api&v=2#install';
	assert.equal(
		urlFiltersMatch(
			[
				{
					hostEquals: 'SUB.EXAMPLE.COM',
					hostSuffix: 'example.com',
					pathEquals: '/docs/guide',
					pathPrefix: '/docs/',
					queryEquals: 'tab=api&v=2',
					queryContains: 'v=2',
					schemes: ['https'],
					ports: [443],
					originAndPathMatches: '^https://sub\\.example\\.com/docs/guide$',
					urlSuffix: 'v=2',
				},
			],
			href,
		),
		true,
	);
	assert.equal(urlFiltersMatch([{ urlContains: '#install' }], href), false);
	assert.equal(urlFiltersMatch([{ ports: [80] }], href), false);
	assert.equal(urlFiltersMatch([{ schemes: ['http'] }], href), false);

	// Empty query string and root path
	assert.equal(
		urlFiltersMatch(
			[{ pathEquals: '/', queryEquals: '' }],
			'http://example.com/?',
		),
		true,
	);
	// Dot segments fall through to new URL()
	assert.equal(
		urlFiltersMatch([{ pathEquals: '/b' }], 'https://example.com/a/../b#frag'),
		true,
	);
	// Explicit port and uppercase host fall through to new URL()
	assert.equal(
		urlFiltersMatch(
			[{ hostEquals: 'example.com', ports: [8443], schemes: ['https'] }],
			'https://EXAMPLE.COM:8443/path?x=1',
		),
		true,
	);
	// Invalid URL returns false
	assert.equal(urlFiltersMatch([{ hostContains: 'a' }], 'not a url'), false);
});
