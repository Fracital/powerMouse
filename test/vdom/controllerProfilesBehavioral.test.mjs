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

function makeMemoryStorage(initial = {}) {
	const map = new Map(Object.entries(initial));
	return {
		get length() {
			return map.size;
		},
		key(i) {
			return [...map.keys()][i] ?? null;
		},
		getItem(k) {
			return map.has(k) ? map.get(k) : null;
		},
		setItem(k, v) {
			map.set(k, String(v));
		},
		removeItem(k) {
			map.delete(k);
		},
		_map: map,
	};
}

test('profileWorker and serviceWorkerScript handle default, persisted, invalid, and throwing storage', async () => {
	const mod = await bundleAndImport('src/controller/profiles.ts');
	const origLS = globalThis.localStorage;

	try {
		// Default profile returns empty query string.
		assert.equal(mod.profileWorker(''), '');
		const defaultUrl = mod.serviceWorkerScript(
			'https://proxy.test/stomp/',
			undefined,
			'',
		);
		assert.equal(defaultUrl.search, '');

		// Generates and persists a 10-char [a-z0-9] worker name, reusing it on subsequent calls.
		const ls = makeMemoryStorage();
		Reflect.defineProperty(globalThis, 'localStorage', {
			configurable: true,
			value: ls,
		});
		const q1 = mod.profileWorker('tor');
		const p1 = new URLSearchParams(q1);
		assert.equal(p1.get('profile'), 'tor');
		assert.match(p1.get('worker') ?? '', /^[a-z0-9]{10}$/);
		assert.equal(mod.profileWorker('tor'), q1);

		const swUrl = mod.serviceWorkerScript(
			'https://proxy.test/stomp/',
			undefined,
			'tor',
		);
		assert.equal(swUrl.searchParams.get('profile'), 'tor');
		assert.equal(swUrl.searchParams.get('worker'), p1.get('worker'));

		// Replaces an invalid stored worker name (too short / uppercase).
		const storedKey = [...ls._map.keys()][0];
		ls.setItem(storedKey, 'BAD');
		const q2 = mod.profileWorker('tor');
		const p2 = new URLSearchParams(q2);
		assert.match(p2.get('worker') ?? '', /^[a-z0-9]{10}$/);
		assert.notEqual(p2.get('worker'), 'BAD');

		// Falls back to a fresh worker name when localStorage throws.
		Reflect.defineProperty(globalThis, 'localStorage', {
			configurable: true,
			value: {
				getItem() {
					throw new Error('blocked');
				},
			},
		});
		const q3 = mod.profileWorker('tor');
		assert.match(new URLSearchParams(q3).get('worker') ?? '', /^[a-z0-9]{10}$/);
	} finally {
		if (origLS === undefined) delete globalThis.localStorage;
		else
			Reflect.defineProperty(globalThis, 'localStorage', {
				configurable: true,
				value: origLS,
			});
	}
});

test('forgetProfile refuses default profile and cleans all matching stores for a profile', async () => {
	const mod = await bundleAndImport('src/controller/profiles.ts');
	const profileMod = await bundleAndImport('src/profile.ts');

	await assert.rejects(() => mod.forgetProfile(''), TypeError);

	const id = 'tor';
	const keyOf = (base) => profileMod.profileStoreName(base, id);
	const origLS = globalThis.localStorage;
	const origSS = globalThis.sessionStorage;
	const origIDB = globalThis.indexedDB;
	const origCaches = globalThis.caches;
	const origNav = globalThis.navigator;
	const origLegacy = globalThis.webkitRequestFileSystem;

	const ls = makeMemoryStorage({
		[keyOf('stomp-profile-worker')]: 'abcdefghij',
		'keep-default': '1',
		[profileMod.profileStoreName('other-key', 'work')]: '2',
	});
	const ss = makeMemoryStorage({
		[keyOf('tab-state')]: 'x',
		'keep-tab': 'y',
	});

	const unregistered = [];
	const deletedDbs = [];
	const deletedCaches = [];
	const removedOpfs = [];
	const removedLegacy = [];

	Reflect.defineProperty(globalThis, 'localStorage', {
		configurable: true,
		value: ls,
	});
	Reflect.defineProperty(globalThis, 'sessionStorage', {
		configurable: true,
		value: ss,
	});
	Reflect.defineProperty(globalThis, 'indexedDB', {
		configurable: true,
		value: {
			databases: async () => [
				{ name: keyOf('db-ok') },
				{ name: keyOf('db-fail') },
				{ name: 'default-db' },
			],
			deleteDatabase(name) {
				deletedDbs.push(name);
				const req = { onsuccess: null, onerror: null };
				queueMicrotask(() => {
					if (name.includes('db-fail')) req.onerror?.();
					else req.onsuccess?.();
				});
				return req;
			},
		},
	});
	Reflect.defineProperty(globalThis, 'caches', {
		configurable: true,
		value: {
			keys: async () => [keyOf('cache-a'), 'default-cache'],
			delete: async (name) => {
				deletedCaches.push(name);
				return true;
			},
		},
	});
	const opfsEntries = [encodeURIComponent(keyOf('site-dir')), 'default-dir'];
	Reflect.defineProperty(globalThis, 'navigator', {
		configurable: true,
		value: {
			serviceWorker: {
				getRegistrations: async () => [
					{
						active: {
							scriptURL: `https://proxy.test/sw.js?profile=${id}&worker=abcdefghij`,
						},
						unregister: async () => {
							unregistered.push(id);
							return true;
						},
					},
					{
						active: { scriptURL: 'https://proxy.test/sw.js' },
						unregister: async () => {
							unregistered.push('default');
							return true;
						},
					},
				],
			},
			storage: {
				getDirectory: async () => ({
					async *keys() {
						for (const e of opfsEntries) yield e;
					},
					async removeEntry(name) {
						removedOpfs.push(name);
					},
				}),
			},
		},
	});
	globalThis.webkitRequestFileSystem = (type, _size, ok) => {
		let read = false;
		ok({
			root: {
				createReader: () => ({
					readEntries(cb) {
						if (read) return cb([]);
						read = true;
						cb(
							type === 0
								? [
										{
											isDirectory: true,
											name: `site-abc-${id}`,
											removeRecursively(done) {
												removedLegacy.push(`site-abc-${id}`);
												done();
											},
										},
										{
											isDirectory: true,
											name: 'site-abc-other',
											removeRecursively(done) {
												removedLegacy.push('site-abc-other');
												done();
											},
										},
									]
								: [],
						);
					},
				}),
			},
		});
	};

	try {
		const res = await mod.forgetProfile(id);
		assert.deepEqual(res, {
			registrations: 1,
			databases: 1,
			caches: 1,
			keys: 2,
			directories: 2,
			left: [keyOf('db-fail')],
		});
		assert.deepEqual(unregistered, [id]);
		assert.deepEqual(deletedCaches, [keyOf('cache-a')]);
		assert.deepEqual(removedOpfs, [encodeURIComponent(keyOf('site-dir'))]);
		assert.deepEqual(removedLegacy, [`site-abc-${id}`]);
		assert.equal(ls.getItem('keep-default'), '1');
		assert.equal(ls.getItem(keyOf('stomp-profile-worker')), null);
		assert.equal(ss.getItem('keep-tab'), 'y');
		assert.equal(ss.getItem(keyOf('tab-state')), null);
	} finally {
		const restore = (k, v) => {
			if (v === undefined) delete globalThis[k];
			else
				Reflect.defineProperty(globalThis, k, { configurable: true, value: v });
		};
		restore('localStorage', origLS);
		restore('sessionStorage', origSS);
		restore('indexedDB', origIDB);
		restore('caches', origCaches);
		restore('navigator', origNav);
		restore('webkitRequestFileSystem', origLegacy);
	}
});
