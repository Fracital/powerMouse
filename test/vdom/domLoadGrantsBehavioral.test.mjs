import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleLoadGrants() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export * from './src/inject/dom/loadGrants.ts';
				export {
					IDENTITY_READ,
					LOAD_CHANNEL,
					LOAD_HEADER,
					NAVIGATION_STAYED,
					SW_REVIVE,
				} from './src/transport/messages';
			`,
			resolveDir: repoRoot,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-loadgrants-deps',
				setup(build) {
					build.onResolve({ filter: /^\.\/Client$/ }, () => ({
						path: 'stub-client',
						namespace: 'stub-client',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-client' }, () => ({
						contents: `export function addDocumentOpenListener() {}`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\/deferred$/ }, () => ({
						path: 'stub-deferred',
						namespace: 'stub-deferred',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-deferred' }, () => ({
						contents: `export function deferred() { return () => false; }`,
						loader: 'js',
					}));
					build.onResolve({ filter: /^\.\/seenImageNatives$/ }, () => ({
						path: 'stub-sin',
						namespace: 'stub-sin',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-sin' }, () => ({
						contents: `export const seenImageNatives = null;`,
						loader: 'js',
					}));
				},
			},
		],
	});
	return result.outputFiles[0].text;
}

async function withFakeGlobals(href, fn) {
	const keys = [
		'navigator',
		'location',
		'ServiceWorker',
		'MessagePort',
		'MessageChannel',
		'EventTarget',
		'MessageEvent',
		'addEventListener',
	];
	const saved = Object.fromEntries(
		keys.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]),
	);

	const workerPosts = [];
	const listeners = {};
	const channels = [];

	class FakeEventTarget {
		addEventListener(type, cb) {
			(listeners[type] ??= []).push({ target: this, cb });
		}
	}
	class FakePort {
		constructor() {
			this.posts = [];
			this.started = false;
			this.closed = false;
			this.msgListeners = [];
		}
		addEventListener(type, cb) {
			if (type === 'message') this.msgListeners.push(cb);
		}
		postMessage(msg) {
			this.posts.push(msg);
		}
		start() {
			this.started = true;
		}
		close() {
			this.closed = true;
		}
		emitMessage(data) {
			const ev = new FakeMessageEvent(data);
			for (const entry of listeners.message ?? []) {
				if (entry.target === this) entry.cb(ev);
			}
		}
	}
	class FakeChannel {
		constructor() {
			this._p1 = new FakePort();
			this._p2 = new FakePort();
			channels.push(this);
		}
		get port1() {
			return this._p1;
		}
		get port2() {
			return this._p2;
		}
	}
	class FakeMessageEvent {
		constructor(d) {
			this._data = d;
		}
		get data() {
			return this._data;
		}
	}
	class FakeServiceWorker {
		postMessage(msg, transfer) {
			workerPosts.push({ msg, transfer });
		}
	}
	const controller = new FakeServiceWorker();
	const swContainer = Object.assign(new FakeEventTarget(), {
		get controller() {
			return controller;
		},
	});
	// Define controller getter on prototype so Reflect.getOwnPropertyDescriptor finds it
	Object.defineProperty(FakeEventTarget.prototype, 'controller', {
		configurable: true,
		get() {
			return controller;
		},
	});

	Object.defineProperty(globalThis, 'ServiceWorker', {
		configurable: true,
		value: FakeServiceWorker,
	});
	Object.defineProperty(globalThis, 'MessagePort', {
		configurable: true,
		value: FakePort,
	});
	Object.defineProperty(globalThis, 'MessageChannel', {
		configurable: true,
		value: FakeChannel,
	});
	Object.defineProperty(globalThis, 'EventTarget', {
		configurable: true,
		value: FakeEventTarget,
	});
	Object.defineProperty(globalThis, 'MessageEvent', {
		configurable: true,
		value: FakeMessageEvent,
	});
	Object.defineProperty(globalThis, 'navigator', {
		configurable: true,
		value: { serviceWorker: swContainer },
	});
	Object.defineProperty(globalThis, 'location', {
		configurable: true,
		value: new URL(href),
	});
	Object.defineProperty(globalThis, 'addEventListener', {
		configurable: true,
		value(type, cb) {
			(listeners[type] ??= []).push({ target: globalThis, cb });
		},
	});

	try {
		const code = await bundleLoadGrants();
		const mod = await import(
			`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
		);
		await fn({ mod, workerPosts, channels, listeners, swContainer });
	} finally {
		delete FakeEventTarget.prototype.controller;
		for (const [k, desc] of Object.entries(saved)) {
			if (desc) Object.defineProperty(globalThis, k, desc);
			else delete globalThis[k];
		}
	}
}

test('initLoads opens LOAD_CHANNEL, announces loadFetch, and handles IDENTITY_READ/NAVIGATION_STAYED', async () => {
	await withFakeGlobals(
		'https://proxy.test/stomp/k1/html/https%3A%2F%2Fa.test%2F',
		async ({ mod, workerPosts, channels }) => {
			const hostMsgs = [];
			const fetchCalls = [];
			const client = {
				directory: '/stomp/k1/',
				isDOM: true,
				names: { client: '__c' },
				global: globalThis,
				postToHost: (m) => hostMsgs.push(m),
				nativeFetch: (url, init) => {
					fetchCalls.push({ url, init });
					return Promise.resolve('ok');
				},
				routedFetch: () => Promise.resolve('routed'),
			};

			mod.initLoads(client);
			assert.equal(workerPosts.length, 1);
			assert.deepEqual(workerPosts[0].msg[mod.LOAD_CHANNEL], {
				directory: '/stomp/k1/',
			});
			const port1 = channels[0].port1;
			assert.equal(port1.started, true);

			// loadFetch announces grant and attaches LOAD_HEADER
			const out = await mod.loadFetch(
				client,
				'https://proxy.test/stomp/k1/bin/x',
				'image no-cors',
				{ headers: { accept: 'image/*' } },
			);
			assert.equal(out, 'ok');
			const announced = port1.posts[0];
			assert.equal(announced.url, 'https://proxy.test/stomp/k1/bin/x');
			assert.equal(announced.load, 'image no-cors');
			assert.equal(
				fetchCalls[0].init.headers[mod.LOAD_HEADER],
				announced.token,
			);
			assert.equal(fetchCalls[0].init.headers.accept, 'image/*');

			// crossCarried prefixes '^' and about:blank subclient clears referrer
			await mod.loadFetch(
				{
					crossCarried: true,
					global: { location: { href: 'about:blank' } },
					routedFetch: () => Promise.resolve('nope'),
				},
				'https://proxy.test/stomp/k1/bin/y',
				'script cors',
			);
			assert.equal(port1.posts[1].load, '^script cors');
			assert.equal(fetchCalls[1].init.referrer, '');

			// IDENTITY_READ delivered once
			const heard = [];
			mod
				.loadSource()
				.expect(announced.token, (status, body) =>
					heard.push({ status, body }),
				);
			port1.emitMessage({
				[mod.IDENTITY_READ]: {
					token: announced.token,
					status: 200,
					body: '{"ok":true}',
				},
			});
			port1.emitMessage({
				[mod.IDENTITY_READ]: {
					token: announced.token,
					status: 500,
					body: 'dup',
				},
			});
			assert.deepEqual(heard, [{ status: 200, body: '{"ok":true}' }]);

			// NAVIGATION_STAYED forwarded to host
			port1.emitMessage(mod.NAVIGATION_STAYED);
			assert.deepEqual(hostMsgs, [{ [mod.NAVIGATION_STAYED]: true }]);
		},
	);
});

test('initLoads handles trusted SW_REVIVE retell and trusted pagehide close', async () => {
	await withFakeGlobals(
		'https://proxy.test/stomp/k1/html/https%3A%2F%2Fa.test%2F',
		async ({ mod, workerPosts, channels, listeners, swContainer }) => {
			const client = {
				directory: '/stomp/k1/',
				isDOM: true,
				names: { client: '__c' },
				global: globalThis,
				nativeFetch: () => Promise.resolve('ok'),
				routedFetch: () => Promise.resolve('routed'),
			};
			mod.initLoads(client);
			await mod.loadFetch(
				client,
				'https://proxy.test/stomp/k1/bin/z',
				'fetch cors',
			);

			const reviveEntry = listeners.message.find(
				(l) => l.target === swContainer,
			);
			// Untrusted revive ignored
			reviveEntry.cb({
				isTrusted: false,
				data: { [mod.SW_REVIVE]: { load: 'nonce-1' } },
			});
			assert.equal(workerPosts.length, 1);

			// Trusted revive opens new channel carrying nonce
			const fakeEv = {
				isTrusted: true,
				_data: { [mod.SW_REVIVE]: { load: 'nonce-1' } },
			};
			reviveEntry.cb(fakeEv);
			assert.equal(workerPosts.length, 2);
			assert.deepEqual(workerPosts[1].msg[mod.LOAD_CHANNEL], {
				directory: '/stomp/k1/',
				answer: 'nonce-1',
			});

			// First message on replacement port switches active port and retells recent
			channels[1].port1.emitMessage({ ready: true });
			assert.equal(channels[1].port1.posts.length, 1);
			assert.equal(
				channels[1].port1.posts[0].url,
				'https://proxy.test/stomp/k1/bin/z',
			);

			// Trusted non-persisted pagehide closes port
			const hideEntry = listeners.pagehide.find((l) => l.target === globalThis);
			hideEntry.cb({ isTrusted: true, persisted: false });
			assert.equal(channels[1].port1.closed, true);
		},
	);
});
