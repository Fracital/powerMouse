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

function makeFakeIDB(dbs) {
	return {
		databases: async () => dbs.map((d) => ({ name: d.name })),
		open(name) {
			const spec = dbs.find((d) => d.name === name);
			const req = {
				onsuccess: null,
				onerror: null,
				onupgradeneeded: null,
				transaction: {
					abort() {
						req._aborted = true;
					},
				},
			};
			queueMicrotask(() => {
				if (!spec || spec.fail) {
					req.error = new Error('open failed');
					req.onerror?.();
					return;
				}
				if (spec.deleted) {
					req.onupgradeneeded?.();
					if (req._aborted) {
						req.error = new Error('aborted');
						req.onerror?.();
						return;
					}
				}
				req.result = {
					closed: false,
					objectStoreNames: spec.stores.map((s) => s.name),
					close() {
						this.closed = true;
						spec.closed = true;
					},
					transaction(storeName) {
						const storeSpec = spec.stores.find((s) => s.name === storeName);
						return {
							objectStore() {
								return {
									count() {
										const cReq = { onsuccess: null, onerror: null };
										queueMicrotask(() => {
											cReq.result = storeSpec.count ?? storeSpec.records.length;
											cReq.onsuccess?.();
										});
										return cReq;
									},
									openCursor() {
										let idx = 0;
										const curReq = { onsuccess: null, onerror: null };
										const next = () => {
											queueMicrotask(() => {
												if (idx >= storeSpec.records.length) {
													curReq.result = null;
												} else {
													const rec = storeSpec.records[idx++];
													curReq.result = {
														key: rec.key,
														value: rec.value,
														continue: next,
													};
												}
												curReq.onsuccess?.();
											});
										};
										next();
										return curReq;
									},
								};
							},
						};
					},
				};
				req.onsuccess?.();
			});
			return req;
		},
	};
}

function makeFakeDir(entries) {
	return {
		async *values() {
			for (const entry of entries) yield entry;
		},
		async getDirectoryHandle(name) {
			const found = entries.find(
				(e) => e.kind === 'directory' && e.name === name,
			);
			if (!found) throw new Error('NotFoundError');
			return found;
		},
	};
}

test('storageUsage computes cache, OPFS, and IndexedDB totals scoped to partition key', async () => {
	const mod = await bundleAndImport('src/inject/storageUsage.ts');
	const sizeParts = await bundleAndImport('src/inject/idbSizeParts.ts');
	const origRecordSize = sizeParts.idbSizeParts.recordSize;

	const key = 'site/a';
	const encodedKey = encodeURIComponent(key);

	const cacheData = {
		[`v1@${key}`]: [
			{ url: 'https://a.test/1', body: 'hello' },
			{ url: 'https://a.test/22', body: 'world!' },
		],
		'v1@other': [{ url: 'https://other.test/big', body: 'x'.repeat(1000) }],
	};
	const fakeCaches = {
		keys: async () => Object.keys(cacheData),
		open: async (name) => ({
			keys: async () => cacheData[name].map((e) => ({ url: e.url })),
			match: async (req) => {
				const found = cacheData[name].find((e) => e.url === req.url);
				return found
					? { blob: async () => ({ size: found.body.length }) }
					: undefined;
			},
		}),
	};

	const subDir = {
		...makeFakeDir([{ kind: 'file', getFile: async () => ({ size: 15 }) }]),
		kind: 'directory',
		name: 'sub',
	};
	const partDir = {
		...makeFakeDir([
			{ kind: 'file', getFile: async () => ({ size: 10 }) },
			subDir,
		]),
		kind: 'directory',
		name: encodedKey,
	};
	const rootDir = makeFakeDir([partDir]);

	const dbSpecs = [
		{
			name: `app@${key}`,
			stores: [
				{
					name: 'items',
					count: 4,
					records: [
						{ key: 'k1', value: 'v1' },
						{ key: 'k2', value: 'v2' },
					],
				},
				{ name: 'empty', count: 0, records: [] },
			],
		},
		{
			name: `deleted@${key}`,
			deleted: true,
			stores: [],
		},
		{
			name: 'app@other',
			stores: [
				{ name: 'ignored', count: 1, records: [{ key: 'x', value: 'y' }] },
			],
		},
	];
	const fakeIDB = makeFakeIDB(dbSpecs);

	// storageUsage imports the same module instance inside its bundle; assert exact IDB formula via recordSize=0 check or direct bundling.
	const entry = `
		export { storageUsage } from './src/inject/storageUsage.ts';
		export { DATABASE_BYTES, STORE_BYTES, idbSizeParts } from './src/inject/idbSizeParts.ts';
	`;
	const result = await esbuild.build({
		stdin: { contents: entry, resolveDir: repoRoot, loader: 'ts' },
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const combined = await import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
	combined.idbSizeParts.recordSize = () => () => 25;

	const [cacheBytes, fsBytes, idbBytes] = await combined.storageUsage(
		{
			getDirectory: async () => rootDir,
			databases: fakeIDB.databases,
			openDatabase: fakeIDB.open,
			cacheKeys: fakeCaches.keys,
			cacheOpen: fakeCaches.open,
			entryKeys: function () {
				return this.keys();
			},
			entryMatch: function (req) {
				return this.match(req);
			},
			tagOf: Object.prototype.toString,
		},
		{ caches: fakeCaches, indexedDB: fakeIDB },
		{},
		key,
	);

	assert.equal(
		cacheBytes,
		'https://a.test/1'.length + 5 + 'https://a.test/22'.length + 6,
	);
	assert.equal(fsBytes, 25);
	// DATABASE_BYTES + 2 * STORE_BYTES + round((50 / 2) * 4)
	assert.equal(
		idbBytes,
		combined.DATABASE_BYTES + 2 * combined.STORE_BYTES + 100,
	);
	assert.equal(dbSpecs[0].closed, true);

	sizeParts.idbSizeParts.recordSize = origRecordSize;
	assert.equal(typeof mod.storageUsage, 'function');
});

test('storageUsage returns zeros when stores are absent or throw', async () => {
	const mod = await bundleAndImport('src/inject/storageUsage.ts');
	assert.deepEqual(
		await mod.storageUsage({ tagOf: Object.prototype.toString }, {}, {}, 'k'),
		[0, 0, 0],
	);

	const res = await mod.storageUsage(
		{
			getDirectory: async () => {
				throw new Error('opfs denied');
			},
			cacheKeys: async () => {
				throw new Error('cache denied');
			},
			cacheOpen: async () => ({}),
			entryKeys: async () => [],
			entryMatch: async () => undefined,
			databases: async () => {
				throw new Error('idb denied');
			},
			openDatabase: () => ({}),
			tagOf: Object.prototype.toString,
		},
		{ caches: {}, indexedDB: {} },
		{},
		'k',
	);
	assert.deepEqual(res, [0, 0, 0]);
});
