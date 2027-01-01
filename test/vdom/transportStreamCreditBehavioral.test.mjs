import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const built = await esbuild.build({
	entryPoints: [`${root}src/transport/streamCredit.ts`],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const {
	STREAM_CREDIT,
	STREAM_LIMIT,
	namesStreamCredit,
	serverStreamLimit,
	relayCredit,
	StreamCreditWatch,
	watchCredit,
} = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}#transport-stream-credit-w764`
);

function buildInfo(extensions = [], streamId = 0) {
	let extBytes = 0;
	for (const ext of extensions) extBytes += 5 + ext.data.length;
	const packet = new Uint8Array(7 + extBytes);
	const view = new DataView(packet.buffer);
	packet[0] = 0x05;
	view.setUint32(1, streamId, true);
	packet[5] = 2;
	packet[6] = 0;
	let at = 7;
	for (const ext of extensions) {
		packet[at] = ext.id;
		view.setUint32(at + 1, ext.data.length, true);
		packet.set(ext.data, at + 5);
		at += 5 + ext.data.length;
	}
	return packet;
}

function u32leBytes(value) {
	const out = new Uint8Array(4);
	new DataView(out.buffer).setUint32(0, value, true);
	return out;
}

test('namesStreamCredit and serverStreamLimit parse Wisp INFO extensions and reject invalid packets', () => {
	const infoCredit = buildInfo([
		{ id: 0x01, data: new Uint8Array([9, 8]) },
		{ id: STREAM_CREDIT, data: new Uint8Array(0) },
	]);
	assert.equal(namesStreamCredit(infoCredit), true);
	assert.equal(namesStreamCredit(buildInfo([])), false);
	assert.equal(
		namesStreamCredit(
			buildInfo([{ id: STREAM_CREDIT, data: new Uint8Array(0) }], 1),
		),
		false,
	);
	assert.equal(namesStreamCredit(new Uint8Array([0x05, 0, 0, 0, 0, 2])), false);
	const nonInfo = infoCredit.slice();
	nonInfo[0] = 0x02;
	assert.equal(namesStreamCredit(nonInfo), false);

	const truncated = new Uint8Array(12);
	truncated[0] = 0x05;
	truncated[7] = STREAM_CREDIT;
	new DataView(truncated.buffer).setUint32(8, 100, true);
	assert.equal(namesStreamCredit(truncated), false);

	assert.equal(
		serverStreamLimit(
			buildInfo([
				{ id: 0x01, data: new Uint8Array([1]) },
				{ id: STREAM_LIMIT, data: u32leBytes(64) },
			]),
		),
		64,
	);
	assert.equal(
		serverStreamLimit(buildInfo([{ id: STREAM_LIMIT, data: u32leBytes(0) }])),
		null,
	);
	assert.equal(
		serverStreamLimit(
			buildInfo([{ id: STREAM_LIMIT, data: new Uint8Array([1, 2]) }]),
		),
		null,
	);
	assert.equal(serverStreamLimit(buildInfo([])), null);
	assert.equal(
		serverStreamLimit(
			buildInfo([{ id: STREAM_LIMIT, data: u32leBytes(16) }], 2),
		),
		null,
	);
});

test('StreamCreditWatch updates relayCredit across overlapping connections and v1 fallback', () => {
	const creditInfo = buildInfo([
		{ id: STREAM_CREDIT, data: new Uint8Array(0) },
	]);
	const continuePkt = new Uint8Array([0x03, 0, 0, 0, 0, 0, 0, 0, 0]);

	assert.equal(relayCredit.on, false);
	const w1 = new StreamCreditWatch();
	w1.fromClient(creditInfo);
	assert.equal(w1.settled, 0);

	w1.fromServer(creditInfo);
	assert.equal(w1.settled, 0);
	assert.equal(relayCredit.on, false);

	w1.fromClient(creditInfo);
	assert.equal(w1.on, true);
	assert.ok(w1.settled > 0);
	assert.equal(relayCredit.on, true);

	const w2 = new StreamCreditWatch();
	w2.fromServer(continuePkt);
	assert.equal(w2.on, false);
	assert.ok(w2.settled > w1.settled);
	assert.equal(relayCredit.on, false);

	w2.end();
	assert.equal(relayCredit.on, true);
	w1.end();
	assert.equal(relayCredit.on, false);
});

test('watchCredit forwards streams and updates relayCredit from INFO frames', async () => {
	const creditInfo = buildInfo([
		{ id: STREAM_CREDIT, data: new Uint8Array(0) },
	]);
	const payload = new Uint8Array([0x02, 1, 0, 0, 0, 42]);
	const written = [];

	const read = new ReadableStream({
		start(controller) {
			controller.enqueue(creditInfo.buffer.slice(0));
			controller.enqueue(payload.buffer.slice(0));
			controller.close();
		},
	});
	const write = new WritableStream({
		write(chunk) {
			written.push(chunk);
		},
	});

	const watched = watchCredit(read, write);
	const reader = watched.read.getReader();
	const first = await reader.read();
	assert.equal(first.done, false);
	assert.deepEqual(new Uint8Array(first.value), creditInfo);
	assert.equal(relayCredit.on, false);

	const writer = watched.write.getWriter();
	await writer.write(creditInfo);
	assert.equal(relayCredit.on, true);

	const second = await reader.read();
	assert.equal(second.done, false);
	assert.deepEqual(new Uint8Array(second.value), payload);
	const done = await reader.read();
	assert.equal(done.done, true);
	assert.equal(relayCredit.on, false);
	assert.equal(written.length, 1);
	await writer.close();
});
