import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entryPoint) {
	const result = await build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('RpcHelper handles round-trip, __proto__/unknown methods, handler errors, timeouts, abort, and settled', async () => {
	const { RpcHelper } = await loadModule('src/transport/rpc.ts');

	let toClient = () => {};
	let failNextSend = false;

	const server = new RpcHelper(
		{
			echo: async (x) => [`echo:${x}`, []],
			syncThrow: () => {
				throw new Error('sync boom');
			},
			asyncReject: async () => {
				throw new Error('async boom');
			},
			hang: () => new Promise(() => {}),
		},
		'test-rpc',
		(msg) => toClient(msg),
	);

	const client = new RpcHelper({}, 'test-rpc', (msg) => {
		if (failNextSend) {
			failNextSend = false;
			throw new Error('send boom');
		}
		server.receive(msg);
	});
	toClient = (msg) => client.receive(msg);

	assert.equal(await client.call('echo', 'hi'), 'echo:hi');
	await assert.rejects(() => client.call('syncThrow', undefined), /sync boom/);
	await assert.rejects(
		() => client.call('asyncReject', undefined),
		/async boom/,
	);
	await assert.rejects(
		() => client.call('__proto__', undefined),
		/Unknown RPC method __proto__/,
	);
	await assert.rejects(
		() => client.call('toString', undefined),
		/Unknown RPC method toString/,
	);

	// sendRaw throwing cleans up pending and notifies settled
	failNextSend = true;
	await assert.rejects(() => client.call('echo', 'fail'), /send boom/);
	await client.settled();

	// Timeout rejects cleanly and cleans up pending
	await assert.rejects(
		() => client.call('hang', undefined, [], 25),
		/timed out after 25ms/,
	);
	await client.settled();

	// Non-object / mismatched id ignored safely
	client.receive(null);
	client.receive('bad');
	client.receive({ other: {} });

	// abort() rejects pending and future calls immediately
	const pending = client.call('hang', undefined);
	client.abort('channel closed');
	await assert.rejects(() => pending, /channel closed/);
	await assert.rejects(() => client.call('echo', 'after'), /channel closed/);
	await client.settled();
});

test('RemoteTransport communicates with serveTransport over MessageChannel and handles close/TRANSPORT_GONE', async () => {
	const { default: RemoteTransport } = await loadModule(
		'src/transport/RemoteTransport.ts',
	);
	const { default: serveTransport } = await loadModule(
		'src/transport/serveTransport.ts',
	);
	const { TRANSPORT_GONE } = await loadModule('src/transport/messages.ts');

	let hangResolve;
	const fakeTransport = {
		ready: true,
		fieldSupport: { httpVersion: true },
		async init() {},
		async request(url) {
			if (url.pathname === '/hang') {
				return new Promise((resolve) => {
					hangResolve = () =>
						resolve({
							status: 200,
							statusText: 'OK',
							headers: [],
							body: null,
						});
				});
			}
			return {
				status: 200,
				statusText: 'OK',
				headers: [['content-type', 'text/plain']],
				httpVersion: '1.1',
				body: new ReadableStream({
					start(c) {
						c.enqueue(new TextEncoder().encode('hello remote'));
						c.close();
					},
				}),
			};
		},
		connect() {
			throw new Error('unused');
		},
	};

	const ch = new MessageChannel();
	const goodbye = serveTransport(ch.port1, () => fakeTransport);
	const remote = new RemoteTransport(ch.port2);
	await remote.init();
	assert.equal(remote.ready, true);

	const res = await remote.request(
		new URL('https://example.com/ok'),
		'GET',
		null,
		[],
		undefined,
	);
	assert.equal(res.status, 200);
	const reader = res.body.getReader();
	const chunks = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
	}
	const text = new TextDecoder().decode(
		chunks.reduce((acc, c) => {
			const next = new Uint8Array(acc.length + c.length);
			next.set(acc, 0);
			next.set(c, acc.length);
			return next;
		}, new Uint8Array(0)),
	);
	assert.equal(text, 'hello remote');

	// TRANSPORT_GONE from serving side rejects pending and later calls
	const pendingReq = remote.request(
		new URL('https://example.com/hang'),
		'GET',
		null,
		[],
		undefined,
	);
	goodbye();
	await assert.rejects(() => pendingReq, /transport port closed/);
	await assert.rejects(
		() =>
			remote.request(
				new URL('https://example.com/after'),
				'GET',
				null,
				[],
				undefined,
			),
		/transport port closed/,
	);
	hangResolve?.();

	// Explicit close(reason) rejects immediately with reason
	const ch2 = new MessageChannel();
	serveTransport(ch2.port1, () => fakeTransport);
	const remote2 = new RemoteTransport(ch2.port2);
	await remote2.init();
	remote2.close('replaced');
	await assert.rejects(
		() =>
			remote2.request(
				new URL('https://example.com/x'),
				'GET',
				null,
				[],
				undefined,
			),
		/replaced/,
	);
	ch2.port1.close();
	assert.ok(typeof TRANSPORT_GONE === 'string');
});
