import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import esbuild from 'esbuild';

let instanceSeq = 0;

function makeIdbStub(stores = new Map(), opts = {}) {
	const ensureStore = (name) => {
		let map = stores.get(name);
		if (!map) {
			map = new Map();
			stores.set(name, map);
		}
		return map;
	};
	return {
		async get(storeName, key) {
			if (opts.failGet) throw new Error('idb get failed');
			return ensureStore(storeName).get(key);
		},
		async put(storeName, value, key) {
			if (opts.failPut) throw new Error('idb put failed');
			ensureStore(storeName).set(key, value);
		},
		async delete(storeName, key) {
			ensureStore(storeName).delete(key);
		},
		async clear(storeName) {
			ensureStore(storeName).clear();
		},
		async getAllKeys(storeName, _query, count) {
			const keys = [...ensureStore(storeName).keys()];
			return typeof count === 'number' ? keys.slice(0, count) : keys;
		},
		transaction(storeName) {
			const map = ensureStore(storeName);
			const entries = [...map.entries()];
			const tx = {
				done: Promise.resolve(),
				store: {
					async getAllKeys() {
						return entries.map(([k]) => k);
					},
					async getAll() {
						return entries.map(([, v]) => v);
					},
					delete(key) {
						map.delete(key);
					},
					async openCursor() {
						let i = 0;
						const makeCursor = () => {
							if (i >= entries.length) return null;
							const [key, value] = entries[i];
							return {
								key,
								value,
								async delete() {
									map.delete(key);
								},
								async continue() {
									i++;
									return makeCursor();
								},
							};
						};
						return makeCursor();
					},
				},
			};
			return tx;
		},
	};
}

async function loadModule(relPath, stubs) {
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

test('blobOrigins tracks blob/inline origins, hash stripping, opaque origins, IDB fallback, and pruning', async () => {
	const stores = new Map();
	const idb = makeIdbStub(stores);
	let liveClientIds = ['minter-live'];
	const prevSelf = globalThis.self;
	const prevNow = Date.now;
	let fakeNow = 1_000_000;
	Date.now = () => fakeNow;
	globalThis.self = {
		clients: {
			matchAll: async () => liveClientIds.map((id) => ({ id })),
		},
	};
	globalThis.__blobOriginsTest = { idb };
	try {
		const mod = await loadModule('src/server/blobOrigins.ts', {
			'../storeDB': `export async function openStoreDB(_name, _ver, opts) {
				if (opts && opts.upgrade) opts.upgrade({ createObjectStore() {} });
				return globalThis.__blobOriginsTest.idb;
			}`,
		});

		const blobUrl = 'blob:https://proxy.example/1111';
		mod.recordBlobOrigin(
			blobUrl,
			'https://app.example',
			'minter-live',
			'https://top.example',
		);
		assert.equal(
			(await mod.knownOriginOf(`${blobUrl}#frag`))?.origin,
			'https://app.example',
		);
		assert.equal(await mod.knownMinterOf(`${blobUrl}#frag`), 'minter-live');
		assert.equal(
			await mod.knownTopSiteOf(`${blobUrl}#frag`),
			'https://top.example',
		);

		const inlineUrl = 'https://proxy.example/inline:abc/doc';
		mod.recordInlineOrigin(
			`${inlineUrl}#ignored`,
			'https://frame.example',
			'https://top.example',
		);
		assert.equal(
			(await mod.knownOriginOf(inlineUrl))?.origin,
			'https://frame.example',
		);
		assert.equal(await mod.knownMinterOf(inlineUrl), null);
		assert.equal(await mod.knownTopSiteOf(inlineUrl), 'https://top.example');

		mod.recordBlobOrigin('blob:https://proxy.example/opaque', 'null', 'm1');
		const opaque = await mod.knownOriginOf('blob:https://proxy.example/opaque');
		assert.equal(opaque?.href, 'data:,');
		assert.equal(opaque?.origin, 'null');

		mod.recordBlobOrigin('blob:https://proxy.example/bad', 'not a url', 'm1');
		assert.equal(
			await mod.knownOriginOf('blob:https://proxy.example/bad'),
			null,
		);

		// Pre-populate store for cold read after SW restart.
		const map = stores.get('origins') ?? new Map();
		stores.set('origins', map);
		map.set('blob:https://proxy.example/cold', {
			origin: 'https://cold.example',
			minter: 'minter-live',
			at: fakeNow,
			top: 'https://cold-top.example',
		});
		assert.equal(
			(await mod.knownOriginOf('blob:https://proxy.example/cold#x'))?.origin,
			'https://cold.example',
		);
		assert.equal(
			await mod.knownTopSiteOf('blob:https://proxy.example/cold'),
			'https://cold-top.example',
		);

		// Record one dead-minter entry and trigger prune after PRUNE_EVERY_MS.
		mod.recordBlobOrigin(
			'blob:https://proxy.example/dead',
			'https://dead.example',
			'minter-gone',
		);
		await new Promise((r) => setTimeout(r, 0));
		fakeNow += 61_000;
		liveClientIds = ['minter-live'];
		mod.recordBlobOrigin(
			'blob:https://proxy.example/trigger',
			'https://trigger.example',
			'minter-live',
		);
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(
			await mod.knownOriginOf('blob:https://proxy.example/dead'),
			null,
		);
		assert.equal(
			(await mod.knownOriginOf(blobUrl))?.origin,
			'https://app.example',
		);
		// Inline entry is still under 24h, so it stays; past 24h it is pruned.
		assert.equal(
			(await mod.knownOriginOf(inlineUrl))?.origin,
			'https://frame.example',
		);
		fakeNow += 24 * 60 * 60 * 1000 + 61_000;
		mod.recordBlobOrigin(
			'blob:https://proxy.example/trigger2',
			'https://trigger2.example',
			'minter-live',
		);
		await new Promise((r) => setTimeout(r, 10));
		assert.equal(await mod.knownOriginOf(inlineUrl), null);
	} finally {
		Date.now = prevNow;
		globalThis.self = prevSelf;
		delete globalThis.__blobOriginsTest;
	}
});

test('permissions covers states, decide/settle, keptValue, device salts, grants, remote mode, and worker route', async () => {
	const dbs = new Map();
	const getDb = (name) => {
		let entry = dbs.get(name);
		if (!entry) {
			const stores = new Map();
			entry = { stores, db: makeIdbStub(stores) };
			dbs.set(name, entry);
		}
		return entry.db;
	};
	globalThis.__permTest = { getDb };

	const prevClients = globalThis.clients;
	const clientMap = new Map();
	globalThis.clients = {
		get: async (id) => clientMap.get(id) ?? undefined,
	};

	try {
		const mod = await loadModule('src/server/permissions.ts', {
			'../storeDB': `export async function openStoreDB(name, _ver, opts) {
				if (opts && opts.upgrade) opts.upgrade({ createObjectStore() {} });
				return globalThis.__permTest.getDb(name);
			}`,
			'./Router': `export function json(status, body) {
				return new Response(JSON.stringify(body), {
					status,
					headers: { 'content-type': 'application/json' },
				});
			}`,
		});

		const siteA = 'https://a.example';
		const siteB = 'https://b.example';

		// Initial documentStates includes all simulated permissions + policy features.
		const doc = {
			features: new Map([['camera', false]]),
			allFeatures: new Map([
				['publickey-credentials-create', false],
				['publickey-credentials-get', true],
			]),
		};
		const ds = await mod.documentStates(siteA, doc);
		assert.equal(ds.site, siteA);
		for (const p of mod.SIMULATED_PERMISSIONS) {
			assert.equal(ds.states[p], 'prompt');
		}
		assert.equal(ds.features.camera, false);
		assert.equal(ds.features['publickey-credentials-create'], false);
		assert.equal(ds.features['publickey-credentials-get'], true);

		// decide when browser denies proxy origin -> blocked.
		assert.deepEqual(
			await mod.decide(siteA, 'camera', 'denied', async () => true),
			{ decision: 'blocked' },
		);

		// decide when browser is prompt -> browser decision with token; conflict dismissed.
		const d1 = await mod.decide(siteA, 'camera', 'prompt', async () => true);
		assert.equal(d1.decision, 'browser');
		assert.equal(typeof d1.token, 'string');
		assert.deepEqual(
			await mod.decide(siteB, 'camera', 'prompt', async () => true),
			{ decision: 'dismissed' },
		);
		// Mismatched settle is ignored.
		await mod.settle(siteB, 'camera', d1.token, 'granted');
		await mod.settle(siteA, 'microphone', d1.token, 'granted');
		// Matching settle persists granted.
		await mod.settle(siteA, 'camera', d1.token, 'granted');
		assert.deepEqual(
			await mod.decide(siteA, 'camera', 'prompt', async () => false),
			{ decision: 'granted' },
		);

		// decide when browser already holds permission asks host prompt.
		assert.deepEqual(
			await mod.decide(siteB, 'camera', 'granted', async () => {
				throw new Error('no prompt');
			}),
			{ decision: 'dismissed' },
		);
		assert.deepEqual(
			await mod.decide(siteB, 'camera', 'granted', async () => false),
			{ decision: 'denied' },
		);
		assert.deepEqual(
			await mod.decide(siteB, 'camera', 'granted', async () => true),
			{ decision: 'denied' },
		);

		// keptValue / keepValue stores non-string data without polluting states.
		await mod.keepValue('fedcm:a.example', { signedIn: true });
		assert.deepEqual(await mod.keptValue('fedcm:a.example'), {
			signedIn: true,
		});
		await mod.keepValue('fedcm:a.example', undefined);
		assert.equal(await mod.keptValue('fedcm:a.example'), undefined);

		// deviceSalt & forgetDeviceIds.
		const opaque1 = await mod.deviceSalt('null');
		const opaque2 = await mod.deviceSalt('null');
		assert.notEqual(opaque1, opaque2);
		const saltA1 = await mod.deviceSalt('https://a.example');
		const saltA2 = await mod.deviceSalt('https://a.example');
		const saltOther = await mod.deviceSalt('https://other.example');
		assert.equal(saltA1, saltA2);
		await mod.forgetDeviceIds('a.example');
		assert.notEqual(await mod.deviceSalt('https://a.example'), saltA1);
		assert.equal(await mod.deviceSalt('https://other.example'), saltOther);
		await mod.forgetDeviceIds();
		assert.notEqual(await mod.deviceSalt('https://other.example'), saltOther);

		// Device grants & deviceOp.
		assert.equal(mod.deviceOp(siteA, { op: 'unknown', kind: 'usb' }), null);
		assert.equal(mod.deviceOp(siteA, { op: 'devices', kind: 'bad' }), null);
		await mod.grantDevice(siteA, 'bluetooth', '', ['s1']);
		await mod.grantDevice(siteA, 'bluetooth', 'dev1', [
			'heart_rate',
			123,
			'x'.repeat(65),
			'heart_rate',
			'battery_service',
		]);
		await mod.grantDevice(siteB, 'bluetooth', 'dev1', ['battery_service']);
		const grantsA = await mod.deviceOp(siteA, {
			op: 'devices',
			kind: 'bluetooth',
		});
		assert.deepEqual(grantsA, [
			{ key: 'dev1', services: ['heart_rate', 'battery_service'] },
		]);
		// siteB still holds dev1 so forgetDevice returns true.
		assert.equal(
			await mod.deviceOp(siteA, {
				op: 'forget',
				kind: 'bluetooth',
				key: 'dev1',
			}),
			true,
		);
		assert.equal(
			await mod.deviceOp(siteB, {
				op: 'forget',
				kind: 'bluetooth',
				key: 'dev1',
			}),
			false,
		);

		// Worker permission route checks method, client type, site validation, and allowed ops.
		const router = { routes: new Map() };
		mod.registerPermissionRoute(router, (url) =>
			url.startsWith('https://proxy.example/w/') ? 'https://a.example' : null,
		);
		const [[routeRe, handler]] = [...router.routes.entries()];
		assert.ok(routeRe instanceof RegExp);

		const makeReq = (body, method = 'POST') =>
			new Request('https://proxy.example/perm', {
				method,
				body: method === 'GET' ? undefined : JSON.stringify(body),
			});

		assert.equal(
			(await handler(makeReq({}, 'GET'), null, { clientId: 'w1' })).status,
			403,
		);

		clientMap.set('doc1', {
			type: 'window',
			url: 'https://proxy.example/w/doc',
		});
		assert.equal(
			(
				await handler(makeReq({ op: 'states', site: siteA }), null, {
					clientId: 'doc1',
				})
			).status,
			403,
		);

		clientMap.set('w1', {
			type: 'worker',
			url: 'https://proxy.example/w/worker.js',
		});
		assert.equal(
			(
				await handler(makeReq({ op: 'states', site: siteB }), null, {
					clientId: 'w1',
				})
			).status,
			403,
		);
		assert.equal(
			(
				await handler(
					makeReq({ op: 'grant', kind: 'usb', key: 'k', site: siteA }),
					null,
					{
						clientId: 'w1',
					},
				)
			).status,
			403,
		);
		assert.equal(
			(
				await handler(
					makeReq({ op: 'states', site: 'ftp://a.example' }),
					null,
					{
						clientId: 'w1',
					},
				)
			).status,
			403,
		);
		const okStates = await handler(
			makeReq({ op: 'states', site: siteA }),
			null,
			{
				clientId: 'w1',
			},
		);
		assert.equal(okStates.status, 200);
		assert.equal((await okStates.json()).states.camera, 'granted');

		clientMap.set('blobw', {
			type: 'sharedworker',
			url: 'blob:https://proxy.example/1',
		});
		const okBlob = await handler(
			makeReq({ op: 'devices', kind: 'bluetooth', site: siteB }),
			null,
			{ clientId: 'blobw' },
		);
		assert.equal(okBlob.status, 200);
		assert.deepEqual(await okBlob.json(), []);

		// Remote mode uses JarDB stub and falls back when remote rejects.
		const remoteStores = new Map();
		let failRemote = false;
		const remoteDb = {
			get: async (s, k) => {
				if (failRemote) throw new Error('gone');
				return remoteStores.get(s)?.get(k);
			},
			put: async (s, v, k) => {
				if (failRemote) throw new Error('gone');
				let m = remoteStores.get(s);
				if (!m) {
					m = new Map();
					remoteStores.set(s, m);
				}
				m.set(k, v);
			},
			delete: async (s, k) => {
				if (failRemote) throw new Error('gone');
				remoteStores.get(s)?.delete(k);
			},
			getAllKeys: async (s) => {
				if (failRemote) throw new Error('gone');
				return [...(remoteStores.get(s)?.keys() ?? [])];
			},
		};
		mod.usePermissionsRemote(remoteDb);
		await mod.keepValue('remote-key', { ok: 1 });
		assert.deepEqual(await mod.keptValue('remote-key'), { ok: 1 });
		await mod.grantDevice(siteA, 'usb', 'u1', ['iface0']);
		assert.deepEqual(await mod.deviceGrants(siteA, 'usb'), [
			{ key: 'u1', services: ['iface0'] },
		]);
		failRemote = true;
		assert.equal(await mod.keptValue('remote-key'), undefined);
		assert.deepEqual(await mod.deviceGrants(siteA, 'usb'), [
			{ key: 'u1', services: ['iface0'] },
		]);
	} finally {
		globalThis.clients = prevClients;
		delete globalThis.__permTest;
	}
});
