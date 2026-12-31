import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const repoRoot = process.cwd();

async function bundleAndImport(relEntry) {
	const result = await esbuild.build({
		entryPoints: [repoRoot + '/' + relEntry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}#${Math.random()}`;
	return import(dataUrl);
}

function packet(type, streamId, payload = []) {
	const buf = new Uint8Array(5 + payload.length);
	buf[0] = type;
	buf[1] = streamId & 0xff;
	buf[2] = (streamId >>> 8) & 0xff;
	buf[3] = (streamId >>> 16) & 0xff;
	buf[4] = (streamId >>> 24) & 0xff;
	buf.set(payload, 5);
	return buf;
}

const streamIdOf = (buf) =>
	(buf[1] | (buf[2] << 8) | (buf[3] << 16) | (buf[4] << 24)) >>> 0;

test('Meter accumulates bytes and WispSplit replays greeting, remaps stream IDs, and closes dropped streams', async () => {
	const mod = await bundleAndImport('src/transport/wispSplit.ts');

	const meter = new mod.Meter();
	assert.equal(meter.value, 0);
	meter.add(1000);
	assert.ok(meter.value > 0 && meter.value <= 1000);

	const toRelay = [];
	let relayCtrl;
	const relayRead = new ReadableStream({
		start(controller) {
			relayCtrl = controller;
		},
	});
	const relayWrite = new WritableStream({
		write(chunk) {
			toRelay.push(new Uint8Array(chunk));
		},
	});

	const split = new mod.WispSplit({ read: relayRead, write: relayWrite });
	const m1 = new mod.Meter();
	const lane1 = split.attachLocal(m1);
	const lane2 = split.attachLocal();
	assert.equal(split.lanes, 2);

	const r1 = lane1.read.getReader();
	const r2 = lane2.read.getReader();
	const w1 = lane1.write.getWriter();
	const w2 = lane2.write.getWriter();

	const l1Packets = [];
	const l2Packets = [];
	const pump = async (reader, out) => {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			out.push(new Uint8Array(value));
		}
	};
	const p1 = pump(r1, l1Packets);
	const p2 = pump(r2, l2Packets);

	// Relay sends v2 INFO (0x05) and CONTINUE (0x03) on stream 0.
	relayCtrl.enqueue(packet(0x05, 0, [2, 0]).buffer);
	relayCtrl.enqueue(packet(0x03, 0, [0, 0, 1, 0]).buffer);
	await new Promise((r) => setImmediate(r));
	assert.equal(l1Packets.length, 2);
	assert.equal(l2Packets.length, 0);

	// Primary sends INFO -> completes handshake and greets waiting lane2.
	await w1.write(packet(0x05, 0, [2, 0]));
	// Secondary's INFO on stream 0 is dropped.
	await w2.write(packet(0x05, 0, [2, 0]));
	await new Promise((r) => setImmediate(r));
	assert.equal(l2Packets.length, 2);
	assert.deepEqual(l2Packets[0], l1Packets[0]);
	assert.deepEqual(l2Packets[1], l1Packets[1]);
	assert.equal(toRelay.length, 1);
	assert.equal(toRelay[0][0], 0x05);

	// Both lanes CONNECT with local stream id 1; relay receives distinct ids 1 and 2.
	await w1.write(packet(0x01, 1, [1]));
	await w2.write(packet(0x01, 1, [1]));
	const id1 = streamIdOf(toRelay[1]);
	const id2 = streamIdOf(toRelay[2]);
	assert.notEqual(id1, id2);
	assert.equal(id1, 1);
	assert.equal(id2, 2);

	// Relay DATA on mapped stream id 2 returns to lane2 as stream id 1.
	relayCtrl.enqueue(packet(0x02, id2, [42]).buffer);
	await new Promise((r) => setImmediate(r));
	assert.equal(l2Packets.length, 3);
	assert.equal(l2Packets[2][0], 0x02);
	assert.equal(streamIdOf(l2Packets[2]), 1);
	assert.equal(l2Packets[2][5], 42);

	// Dropping lane1 sends voluntary CLOSE (0x04, reason 0x02) for id1 only.
	await w1.close();
	await new Promise((r) => setImmediate(r));
	const closePkt = toRelay[3];
	assert.equal(closePkt[0], 0x04);
	assert.equal(streamIdOf(closePkt), id1);
	assert.equal(closePkt[5], 0x02);
	assert.equal(split.lanes, 1);

	// Ending relay marks split.ended and closes lane2.
	relayCtrl.close();
	await Promise.all([p1, p2]);
	assert.equal(split.ended, true);
	assert.equal(split.lanes, 0);
	assert.ok(m1.value > 0);
});

test('lanePipe transfers packets over MessageChannel and ends cleanly', async () => {
	const mod = await bundleAndImport('src/transport/wispSplit.ts');
	const ch = new MessageChannel();
	const pipe = mod.lanePipe(ch.port1);

	const fromShard = [];
	ch.port2.onmessage = ({ data }) => {
		if (Array.isArray(data))
			fromShard.push(...data.map((b) => new Uint8Array(b)));
	};
	ch.port2.start();

	const reader = pipe.read.getReader();
	const writer = pipe.write.getWriter();

	ch.port2.postMessage(packet(0x03, 0, [1]).buffer);
	const first = await reader.read();
	assert.equal(new Uint8Array(first.value)[0], 0x03);

	await writer.write(packet(0x01, 7, [9]));
	await new Promise((r) => setTimeout(r, 15));
	assert.equal(fromShard.length, 1);
	assert.equal(streamIdOf(fromShard[0]), 7);

	ch.port2.postMessage('end');
	const end = await reader.read();
	assert.equal(end.done, true);
	ch.port2.close();
});
