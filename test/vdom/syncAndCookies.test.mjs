import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test, { after, before } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let Cookies;
let getPublicSuffix;
let registerXhr;
let Storage;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-sync-cookies-'));
	const outFile = join(tempDir, 'syncCookies.mjs');
	await esbuild.build({
		stdin: {
			contents: `
				export { default as Cookies } from './src/server/Cookies.ts';
				export { getPublicSuffix } from './src/suffix.ts';
				export { registerXhr } from './src/server/Sync.ts';
				export { default as Storage } from './src/server/Storage.ts';
			`,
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
	Cookies = mod.Cookies;
	getPublicSuffix = mod.getPublicSuffix;
	registerXhr = mod.registerXhr;
	Storage = mod.Storage;
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

function makeMemoryJarDB() {
	const rows = new Map();
	return {
		async get(_store, key) {
			return rows.get(key);
		},
		async getAllFromIndex(_store, index, value) {
			return [...rows.values()].filter((r) => r[index] === value);
		},
		async getAll() {
			return [...rows.values()];
		},
		async put(_store, value) {
			rows.set(value.id, value);
		},
		async delete(_store, key) {
			rows.delete(key);
		},
		async clear() {
			rows.clear();
		},
	};
}

test('Cookies.ordered wakes waiting earlier seq when a newer base advances next', async () => {
	const cookies = new Cookies(makeMemoryJarDB(), getPublicSuffix);
	const makeReq = (sender, seq, base, value) =>
		new Request(
			`https://proxy.test/ordered?sender=${encodeURIComponent(sender)}&seq=${seq}&base=${base}`,
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify([value, 'https://example.test/', undefined]),
			},
		);

	const startedAt = Date.now();
	// seq=2 arrives before seq=1 (would wait 3s ORDER_WAIT_MS without base advance).
	const p2 = cookies.ordered(makeReq('doc-1', 2, 1, 'a=2; Path=/'));
	// seq=3 arrives with base=3, advancing next past 2; must wake seq=2 immediately.
	const p3 = cookies.ordered(makeReq('doc-1', 3, 3, 'b=3; Path=/'));
	const [r2, r3] = await Promise.all([p2, p3]);
	const elapsedMs = Date.now() - startedAt;

	assert.equal(r2.status, 200);
	assert.equal(r3.status, 200);
	assert.ok(
		elapsedMs < 1000,
		`expected seq=2 to wake immediately when base advanced, took ${elapsedMs}ms`,
	);

	const jar = await cookies.get('https://example.test/');
	assert.equal(jar.find((c) => c.name === 'a')?.value, '2');
	assert.equal(jar.find((c) => c.name === 'b')?.value, '3');
});

test('Sync.registerXhr handles 303/302/307 redirects per Fetch spec and rejects malformed ?r= with 400', async () => {
	const seen = [];
	const router = {
		routes: new Map(),
		willRoute: () => true,
		async route(req) {
			const body =
				req.method === 'GET' || req.method === 'HEAD' ? '' : await req.text();
			seen.push({
				url: req.url,
				method: req.method,
				body,
				contentType: req.headers.get('content-type'),
				contentLength: req.headers.get('content-length'),
			});
			if (req.url === 'https://origin.test/post-303') {
				return new Response(null, {
					status: 303,
					headers: { location: '/dest-303' },
				});
			}
			if (req.url === 'https://origin.test/post-302') {
				return new Response(null, {
					status: 302,
					headers: { location: '/dest-302' },
				});
			}
			if (req.url === 'https://origin.test/post-307') {
				return new Response(null, {
					status: 307,
					headers: { location: '/dest-307' },
				});
			}
			return new Response('ok');
		},
	};
	const codec = {
		encode: (s) => s,
		decode: (s) => {
			if (s === 'bad') throw new Error('corrupt');
			return s;
		},
	};
	registerXhr(router, codec);

	const gxhr = [...router.routes.entries()].find(([re]) =>
		re.test('/gxhr'),
	)?.[1];
	const xhr = [...router.routes.entries()].find(([re]) => re.test('/xhr'))?.[1];
	assert.ok(gxhr && xhr);

	const callGxhr = async (url) => {
		const res = await gxhr(
			new Request('https://proxy.test/gxhr', {
				method: 'POST',
				body: JSON.stringify({
					url,
					body: 'hello=1',
					init: {
						method: 'POST',
						headers: {
							'content-type': 'application/x-www-form-urlencoded',
							'content-length': '7',
						},
					},
				}),
			}),
			new URL('https://proxy.test/gxhr'),
		);
		return res.json();
	};

	seen.length = 0;
	const r303 = await callGxhr('https://origin.test/post-303');
	assert.equal(r303.url, 'https://origin.test/dest-303');
	assert.equal(seen[1].method, 'GET');
	assert.equal(seen[1].body, '');
	assert.equal(seen[1].contentType, null);
	assert.equal(seen[1].contentLength, null);

	seen.length = 0;
	const r302 = await callGxhr('https://origin.test/post-302');
	assert.equal(r302.url, 'https://origin.test/dest-302');
	assert.equal(seen[1].method, 'GET');
	assert.equal(seen[1].body, '');
	assert.equal(seen[1].contentType, null);

	seen.length = 0;
	const r307 = await callGxhr('https://origin.test/post-307');
	assert.equal(r307.url, 'https://origin.test/dest-307');
	assert.equal(seen[1].method, 'POST');
	assert.equal(seen[1].body, 'hello=1');

	// Malformed ?r= returns 400 Bad Request instead of throwing.
	const badRes = await xhr(
		new Request('https://proxy.test/xhr?r=bad', { method: 'POST' }),
		new URL('https://proxy.test/xhr?r=bad'),
	);
	assert.equal(badRes.status, 400);
});

test('Storage.ordered wakes waiting earlier seq on base advance and returns 400 on malformed codec params', async () => {
	const prevKeyRange = globalThis.IDBKeyRange;
	globalThis.IDBKeyRange = { only: (v) => ({ lower: v, upper: v }) };
	try {
		const rows = new Map();
		const db = {
			async getFromIndex(_store, _index, key) {
				return rows.get(key);
			},
			async getAllFromIndex(_store, _index, range) {
				const origin = range?.lower ?? range;
				return [...rows.values()].filter((r) => r.origin === origin);
			},
			async put(_store, value) {
				rows.set(value.key, value);
			},
			async delete(_store, key) {
				rows.delete(key);
			},
			transaction() {
				return {
					objectStore: () => ({
						index: () => ({
							openCursor: async () => null,
						}),
					}),
					done: Promise.resolve(),
				};
			},
		};
		const storage = new Storage(db, 'local');
		const codec = {
			encode: (s) => s,
			decode: (s) => {
				if (s === 'bad') throw new Error('corrupt');
				return s;
			},
		};

		const badRes = await storage.ordered(
			new Request(
				'https://proxy.test/ordered?sender=d1&seq=1&base=1&name=setItem&origin=bad&key=k',
				{
					method: 'POST',
					body: JSON.stringify(['https://example.test', 'k', 'v']),
				},
			),
			codec,
		);
		assert.equal(badRes.status, 400);

		const startedAt = Date.now();
		const p2 = storage.ordered(
			new Request(
				'https://proxy.test/ordered?sender=d1&seq=2&base=1&name=setItem&origin=https%3A%2F%2Fexample.test&key=k2',
				{
					method: 'POST',
					body: JSON.stringify(['https://example.test', 'k2', 'v2']),
				},
			),
			codec,
		);
		const p3 = storage.ordered(
			new Request(
				'https://proxy.test/ordered?sender=d1&seq=3&base=3&name=setItem&origin=https%3A%2F%2Fexample.test&key=k3',
				{
					method: 'POST',
					body: JSON.stringify(['https://example.test', 'k3', 'v3']),
				},
			),
			codec,
		);
		const [r2, r3] = await Promise.all([p2, p3]);
		const elapsedMs = Date.now() - startedAt;

		assert.equal(r2.status, 200, await r2.clone().text());
		assert.equal(r3.status, 200, await r3.clone().text());
		assert.ok(
			elapsedMs < 1000,
			`expected Storage seq=2 to wake immediately when base advanced, took ${elapsedMs}ms`,
		);
		assert.equal(await storage.getItem('https://example.test', 'k2'), 'v2');
		assert.equal(await storage.getItem('https://example.test', 'k3'), 'v3');
	} finally {
		if (prevKeyRange === undefined) delete globalThis.IDBKeyRange;
		else globalThis.IDBKeyRange = prevKeyRange;
	}
});
