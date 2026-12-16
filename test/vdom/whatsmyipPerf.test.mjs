import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');

function createFakeIDB() {
	const storeData = new Map();
	let txCount = 0;
	let clearCount = 0;

	const makeReq = (value) => {
		const req = { result: value, onsuccess: null, onerror: null };
		queueMicrotask(() => req.onsuccess?.());
		return req;
	};

	const db = {
		createObjectStore() {},
		addEventListener() {},
		close() {},
		transaction(_name, _mode) {
			txCount++;
			return {
				objectStore() {
					return {
						getAllKeys() {
							return makeReq([...storeData.keys()]);
						},
						getAll() {
							return makeReq([...storeData.values()]);
						},
						put(val, key) {
							storeData.set(key, val);
							return makeReq(key);
						},
						delete(key) {
							storeData.delete(key);
							return makeReq(undefined);
						},
						clear() {
							clearCount++;
							storeData.clear();
							return makeReq(undefined);
						},
					};
				},
			};
		},
	};

	return {
		indexedDB: {
			open() {
				const req = {
					result: db,
					onupgradeneeded: null,
					onsuccess: null,
					onerror: null,
					onblocked: null,
				};
				queueMicrotask(() => {
					req.onupgradeneeded?.();
					req.onsuccess?.();
				});
				return req;
			},
		},
		storeData,
		getTxCount: () => txCount,
		resetTxCount: () => {
			txCount = 0;
		},
		getClearCount: () => clearCount,
	};
}

describe('transport, SW, and sync-bridge performance & leak guards', () => {
	let tmpDir;

	before(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'stomp-whatsmyip-perf-'));
		await esbuild.build({
			entryPoints: {
				echCache: path.join(REPO_ROOT, 'src/transport/echCache.ts'),
			},
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outdir: tmpDir,
			outExtension: { '.js': '.mjs' },
		});
	});

	after(async () => {
		if (tmpDir) await fs.rm(tmpDir, { recursive: true, force: true });
	});

	test('echCache coalesces burst put() calls into one IDB transaction and cancels pending writes on network change', async () => {
		const env = createFakeIDB();
		const savedIDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');
		const listeners = new Map();
		const savedAdd = globalThis.addEventListener;
		try {
			Object.defineProperty(globalThis, 'indexedDB', {
				value: env.indexedDB,
				configurable: true,
			});
			globalThis.addEventListener = (type, fn) => {
				listeners.set(type, fn);
			};

			const { echCache, ECH_KEPT } = await import(
				`${pathToFileURL(path.join(tmpDir, 'echCache.mjs')).href}?t=1`
			);
			const cache = echCache();
			const until = Date.now() + 60_000;

			// 25 burst puts should coalesce into 1 readwrite IDB transaction.
			env.resetTxCount();
			for (let i = 0; i < 25; i++) {
				cache.put({
					key: `host-${i}.example`,
					ech: new Uint8Array([1, 2, i]),
					until,
				});
			}
			await new Promise((r) => setTimeout(r, 90));
			assert.equal(env.getTxCount(), 1, 'burst puts must use 1 IDB tx');
			assert.equal(env.storeData.size, 25);

			// Network change ('online') cancels pending batched puts before flush.
			env.resetTxCount();
			cache.put({
				key: 'stale-before-clear.example',
				ech: new Uint8Array([9]),
				until,
			});
			listeners.get('online')?.();
			await new Promise((r) => setTimeout(r, 90));
			assert.equal(env.storeData.has('stale-before-clear.example'), false);
			assert.equal(env.getClearCount(), 1);

			// Pending batch is bounded at ECH_KEPT.
			for (let i = 0; i < ECH_KEPT + 50; i++) {
				cache.put({
					key: `cap-${i}.example`,
					ech: null,
					until,
				});
			}
			await new Promise((r) => setTimeout(r, 90));
			assert.equal(env.storeData.size, ECH_KEPT);
		} finally {
			globalThis.addEventListener = savedAdd;
			if (savedIDB) Object.defineProperty(globalThis, 'indexedDB', savedIDB);
			else delete globalThis.indexedDB;
		}
	});

	test('Sync.ts skips syncAnswer when syncAnswers is false and paces document.cookie polling', async () => {
		const src = await fs.readFile(
			path.join(REPO_ROOT, 'src/inject/dom/modules/Sync.ts'),
			'utf8',
		);
		assert.match(
			src,
			/client\.syncAnswers === false \? null : partAtHand\('syncAnswer'\)/,
			'Sync.ts must skip syncAnswer completely when client.syncAnswers is false',
		);
		assert.match(
			src,
			/nextPoll = now \+ \(elapsed < 20 \? 1 : elapsed < 100 \? 2 : 4\)/,
			'Sync.ts must pace document.cookie reads with backoff during spin',
		);
		assert.match(
			src,
			/const EXPIRED_COOKIE = new Date\(0\)\.toUTCString\(\);/,
			'Sync.ts must hoist EXPIRED_COOKIE out of the cleanup loop',
		);
	});

	test('construct.ts uses 3s default QUIC handshake timeout and cleans up early-closed lazyFallback sockets', async () => {
		const src = await fs.readFile(
			path.join(REPO_ROOT, 'src/transport/construct.ts'),
			'utf8',
		);
		assert.match(
			src,
			/timeout: 3000,\s*\.\.\.named,/,
			'construct.ts must default HTTP/3 timeout to 3000 ms while letting named.timeout override',
		);
		assert.match(
			src,
			/if \(closedEarly\) \{\s*queued\.length = 0;\s*onclose\(closedEarly\[0\], closedEarly\[1\]\);\s*return;\s*\}/,
			'lazyFallback.connect must not open upstream socket if closedEarly before load settles',
		);
	});

	test('rewrites.ts and serviceWorker.ts bound earlyStops, slots, arrivals, homed, and clear race timers', async () => {
		const [rewritesSrc, swSrc] = await Promise.all([
			fs.readFile(path.join(REPO_ROOT, 'src/server/rewrites.ts'), 'utf8'),
			fs.readFile(path.join(REPO_ROOT, 'src/server/serviceWorker.ts'), 'utf8'),
		]);

		assert.match(rewritesSrc, /const EARLY_STOPS_KEPT = 256;/);
		assert.match(rewritesSrc, /const REDIRECT_HOPS_KEPT = 512;/);
		assert.match(rewritesSrc, /const HARD_LOADS_KEPT = 256;/);
		assert.match(rewritesSrc, /await valueWithin\(next, QUICK_MS\)/);
		assert.match(
			rewritesSrc,
			/valueWithin\(Promise\.resolve\(\)\.then\(ask\), BLOB_LEARN_MS\)/,
		);

		assert.match(swSrc, /const SLOTS_KEPT = 512;/);
		assert.match(swSrc, /const ARRIVALS_KEPT = 512;/);
		assert.match(swSrc, /const HOMED_KEPT = 512;/);
		assert.match(swSrc, /function rememberSlot\(/);
		assert.match(swSrc, /\.finally\(\(\) => clearTimeout\(drainTimer\)\)/);
		assert.match(swSrc, /\.finally\(\(\) => clearTimeout\(mediaTimer\)\)/);
	});
});
