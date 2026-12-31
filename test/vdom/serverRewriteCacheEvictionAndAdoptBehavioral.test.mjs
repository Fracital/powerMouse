import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadRewriteCache() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { RewriteCache } from './src/server/rewriteCache.ts';`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

function installMemoryCaches() {
	const store = new Map();
	let quotaOnce = false;
	const keyOf = (req) => (typeof req === 'string' ? req : req.url);
	const cache = {
		async keys() {
			return [...store.keys()].map((url) => new Request(url));
		},
		async match(req) {
			const hit = store.get(keyOf(req));
			return hit ? hit.clone() : undefined;
		},
		async put(req, res) {
			if (quotaOnce) {
				quotaOnce = false;
				throw new DOMException('Quota exceeded', 'QuotaExceededError');
			}
			store.set(keyOf(req), res.clone());
		},
		async delete(req) {
			return store.delete(keyOf(req));
		},
	};
	const prev = globalThis.caches;
	globalThis.caches = {
		async open() {
			return cache;
		},
		async delete() {
			store.clear();
			return true;
		},
	};
	return {
		store,
		failNextPutWithQuota() {
			quotaOnce = true;
		},
		restore() {
			if (prev === undefined) delete globalThis.caches;
			else globalThis.caches = prev;
		},
	};
}

test('RewriteCache.adopt keeps matching generation and clears mismatched generation', async () => {
	const { RewriteCache } = await loadRewriteCache();
	const env = installMemoryCaches();
	try {
		const rc = new RewriteCache();
		// First adopt writes marker and returns false; store is still empty.
		assert.equal(await rc.adopt('gen-1'), false);
		assert.equal(await rc.isEmpty(), true);

		await rc.put('k-keep', 'body-1');
		assert.equal(await rc.isEmpty(), false);
		assert.equal(await (await rc.match('k-keep'))?.text(), 'body-1');

		// Same generation keeps existing entries.
		assert.equal(await rc.adopt('gen-1'), true);
		assert.equal(await (await rc.match('k-keep'))?.text(), 'body-1');

		// New generation clears old entries and rewrites marker.
		assert.equal(await rc.adopt('gen-2'), false);
		assert.equal(await rc.match('k-keep'), null);
		assert.equal(await rc.isEmpty(), true);
		assert.equal(
			env.store.has('https://rewrite-cache.invalid/__generation'),
			true,
		);
	} finally {
		env.restore();
	}
});

test('RewriteCache evicts oldest half on QuotaExceededError while keeping __generation marker', async () => {
	const { RewriteCache } = await loadRewriteCache();
	const env = installMemoryCaches();
	try {
		const rc = new RewriteCache();
		await rc.adopt('gen-q');
		await rc.put('k1', 'one');
		await rc.put('k2', 'two');
		await rc.put('k3', 'three');
		await rc.put('k4', 'four');
		assert.equal(env.store.size, 5);

		env.failNextPutWithQuota();
		await rc.put('k5', 'five');

		// Marker is preserved; failed k5 was not stored; oldest non-marker entries evicted.
		assert.equal(
			env.store.has('https://rewrite-cache.invalid/__generation'),
			true,
		);
		assert.equal(await rc.match('k5'), null);
		assert.equal(await rc.match('k1'), null);
		assert.equal(await rc.match('k2'), null);
		assert.equal(await (await rc.match('k4'))?.text(), 'four');
	} finally {
		env.restore();
	}
});

test('RewriteCache.putServed skips oversized entries, deduplicates standalone key, and skips move on same partition', async () => {
	const { RewriteCache } = await loadRewriteCache();
	const env = installMemoryCaches();
	try {
		const rc = new RewriteCache();
		const url = 'https://proxy.example/stomp/1/script/app.js';

		// Oversized entry (> 48 MiB) is ignored without storing.
		await rc.putServed(url, 'k-big', 'p1', 'x', 48 * 1024 * 1024 + 1, {
			status: 200,
			statusText: 'OK',
			headers: new Headers({ 'content-type': 'text/javascript' }),
		});
		assert.equal(await rc.matchServed(url, 'k-big'), null);

		// Standalone copy under KEY_PREFIX + key is deleted when putServed stores under url.
		await rc.put('k-a', 'standalone-a');
		assert.equal(await (await rc.match('k-a'))?.text(), 'standalone-a');
		await rc.putServed(url, 'k-a', 'p1', 'served-a', 8, {
			status: 200,
			statusText: 'OK',
			headers: new Headers({ 'content-type': 'text/javascript' }),
		});
		assert.equal(await rc.match('k-a'), null);
		assert.equal(await (await rc.matchServed(url, 'k-a'))?.text(), 'served-a');

		// Same-partition overwrite does NOT move old entry under k-a.
		await rc.putServed(url, 'k-b', 'p1', 'served-b', 8, {
			status: 200,
			statusText: 'OK',
			headers: new Headers({ 'content-type': 'text/javascript' }),
		});
		assert.equal(await rc.match('k-a'), null);
		assert.equal(await (await rc.matchServed(url, 'k-b'))?.text(), 'served-b');
	} finally {
		env.restore();
	}
});

test('RewriteCache handles missing global caches without throwing', async () => {
	const { RewriteCache } = await loadRewriteCache();
	const prev = globalThis.caches;
	delete globalThis.caches;
	try {
		const rc = new RewriteCache();
		assert.equal(await rc.isEmpty(), false);
		assert.equal(await rc.adopt('gen-x'), false);
		assert.equal(await rc.match('missing'), null);
		assert.equal(await rc.matchServed('https://a.test/x.js', 'missing'), null);
		await rc.put('missing', 'data');
		await rc.clear();
	} finally {
		if (prev !== undefined) globalThis.caches = prev;
	}
});
