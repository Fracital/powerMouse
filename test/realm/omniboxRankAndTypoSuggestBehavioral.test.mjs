import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return await import(url);
}

test('omnibox rank helpers normalize, score, canonicalize, group, and pick rows', async () => {
	const { fold, matchScore, canonicalUrl, rankAndGroup, topPicks } =
		await loadModule('src/omnibox/rank.ts');

	assert.equal(fold('https://www.Example.COM///'), 'example.com');
	assert.equal(fold('http://www.Test.ORG/'), 'test.org');
	assert.equal(fold('  Café\t  au   Lait  '), 'cafe au lait');

	assert.equal(matchScore('krunk', 'krunk'), 1);
	assert.equal(matchScore('kru', 'krunk.io'), 0.85);
	assert.equal(matchScore('hub', 'my-hub'), 0.7);
	assert.equal(matchScore('unk', 'krunk.io'), 0.5);
	assert.equal(matchScore('xyz', 'krunk.io'), 0);
	assert.equal(matchScore('my hub', 'my-hub'), (0.85 + 0.7) / 2);
	assert.equal(matchScore('my zzz', 'my-hub'), 0);

	assert.equal(
		canonicalUrl('https://www.Example.COM/Path///?a=1#frag'),
		'https://example.com/path?a=1',
	);
	assert.equal(canonicalUrl('not a url///'), 'not a url');

	const ranked = rankAndGroup(
		'example',
		[
			{
				kind: 'tab',
				id: 'tab:1',
				title: 'Example Tab',
				url: 'https://www.example.com/',
				score: 0.9,
			},
			{
				kind: 'url',
				id: 'url:1',
				title: 'Example History',
				url: 'https://example.com/#top',
				score: 0.95,
			},
			{
				kind: 'url',
				id: 'url:2',
				title: 'Example Docs',
				url: 'https://example.com/docs',
				score: 0.8,
			},
			{
				kind: 'url',
				id: 'url:2',
				title: 'Example Docs Dup',
				url: 'https://example.com/docs',
				score: 0.7,
			},
			{ kind: 'completion', id: 'c:1', title: 'Example', score: 0.99 },
			{ kind: 'completion', id: 'c:2', title: 'example guide', score: 0.6 },
			{ kind: 'search', id: 's:1', title: 'dropped search', score: 0.99 },
			{ kind: 'page', id: 'p:1', title: 'zero score', score: 0 },
		],
		{ urlLike: false, defaultUrl: 'https://search.example/?q=example' },
	);

	assert.equal(ranked.groups[0].key, 'default');
	assert.equal(ranked.rows[0].id, 'default');
	assert.deepEqual(
		ranked.groups.map((g) => g.key),
		['default', 'tab', 'url', 'completion'],
	);
	assert.deepEqual(
		ranked.rows.slice(1).map((r) => r.id),
		['tab:1', 'url:2', 'c:2'],
	);

	const aboutRanked = rankAndGroup(
		'about:set',
		[
			{ kind: 'url', id: 'u:1', title: 'about site', score: 0.9 },
			{ kind: 'page', id: 'p:1', title: 'about:settings', score: 0.8 },
		],
		{ urlLike: true, defaultUrl: 'about:set' },
	);
	assert.deepEqual(
		aboutRanked.rows.map((r) => r.id),
		['default', 'p:1'],
	);

	const make = (kind, id) => ({ kind, id, title: id, score: 1 });
	const picks = topPicks({
		jump: [
			make('jump', 'j1'),
			make('jump', 'j2'),
			make('jump', 'j3'),
			make('jump', 'j4'),
		],
		recentSites: [
			make('url', 'j2'),
			make('url', 'r1'),
			make('url', 'r2'),
			make('url', 'r3'),
		],
		topSites: [
			make('url', 'r1'),
			make('url', 't1'),
			make('url', 't2'),
			make('url', 't3'),
		],
		openTabs: [make('tab', 'tab1'), make('tab', 'tab2')],
	});
	assert.deepEqual(
		picks.groups.map((g) => g.key),
		['jump', 'top'],
	);
	assert.equal(picks.rows.length, 8);
	assert.deepEqual(
		picks.rows.map((r) => r.id),
		['j1', 'j2', 'j3', 'r1', 'r2', 't1', 't2', 't3'],
	);
});

test('omnibox typoSuggest computes OSA distance and corrects URL typos', async () => {
	const { damerauLevenshtein, suggestUrlTypo } = await loadModule(
		'src/omnibox/typoSuggest.ts',
	);

	assert.equal(damerauLevenshtein('same', 'same'), 0);
	assert.equal(damerauLevenshtein('', 'abc'), 3);
	assert.equal(damerauLevenshtein('kurnk', 'krunk'), 1);
	assert.equal(damerauLevenshtein('gogole', 'google'), 1);
	assert.equal(damerauLevenshtein('ca', 'abc'), 3);

	const fuzzy = suggestUrlTypo('kurnk.io');
	assert.equal(fuzzy?.reason, 'fuzzy');
	assert.equal(fuzzy?.host, 'krunk.io');
	assert.equal(fuzzy?.distance, 1);

	const tld = suggestUrlTypo('google.cmo');
	assert.equal(tld?.reason, 'tld');
	assert.equal(tld?.host, 'google.com');
	assert.equal(tld?.distance, 0);

	const slash = suggestUrlTypo('reddit/com/r/all');
	assert.equal(slash?.reason, 'punctuation');
	assert.equal(slash?.url, 'https://reddit.com/r/all');

	const scheme = suggestUrlTypo('htps://github.com');
	assert.equal(scheme?.url, 'https://github.com/');

	const extra = suggestUrlTypo('myborkmark.dev', {
		extraSites: ['https://www.mybookmark.dev/docs'],
	});
	assert.equal(extra?.reason, 'fuzzy');
	assert.equal(extra?.host, 'mybookmark.dev');

	assert.equal(suggestUrlTypo('https://google.com/'), null);
	assert.equal(suggestUrlTypo('how to bake bread'), null);
});
