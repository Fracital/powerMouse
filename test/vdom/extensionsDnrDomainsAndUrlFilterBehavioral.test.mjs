import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const domains = await loadModule('src/extensions/dnr/domains.ts');
const urlFilter = await loadModule('src/extensions/dnr/urlFilter.ts');

describe('src/extensions/dnr/domains', () => {
	test('domainIs, sortedDomains, and longestMatchingSubdomain match linear and binary-search paths', () => {
		assert.equal(domains.domainIs('sub.example.com', 'example.com'), true);
		assert.equal(domains.domainIs('sub.example.com.', 'example.com'), true);
		assert.equal(domains.domainIs('notexample.com', 'example.com'), false);
		assert.equal(domains.domainIs('a.b.com', '.b.com'), true);

		const small = domains.sortedDomains(['EXAMPLE.COM', 'sub.example.com']);
		assert.equal(
			domains.longestMatchingSubdomain('a.sub.example.com.', small),
			'sub.example.com'.length,
		);

		const large = domains.sortedDomains([
			'alpha.test',
			'beta.test',
			'gamma.test',
			'delta.test',
			'example.com',
			'sub.example.com',
		]);
		assert.equal(
			domains.longestMatchingSubdomain('x.sub.example.com', large),
			'sub.example.com'.length,
		);
		assert.equal(domains.longestMatchingSubdomain('other.org', large), 0);
	});

	test('hostMatchesLists enforces strictly-longer exclusion and suffixHashes matches domainHash', () => {
		assert.equal(
			domains.hostMatchesLists(
				'allow.sub.example.com',
				['example.com'],
				['sub.example.com'],
			),
			false,
		);
		assert.equal(
			domains.hostMatchesLists(
				'block.allow.example.com',
				['block.allow.example.com'],
				['allow.example.com'],
			),
			true,
		);
		assert.equal(domains.bucketKey('.example.com.'), 'example.com');

		const suffixes = domains.hostSuffixes('a.b.example.com.', []);
		assert.deepEqual(suffixes, [
			'a.b.example.com',
			'b.example.com',
			'example.com',
			'com',
		]);
		const buf = new Int32Array(8);
		const count = domains.suffixHashes('a.b.example.com.', buf);
		assert.equal(count, 4);
		assert.deepEqual(
			[...buf.subarray(0, count)],
			[...suffixes].reverse().map(domains.domainHash),
		);
	});
});

describe('src/extensions/dnr/urlFilter', () => {
	test('isSeparator, urlInfo, and lowerAscii handle ASCII separators and userinfo', () => {
		assert.equal(urlFilter.isSeparator('/'.charCodeAt(0)), true);
		assert.equal(urlFilter.isSeparator('?'.charCodeAt(0)), true);
		assert.equal(urlFilter.isSeparator('a'.charCodeAt(0)), false);
		assert.equal(urlFilter.isSeparator('_'.charCodeAt(0)), false);
		assert.equal(urlFilter.isSeparator('%'.charCodeAt(0)), false);
		assert.equal(urlFilter.isSeparator(0x80), false);

		const info = urlFilter.urlInfo(
			new URL('https://user:pass@Sub.Example.COM/Path?A=1'),
		);
		assert.equal(
			info.spec.slice(info.hostBegin, info.hostEnd),
			'sub.example.com',
		);
		assert.equal(info.lower, info.spec.toLowerCase());
	});

	test('matchPattern handles anchors, wildcards, separator ^, and n-grams match textNgrams', () => {
		const parsed = urlFilter.parseUrlFilter('||example.com/ad^*track^');
		assert.equal(parsed.left, urlFilter.ANCHOR_SUBDOMAIN);
		assert.equal(parsed.right, urlFilter.ANCHOR_NONE);
		const pat = urlFilter.preparePattern(
			parsed.pattern,
			parsed.left,
			parsed.right,
		);

		const ok = urlFilter.urlInfo(new URL('https://sub.example.com/ad/v1track'));
		assert.equal(
			urlFilter.matchPattern(pat, ok.lower, ok.hostBegin, ok.hostEnd),
			true,
		);
		const badHost = urlFilter.urlInfo(
			new URL('https://notexample.com/ad/v1track'),
		);
		assert.equal(
			urlFilter.matchPattern(
				pat,
				badHost.lower,
				badHost.hostBegin,
				badHost.hostEnd,
			),
			false,
		);

		const patGrams = urlFilter.patternNgrams(parsed.pattern);
		const textBuf = new Int32Array(ok.lower.length);
		const n = urlFilter.textNgrams(ok.lower, textBuf);
		const textSet = new Set(textBuf.subarray(0, n));
		assert.ok(patGrams.length > 0);
		for (const gram of patGrams) assert.equal(textSet.has(gram), true);
	});
});
