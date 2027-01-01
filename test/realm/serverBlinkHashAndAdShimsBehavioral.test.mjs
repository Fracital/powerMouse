import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadBundle(entrySource) {
	const result = await esbuild.build({
		stdin: {
			contents: entrySource,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('blinkHeaderHash: 24-bit case-insensitive determinism across single-char and long names', async () => {
	const { blinkHeaderHash } = await loadBundle(
		`export * from './src/server/blinkHeaderMap.ts';`,
	);

	// 1-char header name uses ReadSmall path
	const hA = blinkHeaderHash('A');
	const ha = blinkHeaderHash('a');
	assert.equal(hA, ha);
	assert.equal(hA >>> 24, 0);

	// case-insensitive match for medium and >24-char names (48B+ UTF-16 path)
	for (const name of [
		'User-Agent',
		'sec-ch-ua-platform',
		'X-Custom-Very-Long-Header-Name-For-Rapidhash',
	]) {
		const lower = blinkHeaderHash(name.toLowerCase());
		const upper = blinkHeaderHash(name.toUpperCase());
		const mixed = blinkHeaderHash(name);
		assert.equal(lower, upper);
		assert.equal(lower, mixed);
		assert.equal(lower >>> 24, 0);
	}

	assert.notEqual(
		blinkHeaderHash('sec-ch-ua'),
		blinkHeaderHash('sec-ch-ua-mobile'),
	);
});

test('matchAdSdkShim: matches GPT, AdSense, apstag, and prebid URLs only', async () => {
	const { matchAdSdkShim } = await loadBundle(
		`export * from './src/server/adSdkShims.ts';`,
	);
	const dec = new TextDecoder();

	const gpt = matchAdSdkShim(
		new URL('https://securepubads.g.doubleclick.net/tag/js/gpt.js'),
	);
	assert.ok(gpt instanceof Uint8Array);
	assert.match(dec.decode(gpt), /googletag/);

	assert.ok(
		matchAdSdkShim(
			new URL(
				'https://securepubads.g.doubleclick.net/pagead/managed/js/gpt/m2026/pubads_impl.js',
			),
		),
	);
	assert.ok(
		matchAdSdkShim(new URL('https://www.googletagservices.com/tag/js/gpt.js')),
	);
	assert.equal(
		matchAdSdkShim(new URL('https://www.googletagservices.com/other.js')),
		null,
	);

	const ads = matchAdSdkShim(
		new URL('https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js'),
	);
	assert.ok(ads && dec.decode(ads).includes('adsbygoogle'));

	const aps = matchAdSdkShim(
		new URL('https://c.amazon-adsystem.com/aax2/apstag.js'),
	);
	assert.ok(aps && dec.decode(aps).includes('apstag'));

	const pb = matchAdSdkShim(new URL('https://cdn.prebid.org/latest/prebid.js'));
	assert.ok(pb && dec.decode(pb).includes('requestBids'));

	assert.equal(matchAdSdkShim(new URL('https://example.com/app.js')), null);
});
