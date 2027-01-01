import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					profileWorker,
					serviceWorkerScript,
					forgetProfile,
				} from './src/controller/profiles.ts';
				export { Meter, WispSplit } from './src/transport/wispSplit.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

function makePacket(type, streamId, payload = []) {
	const buf = new ArrayBuffer(5 + payload.length);
	const view = new Uint8Array(buf);
	view[0] = type;
	view[1] = streamId & 0xff;
	view[2] = (streamId >>> 8) & 0xff;
	view[3] = (streamId >>> 16) & 0xff;
	view[4] = (streamId >>> 24) & 0xff;
	view.set(payload, 5);
	return buf;
}

test('profiles: profileWorker, serviceWorkerScript, and forgetProfile default guard', async () => {
	const { profileWorker, serviceWorkerScript, forgetProfile } =
		await loadModules();

	assert.equal(profileWorker(''), '');

	const store = new Map();
	const prevStorage = globalThis.localStorage;
	globalThis.localStorage = {
		getItem: (k) => (store.has(k) ? store.get(k) : null),
		setItem: (k, v) => store.set(k, String(v)),
	};
	try {
		const q1 = profileWorker('tor');
		const q2 = profileWorker('tor');
		assert.equal(q1, q2);
		const params = new URLSearchParams(q1);
		assert.equal(params.get('profile'), 'tor');
		const workerName = params.get('worker');
		assert.match(workerName, /^[a-z0-9]{10}$/);

		const swUrl = serviceWorkerScript(
			'https://proxy.example/stomp/',
			undefined,
			'tor',
		);
		assert.equal(swUrl.searchParams.get('profile'), 'tor');
		assert.equal(swUrl.searchParams.get('worker'), workerName);
	} finally {
		if (prevStorage === undefined) delete globalThis.localStorage;
		else globalThis.localStorage = prevStorage;
	}

	await assert.rejects(() => forgetProfile(''), TypeError);
});

test('Meter: accumulates bytes and decays over time', async () => {
	const { Meter } = await loadModules();
	const meter = new Meter();
	assert.equal(meter.value, 0);
	meter.add(1000);
	const afterAdd = meter.value;
	assert.ok(afterAdd > 900 && afterAdd <= 1000);
	await new Promise((resolve) => setTimeout(resolve, 60));
	assert.ok(meter.value < afterAdd);
});

test('WispSplit: replays greeting to second lane and remaps stream ids', async () => {
	const { WispSplit } = await loadModules();
	const sentToRelay = [];
	let relayController;
	const relayRead = new ReadableStream({
		start(c) {
			relayController = c;
		},
	});
	const relayWrite = new WritableStream({
		write(pkt) {
			sentToRelay.push(new Uint8Array(pkt.slice()));
		},
	});

	const split = new WispSplit({ read: relayRead, write: relayWrite });
	assert.equal(split.ended, false);
	assert.equal(split.lanes, 0);

	const lane1 = split.attachLocal();
	const lane2 = split.attachLocal();
	assert.equal(split.lanes, 2);

	const r1 = lane1.read.getReader();
	const r2 = lane2.read.getReader();
	const w1 = lane1.write.getWriter();
	const w2 = lane2.write.getWriter();

	// Relay sends v1 CONTINUE on stream 0; lane1 receives it first, lane2 gets greeting replay
	const cont = makePacket(0x03, 0, [0, 0, 0, 1]);
	relayController.enqueue(cont);

	const g1 = await r1.read();
	const g2 = await r2.read();
	assert.equal(new Uint8Array(g1.value)[0], 0x03);
	assert.equal(new Uint8Array(g2.value)[0], 0x03);

	// Both lanes CONNECT with own stream id 1; relay sees distinct stream ids 1 and 2
	await w1.write(new Uint8Array(makePacket(0x01, 1)));
	await w2.write(new Uint8Array(makePacket(0x01, 1)));
	assert.equal(sentToRelay.length, 2);
	const relayId1 = sentToRelay[0][1];
	const relayId2 = sentToRelay[1][1];
	assert.notEqual(relayId1, relayId2);

	// Relay sends DATA on relayId2; lane2 receives it remapped back to its own id 1
	relayController.enqueue(makePacket(0x02, relayId2, [42]));
	const d2 = await r2.read();
	const d2Bytes = new Uint8Array(d2.value);
	assert.equal(d2Bytes[0], 0x02);
	assert.equal(d2Bytes[1], 1);
	assert.equal(d2Bytes[5], 42);

	relayController.close();
	const end1 = await r1.read();
	const end2 = await r2.read();
	assert.equal(end1.done, true);
	assert.equal(end2.done, true);
	assert.equal(split.ended, true);
	assert.equal(split.lanes, 0);
});
