import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleCombined() {
	const entry = `
		export { serveJar, jarChanged } from './src/transport/jarServer.ts';
		export { JAR_STORE, PERMISSIONS_STORE } from './src/server/jarDB.ts';
	`;
	const result = await esbuild.build({
		stdin: { contents: entry, resolveDir: repoRoot, loader: 'ts' },
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

function makeFakeIDB({ jarStore, permStore, failFirstClosing = false }) {
	const data = new Map([
		[jarStore, new Map()],
		[permStore, new Map()],
	]);
	let opens = 0;
	let didFailClosing = false;

	const makeReq = (fn) => {
		const req = {
			onsuccess: null,
			onerror: null,
			result: undefined,
			error: undefined,
		};
		queueMicrotask(() => {
			try {
				req.result = fn();
				req.onsuccess?.();
			} catch (err) {
				req.error = err;
				req.onerror?.();
			}
		});
		return req;
	};

	const indexedDB = {
		open() {
			opens += 1;
			const db = {
				closed: false,
				objectStoreNames: { contains: () => true },
				close() {
					this.closed = true;
				},
				transaction(storeName) {
					const map = data.get(storeName);
					if (failFirstClosing && !didFailClosing && storeName === jarStore) {
						didFailClosing = true;
						const err = new Error('The database connection is closing.');
						err.name = 'InvalidStateError';
						throw err;
					}
					return {
						objectStore: () => ({
							put: (val, key) =>
								makeReq(() => {
									const k = key !== undefined ? key : val.id;
									map.set(k, val);
									return k;
								}),
							get: (key) => makeReq(() => map.get(key)),
							getAll: () => makeReq(() => [...map.values()]),
							getAllKeys: () => makeReq(() => [...map.keys()]),
							delete: (key) =>
								makeReq(() => {
									map.delete(key);
								}),
							clear: () =>
								makeReq(() => {
									map.clear();
								}),
						}),
					};
				},
			};
			const req = {
				onupgradeneeded: null,
				onsuccess: null,
				onerror: null,
				result: db,
			};
			queueMicrotask(() => req.onsuccess?.());
			return req;
		},
	};

	return { indexedDB, data, getOpens: () => opens };
}

function makeFakePort() {
	const listeners = new Map();
	const posted = [];
	return {
		posted,
		closed: false,
		started: false,
		addEventListener(type, cb) {
			listeners.set(type, [...(listeners.get(type) ?? []), cb]);
		},
		postMessage(msg) {
			posted.push(msg);
		},
		start() {
			this.started = true;
		},
		close() {
			this.closed = true;
		},
		emit(data) {
			for (const cb of listeners.get('message') ?? []) cb({ data });
		},
	};
}

test('serveJar handles jar CRUD, kept stores, closing retry, and jarChanged fan-out', async () => {
	const mod = await bundleCombined();
	const origIDB = globalThis.indexedDB;
	const origBC = globalThis.BroadcastChannel;
	const fake = makeFakeIDB({
		jarStore: mod.JAR_STORE,
		permStore: mod.PERMISSIONS_STORE,
		failFirstClosing: true,
	});
	Reflect.defineProperty(globalThis, 'indexedDB', {
		configurable: true,
		value: fake.indexedDB,
	});
	delete globalThis.BroadcastChannel;

	try {
		const p1 = makeFakePort();
		const p2 = makeFakePort();
		mod.serveJar(p1);
		mod.serveJar(p2);
		assert.equal(p1.started, true);

		// jarChanged from p1 reaches p2 only.
		p1.emit({ jarChanged: 'example.test' });
		assert.deepEqual(p2.posted, [{ jarChanged: 'example.test' }]);
		assert.deepEqual(p1.posted, []);

		// First put triggers InvalidStateError retry and succeeds on reopened DB.
		p1.emit({ jar: 1, op: 'put', args: [mod.JAR_STORE, { id: 'c1', v: 'a' }] });
		// Kept out-of-line store uses put(value, key).
		p1.emit({
			jar: 5,
			op: 'put',
			args: [mod.PERMISSIONS_STORE, { state: 'granted' }, 'https://a.test'],
		});
		await new Promise((r) => setTimeout(r, 15));
		p1.emit({ jar: 2, op: 'get', args: [mod.JAR_STORE, 'c1'] });
		p1.emit({ jar: 3, op: 'getAll', args: [mod.JAR_STORE] });
		p1.emit({ jar: 4, op: 'getAllKeys', args: [mod.JAR_STORE] });
		p1.emit({
			jar: 6,
			op: 'get',
			args: [mod.PERMISSIONS_STORE, 'https://a.test'],
		});
		// Unknown op replies with error.
		p1.emit({ jar: 7, op: 'bogus', args: [mod.JAR_STORE] });

		await new Promise((r) => setTimeout(r, 30));
		const byId = new Map(p1.posted.map((m) => [m.jar, m]));
		assert.equal(byId.get(1).result, 'c1');
		assert.deepEqual(byId.get(2).result, { id: 'c1', v: 'a' });
		assert.deepEqual(byId.get(3).result, [{ id: 'c1', v: 'a' }]);
		assert.deepEqual(byId.get(4).result, ['c1']);
		assert.equal(byId.get(5).result, 'https://a.test');
		assert.deepEqual(byId.get(6).result, { state: 'granted' });
		assert.match(byId.get(7).error, /not a jar request/);
		assert.ok(fake.getOpens() >= 2);
	} finally {
		if (origIDB === undefined) delete globalThis.indexedDB;
		else
			Reflect.defineProperty(globalThis, 'indexedDB', {
				configurable: true,
				value: origIDB,
			});
		if (origBC !== undefined) globalThis.BroadcastChannel = origBC;
	}
});
