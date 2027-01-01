import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModule(entry, label) {
	const outDir = join(
		tmpdir(),
		`stomp-${label}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, `${label}.mjs`);
	await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		target: 'es2022',
		outfile: outFile,
	});
	return {
		mod: await import(pathToFileURL(outFile).href),
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

function makeFakeIndexedDB() {
	const data = new Map();
	const makeReq = (result) => {
		const req = { result, onsuccess: null, onerror: null };
		queueMicrotask(() => req.onsuccess?.());
		return req;
	};
	const fakeStore = {
		getAllKeys: () => makeReq([...data.keys()]),
		getAll: () => makeReq([...data.values()]),
		put: (val, key) => {
			data.set(key, val);
			return makeReq(key);
		},
		delete: (key) => {
			data.delete(key);
			return makeReq(undefined);
		},
		clear: () => {
			data.clear();
			return makeReq(undefined);
		},
	};
	const fakeDb = {
		createObjectStore: () => fakeStore,
		transaction: () => ({ objectStore: () => fakeStore }),
		addEventListener: () => {},
		close: () => {},
	};
	const fakeIdb = {
		open: () => {
			const req = {
				result: fakeDb,
				onupgradeneeded: null,
				onsuccess: null,
				onerror: null,
				onblocked: null,
			};
			queueMicrotask(() => {
				req.onupgradeneeded?.();
				req.onsuccess?.();
			});
			return req;
		},
	};
	return { data, fakeIdb };
}

test('echCache load/put/withEchCache validates, expires, copies, coalesces, and bypasses explicit cache', async () => {
	const { data, fakeIdb } = makeFakeIndexedDB();
	const prevIdb = globalThis.indexedDB;
	const prevAdd = globalThis.addEventListener;
	const listeners = new Map();
	globalThis.indexedDB = fakeIdb;
	globalThis.addEventListener = (type, fn) => {
		if (!listeners.has(type)) listeners.set(type, []);
		listeners.get(type).push(fn);
	};

	const { mod, cleanup } = await loadModule(
		'src/transport/echCache.ts',
		'echCache',
	);
	try {
		const now = Date.now();
		data.set('fresh-ech', {
			ech: new Uint8Array([1, 2, 3]),
			until: now + 60_000,
			answer: new Uint8Array([9, 8]).buffer,
		});
		data.set('fresh-null-answer', {
			ech: null,
			until: now + 60_000,
			answer: 'ignored-not-buffer',
		});
		data.set('expired', { ech: new Uint8Array([4]), until: now - 1 });
		data.set('bad-ech', { ech: 'nope', until: now + 60_000 });
		data.set(123, { ech: null, until: now + 60_000 });

		const cache = mod.echCache();
		const loaded = await cache.load();
		assert.equal(loaded.length, 2);
		assert.deepEqual(
			loaded.map((e) => e.key),
			['fresh-ech', 'fresh-null-answer'],
		);
		assert.ok(loaded[0].answer instanceof ArrayBuffer);
		assert.equal('answer' in loaded[1], false);
		assert.equal(data.has('expired'), false);
		assert.equal(data.has('bad-ech'), false);
		assert.equal(data.has(123), false);

		// put() ignores expired entries
		cache.put({ key: 'stale-put', ech: new Uint8Array([7]), until: now - 10 });

		// put() copies ech/answer buffers and coalesces duplicate keys in the 50ms window
		const echBuf = new Uint8Array([10, 20]);
		const ansBuf = new Uint8Array([30, 40]).buffer;
		cache.put({
			key: 'coalesced',
			ech: new Uint8Array([1]),
			until: now + 30_000,
		});
		cache.put({
			key: 'coalesced',
			ech: echBuf,
			until: now + 60_000,
			answer: ansBuf,
		});
		echBuf[0] = 99;
		new Uint8Array(ansBuf)[0] = 88;

		await new Promise((resolve) => setTimeout(resolve, 70));
		assert.equal(data.has('stale-put'), false);
		const stored = data.get('coalesced');
		assert.deepEqual([...stored.ech], [10, 20]);
		assert.deepEqual([...new Uint8Array(stored.answer)], [30, 40]);

		// withEchCache adds ech_cache only when ech_dns is a string and ech_cache is omitted
		const added = mod.withEchCache([{ ech_dns: 'https://dns.example/query' }]);
		assert.equal(added[0].ech_cache, cache);

		const customCache = { load: async () => [], put: () => {} };
		const explicit = [
			{ ech_dns: 'https://dns.example/query', ech_cache: customCache },
		];
		assert.equal(mod.withEchCache(explicit), explicit);

		const noDns = [{ foo: 'bar' }];
		assert.equal(mod.withEchCache(noDns), noDns);

		// online event clears pendingPuts and the database store
		cache.put({
			key: 'pending-before-online',
			ech: new Uint8Array([5]),
			until: now + 60_000,
		});
		for (const fn of listeners.get('online') ?? []) fn();
		await new Promise((resolve) => setTimeout(resolve, 70));
		assert.equal(data.size, 0);
	} finally {
		globalThis.indexedDB = prevIdb;
		globalThis.addEventListener = prevAdd;
		cleanup();
	}
});

test('riderPace bypasses queue for UDP streams, reports took, and cleans up on end(false)', async () => {
	const { mod, cleanup } = await loadModule(
		'src/transport/riderPace.ts',
		'riderPace',
	);
	try {
		const posted = [];
		const enqueued = [];
		const port = {
			postMessage: (msg) => posted.push(msg),
		};
		const pace = mod.paceRider(port, (pkt) => enqueued.push(pkt));

		const makeFrame = (type, streamId, payloadLen) => {
			const buf = new ArrayBuffer(5 + payloadLen);
			const view = new Uint8Array(buf);
			view[0] = type;
			view[1] = streamId & 0xff;
			view[2] = (streamId >>> 8) & 0xff;
			view[3] = (streamId >>> 16) & 0xff;
			view[4] = (streamId >>> 24) & 0xff;
			return buf;
		};

		// Register stream 7 as UDP: CONNECT (0x01) + streamId 7 + type UDP (0x02)
		const connectUdp = new Uint8Array(6);
		connectUdp[0] = 0x01;
		connectUdp[1] = 7;
		connectUdp[5] = 0x02;
		pace.sent(connectUdp);

		// Deliver a 10-byte UDP DATA packet (5-byte header + 5-byte payload)
		const udpData = makeFrame(0x02, 7, 5);
		pace.take([udpData]);
		assert.equal(enqueued.length, 1);
		assert.equal(enqueued[0], udpData);
		assert.deepEqual(posted, [{ took: 10 }]);

		// CLOSE removes stream 7 from UDP set
		const udpClose = makeFrame(0x04, 7, 0);
		pace.take([udpClose]);
		assert.equal(enqueued.length, 2);

		// end(false) ignores subsequent packets
		pace.end(false);
		pace.take([makeFrame(0x02, 7, 4)]);
		assert.equal(enqueued.length, 2);
	} finally {
		cleanup();
	}
});
