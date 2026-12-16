import assert from 'node:assert/strict';
import test from 'node:test';
import {
	damerauLevenshtein,
	rankAndGroup,
	suggestUrlTypo,
	typoRows,
} from '../../dist/omnibox.mjs';
import { buildShadowNavigationErrorHtml } from '../../dist/vdom.mjs';

test('damerauLevenshtein counts adjacent swaps as distance 1', () => {
	assert.equal(damerauLevenshtein('kurnk.io', 'krunk.io'), 1);
	assert.equal(damerauLevenshtein('gogole.com', 'google.com'), 1);
	assert.equal(damerauLevenshtein('disocrd.com', 'discord.com'), 1);
	assert.equal(damerauLevenshtein('spoitfy.com', 'spotify.com'), 1);
	assert.equal(damerauLevenshtein('redidt.com', 'reddit.com'), 1);
	assert.equal(damerauLevenshtein('yotuube.com', 'youtube.com'), 1);
});

test('suggestUrlTypo fixes stray punctuation in hostnames', () => {
	assert.equal(suggestUrlTypo('krunk.;io')?.url, 'https://krunk.io/');
	assert.equal(suggestUrlTypo('https://krunk.;io/')?.url, 'https://krunk.io/');
	assert.equal(
		suggestUrlTypo('https://krunk.;io/play?mode=1')?.url,
		'https://krunk.io/play?mode=1',
	);
	assert.equal(suggestUrlTypo('google,com')?.url, 'https://google.com/');
	assert.equal(suggestUrlTypo('youtube..com')?.url, 'https://youtube.com/');
	assert.equal(suggestUrlTypo('discord:com')?.url, 'https://discord.com/');
	assert.equal(suggestUrlTypo('reddit/com')?.url, 'https://reddit.com/');
	assert.equal(suggestUrlTypo('.krunk.io.')?.url, 'https://krunk.io/');
});

test('suggestUrlTypo fixes common TLD typos', () => {
	assert.equal(suggestUrlTypo('google.cmo')?.url, 'https://google.com/');
	assert.equal(suggestUrlTypo('google.ocm')?.url, 'https://google.com/');
	assert.equal(suggestUrlTypo('google.con')?.url, 'https://google.com/');
	assert.equal(suggestUrlTypo('krunk.oi')?.url, 'https://krunk.io/');
	assert.equal(suggestUrlTypo('wikipedia.ogr')?.url, 'https://wikipedia.org/');
	assert.equal(suggestUrlTypo('speedtest.nte')?.url, 'https://speedtest.net/');
});

test('suggestUrlTypo fuzzy-matches dyslexia swaps against popular sites and history', () => {
	assert.equal(suggestUrlTypo('kurnk.io')?.url, 'https://krunk.io/');
	assert.equal(suggestUrlTypo('gogole.com')?.url, 'https://google.com/');
	assert.equal(suggestUrlTypo('yotuube.com')?.url, 'https://youtube.com/');
	assert.equal(suggestUrlTypo('disocrd.com')?.url, 'https://discord.com/');
	assert.equal(suggestUrlTypo('spoitfy.com')?.url, 'https://spotify.com/');
	assert.equal(suggestUrlTypo('redidt.com')?.url, 'https://reddit.com/');
	assert.equal(suggestUrlTypo('kurnk.;io')?.url, 'https://krunk.io/');

	const fromHistory = suggestUrlTypo('mycustm.dev', {
		extraSites: ['https://mycustom.dev/dashboard'],
	});
	assert.equal(fromHistory?.url, 'https://mycustom.dev/');
});

test('suggestUrlTypo avoids false positives on valid sites and search queries', () => {
	assert.equal(suggestUrlTypo('krunk.io'), null);
	assert.equal(suggestUrlTypo('https://google.com/'), null);
	assert.equal(suggestUrlTypo('how to cook pasta'), null);
	assert.equal(suggestUrlTypo('krunk game tips'), null);
	assert.equal(suggestUrlTypo('http://localhost:8080/'), null);
});

test('typoRows surfaces a top Did you mean row in omnibox ranking', () => {
	const rows = typoRows('krunk.;io');
	assert.equal(rows.length, 1);
	assert.equal(rows[0].title, 'Did you mean krunk.io?');
	assert.equal(rows[0].url, 'https://krunk.io/');

	const ranked = rankAndGroup('krunk.;io', rows, {
		urlLike: true,
		defaultUrl: 'https://krunk.;io/',
	});
	assert.equal(ranked.groups[0].key, 'default');
	assert.equal(ranked.groups[1].key, 'typo');
	assert.equal(ranked.groups[1].rows[0].url, 'https://krunk.io/');
});

test('buildShadowNavigationErrorHtml uses plain apostrophe, zero-scrollbar CSS, and clickable typo suggestion', () => {
	const html = buildShadowNavigationErrorHtml(
		'https://krunk.;io/',
		'Error: Hyper client: hyper_util::client::legacy::Error(Connect, InvalidDnsName)',
	);
	assert.ok(html.includes("<h1>This site can't be reached</h1>"));
	assert.ok(!html.includes('&rsquo;'));
	assert.ok(
		html.includes(
			'<a href="https://krunk.io/">Did you mean https://krunk.io/?</a>',
		),
	);
	assert.ok(html.includes('box-sizing:border-box'));
	assert.ok(html.includes('min-height:100%'));
	assert.ok(html.includes('max-width:100%'));
	assert.ok(html.includes('overflow-wrap:anywhere'));
});
