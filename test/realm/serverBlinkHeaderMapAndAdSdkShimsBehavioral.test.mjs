import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('blinkHeaderMap computes case-folded 24-bit hashes and deterministic bucket ordering', () => {
	const { blinkHeaderHash, blinkHeaderMapOrder } = loadTs(
		'src/server/blinkHeaderMap.ts',
	);

	const h1 = blinkHeaderHash('User-Agent');
	const h2 = blinkHeaderHash('user-agent');
	assert.equal(h1, h2);
	assert.ok(h1 > 0 && h1 <= 0xffffff);

	const hSingle = blinkHeaderHash('X');
	assert.equal(hSingle, blinkHeaderHash('x'));
	assert.ok(hSingle > 0 && hSingle <= 0xffffff);

	assert.deepEqual(blinkHeaderMapOrder([]), []);
	assert.deepEqual(blinkHeaderMapOrder(['accept']), ['accept']);

	// More than 4 entries forces table growth from 8 to 16 buckets.
	const names = [
		'sec-ch-ua',
		'sec-ch-ua-mobile',
		'sec-ch-ua-platform',
		'user-agent',
		'accept',
		'accept-language',
	];
	const order = blinkHeaderMapOrder(names);
	assert.equal(order.length, names.length);
	assert.deepEqual([...order].sort(), [...names].sort());
	assert.deepEqual(blinkHeaderMapOrder(names), order);
});

test('adSdkShims matches known display-ad SDK scripts and returns null otherwise', () => {
	const { matchAdSdkShim } = loadTs('src/server/adSdkShims.ts');
	const decoder = new TextDecoder();

	const gpt = matchAdSdkShim(
		new URL('https://securepubads.g.doubleclick.net/tag/js/gpt.js'),
	);
	assert.ok(gpt instanceof Uint8Array);
	assert.match(decoder.decode(gpt), /googletag/);

	const gptManaged = matchAdSdkShim(
		new URL('https://securepubads.g.doubleclick.net/pagead/managed/js/gpt/m1'),
	);
	assert.equal(gptManaged, gpt);
	assert.equal(
		matchAdSdkShim(new URL('https://www.googletagservices.com/tag/js/gpt.js')),
		gpt,
	);
	assert.equal(
		matchAdSdkShim(new URL('https://googletagservices.com/other.js')),
		null,
	);

	const adsbygoogle = matchAdSdkShim(
		new URL('https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js'),
	);
	assert.ok(adsbygoogle instanceof Uint8Array);
	assert.match(decoder.decode(adsbygoogle), /adsbygoogle/);

	const apstag = matchAdSdkShim(
		new URL('https://c.amazon-adsystem.com/aax2/apstag.js'),
	);
	assert.ok(apstag instanceof Uint8Array);
	assert.match(decoder.decode(apstag), /apstag/);

	const prebid = matchAdSdkShim(new URL('https://cdn.prebid.org/prebid.js'));
	assert.ok(prebid instanceof Uint8Array);
	assert.match(decoder.decode(prebid), /pbjs/);

	assert.equal(matchAdSdkShim(new URL('https://example.test/app.js')), null);
});
