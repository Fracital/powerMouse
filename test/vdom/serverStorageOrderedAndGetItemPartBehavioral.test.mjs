import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadStorage() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as Storage } from './src/server/Storage.ts';
				export { default as GenericCodec } from './src/Codecs.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

if (!globalThis.IDBKeyRange) {
	globalThis.IDBKeyRange = {
		only: (v) => v,
		bound: (lo, hi) => ({ lo, hi }),
		lowerBound: (lo) => ({ lo }),
		upperBound: (hi) => ({ hi }),
	};
}

function makeFakeDB() {
	const items = new Map();
	const makeIndex = () => ({
		get: async (key) => items.get(key),
		getAll: async (origin) =>
			[...items.values()].filter((e) => e.origin === origin),
		getAllKeys: async () => [...items.keys()],
		openCursor: async () => null,
	});
	const makeStore = () => ({
		get: async (key) => items.get(key),
		put: async (entry) => {
			items.set(entry.key, entry);
		},
		delete: async (key) => {
			items.delete(key);
		},
		index: makeIndex,
	});
	return {
		items,
		transaction: () => ({
			store: makeStore(),
			objectStore: makeStore,
			done: Promise.resolve(),
		}),
		getFromIndex: async (_store, _idx, key) => items.get(key),
		put: async (_store, entry) => {
			items.set(entry.key, entry);
		},
		delete: async (_store, key) => {
			items.delete(key);
		},
		getAllFromIndex: async (_store, _idx, origin) =>
			[...items.values()].filter((e) => e.origin === origin),
		countFromIndex: async () => items.size,
		getAllKeysFromIndex: async () => [],
	};
}

test('Storage.ordered rejects malformed params and applies out-of-order writes in seq order', async () => {
	const { Storage, GenericCodec } = await loadStorage();
	const db = makeFakeDB();
	const codec = new GenericCodec('');
	const storage = new Storage(db, 'local');
	const origin = 'https://a.example';

	// Invalid ordered requests return 400
	for (const qs of [
		'',
		`?sender=s1&seq=bad&base=1&name=setItem&origin=${codec.encode(origin)}&key=${codec.encode('k')}`,
		`?sender=s1&seq=1&base=1&name=bogus&origin=${codec.encode(origin)}&key=${codec.encode('k')}`,
		`?sender=s1&seq=1&base=1&name=setItem&origin=${codec.encode(origin)}`,
	]) {
		const res = await storage.ordered(
			new Request(`https://proxy.example/storage${qs}`, {
				method: 'POST',
				body: '[]',
			}),
			codec,
		);
		assert.equal(res.status, 400, qs || '<empty>');
	}

	// Send seq=2 before seq=1; inTurn must apply seq=1 then seq=2 so final value is 'second'
	const req2 = new Request(
		`https://proxy.example/storage?sender=s1&seq=2&base=1&name=setItem&origin=${codec.encode(origin)}&key=${codec.encode('k')}`,
		{
			method: 'POST',
			body: JSON.stringify([origin, 'k', 'second']),
		},
	);
	const req1 = new Request(
		`https://proxy.example/storage?sender=s1&seq=1&base=1&name=setItem&origin=${codec.encode(origin)}&key=${codec.encode('k')}`,
		{
			method: 'POST',
			body: JSON.stringify([origin, 'k', 'first']),
		},
	);
	const p2 = storage.ordered(req2, codec);
	const p1 = storage.ordered(req1, codec);
	const [r1, r2] = await Promise.all([p1, p2]);
	assert.equal(r1.status, 200);
	assert.equal(r2.status, 200);
	await storage.settled(origin);
	assert.equal(await storage.getItem(origin, 'k'), 'second');
});

test('Storage.getItemPart returns null on miss and never splits surrogate pairs', async () => {
	const { Storage } = await loadStorage();
	const db = makeFakeDB();
	const storage = new Storage(db, 'local');
	const origin = 'https://b.example';

	assert.equal(await storage.getItemPart(origin, 'missing', 0), null);

	// Build a value large enough to force chunking with emojis at boundaries
	const value = '🚀'.repeat(500);
	await storage.setItem(origin, 'emoji', value);

	let offset = 0;
	let rebuilt = '';
	let chunks = 0;
	while (offset < value.length) {
		const res = await storage.getItemPart(origin, 'emoji', offset);
		assert.ok(res);
		assert.equal(res.length, value.length);
		// Last code unit of an incomplete chunk must never be a lone high surrogate
		if (offset + res.part.length < value.length) {
			const last = res.part.charCodeAt(res.part.length - 1);
			assert.equal(last >= 0xd800 && last <= 0xdbff, false);
		}
		rebuilt += res.part;
		offset += res.part.length;
		chunks++;
	}
	assert.ok(chunks >= 1);
	assert.equal(rebuilt, value);
});
