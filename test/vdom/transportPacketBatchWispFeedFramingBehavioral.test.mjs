import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');

let harnessId = 0;

async function loadPacketBatch() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { PacketBatch, ownBuffer, wispFeed, MESSAGE_MAX } from './src/transport/packetBatch.ts';`,
			resolveDir: rootDir,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' +
		Buffer.from(code, 'utf8').toString('base64') +
		`#${++harnessId}`;
	return await import(url);
}

function makePacket(type, streamId, payloadBytes = 0) {
	const buf = new ArrayBuffer(5 + payloadBytes);
	const view = new Uint8Array(buf);
	view[0] = type;
	view[1] = streamId & 0xff;
	view[2] = (streamId >>> 8) & 0xff;
	view[3] = (streamId >>> 16) & 0xff;
	view[4] = (streamId >>> 24) & 0xff;
	return buf;
}

const DATA = 0x02;
const CLOSE = 0x04;

test('PacketBatch flushes on max threshold, explicit flush, and drops on clear', async () => {
	const { PacketBatch, MESSAGE_MAX } = await loadPacketBatch();
	assert.equal(MESSAGE_MAX, 1024 * 1024);

	const batches = [];
	const batcher = new PacketBatch((batch) => batches.push(batch), { max: 10 });

	const p1 = new ArrayBuffer(6);
	const p2 = new ArrayBuffer(5);
	batcher.push(p1);
	assert.equal(batches.length, 0);

	// Crossing max (6 + 5 >= 10) flushes synchronously.
	batcher.push(p2);
	assert.equal(batches.length, 1);
	assert.equal(batches[0].length, 2);
	assert.equal(batches[0][0], p1);
	assert.equal(batches[0][1], p2);

	// Explicit flush on empty batch is a no-op.
	batcher.flush();
	assert.equal(batches.length, 1);

	// clear() drops pending packets before scheduled flush runs.
	batcher.push(new ArrayBuffer(3));
	batcher.clear();
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(batches.length, 1);
});

test('ownBuffer reuses full ArrayBuffer and copies subviews', async () => {
	const { ownBuffer } = await loadPacketBatch();

	const full = new Uint8Array(8);
	assert.equal(ownBuffer(full), full.buffer);

	const sub = new Uint8Array(full.buffer, 2, 4);
	sub.set([10, 20, 30, 40]);
	const owned = ownBuffer(sub);
	assert.notEqual(owned, full.buffer);
	assert.equal(owned.byteLength, 4);
	assert.deepEqual(Array.from(new Uint8Array(owned)), [10, 20, 30, 40]);
});

test('wispFeed passes short packets and stream 0 immediately, defers same-task CLOSE after DATA', async () => {
	const { wispFeed } = await loadPacketBatch();
	const received = [];
	const feed = wispFeed((packet) => received.push(packet));

	// Malformed short packets (< 5 bytes) bypass stream parsing and enqueue immediately.
	const empty = new ArrayBuffer(0);
	const short3 = new ArrayBuffer(3);
	const short4 = new ArrayBuffer(4);
	feed.push(empty);
	feed.push(short3);
	feed.push(short4);
	assert.deepEqual(received, [empty, short3, short4]);

	// Stream 0 DATA/CLOSE pass immediately.
	const s0Data = makePacket(DATA, 0, 1);
	const s0Close = makePacket(CLOSE, 0);
	feed.push(s0Data);
	feed.push(s0Close);
	assert.equal(received.length, 5);

	// Stream 7 DATA goes now; stream 7 CLOSE waits a task, and later packets queue behind it.
	const s7Data = makePacket(DATA, 7, 2);
	const s7Close = makePacket(CLOSE, 7);
	const s8Data = makePacket(DATA, 8, 1);
	feed.push(s7Data);
	feed.push(s7Close);
	feed.push(s8Data);
	assert.equal(received.length, 6);
	assert.equal(received[5], s7Data);

	// After next macrotask, deferred CLOSE and queued packet drain in order.
	await new Promise((resolve) => setTimeout(resolve, 10));
	assert.equal(received.length, 8);
	assert.equal(received[6], s7Close);
	assert.equal(received[7], s8Data);

	// flush() drains waiting packets synchronously on connection end.
	const s9Data = makePacket(DATA, 9, 1);
	const s9Close = makePacket(CLOSE, 9);
	feed.push(s9Data);
	feed.push(s9Close);
	assert.equal(received.length, 9);
	feed.flush();
	assert.equal(received.length, 10);
	assert.equal(received[9], s9Close);
});
