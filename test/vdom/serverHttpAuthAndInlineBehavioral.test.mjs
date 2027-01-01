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

const { requestIdentity } = await loadModule('src/server/httpAuth.ts');
const { isInlineToken, putInline, takeInline } = await loadModule(
	'src/server/inline.ts',
);

describe('src/server/httpAuth', () => {
	test('validates requestIdentity URL match, http->https upgrade, and percent decoding', () => {
		const httpsUrl = new URL('https://site.example/app?a=1');
		assert.equal(requestIdentity(null, httpsUrl), null);
		assert.deepEqual(
			requestIdentity('alice%20a:p%3A1 https://site.example/app?a=1', httpsUrl),
			{ user: 'alice a', password: 'p:1' },
		);
		assert.deepEqual(
			requestIdentity('bob:pw http://site.example/app?a=1', httpsUrl),
			{ user: 'bob', password: 'pw' },
		);
		assert.equal(
			requestIdentity('bob:pw https://other.example/app?a=1', httpsUrl),
			null,
		);
		assert.equal(requestIdentity('bob:pw not-a-url', httpsUrl), null);
	});
});

describe('src/server/inline', () => {
	test('validates inline tokens and handles single-use and waiter-first handoffs', async () => {
		const tokA = 'ABCDEFGHIJKLMNOPQRSTUV';
		const tokB = 'abcdefghijklmnopqr_-12';
		assert.equal(isInlineToken(tokA), true);
		assert.equal(isInlineToken(tokB), true);
		assert.equal(isInlineToken('short'), false);
		assert.equal(isInlineToken('ABCDEFGHIJKLMNOPQRSTU!'), false);

		putInline(tokA, {
			directory: '/stomp/k1/',
			markup: '<p>hi</p>',
			url: 'https://site.example/',
		});
		assert.equal(await takeInline(tokA, '/stomp/k2/'), null);

		putInline(tokA, {
			directory: '/stomp/k1/',
			markup: '<p>hi</p>',
			url: 'https://site.example/',
		});
		const doc = await takeInline(tokA, '/stomp/k1/');
		assert.equal(doc?.markup, '<p>hi</p>');

		const waiting = takeInline(tokB, '/stomp/k1/');
		putInline(tokB, {
			directory: '/stomp/k1/',
			markup: '<p>race</p>',
			url: 'https://site.example/',
		});
		const raced = await waiting;
		assert.equal(raced?.markup, '<p>race</p>');
	});
});
