import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(path) {
	const result = await esbuild.build({
		entryPoints: [path],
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

const actionsMod = await loadTsModule('src/extensions/dnr/actions.ts');
const domainsMod = await loadTsModule('src/extensions/dnr/domains.ts');
const urlFilterMod = await loadTsModule('src/extensions/dnr/urlFilter.ts');

test('dnr actions upgradeUrl, modifiedQuery, and transformUrl handle query/scheme transforms', () => {
	assert.equal(
		actionsMod.upgradeUrl(new URL('http://example.com/a')),
		'https://example.com/a',
	);
	assert.equal(actionsMod.upgradeUrl(new URL('https://example.com/a')), null);
	assert.equal(actionsMod.upgradeUrl(new URL('ws://example.com/sock')), null);

	assert.equal(
		actionsMod.modifiedQuery('a=1&b=2&c=3', {
			removeParams: ['b'],
			addOrReplaceParams: [
				{ key: 'a', value: '9' },
				{ key: 'd', value: '4' },
			],
		}),
		'a=9&c=3&d=4',
	);

	const transformed = actionsMod.transformUrl(
		new URL('http://example.com/old?x=1'),
		{ scheme: 'https', host: 'new.example.com', path: '/new' },
	);
	assert.equal(transformed, 'https://new.example.com/new?x=1');
});

test('dnr domains compareDomains, domainIs, longestMatchingSubdomain, and hostMatchesLists', () => {
	assert.equal(domainsMod.domainIs('sub.example.com', 'example.com'), true);
	assert.equal(domainsMod.domainIs('example.com', 'example.com'), true);
	assert.equal(domainsMod.domainIs('notexample.com', 'example.com'), false);

	const sorted = domainsMod.sortedDomains(['example.com', 'a.example.com']);
	assert.equal(
		domainsMod.longestMatchingSubdomain('x.a.example.com', sorted),
		'a.example.com'.length,
	);
	assert.equal(domainsMod.longestMatchingSubdomain('other.test', sorted), 0);

	assert.equal(
		domainsMod.hostMatchesLists(
			'sub.example.com',
			['example.com'],
			['bad.example.com'],
		),
		true,
	);
	assert.equal(
		domainsMod.hostMatchesLists(
			'bad.example.com',
			['example.com'],
			['bad.example.com'],
		),
		false,
	);
	assert.equal(
		domainsMod.hostSuffixes('a.b.example.com', []).join(','),
		'a.b.example.com,b.example.com,example.com,com',
	);
});

test('dnr urlFilter parses and matches anchored, wildcard, and separator patterns', () => {
	assert.equal(urlFilterMod.lowerAscii('AbC-123'), 'abc-123');
	assert.equal(urlFilterMod.isSeparator('/'.charCodeAt(0)), true);
	assert.equal(urlFilterMod.isSeparator('a'.charCodeAt(0)), false);

	const info = urlFilterMod.urlInfo(
		new URL('https://sub.example.com/ads/banner.js?v=1'),
	);
	const parsed = urlFilterMod.parseUrlFilter('||example.com/ads/*^');
	const pat = urlFilterMod.preparePattern(
		parsed.pattern,
		parsed.left,
		parsed.right,
	);
	assert.equal(
		urlFilterMod.matchPattern(pat, info.lower, info.hostBegin, info.hostEnd),
		true,
	);

	const nonMatch = urlFilterMod.urlInfo(
		new URL('https://other.com/ads/banner.js'),
	);
	assert.equal(
		urlFilterMod.matchPattern(
			pat,
			nonMatch.lower,
			nonMatch.hostBegin,
			nonMatch.hostEnd,
		),
		false,
	);
});
