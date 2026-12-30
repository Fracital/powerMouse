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

function makeInfoPacket(extensions = [], streamId = 0) {
	const totalExt = extensions.reduce((sum, [, p]) => sum + 5 + p.length, 0);
	const out = new Uint8Array(7 + totalExt);
	const view = new DataView(out.buffer);
	out[0] = 0x05; // INFO
	view.setUint32(1, streamId, true);
	out[5] = 2; // version major
	out[6] = 0; // version minor
	let at = 7;
	for (const [id, payload] of extensions) {
		out[at] = id;
		view.setUint32(at + 1, payload.length, true);
		out.set(payload, at + 5);
		at += 5 + payload.length;
	}
	return out;
}

function u32leBytes(value) {
	const out = new Uint8Array(4);
	new DataView(out.buffer).setUint32(0, value, true);
	return out;
}

test('streamCredit: parses 0xE2 credit and 0xE3 stream-limit INFO extensions', async () => {
	const mod = await bundleAndImport('src/transport/streamCredit.ts');
	assert.equal(mod.STREAM_CREDIT, 0xe2);
	assert.equal(mod.STREAM_LIMIT, 0xe3);
	assert.equal(mod.UPLOAD_CREDIT, 0xe4);

	const creditInfo = makeInfoPacket([[0xe2, new Uint8Array(0)]]);
	assert.equal(mod.namesStreamCredit(creditInfo), true);
	assert.equal(mod.serverStreamLimit(creditInfo), null);

	assert.equal(
		mod.namesStreamCredit(makeInfoPacket([[0xe2, new Uint8Array(0)]], 1)),
		false,
	);
	assert.equal(mod.namesStreamCredit(new Uint8Array([0x05, 0, 0])), false);
	assert.equal(
		mod.namesStreamCredit(new Uint8Array([0x03, 0, 0, 0, 0, 2, 0])),
		false,
	);

	const truncated = new Uint8Array([0x05, 0, 0, 0, 0, 2, 0, 0xe2, 10, 0, 0, 0]);
	assert.equal(mod.namesStreamCredit(truncated), false);

	const limitInfo = makeInfoPacket([[0xe3, u32leBytes(64)]]);
	assert.equal(mod.serverStreamLimit(limitInfo), 64);
	assert.equal(
		mod.serverStreamLimit(makeInfoPacket([[0xe3, u32leBytes(0)]])),
		null,
	);
	assert.equal(
		mod.serverStreamLimit(makeInfoPacket([[0xe3, new Uint8Array(2)]])),
		null,
	);
	assert.equal(
		mod.serverStreamLimit(makeInfoPacket([[0xe3, u32leBytes(64)]], 2)),
		null,
	);
});

test('streamCredit: StreamCreditWatch and watchCredit update relayCredit accurately', async () => {
	const mod = await bundleAndImport('src/transport/streamCredit.ts');
	const creditInfo = makeInfoPacket([[0xe2, new Uint8Array(0)]]);
	const v1Continue = new Uint8Array([0x03, 0, 0, 0, 0, 0, 0, 0, 0]);

	assert.equal(mod.relayCredit.on, false);
	const w1 = new mod.StreamCreditWatch();
	w1.fromServer(creditInfo);
	assert.equal(mod.relayCredit.on, false);
	w1.fromClient(creditInfo);
	assert.equal(w1.on, true);
	assert.equal(mod.relayCredit.on, true);

	// A newer v1 connection overrides relayCredit while open.
	const w2 = new mod.StreamCreditWatch();
	w2.fromServer(v1Continue);
	assert.equal(w2.on, false);
	assert.equal(mod.relayCredit.on, false);

	// Closing w2 restores w1's credit verdict.
	w2.end();
	assert.equal(mod.relayCredit.on, true);
	w1.end();
	assert.equal(mod.relayCredit.on, false);

	const seenOut = [];
	const watched = mod.watchCredit(
		new ReadableStream({
			start(controller) {
				controller.enqueue(creditInfo.slice().buffer);
				controller.close();
			},
		}),
		new WritableStream({
			write(packet) {
				seenOut.push(packet);
			},
		}),
	);
	const writer = watched.write.getWriter();
	await writer.write(creditInfo);
	const reader = watched.read.getReader();
	const first = await reader.read();
	assert.equal(first.done, false);
	assert.equal(seenOut.length, 1);
	await writer.close();
	assert.equal(mod.relayCredit.on, false);
});

test('riderPace: delivers packets, reports took, and handles UDP bypass and end()', async () => {
	const mod = await bundleAndImport('src/transport/riderPace.ts');
	const posted = [];
	const enqueued = [];
	const port = {
		postMessage(msg) {
			posted.push(msg);
		},
	};
	const pace = mod.paceRider(port, (pkt) => enqueued.push(pkt));

	// Client sends CONNECT UDP on stream 7.
	const udpConnect = new Uint8Array([0x01, 7, 0, 0, 0, 0x02]);
	pace.sent(udpConnect);

	const udpData = new Uint8Array([0x02, 7, 0, 0, 0, 1, 2, 3]).buffer;
	const tcpData = new Uint8Array([0x02, 3, 0, 0, 0, 4, 5]).buffer;
	pace.take([udpData, tcpData]);

	assert.equal(enqueued.length, 2);
	assert.equal(enqueued[0], udpData);
	assert.equal(enqueued[1], tcpData);
	assert.equal(posted.length, 1);
	assert.deepEqual(posted[0], {
		took: udpData.byteLength + tcpData.byteLength,
	});

	// Close UDP stream 7 and end cleanly.
	pace.sent(new Uint8Array([0x04, 7, 0, 0, 0, 0]));
	pace.end(true);
	pace.take([tcpData]);
	assert.equal(enqueued.length, 2);
});
