import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as WebSocketModule } from './src/inject/modules/WebSocket.ts';
				export {
					default as WebTransportModule,
					now,
					random,
					later,
					cancel,
					bufferLength,
					isView,
				} from './src/inject/modules/WebTransport.ts';
				export { socketParts } from './src/inject/socketParts';
				export { webTransportParts } from './src/inject/webTransportParts';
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
				name: 'ws-wt-stubs',
				setup(build) {
					const stubs = [
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/ownCollections$/, 'ownCollections'],
						[/socketParts$/, 'socketParts'],
						[/webTransportParts$/, 'webTransportParts'],
						[/MixedContent$/, 'MixedContent'],
						[/\.\/Proxy$/, 'Proxy'],
					];
					for (const [filter, path] of stubs) {
						build.onResolve({ filter }, () => ({ path, namespace: 'stub' }));
					}
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
						const defs = {
							Client: `export default class Client {}`,
							Module: `export default class Module { constructor(client) { this.client = client; } }`,
							ownCollections: `export class LazyWeakSet extends WeakSet {}`,
							socketParts: `export const socketParts = { standIns: null };`,
							webTransportParts: `export const webTransportParts = { standIn: null };`,
							MixedContent: `export default class MixedContentModule {}`,
							Proxy: `
								export default class ProxyModule {}
								export function classConstant(target, name, value) {
									Object.defineProperty(target, name, { value, enumerable: true, configurable: true });
								}
								export function onEventTarget(proto, name) {
									Object.defineProperty(proto, 'on' + name, {
										get() { return this['_on' + name] ?? null; },
										set(v) { this['_on' + name] = v; },
										configurable: true,
									});
								}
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

test('WebSocketModule proxies WebSocket and WebSocketStream through lazy socketParts', async () => {
	const { WebSocketModule, socketParts } = await loadModules();

	const events = [];
	const streamCloseCalls = [];
	let standInsCalls = 0;

	class NativeWebSocket extends EventTarget {
		static CONNECTING = 0;
		static OPEN = 1;
		static CLOSING = 2;
		static CLOSED = 3;
	}
	class NativeWebSocketStream {}

	socketParts.standIns = () => {
		standInsCalls++;
		return {
			open(client, NativeCtor, mixedContent, instances, origin, self, args) {
				events.push({
					kind: 'open',
					origin,
					args,
					isNative: NativeCtor === NativeWebSocket,
				});
				instances.add(self);
				return {
					url: String(args[0]),
					closed: false,
					closeRequest: false,
					buffered: 42,
					binaryType: 'blob',
					socket: {
						protocol: 'chat',
						extensions: 'permessage-deflate',
						readyState: 1,
					},
				};
			},
			send(state, self, data) {
				events.push({
					kind: 'send',
					data,
					url: state.url,
					same: self instanceof FakeProxyWS,
				});
			},
			close(state, args) {
				events.push({ kind: 'close', args, url: state.url });
				state.closeRequest = true;
			},
			stream(wsProxy, streamInstances, self, args) {
				streamInstances.add(self);
				return {
					url: String(args[0]),
					opened: Promise.resolve({ protocol: 'chat' }),
					closed: Promise.resolve({ closeCode: 1000, reason: '' }),
					socket: {
						close(...closeArgs) {
							streamCloseCalls.push(closeArgs);
						},
					},
				};
			},
		};
	};

	let FakeProxyWS;
	const mirrored = [];
	const proxyModule = {
		standInClass(mockClass) {
			if (mockClass.name === 'MockWebSocket') FakeProxyWS = mockClass;
			return mockClass;
		},
		mirrorClass(nativeClass, proxyClass, instances) {
			mirrored.push({ nativeClass, proxyClass, instances });
		},
	};

	const realm = {
		WebSocket: NativeWebSocket,
		WebSocketStream: NativeWebSocketStream,
	};
	const client = {
		global: realm,
		url: { url: new URL('https://example.test/page') },
		getModule(mod) {
			return mod.name === 'ProxyModule' ? proxyModule : { isMixed: true };
		},
	};

	new WebSocketModule(client).apply();

	// Lazy: parts() must not be instantiated during apply()
	assert.equal(standInsCalls, 0);
	assert.equal(realm.WebSocket.CONNECTING, 0);
	assert.equal(realm.WebSocket.OPEN, 1);
	assert.equal(realm.WebSocket.CLOSING, 2);
	assert.equal(realm.WebSocket.CLOSED, 3);
	assert.equal('onopen' in realm.WebSocket.prototype, true);
	assert.equal('onmessage' in realm.WebSocket.prototype, true);
	assert.equal('onerror' in realm.WebSocket.prototype, true);
	assert.equal('onclose' in realm.WebSocket.prototype, true);
	assert.equal(mirrored.length, 2);

	const ws = new realm.WebSocket('wss://example.test/sock', 'chat');
	assert.equal(standInsCalls, 1);
	assert.equal(ws.url, 'wss://example.test/sock');
	assert.equal(ws.protocol, 'chat');
	assert.equal(ws.extensions, 'permessage-deflate');
	assert.equal(ws.readyState, 1);
	assert.equal(ws.bufferedAmount, 42);
	assert.equal(ws.binaryType, 'blob');
	ws.binaryType = 'arraybuffer';
	assert.equal(ws.binaryType, 'arraybuffer');
	ws.binaryType = 'invalid';
	assert.equal(ws.binaryType, 'arraybuffer');

	ws.send('hello');
	ws.close(1000, 'bye');
	// After closeRequest with own readyState OPEN, readyState reports CLOSING
	assert.equal(ws.readyState, 2);

	assert.deepEqual(events[0], {
		kind: 'open',
		origin: 'https://example.test',
		args: ['wss://example.test/sock', 'chat'],
		isNative: true,
	});
	assert.deepEqual(events[1], {
		kind: 'send',
		data: 'hello',
		url: 'wss://example.test/sock',
		same: true,
	});
	assert.deepEqual(events[2], {
		kind: 'close',
		args: [1000, 'bye'],
		url: 'wss://example.test/sock',
	});

	// WebSocketStream close() code normalization
	const stream = new realm.WebSocketStream('wss://example.test/stream');
	assert.equal(standInsCalls, 1);
	assert.equal(stream.url, 'wss://example.test/stream');
	stream.close({ closeCode: 4001, reason: 'custom' });
	stream.close({ reason: 'reason-only' });
	stream.close();
	assert.deepEqual(streamCloseCalls, [
		[4001, 'custom'],
		[1000, 'reason-only'],
		[],
	]);

	// Absent WebSocketStream stays absent
	const realmNoStream = { WebSocket: NativeWebSocket };
	new WebSocketModule({
		global: realmNoStream,
		url: { url: new URL('https://example.test/') },
		getModule(mod) {
			return mod.name === 'ProxyModule' ? proxyModule : null;
		},
	}).apply();
	assert.equal('WebSocketStream' in realmNoStream, false);
});

test('WebTransportModule exports native helpers, skips when absent, and initializes lazily', async () => {
	const {
		WebTransportModule,
		webTransportParts,
		now,
		random,
		later,
		cancel,
		bufferLength,
		isView,
	} = await loadModules();

	assert.equal(now, Date.now);
	assert.equal(random, Math.random);
	assert.equal(later, setTimeout);
	assert.equal(cancel, clearTimeout);
	assert.equal(bufferLength.call(new ArrayBuffer(8)), 8);
	assert.equal(isView(new Uint8Array(4)), true);
	assert.equal(isView({}), false);

	const proxyModule = {
		wrapFunction: (native, wrap) =>
			function (...args) {
				return wrap(native, this, args, new.target);
			},
	};

	// Early return when WebTransport is absent
	const insecureGlobal = {};
	new WebTransportModule({
		global: insecureGlobal,
		getModule: () => proxyModule,
	}).apply();
	assert.equal('WebTransport' in insecureGlobal, false);

	// Lazy single initialization of webTransportParts.standIn
	let initCalls = 0;
	const calls = [];
	class NativeWebTransport {}
	webTransportParts.standIn = () => (client, Native, pm) => {
		initCalls++;
		assert.equal(Native, NativeWebTransport);
		assert.equal(pm, proxyModule);
		return (args, newTarget) => {
			calls.push({ args, hasNewTarget: Boolean(newTarget) });
			return { url: args[0] };
		};
	};

	const secureGlobal = { WebTransport: NativeWebTransport };
	new WebTransportModule({
		global: secureGlobal,
		getModule: () => proxyModule,
	}).apply();
	assert.equal(initCalls, 0);

	const wt1 = new secureGlobal.WebTransport('https://example.test/wt1');
	const wt2 = new secureGlobal.WebTransport('https://example.test/wt2');
	assert.equal(initCalls, 1);
	assert.deepEqual(wt1, { url: 'https://example.test/wt1' });
	assert.deepEqual(wt2, { url: 'https://example.test/wt2' });
	assert.deepEqual(calls, [
		{ args: ['https://example.test/wt1'], hasNewTarget: true },
		{ args: ['https://example.test/wt2'], hasNewTarget: true },
	]);
});
