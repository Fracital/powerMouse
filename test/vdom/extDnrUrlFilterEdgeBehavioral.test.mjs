import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadUrlFilter() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					ANCHOR_BOUNDARY,
					ANCHOR_NONE,
					ANCHOR_SUBDOMAIN,
					isSeparator,
					matchPattern,
					parseUrlFilter,
					patternNgrams,
					preparePattern,
					textNgrams,
					urlInfo,
				} from './src/extensions/dnr/urlFilter.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('urlFilter handles userinfo host offsets, subdomain/boundary/wildcard anchors, and trailing separator', async () => {
	const {
		ANCHOR_BOUNDARY,
		ANCHOR_NONE,
		ANCHOR_SUBDOMAIN,
		isSeparator,
		matchPattern,
		parseUrlFilter,
		preparePattern,
		urlInfo,
	} = await loadUrlFilter();

	const info = urlInfo(
		new URL('https://user:pass@sub.example.com:8443/a/b?c=1'),
	);
	assert.equal(
		info.spec.slice(info.hostBegin, info.hostEnd),
		'sub.example.com',
	);

	const match = (filter, urlStr) => {
		const u = urlInfo(new URL(urlStr));
		const parsed = parseUrlFilter(filter);
		const pat = preparePattern(parsed.pattern, parsed.left, parsed.right);
		return matchPattern(pat, u.lower, u.hostBegin, u.hostEnd);
	};

	assert.equal(parseUrlFilter('||example.com^').left, ANCHOR_SUBDOMAIN);
	assert.equal(parseUrlFilter('|https://a.test|').left, ANCHOR_BOUNDARY);
	assert.equal(parseUrlFilter('|https://a.test|').right, ANCHOR_BOUNDARY);
	assert.equal(parseUrlFilter('|').right, ANCHOR_NONE);

	// Subdomain anchor matches apex and subdomain, not suffix collision.
	assert.equal(match('||example.com^', 'https://example.com/'), true);
	assert.equal(match('||example.com^', 'https://a.b.example.com/x'), true);
	assert.equal(match('||example.com^', 'https://badexample.com/'), false);
	// Trailing ^ matches end of URL.
	assert.equal(match('||example.com/end^', 'https://example.com/end'), true);
	// |* strips left anchor; *| strips right anchor.
	assert.equal(match('|*needle*|', 'https://example.com/needle/tail'), true);
	// Wildcard multi-subpattern with fuzzy separator.
	assert.equal(
		match('||example.com^*token=1^', 'https://example.com/p?token=1&x=2'),
		true,
	);
	assert.equal(isSeparator(':'.charCodeAt(0)), true);
	assert.equal(isSeparator('_'.charCodeAt(0)), false);
	assert.equal(isSeparator('%'.charCodeAt(0)), false);
	assert.equal(isSeparator(0x80), false);
});

test('patternNgrams matches textNgrams subset and resets across * and ^', async () => {
	const { patternNgrams, textNgrams } = await loadUrlFilter();

	const pat = patternNgrams('ab*Example^cd');
	assert.equal(pat.length, 3); // 'examp', 'xampl', 'ample'

	const lower = 'https://example.com/abcd';
	const buf = new Int32Array(64);
	const count = textNgrams(lower, buf);
	const textSet = new Set(buf.subarray(0, count));
	for (const gram of pat) assert.equal(textSet.has(gram), true);

	assert.equal(textNgrams('short', new Int32Array(0)), 0);
});
