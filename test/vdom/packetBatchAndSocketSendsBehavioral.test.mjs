import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

function wispPacket(type, streamId, payload = []) {
	const out = new Uint8Array(5 + payload.length);
	out[0] = type;
	new DataView(out.buffer).setUint32(1, streamId, true);
	out.set(payload, 5);
	return out.buffer;
}

test('packetBatch: batches until max/flush, supports clear(), and copies subviews', async () => {
	const mod = await bundleAndImport('src/transport/packetBatch.ts');
	assert.equal(mod.MESSAGE_MAX, 1024 * 1024);

	const batches = [];
	const batch = new mod.PacketBatch((b) => batches.push(b), { max: 10 });
	const p1 = new Uint8Array(4).buffer;
	const p2 = new Uint8Array(3).buffer;
	const p3 = new Uint8Array(5).buffer;

	batch.push(p1);
	batch.push(p2);
	assert.equal(batches.length, 0);

	// Crossing max flushes immediately.
	batch.push(p3);
	assert.equal(batches.length, 1);
	assert.deepEqual(batches[0], [p1, p2, p3]);

	// clear() drops pending items before flush.
	batch.push(new Uint8Array(2).buffer);
	batch.clear();
	batch.flush();
	assert.equal(batches.length, 1);

	// Async task flush gathers pushes from same turn.
	batch.push(p1);
	batch.push(p2);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(batches.length, 2);
	assert.deepEqual(batches[1], [p1, p2]);

	const full = new Uint8Array(4);
	assert.equal(mod.ownBuffer(full), full.buffer);
	const sub = full.subarray(1, 3);
	assert.notEqual(mod.ownBuffer(sub), full.buffer);
	assert.equal(mod.ownBuffer(sub).byteLength, 2);
});

test('packetBatch: wispFeed defers CLOSE after same-task DATA on same stream', async () => {
	const mod = await bundleAndImport('src/transport/packetBatch.ts');
	const out = [];
	const feed = mod.wispFeed((pkt) => out.push(pkt));

	const data1 = wispPacket(0x02, 5, [1, 2]);
	const close1 = wispPacket(0x04, 5);
	const data2 = wispPacket(0x02, 6, [9]);
	const closeOther = wispPacket(0x04, 9);

	feed.push(data1);
	feed.push(closeOther);
	feed.push(close1);
	feed.push(data2);

	// Only data1 and closeOther (different stream) went through immediately.
	assert.deepEqual(out, [data1, closeOther]);

	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.deepEqual(out, [data1, closeOther, close1, data2]);

	// flush() drains immediately without waiting for timer.
	out.length = 0;
	const data3 = wispPacket(0x02, 7, [3]);
	const close3 = wispPacket(0x04, 7);
	feed.push(data3);
	feed.push(close3);
	assert.deepEqual(out, [data3]);
	feed.flush();
	assert.deepEqual(out, [data3, close3]);
});

test('socketSends: acknowledgedSends orders sync/async sends and tolerates errors', async () => {
	const mod = await bundleAndImport('src/transport/socketSends.ts');
	const events = [];
	let releaseFirst;
	const firstDone = new Promise((resolve) => {
		releaseFirst = resolve;
	});

	const wrapped = mod.acknowledgedSends(
		(data) => {
			events.push(`send:${data}`);
			if (data === 'slow') return firstDone;
			if (data === 'throw') throw new Error('boom');
			if (data === 'reject') return Promise.reject(new Error('nope'));
			return undefined;
		},
		() => events.push('sent'),
	);

	// Sync idle send acknowledges immediately.
	wrapped('sync0');
	assert.deepEqual(events, ['send:sync0', 'sent']);

	// Slow async send holds subsequent acks in order.
	events.length = 0;
	wrapped('slow');
	wrapped('sync1');
	wrapped('throw');
	wrapped('reject');
	assert.deepEqual(events, [
		'send:slow',
		'send:sync1',
		'send:throw',
		'send:reject',
	]);

	releaseFirst();
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.deepEqual(events, [
		'send:slow',
		'send:sync1',
		'send:throw',
		'send:reject',
		'sent',
		'sent',
		'sent',
		'sent',
	]);
});

test('socketSends: settledSends leaves non-epoxy transports untouched and serializes epoxy sends', async () => {
	const mod = await bundleAndImport('src/transport/socketSends.ts');

	class PlainTransport {
		connect() {
			return [() => 'plain', () => {}];
		}
	}
	const WrappedPlain = mod.settledSends(PlainTransport);
	const [plainSend] = new WrappedPlain().connect();
	assert.equal(plainSend('hi'), 'plain');

	const log = [];
	class FakeEpoxyTransport {
		constructor() {
			this.client = {
				connect_websocket: async () => ({
					async send(data) {
						log.push(
							data instanceof ArrayBuffer
								? `buf:${new Uint8Array(data).join(',')}`
								: `str:${data}`,
						);
					},
					async close(code, reason) {
						log.push(`close:${code}:${reason}`);
					},
				}),
			};
		}
		connect() {
			void this.client.connect_websocket();
			return [() => 'dropped', () => {}];
		}
	}

	const WrappedEpoxy = mod.settledSends(FakeEpoxyTransport);
	const [send, close] = new WrappedEpoxy().connect();
	const p1 = send('hello');
	const p2 = send(new Blob([new Uint8Array([1, 2, 3])]));
	close(1000, 'bye');
	await Promise.all([p1, p2]);
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.deepEqual(log, ['str:hello', 'buf:1,2,3', 'close:1000:bye']);
});
