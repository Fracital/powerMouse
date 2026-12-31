import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebRTCWithHooks() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as WebRTCModule } from './src/inject/dom/modules/WebRTC.ts';
				export { setDeferredImpl } from './src/inject/dom/deferred';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
		banner: {
			js: `
				if (typeof globalThis.Document === 'undefined') {
					globalThis.Document = class Document {};
					Object.defineProperty(globalThis.Document.prototype, 'defaultView', {
						configurable: true,
						get() { return this._view ?? null; },
					});
				}
				if (typeof globalThis.MessagePort === 'undefined') {
					globalThis.MessagePort = class MessagePort { postMessage() {} };
				}
				if (typeof globalThis.Worker === 'undefined') {
					globalThis.Worker = class Worker { postMessage() {} };
				}
				if (typeof globalThis.Performance === 'undefined') {
					globalThis.Performance = class Performance { now() { return 0; } };
				}
				if (typeof globalThis.XMLHttpRequest === 'undefined') {
					globalThis.XMLHttpRequest = class XMLHttpRequest {
						open() {}
						send() {}
						get status() { return 0; }
						get responseText() { return ''; }
					};
				}
				globalThis.ownIterable = (x) => x;
				globalThis.isArray = Array.isArray;
				globalThis.ownMethodHelpers = () => ({});
			`,
		},
		plugins: [
			{
				name: 'webrtc-stubs',
				setup(build) {
					const stubs = [
						[/Module$/, 'Module'],
						[/modules\/Proxy$/, 'Proxy'],
						[/nativeErrors$/, 'nativeErrors'],
						[/ownCollections$/, 'ownCollections'],
						[/\.\.\/\.\.\/snapshot$/, 'snapshot'],
						[/\.\.\/snapshot$/, 'domSnapshot'],
						[/Client$/, 'Client'],
						[/deferred$/, 'deferred'],
						[/freshContext$/, 'freshContext'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							Proxy: `export default class ProxyModule {}`,
							nativeErrors: `export const withStack = (err) => err;`,
							ownCollections: `export class LazyWeakMap extends WeakMap {}`,
							snapshot: `
								export const bindDescriptors = () => {};
								export const EventSource = class {};
								export const fetch = () => {};
								export const Request = class {};
								export const Response = class {};
								export const URL = globalThis.URL;
								export const WebSocket = class {};
								export const XMLHttpRequestEventTarget = class {};
							`,
							domSnapshot: `
								export const DOMParser = class {};
								export const navigator = {};
								export const postMessage = () => {};
							`,
							Client: `export default class DocumentClient {}`,
							deferred: `
								let impl = () => { throw new Error('missing deferred'); };
								export function setDeferredImpl(fn) { impl = fn; }
								export function deferred(name) { return impl(name); }
							`,
							freshContext: `export function safeDeref(ref) { return ref.deref(); }`,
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
	standInClass: (mock) => mock,
};

class FakeDOMException extends Error {
	constructor(message, name) {
		super(message);
		this.name = name;
	}
}

function makeHarness() {
	let nativeEventCalls = 0;
	class FakeEventTarget {}
	class FakeEvent {}
	class FakePeerConnection extends FakeEventTarget {
		close() {
			return 'native-close';
		}
		get connectionState() {
			return 'native-state';
		}
	}
	class FakeDataChannel extends FakeEventTarget {
		send() {
			return 'native-send';
		}
	}
	class FakeDataChannelEvent extends FakeEvent {
		constructor(type, init) {
			super();
			nativeEventCalls++;
			this.type = type;
			this.channel = init?.channel;
			this.native = true;
		}
	}
	class FakeStatsReport {}
	class FakeScriptTransform {
		constructor(worker) {
			this.worker = worker;
		}
	}
	const doc = { _view: null };
	const g = {
		Array,
		Blob: globalThis.Blob,
		DOMException: FakeDOMException,
		Event: FakeEvent,
		EventTarget: FakeEventTarget,
		Map,
		MessageEvent: globalThis.MessageEvent,
		Object,
		Promise,
		TypeError,
		WeakRef,
		Worker: globalThis.Worker,
		performance: { now: () => 0 },
		setTimeout,
		structuredClone,
		RTCPeerConnection: FakePeerConnection,
		webkitRTCPeerConnection: FakePeerConnection,
		RTCDataChannel: FakeDataChannel,
		RTCDataChannelEvent: FakeDataChannelEvent,
		RTCStatsReport: FakeStatsReport,
		RTCRtpScriptTransform: FakeScriptTransform,
		document: doc,
	};
	doc._view = g;
	const client = {
		global: g,
		parent: g,
		names: { client: '__client' },
		getModule(Mod) {
			if (Mod.name === 'ProxyModule') return proxyModule;
			return null;
		},
	};
	return {
		g,
		client,
		FakePeerConnection,
		FakeDataChannel,
		getNativeEventCalls: () => nativeEventCalls,
	};
}

test('WebRTCModule installs lazy stand-ins, guards constructors, and defers rtcInstall until first use', async () => {
	const { WebRTCModule, setDeferredImpl } = await loadWebRTCWithHooks();
	const h = makeHarness();
	let installCalls = 0;
	let sharedTables = null;
	setDeferredImpl((name) => {
		if (name === 'rtcInstall') {
			return (ctx, save) => {
				installCalls++;
				sharedTables = ctx.shared;
				class InstalledPeer {
					constructor(cfg) {
						this.cfg = cfg;
						Object.setPrototypeOf(
							this,
							ctx.standIns.RTCPeerConnection.prototype,
						);
						ctx.shared.peers.set(this, {
							close: { value: () => 'custom-close' },
						});
					}
				}
				const made = {
					RTCPeerConnection: InstalledPeer,
					RTCDataChannelEvent: class InstalledEvent {
						constructor(type, init) {
							this.type = type;
							this.channel = init.channel;
							this.installed = true;
						}
					},
					RTCRtpScriptTransform: (_t, args) => ({ wrapped: args[0] }),
					frames: () => 'frames-ok',
				};
				save(made);
				return made;
			};
		}
		throw new Error('unexpected deferred: ' + name);
	});

	new WebRTCModule(h.client).apply();
	assert.equal(installCalls, 0);
	assert.equal(h.g.webkitRTCPeerConnection, h.g.RTCPeerConnection);

	// DataChannel and StatsReport constructors throw Illegal invocation
	assert.throws(() => new h.g.RTCDataChannel(), {
		name: 'TypeError',
		message: 'Illegal invocation',
	});
	assert.throws(() => new h.g.RTCStatsReport(), {
		name: 'TypeError',
		message: 'Illegal invocation',
	});

	// Unknown channel in RTCDataChannelEvent goes to native constructor without installing rtcStack
	const nativeEv = new h.g.RTCDataChannelEvent('datachannel', {
		channel: {},
	});
	assert.equal(nativeEv.native, true);
	assert.equal(h.getNativeEventCalls(), 1);
	assert.equal(installCalls, 0);

	// Constructing RTCPeerConnection lazily installs rtcStack once and reuses it
	const fakePeer = {};
	const pc = new h.g.RTCPeerConnection({ iceServers: [] });
	assert.equal(installCalls, 1);
	assert.ok(sharedTables);
	assert.equal(pc.close(), 'custom-close');
	// Missing getter returns undefined on stand-in object
	assert.equal(pc.connectionState, undefined);
	// Foreign receiver falls through to native prototype method
	assert.equal(
		h.g.RTCPeerConnection.prototype.close.call(new h.FakePeerConnection()),
		'native-close',
	);
	void fakePeer;

	// Registered channel triggers installed RTCDataChannelEvent
	const ourChannel = {};
	sharedTables.channels.set(ourChannel, {});
	const installedEv = new h.g.RTCDataChannelEvent('datachannel', {
		channel: ourChannel,
	});
	assert.equal(installedEv.installed, true);
	assert.equal(h.getNativeEventCalls(), 1);

	// loadEncodedFrames and RTCRtpScriptTransform reuse the same install
	assert.equal(h.client.loadEncodedFrames(), 'frames-ok');
	assert.deepEqual(new h.g.RTCRtpScriptTransform('w'), { wrapped: 'w' });
	assert.equal(installCalls, 1);
});
