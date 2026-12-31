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
					lowerAscii,
					matchPattern,
					NGRAM_SIZE,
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
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('urlFilter isSeparator, lowerAscii, urlInfo, parseUrlFilter, and preparePattern match Chromium rules', async () => {
	const {
		ANCHOR_BOUNDARY,
		ANCHOR_NONE,
		ANCHOR_SUBDOMAIN,
		isSeparator,
		lowerAscii,
		parseUrlFilter,
		preparePattern,
		urlInfo,
	} = await loadUrlFilter();

	// Separators vs non-separators.
	for (const ch of ['/', '?', ':', '&', '=', ' ', '^']) {
		assert.equal(isSeparator(ch.charCodeAt(0)), true, `expected sep for ${ch}`);
	}
	for (const ch of ['a', 'Z', '0', '9', '_', '-', '.', '%']) {
		assert.equal(
			isSeparator(ch.charCodeAt(0)),
			false,
			`expected non-sep for ${ch}`,
		);
	}
	assert.equal(isSeparator(0xe9), false);

	// lowerAscii fast path preserves identical reference.
	const lower = 'https://example.test/a';
	assert.equal(lowerAscii(lower), lower);
	assert.equal(lowerAscii('HTTPS://Example.TEST/A'), 'https://example.test/a');

	// urlInfo handles userinfo, port, and opaque URLs.
	const u1 = urlInfo(new URL('https://user:pass@sub.example.test:8443/path'));
	assert.equal(u1.spec.slice(u1.hostBegin, u1.hostEnd), 'sub.example.test');
	const u2 = urlInfo(new URL('data:text/plain,hello'));
	assert.equal(u2.hostBegin, 0);
	assert.equal(u2.hostEnd, 0);

	// parseUrlFilter anchor edge cases.
	assert.deepEqual(parseUrlFilter('|'), {
		pattern: '',
		left: ANCHOR_BOUNDARY,
		right: ANCHOR_NONE,
	});
	assert.deepEqual(parseUrlFilter('||example.test|'), {
		pattern: 'example.test',
		left: ANCHOR_SUBDOMAIN,
		right: ANCHOR_BOUNDARY,
	});

	// preparePattern drops anchor when adjacent to `*` and omits empty subpatterns.
	const p1 = preparePattern('*abc**def*', ANCHOR_BOUNDARY, ANCHOR_BOUNDARY);
	assert.equal(p1.left, ANCHOR_NONE);
	assert.equal(p1.right, ANCHOR_NONE);
	assert.deepEqual(p1.subs, ['abc', 'def']);
});

test('urlFilter matchPattern handles trailing ^, subdomain anchors, and empty subs', async () => {
	const {
		ANCHOR_BOUNDARY,
		ANCHOR_SUBDOMAIN,
		matchPattern,
		parseUrlFilter,
		preparePattern,
		urlInfo,
	} = await loadUrlFilter();

	const compile = (filter) => {
		const { pattern, left, right } = parseUrlFilter(filter);
		return preparePattern(pattern, left, right);
	};

	// Trailing ^ matches both a separator and end-of-string.
	const sepPat = compile('||example.test^');
	const uPath = urlInfo(new URL('https://sub.example.test/foo'));
	const uEnd = urlInfo(new URL('https://example.test'));
	const uBad = urlInfo(new URL('https://notexample.test/'));
	const uData = urlInfo(new URL('data:text/plain,example.test'));
	assert.equal(
		matchPattern(sepPat, uPath.lower, uPath.hostBegin, uPath.hostEnd),
		true,
	);
	assert.equal(
		matchPattern(sepPat, uEnd.lower, uEnd.hostBegin, uEnd.hostEnd),
		true,
	);
	assert.equal(
		matchPattern(sepPat, uBad.lower, uBad.hostBegin, uBad.hostEnd),
		false,
	);
	assert.equal(
		matchPattern(sepPat, uData.lower, uData.hostBegin, uData.hostEnd),
		false,
	);

	// Empty subs match when at least one side is unanchored, fail when both are anchored.
	assert.equal(
		matchPattern(
			{ subs: [], fuzzy: [], left: ANCHOR_BOUNDARY, right: ANCHOR_BOUNDARY },
			uEnd.lower,
			uEnd.hostBegin,
			uEnd.hostEnd,
		),
		false,
	);
	assert.equal(
		matchPattern(
			{ subs: [], fuzzy: [], left: ANCHOR_SUBDOMAIN, right: 0 },
			uEnd.lower,
			uEnd.hostBegin,
			uEnd.hostEnd,
		),
		true,
	);
});

test('urlFilter patternNgrams and textNgrams align and break on *, ^, and non-ASCII bytes', async () => {
	const { NGRAM_SIZE, patternNgrams, textNgrams } = await loadUrlFilter();
	assert.equal(NGRAM_SIZE, 5);

	// `abc^defgh*ij\u00e9klmno` produces only n-grams for `defgh` (1) and `klmno` (1).
	const pat = 'Abc^defgh*ij\u00e9klmno';
	const patHashes = patternNgrams(pat);
	assert.equal(patHashes.length, 2);

	const out = new Int32Array(64);
	const count = textNgrams('https://example.test/defgh/klmno', out);
	const textSet = new Set(out.subarray(0, count));
	assert.equal(textSet.has(patHashes[0]), true);
	assert.equal(textSet.has(patHashes[1]), true);

	// Buffer cap and short inputs.
	const small = new Int32Array(3);
	assert.equal(textNgrams('abcdefghij', small), 3);
	assert.equal(textNgrams('abcd', out), 0);
	assert.equal(textNgrams('abcdef', new Int32Array(0)), 0);
});
