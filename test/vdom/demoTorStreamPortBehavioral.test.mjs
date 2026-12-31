import assert from 'node:assert/strict';
import test from 'node:test';
import {
	serveStream,
	streamOverPort,
} from '../../demo/public/tor-client/streamPort.mjs';

test('serveStream and streamOverPort transfer >WINDOW chunks both ways with credit flow control', async () => {
	const { port1, port2 } = new MessageChannel();
	const count = 40;
	const serverReceived = [];
	let clientDone = false;
	let serverController = null;

	const serverReadable = new ReadableStream({
		start(controller) {
			serverController = controller;
			for (let i = 0; i < count; i++) {
				controller.enqueue(new Uint8Array([i]));
			}
		},
	});
	const serverWritable = new WritableStream({
		write(chunk) {
			serverReceived.push(chunk[0]);
			if (serverReceived.length === count) {
				serverController.close();
			}
		},
	});

	serveStream({ readable: serverReadable, writable: serverWritable }, port1);
	const client = streamOverPort(port2);

	const writer = client.writable.getWriter();
	const writeAll = (async () => {
		for (let i = 0; i < count; i++) {
			await writer.write(new Uint8Array([i + 100]));
		}
	})();

	const clientReceived = [];
	const reader = client.readable.getReader();
	for (let step = 0; step <= count; step++) {
		const { done, value } = await reader.read();
		if (done) {
			clientDone = true;
			break;
		}
		clientReceived.push(value[0]);
	}
	await writeAll;

	assert.equal(clientDone, true);
	assert.equal(clientReceived.length, count);
	assert.deepEqual(
		clientReceived,
		Array.from({ length: count }, (_, i) => i),
	);
	assert.equal(serverReceived.length, count);
	assert.deepEqual(
		serverReceived,
		Array.from({ length: count }, (_, i) => i + 100),
	);
});

test('serveStream propagates reader errors to streamOverPort', async () => {
	const { port1, port2 } = new MessageChannel();
	const serverReadable = new ReadableStream({
		start(controller) {
			controller.enqueue(new Uint8Array([1, 2]));
		},
		pull() {
			throw new Error('upstream reset');
		},
	});
	const serverWritable = new WritableStream();

	serveStream({ readable: serverReadable, writable: serverWritable }, port1);
	const client = streamOverPort(port2);
	const reader = client.readable.getReader();

	const first = await reader.read();
	assert.deepEqual(Array.from(first.value), [1, 2]);
	await assert.rejects(() => reader.read(), /upstream reset/);
});

test('serveStream propagates writer errors and streamOverPort cancel closes both ends', async () => {
	const { port1: p1, port2: p2 } = new MessageChannel();
	let serverCancelled = false;
	let serverAborted = false;

	const r1 = new ReadableStream({
		pull(controller) {
			controller.enqueue(new Uint8Array([9]));
		},
		cancel() {
			serverCancelled = true;
		},
	});
	const w1 = new WritableStream({
		abort() {
			serverAborted = true;
		},
	});

	serveStream({ readable: r1, writable: w1 }, p1);
	const c1 = streamOverPort(p2);
	await c1.readable.cancel();
	await new Promise((resolve) => setTimeout(resolve, 25));
	assert.equal(serverCancelled, true);
	assert.equal(serverAborted, true);

	// Closing the client writable also cancels the stream (no half-close).
	const { port1: p3, port2: p4 } = new MessageChannel();
	let cancelledOnClose = false;
	const r2 = new ReadableStream({
		pull(controller) {
			controller.enqueue(new Uint8Array([7]));
		},
		cancel() {
			cancelledOnClose = true;
		},
	});
	serveStream({ readable: r2, writable: new WritableStream() }, p3);
	const c2 = streamOverPort(p4);
	await c2.writable.close();
	await new Promise((resolve) => setTimeout(resolve, 25));
	assert.equal(cancelledOnClose, true);
});
