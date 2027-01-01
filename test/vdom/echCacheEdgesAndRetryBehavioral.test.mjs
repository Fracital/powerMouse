import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, test } from 'node:test';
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
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

function makeFakeIDB(openModeSeq = ['ok']) {
	const records = new Map();
	const deleted = [];
	let openCalls = 0;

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
			records.clear();
		},
	};

	const fakeDB = {
		transaction: () => ({ objectStore: () => store }),
		addEventListener() {},
	};

	const indexedDB = {
		open: () => {
			const mode = openModeSeq[Math.min(openCalls, openModeSeq.length - 1)];
			openCalls += 1;
			if (mode === 'throw') throw new Error('open blocked sync');
			const req = {
				onupgradeneeded: null,
				onsuccess: null,
				onerror: null,
				onblocked: null,
				result: fakeDB,
			};
			queueMicrotask(() => {
				if (mode === 'error') req.onerror?.();
				else if (mode === 'blocked') req.onblocked?.();
				else req.onsuccess?.();
			});
			return req;
		},
	};

	return { indexedDB, records, deleted, getOpenCalls: () => openCalls };
}

function withMockIDB(fakeIDB, fn) {
	const origIDB = globalThis.indexedDB;
	const origAdd = globalThis.addEventListener;
	Reflect.defineProperty(globalThis, 'indexedDB', {
		configurable: true,
		value: fakeIDB,
	});
	globalThis.addEventListener = () => {};
	return Promise.resolve()
		.then(fn)
		.finally(() => {
			if (origIDB === undefined) delete globalThis.indexedDB;
			else
				Reflect.defineProperty(globalThis, 'indexedDB', {
					configurable: true,
					value: origIDB,
				});
			globalThis.addEventListener = origAdd;
		});
}

describe('echCache untested edges and open retries', () => {
	test('put evicts oldest pending key past ECH_KEPT, deduplicates updates, and omits/nulls answer accurately', async () => {
		const mod = await bundleAndImport('src/transport/echCache.ts');
		const fake = makeFakeIDB(['ok']);
		await withMockIDB(fake.indexedDB, async () => {
			const cache = mod.echCache();
			const now = Date.now();

			for (let i = 0; i < mod.ECH_KEPT + 2; i++) {
				cache.put({ key: `p${i}`, ech: null, until: now + 60_000 });
			}
			// Re-insert p2 with answer: null and p3 with omitted answer.
			cache.put({
				key: 'p2',
				ech: new Uint8Array([7]),
				until: now + 60_000,
				answer: null,
			});
			cache.put({
				key: 'p3',
				ech: null,
				until: now + 60_000,
				answer: undefined,
			});
			// Entry that expires before the 50ms flush fires is skipped on flush.
			cache.put({ key: 'short-ttl', ech: null, until: now + 15 });

			await new Promise((r) => setTimeout(r, 90));
			assert.equal(fake.records.has('p0'), false);
			assert.equal(fake.records.has('p1'), false);
			assert.equal(fake.records.has('p2'), true);
			assert.equal(fake.records.has('short-ttl'), false);

			const loaded = await cache.load();
			const byKey = new Map(loaded.map((e) => [e.key, e]));
			assert.equal(byKey.get('p2')?.answer, null);
			assert.deepEqual(Array.from(byKey.get('p2')?.ech ?? []), [7]);
			assert.equal('answer' in (byKey.get('p3') ?? {}), false);
		});
	});

	test('load deletes non-string keys, strips non-ArrayBuffer answer, and retries open after throw/error/blocked', async () => {
		const mod = await bundleAndImport('src/transport/echCache.ts');
		const fake = makeFakeIDB(['throw', 'error', 'blocked', 'ok']);
		await withMockIDB(fake.indexedDB, async () => {
			const cache = mod.echCache();
			const now = Date.now();
			fake.records.set(123, { ech: null, until: now + 60_000 });
			fake.records.set('bad-ans', {
				ech: null,
				until: now + 60_000,
				answer: 'not-a-buffer',
			});

			assert.deepEqual(await cache.load(), []);
			assert.deepEqual(await cache.load(), []);
			assert.deepEqual(await cache.load(), []);

			const loaded = await cache.load();
			assert.equal(fake.getOpenCalls(), 4);
			assert.ok(fake.deleted.includes(123));
			assert.equal(loaded.length, 1);
			assert.equal(loaded[0].key, 'bad-ans');
			assert.equal('answer' in loaded[0], false);
		});
	});
});
