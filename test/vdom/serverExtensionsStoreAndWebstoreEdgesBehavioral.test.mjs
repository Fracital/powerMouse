import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

let instanceSeq = 0;

async function loadModule(relPath, stubs = {}) {
	const seq = ++instanceSeq;
	const absEntry = path.resolve(relPath);
	const plugin = {
		name: 'stub-loader',
		setup(build) {
			build.onResolve({ filter: /.*/ }, (args) => {
				if (Object.prototype.hasOwnProperty.call(stubs, args.path)) {
					return { path: args.path, namespace: 'stub' };
				}
				return null;
			});
			build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
				contents: stubs[args.path],
				loader: 'js',
			}));
		},
	};
	const built = await esbuild.build({
		stdin: {
			contents: `// instance ${seq}\nexport * from ${JSON.stringify(absEntry)};\n`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [plugin],
	});
	const code = built.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${seq}`;
	return import(url);
}

function makeFakeIdb() {
	const stores = new Map();
	const ensure = (name) => {
		let m = stores.get(name);
		if (!m) {
			m = new Map();
			stores.set(name, m);
		}
		return m;
	};
	const matches = (key, range) => {
		if (!range) return true;
		return key >= range.lower && key <= range.upper;
	};
	return {
		objectStoreNames: { contains: (n) => stores.has(n) },
		createObjectStore: (n) => ensure(n),
		close() {},
		async get(storeName, key) {
			return ensure(storeName).get(key);
		},
		async getAll(storeName, range) {
			const out = [];
			for (const [k, v] of ensure(storeName))
				if (matches(k, range)) out.push(v);
			return out;
		},
		async getAllKeys(storeName, range) {
			const out = [];
			for (const k of ensure(storeName).keys())
				if (matches(k, range)) out.push(k);
			return out;
		},
		async put(storeName, value, key) {
			ensure(storeName).set(key, value);
		},
		async delete(storeName, keyOrRange) {
			const m = ensure(storeName);
			if (
				keyOrRange &&
				typeof keyOrRange === 'object' &&
				'lower' in keyOrRange
			) {
				for (const k of [...m.keys()]) if (matches(k, keyOrRange)) m.delete(k);
			} else {
				m.delete(keyOrRange);
			}
		},
		transaction(storeName) {
			const m = ensure(storeName);
			return {
				done: Promise.resolve(),
				store: {
					async getAllKeys(range) {
						return [...m.keys()].filter((k) => matches(k, range));
					},
					async getAll(range) {
						const out = [];
						for (const [k, v] of m) if (matches(k, range)) out.push(v);
						return out;
					},
					async put(value, key) {
						m.set(key, value);
					},
					async delete(keyOrRange) {
						if (
							keyOrRange &&
							typeof keyOrRange === 'object' &&
							'lower' in keyOrRange
						) {
							for (const k of [...m.keys()])
								if (matches(k, keyOrRange)) m.delete(k);
						} else {
							m.delete(keyOrRange);
						}
					},
				},
			};
		},
	};
}

test('extensions/store covers mimeOf, records, storageAreas, extensionState, and scriptCache', async () => {
	const prevRange = globalThis.IDBKeyRange;
	globalThis.IDBKeyRange = {
		bound: (lower, upper) => ({ lower, upper }),
	};
	const idb = makeFakeIdb();
	globalThis.__extStoreTest = { idb };
	try {
		const mod = await loadModule('src/server/extensions/store.ts', {
			'../../storeDB': `export async function openStoreDB(_name, _ver, opts) {
				if (opts && opts.upgrade) opts.upgrade(globalThis.__extStoreTest.idb);
				return globalThis.__extStoreTest.idb;
			}`,
		});

		// mimeOf handles uppercase, nested dirs with dots, missing ext, trailing dot.
		assert.equal(mod.mimeOf('popup.HTML'), 'text/html; charset=utf-8');
		assert.equal(mod.mimeOf('mod.mjs'), 'text/javascript; charset=utf-8');
		assert.equal(mod.mimeOf('pkg.wasm'), 'application/wasm');
		assert.equal(mod.mimeOf('dir.v1/file'), 'application/octet-stream');
		assert.equal(mod.mimeOf('trailing.'), 'application/octet-stream');
		assert.equal(mod.mimeOf('unknown.xyz'), 'application/octet-stream');

		// scriptCache includes format version 2.
		assert.ok(mod.scriptCache('abc').includes('extension-scripts:2:abc'));

		// records round-trip.
		const rec = {
			id: 'ext1',
			manifest: { name: 'One', manifest_version: 3 },
			enabled: true,
		};
		await mod.records.put(rec);
		assert.deepEqual(await mod.records.get('ext1'), rec);
		assert.equal((await mod.records.all()).length, 1);
		await mod.records.delete('ext1');
		assert.equal(await mod.records.get('ext1'), undefined);

		// storageAreas apply, get (including __proto__), remove, clear, forget.
		const withProto = Object.defineProperty({ a: 1 }, '__proto__', {
			value: 'safe',
			enumerable: true,
		});
		await mod.storageAreas.apply('ext1', 'local', withProto, []);
		const got = await mod.storageAreas.get('ext1', 'local');
		assert.equal(got.a, 1);
		assert.equal(
			Object.getOwnPropertyDescriptor(got, '__proto__')?.value,
			'safe',
		);
		await mod.storageAreas.apply('ext1', 'local', { b: 2 }, ['a']);
		assert.deepEqual(await mod.storageAreas.get('ext1', 'local'), {
			b: 2,
			...Object.defineProperty({}, '__proto__', {
				value: 'safe',
				enumerable: true,
				configurable: true,
				writable: true,
			}),
		});
		await mod.storageAreas.apply('ext1', 'local', { c: 3 }, [], true);
		assert.deepEqual(await mod.storageAreas.get('ext1', 'local'), { c: 3 });
		await mod.storageAreas.forget('ext1');
		assert.deepEqual(await mod.storageAreas.get('ext1', 'local'), {});

		// extensionState round-trip.
		await mod.extensionState.put('ext1', 'rules', [1, 2]);
		assert.deepEqual(await mod.extensionState.get('ext1', 'rules'), [1, 2]);
		await mod.extensionState.forget('ext1');
		assert.equal(await mod.extensionState.get('ext1', 'rules'), undefined);
	} finally {
		globalThis.IDBKeyRange = prevRange;
		delete globalThis.__extStoreTest;
	}
});

test('extensions/webstore covers isStoreURL, managementInfo, and storeCall permissions/status/management', async () => {
	const prevSelf = globalThis.self;
	const clients = new Map();
	globalThis.self = {
		clients: {
			get: async (id) => clients.get(id),
		},
	};
	const stateMap = new Map();
	globalThis.__wsTest = {
		stateMap,
		boundClient: async (id) =>
			id === 'dialed'
				? { client: { href: 'https://chromewebstore.google.com/detail/x' } }
				: null,
	};
	try {
		const mod = await loadModule('src/server/extensions/webstore.ts', {
			'./store': `export const mimeOf = () => 'application/octet-stream';
			export const extensionState = {
				async get(id, key) { return globalThis.__wsTest.stateMap.get(id + ':' + key); },
				async put(id, key, val) { globalThis.__wsTest.stateMap.set(id + ':' + key, val); },
			};`,
			'../called': `export const isCallPage = (url) => url.startsWith('https://proxy.example/call/');`,
			'../srcdocVouches': `export const boundClient = (id, _consume) => globalThis.__wsTest.boundClient(id);`,
		});

		// isStoreURL checks exact origin strictly.
		assert.equal(
			mod.isStoreURL('https://chromewebstore.google.com/detail/abc'),
			true,
		);
		assert.equal(mod.isStoreURL('HTTPS://CHROMEWEBSTORE.GOOGLE.COM/'), true);
		assert.equal(mod.isStoreURL('http://chromewebstore.google.com/'), false);
		assert.equal(
			mod.isStoreURL('https://chromewebstore.google.com@evil.com/'),
			false,
		);
		assert.equal(mod.isStoreURL('https://evil.com/'), false);
		assert.equal(mod.isStoreURL('short'), false);

		const idA = 'a'.repeat(32);
		const idB = 'b'.repeat(32);
		const idC = 'c'.repeat(32);
		const loadedMap = new Map([
			[
				idA,
				{
					record: {
						id: idA,
						enabled: true,
						policy: false,
						source: 'webstore',
						manifest: {
							name: 'Alpha',
							version: '1.2',
							version_name: '1.2 beta',
							icons: { 48: '48.png', 16: '16.png' },
							options_ui: { page: 'opts.html' },
						},
					},
					manifest: {
						name: 'Alpha',
						version: '1.2',
						icons: { 48: '48.png', 16: '16.png' },
						options_ui: { page: 'opts.html' },
					},
					granted: ['storage', 'https://example.com/*'],
					theme: false,
				},
			],
			[
				idB,
				{
					record: {
						id: idB,
						enabled: false,
						policy: true,
						source: 'unpacked',
						manifest: { name: 'Beta', version: '2.0', theme: {} },
					},
					manifest: { name: 'Beta', version: '2.0' },
					granted: ['<all_urls>'],
					theme: true,
				},
			],
		]);
		const removed = [];
		const registry = {
			get: (id) => loadedMap.get(id),
			list: async () =>
				[...loadedMap.values()].map((l) => ({ id: l.record.id })),
			infoOf: async () => ({ iconUrl: null }),
			setEnabled: async (id, en) => {
				loadedMap.get(id).record.enabled = en;
			},
			remove: async (id) => {
				removed.push(id);
				loadedMap.delete(id);
			},
			sweepThemes: async () => {},
		};

		// managementInfo formatting and sorting.
		const infoA = mod.managementInfo(loadedMap.get(idA));
		assert.deepEqual(Object.keys(infoA), Object.keys(infoA).sort());
		assert.equal(infoA.installType, 'normal');
		assert.equal(infoA.type, 'extension');
		assert.equal(infoA.versionName, '1.2 beta');
		assert.deepEqual(infoA.permissions, ['storage']);
		assert.deepEqual(infoA.hostPermissions, ['https://example.com/*']);
		assert.deepEqual(
			infoA.icons.map((i) => i.size),
			[16, 48],
		);
		assert.equal(infoA.optionsUrl, `chrome-extension://${idA}/opts.html`);

		const infoB = mod.managementInfo(loadedMap.get(idB));
		assert.equal(infoB.installType, 'admin');
		assert.equal(infoB.type, 'theme');
		assert.equal(infoB.mayDisable, false);
		assert.equal(infoB.mayEnable, false);
		assert.equal(infoB.disabledReason, 'unknown');

		// Non-store & non-window clients get 403.
		clients.set('other', {
			id: 'other',
			type: 'window',
			url: 'https://evil.com/',
		});
		assert.equal(
			(
				await mod.storeCall(
					registry,
					'/d/',
					'other',
					(u) => u,
					'management',
					'getAll',
					[],
				)
			).status,
			403,
		);
		clients.set('worker', {
			id: 'worker',
			type: 'worker',
			url: 'https://chromewebstore.google.com/',
		});
		assert.equal(
			(
				await mod.storeCall(
					registry,
					'/d/',
					'worker',
					(u) => u,
					'management',
					'getAll',
					[],
				)
			).status,
			403,
		);

		// Dialed call page resolves via boundClient.
		clients.set('dialed', {
			id: 'dialed',
			type: 'window',
			url: 'https://proxy.example/call/1',
		});
		const allRes = await mod.storeCall(
			registry,
			'/d/',
			'dialed',
			(u) => u,
			'management',
			'getAll',
			[],
		);
		assert.equal(allRes.status, 200);
		assert.deepEqual(
			allRes.body.value.map((x) => x.id),
			[idA, idB],
		);

		// webstorePrivate helpers & getExtensionStatus.
		clients.set('store', {
			id: 'store',
			type: 'window',
			url: 'https://chromewebstore.google.com/detail/x',
		});
		const call = (area, fn, args = []) =>
			mod.storeCall(registry, '/d/', 'store', (u) => u, area, fn, args);

		assert.deepEqual((await call('webstorePrivate', 'getBrowserLogin')).body, {
			value: { login: '' },
		});
		await call('webstorePrivate', 'setStoreLogin', ['user@example.com']);
		assert.deepEqual((await call('webstorePrivate', 'getStoreLogin')).body, {
			value: 'user@example.com',
		});
		assert.deepEqual(
			(await call('webstorePrivate', 'getMV2DeprecationStatus')).body,
			{ value: 'hard_disable' },
		);
		assert.equal(
			(await call('webstorePrivate', 'getExtensionStatus', [idA])).body.value,
			'enabled',
		);
		assert.equal(
			(await call('webstorePrivate', 'getExtensionStatus', [idB])).body.value,
			'force_installed',
		);
		assert.equal(
			(
				await call('webstorePrivate', 'getExtensionStatus', [
					idC,
					JSON.stringify({ name: 'X', version: '1', manifest_version: 2 }),
				])
			).body.value,
			'deprecated_manifest_version',
		);
		assert.equal(
			(
				await call('webstorePrivate', 'getExtensionStatus', [
					idC,
					JSON.stringify({
						name: 'T',
						version: '1',
						manifest_version: 2,
						theme: {},
					}),
				])
			).body.value,
			'installable',
		);
		assert.equal(
			(await call('webstorePrivate', 'getExtensionStatus', ['bad-id'])).body
				.error,
			'Invalid id',
		);

		// management errors & uninstall flow.
		assert.match(
			(await call('management', 'setEnabled', [idB, true])).body.error,
			/cannot be modified/,
		);
		assert.match(
			(await call('management', 'launchApp', [idA])).body.error,
			/not an App/,
		);
		assert.match(
			(await call('management', 'generateAppForLink', [idA])).body.error,
			/not supported/,
		);
		assert.equal(
			(await call('management', 'uninstall', [idA])).body.error,
			mod.UNINSTALL_GESTURE,
		);

		mod.webStore.gesture = async () => true;
		mod.webStore.prompt = async () => 'cancel';
		assert.match(
			(await call('management', 'uninstall', [idA])).body.error,
			/canceled by user/,
		);

		mod.webStore.prompt = async () => 'accept';
		assert.deepEqual((await call('management', 'uninstall', [idA])).body, {
			value: undefined,
		});
		assert.deepEqual(removed, [idA]);

		assert.match((await call('unknownArea', 'foo')).body.error, /not an area/);
	} finally {
		globalThis.self = prevSelf;
		delete globalThis.__wsTest;
	}
});
