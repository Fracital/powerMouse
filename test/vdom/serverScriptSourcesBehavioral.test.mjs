import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const rootDir = fileURLToPath(new URL('../..', import.meta.url));

async function loadScriptSources() {
	const dir = mkdtempSync(join(tmpdir(), 'stomp-script-sources-'));
	try {
		const out = join(dir, 'bundle.mjs');
		const profileStub = join(dir, 'profile.mjs');
		const storeStub = join(dir, 'storeDB.mjs');
		writeFileSync(profileStub, `export function storeName(n) { return n; }\n`);
		writeFileSync(
			storeStub,
			`
export function isQuotaExceededError(err) { return err?.name === 'QuotaExceededError'; }
export function registerQuotaReclaimer(fn) { globalThis.__quotaReclaimers.push(fn); }
`,
		);
		const entry = join(dir, 'entry.mjs');
		writeFileSync(
			entry,
			`export * from ${JSON.stringify(join(rootDir, 'src/server/scriptSources.ts'))};\n`,
		);
		await esbuild.build({
			entryPoints: [entry],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: out,
			plugins: [
				{
					name: 'stubs',
					setup(build) {
						build.onResolve({ filter: /\.\.\/profile$/ }, () => ({
							path: profileStub,
						}));
						build.onResolve({ filter: /\.\.\/storeDB$/ }, () => ({
							path: storeStub,
						}));
					},
				},
			],
		});
		return await import(pathToFileURL(out).href);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function makeFakeCaches({ failFirstPut = false } = {}) {
	const map = new Map();
	let failedOnce = false;
	const cache = {
		async put(url, response) {
			if (failFirstPut && !failedOnce) {
				failedOnce = true;
				const err = new Error('quota exceeded');
				err.name = 'QuotaExceededError';
				throw err;
			}
			map.set(url, response);
		},
		async match(url) {
			const hit = map.get(url);
			return hit ? hit.clone() : undefined;
		},
		async keys() {
			return [...map.keys()];
		},
		async delete(url) {
			return map.delete(url);
		},
	};
	return {
		map,
		caches: {
			async open() {
				return cache;
			},
		},
	};
}

test('scriptSources rejects invalid keys and serves stored sources with no-store headers', async () => {
	globalThis.__quotaReclaimers = [];
	const prevCaches = globalThis.caches;
	const prevSelf = globalThis.self;
	delete globalThis.caches;
	globalThis.self = { location: { origin: 'https://proxy.example' } };
	try {
		const mod = await loadScriptSources();
		assert.equal(mod.LAZY_SOURCE_MIN_BYTES, 64 * 1024);
		assert.equal(mod.SOURCE_ROUTE, 'fsrc/');

		for (const bad of ['', 'short', 'TOOLONG123', 'UpperCase', 'abc_def12']) {
			mod.storeScriptSource(bad, new Blob(['bad']));
			assert.equal(await mod.matchScriptSourceSlice(bad), null);
			const resp = await mod.matchScriptSource(bad);
			assert.equal(resp.status, 404);
		}

		const key = 'abc123xyz';
		mod.storeScriptSource(key, new Blob(['function hello() { return 42; }']));
		const full = await mod.matchScriptSource(key);
		assert.equal(full.status, 200);
		assert.equal(full.headers.get('content-type'), 'text/plain; charset=utf-8');
		assert.equal(full.headers.get('cache-control'), 'no-store');
		assert.equal(await full.text(), 'function hello() { return 42; }');

		assert.equal(await mod.matchScriptSourceSlice(key, 9, 14), 'hello');
		assert.equal(await mod.matchScriptSourceSlice(key, -1, 4), null);
		assert.equal(await mod.matchScriptSourceSlice(key, 10, 5), null);
		assert.equal(await mod.matchScriptSourceSlice(key, 0, 999), null);
		assert.equal(await mod.matchScriptSourceSlice(key, Number.NaN, 5), null);

		// Overwriting replaces previous source text
		mod.storeScriptSource(key, new Blob(['updated source']));
		assert.equal(await mod.matchScriptSourceSlice(key), 'updated source');
	} finally {
		globalThis.caches = prevCaches;
		globalThis.self = prevSelf;
	}
});

test('scriptSources falls back to Cache API and retries puts after QuotaExceededError', async () => {
	globalThis.__quotaReclaimers = [];
	const prevCaches = globalThis.caches;
	const prevSelf = globalThis.self;
	const { map, caches } = makeFakeCaches({ failFirstPut: true });
	globalThis.caches = caches;
	globalThis.self = { location: { origin: 'https://proxy.example' } };
	try {
		const mod = await loadScriptSources();
		map.set(
			'https://proxy.example/fsrc/cached001',
			new Response('from-cache-only'),
		);
		map.set(
			'https://proxy.example/fsrc/cached002',
			new Response('second-entry'),
		);

		assert.equal(await mod.matchScriptSourceSlice('cached001', 5, 10), 'cache');
		const resp = await mod.matchScriptSource('cached001');
		assert.equal(await resp.text(), 'from-cache-only');

		// First put throws QuotaExceededError; handler evicts half and retries.
		mod.storeScriptSource('newkey123', new Blob(['persisted']));
		await new Promise((r) => setTimeout(r, 20));
		assert.equal(map.has('https://proxy.example/fsrc/newkey123'), true);
		assert.equal(map.has('https://proxy.example/fsrc/cached001'), false);
	} finally {
		globalThis.caches = prevCaches;
		globalThis.self = prevSelf;
	}
});
