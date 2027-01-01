import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadStorage() {
	const entry = path.resolve('src/server/Storage.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

function makeFakeDb() {
	const rows = new Map();
	const byOrigin = (origin) =>
		Array.from(rows.values()).filter((r) => r.origin === origin);
	return {
		async getFromIndex(_store, index, key) {
			if (index === 'key') return rows.get(key);
			return undefined;
		},
		async getAllFromIndex(_store, index, range) {
			if (index === 'origin') {
				const target = range?.only ?? range;
				return byOrigin(target);
			}
			return Array.from(rows.values());
		},
		async put(_store, entry) {
			rows.set(entry.key, entry);
		},
		async add(_store, entry) {
			rows.set(entry.key, entry);
		},
		async delete(_store, key) {
			rows.delete(key);
		},
		transaction() {
			return {
				store: {
					async getAll() {
						return Array.from(rows.values());
					},
					async delete(key) {
						rows.delete(key);
					},
					async put(entry) {
						rows.set(entry.key, entry);
					},
				},
				objectStore() {
					return {
						index(name) {
							return {
								async get(key) {
									if (name === 'key') return rows.get(key);
									return undefined;
								},
								async getAll(range) {
									if (name === 'origin') {
										return byOrigin(range?.only ?? range);
									}
									return Array.from(rows.values());
								},
								async openKeyCursor() {
									return null;
								},
							};
						},
						async put(entry) {
							rows.set(entry.key, entry);
						},
						async add(entry) {
							rows.set(entry.key, entry);
						},
						async delete(key) {
							rows.delete(key);
						},
					};
				},
				done: Promise.resolve(),
			};
		},
	};
}

test('Storage.ordered rejects malformed requests with HTTP 400', async () => {
	const { default: Storage } = await loadStorage();
	const prevRange = globalThis.IDBKeyRange;
	globalThis.IDBKeyRange = { only: (v) => ({ only: v }) };
	try {
		const storage = new Storage(makeFakeDb(), 'local');
		const codec = {
			encode: (s) => s,
			decode: (s) => {
				if (s === 'BAD') throw new Error('bad codec');
				return s;
			},
		};

		const badUrls = [
			'https://proxy.test/s?seq=0&base=0&name=setItem&origin=https://a.test&key=k', // missing sender
			'https://proxy.test/s?sender=1&seq=0&base=0&name=bogus&origin=https://a.test&key=k', // invalid name
			'https://proxy.test/s?sender=1&seq=1.5&base=0&name=setItem&origin=https://a.test&key=k', // non-int seq
			'https://proxy.test/s?sender=1&seq=0&base=NaN&name=setItem&origin=https://a.test&key=k', // non-int base
			'https://proxy.test/s?sender=1&seq=0&base=0&name=setItem&origin=https://a.test', // missing key for setItem
			'https://proxy.test/s?sender=1&seq=0&base=0&name=clear&origin=BAD', // codec decode error
			'https://proxy.test/s#?sender=1&seq=0&base=0&name=clear&origin=https://a.test', // query inside hash
		];
		for (const u of badUrls) {
			const res = await storage.ordered(
				new Request(u, { method: 'POST', body: '[]' }),
				codec,
			);
			assert.equal(res.status, 400, `expected 400 for ${u}`);
		}
	} finally {
		globalThis.IDBKeyRange = prevRange;
	}
});

test('Storage.getItemPart returns null for missing keys and never splits surrogate pairs', async () => {
	const { default: Storage } = await loadStorage();
	const prevRange = globalThis.IDBKeyRange;
	globalThis.IDBKeyRange = { only: (v) => ({ only: v }) };
	try {
		const db = makeFakeDb();
		const storage = new Storage(db, 'local');
		const origin = 'https://example.test';
		assert.equal(await storage.getItemPart(origin, 'missing', 0), null);

		// Value with emoji pairs ensures chunks reconstruct identically without lone surrogates
		const value = '\u{1f600}'.repeat(20000);
		await db.put('local', {
			origin,
			item: 'emoji',
			key: `${origin}/emoji`,
			value,
			tag: 't1',
		});
		let out = '';
		let offset = 0;
		while (offset < value.length) {
			const part = await storage.getItemPart(origin, 'emoji', offset);
			assert.ok(part !== null);
			assert.equal(part.tag, 't1');
			assert.equal(part.length, value.length);
			// Ensure no chunk ends with a dangling high surrogate
			const last = part.part.charCodeAt(part.part.length - 1);
			assert.equal(
				last >= 0xd800 && last <= 0xdbff,
				false,
				'chunk split surrogate pair',
			);
			out += part.part;
			offset += part.part.length;
		}
		assert.equal(out, value);
	} finally {
		globalThis.IDBKeyRange = prevRange;
	}
});
