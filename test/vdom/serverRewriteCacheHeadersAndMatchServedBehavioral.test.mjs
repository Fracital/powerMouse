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

test('RewriteCache degrades safely when caches API is unavailable', async () => {
	const prev = globalThis.caches;
	globalThis.caches = undefined;
	try {
		const { RewriteCache } = await loadRewriteCache();
		const cache = new RewriteCache();
		assert.equal(await cache.isEmpty(), false);
		assert.equal(await cache.match('a'.repeat(64)), null);
		assert.equal(
			await cache.matchServed('https://proxy.test/s.js', 'a'.repeat(64)),
			null,
		);
		assert.equal(await cache.adopt('gen-1'), false);
		await cache.clear();
	} finally {
		globalThis.caches = prev;
	}
});

test('RewriteCache putServed sets metadata headers and does not archive same-partition overwrite', async () => {
	const restore = installFakeCaches();
	try {
		const { RewriteCache } = await loadRewriteCache();
		const cache = new RewriteCache();
		const url = 'https://proxy.test/stomp/js/app.js';
		const k1 = '1'.repeat(64);
		const k2 = '2'.repeat(64);

		await cache.putServed(url, k1, 'part-A', 'v1', 2, {
			status: 200,
			statusText: 'OK',
			headers: new Headers({ 'content-type': 'text/javascript' }),
		});
		const hit1 = await cache.matchServed(url, k1);
		assert.ok(hit1 !== null);
		assert.equal(hit1.headers.get('x-stomp-digest'), k1);
		assert.equal(hit1.headers.get('x-stomp-size'), '2');
		assert.match(hit1.headers.get('x-stomp-partition') ?? '', /^[0-9a-f]{64}$/);
		assert.equal(await hit1.text(), 'v1');
		assert.equal(await cache.matchServed(url, k2), null);

		// Same-partition overwrite replaces in place without moving k1 to digest store
		await cache.putServed(url, k2, 'part-A', 'v2-body', 7, {
			status: 200,
			statusText: 'OK',
			headers: new Headers({ 'content-type': 'text/javascript' }),
		});
		assert.equal(await cache.match(k1), null);
		const hit2 = await cache.matchServed(url, k2);
		assert.ok(hit2 !== null);
		assert.equal(await hit2.text(), 'v2-body');
	} finally {
		restore();
	}
});
