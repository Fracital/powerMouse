import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as Storage } from './src/server/Storage.ts';
				export { syncAnswers } from './src/server/Sync.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function makeFakeIDB() {
	const byKey = new Map();
	return {
		async getFromIndex(_store, index, key) {
			if (index === 'key') return byKey.get(key);
			return undefined;
		},
		async getAllFromIndex(_store, index, range) {
			const target = range?.only ?? range;
			if (index === 'origin') {
				return [...byKey.values()].filter((e) => e.origin === target);
			}
			return [...byKey.values()];
		},
		async put(_store, entry) {
			byKey.set(entry.key, { ...entry });
		},
		async delete(_store, key) {
			byKey.delete(key);
		},
		transaction() {
			return {
				objectStore() {
					return {
						index(indexName) {
							return {
								async get(key) {
									if (indexName === 'key') return byKey.get(key);
									return undefined;
								},
								async getAllKeys(range) {
									const target = range?.only ?? range;
									return [...byKey.values()]
										.filter((e) => e.origin === target)
										.map((e) => e.key);
								},
							};
						},
						async put(entry) {
							byKey.set(entry.key, { ...entry });
						},
						async delete(key) {
							byKey.delete(key);
						},
					};
				},
				done: Promise.resolve(),
			};
		},
	};
}

test('Storage supports setItem, getItem, getItemPart (no surrogate split), getUsage, and removeItem', async () => {
	const prevRange = globalThis.IDBKeyRange;
	globalThis.IDBKeyRange = { only: (v) => ({ only: v }) };
	try {
		const { Storage, syncAnswers } = await loadModules();
		assert.equal(syncAnswers(), undefined);

		const db = makeFakeIDB();
		const storage = new Storage(db, 'localStorage');
		const origin = 'https://example.com';

		assert.equal(await storage.getItem(origin, 'missing'), undefined);
		assert.equal(await storage.getItemPart(origin, 'missing', 0), null);

		await storage.setItem(origin, 'k1', 'hello world');
		assert.equal(await storage.getItem(origin, 'k1'), 'hello world');

		const part = await storage.getItemPart(origin, 'k1', 0);
		assert.equal(part.part, 'hello world');
		assert.equal(part.length, 11);

		const [total, sizes] = await storage.getUsage(origin, ['k1', 'missing']);
		assert.ok(total > 0);
		assert.equal(sizes[0], 'k1'.length + 'hello world'.length);
		assert.equal(sizes[1], 0);

		// Multi-part value with emoji must not split surrogate pair.
		const big = 'a'.repeat(500) + '\u{1f600}'.repeat(200);
		await storage.setItem(origin, 'emoji', big);
		let offset = 0;
		let rebuilt = '';
		while (offset < big.length) {
			const chunk = await storage.getItemPart(origin, 'emoji', offset);
			assert.ok(chunk && chunk.part.length > 0);
			rebuilt += chunk.part;
			offset += chunk.part.length;
		}
		assert.equal(rebuilt, big);

		await storage.removeItem(origin, 'k1');
		assert.equal(await storage.getItem(origin, 'k1'), undefined);
	} finally {
		globalThis.IDBKeyRange = prevRange;
	}
});
