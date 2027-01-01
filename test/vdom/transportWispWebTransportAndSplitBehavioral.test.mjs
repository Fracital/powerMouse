import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { relayPlan, discoveryURL } from './src/transport/wispWebTransport.ts';
				export { Meter, WispSplit, lanePipe } from './src/transport/wispSplit.ts';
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

const streamIdOf = (buf) => {
	const u = new Uint8Array(buf);
	return (u[1] | (u[2] << 8) | (u[3] << 16) | (u[4] << 24)) >>> 0;
};

test('relayPlan and discoveryURL derive plans for wss, ws, explicit discovery, and direct url', async () => {
	const { relayPlan, discoveryURL } = await loadModules();

	const derivedWss = relayPlan('wss://relay.example/wisp/', {});
	assert.deepEqual(derivedWss, {
		key: 'wisp wss://relay.example/wisp/',
		discovery: 'https://relay.example/webtransport.json',
		direct: 'https://relay.example/wisp/',
		derived: true,
	});
	assert.equal(
		discoveryURL('wss://relay.example/wisp/', {}),
		'https://relay.example/webtransport.json',
	);

	const derivedWs = relayPlan('ws://relay.example:8080/wisp/', {});
	assert.deepEqual(derivedWs, {
		key: 'wisp ws://relay.example:8080/wisp/',
		discovery: 'http://relay.example:8080/webtransport.json',
	});

	const explicitDiscovery = relayPlan('wss://relay.example/wisp/', {
		discovery: '/custom-wt.json',
	});
	assert.deepEqual(explicitDiscovery, {
		key: 'https://relay.example/custom-wt.json',
		discovery: 'https://relay.example/custom-wt.json',
	});
	assert.equal(
		discoveryURL('wss://relay.example/wisp/', {
			discovery: '/custom-wt.json',
		}),
		'https://relay.example/custom-wt.json',
	);

	const explicitDirect = relayPlan('wss://relay.example/wisp/', {
		url: 'https://wt.example/session',
	});
	assert.deepEqual(explicitDirect, {
		key: 'https://wt.example/session',
		direct: 'https://wt.example/session',
	});
	assert.equal(
		discoveryURL('wss://relay.example/wisp/', {
			url: 'https://wt.example/session',
		}),
		undefined,
	);
});

test('Meter decays byte count by half every 500ms', async (t) => {
	const { Meter } = await loadModules();
	let now = 1000;
	t.mock.method(performance, 'now', () => now);

	const meter = new Meter();
	assert.equal(meter.value, 0);

	meter.add(1000);
	assert.equal(meter.value, 1000);

	now += 500;
	assert.ok(Math.abs(meter.value - 500) < 0.001);

	meter.add(500);
	assert.ok(Math.abs(meter.value - 1000) < 0.001);
});

test('WispSplit and lanePipe replay v2 greeting, remap stream ids, and close dropped lane streams', async () => {
	const { WispSplit, lanePipe, Meter } = await loadModules();

	const relaySent = [];
	let relayRead;
	const relayPipe = {
		read: new ReadableStream({
			start(c) {
				relayRead = c;
			},
		}),
		write: new WritableStream({
			write(chunk) {
				relaySent.push(chunk.slice());
			},
		}),
	};

	const split = new WispSplit(relayPipe);
	const meter1 = new Meter();
	const meter2 = new Meter();

	const lane1 = split.attachLocal(meter1);
	const ch = new MessageChannel();
	split.attach(ch.port1, meter2);
	const lane2 = lanePipe(ch.port2);

	assert.equal(split.lanes, 2);
	assert.equal(split.ended, false);

	const r1 = lane1.read.getReader();
	const w1 = lane1.write.getWriter();
	const r2 = lane2.read.getReader();
	const w2 = lane2.write.getWriter();

	// Relay sends Wisp v2 INFO + CONTINUE on stream 0
	const info = makePacket(0x05, 0, [2, 0]);
	const cont = makePacket(0x03, 0, [1, 0, 0, 0]);
	relayRead.enqueue(info.slice().buffer);
	relayRead.enqueue(cont.slice().buffer);

	// Primary lane receives INFO + CONTINUE immediately
	assert.equal(new Uint8Array((await r1.read()).value)[0], 0x05);
	assert.equal(new Uint8Array((await r1.read()).value)[0], 0x03);

	// Primary answers with its own INFO; handshake settles and replays greeting to lane2
	await w1.write(makePacket(0x05, 0, [2, 0]));
	assert.equal(new Uint8Array((await r2.read()).value)[0], 0x05);
	assert.equal(new Uint8Array((await r2.read()).value)[0], 0x03);
	assert.ok(meter1.value > 0);
	assert.ok(meter2.value > 0);

	// Both lanes open stream id 1; WispSplit remaps them to distinct connection ids
	await w1.write(makePacket(0x01, 1, [0x01, 0x50, 0x00]));
	await w2.write(makePacket(0x01, 1, [0x01, 0x50, 0x00]));
	// Wait for lanePipe PacketBatch microtask/task flush
	await new Promise((r) => setTimeout(r, 20));

	const connects = relaySent.filter((p) => p[0] === 0x01);
	assert.equal(connects.length, 2);
	const cid1 = streamIdOf(connects[0]);
	const cid2 = streamIdOf(connects[1]);
	assert.notEqual(cid1, cid2);

	// Relay sends DATA on cid2; lane2 receives it with its own stream id 1
	relayRead.enqueue(makePacket(0x02, cid2, [9, 8]).buffer);
	const d2 = new Uint8Array((await r2.read()).value);
	assert.equal(d2[0], 0x02);
	assert.equal(streamIdOf(d2), 1);

	// Dropping lane2 sends a voluntary CLOSE (reason 0x02) for cid2 to the relay
	lane2.end();
	await new Promise((r) => setTimeout(r, 20));
	const close2 = relaySent.find((p) => p[0] === 0x04 && streamIdOf(p) === cid2);
	assert.ok(close2);
	assert.equal(close2[5], 0x02);
	assert.equal(split.lanes, 1);

	// End relay connection cleanly
	relayRead.close();
	await new Promise((r) => setTimeout(r, 20));
	assert.equal(split.ended, true);
	await w1.close().catch(() => {});
	r1.releaseLock();
	r2.releaseLock();
	ch.port1.close();
	ch.port2.close();
});
