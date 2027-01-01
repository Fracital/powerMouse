import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadDomains() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { sortedDomains, longestMatchingSubdomain, hostMatchesLists } from './src/extensions/dnr/domains.ts';`,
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

test('longestMatchingSubdomain inline comparator matches exact sorted-list binary search and small-list behavior', async () => {
	const { sortedDomains, longestMatchingSubdomain, hostMatchesLists } =
		await loadDomains();

	const largeList = sortedDomains([
		'example.com',
		'site-1.example.com',
		'site-2.example.com',
		'sub.site-1.example.com',
		'sub.site-2.example.com',
		'deep.sub.site-1.example.com',
		'other.org',
		'cdn.other.org',
	]);

	assert.equal(
		longestMatchingSubdomain('a.deep.sub.site-1.example.com', largeList),
		'deep.sub.site-1.example.com'.length,
	);
	assert.equal(
		longestMatchingSubdomain('deep.sub.site-1.example.com.', largeList),
		'deep.sub.site-1.example.com'.length,
	);
	assert.equal(
		longestMatchingSubdomain('other.site-2.example.com', largeList),
		'site-2.example.com'.length,
	);
	assert.equal(
		longestMatchingSubdomain('foo.example.com', largeList),
		'example.com'.length,
	);
	assert.equal(longestMatchingSubdomain('notexample.com', largeList), 0);
	assert.equal(longestMatchingSubdomain('', largeList), 0);

	// Small list path (<= 5 entries)
	const small = sortedDomains(['example.com', 'sub.example.com']);
	assert.equal(
		longestMatchingSubdomain('a.sub.example.com', small),
		'sub.example.com'.length,
	);
	assert.equal(longestMatchingSubdomain('bad.org', small), 0);

	// Included/excluded precedence
	const excluded = sortedDomains(['ads.site-1.example.com']);
	assert.equal(
		hostMatchesLists('a.ads.site-1.example.com', largeList, excluded),
		false,
	);
	assert.equal(
		hostMatchesLists('a.deep.sub.site-1.example.com', largeList, excluded),
		true,
	);
});
