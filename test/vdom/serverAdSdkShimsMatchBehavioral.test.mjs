import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadAdSdkShims() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { matchAdSdkShim } from './src/server/adSdkShims.ts';`,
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

test('matchAdSdkShim returns matching shims for gpt, adsense, apstag, prebid and null for misses', async () => {
	const { matchAdSdkShim } = await loadAdSdkShims();
	const decoder = new TextDecoder();

	// Misses
	assert.equal(matchAdSdkShim(new URL('https://example.com/app.js')), null);
	assert.equal(
		matchAdSdkShim(new URL('https://securepubads.g.doubleclick.net/other.js')),
		null,
	);
	assert.equal(
		matchAdSdkShim(new URL('https://www.googletagservices.com/other.js')),
		null,
	);
	assert.equal(
		matchAdSdkShim(new URL('https://pagead2.googlesyndication.com/other.js')),
		null,
	);
	assert.equal(
		matchAdSdkShim(new URL('https://c.amazon-adsystem.com/other.js')),
		null,
	);

	// GPT hits (all 4 host/path forms return identical cached bytes)
	const gpt1 = matchAdSdkShim(
		new URL('https://securepubads.g.doubleclick.net/tag/js/gpt.js'),
	);
	const gpt2 = matchAdSdkShim(
		new URL(
			'https://securepubads.g.doubleclick.net/pagead/managed/js/gpt/m2026/pubads_impl.js',
		),
	);
	const gpt3 = matchAdSdkShim(
		new URL('https://www.googletagservices.com/tag/js/gpt.js'),
	);
	const gpt4 = matchAdSdkShim(
		new URL('https://googletagservices.com/tag/js/gpt.js'),
	);
	assert.ok(gpt1 instanceof Uint8Array);
	assert.equal(gpt1, gpt2);
	assert.equal(gpt1, gpt3);
	assert.equal(gpt1, gpt4);
	assert.match(decoder.decode(gpt1), /w\.googletag/);

	// AdSense hit
	const adsense = matchAdSdkShim(
		new URL('https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js'),
	);
	assert.ok(adsense instanceof Uint8Array);
	assert.match(decoder.decode(adsense), /w\.adsbygoogle/);

	// apstag hits (both hosts)
	const apstag1 = matchAdSdkShim(
		new URL('https://c.amazon-adsystem.com/aax2/apstag.js'),
	);
	const apstag2 = matchAdSdkShim(
		new URL('https://amazon-adsystem.com/aax2/apstag.js'),
	);
	assert.ok(apstag1 instanceof Uint8Array);
	assert.equal(apstag1, apstag2);
	assert.match(decoder.decode(apstag1), /w\.apstag/);

	// Prebid hit (any path on cdn.prebid.org)
	const prebid = matchAdSdkShim(
		new URL('https://cdn.prebid.org/releases/prebid.js'),
	);
	assert.ok(prebid instanceof Uint8Array);
	assert.match(decoder.decode(prebid), /w\.pbjs/);
});
