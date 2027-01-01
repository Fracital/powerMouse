import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebSocketModule() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { default as WebSocketModule } from './src/inject/modules/WebSocket.ts';
				export { socketParts } from './src/inject/socketParts';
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
				name: 'ws-mod-stubs',
				setup(build) {
					const stubs = [
						[/Client$/, 'Client'],
						[/Module$/, 'Module'],
						[/ownCollections$/, 'ownCollections'],
						[/socketParts$/, 'socketParts'],
						[/\.\/MixedContent$/, 'MixedContent'],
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
							MixedContent: `export default class MixedContentModule {}`,
							Proxy: `
								export default class ProxyModule {}
								export const classConstant = (cls, k, v) => { cls[k] = v; };
								export const onEventTarget = () => {};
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

test('WebSocketModule proxies readyState, binaryType, send, close, and lazily loads socketParts once', async () => {
	const { WebSocketModule, socketParts } = await loadWebSocketModule();
	let standInLoads = 0;
	const state = {
		url: 'wss://ws.example/chat',
		closed: false,
		closeRequest: false,
		buffered: 42,
		binaryType: 'blob',
		socket: {
			protocol: 'proto-1',
			extensions: 'permessage-deflate',
			readyState: 1,
		},
	};
	const sent = [];
	const closedArgs = [];
	socketParts.standIns = () => {
		standInLoads++;
		return {
			open: () => state,
			send: (_s, _ws, data) => sent.push(data),
			close: (_s, args) => closedArgs.push(args),
		};
	};

	class NativeWebSocket {
		static CONNECTING = 0;
		static OPEN = 1;
		static CLOSING = 2;
		static CLOSED = 3;
	}
	const realm = { WebSocket: NativeWebSocket };
	const proxyModule = {
		standInClass: (mock) => mock,
		mirrorClass: (_native, proxy) => {
			realm.WebSocket = proxy;
		},
	};
	const client = {
		global: realm,
		url: { url: new URL('https://ws.example/') },
		getModule: (ctor) => (ctor.name === 'ProxyModule' ? proxyModule : null),
	};

	new WebSocketModule(client).apply();
	assert.equal(standInLoads, 0);
	assert.equal(realm.WebSocket.CONNECTING, 0);
	assert.equal(realm.WebSocket.OPEN, 1);
	assert.equal(realm.WebSocket.CLOSING, 2);
	assert.equal(realm.WebSocket.CLOSED, 3);

	const ws = new realm.WebSocket('wss://ws.example/chat');
	assert.equal(standInLoads, 1);
	assert.equal(ws.url, 'wss://ws.example/chat');
	assert.equal(ws.protocol, 'proto-1');
	assert.equal(ws.extensions, 'permessage-deflate');
	assert.equal(ws.bufferedAmount, 42);
	assert.equal(ws.readyState, 1);

	// closeRequest transitions OPEN -> CLOSING; state.closed forces CLOSED.
	state.closeRequest = true;
	assert.equal(ws.readyState, 2);
	state.socket.readyState = 3;
	assert.equal(ws.readyState, 3);
	state.socket.readyState = 1;
	state.closed = true;
	assert.equal(ws.readyState, 3);

	// binaryType accepts only 'blob' and 'arraybuffer' (coerced to string).
	ws.binaryType = 'arraybuffer';
	assert.equal(ws.binaryType, 'arraybuffer');
	ws.binaryType = 'invalid';
	assert.equal(ws.binaryType, 'arraybuffer');
	ws.binaryType = { toString: () => 'blob' };
	assert.equal(ws.binaryType, 'blob');

	ws.send('hi');
	ws.close(1000, 'bye');
	assert.deepEqual(sent, ['hi']);
	assert.deepEqual(closedArgs, [[1000, 'bye']]);
	assert.equal(standInLoads, 1);
});
