import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadDomains() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					bucketKey,
					compareDomains,
					domainHash,
					domainIs,
					hostMatchesLists,
					hostSuffixes,
					longestMatchingSubdomain,
					sortedDomains,
					suffixHashes,
				} from './src/extensions/dnr/domains.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('sortedDomains, compareDomains, domainIs, and bucketKey preserve Chromium ordering and dot rules', async () => {
	const { bucketKey, compareDomains, domainIs, sortedDomains } =
		await loadDomains();

	assert.equal(compareDomains('ab.test', 'a.test'), -1);
	assert.equal(compareDomains('a.test', 'b.test'), -1);
	assert.equal(compareDomains('a.test', 'a.test'), 0);
	assert.deepEqual(sortedDomains(['b.test', 'SUB.A.TEST', 'a.test', 'z.org']), [
		'sub.a.test',
		'a.test',
		'b.test',
		'z.org',
	]);

	assert.equal(domainIs('', 'a.test'), false);
	assert.equal(domainIs('a.test', ''), false);
	assert.equal(domainIs('a.test.', 'a.test'), true);
	assert.equal(domainIs('sub.a.test', '.a.test'), true);
	assert.equal(domainIs('not-a.test', 'a.test'), false);

	assert.equal(bucketKey('..example.test..'), 'example.test');
	assert.equal(bucketKey('example.test'), 'example.test');
	assert.equal(bucketKey('...'), '');
});

test('hostSuffixes and suffixHashes match domainHash and cap output buffer cleanly', async () => {
	const { domainHash, hostSuffixes, suffixHashes } = await loadDomains();

	const suffixes = [];
	hostSuffixes('a.b.c.test..', suffixes);
	assert.deepEqual(suffixes, ['a.b.c.test', 'b.c.test', 'c.test', 'test']);

	const out = new Int32Array(8);
	const count = suffixHashes('a.b.c.test..', out);
	assert.equal(count, suffixes.length);
	for (let i = 0; i < count; i++) {
		assert.equal(out[i], domainHash(suffixes[count - 1 - i]));
	}

	// Output buffer cap stops early without overflowing.
	const small = new Int32Array(2);
	const smallCount = suffixHashes('a.b.c.test', small);
	assert.equal(smallCount, 2);
	assert.deepEqual(
		[small[0], small[1]],
		[domainHash('test'), domainHash('c.test')],
	);

	const emptySuffixes = [];
	hostSuffixes('', emptySuffixes);
	assert.deepEqual(emptySuffixes, []);
	assert.equal(suffixHashes('', out), 0);
});

test('longestMatchingSubdomain and hostMatchesLists match both linear and binary search paths', async () => {
	const { hostMatchesLists, longestMatchingSubdomain, sortedDomains } =
		await loadDomains();

	const shortList = sortedDomains(['sub.example.test', 'example.test']);
	assert.equal(
		longestMatchingSubdomain('a.sub.example.test', shortList),
		'sub.example.test'.length,
	);
	assert.equal(longestMatchingSubdomain('', shortList), 0);

	// More than 5 entries exercises the binary search branch.
	const longList = sortedDomains([
		'alpha.example.test',
		'beta.example.test',
		'gamma.example.test',
		'delta.example.test',
		'epsilon.example.test',
		'example.test',
	]);
	assert.equal(
		longestMatchingSubdomain('x.delta.example.test', longList),
		'delta.example.test'.length,
	);
	assert.equal(
		longestMatchingSubdomain('other.example.test.', longList),
		'example.test'.length,
	);
	assert.equal(longestMatchingSubdomain('nope.invalid', longList), 0);

	// Equal-length excluded entry beats included entry; shorter excluded entry does not.
	assert.equal(
		hostMatchesLists('sub.example.test', ['example.test'], ['example.test']),
		false,
	);
	assert.equal(
		hostMatchesLists(
			'sub.example.test',
			['sub.example.test'],
			['example.test'],
		),
		true,
	);
});
