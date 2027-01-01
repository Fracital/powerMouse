import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadPacketBatch() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					PacketBatch,
					ownBuffer,
					wispFeed,
				} from './src/transport/packetBatch.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

function wispPacket(type, streamId) {
	const buf = new ArrayBuffer(5);
	const view = new DataView(buf);
	view.setUint8(0, type);
	view.setUint32(1, streamId, true);
	return buf;
}

test('PacketBatch flushes at max threshold, on manual flush, and drops on clear', async () => {
	const { PacketBatch, ownBuffer } = await loadPacketBatch();
	const posted = [];
	const batch = new PacketBatch((items) => posted.push(items), { max: 8 });

	batch.push(new ArrayBuffer(5));
	assert.equal(posted.length, 0);
	// Reaching max flushes immediately
	batch.push(new ArrayBuffer(3));
	assert.equal(posted.length, 1);
	assert.equal(posted[0].length, 2);

	// clear drops pending packets
	batch.push(new ArrayBuffer(2));
	batch.clear();
	batch.flush();
	assert.equal(posted.length, 1);

	// ownBuffer reuses full owner buffer and slices views
	const owned = new Uint8Array(4);
	assert.equal(ownBuffer(owned), owned.buffer);
	const sub = owned.subarray(1, 3);
	const copied = ownBuffer(sub);
	assert.notEqual(copied, owned.buffer);
	assert.equal(copied.byteLength, 2);
});

test('wispFeed defers CLOSE for a stream that saw DATA in the same task until flush or next turn', async () => {
	const { wispFeed } = await loadPacketBatch();
	const seen = [];
	const feed = wispFeed((pkt) => {
		const dv = new DataView(pkt);
		seen.push([dv.getUint8(0), dv.getUint32(1, true)]);
	});

	// DATA on stream 1 goes through immediately
	feed.push(wispPacket(0x02, 1));
	// CLOSE on stream 2 (no DATA this task) goes through immediately
	feed.push(wispPacket(0x04, 2));
	// CLOSE on stream 1 is deferred, and subsequent packet queues behind it
	feed.push(wispPacket(0x04, 1));
	feed.push(wispPacket(0x02, 3));

	assert.deepEqual(seen, [
		[0x02, 1],
		[0x04, 2],
	]);

	feed.flush();
	assert.deepEqual(seen, [
		[0x02, 1],
		[0x04, 2],
		[0x04, 1],
		[0x02, 3],
	]);
});
