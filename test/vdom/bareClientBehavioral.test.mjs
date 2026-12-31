import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadBareClient() {
	const stubs = {
		'@mercuryworkshop/proxy-transports':
			'export class BareCompatibleClient { constructor(t) { this.transport = t; } }',
		'../transport/RemoteTransport':
			'export default class RemoteTransport { constructor(p) { this.port = p; } }',
		'./nativeErrors': `
			export function failsToParse(client, url) {
				try {
					new URL(url, client.baseHref);
					return false;
				} catch {
					return true;
				}
			}
			export function withStack(e) { return e; }
		`,
	};
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/inject/bareClient.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-bare-client-deps',
				setup(build) {
					build.onResolve({ filter: /.*/ }, (args) => {
						if (Object.hasOwn(stubs, args.path)) {
							return { path: args.path, namespace: 'stub' };
						}
						return null;
					});
					build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => ({
						contents: stubs[args.path],
						loader: 'js',
					}));
				},
			},
		],
	});
	const code = result.outputFiles[0].text;
	const encoded = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${encoded}`);
}

function makeFakeSocket() {
	const socket = new EventTarget();
	socket.readyState = 1;
	socket.protocol = 'chat';
	socket.extensions = '';
	socket.sent = [];
	socket.closedArgs = null;
	socket.send = (data) => {
		socket.sent.push(data);
		return Promise.resolve();
	};
	socket.close = (code, reason) => {
		socket.closedArgs = { code, reason };
	};
	return socket;
}

function makeClient() {
	const calls = [];
	const socket = makeFakeSocket();
	const client = {
		baseHref: 'https://app.example/page',
		partition: '^https://top.example',
		global: globalThis,
		userAgentIdentity: {
			userAgent: 'TestUA/1.0',
			brands: [{ brand: 'Chromium', version: '150' }],
			mobile: false,
			uaPlatform: 'Linux',
		},
		bare: {
			createWebSocket(url, protocols, headers) {
				calls.push({ url, protocols, headers });
				return socket;
			},
		},
	};
	return { client, calls, socket };
}

class FakeNativeWebSocket {
	constructor(url) {
		this.url = url;
	}
	close() {}
}

test('socketStandIns.open upgrades http to ws, validates subprotocols, and sends headers', async () => {
	const { socketStandIns } = await loadBareClient();
	const { client, calls } = makeClient();
	const instances = new Set();

	const state = socketStandIns.open(
		client,
		FakeNativeWebSocket,
		undefined,
		instances,
		'https://app.example',
		new EventTarget(),
		['http://api.example/ws', ['chat', 'v2']],
	);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].url.href, 'ws://api.example/ws');
	assert.deepEqual(calls[0].protocols, ['chat', 'v2']);
	assert.equal(state.url, 'ws://api.example/ws');

	const headers = new Map(calls[0].headers);
	assert.equal(headers.get('Origin'), 'https://app.example');
	assert.equal(headers.get('User-Agent'), 'TestUA/1.0');
	assert.equal(headers.get('Sec-CH-UA'), '"Chromium";v="150"');
	assert.equal(headers.get('Sec-CH-UA-Mobile'), '?0');
	assert.equal(headers.get('Sec-CH-UA-Platform'), '"Linux"');
	assert.equal(headers.get('$stomp$partition'), 'https://top.example');

	// Invalid subprotocol throws SyntaxError.
	assert.throws(
		() =>
			socketStandIns.open(
				client,
				FakeNativeWebSocket,
				undefined,
				instances,
				'https://app.example',
				new EventTarget(),
				['wss://api.example/ws', ['bad protocol']],
			),
		(err) => err.name === 'SyntaxError' && err.message.includes('invalid'),
	);

	// Duplicate subprotocol throws SyntaxError.
	assert.throws(
		() =>
			socketStandIns.open(
				client,
				FakeNativeWebSocket,
				undefined,
				instances,
				'https://app.example',
				new EventTarget(),
				['wss://api.example/ws', ['dup', 'dup']],
			),
		(err) => err.name === 'SyntaxError' && err.message.includes('duplicated'),
	);
});

test('socketStandIns.send tracks UTF-8 bufferedAmount and converts lone surrogates', async () => {
	const { socketStandIns } = await loadBareClient();
	const { client, socket } = makeClient();
	const state = socketStandIns.open(
		client,
		FakeNativeWebSocket,
		undefined,
		new Set(),
		'https://app.example',
		new EventTarget(),
		['wss://api.example/ws'],
	);

	socketStandIns.send(state, socket, 'hi\uD800');
	assert.equal(socket.sent.length, 1);
	assert.equal(socket.sent[0], 'hi\uFFFD');
	assert.equal(state.buffered, 5);

	// Symbol cannot be converted to DOMString.
	assert.throws(
		() => socketStandIns.send(state, socket, Symbol('x')),
		TypeError,
	);
});

test('socketStandIns.close validates code and UTF-8 reason length', async () => {
	const { socketStandIns } = await loadBareClient();
	const { client, socket } = makeClient();
	const state = socketStandIns.open(
		client,
		FakeNativeWebSocket,
		undefined,
		new Set(),
		'https://app.example',
		new EventTarget(),
		['wss://api.example/ws'],
	);

	assert.throws(
		() => socketStandIns.close(state, [1001]),
		(err) => err.name === 'InvalidAccessError',
	);
	assert.throws(
		() => socketStandIns.close(state, [1000, 'a'.repeat(124)]),
		(err) => err.name === 'SyntaxError',
	);

	socket.dispatchEvent(new Event('open'));
	socketStandIns.close(state, [1000.9, 'bye']);
	await state.opened;
	await Promise.resolve();
	assert.deepEqual(socket.closedArgs, { code: 1000, reason: 'bye' });
	const prevCloseEvent = globalThis.CloseEvent;
	globalThis.CloseEvent = class CloseEvent extends Event {
		constructor(type, init = {}) {
			super(type);
			this.code = init.code ?? 0;
			this.reason = init.reason ?? '';
			this.wasClean = init.wasClean ?? false;
		}
	};
	try {
		socket.dispatchEvent(
			new globalThis.CloseEvent('close', {
				code: 1000,
				reason: 'bye',
				wasClean: true,
			}),
		);
	} finally {
		globalThis.CloseEvent = prevCloseEvent;
	}
});
