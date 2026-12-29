import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let HttpCache;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-http-cache-'));
	const outFile = join(tempDir, 'cache.mjs');
	await esbuild.build({
		stdin: {
			contents: `export { HttpCache } from './src/server/cache.ts';`,
			resolveDir: resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		outfile: outFile,
	});
	const mod = await import(pathToFileURL(outFile).href);
	HttpCache = mod.HttpCache;
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

function installMemoryCaches() {
	const stores = new Map();
	const prev = globalThis.caches;
	globalThis.caches = {
		async open(name) {
			let store = stores.get(name);
			if (!store) {
				store = new Map();
				stores.set(name, store);
			}
			return {
				async match(reqOrUrl) {
					const key = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
					const rec = store.get(key);
					if (!rec) return undefined;
					return new Response(rec.body.slice(), {
						status: rec.status,
						statusText: rec.statusText,
						headers: new Headers(rec.headers),
					});
				},
				async put(reqOrUrl, res) {
					const key = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
					const body = new Uint8Array(await res.arrayBuffer());
					store.set(key, {
						status: res.status,
						statusText: res.statusText,
						headers: [...res.headers.entries()],
						body,
					});
				},
				async delete(reqOrUrl) {
					const key = typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url;
					return store.delete(key);
				},
				async keys() {
					return [...store.keys()].map((u) => new Request(u));
				},
			};
		},
	};
	return () => {
		if (prev === undefined) delete globalThis.caches;
		else globalThis.caches = prev;
	};
}

test('HttpCache.refresh strips set-cookie and ignores spoofed internal cache headers on 304', async () => {
	const restore = installMemoryCaches();
	try {
		const cache = new HttpCache();
		const url =
			'https://partition.stomp.invalid/a/a/https%3A%2F%2Fex.test%2Fapp.js';
		const reqHeaders = new Headers();
		const initialBody = 'console.log("v1");';
		await cache.put(
			url,
			reqHeaders,
			new Response(null, {
				status: 200,
				headers: {
					'content-type': 'application/javascript',
					'content-length': String(initialBody.length),
					etag: '"v1"',
					'cache-control': 'max-age=0',
				},
			}),
			new Blob([initialBody]),
		);

		const hit = await cache.match(url, reqHeaders);
		assert.ok(hit);

		const beforeRefresh = Date.now();
		const refreshed = await cache.refresh(
			url,
			hit,
			new Headers({
				'cache-control': 'max-age=3600',
				'set-cookie': 'leak=1; Path=/',
				'x-stomp-stored-at': '1',
				'x-stomp-size': '999999',
				'x-stomp-part': '0-1/99',
				'x-stomp-credentials': 'spoofed',
				'content-range': 'bytes 0-1/99',
				'x-custom': 'updated',
			}),
			reqHeaders,
		);
		assert.equal(await refreshed.text(), initialBody);
		assert.equal(refreshed.headers.get('set-cookie'), null);
		assert.equal(refreshed.headers.get('x-custom'), 'updated');
		assert.equal(refreshed.headers.get('content-range'), null);
		assert.equal(refreshed.headers.get('x-stomp-stored-at'), null);

		// Subsequent cache.match must still be fresh (spoofed stored-at=1 ignored) and have no set-cookie/part.
		const hit2 = await cache.match(url, reqHeaders);
		assert.ok(hit2);
		assert.equal(hit2.fresh, true);
		assert.equal(hit2.part, null);
		assert.equal(hit2.response.headers.get('set-cookie'), null);
		assert.ok(beforeRefresh > 1000);
		await hit2.response.body?.cancel();
	} finally {
		restore();
	}
});

test('HttpCache.putPart merges adjacent 206 parts into a complete 200 entry', async () => {
	const restore = installMemoryCaches();
	try {
		const cache = new HttpCache();
		const url =
			'https://partition.stomp.invalid/a/a/https%3A%2F%2Fex.test%2Fvideo.bin';
		const reqHeaders = new Headers();
		const resHeaders = {
			'content-type': 'application/octet-stream',
			etag: '"vid-1"',
			'cache-control': 'max-age=3600',
		};
		await cache.putPart(
			url,
			reqHeaders,
			new Response(null, { status: 206, headers: resHeaders }),
			new Uint8Array([1, 2, 3, 4]),
			{ from: 0, to: 3, size: 8 },
		);
		await cache.putPart(
			url,
			reqHeaders,
			new Response(null, { status: 206, headers: resHeaders }),
			new Uint8Array([5, 6, 7, 8]),
			{ from: 4, to: 7, size: 8 },
		);

		const hit = await cache.match(url, reqHeaders);
		assert.ok(hit);
		assert.equal(hit.part, null);
		assert.deepEqual(
			Array.from(new Uint8Array(await hit.response.arrayBuffer())),
			[1, 2, 3, 4, 5, 6, 7, 8],
		);
	} finally {
		restore();
	}
});
