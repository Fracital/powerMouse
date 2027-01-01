import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = process.cwd();

async function bundleAndImport(entryAbs, plugins = []) {
	const result = await esbuild.build({
		stdin: {
			contents: `export * from ${JSON.stringify(entryAbs)};`,
			resolveDir: ROOT,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'browser',
		write: false,
		logLevel: 'silent',
		plugins,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(dataUrl);
}

test('src/inject/violationDispatch.ts wraps event views, unwraps Event.prototype, and restores on-handlers', async () => {
	const stubPlugin = {
		name: 'violation-views-stub',
		setup(build) {
			build.onResolve({ filter: /^\.\/violationViews$/ }, () => ({
				path: 'violation-views-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
				contents: 'export const NativeProxy = Proxy;',
				loader: 'js',
			}));
		},
	};
	const { dispatchAsTrusted } = await bundleAndImport(
		path.join(ROOT, 'src/inject/violationDispatch.ts'),
		[stubPlugin],
	);

	class FakeEvent {
		#prevented = false;
		get isTrusted() {
			return false;
		}
		get defaultPrevented() {
			return this.#prevented;
		}
		preventDefault() {
			this.#prevented = true;
			return 'ok';
		}
	}

	let currentEvent = undefined;
	const fakeGlobal = {
		Event: FakeEvent,
		get event() {
			return currentEvent;
		},
	};
	let wraps = 0;
	const proxyModule = {
		wrapFunction(fn, handler) {
			wraps++;
			return function (...args) {
				return handler(fn, this, args);
			};
		},
	};

	const views = new WeakMap();
	const seen = [];
	const target = {};
	const origHandler = (ev) => {
		seen.push({
			isTrusted: ev.isTrusted,
			globalEventTrusted: fakeGlobal.event?.isTrusted,
			ret: ev.preventDefault(),
			prevented: ev.defaultPrevented,
		});
	};
	target.onsecuritypolicyviolation = origHandler;

	const ev1 = new FakeEvent();
	const dispatch = (e) => {
		currentEvent = e;
		try {
			target.onsecuritypolicyviolation(e);
		} finally {
			currentEvent = undefined;
		}
	};
	dispatchAsTrusted(
		fakeGlobal,
		proxyModule,
		views,
		dispatch,
		target,
		[target],
		ev1,
	);
	assert.equal(wraps, 2, 'Event.preventDefault and global.event wrapped once');
	assert.deepEqual(seen, [
		{
			isTrusted: true,
			globalEventTrusted: true,
			ret: 'ok',
			prevented: true,
		},
	]);
	assert.equal(target.onsecuritypolicyviolation, origHandler);
	assert.equal(views.get(ev1).isTrusted, true);

	// Second dispatch does not double-wrap
	const ev2 = new FakeEvent();
	dispatchAsTrusted(
		fakeGlobal,
		proxyModule,
		views,
		dispatch,
		target,
		[target],
		ev2,
	);
	assert.equal(wraps, 2);
	assert.equal(seen.length, 2);

	// Handler that throws still restores original handler
	const throwingHandler = () => {
		throw new Error('boom');
	};
	target.onsecuritypolicyviolation = throwingHandler;
	assert.throws(
		() =>
			dispatchAsTrusted(
				fakeGlobal,
				proxyModule,
				views,
				dispatch,
				target,
				[target],
				new FakeEvent(),
			),
		/boom/,
	);
	assert.equal(target.onsecuritypolicyviolation, throwingHandler);

	// Handler that replaces itself keeps the replacement
	const replacement = () => {};
	const selfReplacing = () => {
		target.onsecuritypolicyviolation = replacement;
	};
	target.onsecuritypolicyviolation = selfReplacing;
	dispatchAsTrusted(
		fakeGlobal,
		proxyModule,
		views,
		dispatch,
		target,
		[target],
		new FakeEvent(),
	);
	assert.equal(target.onsecuritypolicyviolation, replacement);
});

test('src/inject/storageUsage.ts filters partition keys and computes empty/populated usage totals', async () => {
	const stubPlugin = {
		name: 'idb-size-stub',
		setup(build) {
			build.onResolve({ filter: /^\.\/idbSizeParts$/ }, () => ({
				path: 'idb-size-stub',
				namespace: 'stub',
			}));
			build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
				contents: `
					export const DATABASE_BYTES = 100;
					export const STORE_BYTES = 50;
					export const idbSizeParts = {
						recordSize: () => (k, v) => String(k).length + String(v).length,
					};
				`,
				loader: 'js',
			}));
		},
	};
	const { storageUsage } = await bundleAndImport(
		path.join(ROOT, 'src/inject/storageUsage.ts'),
		[stubPlugin],
	);

	// Missing optional natives yield [0, 0, 0]
	assert.deepEqual(
		await storageUsage(
			{ tagOf: Object.prototype.toString },
			{ caches: undefined, indexedDB: undefined },
			{},
			'siteA',
		),
		[0, 0, 0],
	);

	// Populated caches + IDB filtered by '@siteA'
	const req1 = new Request('https://a.example/1');
	const reqOther = new Request('https://b.example/1');
	const caches = new Map([
		[
			'c1@siteA',
			new Map([
				[req1, new Response('hello')], // 5 bytes
			]),
		],
		['c2@siteB', new Map([[reqOther, new Response('ignored-bytes')]])],
	]);
	const fakeGlobal = {
		caches: {
			keys: async () => [...caches.keys()],
			open: async (name) => caches.get(name),
		},
		indexedDB: {
			databases: async () => [{ name: 'db1@siteA' }, { name: 'db2@siteB' }],
			open: () => {
				const rows = [
					{ key: 'k1', value: 'abcd' }, // 2 + 4 = 6
					{ key: 'k2', value: 'efghij' }, // 2 + 6 = 8
				];
				const req = {
					result: {
						objectStoreNames: ['s1'],
						transaction: () => ({
							objectStore: () => ({
								count: () => {
									const r = {
										result: rows.length,
										onsuccess: null,
										onerror: null,
									};
									queueMicrotask(() => r.onsuccess?.());
									return r;
								},
								openCursor: () => {
									let idx = 0;
									const r = { result: null, onsuccess: null, onerror: null };
									const step = () => {
										if (idx < rows.length) {
											r.result = {
												...rows[idx++],
												continue: () => queueMicrotask(step),
											};
										} else {
											r.result = null;
										}
										r.onsuccess?.();
									};
									queueMicrotask(step);
									return r;
								},
							}),
						}),
						close() {},
					},
					onsuccess: null,
					onerror: null,
					onupgradeneeded: null,
				};
				queueMicrotask(() => req.onsuccess?.());
				return req;
			},
		},
	};
	const natives = {
		cacheKeys: fakeGlobal.caches.keys,
		cacheOpen: fakeGlobal.caches.open,
		entryKeys: function () {
			return [...this.keys()];
		},
		entryMatch: function (r) {
			return this.get(r);
		},
		databases: fakeGlobal.indexedDB.databases,
		openDatabase: fakeGlobal.indexedDB.open,
		tagOf: Object.prototype.toString,
	};
	const [cacheBytes, fsBytes, idbBytes] = await storageUsage(
		natives,
		fakeGlobal,
		{},
		'siteA',
	);
	assert.equal(cacheBytes, req1.url.length + 5);
	assert.equal(fsBytes, 0);
	assert.equal(idbBytes, 100 + 50 + 14);
});
