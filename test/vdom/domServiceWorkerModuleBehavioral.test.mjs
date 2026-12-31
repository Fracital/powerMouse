import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadServiceWorkerWithHooks() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as ServiceWorkerModule, trustworthy } from './src/inject/dom/modules/ServiceWorker.ts';
				export { setDeferredImpl } from './src/inject/dom/deferred';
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
				name: 'sw-stubs',
				setup(build) {
					const stubs = [
						[/transport\/messages$/, 'messages'],
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							messages: `
								export const SW_CONTROL = '__swControl';
								export const SW_EVENT = '__swEvent';
							`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							Client: `export default class DocumentClient {}`,
							deferred: `
								let impl = () => { throw new Error('missing deferred'); };
								export function setDeferredImpl(fn) { impl = fn; }
								export function deferred(name) { return impl(name); }
							`,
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
			return wrap(native, this, args);
		},
};

function makeHarness(
	urlStr = 'https://a.example/page',
	{
		control,
		serviceWorkers = true,
		partition = '',
		opaqueRequests = false,
	} = {},
) {
	class FakeNavigator {}
	Object.defineProperty(FakeNavigator.prototype, 'serviceWorker', {
		configurable: true,
		enumerable: true,
		get() {
			return 'native-sw';
		},
	});
	const nav = new FakeNavigator();
	const g = {
		Navigator: FakeNavigator,
		navigator: nav,
		ServiceWorkerContainer: function ServiceWorkerContainer() {},
		ServiceWorkerRegistration: function ServiceWorkerRegistration() {},
		ServiceWorker: function ServiceWorker() {},
		NavigationPreloadManager: function NavigationPreloadManager() {},
	};
	if (control !== undefined) g.__swControl = control;
	const eventListeners = [];
	const client = {
		global: g,
		serviceWorkers,
		partition,
		opaqueRequests,
		url: { url: new URL(urlStr) },
		onServiceWorkerEvent(fn) {
			eventListeners.push(fn);
		},
		getModule(Mod) {
			if (Mod.name === 'ProxyModule') return proxyModule;
			return null;
		},
	};
	return { g, nav, client, FakeNavigator, eventListeners };
}

test('ServiceWorkerModule removes API on insecure origins and trustworthy() matches Chrome secure origins', async () => {
	const { ServiceWorkerModule, trustworthy } =
		await loadServiceWorkerWithHooks();
	assert.equal(trustworthy(new URL('https://a.example/')), true);
	assert.equal(trustworthy(new URL('http://localhost:8080/')), true);
	assert.equal(trustworthy(new URL('http://sub.localhost/')), true);
	assert.equal(trustworthy(new URL('http://127.0.0.1/')), true);
	assert.equal(trustworthy(new URL('http://[::1]/')), true);
	assert.equal(trustworthy(new URL('http://example.com/')), false);

	const h = makeHarness('http://example.com/', {
		control: { registration: { scope: 'http://example.com/' } },
	});
	new ServiceWorkerModule(h.client).apply();
	assert.equal('__swControl' in h.g, false);
	assert.equal('ServiceWorkerContainer' in h.g, false);
	assert.equal('ServiceWorkerRegistration' in h.g, false);
	assert.equal('ServiceWorker' in h.g, false);
	assert.equal('NavigationPreloadManager' in h.g, false);
	assert.equal('serviceWorker' in h.FakeNavigator.prototype, false);
});

test('ServiceWorkerModule lazily emulates navigator.serviceWorker, filters SW_EVENT by origin/partition, and refuses opaque origins', async () => {
	const { ServiceWorkerModule, setDeferredImpl } =
		await loadServiceWorkerWithHooks();
	const handled = [];
	let emulateCalls = 0;
	const fakeContainer = { kind: 'emulated-sw' };
	setDeferredImpl((name) => {
		if (name === 'emulateServiceWorker') {
			return (_client, own, _proxy, originFn, ownEvent) => {
				emulateCalls++;
				return {
					container: fakeContainer,
					own,
					origin: originFn(),
					ownEvent,
					handle(event, ports) {
						handled.push({ event, ports });
					},
				};
			};
		}
		if (name === 'opaqueRefusal') {
			return (_g, prop) =>
				Object.assign(new Error('opaque:' + prop), { name: 'SecurityError' });
		}
		throw new Error('unexpected deferred: ' + name);
	});

	const h = makeHarness('https://a.example/page', { partition: 'p1' });
	new ServiceWorkerModule(h.client).apply();
	assert.equal(emulateCalls, 0);

	// Other Navigator instance falls through to native getter
	assert.equal(new h.FakeNavigator().serviceWorker, 'native-sw');
	assert.equal(emulateCalls, 0);

	// Mismatched origin or partition events are ignored without instantiating emulation
	h.eventListeners[0]({
		data: { __swEvent: { origin: 'https://b.example', partition: 'p1' } },
		ports: [],
	});
	h.eventListeners[0]({
		data: { __swEvent: { origin: 'https://a.example', partition: 'p2' } },
		ports: [],
	});
	assert.equal(emulateCalls, 0);
	assert.equal(handled.length, 0);

	// Opaque origin throws deferred opaqueRefusal
	h.client.opaqueRequests = true;
	assert.throws(() => h.nav.serviceWorker, {
		name: 'SecurityError',
		message: 'opaque:serviceWorker',
	});
	h.client.opaqueRequests = false;

	// Matching event lazily instantiates emulation and forwards ports
	const fakePort = { id: 1 };
	const goodEvent = {
		origin: 'https://a.example',
		partition: 'p1',
		type: 'msg',
	};
	h.eventListeners[0]({ data: { __swEvent: goodEvent }, ports: [fakePort] });
	assert.equal(emulateCalls, 1);
	assert.deepEqual(handled, [{ event: goodEvent, ports: [fakePort] }]);

	// Subsequent navigator.serviceWorker read reuses the emulated container
	assert.equal(h.nav.serviceWorker, fakeContainer);
	assert.equal(emulateCalls, 1);
});

test('ServiceWorkerModule eagerly emulates when matching SW_CONTROL is present', async () => {
	const { ServiceWorkerModule, setDeferredImpl } =
		await loadServiceWorkerWithHooks();
	let capturedOwn = null;
	setDeferredImpl((name) => {
		if (name === 'emulateServiceWorker') {
			return (_client, own) => {
				capturedOwn = own;
				return { container: {}, handle() {} };
			};
		}
		throw new Error('unexpected deferred: ' + name);
	});
	const control = {
		registration: { scope: 'https://a.example/app/' },
		partition: 'p1',
	};
	const h = makeHarness('https://a.example/app/index', {
		control,
		partition: 'p1',
	});
	new ServiceWorkerModule(h.client).apply();
	assert.equal('__swControl' in h.g, false);
	assert.equal(capturedOwn, control);
});
