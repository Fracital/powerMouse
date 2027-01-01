import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRemoteWorkerClient() {
	const out = await esbuild.build({
		stdin: {
			contents: `
				export { RemoteWorkerClient } from './src/vdom/remoteWorkerClient';
				export { decodeWireFrame, WIRE_OP } from './src/vdom/WireProtocol';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		logLevel: 'silent',
	});
	const code = out.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`
	);
}

class FakeWebSocket {
	static OPEN = 1;
	static instances = [];
	constructor(url) {
		this.url = url;
		this.readyState = 0;
		this.binaryType = '';
		this.sent = [];
		this.closedWith = null;
		this.listeners = new Map();
		FakeWebSocket.instances.push(this);
	}
	addEventListener(type, fn) {
		if (!this.listeners.has(type)) this.listeners.set(type, new Set());
		this.listeners.get(type).add(fn);
	}
	send(data) {
		this.sent.push(data);
	}
	close(code, reason) {
		this.closedWith = { code, reason };
		this.readyState = 3;
	}
	emit(type, ev = {}) {
		for (const fn of this.listeners.get(type) ?? []) fn(ev);
	}
}

test('RemoteWorkerClient upgrades protocol, copies queued views, encodes binary objects, and skips offscreen', async () => {
	const { RemoteWorkerClient, decodeWireFrame, WIRE_OP } =
		await loadRemoteWorkerClient();
	FakeWebSocket.instances.length = 0;
	const client = new RemoteWorkerClient('https://edge.test/_rw', {
		sessionId: 'sess-1234',
		WebSocketImpl: FakeWebSocket,
	});
	const ws = FakeWebSocket.instances.at(-1);
	assert.equal(client.url, 'wss://edge.test/_rw?session=sess-1234');
	assert.equal(ws.binaryType, 'arraybuffer');
	assert.equal(client.isAlive, true);

	// Queued Uint8Array must be copied before caller mutates it.
	const scratch = new Uint8Array([1, 2, 3]);
	client.postMessage(scratch);
	scratch.fill(9);

	// Offscreen transfers are skipped over WebSocket.
	client.postMessage({ offscreen: true });

	// Plain object with nested binary payload uses binary wire encoding.
	client.postMessage({
		__stompTabId: 'tab-1',
		data: { type: 'WS_EVENT', payload: new Uint8Array([7, 8]) },
	});

	// Plain JSON object is stringified.
	client.postMessage({ kind: 'ping' });

	assert.equal(ws.sent.length, 0);
	ws.readyState = 1;
	ws.emit('open');

	assert.equal(ws.sent.length, 3);
	assert.deepEqual([...ws.sent[0]], [1, 2, 3]);
	const decoded = decodeWireFrame(ws.sent[1]);
	assert.equal(decoded.opcode, WIRE_OP.WS_EVENT);
	assert.equal(ws.sent[2], JSON.stringify({ kind: 'ping' }));

	// Existing session query param is preserved.
	const existingClient = new RemoteWorkerClient(
		'http://edge.test/_rw?session=kept-id',
		{ sessionId: 'other-id', WebSocketImpl: FakeWebSocket },
	);
	assert.equal(existingClient.url, 'ws://edge.test/_rw?session=kept-id');
});

test('RemoteWorkerClient isolates listener errors, emits close error detail, and cleans up on terminate', async () => {
	const { RemoteWorkerClient } = await loadRemoteWorkerClient();
	FakeWebSocket.instances.length = 0;
	const client = new RemoteWorkerClient('http://edge.test/_rw', {
		sessionId: 'sess-err',
		WebSocketImpl: FakeWebSocket,
	});
	const ws = FakeWebSocket.instances.at(-1);
	const received = [];
	const errors = [];
	client.onmessage = () => {
		throw new Error('boom-msg');
	};
	client.addEventListener('message', (ev) => received.push(ev.data));
	client.onerror = () => {
		throw new Error('boom-err');
	};
	client.addEventListener('error', (ev) => errors.push(ev.message));

	ws.emit('message', { data: 'hello' });
	assert.deepEqual(received, ['hello']);

	ws.emit('close', { code: 1006, reason: 'dropped' });
	assert.equal(client.isAlive, false);
	assert.equal(errors.length, 1);
	assert.match(errors[0], /code 1006: dropped/);

	// Post after close is a no-op.
	client.postMessage('after-close');
	assert.equal(ws.sent.length, 0);

	// Terminate before open causes late open event to close socket.
	const c2 = new RemoteWorkerClient('http://edge.test/_rw', {
		sessionId: 'sess-term',
		WebSocketImpl: FakeWebSocket,
	});
	const ws2 = FakeWebSocket.instances.at(-1);
	c2.terminate();
	assert.equal(c2.isAlive, false);
	assert.deepEqual(ws2.closedWith, { code: 1000, reason: 'terminate' });
	ws2.readyState = 1;
	ws2.emit('open');
	assert.deepEqual(ws2.closedWith, { code: 1000, reason: 'disposed' });
});
