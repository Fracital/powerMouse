import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRewriteCache() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/server/rewriteCache.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

function makeMemoryCaches() {
	const stores = new Map();
	const keyOf = (req) => (typeof req === 'string' ? req : req.url);
	return {
		async open(name) {
			let store = stores.get(name);
			if (!store) {
				store = new Map();
				stores.set(name, store);
			}
			return {
				async match(req) {
					const hit = store.get(keyOf(req));
					return hit ? hit.clone() : undefined;
				},
				async put(req, res) {
					store.set(keyOf(req), res.clone());
				},
				async delete(req) {
					return store.delete(keyOf(req));
				},
				async keys() {
					return [...store.keys()].map((url) => new Request(url));
				},
			};
		},
		async delete(name) {
			return stores.delete(name);
		},
	};
}

test('RewriteCache key() hashes parts and bodies deterministically across small and large inputs', async () => {
	const { RewriteCache } = await loadRewriteCache();
	const cache = new RewriteCache();

	const smallA = new Uint8Array([1, 2, 3]);
	const smallB = new Uint8Array([1, 2, 4]);
	const k1 = await cache.key(['https://a.test/app.js', 'module'], smallA);
	const k2 = await cache.key(['https://a.test/app.js', 'module'], smallA);
	const k3 = await cache.key(['https://a.test/app.js', 'module'], smallB);
	const k4 = await cache.key(['https://b.test/app.js', 'module'], smallA);

	assert.match(k1, /^[0-9a-f]{64}$/);
	assert.equal(k1, k2);
	assert.notEqual(k1, k3);
	assert.notEqual(k1, k4);

	const big = new Uint8Array(130 * 1024);
	big[0] = 7;
	big[big.length - 1] = 9;
	const kBig = await cache.key(['https://big.test/bundle.js'], big);
	assert.match(kBig, /^[0-9a-f]{64}$/);
	assert.equal(kBig, await cache.key(['https://big.test/bundle.js'], big));
});

test('RewriteCache put/match, isEmpty, clear, and adopt generation lifecycle work cleanly', async () => {
	const prevCaches = globalThis.caches;
	globalThis.caches = makeMemoryCaches();
	try {
		const { RewriteCache } = await loadRewriteCache();
		const cache = new RewriteCache();

		assert.equal(await cache.isEmpty(), true);
		assert.equal(await cache.match('missing'), null);

		const k = await cache.key(
			['https://site.test/a.js'],
			new TextEncoder().encode('console.log(1)'),
		);
		await cache.put(k, '/*rewritten*/console.log(1)');
		assert.equal(await cache.isEmpty(), false);

		const hit = await cache.match(k);
		assert.ok(hit);
		assert.equal(await hit.text(), '/*rewritten*/console.log(1)');

		// First adopt with gen-1 resets store and records marker
		assert.equal(await cache.adopt('gen-1'), false);
		assert.equal(await cache.isEmpty(), true);
		assert.equal(await cache.match(k), null);

		await cache.put(k, 'v1');
		// Same generation keeps store and cached entry
		assert.equal(await cache.adopt('gen-1'), true);
		assert.equal(await (await cache.match(k))?.text(), 'v1');

		// Different generation clears store
		assert.equal(await cache.adopt('gen-2'), false);
		assert.equal(await cache.match(k), null);

		await cache.put(k, 'v2');
		await cache.clear();
		assert.equal(await cache.isEmpty(), true);
		assert.equal(await cache.match(k), null);
	} finally {
		globalThis.caches = prevCaches;
	}
});
