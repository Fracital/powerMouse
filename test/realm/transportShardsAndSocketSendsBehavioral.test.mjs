import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

function makePortPair() {
	const pair = [
		{
			onmessage: null,
			closed: false,
			start() {},
			postMessage() {},
			close() {},
		},
		{
			onmessage: null,
			closed: false,
			start() {},
			postMessage() {},
			close() {},
		},
	];
	pair[0].postMessage = (data) => {
		if (!pair[1].closed) pair[1].onmessage?.({ data });
	};
	pair[1].postMessage = (data) => {
		if (!pair[0].closed) pair[0].onmessage?.({ data });
	};
	pair[0].close = () => {
		pair[0].closed = true;
	};
	pair[1].close = () => {
		pair[1].closed = true;
	};
	return pair;
}

test('shards errorText and serveRaw forward data, datagrams, and end', async () => {
	const { errorText, serveRaw } = loadTs('src/transport/shards.ts');

	assert.equal(errorText(new Error('boom')), 'boom');
	assert.equal(errorText({ message: 'obj-err' }), 'obj-err');
	assert.equal(errorText('plain'), 'plain');
	assert.equal(errorText(null), 'null');

	const [serverPort, clientPort] = makePortPair();
	const received = [];
	clientPort.onmessage = ({ data }) => received.push(data);

	const written = [];
	const datagrams = [];
	let endRead;
	const read = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array([1, 2, 3]));
			endRead = () => controller.close();
		},
	});
	const write = new WritableStream({
		write(chunk) {
			written.push(Array.from(chunk));
		},
	});
	serveRaw(serverPort, {
		read,
		write,
		send: async (d) => {
			datagrams.push(Array.from(d));
		},
		closeReason: () => 42,
	});

	clientPort.postMessage({
		type: 'data',
		chunks: [new Uint8Array([4, 5]).buffer],
	});
	clientPort.postMessage({
		type: 'send',
		id: 7,
		datagram: new Uint8Array([9, 8]).buffer,
	});
	endRead();

	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.deepEqual(written, [[4, 5]]);
	assert.deepEqual(datagrams, [[9, 8]]);
	assert.ok(received.some((m) => m.type === 'sent' && m.id === 7));
	assert.ok(
		received.some(
			(m) =>
				m.type === 'data' &&
				m.chunks.length === 1 &&
				Array.from(new Uint8Array(m.chunks[0])).join(',') === '1,2,3',
		),
	);
	assert.ok(received.some((m) => m.type === 'end' && m.closeReason === 42));
});

test('socketSends acknowledgedSends and settledSends preserve send ordering', async () => {
	const { acknowledgedSends, settledSends } = loadTs(
		'src/transport/socketSends.ts',
	);

	const events = [];
	let resolveFirst;
	const wrapped = acknowledgedSends(
		(data) => {
			events.push(`call:${data}`);
			if (data === 'first') {
				return new Promise((r) => {
					resolveFirst = r;
				});
			}
			if (data === 'throw') throw new Error('send fail');
			if (data === 'async-2') return Promise.resolve();
			return undefined;
		},
		() => events.push('sent'),
	);

	wrapped('sync-0');
	assert.deepEqual(events, ['call:sync-0', 'sent']);

	wrapped('first');
	wrapped('async-2');
	wrapped('throw');
	assert.equal(events.filter((e) => e === 'sent').length, 1);

	resolveFirst();
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(events.filter((e) => e === 'sent').length, 4);

	class PlainTransport {
		connect() {
			return [() => 'plain', () => {}];
		}
	}
	const PlainWrapped = settledSends(PlainTransport);
	const [plainSend] = new PlainWrapped().connect();
	assert.equal(plainSend('x'), 'plain');

	const wsOps = [];
	let releaseFirst;
	const ws = {
		send: (data) => {
			wsOps.push(
				`send:${data instanceof ArrayBuffer ? new Uint8Array(data).join(',') : data}`,
			);
			if (data === 'a') {
				return new Promise((r) => {
					releaseFirst = r;
				});
			}
			return Promise.resolve();
		},
		close: (code, reason) => {
			wsOps.push(`close:${code}:${reason}`);
			return Promise.resolve();
		},
	};
	class FakeEpoxy {
		constructor() {
			this.client = {
				connect_websocket: () => Promise.resolve(ws),
			};
		}
		connect() {
			this.client.connect_websocket();
			return [() => {}, () => {}];
		}
	}
	const EpoxyWrapped = settledSends(FakeEpoxy);
	const [send, close] = new EpoxyWrapped().connect();
	const p1 = send('a');
	const p2 = send(new Blob([new Uint8Array([6, 7])]));
	close(1000, 'bye');

	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.deepEqual(wsOps, ['send:a']);
	releaseFirst();
	await Promise.all([p1, p2]);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.deepEqual(wsOps, ['send:a', 'send:6,7', 'close:1000:bye']);
});
