import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadReferrerPolicy() {
	const result = await esbuild.build({
		entryPoints: ['src/referrerPolicy.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { DEFAULT_REFERRER_POLICY, refererFor } = await loadReferrerPolicy();

describe('referrerPolicy refererFor', () => {
	const src = new URL('https://user:pass@app.example.com/a/b?c=1#frag');
	const srcPlain = new URL('https://app.example.com/a/b?c=1#frag');
	const same = new URL('https://app.example.com/other');
	const cross = new URL('https://other.example.org/x');
	const downgrade = new URL('http://other.example.org/x');

	test('strips credentials and hash and returns null for non-http(s) sources', () => {
		assert.equal(DEFAULT_REFERRER_POLICY, 'strict-origin-when-cross-origin');
		assert.equal(
			refererFor(src, same, 'unsafe-url'),
			'https://app.example.com/a/b?c=1',
		);
		assert.equal(
			refererFor(srcPlain, same, 'unsafe-url'),
			'https://app.example.com/a/b?c=1',
		);
		assert.equal(refererFor(new URL('about:blank'), cross, 'unsafe-url'), null);
		assert.equal(
			refererFor(new URL('data:text/html,hi'), cross, 'unsafe-url'),
			null,
		);
	});

	test('handles all referrer policies across same-origin, cross-origin, and downgrade', () => {
		assert.equal(refererFor(srcPlain, same, 'no-referrer'), null);
		assert.equal(
			refererFor(srcPlain, downgrade, 'origin'),
			'https://app.example.com/',
		);
		assert.equal(
			refererFor(srcPlain, same, 'same-origin'),
			'https://app.example.com/a/b?c=1',
		);
		assert.equal(refererFor(srcPlain, cross, 'same-origin'), null);
		assert.equal(
			refererFor(srcPlain, cross, 'strict-origin'),
			'https://app.example.com/',
		);
		assert.equal(refererFor(srcPlain, downgrade, 'strict-origin'), null);
		assert.equal(
			refererFor(srcPlain, cross, 'no-referrer-when-downgrade'),
			'https://app.example.com/a/b?c=1',
		);
		assert.equal(
			refererFor(srcPlain, downgrade, 'no-referrer-when-downgrade'),
			null,
		);
		assert.equal(
			refererFor(srcPlain, same, 'origin-when-cross-origin'),
			'https://app.example.com/a/b?c=1',
		);
		assert.equal(
			refererFor(srcPlain, downgrade, 'origin-when-cross-origin'),
			'https://app.example.com/',
		);
		assert.equal(
			refererFor(srcPlain, same, 'strict-origin-when-cross-origin'),
			'https://app.example.com/a/b?c=1',
		);
		assert.equal(
			refererFor(srcPlain, cross, 'strict-origin-when-cross-origin'),
			'https://app.example.com/',
		);
		assert.equal(
			refererFor(srcPlain, downgrade, 'strict-origin-when-cross-origin'),
			null,
		);
	});
});
