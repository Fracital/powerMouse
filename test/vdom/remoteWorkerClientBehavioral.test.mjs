import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const built = await esbuild.build({
		stdin: {
			contents: `
				export { RemoteWorkerClient, getRemoteSessionId } from './src/vdom/remoteWorkerClient.ts';
				export { decodeWireFrame, WIRE_OP } from './src/vdom/WireProtocol.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		target: 'node20',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

class FakeWebSocket {
	static OPEN = 1;
	readyState = 0;
	binaryType = '';
	sent = [];
	closedWith = null;
	listeners = new Map();
	constructor(url) {
		this.url = url;
	}
	addEventListener(type, fn) {
		let list = this.listeners.get(type);
		if (!list) {
			list = [];
			this.listeners.set(type, list);
		}
		list.push(fn);
	}
	emit(type, ev = {}) {
		for (const fn of this.listeners.get(type) ?? []) fn(ev);
	}
	send(data) {
		this.sent.push(data);
	}
	close(code, reason) {
		this.closedWith = { code, reason };
		this.readyState = 3;
	}
}

test('RemoteWorkerClient queues binary views safely, encodes binary objects via WireProtocol, skips offscreen, and converts URL scheme', async () => {
	const { RemoteWorkerClient, getRemoteSessionId, decodeWireFrame, WIRE_OP } =
		await loadModules();

	const sid = getRemoteSessionId();
	assert.equal(typeof sid, 'string');
	assert.ok(sid.length >= 4);

	const instances = [];
	class CaptureWS extends FakeWebSocket {
		constructor(url) {
			super(url);
			instances.push(this);
		}
	}

	const client = new RemoteWorkerClient('https://edge.example/_rw', {
		sessionId: 'sess-1234',
		WebSocketImpl: CaptureWS,
	});
	const ws = instances[0];
	assert.equal(client.url, 'wss://edge.example/_rw?session=sess-1234');
	assert.equal(client.isAlive, true);

	// Queued ArrayBufferView must be copied so later mutation cannot corrupt it.
	const scratch = new Uint8Array([1, 2, 3, 4]);
	client.postMessage(scratch);
	scratch.fill(9);

	// OffscreenCanvas transfer messages are skipped over WebSocket.
	client.postMessage({ offscreen: true, canvas: {} });

	// Plain object with binary payload is encoded with WireProtocol (not JSON).
	client.postMessage({
		__stompTabId: 'tab-1',
		data: {
			type: 'WS_EVENT',
			chunk: new Uint8Array([10, 20, 30]),
		},
	});

	// Plain JSON object and string payloads pass through.
	client.postMessage({ hello: 'world' });
	client.postMessage('raw-string');

	// Flush pending queue on open.
	ws.readyState = 1;
	ws.emit('open');
	assert.equal(ws.sent.length, 4);
	assert.deepEqual(Array.from(ws.sent[0]), [1, 2, 3, 4]);
	const decoded = decodeWireFrame(ws.sent[1]);
	assert.equal(decoded.opcode, WIRE_OP.WS_EVENT);
	assert.deepEqual(Array.from(decoded.payload.chunk), [10, 20, 30]);
	assert.equal(ws.sent[2], '{"hello":"world"}');
	assert.equal(ws.sent[3], 'raw-string');

	client.terminate();
});

test('RemoteWorkerClient delivers messages, isolates listener errors, and reports close/terminate cleanly', async () => {
	const { RemoteWorkerClient } = await loadModules();
	const instances = [];
	class CaptureWS extends FakeWebSocket {
		constructor(url) {
			super(url);
			instances.push(this);
		}
	}

	const client = new RemoteWorkerClient('http://127.0.0.1:8080/_rw?x=1', {
		sessionId: 'sess-5678',
		WebSocketImpl: CaptureWS,
	});
	const ws = instances[0];
	assert.equal(client.url, 'ws://127.0.0.1:8080/_rw?x=1&session=sess-5678');

	const received = [];
	const errors = [];
	const badListener = () => {
		throw new Error('boom');
	};
	const goodListener = (ev) => received.push(ev.data);
	client.onmessage = () => {
		throw new Error('onmessage boom');
	};
	client.addEventListener('message', badListener);
	client.addEventListener('message', goodListener);
	client.addEventListener('error', (ev) => errors.push(ev.message));

	ws.readyState = 1;
	ws.emit('open');
	ws.emit('message', { data: 'ping' });
	assert.deepEqual(received, ['ping']);

	client.removeEventListener('message', goodListener);
	ws.emit('message', { data: 'ignored' });
	assert.deepEqual(received, ['ping']);

	ws.readyState = 3;
	ws.emit('close', { code: 1006, reason: 'abnormal' });
	assert.equal(client.isAlive, false);
	assert.equal(errors.length, 1);
	assert.match(errors[0], /code 1006: abnormal/);

	// Second close or postMessage after close is a no-op.
	ws.emit('close', { code: 1000, reason: 'dup' });
	client.postMessage('after-close');
	assert.equal(errors.length, 1);
	assert.equal(ws.sent.length, 0);
});
