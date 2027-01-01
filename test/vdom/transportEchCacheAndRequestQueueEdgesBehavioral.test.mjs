import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { ECH_KEPT, echCache, withEchCache } from './src/transport/echCache.ts';
				export {
					REQUEST_QUEUE,
					SEEN_URGENCY,
					FIRST_IMAGES_URGENCY,
					queueValue,
				} from './src/transport/requestQueue.ts';
			`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

function makeFakeIndexedDB(initialEntries) {
	const map = new Map(initialEntries);
	const deleted = [];
	const store = {
		getAllKeys() {
			const req = {};
			queueMicrotask(() => {
				req.result = Array.from(map.keys());
				req.onsuccess?.();
			});
			return req;
		},
		getAll() {
			const req = {};
			queueMicrotask(() => {
				req.result = Array.from(map.values());
				req.onsuccess?.();
			});
			return req;
		},
		delete(key) {
			deleted.push(key);
			map.delete(key);
		},
		put(val, key) {
			map.set(key, val);
		},
		clear() {
			map.clear();
		},
	};
	const database = {
		transaction() {
			return {
				objectStore() {
					return store;
				},
			};
		},
		close() {},
		addEventListener() {},
		onversionchange: null,
	};
	return {
		deleted,
		map,
		idb: {
			open() {
				const req = { result: database };
				queueMicrotask(() => req.onsuccess?.());
				return req;
			},
		},
	};
}

test('requestQueue exports constants and formats queueValue tokens', async () => {
	const { REQUEST_QUEUE, SEEN_URGENCY, FIRST_IMAGES_URGENCY, queueValue } =
		await loadModules();

	assert.equal(REQUEST_QUEUE, '$stomp$queue');
	assert.equal(SEEN_URGENCY, 1);
	assert.equal(FIRST_IMAGES_URGENCY, 2);
	assert.equal(
		queueValue(0, true, 'req-1', 1234, false),
		'0 credentialed req-1 1234',
	);
	assert.equal(
		queueValue(FIRST_IMAGES_URGENCY, false, 'img-9', 5678, true),
		'2 anonymous img-9 5678 image',
	);
});

test('withEchCache leaves options untouched when ech_dns missing, cache set, or indexedDB absent', async () => {
	const { withEchCache, echCache } = await loadModules();
	const prev = globalThis.indexedDB;
	delete globalThis.indexedDB;

	try {
		const noDns = [{ foo: 1 }];
		assert.equal(withEchCache(noDns), noDns);

		const customCache = { load: async () => [], put: () => {} };
		const hasCache = [
			{ ech_dns: 'https://doh.example', ech_cache: customCache },
		];
		assert.equal(withEchCache(hasCache), hasCache);

		const noIdb = [{ ech_dns: 'https://doh.example' }];
		assert.equal(withEchCache(noIdb), noIdb);

		assert.deepEqual(await echCache().load(), []);
	} finally {
		if (prev === undefined) delete globalThis.indexedDB;
		else globalThis.indexedDB = prev;
	}
});

test('echCache.load prunes stale/invalid records and trims past ECH_KEPT', async () => {
	const { ECH_KEPT, echCache, withEchCache } = await loadModules();
	const now = Date.now();
	const entries = [
		['expired', { ech: new Uint8Array([1]), until: now - 10 }],
		['bad-ech', { ech: 'nope', until: now + 60_000 }],
		['bad-until', { ech: null, until: 'later' }],
		[123, { ech: null, until: now + 60_000 }],
		[
			'valid-with-answer',
			{
				ech: new Uint8Array([2, 3]),
				until: now + 100_000,
				answer: new Uint8Array([9]).buffer,
			},
		],
		['valid-null-answer', { ech: null, until: now + 100_000, answer: null }],
	];

	for (let i = 0; i < ECH_KEPT; i++) {
		entries.push([`k-${i}`, { ech: null, until: now + 10_000 + i }]);
	}

	const fake = makeFakeIndexedDB(entries);
	const prev = globalThis.indexedDB;
	globalThis.indexedDB = fake.idb;

	try {
		const opts = [{ ech_dns: 'https://doh.example' }];
		const wired = withEchCache(opts);
		assert.notEqual(wired, opts);
		assert.equal(wired[0].ech_cache, echCache());

		const loaded = await echCache().load();
		assert.equal(loaded.length, ECH_KEPT);
		// Invalid and expired keys plus the 2 soonest-to-expire valid keys are deleted.
		for (const badKey of [
			'expired',
			'bad-ech',
			'bad-until',
			123,
			'k-0',
			'k-1',
		]) {
			assert.ok(
				fake.deleted.includes(badKey),
				`expected ${String(badKey)} deleted`,
			);
		}
		const withAnswer = loaded.find((e) => e.key === 'valid-with-answer');
		assert.ok(withAnswer);
		assert.ok(withAnswer.answer instanceof ArrayBuffer);
		const nullAnswer = loaded.find((e) => e.key === 'valid-null-answer');
		assert.ok(nullAnswer);
		assert.equal(nullAnswer.answer, null);
	} finally {
		if (prev === undefined) delete globalThis.indexedDB;
		else globalThis.indexedDB = prev;
	}
});
