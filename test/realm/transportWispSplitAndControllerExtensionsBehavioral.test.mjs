import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stomp-split-ext-'));
	const outFile = path.join(dir, 'bundle.mjs');
	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { Meter, WispSplit, lanePipe } from './src/transport/wispSplit.ts';
					export { watchedList } from './src/controller/extensions.ts';
				`,
				resolveDir: process.cwd(),
				loader: 'ts',
			},
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: outFile,
			logLevel: 'silent',
		});
		const mod = await import(pathToFileURL(outFile).href);
		return { mod, dir };
	} catch (error) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw error;
	}
}

function makePacket(type, streamId, payload = []) {
	const out = new Uint8Array(5 + payload.length);
	out[0] = type;
	out[1] = streamId & 0xff;
	out[2] = (streamId >>> 8) & 0xff;
	out[3] = (streamId >>> 16) & 0xff;
	out[4] = (streamId >>> 24) & 0xff;
	out.set(payload, 5);
	return out;
}

function streamIdOf(buf) {
	const view = new Uint8Array(buf);
	return (view[1] | (view[2] << 8) | (view[3] << 16) | (view[4] << 24)) >>> 0;
}

test('WispSplit greets multiple lanes and remaps CONNECT/DATA stream IDs', async () => {
	const { mod, dir } = await loadModules();
	try {
		const meter = new mod.Meter();
		assert.equal(meter.value, 0);
		meter.add(1024);
		assert.ok(meter.value > 0 && meter.value <= 1024);

		let relayRead;
		const sentToRelay = [];
		const relayPipe = {
			read: new ReadableStream({
				start(controller) {
					relayRead = controller;
				},
			}),
			write: new WritableStream({
				write(packet) {
					sentToRelay.push(new Uint8Array(packet));
				},
			}),
		};
		const split = new mod.WispSplit(relayPipe);
		assert.equal(split.ended, false);
		assert.equal(split.lanes, 0);

		const lane1 = split.attachLocal(meter);
		const lane2 = split.attachLocal();
		assert.equal(split.lanes, 2);

		const reader1 = lane1.read.getReader();
		const reader2 = lane2.read.getReader();
		const writer1 = lane1.write.getWriter();
		const writer2 = lane2.write.getWriter();

		// Stream 0 CONTINUE completes v1 handshake for both lanes.
		const greeting = makePacket(0x03, 0, [0x10, 0x00, 0x00, 0x00]);
		relayRead.enqueue(greeting.slice().buffer);

		const g1 = await reader1.read();
		const g2 = await reader2.read();
		assert.equal(g1.done, false);
		assert.equal(g2.done, false);
		assert.deepEqual(new Uint8Array(g1.value), greeting);
		assert.deepEqual(new Uint8Array(g2.value), greeting);
		assert.ok(meter.value > 0);

		// Both lanes open local stream 1; relay receives distinct remapped IDs.
		await writer1.write(makePacket(0x01, 1, [0x01]));
		await writer2.write(makePacket(0x01, 1, [0x01]));
		assert.equal(sentToRelay.length, 2);
		const id1 = streamIdOf(sentToRelay[0]);
		const id2 = streamIdOf(sentToRelay[1]);
		assert.notEqual(id1, id2);

		// Relay DATA for id2 routes back to lane 2 under its local stream ID 1.
		relayRead.enqueue(makePacket(0x02, id2, [0xaa, 0xbb]).buffer);
		const d2 = await reader2.read();
		assert.equal(d2.done, false);
		const d2Bytes = new Uint8Array(d2.value);
		assert.equal(d2Bytes[0], 0x02);
		assert.equal(streamIdOf(d2Bytes), 1);
		assert.deepEqual([...d2Bytes.slice(5)], [0xaa, 0xbb]);

		relayRead.close();
		assert.equal((await reader1.read()).done, true);
		assert.equal((await reader2.read()).done, true);
		assert.equal(split.ended, true);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('lanePipe transfers packets over MessageChannel and rejects writes after end', async () => {
	const { mod, dir } = await loadModules();
	try {
		const { port1, port2 } = new MessageChannel();
		let arrivedCount = 0;
		const pipe = mod.lanePipe(port1, () => {
			arrivedCount++;
		});
		const reader = pipe.read.getReader();
		const payload = new Uint8Array([1, 2, 3, 4, 5]);
		port2.postMessage(payload.buffer.slice(0));
		const next = await reader.read();
		assert.equal(next.done, false);
		assert.equal(arrivedCount, 1);
		assert.deepEqual(new Uint8Array(next.value), payload);

		pipe.end();
		const writer = pipe.write.getWriter();
		await assert.rejects(
			() => writer.write(new Uint8Array([9])),
			/Wisp connection ended/,
		);
		port2.close();
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});

test('controller extensions watchedList coalesces mutations into one microtask', async () => {
	const { mod, dir } = await loadModules();
	try {
		let changes = 0;
		const list = mod.watchedList([], () => {
			changes++;
		});
		list.push('a', 'b');
		list.splice(0, 1);
		assert.deepEqual([...list], ['b']);
		assert.equal(changes, 0);
		await Promise.resolve();
		assert.equal(changes, 1);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
});
