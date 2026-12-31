import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					bucketKey,
					compareDomains,
					domainIs,
					hostMatchesLists,
					hostSuffixes,
					longestMatchingSubdomain,
					sortedDomains,
				} from './src/extensions/dnr/domains.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		logLevel: 'silent',
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

const mod = await loadBundle();

test('compareDomains, sortedDomains, bucketKey, and hostSuffixes normalize and order domains', () => {
	assert.equal(mod.compareDomains('sub.a.test', 'a.test'), -1);
	assert.equal(mod.compareDomains('a.test', 'b.test'), -1);
	assert.equal(mod.compareDomains('a.test', 'a.test'), 0);

	assert.deepEqual(mod.sortedDomains(['b.test', 'A.TEST', 'sub.a.test']), [
		'sub.a.test',
		'a.test',
		'b.test',
	]);
	assert.equal(mod.bucketKey('..example.com..'), 'example.com');
	assert.equal(mod.bucketKey('example.com'), 'example.com');

	const suffixes = [];
	assert.deepEqual(mod.hostSuffixes('a.b.example.com..', suffixes), [
		'a.b.example.com',
		'b.example.com',
		'example.com',
		'com',
	]);
	assert.deepEqual(mod.hostSuffixes('', suffixes), []);
});

test('domainIs, longestMatchingSubdomain, and hostMatchesLists cover linear and binary search paths', () => {
	assert.equal(mod.domainIs('sub.example.com.', 'example.com'), true);
	assert.equal(mod.domainIs('badexample.com', 'example.com'), false);
	assert.equal(mod.domainIs('', 'example.com'), false);
	assert.equal(mod.domainIs('example.com', ''), false);

	// Linear path (<= 5 entries).
	const short = mod.sortedDomains(['example.com', 'sub.example.com']);
	assert.equal(
		mod.longestMatchingSubdomain('a.sub.example.com..', short),
		'sub.example.com'.length,
	);
	assert.equal(mod.longestMatchingSubdomain('other.test', short), 0);

	// Binary search path (> 5 entries).
	const long = mod.sortedDomains([
		'a.test',
		'b.test',
		'c.test',
		'd.test',
		'example.com',
		'sub.example.com',
	]);
	assert.equal(
		mod.longestMatchingSubdomain('x.sub.example.com', long),
		'sub.example.com'.length,
	);
	assert.equal(mod.longestMatchingSubdomain('miss.org', long), 0);

	// Included wins only when strictly longer than excluded; ties go to excluded.
	assert.equal(
		mod.hostMatchesLists(
			'a.sub.example.com',
			mod.sortedDomains(['example.com']),
			mod.sortedDomains(['sub.example.com']),
		),
		false,
	);
	assert.equal(
		mod.hostMatchesLists(
			'a.sub.example.com',
			mod.sortedDomains(['sub.example.com']),
			mod.sortedDomains(['sub.example.com']),
		),
		false,
	);
	assert.equal(
		mod.hostMatchesLists(
			'a.sub.example.com',
			mod.sortedDomains(['sub.example.com']),
			mod.sortedDomains(['example.com']),
		),
		true,
	);
});
