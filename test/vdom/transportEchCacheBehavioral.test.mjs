import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [path.join(repoRoot, relEntry)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

function makeFakeIDB() {
	const records = new Map();
	const deleted = [];
	let cleared = 0;

	const makeReq = (value) => {
		const req = { onsuccess: null, onerror: null, result: value };
		queueMicrotask(() => req.onsuccess?.());
		return req;
	};

	const store = {
		getAllKeys: () => makeReq([...records.keys()]),
		getAll: () => makeReq([...records.values()]),
		put: (val, key) => {
			records.set(key, val);
		},
		delete: (key) => {
			deleted.push(key);
			records.delete(key);
		},
		clear: () => {
			cleared += 1;
			records.clear();
		},
	};

	const fakeDB = {
		transaction: () => ({
			objectStore: () => store,
		}),
		addEventListener() {},
	};

	const indexedDB = {
		open: () => {
			const req = {
				onupgradeneeded: null,
				onsuccess: null,
				onerror: null,
				onblocked: null,
				result: fakeDB,
			};
			queueMicrotask(() => req.onsuccess?.());
			return req;
		},
	};

	return {
		indexedDB,
		records,
		deleted,
		getCleared: () => cleared,
	};
}

test('withEchCache guards missing ech_dns, existing ech_cache, and missing indexedDB', async () => {
	const mod = await bundleAndImport('src/transport/echCache.ts');
	const origIDB = globalThis.indexedDB;
	const fake = makeFakeIDB();

	try {
		assert.equal(mod.ECH_KEPT, 1000);

		delete globalThis.indexedDB;
		const opts0 = [{ ech_dns: 'https://dns.test/dns-query' }];
		assert.equal(mod.withEchCache(opts0), opts0);

		Reflect.defineProperty(globalThis, 'indexedDB', {
			configurable: true,
			value: fake.indexedDB,
		});

		const noDns = [{ wisp: 'wss://w.test/' }];
		assert.equal(mod.withEchCache(noDns), noDns);

		const customCache = { load: async () => [], put() {} };
		const hasCache = [{ ech_dns: 'https://dns.test/', ech_cache: customCache }];
		assert.equal(mod.withEchCache(hasCache), hasCache);

		const wrapped = mod.withEchCache(opts0);
		assert.notEqual(wrapped, opts0);
		assert.equal(opts0[0].ech_cache, undefined);
		assert.equal(typeof wrapped[0].ech_cache.load, 'function');
		assert.equal(typeof wrapped[0].ech_cache.put, 'function');
	} finally {
		if (origIDB === undefined) delete globalThis.indexedDB;
		else
			Reflect.defineProperty(globalThis, 'indexedDB', {
				configurable: true,
				value: origIDB,
			});
	}
});

test('echCache batches puts, copies buffers, drops stale/overflow entries, and clears on online', async () => {
	const mod = await bundleAndImport('src/transport/echCache.ts');
	const origIDB = globalThis.indexedDB;
	const origAdd = globalThis.addEventListener;
	const fake = makeFakeIDB();
	const listeners = new Map();

	Reflect.defineProperty(globalThis, 'indexedDB', {
		configurable: true,
		value: fake.indexedDB,
	});
	globalThis.addEventListener = (type, cb) => {
		listeners.set(type, [...(listeners.get(type) ?? []), cb]);
	};

	try {
		const cache = mod.echCache();
		const now = Date.now();

		// Expired put is ignored.
		cache.put({ key: 'expired-put', ech: null, until: now - 10 });

		// Put copies ech and answer buffers so caller mutation does not leak.
		const echBytes = new Uint8Array([1, 2, 3]);
		const ansBuf = new Uint8Array([4, 5]).buffer;
		cache.put({
			key: 'fresh-1',
			ech: echBytes,
			until: now + 60_000,
			answer: ansBuf,
		});
		echBytes[0] = 99;
		new Uint8Array(ansBuf)[0] = 88;

		// Flush batch window (50ms).
		await new Promise((r) => setTimeout(r, 80));
		assert.equal(fake.records.has('expired-put'), false);
		assert.equal(fake.records.has('fresh-1'), true);

		// Seed stale and malformed entries directly in fake store.
		fake.records.set('stale-db', { ech: null, until: now - 100 });
		fake.records.set('bad-db', { ech: 'not-uint8', until: now + 60_000 });

		const loaded = await cache.load();
		assert.equal(loaded.length, 1);
		assert.equal(loaded[0].key, 'fresh-1');
		assert.deepEqual(Array.from(loaded[0].ech), [1, 2, 3]);
		assert.deepEqual(Array.from(new Uint8Array(loaded[0].answer)), [4, 5]);
		assert.ok(fake.deleted.includes('stale-db'));
		assert.ok(fake.deleted.includes('bad-db'));

		// Overflow past ECH_KEPT drops soonest-expiring entries.
		fake.records.clear();
		fake.deleted.length = 0;
		for (let i = 0; i < mod.ECH_KEPT + 5; i++) {
			fake.records.set(`k${i}`, { ech: null, until: now + 10_000 + i * 10 });
		}
		const trimmed = await cache.load();
		assert.equal(trimmed.length, mod.ECH_KEPT);
		assert.equal(fake.deleted.length, 5);
		assert.ok(fake.deleted.includes('k0'));
		assert.ok(fake.deleted.includes('k4'));

		// Online event clears pending puts and IDB store.
		cache.put({ key: 'pending-clear', ech: null, until: now + 60_000 });
		for (const cb of listeners.get('online') ?? []) cb();
		await new Promise((r) => setTimeout(r, 80));
		assert.ok(fake.getCleared() >= 1);
		assert.equal(fake.records.size, 0);
	} finally {
		if (origIDB === undefined) delete globalThis.indexedDB;
		else
			Reflect.defineProperty(globalThis, 'indexedDB', {
				configurable: true,
				value: origIDB,
			});
		globalThis.addEventListener = origAdd;
	}
});
