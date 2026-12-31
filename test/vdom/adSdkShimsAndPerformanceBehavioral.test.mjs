import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { matchAdSdkShim } from './src/server/adSdkShims.ts';
				export {
					VirtualPerformance,
					VirtualStorageManager,
				} from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

const dec = new TextDecoder();

test('matchAdSdkShim matches known ad SDKs and rejects spoofed hostnames and paths', async () => {
	const { matchAdSdkShim } = await loadModules();

	const adsbygoogle = matchAdSdkShim(
		new URL('https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js'),
	);
	assert.ok(adsbygoogle instanceof Uint8Array);
	assert.ok(dec.decode(adsbygoogle).includes('adsbygoogle'));
	assert.equal(
		matchAdSdkShim(
			new URL('https://pagead2.googlesyndication.com/pagead/js/other.js'),
		),
		null,
	);

	const gpt = matchAdSdkShim(
		new URL('https://securepubads.g.doubleclick.net/tag/js/gpt.js'),
	);
	assert.ok(gpt instanceof Uint8Array);
	assert.ok(dec.decode(gpt).includes('googletag'));
	assert.equal(
		matchAdSdkShim(
			new URL(
				'https://securepubads.g.doubleclick.net/pagead/managed/js/gpt/v1/gpt.js',
			),
		),
		gpt,
	);
	assert.equal(
		matchAdSdkShim(new URL('https://securepubads.g.doubleclick.net/other.js')),
		null,
	);
	assert.equal(
		matchAdSdkShim(new URL('https://www.googletagservices.com/tag/js/gpt.js')),
		gpt,
	);
	assert.equal(
		matchAdSdkShim(new URL('https://googletagservices.com/tag/js/gpt.js')),
		gpt,
	);

	const apstag = matchAdSdkShim(
		new URL('https://c.amazon-adsystem.com/aax2/apstag.js'),
	);
	assert.ok(apstag instanceof Uint8Array);
	assert.ok(dec.decode(apstag).includes('apstag'));
	assert.equal(
		matchAdSdkShim(new URL('https://amazon-adsystem.com/aax2/apstag.js')),
		apstag,
	);

	const prebid = matchAdSdkShim(new URL('https://cdn.prebid.org/prebid.js'));
	assert.ok(prebid instanceof Uint8Array);
	assert.ok(dec.decode(prebid).includes('pbjs'));

	// Spoof rejections.
	for (const bad of [
		'https://notpagead2.googlesyndication.com/pagead/js/adsbygoogle.js',
		'https://evil-googletagmanager.com/tag/js/gpt.js',
		'https://pagead2.googlesyndication.com.evil.com/pagead/js/adsbygoogle.js',
		'https://example.com/tag/js/gpt.js',
	]) {
		assert.equal(matchAdSdkShim(new URL(bad)), null, bad);
	}
});

test('VirtualPerformance supports marks, measures, filtering, clearing, and missing-mark SyntaxError', async () => {
	const { VirtualPerformance } = await loadModules();
	const perf = new VirtualPerformance();

	assert.ok(Number.isFinite(perf.now()) && perf.now() >= 0);

	perf.mark('start');
	perf.mark('end');
	const m = perf.measure('span', 'start', 'end');
	assert.equal(m.name, 'span');
	assert.equal(m.entryType, 'measure');
	assert.ok(Number.isFinite(m.duration));

	assert.equal(perf.getEntriesByType('mark').length, 2);
	assert.equal(perf.getEntriesByType('measure').length, 1);
	assert.equal(perf.getEntriesByName('start', 'mark').length, 1);
	assert.equal(perf.getEntriesByName('start', 'measure').length, 0);

	assert.throws(
		() => perf.measure('bad', 'does-not-exist', 'end'),
		(err) => err.name === 'SyntaxError',
	);

	perf.clearMarks('start');
	assert.equal(perf.getEntriesByName('start').length, 0);
	assert.equal(perf.getEntriesByType('mark').length, 1);

	perf.clearMeasures('span');
	assert.equal(perf.getEntriesByType('measure').length, 0);

	perf.clearMarks();
	assert.equal(perf.getEntriesByType('mark').length, 0);
});

test('VirtualStorageManager.estimate returns finite non-negative quota and usage', async () => {
	const { VirtualStorageManager } = await loadModules();
	const storage = new VirtualStorageManager();
	const est = await storage.estimate();
	assert.equal(typeof est.quota, 'number');
	assert.equal(typeof est.usage, 'number');
	assert.ok(Number.isFinite(est.quota) && est.quota >= 0);
	assert.ok(Number.isFinite(est.usage) && est.usage >= 0);
});
