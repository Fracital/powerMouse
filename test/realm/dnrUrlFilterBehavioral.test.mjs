import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadUrlFilter() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/extensions/dnr/urlFilter.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	const fn = new Function(
		'exports',
		'require',
		'module',
		res.outputFiles[0].text,
	);
	fn(mod.exports, require, mod);
	return mod.exports;
}

const api = loadUrlFilter();

test('dnr urlFilter handles isSeparator, lowerAscii, anchors, and ^ separator matching', () => {
	assert.equal(api.isSeparator('/'.charCodeAt(0)), true);
	assert.equal(api.isSeparator('?'.charCodeAt(0)), true);
	assert.equal(api.isSeparator('a'.charCodeAt(0)), false);
	assert.equal(api.isSeparator('-'.charCodeAt(0)), false);
	assert.equal(api.isSeparator('_'.charCodeAt(0)), false);
	assert.equal(api.isSeparator('.'.charCodeAt(0)), false);
	assert.equal(api.isSeparator('%'.charCodeAt(0)), false);
	assert.equal(api.isSeparator(0x80), false);

	assert.equal(api.lowerAscii('AbC-123'), 'abc-123');

	const subParsed = api.parseUrlFilter('||example.com/ad^');
	const sub = api.preparePattern(
		subParsed.pattern,
		subParsed.left,
		subParsed.right,
	);
	const m = (pat, raw) => {
		const info = api.urlInfo(new URL(raw));
		return api.matchPattern(pat, info.spec, info.hostBegin, info.hostEnd);
	};
	assert.equal(m(sub, 'https://cdn.example.com/ad?x=1'), true);
	assert.equal(m(sub, 'https://example.com/ad'), true);
	assert.equal(m(sub, 'https://notexample.com/ad'), false);

	const exactParsed = api.parseUrlFilter('|https://example.com/end|');
	const exact = api.preparePattern(
		exactParsed.pattern,
		exactParsed.left,
		exactParsed.right,
	);
	assert.equal(m(exact, 'https://example.com/end'), true);
	assert.equal(m(exact, 'https://example.com/end/'), false);

	const parsed = api.parseUrlFilter('||ads.test/*');
	assert.equal(parsed.left, api.ANCHOR_SUBDOMAIN);
	assert.equal(parsed.right, api.ANCHOR_NONE);
});

test('dnr urlFilter patternNgrams are always present in matching textNgrams', () => {
	const pat = 'tracking/pixel';
	const url = 'https://cdn.example.test/v1/tracking/pixel.gif';
	const pGrams = api.patternNgrams(pat);
	const buf = new Int32Array(256);
	const count = api.textNgrams(url, buf);
	const present = new Set(buf.subarray(0, count));
	assert.ok(pGrams.length > 0);
	for (const g of pGrams) {
		assert.equal(present.has(g), true);
	}
});
