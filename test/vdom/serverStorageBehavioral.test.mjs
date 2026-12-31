import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadStorageModule() {
	const outDir = join(
		tmpdir(),
		`stomp-storage-test-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const outFile = join(outDir, 'storage.mjs');
	await esbuild.build({
		entryPoints: ['src/server/Storage.ts'],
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

function makeFakeDb() {
	const rows = new Map();
	return {
		rows,
		async getFromIndex(_store, _index, key) {
			return rows.get(key);
		},
		async getAllFromIndex(_store, index, query) {
			const target = query?.lower ?? query;
			const out = [];
			for (const row of rows.values()) {
				if (index === 'origin' && row.origin === target) out.push(row);
			}
			return out;
		},
		async put(_store, entry) {
			rows.set(entry.key, entry);
		},
		async delete(_store, key) {
			rows.delete(key);
		},
	};
}

const passCodec = {
	encode: (s) => encodeURIComponent(s),
	decode: (s) => decodeURIComponent(s),
};

test('server Storage: CRUD, usage accounting, surrogate-safe getItemPart, and out-of-order ordered() execution', async () => {
	const prevIDBKeyRange = globalThis.IDBKeyRange;
	const prevClients = globalThis.clients;
	const posted = [];
	globalThis.IDBKeyRange = { only: (v) => ({ lower: v }) };
	globalThis.clients = {
		get: async (id) => ({
			id,
			postMessage: (msg) => posted.push({ id, msg }),
		}),
		matchAll: async () => [],
	};
	const { mod, cleanup } = await loadStorageModule();
	try {
		const db = makeFakeDb();
		const store = new mod.default(db, 'localStorage');
		const origin = 'https://app.example';

		assert.equal(await store.getItem(origin, 'missing'), undefined);
		assert.deepEqual(await store.getUsage(origin, ['a', 'missing']), [
			0,
			[0, 0],
		]);

		await store.setItem(origin, 'a', '123');
		assert.equal(await store.getItem(origin, 'a'), '123');
		assert.deepEqual(await store.getUsage(origin, ['a', 'missing']), [
			4,
			[4, 0],
		]);

		await store.setItem(origin, 'a', '12345');
		assert.deepEqual(await store.getUsage(origin, ['a']), [6, [6]]);

		// getItemPart returns tag and never splits surrogate pair
		const big = 'Z'.repeat(300_000) + '🙂';
		await store.setItem(origin, 'big', big);
		assert.equal(await store.getItemPart(origin, 'nope', 0), null);
		let rebuilt = '';
		let firstTag = '';
		while (rebuilt.length < big.length) {
			const part = await store.getItemPart(origin, 'big', rebuilt.length);
			assert.ok(part && part.part.length > 0);
			assert.equal(part.length, big.length);
			if (!firstTag) firstTag = part.tag;
			else assert.equal(part.tag, firstTag);
			rebuilt += part.part;
		}
		assert.equal(rebuilt, big);

		await store.removeItem(origin, 'a');
		assert.equal(await store.getItem(origin, 'a'), undefined);

		// malformed ordered() request -> 400
		const bad = await store.ordered(
			new Request('https://proxy.test/s?sender=s1&seq=x&base=0&name=setItem'),
			passCodec,
		);
		assert.equal(bad.status, 400);

		// out-of-order seq=1 waits for seq=0 so final value is 'second'
		const p1 = store.ordered(
			new Request(
				`https://proxy.test/s?sender=s1&seq=1&base=0&name=setItem&origin=${passCodec.encode(origin)}&key=${passCodec.encode('k')}`,
				{
					method: 'POST',
					body: JSON.stringify([origin, 'k', 'second']),
				},
			),
			passCodec,
			{ clientId: 'c1' },
		);
		const p0 = store.ordered(
			new Request(
				`https://proxy.test/s?sender=s1&seq=0&base=0&name=setItem&origin=${passCodec.encode(origin)}&key=${passCodec.encode('k')}`,
				{
					method: 'POST',
					body: JSON.stringify([origin, 'k', 'first']),
				},
			),
			passCodec,
			{ clientId: 'c1' },
		);
		const [r0, r1] = await Promise.all([p0, p1]);
		assert.equal(r0.status, 200);
		assert.equal(r1.status, 200);
		await store.settled(origin);
		assert.equal(await store.getItem(origin, 'k'), 'second');
	} finally {
		globalThis.IDBKeyRange = prevIDBKeyRange;
		globalThis.clients = prevClients;
		cleanup();
	}
});
