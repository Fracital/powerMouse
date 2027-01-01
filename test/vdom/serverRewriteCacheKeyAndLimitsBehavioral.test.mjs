import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRewriteCache() {
	const entry = path.resolve('src/server/rewriteCache.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

function installFakeCaches() {
	const stores = new Map();
	const prev = globalThis.caches;
	globalThis.caches = {
		async open(name) {
			let map = stores.get(name);
			if (!map) {
				map = new Map();
				stores.set(name, map);
			}
			return {
				async match(req) {
					const k = typeof req === 'string' ? req : req.url;
					return map.get(k)?.clone();
				},
				async put(req, res) {
					const k = typeof req === 'string' ? req : req.url;
					map.set(k, res.clone());
				},
				async delete(req) {
					const k = typeof req === 'string' ? req : req.url;
					return map.delete(k);
				},
				async keys() {
					return Array.from(map.keys(), (u) => new Request(u));
				},
			};
		},
		async delete(name) {
			return stores.delete(name);
		},
	};
	return () => {
		globalThis.caches = prev;
	};
}

test('RewriteCache.key distinguishes NUL boundaries and body bytes as 64-char hex', async () => {
	const { RewriteCache } = await loadRewriteCache();
	const cache = new RewriteCache();

	const enc = new TextEncoder();
	const bodyA = enc.encode('console.log(1);');
	const bodyB = enc.encode('console.log(2);');

	const k1 = await cache.key(['a', 'bc'], bodyA);
	const k2 = await cache.key(['ab', 'c'], bodyA);
	const k3 = await cache.key(['a', 'bc'], bodyA);
	const k4 = await cache.key(['a', 'bc'], bodyB);
	const kEmpty = await cache.key([], new Uint8Array());

	assert.match(k1, /^[0-9a-f]{64}$/);
	assert.equal(k1, k3);
	assert.notEqual(k1, k2);
	assert.notEqual(k1, k4);
	assert.notEqual(kEmpty, k1);
});

test('RewriteCache adopt, isEmpty, put/match, and clear handle generation marker properly', async () => {
	const restore = installFakeCaches();
	try {
		const { RewriteCache } = await loadRewriteCache();
		const cache = new RewriteCache();

		assert.equal(await cache.isEmpty(), true);
		assert.equal(await cache.adopt('gen-1'), false);
		// Store holding only __generation marker still counts as empty
		assert.equal(await cache.isEmpty(), true);
		assert.equal(await cache.adopt('gen-1'), true);

		const key = '0'.repeat(64);
		assert.equal(await cache.match(key), null);
		await cache.put(key, 'rewritten-output');
		assert.equal(await cache.isEmpty(), false);
		const hit = await cache.match(key);
		assert.ok(hit !== null);
		assert.equal(await hit.text(), 'rewritten-output');

		// New generation clears previously cached entries
		assert.equal(await cache.adopt('gen-2'), false);
		assert.equal(await cache.match(key), null);
		assert.equal(await cache.isEmpty(), true);
		assert.equal(await cache.adopt('gen-2'), true);

		await cache.clear();
		assert.equal(await cache.isEmpty(), true);
	} finally {
		restore();
	}
});
