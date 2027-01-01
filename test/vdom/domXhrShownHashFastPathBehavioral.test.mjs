import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';

const source = fs.readFileSync(
	'src/inject/dom/modules/XMLHttpRequest.ts',
	'utf8',
);

function extractStripHash(tsSource) {
	const match =
		/function stripHash\(href: string\): string \{([\s\S]*?)\n\}/.exec(
			tsSource,
		);
	assert.ok(match, 'expected stripHash helper in XMLHttpRequest.ts');
	return new Function('href', match[1]);
}

const stripHash = extractStripHash(source);

function slowStripHash(href) {
	const u = new URL(href);
	u.hash = '';
	return u.href;
}

describe('src/inject/dom/modules/XMLHttpRequest stripHash fast path', () => {
	test('matches new URL(href) with hash cleared across serialized URLs', () => {
		const cases = [
			'https://example.com/',
			'https://example.com/path/to/resource',
			'https://example.com/path#frag',
			'https://example.com/path#',
			'https://example.com/path?a=1&b=2#sec',
			'https://example.com/path%23notfrag?x=1#real',
			'https://user:pass@example.com/secret?k=v#top',
			'https://example.com/no-hash?q=%23hash',
		];
		for (const raw of cases) {
			const href = new URL(raw).href;
			assert.equal(stripHash(href), slowStripHash(href), raw);
		}
	});

	test('replaces URL clones for shown, plain, and sentURL in send()', () => {
		assert.equal(source.includes('new URL(target.href)'), false);
		assert.equal(source.includes('new URL(sent.href)'), false);
		assert.equal(
			source.includes('const shown = stripHash(target.href);'),
			true,
		);
		assert.equal(
			source.includes('const plain = stripHash(target.href);'),
			true,
		);
		assert.equal(
			source.includes('this.#sentURL = stripHash(sent.href);'),
			true,
		);
	});
});
