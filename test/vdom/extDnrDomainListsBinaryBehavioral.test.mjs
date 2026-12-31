import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					compareDomains,
					domainIs,
					longestMatchingSubdomain,
					hostMatchesLists,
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

test('compareDomains, sortedDomains, and domainIs follow Chromium ordering and dot rules', () => {
	assert.deepEqual(
		mod.sortedDomains(['b.com', 'a.example.com', 'A.COM', 'z.org']),
		['a.example.com', 'a.com', 'b.com', 'z.org'],
	);
	assert.equal(mod.compareDomains('aa', 'aa'), 0);

	assert.equal(mod.domainIs('sub.example.com.', 'example.com'), true);
	assert.equal(mod.domainIs('notexample.com', 'example.com'), false);
	assert.equal(mod.domainIs('sub.example.com', '.example.com'), true);
	assert.equal(mod.domainIs('', 'example.com'), false);
	assert.equal(mod.domainIs('example.com', ''), false);
});

test('longestMatchingSubdomain uses linear (<=5) and binary (>5) paths and hostMatchesLists breaks ties', () => {
	const small = mod.sortedDomains(['example.com', 'sub.example.com']);
	assert.equal(
		mod.longestMatchingSubdomain('a.sub.example.com..', small),
		'sub.example.com'.length,
	);
	assert.equal(mod.longestMatchingSubdomain('other.test', small), 0);
	assert.equal(mod.longestMatchingSubdomain('', small), 0);

	// >5 entries exercises binary search
	const large = mod.sortedDomains([
		'alpha.example.com',
		'beta.example.com',
		'gamma.example.com',
		'delta.example.com',
		'example.com',
		'sub.deep.example.com',
		'z.org',
	]);
	assert.equal(
		mod.longestMatchingSubdomain('x.sub.deep.example.com', large),
		'sub.deep.example.com'.length,
	);
	assert.equal(
		mod.longestMatchingSubdomain('other.example.com', large),
		'example.com'.length,
	);
	assert.equal(mod.longestMatchingSubdomain('nope.test', large), 0);

	// Tie: excluded length == included length -> excluded wins (< strict check)
	const inc = mod.sortedDomains(['example.com']);
	const excSame = mod.sortedDomains(['example.com']);
	const excLonger = mod.sortedDomains(['ads.example.com']);
	assert.equal(mod.hostMatchesLists('ads.example.com', inc, excSame), false);
	assert.equal(mod.hostMatchesLists('ads.example.com', inc, excLonger), false);
	assert.equal(mod.hostMatchesLists('app.example.com', inc, excLonger), true);
	assert.equal(
		mod.hostMatchesLists('app.example.com', undefined, excLonger),
		true,
	);
	assert.equal(
		mod.hostMatchesLists('ads.example.com', undefined, excLonger),
		false,
	);
});
