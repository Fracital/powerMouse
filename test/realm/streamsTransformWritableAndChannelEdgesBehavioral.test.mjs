import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadStreamsCrypto() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnStreamsCrypto.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('VirtualTransformStream covers flush terminate, transform throw, readable cancel, and writable abort propagation', async () => {
	const { VirtualTransformStream } = await loadStreamsCrypto();

	const tsTerm = new VirtualTransformStream({
		transform(chunk, controller) {
			controller.enqueue(chunk.toUpperCase());
		},
		flush(controller) {
			controller.enqueue('END');
			controller.terminate();
		},
	});
	const w1 = tsTerm.writable.getWriter();
	const r1 = tsTerm.readable.getReader();
	const out1 = [];
	const readAll = (async () => {
		for (;;) {
			const { value, done } = await r1.read();
			if (done) break;
			out1.push(value);
		}
	})();
	await w1.write('hi');
	await assert.rejects(() => w1.close(), TypeError);
	await readAll;
	assert.deepEqual(out1, ['HI', 'END']);

	const boom = new Error('transform boom');
	const tsErr = new VirtualTransformStream({
		transform() {
			throw boom;
		},
	});
	const w2 = tsErr.writable.getWriter();
	const r2 = tsErr.readable.getReader();
	await assert.rejects(
		() => w2.write('x'),
		(err) => err === boom,
	);
	await assert.rejects(
		() => r2.read(),
		(err) => err === boom,
	);

	const cancelReason = new Error('cancel');
	const tsCancel = new VirtualTransformStream();
	await tsCancel.readable.cancel(cancelReason);
	await assert.rejects(
		() => tsCancel.writable.getWriter().write('x'),
		(err) => err === cancelReason,
	);

	const abortReason = new Error('abort');
	const tsAbort = new VirtualTransformStream();
	await tsAbort.writable.abort(abortReason);
	await assert.rejects(
		() => tsAbort.readable.getReader().read(),
		(err) => err === abortReason,
	);
});

test('VirtualWritableStream covers lock/releaseLock, write-after-close, and abort sink invocation', async () => {
	const { VirtualWritableStream } = await loadStreamsCrypto();

	let abortedWith = null;
	const ws = new VirtualWritableStream({
		abort(reason) {
			abortedWith = reason;
		},
	});

	const writer1 = ws.getWriter();
	assert.throws(() => ws.getWriter(), TypeError);
	writer1.releaseLock();

	const writer2 = ws.getWriter();
	await writer2.close();
	await assert.rejects(() => writer2.write('late'), TypeError);

	const ws2 = new VirtualWritableStream({
		abort(reason) {
			abortedWith = reason;
		},
	});
	await ws2.abort('stop');
	assert.equal(abortedWith, 'stop');
});

test('VirtualMessageChannel covers implicit start on onmessage, clone isolation, transfer snapshot, and close canceling queued flush', async () => {
	const { VirtualMessageChannel } = await loadStreamsCrypto();

	const ch = new VirtualMessageChannel();
	const extra = new VirtualMessageChannel();
	const payload = { nested: [1, 2] };
	const transfer = [extra.port1];
	ch.port1.postMessage(payload, transfer);
	ch.port1.postMessage('second');
	payload.nested.push(3);
	transfer.length = 0;

	const received = [];
	await new Promise((resolve) => {
		ch.port2.onmessage = (ev) => {
			received.push({ data: ev.data, ports: ev.ports });
			if (received.length === 2) resolve();
		};
	});

	assert.deepEqual(received[0].data, { nested: [1, 2] });
	assert.equal(received[0].ports.length, 1);
	assert.equal(received[0].ports[0], extra.port1);
	assert.equal(received[1].data, 'second');

	const ch2 = new VirtualMessageChannel();
	const late = [];
	ch2.port1.postMessage('drop-me');
	ch2.port2.onmessage = (ev) => late.push(ev.data);
	ch2.port2.close();
	await Promise.resolve();
	await Promise.resolve();
	assert.deepEqual(late, []);
});
