import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadDomains() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/extensions/dnr/domains.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

const api = loadDomains();

test('dnr domains compareDomains, domainIs, sortedDomains, and bucketKey match Chromium semantics', () => {
	assert.equal(api.compareDomains('abcd.com', 'abc.com'), -1);
	assert.equal(api.compareDomains('a.com', 'b.com'), -1);
	assert.equal(api.compareDomains('a.com', 'a.com'), 0);

	assert.equal(api.domainIs('sub.example.com', 'example.com'), true);
	assert.equal(api.domainIs('sub.example.com.', 'example.com'), true);
	assert.equal(api.domainIs('notexample.com', 'example.com'), false);
	assert.equal(api.domainIs('', 'example.com'), false);

	assert.deepEqual(api.sortedDomains(['b.com', 'LONG.COM', 'a.com']), [
		'long.com',
		'a.com',
		'b.com',
	]);
	assert.equal(api.bucketKey('.example.com.'), 'example.com');
	assert.equal(api.bucketKey('example.com'), 'example.com');
});

test('dnr domains longestMatchingSubdomain and hostMatchesLists handle linear, binary search, and tiebreak', () => {
	const small = api.sortedDomains(['example.com', 'sub.example.com']);
	assert.equal(api.longestMatchingSubdomain('a.sub.example.com', small), 15);
	assert.equal(api.longestMatchingSubdomain('other.org', small), 0);

	const large = api.sortedDomains([
		'a.com',
		'b.com',
		'c.com',
		'd.com',
		'e.com',
		'example.com',
		'sub.example.com',
	]);
	assert.equal(api.longestMatchingSubdomain('x.sub.example.com', large), 15);
	assert.equal(api.longestMatchingSubdomain('x.example.com.', large), 11);
	assert.equal(api.longestMatchingSubdomain('miss.org', large), 0);

	// Equal-length exclusion does not override inclusion; strictly longer exclusion does.
	assert.equal(
		api.hostMatchesLists('sub.example.com', ['example.com'], ['example.com']),
		false,
	);
	assert.equal(
		api.hostMatchesLists(
			'a.sub.example.com',
			['sub.example.com'],
			['example.com'],
		),
		true,
	);
	assert.equal(
		api.hostMatchesLists(
			'a.sub.example.com',
			['example.com'],
			['sub.example.com'],
		),
		false,
	);
	assert.equal(api.hostMatchesLists('any.test', undefined, ['bad.test']), true);
});
