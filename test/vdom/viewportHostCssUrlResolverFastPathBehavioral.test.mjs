import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadUrlShape() {
	const result = await esbuild.build({
		entryPoints: ['src/urlShape.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

async function loadIsSafeCssUrlTail() {
	const src = fs.readFileSync('src/vdom/ViewportHost.ts', 'utf8');
	const start = src.indexOf('function isSafeCssUrlTail(');
	const end = src.indexOf('\n}', start) + 2;
	assert.ok(start >= 0 && end > start, 'missing isSafeCssUrlTail');
	const out = await esbuild.transform(`export ${src.slice(start, end)}`, {
		loader: 'ts',
		format: 'esm',
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(out.code).toString('base64')}#${Math.random()}`
	);
	return mod.isSafeCssUrlTail;
}

describe('src/vdom/ViewportHost makeCssUrlResolver fast path', () => {
	test('isSafeCssUrlTail accepts canonical paths/queries and rejects single quotes, escapes, dot-segments, and controls', async () => {
		const { fastCanonicalOrigin } = await loadUrlShape();
		const isSafeCssUrlTail = await loadIsSafeCssUrlTail();
		const cases = [
			['https://example.com/img/logo.png', true],
			['https://example.com/img/logo.png?v=1&a=2#top', true],
			["https://example.com/path?a='b'", false],
			["https://example.com/path?a='b'#frag", false],
			['https://example.com/encoded%20ok', false],
			['https://example.com/a/../b.png', false],
			['https://example.com/a/./b.png', false],
			['https://example.com/space here.png', false],
			['https://example.com/{id}.png', false],
			['https://example.com/back\\slash.png', false],
		];
		for (const [raw, expected] of cases) {
			const origin = fastCanonicalOrigin(raw);
			assert.ok(origin !== null, `expected canonical origin for ${raw}`);
			const hashIdx = raw.indexOf('#', origin.length);
			const end = hashIdx === -1 ? raw.length : hashIdx;
			assert.equal(
				isSafeCssUrlTail(raw, origin.length, end),
				expected,
				`unexpected isSafeCssUrlTail result for ${raw}`,
			);
		}
		assert.equal(fastCanonicalOrigin('https://xn--/a'), null);
	});

	test('makeCssUrlResolver fast path is present in ViewportHost.ts with single-quote guard', () => {
		const src = fs.readFileSync('src/vdom/ViewportHost.ts', 'utf8');
		assert.ok(
			src.includes("import { fastCanonicalOrigin } from '../urlShape'"),
		);
		assert.ok(src.includes('const fastOrigin = fastCanonicalOrigin(rawUrl);'));
		assert.ok(src.includes('c === 39'));
	});
});
