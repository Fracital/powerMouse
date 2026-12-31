import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as ServiceWorkerObjects } from './src/inject/serviceWorkerObjects.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		plugins: [
			{
				name: 'sw-objects-stubs',
				setup(build) {
					const stubs = [
						[/modules\/Fetch$/, 'Fetch'],
						[/nativeErrors$/, 'nativeErrors'],
						[/nativeUtil$/, 'nativeUtil'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Fetch: `export function recordResponse() {}`,
							nativeErrors: `export function withStack(err) { return err; }`,
							nativeUtil: `export function nativeFunction(name) { return 'function ' + name + '() { [native code] }'; }`,
						};
						return { loader: 'js', contents: defs[args.path] ?? '' };
					});
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

function makeFakeGlobal() {
	class ServiceWorkerRegistration extends EventTarget {}
	class NavigationPreloadManager {}
	return {
		EventTarget,
		Event,
		Object,
		TypeError,
		DOMException,
		Request,
		Response,
		ServiceWorkerRegistration,
		NavigationPreloadManager,
	};
}

function makeProxy() {
	return {
		functionStrings: new WeakMap(),
		wrapFunction: (native, wrap) =>
			function (...args) {
				return wrap(native, this, args);
			},
	};
}

test('ServiceWorkerObjects handles registration lifecycle, state steps, postMessage, preload, push, managers, and backgroundFetch', async () => {
	const { ServiceWorkerObjects } = await loadModule();

	const calls = {
		update: 0,
		unregister: 0,
		postMessage: [],
		preload: [],
		manager: [],
	};
	const preloadState = { enabled: false, headerValue: 'true' };
	const backend = {
		async update() {
			calls.update++;
		},
		async unregister() {
			calls.unregister++;
			return true;
		},
		postMessage(worker, _reg, message, transfer) {
			calls.postMessage.push({ id: worker.id, message, transfer });
		},
		async preload(_reg, op, value) {
			calls.preload.push([op, value]);
			if (op === 'enable') preloadState.enabled = true;
			else if (op === 'disable') preloadState.enabled = false;
			else if (op === 'setHeaderValue') preloadState.headerValue = value;
			return { ...preloadState };
		},
		async manager(_reg, kind, op, args) {
			calls.manager.push({ kind, op, args });
			if (kind === 'backgroundFetch' && (op === 'fetch' || op === 'get')) {
				return {
					id: args.id,
					uploadTotal: 0,
					uploaded: 0,
					downloadTotal: 100,
					downloaded: 100,
					result: 'success',
					failureReason: '',
					recordsAvailable: true,
				};
			}
			if (kind === 'backgroundFetch' && op === 'records') {
				return [
					{
						request: {
							url: 'https://example.test/asset.bin',
							method: 'GET',
							headers: [],
						},
						response: {
							body: 'ok',
							status: 200,
							statusText: 'OK',
							headers: [['content-type', 'text/plain']],
							type: 'basic',
						},
					},
				];
			}
			return ['tag-1'];
		},
	};

	const g = makeFakeGlobal();
	const swObjects = new ServiceWorkerObjects(g, makeProxy(), backend, {
		inWorker: false,
	});

	// fakeClass creates non-constructible interface with read-only prototype
	const FakeCtor = swObjects.fakeClass('SyncManager');
	assert.throws(() => new FakeCtor(), /Illegal constructor/);
	assert.equal(FakeCtor.prototype[Symbol.toStringTag], 'SyncManager');

	const activeWorker = {
		id: 'w1',
		scriptURL: 'https://example.test/sw.js',
		state: 'activated',
	};
	const snapshot = {
		id: 'reg1',
		scope: 'https://example.test/',
		updateViaCache: 'imports',
		navigationPreload: { enabled: false, headerValue: 'true' },
		installing: null,
		waiting: null,
		active: activeWorker,
		serial: 1,
	};

	const reg = swObjects.registration(snapshot);
	assert.equal(swObjects.registration(snapshot), reg);
	assert.equal(reg.scope, 'https://example.test/');
	assert.equal(reg.updateViaCache, 'imports');
	assert.equal(reg.active.scriptURL, 'https://example.test/sw.js');
	assert.equal(reg.active.state, 'activated');
	assert.equal(reg.installing, null);

	// update / unregister / showNotification / getNotifications
	assert.equal(await reg.update(), reg);
	assert.equal(calls.update, 1);
	assert.equal(await reg.unregister(), true);
	assert.equal(calls.unregister, 1);
	assert.deepEqual(await reg.getNotifications(), []);
	await assert.rejects(() => reg.showNotification(), /1 argument required/);
	await assert.rejects(
		() => reg.showNotification('hi'),
		/No notification permission/,
	);

	// apply() skips stale serial, emits updatefound and statechange
	let updateFoundCount = 0;
	let stateChangeCount = 0;
	reg.onupdatefound = () => updateFoundCount++;
	reg.active.onstatechange = () => stateChangeCount++;

	swObjects.apply(snapshot, [
		{ serial: 1, op: 'updatefound' }, // skipped
		{ serial: 2, op: 'updatefound' },
		{ serial: 3, op: 'state', worker: { ...activeWorker, state: 'redundant' } },
	]);
	assert.equal(updateFoundCount, 1);
	assert.equal(stateChangeCount, 1);
	assert.equal(reg.active.state, 'redundant');

	// postMessage silently ignored once worker is redundant
	reg.active.postMessage('ignored');
	assert.equal(calls.postMessage.length, 0);

	// Install new active worker and test postMessage transfer handling
	const w2 = {
		id: 'w2',
		scriptURL: 'https://example.test/sw.js',
		state: 'activated',
	};
	swObjects.apply(snapshot, [
		{ serial: 4, op: 'slot', slot: 'active', worker: w2 },
	]);
	assert.throws(() => reg.active.postMessage(), /1 argument required/);
	reg.active.postMessage({ a: 1 }, { transfer: ['t1'] });
	reg.active.postMessage({ a: 2 }, ['t2']);
	assert.deepEqual(calls.postMessage, [
		{ id: 'w2', message: { a: 1 }, transfer: ['t1'] },
		{ id: 'w2', message: { a: 2 }, transfer: ['t2'] },
	]);

	// NavigationPreloadManager
	await reg.navigationPreload.enable();
	await reg.navigationPreload.setHeaderValue('custom');
	const state = await reg.navigationPreload.getState();
	assert.deepEqual(state, { enabled: true, headerValue: 'custom' });
	await assert.rejects(
		() => reg.navigationPreload.setHeaderValue(),
		/1 argument required/,
	);

	// PushManager (page realm)
	assert.equal(await reg.pushManager.permissionState(), 'prompt');
	assert.equal(await reg.pushManager.getSubscription(), null);
	await assert.rejects(
		() => reg.pushManager.subscribe(),
		(err) => err.name === 'AbortError',
	);

	// Managers
	await reg.sync.register('sync-tag');
	assert.deepEqual(await reg.sync.getTags(), ['tag-1']);
	await reg.periodicSync.register('p-tag', { minInterval: 60 });
	await reg.periodicSync.unregister('p-tag');
	reg.paymentManager.userHint = 'alice';
	assert.equal(reg.paymentManager.userHint, 'alice');
	await reg.paymentManager.enableDelegations(['shippingAddress']);
	await reg.cookies.subscribe([{ name: 'sid', url: 'https://example.test/' }]);
	await reg.cookies.unsubscribe([{ name: 'sid' }]);

	// BackgroundFetch in page realm
	const bf = await reg.backgroundFetch.fetch(
		'job1',
		['https://example.test/asset.bin'],
		{ title: 'Job', downloadTotal: 100 },
	);
	assert.equal(bf.id, 'job1');
	assert.equal(bf.recordsAvailable, true);
	const rec = await bf.match('https://example.test/asset.bin');
	assert.equal(rec.request.url, 'https://example.test/asset.bin');
	const res = await rec.responseReady;
	assert.equal(await res.text(), 'ok');

	// remove() clears slots on existing registration object
	swObjects.remove('reg1');
	assert.equal(reg.active, null);
});

test('ServiceWorkerObjects enforces worker-realm push permission and backgroundFetch.fetch restriction', async () => {
	const { ServiceWorkerObjects } = await loadModule();
	const g = makeFakeGlobal();
	const swObjects = new ServiceWorkerObjects(
		g,
		makeProxy(),
		{
			update: async () => {},
			unregister: async () => true,
			postMessage: () => {},
			preload: async () => ({ enabled: false, headerValue: '' }),
			manager: async () => [],
		},
		{ inWorker: true },
	);
	const reg = swObjects.registration({
		id: 'wreg',
		scope: 'https://example.test/',
		updateViaCache: 'none',
		navigationPreload: { enabled: false, headerValue: '' },
		installing: null,
		waiting: null,
		active: null,
		serial: 0,
	});
	assert.equal(await reg.pushManager.permissionState(), 'denied');
	await assert.rejects(
		() => reg.backgroundFetch.fetch('j1', ['https://example.test/a']),
		(err) => err.name === 'NotAllowedError',
	);
});
