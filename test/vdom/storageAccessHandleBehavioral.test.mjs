import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadStorageAccess() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { storageAccessHandle } from './src/inject/dom/storageAccess.ts';
				export { storageRedirects } from './src/inject/storageRedirect.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		plugins: [
			{
				name: 'stub-proxy',
				setup(build) {
					build.onResolve({ filter: /^\.\.\/modules\/Proxy$/ }, () => ({
						path: 'proxy-stub',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							export default class ProxyModule {
								wrapFunction(target, handler) {
									return function (...args) {
										return handler(target, this, args);
									};
								}
							}
						`,
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function makeFixture({
	origin = 'https://site.example',
	firstPartyNativeKey = 'fp-key-1',
	blockLocalStorage = false,
	workerProbeError = null,
} = {}) {
	const calls = [];
	const winIDB = { kind: 'win-idb' };
	const winCaches = { kind: 'win-caches' };
	const winLocks = { kind: 'win-locks' };
	const storageMgr = { kind: 'win-storage' };
	const nav = { kind: 'nav' };
	const fakeGlobal = { kind: 'global' };

	const proto = {
		label: 'not-a-function',
		get localStorage() {
			calls.push(['native.localStorage']);
			if (blockLocalStorage) {
				const err = new Error('denied');
				err.name = 'SecurityError';
				throw err;
			}
			return { kind: 'native-ls' };
		},
		get sessionStorage() {
			calls.push(['native.sessionStorage']);
			return { kind: 'native-ss' };
		},
		get indexedDB() {
			calls.push(['native.indexedDB']);
			return { kind: 'handle-idb' };
		},
		get caches() {
			calls.push(['native.caches']);
			return { kind: 'handle-caches' };
		},
		get locks() {
			calls.push(['native.locks']);
			return { kind: 'handle-locks' };
		},
		async estimate() {
			calls.push(['native.estimate']);
			return { quota: 1 };
		},
		async getDirectory() {
			calls.push(['native.getDirectory']);
			return { kind: 'native-dir' };
		},
		createObjectURL(blob) {
			calls.push(['native.createObjectURL', blob]);
			return 'blob:native-temp';
		},
		revokeObjectURL(url) {
			calls.push(['native.revokeObjectURL', url]);
		},
		BroadcastChannel(name) {
			calls.push(['native.BroadcastChannel', name]);
			return {
				close() {
					calls.push(['native.BroadcastChannel.close', name]);
				},
			};
		},
		SharedWorker(...args) {
			calls.push(['native.SharedWorker', args]);
			if (workerProbeError) throw workerProbeError;
			return { kind: 'native-worker' };
		},
		extraMethod(x) {
			calls.push(['native.extraMethod', x]);
			return x * 2;
		},
	};

	const proxyModule = {
		wrapFunction(target, handler) {
			return function (...args) {
				return handler(target, this, args);
			};
		},
	};

	const client = {
		url: { url: { origin } },
		firstPartyNativeKey,
		firstParty: false,
		global: fakeGlobal,
		getModule: () => proxyModule,
	};

	const taken = {
		area(store, key) {
			calls.push(['taken.area', store, key]);
			return { store, key };
		},
		stores: {
			indexedDB() {
				assert.equal(this, fakeGlobal);
				return winIDB;
			},
			caches() {
				assert.equal(this, fakeGlobal);
				return winCaches;
			},
			locks() {
				assert.equal(this, nav);
				return winLocks;
			},
		},
		navigator: nav,
		storage: storageMgr,
		estimate() {
			calls.push(['taken.estimate', this]);
			return { quota: 42 };
		},
		getDirectory() {
			calls.push(['taken.getDirectory', this]);
			return { kind: 'fp-dir' };
		},
		createObjectURL(blob) {
			calls.push(['taken.createObjectURL', blob]);
			return 'blob:fp-url';
		},
		revokeObjectURL(url) {
			calls.push(['taken.revokeObjectURL', url]);
		},
		BroadcastChannel: class FakeBC {
			constructor(name) {
				calls.push(['taken.BroadcastChannel', name, client.firstParty]);
				if (name === 'boom') throw new Error('bc-boom');
				this.name = name;
			}
		},
		SharedWorker: class FakeSW {
			constructor(url) {
				calls.push(['taken.SharedWorker', url, client.firstParty]);
				this.url = url;
			}
		},
	};

	const handle = Object.create(proto);
	return {
		calls,
		proto,
		handle,
		client,
		taken,
		winIDB,
		winCaches,
		winLocks,
		storageMgr,
	};
}

test('storageAccessHandle hooks prototype once and redirects storage, stores, and managers', async () => {
	const { storageAccessHandle, storageRedirects } = await loadStorageAccess();
	const fx = makeFixture();

	assert.equal(storageAccessHandle(fx.client, fx.taken, fx.handle), fx.handle);
	const wrappedEstimate = fx.proto.estimate;
	// Second handle with same prototype leaves already-hooked members intact.
	const second = Object.create(fx.proto);
	assert.equal(storageAccessHandle(fx.client, fx.taken, second), second);
	assert.equal(fx.proto.estimate, wrappedEstimate);
	assert.equal(fx.proto.label, 'not-a-function');

	// localStorage / sessionStorage delegate to taken.area with origin.
	assert.deepEqual(fx.handle.localStorage, {
		store: 'localStorage',
		key: 'https://site.example',
	});
	assert.deepEqual(fx.handle.sessionStorage, {
		store: 'sessionStorage',
		key: 'https://site.example',
	});

	// indexedDB / caches / locks register redirects on the returned handle objects.
	assert.deepEqual(storageRedirects.get(fx.handle.indexedDB), [
		fx.winIDB,
		'fp-key-1',
	]);
	assert.deepEqual(storageRedirects.get(fx.handle.caches), [
		fx.winCaches,
		'fp-key-1',
	]);
	assert.deepEqual(storageRedirects.get(fx.handle.locks), [
		fx.winLocks,
		'fp-key-1',
	]);

	// estimate / getDirectory share one manager per handle and redirect to taken.storage.
	assert.deepEqual(await fx.handle.estimate(), { quota: 42 });
	assert.deepEqual(await fx.handle.getDirectory(), { kind: 'fp-dir' });
	const estMgr = fx.calls.find((c) => c[0] === 'taken.estimate')[1];
	const dirMgr = fx.calls.find((c) => c[0] === 'taken.getDirectory')[1];
	assert.equal(estMgr, dirMgr);
	assert.deepEqual(storageRedirects.get(estMgr), [fx.storageMgr, 'fp-key-1']);

	// Unknown method passes straight through to native.
	assert.equal(fx.handle.extraMethod(7), 14);
});

test('storageAccessHandle enforces native checks for URLs, BroadcastChannel, and SharedWorker', async () => {
	const { storageAccessHandle } = await loadStorageAccess();

	// SecurityError on native localStorage prevents taken.area from running.
	const blocked = makeFixture({ blockLocalStorage: true });
	storageAccessHandle(blocked.client, blocked.taken, blocked.handle);
	assert.throws(() => blocked.handle.localStorage, { name: 'SecurityError' });
	assert.equal(
		blocked.calls.some((c) => c[0] === 'taken.area'),
		false,
	);

	// createObjectURL revokes the native probe URL immediately; revokeObjectURL calls both.
	const fx = makeFixture();
	storageAccessHandle(fx.client, fx.taken, fx.handle);
	const blob = { size: 3 };
	assert.equal(fx.handle.createObjectURL(blob), 'blob:fp-url');
	assert.deepEqual(fx.calls.slice(0, 3), [
		['native.createObjectURL', blob],
		['native.revokeObjectURL', 'blob:native-temp'],
		['taken.createObjectURL', blob],
	]);
	fx.handle.revokeObjectURL('blob:fp-url');
	assert.deepEqual(fx.calls.slice(3, 5), [
		['native.revokeObjectURL', 'blob:fp-url'],
		['taken.revokeObjectURL', 'blob:fp-url'],
	]);

	// BroadcastChannel probes with random name, closes it, and restores firstParty flag on throw.
	const bc = fx.handle.BroadcastChannel('chat');
	assert.equal(bc.name, 'chat');
	assert.equal(fx.client.firstParty, false);
	const bcNative = fx.calls.find((c) => c[0] === 'native.BroadcastChannel');
	assert.notEqual(bcNative[1], 'chat');
	assert.equal(
		fx.calls.some(
			(c) => c[0] === 'native.BroadcastChannel.close' && c[1] === bcNative[1],
		),
		true,
	);
	assert.equal(
		fx.calls.find((c) => c[0] === 'taken.BroadcastChannel')[2],
		true,
	);
	assert.throws(() => fx.handle.BroadcastChannel('boom'), /bc-boom/);
	assert.equal(fx.client.firstParty, false);

	// SharedWorker swallows SyntaxError from invalid probe URL and rethrows other errors.
	const syntaxErr = new Error('invalid url');
	syntaxErr.name = 'SyntaxError';
	const swOk = makeFixture({ workerProbeError: syntaxErr });
	storageAccessHandle(swOk.client, swOk.taken, swOk.handle);
	assert.equal(swOk.handle.SharedWorker('/worker.js').url, '/worker.js');
	assert.deepEqual(swOk.calls[0], ['native.SharedWorker', ['http://[']]);
	assert.deepEqual(swOk.calls[1], ['taken.SharedWorker', '/worker.js', true]);
	assert.equal(swOk.client.firstParty, false);

	const secErr = new Error('blocked');
	secErr.name = 'SecurityError';
	const swFail = makeFixture({ workerProbeError: secErr });
	storageAccessHandle(swFail.client, swFail.taken, swFail.handle);
	assert.throws(() => swFail.handle.SharedWorker('/worker.js'), {
		name: 'SecurityError',
	});
	assert.equal(
		swFail.calls.some((c) => c[0] === 'taken.SharedWorker'),
		false,
	);
});
