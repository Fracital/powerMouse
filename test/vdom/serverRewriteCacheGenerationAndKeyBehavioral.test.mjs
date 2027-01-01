import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRewriteCache() {
	const result = await esbuild.build({
		entryPoints: ['src/server/rewriteCache.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

function makeMemoryCaches() {
	const stores = new Map();
	const keyOf = (req) => (typeof req === 'string' ? req : req.url);
	return {
		stores,
		async open(name) {
			if (!stores.has(name)) stores.set(name, new Map());
			const map = stores.get(name);
			return {
				async match(req) {
					const res = map.get(keyOf(req));
					return res ? res.clone() : undefined;
				},
				async put(req, res) {
					map.set(keyOf(req), res.clone());
				},
				async delete(req) {
					return map.delete(keyOf(req));
				},
				async keys() {
					return [...map.keys()].map((url) => new Request(url));
				},
			};
		},
		async delete(name) {
			return stores.delete(name);
		},
	};
}

test('RewriteCache key() produces 64-hex SHA-256 digests for small and >128KB bodies', async () => {
	const { RewriteCache } = await loadRewriteCache();
	const cache = new RewriteCache();
	const small = new TextEncoder().encode('console.log(1);');
	const k1 = await cache.key(['https://a.example/x.js', 'classic'], small);
	const k2 = await cache.key(['https://a.example/x.js', 'classic'], small);
	const k3 = await cache.key(['https://a.example/x.js', 'module'], small);
	assert.match(k1, /^[0-9a-f]{64}$/);
	assert.equal(k1, k2);
	assert.notEqual(k1, k3);

	const big = new Uint8Array(128 * 1024 + 10);
	big[0] = 42;
	const kBig1 = await cache.key(['https://a.example/big.js'], big);
	big[0] = 43;
	const kBig2 = await cache.key(['https://a.example/big.js'], big);
	assert.match(kBig1, /^[0-9a-f]{64}$/);
	assert.notEqual(kBig1, kBig2);
});

test('RewriteCache adopt() keeps matching generation and clears on new generation', async () => {
	const prevCaches = globalThis.caches;
	const memCaches = makeMemoryCaches();
	globalThis.caches = memCaches;
	try {
		const { RewriteCache } = await loadRewriteCache();
		const cache = new RewriteCache();
		await cache.adopt('gen-1');
		const key = await cache.key(
			['https://a.example/a.js'],
			new Uint8Array([1, 2, 3]),
		);
		await cache.put(key, 'var a = 1;');
		assert.equal(await (await cache.match(key)).text(), 'var a = 1;');

		// Same generation keeps existing entry
		await cache.adopt('gen-1');
		assert.equal(await (await cache.match(key)).text(), 'var a = 1;');

		// Different generation clears the store
		await cache.adopt('gen-2');
		assert.equal(await cache.match(key), null);
	} finally {
		globalThis.caches = prevCaches;
	}
});
