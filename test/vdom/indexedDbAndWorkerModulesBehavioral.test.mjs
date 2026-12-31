import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as IndexedDBModule } from './src/inject/modules/IndexedDB.ts';
				export { default as WorkerModule } from './src/inject/modules/Worker.ts';
				export { workerStartParts } from './src/inject/workerStartParts';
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
				name: 'idb-worker-stubs',
				setup(build) {
					const stubs = [
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/storageRedirect$/, 'storageRedirect'],
						[/\.\/Proxy$/, 'Proxy'],
						[/routeURL$/, 'routeURL'],
						[/scriptRoutes$/, 'scriptRoutes'],
						[/StompURL$/, 'StompURL'],
						[/nativeErrors$/, 'nativeErrors'],
						[/ownCollections$/, 'ownCollections'],
						[/requestVerdict$/, 'requestVerdict'],
						[/trusted$/, 'trusted'],
						[/workerStartParts$/, 'workerStartParts'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							storageRedirect: `
								export function redirected(that, key) { return [that, key]; }
								export function unsuffixed(name, key, firstParty) {
									if (name.endsWith('@' + key)) return name.slice(0, -(key.length + 1));
									if (firstParty && name.endsWith('@' + firstParty)) return name.slice(0, -(firstParty.length + 1));
									return name;
								}
							`,
							Proxy: `
								export default class ProxyModule {}
								export function catchRequiredArguments(actual, required, target, method) {
									if (actual < required) throw new TypeError('Missing required argument for ' + target + '.' + method);
								}
							`,
							routeURL: `export function routeRefused(stompUrl) { return 'refused:' + stompUrl.href; }`,
							scriptRoutes: `export function routeJS(stompUrl, _cur, _cfg, kind) { return kind + ':' + stompUrl.href; }`,
							StompURL: `export default class StompURL { static from(u) { return { href: u.href }; } }`,
							nativeErrors: `
								export function failsToParse(_client, url) { return url === 'http://[::invalid'; }
								export function withStack(err) { return err; }
							`,
							ownCollections: `export class LazyWeakSet extends WeakSet {}`,
							requestVerdict: `export function requestRefused(_client, directive, url) { return directive === 'worker-src' && url.pathname === '/blocked.js'; }`,
							trusted: `export function trustedScriptURL(v) { return 'trusted:' + v; }`,
							workerStartParts: `export const workerStartParts = { start: null };`,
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

const proxyModule = {
	wrapFunction: (native, wrap) =>
		function (...args) {
			return wrap(native, this, args, new.target);
		},
};

test('IndexedDBModule scopes open/deleteDatabase/databases and unsuffixes IDBDatabase.name', async () => {
	const { IndexedDBModule } = await loadModules();

	const opened = [];
	const deleted = [];
	class FakeIDBFactory {
		open(name, version) {
			opened.push([name, version]);
			return { name, version };
		}
		deleteDatabase(name) {
			deleted.push(name);
			return { name };
		}
		async databases() {
			return [
				{ name: 'app@site-a', version: 2 },
				{ name: 'other@site-b', version: 1 },
				{ name: 'prefs@site-a', version: 5 },
			];
		}
	}
	class FakeIDBDatabase {
		constructor(rawName) {
			this._name = rawName;
		}
		get name() {
			return this._name;
		}
	}

	const g = {
		IDBFactory: FakeIDBFactory,
		IDBDatabase: FakeIDBDatabase,
	};
	new IndexedDBModule({
		global: g,
		nativeKey: 'site-a',
		firstPartyNativeKey: 'fp-a',
		getModule: () => proxyModule,
	}).apply();

	const factory = new FakeIDBFactory();
	factory.open('app', 3);
	factory.deleteDatabase('old');
	assert.deepEqual(opened, [['app@site-a', 3]]);
	assert.deepEqual(deleted, ['old@site-a']);

	const dbs = await factory.databases();
	assert.deepEqual(dbs, [
		{ name: 'app', version: 2 },
		{ name: 'prefs', version: 5 },
	]);

	assert.equal(new FakeIDBDatabase('app@site-a').name, 'app');
	assert.equal(new FakeIDBDatabase('shared@fp-a').name, 'shared');
	assert.equal(new FakeIDBDatabase('foreign@site-b').name, 'foreign@site-b');
});

test('WorkerModule enforces constructor/origin/CSP checks, tracks terminated workers, and routes Worklet modules', async () => {
	const { WorkerModule, workerStartParts } = await loadModules();

	const constructed = [];
	const startCalls = [];
	let capturedStart = null;

	class NativeWorker {
		constructor(url) {
			constructed.push(['Worker', url]);
			this.url = url;
		}
		terminate() {
			this.terminated = true;
		}
	}
	class NativeSharedWorker {
		constructor(url) {
			constructed.push(['SharedWorker', url]);
			this.url = url;
		}
	}
	const addModuleCalls = [];
	class FakeWorklet {
		addModule(url) {
			addModuleCalls.push(url);
			return Promise.resolve(url);
		}
	}

	workerStartParts.start = () => ({
		startWorker(start, _target, args, _newTarget, source, controlledWorker) {
			capturedStart = start;
			startCalls.push({
				kind: 'Worker',
				source,
				args,
				controlled: controlledWorker(),
			});
			const w = new NativeWorker(args[0]);
			return w;
		},
		startSharedWorker(start, _target, args, _newTarget, source) {
			capturedStart = start;
			startCalls.push({ kind: 'SharedWorker', source, args });
			return new NativeSharedWorker(args[0]);
		},
	});

	const g = {
		Worker: NativeWorker,
		SharedWorker: NativeSharedWorker,
		Worklet: FakeWorklet,
		Blob,
		DOMException,
		Promise,
		EventTarget,
		ErrorEvent: class ErrorEvent {
			get message() {
				return 'msg';
			}
			get filename() {
				return 'file';
			}
		},
	};
	const client = {
		global: g,
		controlled: true,
		url: { url: new URL('https://example.test/app/') },
		baseHref: 'https://example.test/app/',
		config: {},
		getModule: () => proxyModule,
		trustedValue: (v) => String(v),
		encodingParse: (s, base) => new URL(s, base),
	};

	const mod = new WorkerModule(client);
	mod.apply();
	assert.equal(mod.nativeWorker, NativeWorker);

	// Calling without new throws TypeError
	assert.throws(
		() => g.Worker('/w.js'),
		/Failed to construct 'Worker': Please use the 'new' operator/,
	);
	assert.throws(
		() => g.SharedWorker('/sw.js'),
		/Failed to construct 'SharedWorker': Please use the 'new' operator/,
	);

	// Cross-origin scripts throw SecurityError
	assert.throws(
		() => new g.Worker('https://evil.test/w.js'),
		(err) =>
			err.name === 'SecurityError' &&
			err.message.includes('https://evil.test/w.js') &&
			err.message.includes('https://example.test'),
	);
	assert.throws(
		() => new g.SharedWorker('https://evil.test/sw.js'),
		(err) => err.name === 'SecurityError',
	);

	// worker-src refusal rewrites to routeRefused
	new g.Worker('/blocked.js');
	new g.SharedWorker('/blocked.js');
	assert.deepEqual(constructed, [
		['Worker', 'trusted:refused:https://example.test/blocked.js'],
		['SharedWorker', 'trusted:refused:https://example.test/blocked.js'],
	]);

	// Valid same-origin workers delegate to workerStartParts
	const w = new g.Worker('/ok.js');
	new g.SharedWorker('/shared.js');
	assert.equal(startCalls.length, 2);
	assert.equal(startCalls[0].kind, 'Worker');
	assert.equal(startCalls[0].source, '/ok.js');
	assert.equal(startCalls[0].controlled, null);
	assert.equal(startCalls[1].kind, 'SharedWorker');
	assert.equal(startCalls[1].source, '/shared.js');

	// terminate() records the worker in start.terminated
	assert.equal(capturedStart.terminated.has(w), false);
	w.terminate();
	assert.equal(capturedStart.terminated.has(w), true);
	assert.equal(w.terminated, true);

	// Worklet.addModule rejects invalid URLs, keeps blob:, routes http(s)
	const worklet = new FakeWorklet();
	await assert.rejects(
		() => worklet.addModule('http://[::invalid'),
		(err) => err.name === 'SyntaxError',
	);
	await worklet.addModule('blob:https://example.test/123');
	await worklet.addModule('/worklet.js');
	assert.deepEqual(addModuleCalls, [
		'blob:https://example.test/123',
		'workletModule:https://example.test/worklet.js',
	]);
});
