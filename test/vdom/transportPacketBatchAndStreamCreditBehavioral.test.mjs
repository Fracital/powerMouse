import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadTransportHelpers() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { PacketBatch, ownBuffer } from './src/transport/packetBatch.ts';
				export {
					STREAM_CREDIT,
					STREAM_LIMIT,
					namesStreamCredit,
					serverStreamLimit,
				} from './src/transport/streamCredit.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

function makeInfoPacket(extensions) {
	let len = 7;
	for (const ext of extensions) len += 5 + ext.payload.length;
	const pkt = new Uint8Array(len);
	pkt[0] = 0x05; // INFO
	// stream 0 (bytes 1..4 are 0), version 2.0 (bytes 5..6)
	pkt[5] = 0x02;
	let at = 7;
	for (const ext of extensions) {
		pkt[at] = ext.id;
		const n = ext.payload.length;
		pkt[at + 1] = n & 0xff;
		pkt[at + 2] = (n >>> 8) & 0xff;
		pkt[at + 3] = (n >>> 16) & 0xff;
		pkt[at + 4] = (n >>> 24) & 0xff;
		pkt.set(ext.payload, at + 5);
		at += 5 + n;
	}
	return pkt;
}

test('PacketBatch flushes on max threshold and ownBuffer handles full buffer vs view slice', async () => {
	const { PacketBatch, ownBuffer } = await loadTransportHelpers();

	const full = new Uint8Array(16384);
	assert.equal(ownBuffer(full), full.buffer);

	const backing = new Uint8Array(1024);
	const view = backing.subarray(128, 640);
	const copy = ownBuffer(view);
	assert.notEqual(copy, backing.buffer);
	assert.equal(copy.byteLength, 512);

	// 100 x 1.4KB flushes at max threshold and on explicit flush.
	const flushed = [];
	const batch = new PacketBatch((items) => flushed.push(items), { max: 4096 });
	for (let i = 0; i < 100; i++) batch.push(new ArrayBuffer(1400));
	batch.flush();
	const total1400 = flushed.reduce((acc, arr) => acc + arr.length, 0);
	assert.equal(total1400, 100);
	assert.ok(flushed.length > 1);

	// 100 x 64B stays in one batch and flushes cleanly.
	const small = [];
	const smallBatch = new PacketBatch((items) => small.push(items), {
		max: 1024 * 1024,
	});
	for (let i = 0; i < 100; i++) smallBatch.push(new ArrayBuffer(64));
	smallBatch.flush();
	assert.equal(small.length, 1);
	assert.equal(small[0].length, 100);

	// clear() drops pending packets without posting.
	smallBatch.push(new ArrayBuffer(64));
	smallBatch.clear();
	smallBatch.flush();
	assert.equal(small.length, 1);
});

test('namesStreamCredit and serverStreamLimit parse INFO extensions accurately', async () => {
	const { STREAM_CREDIT, STREAM_LIMIT, namesStreamCredit, serverStreamLimit } =
		await loadTransportHelpers();

	const noExt = makeInfoPacket([]);
	assert.equal(namesStreamCredit(noExt), false);
	assert.equal(serverStreamLimit(noExt), null);

	const limitBuf = new Uint8Array([0x40, 0x01, 0x00, 0x00]); // 320 LE
	const withBoth = makeInfoPacket([
		{ id: STREAM_CREDIT, payload: new Uint8Array(0) },
		{ id: STREAM_LIMIT, payload: limitBuf },
	]);
	assert.equal(namesStreamCredit(withBoth), true);
	assert.equal(serverStreamLimit(withBoth), 320);

	// 0 means unlimited -> null.
	const unlimited = makeInfoPacket([
		{ id: STREAM_LIMIT, payload: new Uint8Array([0, 0, 0, 0]) },
	]);
	assert.equal(serverStreamLimit(unlimited), null);

	// Non-zero stream ID is ignored.
	withBoth[1] = 1;
	assert.equal(namesStreamCredit(withBoth), false);
	assert.equal(serverStreamLimit(withBoth), null);

	// Truncated extension payload stops safely.
	const truncated = makeInfoPacket([
		{ id: STREAM_LIMIT, payload: new Uint8Array([1, 2, 3, 4]) },
	]).subarray(0, 14);
	assert.equal(serverStreamLimit(truncated), null);
});
