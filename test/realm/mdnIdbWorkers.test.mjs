import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, describe, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

let tempDir;
let mod;

before(async () => {
	tempDir = mkdtempSync(join(tmpdir(), 'stomp-mdn-idb-workers-'));
	const outFile = join(tempDir, 'mdnIndexedDbAndWorkers.mjs');
	await esbuild.build({
		entryPoints: [resolve('src/realm/mdnIndexedDbAndWorkers.ts')],
		outfile: outFile,
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		mainFields: ['module', 'main'],
		target: 'es2022',
	});
	mod = await import(pathToFileURL(outFile).href);
});

after(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
	}
});

function reqToPromise(req) {
	return new Promise((resolveReq, rejectReq) => {
		req.onsuccess = () => resolveReq(req.result);
		req.onerror = () => rejectReq(req.error);
	});
}

function txToPromise(tx) {
	return new Promise((resolveTx, rejectTx) => {
		tx.oncomplete = () => resolveTx();
		tx.onabort = () => rejectTx(tx.error ?? new Error('Transaction aborted'));
		tx.onerror = () => rejectTx(tx.error ?? new Error('Transaction error'));
	});
}

describe('Zero side effects on import', () => {
	test('exports expected classes without mutating host globals', () => {
		assert.equal(typeof mod.VirtualIDBFactory, 'function');
		assert.equal(typeof mod.VirtualIDBKeyRange, 'function');
		assert.equal(typeof mod.VirtualCacheStorage, 'function');
		assert.equal(typeof mod.VirtualCookieStore, 'function');
		assert.equal(typeof mod.VirtualPermissions, 'function');
		assert.equal(typeof mod.VirtualLockManager, 'function');
		assert.equal(typeof mod.VirtualNavigation, 'function');
		assert.equal(typeof mod.VirtualWorker, 'function');
		assert.equal(typeof mod.VirtualSharedWorker, 'function');
		assert.equal('__stomp_sw_api__' in globalThis, false);
	});
});

describe('IndexedDB: KeyRange, ordering, upgrade, transactions, indexes, cursors, and origin isolation', () => {
	test('VirtualIDBKeyRange and key comparison follow IndexedDB spec ordering', () => {
		const { VirtualIDBKeyRange, compareIDBKeys } = mod;

		// number < Date < string < binary < Array
		assert.equal(compareIDBKeys(1, 2), -1);
		assert.equal(compareIDBKeys(100, new Date(0)), -1);
		assert.equal(compareIDBKeys(new Date(1000), 'a'), -1);
		assert.equal(compareIDBKeys('z', new Uint8Array([0])), -1);
		assert.equal(compareIDBKeys(new Uint8Array([255]), [1]), -1);
		assert.equal(compareIDBKeys([1, 'a'], [1, 'b']), -1);
		assert.equal(compareIDBKeys([1, 'a'], [1, 'a']), 0);

		const only = VirtualIDBKeyRange.only(42);
		assert.equal(only.lower, 42);
		assert.equal(only.upper, 42);
		assert.equal(only.lowerOpen, false);
		assert.equal(only.upperOpen, false);
		assert.equal(only.includes(42), true);
		assert.equal(only.includes(41), false);

		const lb = VirtualIDBKeyRange.lowerBound(10, true);
		assert.equal(lb.includes(10), false);
		assert.equal(lb.includes(11), true);

		const ub = VirtualIDBKeyRange.upperBound(20, false);
		assert.equal(ub.includes(20), true);
		assert.equal(ub.includes(21), false);

		const bound = VirtualIDBKeyRange.bound(5, 10, false, true);
		assert.equal(bound.includes(5), true);
		assert.equal(bound.includes(9), true);
		assert.equal(bound.includes(10), false);

		assert.throws(() => VirtualIDBKeyRange.bound(10, 5), { name: 'DataError' });
		assert.throws(() => VirtualIDBKeyRange.bound(5, 5, true, false), {
			name: 'DataError',
		});
		assert.throws(() => compareIDBKeys(NaN, 1), { name: 'DataError' });
	});

	test('upgrade, object stores, indexes, multiEntry, unique constraints, and cursors', async () => {
		const idb = new mod.VirtualIDBFactory('https://app.example');

		const openReq = idb.open('notes-db', 1);
		let upgradeOldVersion = -1;
		let upgradeNewVersion = -1;
		openReq.onupgradeneeded = (ev) => {
			upgradeOldVersion = ev.oldVersion;
			upgradeNewVersion = ev.newVersion;
			const db = openReq.result;
			const store = db.createObjectStore('notes', {
				keyPath: 'id',
				autoIncrement: true,
			});
			store.createIndex('by_slug', 'slug', { unique: true });
			store.createIndex('by_tag', 'tags', { multiEntry: true });
		};

		const db = await reqToPromise(openReq);
		assert.equal(upgradeOldVersion, 0);
		assert.equal(upgradeNewVersion, 1);
		assert.equal(db.name, 'notes-db');
		assert.equal(db.version, 1);
		assert.equal(db.objectStoreNames.contains('notes'), true);

		// Write records in a readwrite transaction.
		const writeTx = db.transaction('notes', 'readwrite');
		const store = writeTx.objectStore('notes');
		const k1 = await reqToPromise(
			store.add({ slug: 'first', title: 'Alpha', tags: ['js', 'web'] }),
		);
		const k2 = await reqToPromise(
			store.add({ slug: 'second', title: 'Beta', tags: ['web', 'idb'] }),
		);
		const k3 = await reqToPromise(
			store.put({ slug: 'third', title: 'Gamma', tags: ['rust'] }),
		);
		await txToPromise(writeTx);
		assert.deepEqual([k1, k2, k3], [1, 2, 3]);

		// Verify reads, index lookups, keyRange queries, and multiEntry index.
		const readTx = db.transaction('notes', 'readonly');
		const rStore = readTx.objectStore('notes');
		assert.equal(await reqToPromise(rStore.count()), 3);
		const rec2 = await reqToPromise(rStore.get(2));
		assert.equal(rec2.title, 'Beta');
		assert.deepEqual(
			await reqToPromise(rStore.getAllKeys(mod.VirtualIDBKeyRange.bound(1, 2))),
			[1, 2],
		);

		const slugIdx = rStore.index('by_slug');
		assert.equal((await reqToPromise(slugIdx.get('second'))).id, 2);
		assert.equal(await reqToPromise(slugIdx.getKey('third')), 3);

		const tagIdx = rStore.index('by_tag');
		const webNotes = await reqToPromise(tagIdx.getAll('web'));
		assert.equal(webNotes.length, 2);
		assert.deepEqual(await reqToPromise(tagIdx.getAllKeys('web')), [1, 2]);
		assert.equal(await reqToPromise(tagIdx.count('web')), 2);

		// Iterate in reverse using openCursor.
		const cursorTitles = [];
		await new Promise((resolveCursor, rejectCursor) => {
			const cursorReq = rStore.openCursor(undefined, 'prev');
			cursorReq.onsuccess = () => {
				const cursor = cursorReq.result;
				if (!cursor) {
					resolveCursor();
					return;
				}
				cursorTitles.push(cursor.value.title);
				cursor.continue();
			};
			cursorReq.onerror = () => rejectCursor(cursorReq.error);
		});
		assert.deepEqual(cursorTitles, ['Gamma', 'Beta', 'Alpha']);
		await txToPromise(readTx);

		// Enforce unique index constraint.
		const dupTx = db.transaction('notes', 'readwrite');
		const dupStore = dupTx.objectStore('notes');
		const dupReq = dupStore.add({
			slug: 'first',
			title: 'Duplicate',
			tags: [],
		});
		await assert.rejects(() => reqToPromise(dupReq), {
			name: 'ConstraintError',
		});

		// Verify readonly write throws ReadOnlyError synchronously.
		const roTx = db.transaction('notes', 'readonly');
		assert.throws(() => roTx.objectStore('notes').delete(1), {
			name: 'ReadOnlyError',
		});

		// Verify abort() rolls back mutations.
		const abortTx = db.transaction('notes', 'readwrite');
		const abortStore = abortTx.objectStore('notes');
		await reqToPromise(
			abortStore.put({ id: 99, slug: 'temp', title: 'Rollback', tags: [] }),
		);
		abortTx.abort();
		await assert.rejects(() => txToPromise(abortTx));

		const checkTx = db.transaction('notes', 'readonly');
		assert.equal(
			await reqToPromise(checkTx.objectStore('notes').get(99)),
			undefined,
		);
		await txToPromise(checkTx);

		// Verify databases() and deleteDatabase().
		const dbs = await idb.databases();
		assert.deepEqual(dbs, [{ name: 'notes-db', version: 1 }]);

		let versionChangeSeen = false;
		db.onversionchange = () => {
			versionChangeSeen = true;
			db.close();
		};
		await reqToPromise(idb.deleteDatabase('notes-db'));
		assert.equal(versionChangeSeen, true);
		assert.deepEqual(await idb.databases(), []);
	});

	test('strictly partitions IndexedDB by virtual origin', async () => {
		const registry = new mod.IDBOriginRegistry();
		const idbA = new mod.VirtualIDBFactory('https://a.example', registry);
		const idbASame = new mod.VirtualIDBFactory(
			'https://a.example:443',
			registry,
		);
		const idbB = new mod.VirtualIDBFactory('https://b.example', registry);

		const openA = idbA.open('shared-name', 1);
		openA.onupgradeneeded = () => {
			openA.result.createObjectStore('kv');
		};
		const dbA = await reqToPromise(openA);
		const txA = dbA.transaction('kv', 'readwrite');
		await reqToPromise(txA.objectStore('kv').put('secret-a', 'token'));
		await txToPromise(txA);

		// Same origin shares the database.
		const dbASame = await reqToPromise(idbASame.open('shared-name', 1));
		const txSame = dbASame.transaction('kv', 'readonly');
		assert.equal(
			await reqToPromise(txSame.objectStore('kv').get('token')),
			'secret-a',
		);
		await txToPromise(txSame);

		// Different origin sees no database and cannot read origin A's data.
		assert.deepEqual(await idbB.databases(), []);
		const openB = idbB.open('shared-name', 1);
		openB.onupgradeneeded = () => {
			openB.result.createObjectStore('kv');
		};
		const dbB = await reqToPromise(openB);
		const txB = dbB.transaction('kv', 'readonly');
		assert.equal(
			await reqToPromise(txB.objectStore('kv').get('token')),
			undefined,
		);
		await txToPromise(txB);

		dbA.close();
		dbASame.close();
		dbB.close();
	});
});

describe('CacheStorage & Cache (origin-partitioned)', () => {
	test('supports open, put, match, matchAll, ignoreSearch, Vary, addAll, delete, and origin isolation', async () => {
		const registry = new mod.CacheOriginRegistry();
		const fakeFetch = async (req) => {
			const url = typeof req === 'string' ? req : req.url;
			if (url.endsWith('/missing')) {
				return new Response('nope', { status: 404 });
			}
			return new Response(`body:${url}`, {
				status: 200,
				headers: { 'content-type': 'text/plain' },
			});
		};

		const cachesA = new mod.VirtualCacheStorage('https://site-a.example', {
			registry,
			fetch: fakeFetch,
		});
		const cachesB = new mod.VirtualCacheStorage('https://site-b.example', {
			registry,
			fetch: fakeFetch,
		});

		assert.equal(await cachesA.has('v1'), false);
		const cache = await cachesA.open('v1');
		assert.equal(await cachesA.has('v1'), true);
		assert.deepEqual(await cachesA.keys(), ['v1']);

		await cache.put(
			'https://site-a.example/api?v=1',
			new Response('hello-v1', { headers: { vary: 'accept-language' } }),
		);
		const hit = await cache.match('https://site-a.example/api?v=1');
		assert.equal(await hit.text(), 'hello-v1');

		const ignoreSearchHit = await cache.match(
			'https://site-a.example/api?v=2',
			{
				ignoreSearch: true,
			},
		);
		assert.equal(await ignoreSearchHit.text(), 'hello-v1');

		// Vary header mismatch should miss unless ignoreVary is set.
		const varyMiss = await cache.match(
			new Request('https://site-a.example/api?v=1', {
				headers: { 'accept-language': 'fr' },
			}),
		);
		assert.equal(varyMiss, undefined);
		const varyIgnored = await cache.match(
			new Request('https://site-a.example/api?v=1', {
				headers: { 'accept-language': 'fr' },
			}),
			{ ignoreVary: true },
		);
		assert.equal(await varyIgnored.text(), 'hello-v1');

		// add & addAll via fetch hook.
		await cache.addAll(['/a.txt', '/b.txt']);
		assert.equal((await cache.keys()).length, 3);
		const topMatch = await cachesA.match('/a.txt');
		assert.equal(await topMatch.text(), 'body:https://site-a.example/a.txt');

		await assert.rejects(() => cache.add('/missing'), TypeError);

		// Strict origin isolation.
		assert.equal(await cachesB.has('v1'), false);
		assert.equal(
			await cachesB.match('https://site-a.example/api?v=1'),
			undefined,
		);

		assert.equal(await cache.delete('/a.txt'), true);
		assert.equal(await cache.delete('/a.txt'), false);
		assert.equal(await cachesA.delete('v1'), true);
		assert.deepEqual(await cachesA.keys(), []);
	});
});

describe('CookieStore (backed by VirtualCookieJar)', () => {
	test('sets, gets, deletes cookies, fires change events, and hides HttpOnly cookies', async () => {
		const { VirtualCookieStore } = mod;
		const store = new VirtualCookieStore('https://cookies.example/app/page');

		const events = [];
		store.onchange = (ev) => {
			events.push({
				changed: ev.changed.map((c) => `${c.name}=${c.value}`),
				deleted: ev.deleted.map((c) => c.name),
			});
		};

		await store.set('theme', 'dark');
		await store.set({
			name: 'session',
			value: 'abc123',
			path: '/app',
			sameSite: 'strict',
		});

		const theme = await store.get('theme');
		assert.equal(theme.value, 'dark');
		assert.equal(theme.secure, true);

		const all = await store.getAll();
		assert.equal(all.length, 2);

		await store.delete('theme');
		assert.equal(await store.get('theme'), null);

		assert.deepEqual(events, [
			{ changed: ['theme=dark'], deleted: [] },
			{ changed: ['session=abc123'], deleted: [] },
			{ changed: [], deleted: ['theme'] },
		]);

		// Cross-origin URL query throws TypeError.
		await assert.rejects(
			() => store.get({ name: 'session', url: 'https://other.example/' }),
			TypeError,
		);
	});
});

describe('Permissions & PermissionStatus', () => {
	test('queries permission states and emits onchange on live updates', async () => {
		const perms = new mod.VirtualPermissions('https://perms.example', {
			initialStates: { geolocation: 'granted', camera: 'denied' },
		});

		const geo = await perms.query({ name: 'geolocation' });
		const cam = await perms.query({ name: 'camera' });
		const notif = await perms.query({ name: 'notifications' });

		assert.equal(geo.state, 'granted');
		assert.equal(cam.state, 'denied');
		assert.equal(notif.state, 'prompt');

		let changes = 0;
		notif.onchange = () => {
			changes += 1;
		};
		perms.setPermission('notifications', 'granted');
		assert.equal(notif.state, 'granted');
		assert.equal(changes, 1);

		// Setting same state does not emit duplicate change event.
		perms.setPermission('notifications', 'granted');
		assert.equal(changes, 1);
	});
});

describe('LockManager (exclusive/shared FIFO queuing and origin isolation)', () => {
	test('serializes exclusive locks, allows concurrent shared locks, and supports ifAvailable/abort/query', async () => {
		const registry = new mod.LockOriginRegistry();
		const locksA = new mod.VirtualLockManager('https://locks-a.example', {
			registry,
			clientId: 'client-a',
		});
		const locksB = new mod.VirtualLockManager('https://locks-b.example', {
			registry,
			clientId: 'client-b',
		});

		const timeline = [];
		let releaseFirst;
		const firstHeld = new Promise((r) => {
			releaseFirst = r;
		});

		const p1 = locksA.request('res', async (lock) => {
			assert.equal(lock.name, 'res');
			assert.equal(lock.mode, 'exclusive');
			timeline.push('ex1-start');
			await firstHeld;
			timeline.push('ex1-end');
			return 'r1';
		});

		// While ex1 is held, ifAvailable returns null immediately.
		const availResult = await locksA.request(
			'res',
			{ ifAvailable: true },
			(lock) => lock,
		);
		assert.equal(availResult, null);

		// Different origin is completely independent and acquires 'res' immediately.
		const otherOriginVal = await locksB.request('res', (lock) => {
			assert.equal(lock.name, 'res');
			return 'origin-b-ok';
		});
		assert.equal(otherOriginVal, 'origin-b-ok');

		// Queue two shared locks followed by another exclusive lock.
		let releaseShared1;
		let releaseShared2;
		const s1Wait = new Promise((r) => {
			releaseShared1 = r;
		});
		const s2Wait = new Promise((r) => {
			releaseShared2 = r;
		});

		const pShared1 = locksA.request('res', { mode: 'shared' }, async () => {
			timeline.push('s1-start');
			await s1Wait;
			timeline.push('s1-end');
		});
		const pShared2 = locksA.request('res', { mode: 'shared' }, async () => {
			timeline.push('s2-start');
			await s2Wait;
			timeline.push('s2-end');
		});

		// Queue an aborted pending request.
		const ac = new AbortController();
		const pAborted = locksA.request('res', { signal: ac.signal }, () => 'nope');

		const pEx2 = locksA.request('res', async () => {
			timeline.push('ex2-run');
			return 'r2';
		});

		const snap = await locksA.query();
		assert.equal(snap.held.length, 1);
		assert.equal(snap.pending.length, 4);

		ac.abort(new Error('cancelled'));
		await assert.rejects(() => pAborted, /cancelled/);

		// Release ex1 -> both shared locks run concurrently, ex2 still waits.
		releaseFirst();
		assert.equal(await p1, 'r1');
		await new Promise((r) => setTimeout(r, 10));
		assert.deepEqual(timeline, [
			'ex1-start',
			'ex1-end',
			's1-start',
			's2-start',
		]);

		releaseShared1();
		releaseShared2();
		await Promise.all([pShared1, pShared2]);
		assert.equal(await pEx2, 'r2');
		assert.equal(timeline[timeline.length - 1], 'ex2-run');
	});
});

describe('Navigation API & NavigationHistoryEntry', () => {
	test('manages history stack, state cloning, dispose events, interceptors, and traversal', async () => {
		const nav = new mod.VirtualNavigation('https://nav.example/home');
		assert.equal(nav.entries().length, 1);
		assert.equal(nav.currentEntry.url, 'https://nav.example/home');
		assert.equal(nav.canGoBack, false);
		assert.equal(nav.canGoForward, false);

		const stateObj = { step: 1 };
		const r1 = nav.navigate('/page-1', { state: stateObj });
		const entry1 = await r1.finished;
		stateObj.step = 999; // Mutating original must not mutate stored state.
		assert.equal(entry1.getState().step, 1);
		assert.equal(nav.canGoBack, true);
		assert.equal(nav.canGoForward, false);

		const entry2 = await nav.navigate('/page-2', { state: { step: 2 } })
			.finished;
		assert.equal(nav.entries().length, 3);
		assert.equal(nav.currentEntry.index, 2);

		let disposed = false;
		entry2.ondispose = () => {
			disposed = true;
		};

		// Go back to /page-1, then push /page-3 -> /page-2 is disposed.
		await nav.back().finished;
		assert.equal(nav.currentEntry.url, 'https://nav.example/page-1');
		assert.equal(nav.canGoForward, true);

		await nav.navigate('/page-3').finished;
		assert.equal(disposed, true);
		assert.equal(nav.entries().length, 3);
		assert.equal(nav.canGoForward, false);

		// Replace current entry keeps key and length.
		const prevKey = nav.currentEntry.key;
		await nav.navigate('/page-3-replaced', { history: 'replace' }).finished;
		assert.equal(nav.currentEntry.key, prevKey);
		assert.equal(nav.entries().length, 3);

		// Traverse to first entry by key, then forward, then reload with new state.
		const homeKey = nav.entries()[0].key;
		await nav.traverseTo(homeKey).finished;
		assert.equal(nav.currentEntry.url, 'https://nav.example/home');
		await nav.forward().finished;
		assert.equal(nav.currentEntry.url, 'https://nav.example/page-1');

		await nav.reload({ state: { reloaded: true } }).finished;
		assert.deepEqual(nav.currentEntry.getState(), { reloaded: true });

		// Cross-origin navigation rejects with SecurityError.
		await assert.rejects(() => nav.navigate('https://evil.example/').finished, {
			name: 'SecurityError',
		});
	});
});

describe('Worker & SharedWorker isolation', () => {
	test('VirtualWorker runs in an isolated StompRealm, exchanges messages, and terminates cleanly', async () => {
		const worker = new mod.VirtualWorker('https://worker.example/calc.js', {
			origin: 'https://worker.example',
			name: 'calc-worker',
			scriptSource: `
				globalThis.__worker_secret__ = 'isolated';
				self.onmessage = (ev) => {
					self.postMessage({
						echo: ev.data.value * 2,
						workerName: self.name,
						secret: globalThis.__worker_secret__,
					});
				};
			`,
		});

		const reply = await new Promise((resolveMsg, rejectMsg) => {
			worker.onmessage = (ev) => resolveMsg(ev.data);
			worker.onerror = (ev) => rejectMsg(new Error(ev.message));
			worker.postMessage({ value: 21 });
		});

		assert.deepEqual(reply, {
			echo: 42,
			workerName: 'calc-worker',
			secret: 'isolated',
		});
		// Worker global did not leak to host.
		assert.equal('__worker_secret__' in globalThis, false);

		// After terminate(), further messages produce no reply.
		worker.terminate();
		assert.equal(worker.terminated, true);
		let extraReceived = false;
		worker.onmessage = () => {
			extraReceived = true;
		};
		worker.postMessage({ value: 99 });
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(extraReceived, false);

		// Cross-origin worker script throws SecurityError.
		assert.throws(
			() =>
				new mod.VirtualWorker('https://other.example/w.js', {
					origin: 'https://worker.example',
					scriptSource: '',
				}),
			{ name: 'SecurityError' },
		);
	});

	test('VirtualSharedWorker shares state within same origin and isolates across origins', async () => {
		const registry = new mod.SharedWorkerRegistry();
		const source = `
			let counter = 0;
			self.onconnect = (ev) => {
				const port = ev.ports[0];
				port.onmessage = (msgEv) => {
					counter += msgEv.data.inc;
					port.postMessage({ count: counter });
				};
			};
		`;

		try {
			const sw1 = new mod.VirtualSharedWorker('https://sw.example/hub.js', {
				origin: 'https://sw.example',
				name: 'hub',
				registry,
				scriptSource: source,
			});
			const sw2 = new mod.VirtualSharedWorker('https://sw.example/hub.js', {
				origin: 'https://sw.example',
				name: 'hub',
				registry,
				scriptSource: source,
			});
			const swOtherOrigin = new mod.VirtualSharedWorker(
				'https://other.example/hub.js',
				{
					origin: 'https://other.example',
					name: 'hub',
					registry,
					scriptSource: source,
				},
			);

			const sendAndRecv = (port, payload) =>
				new Promise((resolveMsg) => {
					port.onmessage = (ev) => resolveMsg(ev.data);
					port.postMessage(payload);
				});

			assert.deepEqual(await sendAndRecv(sw1.port, { inc: 3 }), { count: 3 });
			assert.deepEqual(await sendAndRecv(sw2.port, { inc: 4 }), { count: 7 });
			assert.deepEqual(await sendAndRecv(swOtherOrigin.port, { inc: 10 }), {
				count: 10,
			});
		} finally {
			registry.terminateAll();
		}
	});

	test('VirtualIDBTransaction commit rejects new requests and VirtualIDBFactory waits for close on upgrade/delete', async () => {
		const registry = new mod.IDBOriginRegistry();
		const idb = new mod.VirtualIDBFactory('https://idb-wait.example', registry);

		const open1 = idb.open('waitdb', 1);
		let resultDuringUpgrade = null;
		open1.onupgradeneeded = (ev) => {
			const db = ev.target.result;
			db.createObjectStore('items', { keyPath: 'id' });
			const putReq = open1.transaction
				.objectStore('items')
				.put({ id: 1, v: 'a' });
			putReq.onsuccess = () => {
				resultDuringUpgrade = open1.result;
			};
		};
		const db1 = await reqToPromise(open1);
		assert.equal(resultDuringUpgrade, db1);

		const tx = db1.transaction('items', 'readwrite');
		const pReq = tx.objectStore('items').put({ id: 2, v: 'b' });
		const done = txToPromise(tx);
		tx.commit();
		assert.throws(
			() => tx.objectStore('items'),
			(err) => err.name === 'InvalidStateError',
		);
		await reqToPromise(pReq);
		await done;

		let versionChangeFired = false;
		let blockedFired = false;
		let upgraded = false;
		db1.onversionchange = () => {
			versionChangeFired = true;
		};
		const open2 = idb.open('waitdb', 2);
		open2.onblocked = () => {
			blockedFired = true;
		};
		open2.onupgradeneeded = () => {
			upgraded = true;
		};
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(versionChangeFired, true);
		assert.equal(blockedFired, true);
		assert.equal(upgraded, false);
		db1.close();
		const db2 = await reqToPromise(open2);
		assert.equal(upgraded, true);
		assert.equal(db2.version, 2);

		let delBlocked = false;
		let delDone = false;
		db2.onversionchange = () => {};
		const delReq = idb.deleteDatabase('waitdb');
		delReq.onblocked = () => {
			delBlocked = true;
		};
		const delPromise = reqToPromise(delReq).then(() => {
			delDone = true;
		});
		await new Promise((r) => setTimeout(r, 15));
		assert.equal(delBlocked, true);
		assert.equal(delDone, false);
		db2.close();
		await delPromise;
		assert.equal(delDone, true);
		assert.deepEqual(await idb.databases(), []);
	});

	test('VirtualWorker and VirtualSharedWorker pass structured/binary/cyclic messages and handle connect listeners, queueing, blob URLs, close cleanup, and failed load eviction', async () => {
		const blobUrl = 'blob:https://w.example/test-shared-worker';
		const blobMap = new Map([
			[
				blobUrl,
				new Blob(
					[
						`
						self.addEventListener('connect', (ev) => {
							const port = ev.ports[0];
							const handler = (me) => {
								if (me.data && me.data.cmd === 'close') {
									port.postMessage({ closed: true });
									port.close();
									return;
								}
								if (me.data && me.data.cmd === 'meta') {
									port.postMessage({
										ua: navigator.userAgent,
										hasCrypto: typeof crypto.getRandomValues === 'function',
										hasPerf: typeof performance.now === 'function',
										b64: btoa('ok'),
										raw: atob('b2s='),
									});
									return;
								}
								port.postMessage(me.data);
							};
							port.addEventListener('message', handler);
							const ignored = () => { throw new Error('should be removed'); };
							port.addEventListener('message', ignored);
							port.removeEventListener('message', ignored);
							port.start();
						});
						`,
					],
					{ type: 'application/javascript' },
				),
			],
		]);
		const registry = new mod.SharedWorkerRegistry();
		try {
			const sw = new mod.VirtualSharedWorker(blobUrl, {
				origin: 'https://w.example',
				registry,
				resolveBlobUrl: (u) => blobMap.get(u),
				navigatorSnapshot: { userAgent: 'StompTestUA/1.0' },
			});
			// Revoke immediately after construction to verify synchronous pinning.
			blobMap.delete(blobUrl);

			const meta = await new Promise((resolveMsg) => {
				sw.port.onmessage = (ev) => resolveMsg(ev.data);
				sw.port.postMessage({ cmd: 'meta' });
			});
			assert.equal(meta.ua, 'StompTestUA/1.0');
			assert.equal(meta.hasCrypto, true);
			assert.equal(meta.hasPerf, true);
			assert.equal(meta.b64, 'b2s=');
			assert.equal(meta.raw, 'ok');

			const payload = {
				undef: undefined,
				big: 9007199254740993n,
				bytes: new Uint8Array([1, 2, 3, 255]),
				buf: new Uint8Array([9, 8, 7]).buffer,
				date: new Date(1700000000000),
				map: new Map([['k', 42]]),
				set: new Set(['a', 'b']),
			};
			payload.self = payload;

			const echoed = await new Promise((resolveMsg) => {
				sw.port.onmessage = (ev) => resolveMsg(ev.data);
				sw.port.postMessage(payload);
			});
			assert.equal(echoed.undef, undefined);
			assert.equal('undef' in echoed, true);
			assert.equal(echoed.big, 9007199254740993n);
			assert.deepEqual(Array.from(echoed.bytes), [1, 2, 3, 255]);
			assert.deepEqual(Array.from(new Uint8Array(echoed.buf)), [9, 8, 7]);
			assert.equal(echoed.date.getTime(), 1700000000000);
			assert.equal(echoed.map.get('k'), 42);
			assert.equal(echoed.set.has('b'), true);
			assert.equal(echoed.self, echoed);

			// Failed load evicts instance from registry so subsequent retry succeeds.
			let attempts = 0;
			const failUrl = 'https://w.example/flaky.js';
			const swFail = new mod.VirtualSharedWorker(failUrl, {
				origin: 'https://w.example',
				registry,
				scriptLoader: async () => {
					attempts++;
					if (attempts === 1) throw new Error('boom');
					return 'self.onconnect = (e) => { const p = e.ports[0]; p.onmessage = () => p.postMessage("recovered"); };';
				},
			});
			await new Promise((res) => {
				swFail.onerror = () => res();
			});
			assert.equal(
				registry.get(registry.getKey('https://w.example', failUrl, '')),
				undefined,
			);
			const swRetry = new mod.VirtualSharedWorker(failUrl, {
				origin: 'https://w.example',
				registry,
				scriptLoader: async () => {
					attempts++;
					return 'self.onconnect = (e) => { const p = e.ports[0]; p.onmessage = () => p.postMessage("recovered"); };';
				},
			});
			const retryRes = await new Promise((resolveMsg) => {
				swRetry.port.onmessage = (ev) => resolveMsg(ev.data);
				swRetry.port.postMessage('ping');
			});
			assert.equal(retryRes, 'recovered');
		} finally {
			registry.terminateAll();
		}
	});

	test('VirtualWorker supports classic dynamic import(), ESM modules, import.meta.url, importScripts dynamic import, and module workers', async () => {
		const modules = new Map([
			[
				'https://krunk.io/vendor/rt/tw.js',
				`
				const fakeObj = { import(x) { return 'obj:' + x; } };
				class Helper { import(x) { return 'cls:' + x; } }
				const strCheck = "import('https://krunk.io/never.mjs')";
				const reCheck = /import\\('never'\\)/.test("import('never')");
				self.addEventListener('message', async (ev) => {
					if (ev.data && ev.data.cmd === 'boot') {
						const hw = await import("https://krunk.io/vendor/rt/hw.mjs");
						const helperVal = new Helper().import('ok');
						self.postMessage({
							ok: true,
							answer: hw.compute(21),
							def: hw.default(),
							metaUrl: hw.metaUrl,
							reexported: hw.fromSub(5),
							starExport: hw.starVal,
							clsCheck: helperVal,
							objCheck: fakeObj.import('ok'),
							strCheck,
							reCheck,
						});
					} else if (ev.data && ev.data.cmd === 'fromChunk') {
						importScripts('./chunk.js');
						const lazy = await self.loadLazy();
						self.postMessage({ lazy: lazy.value });
					}
				});
				`,
			],
			[
				'https://krunk.io/vendor/rt/hw.mjs',
				`
				import subDef, { double, starVal } from './sub.mjs';
				export * from './star.mjs';
				export { double as fromSub } from './sub.mjs';
				export const metaUrl = import.meta.url;
				export function compute(n) { return double(n) + subDef; }
				export default function getTag() { return 'hw-default'; }
				`,
			],
			[
				'https://krunk.io/vendor/rt/sub.mjs',
				`
				export default 0;
				export const double = (n) => n * 2;
				export const starVal = 7;
				`,
			],
			[
				'https://krunk.io/vendor/rt/star.mjs',
				`
				export const starVal = 'from-star';
				`,
			],
			[
				'https://krunk.io/vendor/rt/chunk.js',
				`
				self.loadLazy = () => import('./lazy.mjs');
				`,
			],
			[
				'https://krunk.io/vendor/rt/lazy.mjs',
				`
				export const value = 'lazy-loaded';
				`,
			],
			[
				'https://krunk.io/vendor/rt/mod-entry.mjs',
				`
				import { double } from './sub.mjs';
				self.onmessage = (ev) => {
					self.postMessage({ doubled: double(ev.data), url: import.meta.url });
				};
				`,
			],
		]);

		const worker = new mod.VirtualWorker('https://krunk.io/vendor/rt/tw.js', {
			origin: 'https://krunk.io',
			scriptLoader: async (url) => {
				const src = modules.get(url);
				if (src === undefined) throw new Error(`404: ${url}`);
				return src;
			},
			syncScriptLoader: (url) => {
				const src = modules.get(url);
				if (src === undefined) throw new Error(`404: ${url}`);
				return src;
			},
		});
		try {
			const bootRes = await new Promise((resolveMsg, rejectMsg) => {
				worker.addEventListener('error', (ev) =>
					rejectMsg(new Error(ev.message)),
				);
				worker.addEventListener('message', (ev) => resolveMsg(ev.data), {
					once: true,
				});
				worker.postMessage({ cmd: 'boot' });
			});
			assert.deepEqual(bootRes, {
				ok: true,
				answer: 42,
				def: 'hw-default',
				metaUrl: 'https://krunk.io/vendor/rt/hw.mjs',
				reexported: 10,
				starExport: 'from-star',
				clsCheck: 'cls:ok',
				objCheck: 'obj:ok',
				strCheck: "import('https://krunk.io/never.mjs')",
				reCheck: true,
			});

			const chunkRes = await new Promise((resolveMsg, rejectMsg) => {
				worker.addEventListener('error', (ev) =>
					rejectMsg(new Error(ev.message)),
				);
				worker.addEventListener('message', (ev) => resolveMsg(ev.data), {
					once: true,
				});
				worker.postMessage({ cmd: 'fromChunk' });
			});
			assert.deepEqual(chunkRes, { lazy: 'lazy-loaded' });
		} finally {
			worker.terminate();
		}

		// Also verify type: 'module' entry worker.
		const modWorker = new mod.VirtualWorker(
			'https://krunk.io/vendor/rt/mod-entry.mjs',
			{
				origin: 'https://krunk.io',
				type: 'module',
				scriptLoader: async (url) => {
					const src = modules.get(url);
					if (src === undefined) throw new Error(`404: ${url}`);
					return src;
				},
			},
		);
		try {
			const res = await new Promise((resolveMsg, rejectMsg) => {
				modWorker.onerror = (ev) => rejectMsg(new Error(ev.message));
				modWorker.onmessage = (ev) => resolveMsg(ev.data);
				modWorker.postMessage(15);
			});
			assert.deepEqual(res, {
				doubled: 30,
				url: 'https://krunk.io/vendor/rt/mod-entry.mjs',
			});
		} finally {
			modWorker.terminate();
		}
	});

	test('VirtualWorker bridges transferred VirtualMessagePorts bidirectionally (host->worker, worker->host, early queue, nested transfer)', async () => {
		const worker = new mod.VirtualWorker('https://krunk.io/vendor/rt/tw.js', {
			origin: 'https://krunk.io',
			scriptSource: `
				self.addEventListener('message', (ev) => {
					if (ev.data && ev.data.cmd === 'serve') {
						const port = ev.ports[0];
						const sameRef = port === ev.data.port;
						const isPort = port instanceof self.MessagePort;
						port.onmessage = (pe) => {
							if (pe.data && pe.data.cmd === 'nested') {
								const child = pe.ports[0];
								child.onmessage = (ce) => {
									child.postMessage({ echo: ce.data, via: 'nested' });
								};
								port.postMessage({ nestedReady: true });
								return;
							}
							port.postMessage({
								reply: pe.data,
								sameRef,
								isPort,
							});
						};
					} else if (ev.data && ev.data.cmd === 'createChannel') {
						const ch = new self.MessageChannel();
						ch.port1.onmessage = (ce) => {
							ch.port1.postMessage({ fromWorkerPort: ce.data * 3 });
						};
						self.postMessage({ created: true, port: ch.port2 }, [ch.port2]);
					}
				});
			`,
		});
		try {
			// Host -> Worker transfer with early queued message on port1 before worker loads.
			const mc = mod.createVirtualMessageChannel();
			mc.port1.postMessage('early-hello');
			worker.postMessage({ cmd: 'serve', port: mc.port2 }, [mc.port2]);

			const firstReply = await new Promise((resolveMsg, rejectMsg) => {
				worker.addEventListener('error', (ev) =>
					rejectMsg(new Error(ev.message)),
				);
				mc.port1.onmessage = (ev) => resolveMsg(ev.data);
			});
			assert.deepEqual(firstReply, {
				reply: 'early-hello',
				sameRef: true,
				isPort: true,
			});

			// Subsequent message over the live bridged port.
			const secondReply = await new Promise((resolveMsg) => {
				mc.port1.onmessage = (ev) => resolveMsg(ev.data);
				mc.port1.postMessage({ ping: 99, bytes: new Uint8Array([4, 5, 6]) });
			});
			assert.equal(secondReply.reply.ping, 99);
			assert.deepEqual(Array.from(secondReply.reply.bytes), [4, 5, 6]);

			// Nested MessagePort transfer over the already-bridged port.
			const nested = mod.createVirtualMessageChannel();
			const nestedReady = new Promise((resolveMsg) => {
				mc.port1.onmessage = (ev) => resolveMsg(ev.data);
			});
			mc.port1.postMessage({ cmd: 'nested' }, [nested.port2]);
			assert.deepEqual(await nestedReady, { nestedReady: true });

			const nestedEcho = await new Promise((resolveMsg) => {
				nested.port1.onmessage = (ev) => resolveMsg(ev.data);
				nested.port1.postMessage('deep-ping');
			});
			assert.deepEqual(nestedEcho, { echo: 'deep-ping', via: 'nested' });

			// Worker -> Host MessagePort transfer.
			const createdEv = await new Promise((resolveMsg) => {
				worker.addEventListener('message', (ev) => resolveMsg(ev), {
					once: true,
				});
				worker.postMessage({ cmd: 'createChannel' });
			});
			assert.equal(createdEv.data.created, true);
			assert.equal(createdEv.ports.length, 1);
			assert.equal(createdEv.ports[0], createdEv.data.port);
			assert.equal(createdEv.ports[0] instanceof mod.VirtualMessagePort, true);

			const workerPortReply = await new Promise((resolveMsg) => {
				createdEv.ports[0].onmessage = (ev) => resolveMsg(ev.data);
				createdEv.ports[0].postMessage(7);
			});
			assert.deepEqual(workerPortReply, { fromWorkerPort: 21 });
		} finally {
			worker.terminate();
		}
	});

	test('VirtualIDBCursor.advance enforces unsigned long coercion and truncation', async () => {
		const registry = new mod.IDBOriginRegistry();
		const idb = new mod.VirtualIDBFactory('https://idb-adv.example', registry);
		const openReq = idb.open('advdb', 1);
		openReq.onupgradeneeded = (ev) => {
			ev.target.result.createObjectStore('s');
		};
		const db = await reqToPromise(openReq);
		const wtx = db.transaction('s', 'readwrite');
		const ws = wtx.objectStore('s');
		ws.put('a', 1);
		ws.put('b', 2);
		ws.put('c', 3);
		await txToPromise(wtx);

		const rtx = db.transaction('s', 'readonly');
		const curReq = rtx.objectStore('s').openCursor();
		const seen = [];
		let step = 0;
		await new Promise((resolve, reject) => {
			curReq.onerror = () => reject(curReq.error);
			curReq.onsuccess = () => {
				const cursor = curReq.result;
				if (!cursor) {
					resolve();
					return;
				}
				seen.push(cursor.value);
				if (step === 0) {
					for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
						assert.throws(() => cursor.advance(bad), TypeError);
					}
					cursor.advance(1.9);
				} else if (step === 1) {
					cursor.advance('1');
				} else {
					cursor.continue();
				}
				step++;
			};
		});
		assert.deepEqual(seen, ['a', 'b', 'c']);

		const qtx = db.transaction('s', 'readonly');
		const qs = qtx.objectStore('s');
		for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
			assert.throws(() => qs.getAll(undefined, bad), TypeError);
			assert.throws(() => qs.getAllKeys(undefined, bad), TypeError);
			assert.throws(() => qs.getAllRecords({ count: bad }), TypeError);
		}
		assert.deepEqual(await reqToPromise(qs.getAll(undefined, 2.9)), ['a', 'b']);
		assert.deepEqual(await reqToPromise(qs.getAllKeys(undefined, '2')), [1, 2]);
		assert.deepEqual(
			(await reqToPromise(qs.getAllRecords({ count: 2.9 }))).map(
				(r) => r.value,
			),
			['a', 'b'],
		);
		assert.deepEqual(await reqToPromise(qs.getAll(undefined, 0)), [
			'a',
			'b',
			'c',
		]);
		assert.deepEqual(
			(await reqToPromise(qs.getAllRecords(null))).map((r) => r.value),
			['a', 'b', 'c'],
		);
		let modeCoercions = 0;
		const badMode = {
			toString() {
				modeCoercions++;
				return 'bogus';
			},
		};
		assert.throws(() => db.transaction('s', badMode), TypeError);
		assert.equal(modeCoercions, 1);
		db.close();
	});

	test('CookieStore, Permissions, and LockManager read and coerce options once', async () => {
		const store = new mod.VirtualCookieStore('https://single.example/');
		let nameReads = 0;
		let valueReads = 0;
		let sameSiteReads = 0;
		await store.set({
			get name() {
				nameReads += 1;
				return 'tok';
			},
			get value() {
				valueReads += 1;
				return 42;
			},
			get sameSite() {
				sameSiteReads += 1;
				return 'lax';
			},
		});
		assert.equal(nameReads, 1);
		assert.equal(valueReads, 1);
		assert.equal(sameSiteReads, 1);
		const got = await store.get('tok');
		assert.equal(got?.value, '42');
		let delReads = 0;
		await store.delete({
			get name() {
				delReads += 1;
				return 'tok';
			},
		});
		assert.equal(delReads, 1);

		const perms = new mod.VirtualPermissions('https://single.example/');
		let permReads = 0;
		const status = await perms.query({
			get name() {
				permReads += 1;
				return 'notifications';
			},
		});
		assert.equal(permReads, 1);
		assert.equal(status.name, 'notifications');

		const locks = new mod.VirtualLockManager('https://single.example/');
		let lockModeCoercions = 0;
		await assert.rejects(
			() =>
				locks.request(
					'res',
					{
						mode: {
							toString() {
								lockModeCoercions += 1;
								return 'bogus';
							},
						},
					},
					() => {},
				),
			TypeError,
		);
		assert.equal(lockModeCoercions, 1);

		const registry = new mod.IDBOriginRegistry();
		const idb = new mod.VirtualIDBFactory('https://kp.example', registry);
		let keyPathReads = 0;
		const openReq = idb.open('kpdb', 1);
		openReq.onupgradeneeded = (ev) => {
			const db = ev.target.result;
			const store = db.createObjectStore('items', {
				get keyPath() {
					keyPathReads += 1;
					return ['a', 2];
				},
			});
			assert.deepEqual(store.keyPath, ['a', '2']);
			const idx = store.createIndex('byPair', ['x', 3]);
			assert.deepEqual(idx.keyPath, ['x', '3']);
		};
		const kpDb = await reqToPromise(openReq);
		assert.equal(keyPathReads, 1);
		kpDb.close();
	});
});
