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

const { RewriteCache } = await loadModule('src/server/rewriteCache.ts');
const { unsafeHeaderNames, needsPreflight, corsCheck, exposedHeaders } =
	await loadModule('src/server/cors.ts');

describe('src/server/rewriteCache', () => {
	test('computes deterministic 64-hex keys for inline and large two-stage bodies', async () => {
		const cache = new RewriteCache();
		const enc = new TextEncoder();
		const small = enc.encode('console.log(1);');
		const k1 = await cache.key(['https://a.example/s.js', 'generic'], small);
		const k2 = await cache.key(['https://a.example/s.js', 'generic'], small);
		const k3 = await cache.key(['https://b.example/s.js', 'generic'], small);
		assert.match(k1, /^[0-9a-f]{64}$/);
		assert.equal(k1, k2);
		assert.notEqual(k1, k3);

		const large = new Uint8Array(130 * 1024);
		large[0] = 65;
		const kl1 = await cache.key(['https://a.example/big.js'], large);
		large[0] = 66;
		const kl2 = await cache.key(['https://a.example/big.js'], large);
		assert.match(kl1, /^[0-9a-f]{64}$/);
		assert.notEqual(kl1, kl2);
	});
});

describe('src/server/cors', () => {
	test('evaluates safelisted headers, preflight need, CORS check, and exposed headers', () => {
		const ignore = (name) => name === 'x-proxy';
		const simple = new Headers({
			accept: 'text/plain',
			'content-type': 'text/plain; charset=utf-8',
			range: 'bytes=0-10',
			'x-proxy': '1',
		});
		assert.deepEqual(unsafeHeaderNames(simple, ignore), []);
		assert.equal(needsPreflight('GET', []), false);
		assert.equal(needsPreflight('PUT', []), true);

		const unsafe = new Headers({ 'x-custom': '1', range: 'bytes=10-2' });
		assert.deepEqual(unsafeHeaderNames(unsafe, ignore), ['range', 'x-custom']);
		assert.equal(needsPreflight('GET', ['x-custom']), true);

		assert.equal(
			corsCheck(
				new Headers({ 'access-control-allow-origin': '*' }),
				'https://a.example',
				false,
			),
			true,
		);
		assert.equal(
			corsCheck(
				new Headers({ 'access-control-allow-origin': '*' }),
				'https://a.example',
				true,
			),
			false,
		);
		assert.equal(
			corsCheck(
				new Headers({
					'access-control-allow-origin': 'https://a.example',
					'access-control-allow-credentials': 'true',
				}),
				'https://a.example',
				true,
			),
			true,
		);

		const resHeaders = new Headers({
			'content-type': 'application/json',
			'x-secret': '1',
			'set-cookie': 's=1',
			'access-control-expose-headers': '*',
		});
		const anon = exposedHeaders(resHeaders, false);
		assert.equal(anon.get('content-type'), 'application/json');
		assert.equal(anon.get('x-secret'), '1');
		assert.equal(anon.get('set-cookie'), null);

		const cred = exposedHeaders(resHeaders, true);
		assert.equal(cred.get('content-type'), 'application/json');
		assert.equal(cred.get('x-secret'), null);
	});
});
