import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadCookieStoreWithHooks() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as CookieStoreModule } from './src/inject/dom/modules/CookieStore.ts';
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
				name: 'cookie-store-stubs',
				setup(build) {
					const stubs = [
						[/server\/Cookies$/, 'serverCookies'],
						[/inject\/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/nativeErrors$/, 'nativeErrors'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
						[/\.\/Cookies$/, 'Cookies'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							serverCookies: `export function isSecureURL(u) { return u.protocol === 'https:'; }`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							nativeErrors: `export const withStack = (err) => err;`,
							Client: `export default class DocumentClient {}`,
							deferred: `
								let impl = () => { throw new Error('missing deferred'); };
								export function setDeferredImpl(fn) { impl = fn; }
								export function deferred(name) { return impl(name); }
							`,
							Cookies: `export class CookiesModule {}`,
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

class FakeDOMException extends Error {
	constructor(message, name) {
		super(message);
		this.name = name;
	}
}

function makeHarness(urlStr = 'https://a.example/page#section') {
	const storeListeners = [];
	const nativeCalls = [];
	class FakeEvent {
		constructor(type, init = {}) {
			this.type = type;
			this.init = init;
			this.stopped = false;
			this.isTrusted = !!init.isTrusted;
		}
		stopImmediatePropagation() {
			this.stopped = true;
		}
	}
	class FakeEventTarget {
		addEventListener(type, fn, capture) {
			storeListeners.push({ type, fn, capture: !!capture });
		}
		dispatchEvent() {
			return true;
		}
	}
	class FakeCookieStore extends FakeEventTarget {
		async get(name) {
			nativeCalls.push(['get', name]);
			return 'native-get';
		}
		async getAll(name) {
			nativeCalls.push(['getAll', name]);
			return ['native-all'];
		}
		async set(k, v) {
			nativeCalls.push(['set', k, v]);
		}
		async delete(k) {
			nativeCalls.push(['delete', k]);
		}
	}
	class FakeCookieChangeEvent extends FakeEvent {}

	const store = new FakeCookieStore();
	const g = {
		DOMException: FakeDOMException,
		Event: FakeEvent,
		EventTarget: FakeEventTarget,
		CookieStore: FakeCookieStore,
		CookieChangeEvent: FakeCookieChangeEvent,
		closed: false,
	};
	Object.defineProperty(g, 'cookieStore', {
		configurable: true,
		enumerable: true,
		get() {
			return store;
		},
	});
	const changeListeners = new Set();
	let recordedWrites = 0;
	const cookies = {
		changeListeners,
		crossSite: false,
		recordWrites() {
			recordedWrites++;
		},
		jarCookies: async () => [{ id: 'a=1', name: 'a', value: '1' }],
		store: () => {},
	};
	const parsed = new URL(urlStr);
	const client = {
		global: g,
		url: { url: parsed, toString: () => parsed.href },
		sandboxedOpaque: false,
		getModule(Mod) {
			if (Mod.name === 'ProxyModule') return proxyModule;
			if (Mod.name === 'CookiesModule') return cookies;
			return null;
		},
	};
	return {
		g,
		store,
		cookies,
		client,
		storeListeners,
		nativeCalls,
		FakeCookieStore,
		FakeEvent,
		getRecordedWrites: () => recordedWrites,
	};
}

test('CookieStoreModule removes CookieStore globals on insecure HTTP origins', async () => {
	const { CookieStoreModule } = await loadCookieStoreWithHooks();
	const h = makeHarness('http://insecure.example/page');
	new CookieStoreModule(h.client).apply();
	assert.equal('cookieStore' in h.g, false);
	assert.equal('CookieStore' in h.g, false);
	assert.equal('CookieChangeEvent' in h.g, false);
});

test('CookieStoreModule delegates jar methods, drops trusted browser change events, checks opaque/closed, and emits jar changes', async () => {
	const { CookieStoreModule, setDeferredImpl } =
		await loadCookieStoreWithHooks();
	const h = makeHarness('https://a.example/page#frag');
	let capturedOpts = null;
	let changeCalls = 0;
	setDeferredImpl((name) => {
		if (name === 'cookieStoreMethods') {
			return (opts) => {
				capturedOpts = opts;
				return {
					methods: {
						get: async (args) => {
							const err = opts.refused('get');
							if (err) throw err;
							return { got: args[0], host: opts.host() };
						},
						getAll: async () => ['jar-all'],
						set: async () => 'jar-set',
						delete: async () => 'jar-del',
					},
				};
			};
		}
		if (name === 'cookieChanges') {
			return (ctx) => {
				changeCalls++;
				assert.equal(ctx.store, h.store);
			};
		}
		throw new Error('unexpected deferred: ' + name);
	});

	new CookieStoreModule(h.client).apply();

	// No capture listener is registered until cookieStore is first read
	assert.equal(h.storeListeners.length, 0);
	assert.equal(h.g.cookieStore, h.store);
	assert.equal(h.storeListeners.length, 1);
	assert.equal(h.getRecordedWrites(), 1);

	// Trusted browser change events are stopped; untrusted ones pass through
	const changeListener = h.storeListeners[0];
	assert.equal(changeListener.type, 'change');
	assert.equal(changeListener.capture, true);
	const trusted = new h.FakeEvent('change', { isTrusted: true });
	const untrusted = new h.FakeEvent('change', { isTrusted: false });
	changeListener.fn(trusted);
	changeListener.fn(untrusted);
	assert.equal(trusted.stopped, true);
	assert.equal(untrusted.stopped, false);

	// Wait for initial jar seed, then trigger a jar change listener
	await new Promise((r) => setImmediate(r));
	for (const fn of h.cookies.changeListeners) fn();
	assert.equal(changeCalls, 1);

	// Methods delegate to deferred cookieStoreMethods for this store
	assert.deepEqual(await h.store.get('sid'), {
		got: 'sid',
		host: 'a.example',
	});
	assert.deepEqual(await h.store.getAll(), ['jar-all']);
	assert.equal(
		capturedOpts.refuseURL(new URL('https://a.example/page#other')),
		null,
	);
	assert.equal(
		capturedOpts.refuseURL(new URL('https://b.example/other')),
		'URL must match the document URL',
	);

	// Opaque origin refuses via SecurityError
	h.client.sandboxedOpaque = true;
	await assert.rejects(() => h.store.get('sid'), { name: 'SecurityError' });
	h.client.sandboxedOpaque = false;

	// Other receivers fall through to native prototype methods
	const otherStore = new h.FakeCookieStore();
	assert.equal(await otherStore.get('k'), 'native-get');
	assert.deepEqual(h.nativeCalls, [['get', 'k']]);

	// Closed window returns null from cookieStore getter
	h.g.closed = true;
	assert.equal(h.g.cookieStore, null);
});
