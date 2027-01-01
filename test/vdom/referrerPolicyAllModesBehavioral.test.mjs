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

describe('src/referrerPolicy refererFor W3C modes', () => {
	test('handles all modes, userinfo/fragment stripping, and non-http sources', () => {
		assert.equal(DEFAULT_REFERRER_POLICY, 'strict-origin-when-cross-origin');
		const src = new URL('https://user:pass@app.example.com/a/b?q=1#frag');
		const same = new URL('https://app.example.com/c');
		const crossHttps = new URL('https://other.example.net/d');
		const crossHttp = new URL('http://other.example.net/d');
		const stripped = 'https://app.example.com/a/b?q=1';
		const origin = 'https://app.example.com/';

		assert.equal(refererFor(src, same, 'no-referrer'), null);
		assert.equal(refererFor(src, crossHttp, 'unsafe-url'), stripped);
		assert.equal(refererFor(src, crossHttp, 'origin'), origin);

		assert.equal(refererFor(src, same, 'same-origin'), stripped);
		assert.equal(refererFor(src, crossHttps, 'same-origin'), null);

		assert.equal(refererFor(src, same, 'strict-origin'), origin);
		assert.equal(refererFor(src, crossHttps, 'strict-origin'), origin);
		assert.equal(refererFor(src, crossHttp, 'strict-origin'), null);

		assert.equal(
			refererFor(src, crossHttps, 'no-referrer-when-downgrade'),
			stripped,
		);
		assert.equal(
			refererFor(src, crossHttp, 'no-referrer-when-downgrade'),
			null,
		);

		assert.equal(refererFor(src, same, 'origin-when-cross-origin'), stripped);
		assert.equal(
			refererFor(src, crossHttp, 'origin-when-cross-origin'),
			origin,
		);

		assert.equal(
			refererFor(src, same, 'strict-origin-when-cross-origin'),
			stripped,
		);
		assert.equal(
			refererFor(src, crossHttps, 'strict-origin-when-cross-origin'),
			origin,
		);
		assert.equal(
			refererFor(src, crossHttp, 'strict-origin-when-cross-origin'),
			null,
		);

		assert.equal(
			refererFor(new URL('data:text/html,hi'), same, 'unsafe-url'),
			null,
		);
		assert.equal(refererFor(new URL('about:blank'), same, 'unsafe-url'), null);
	});
});
