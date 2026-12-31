import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadRemoteWorkerClient() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				getRemoteSessionId,
				RemoteWorkerClient,
			} from './src/vdom/remoteWorkerClient.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

class FakeWebSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSED = 3;
	static last = null;

	constructor(url) {
		this.url = url;
		this.readyState = FakeWebSocket.CONNECTING;
		this.binaryType = '';
		this.sent = [];
		this.closedWith = null;
		this.listeners = new Map();
		FakeWebSocket.last = this;
	}

	addEventListener(type, fn) {
		const list = this.listeners.get(type) ?? [];
		list.push(fn);
		this.listeners.set(type, list);
	}

	emit(type, ev = {}) {
		for (const fn of this.listeners.get(type) ?? []) fn(ev);
	}

	send(data) {
		this.sent.push(data);
	}

	close(code, reason) {
		this.readyState = FakeWebSocket.CLOSED;
		this.closedWith = { code, reason };
		this.emit('close', { code, reason });
	}
}

describe('src/vdom/remoteWorkerClient.ts behavioral', () => {
	test('getRemoteSessionId returns stable valid token and RemoteWorkerClient queues, flushes, and terminates', async () => {
		const { getRemoteSessionId, RemoteWorkerClient } =
			await loadRemoteWorkerClient();

		const s1 = getRemoteSessionId();
		const s2 = getRemoteSessionId();
		assert.equal(s1, s2);
		assert.match(s1, /^[a-zA-Z0-9._-]{4,128}$/);

		const client = new RemoteWorkerClient('https://edge.example/_rw', {
			sessionId: 'sess-1234',
			WebSocketImpl: FakeWebSocket,
		});
		const ws = FakeWebSocket.last;
		assert.equal(client.url, 'wss://edge.example/_rw?session=sess-1234');
		assert.equal(ws.binaryType, 'arraybuffer');
		assert.equal(client.isAlive, true);

		const frame1 = new Uint8Array([1, 2, 3]);
		client.postMessage(frame1);
		assert.equal(ws.sent.length, 0);

		ws.readyState = FakeWebSocket.OPEN;
		ws.emit('open');
		assert.equal(ws.sent.length, 1);

		const received = [];
		client.onmessage = (ev) => received.push({ via: 'prop', data: ev.data });
		client.addEventListener('message', (ev) =>
			received.push({ via: 'listener', data: ev.data }),
		);
		ws.emit('message', { data: new Uint8Array([9, 8]).buffer });
		assert.equal(received.length, 2);
		assert.equal(received[0].via, 'prop');
		assert.equal(received[1].via, 'listener');

		client.terminate();
		assert.equal(client.isAlive, false);
		assert.equal(ws.readyState, FakeWebSocket.CLOSED);
	});
});
