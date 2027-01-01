import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { Meter, WispSplit } = await loadModule('src/transport/wispSplit.ts');
const { privateChannel, onPort, closePort, messageOf } = await loadModule(
	'src/transport/ports.ts',
);

const pkt = (type, id, extra = []) => {
	const out = new Uint8Array(5 + extra.length);
	out[0] = type;
	out[1] = id & 0xff;
	out[2] = (id >>> 8) & 0xff;
	out[3] = (id >>> 16) & 0xff;
	out[4] = (id >>> 24) & 0xff;
	out.set(extra, 5);
	return out;
};

const idOf = (buf) => {
	const b = new Uint8Array(buf);
	return (b[1] | (b[2] << 8) | (b[3] << 16) | (b[4] << 24)) >>> 0;
};

describe('src/transport/wispSplit', () => {
	test('decays Meter bytes and multiplexes two local lanes over one Wisp pipe', async () => {
		const meter = new Meter();
		assert.equal(meter.value, 0);
		meter.add(1000);
		const afterAdd = meter.value;
		assert.ok(afterAdd > 0 && afterAdd <= 1000);

		const toRelay = [];
		let serverController;
		const pipe = {
			read: new ReadableStream({
				start(controller) {
					serverController = controller;
				},
			}),
			write: new WritableStream({
				write(chunk) {
					toRelay.push([chunk[0], idOf(chunk)]);
				},
			}),
		};

		const split = new WispSplit(pipe);
		const lane1 = split.attachLocal(meter);
		const lane2 = split.attachLocal();
		assert.equal(split.lanes, 2);

		const r1 = lane1.read.getReader();
		const r2 = lane2.read.getReader();
		const w1 = lane1.write.getWriter();
		const w2 = lane2.write.getWriter();

		// Wisp v1 greeting: CONTINUE on stream 0
		serverController.enqueue(pkt(0x03, 0, [16, 0, 0, 0]).buffer);
		const g1 = await r1.read();
		const g2 = await r2.read();
		assert.equal(new Uint8Array(g1.value)[0], 0x03);
		assert.equal(new Uint8Array(g2.value)[0], 0x03);

		// Both lanes CONNECT with local stream id 1; relay sees distinct ids
		await w1.write(pkt(0x01, 1, [0x01]));
		await w2.write(pkt(0x01, 1, [0x01]));
		assert.equal(toRelay.length, 2);
		assert.notEqual(toRelay[0][1], toRelay[1][1]);

		// Lane CLOSE on stream 0 is dropped so other lanes stay alive
		await w1.write(pkt(0x04, 0));
		assert.equal(toRelay.length, 2);

		// Server DATA for lane2's mapped id returns to lane2 as id 1
		serverController.enqueue(pkt(0x02, toRelay[1][1], [42]).buffer);
		const d2 = await r2.read();
		assert.equal(new Uint8Array(d2.value)[0], 0x02);
		assert.equal(idOf(d2.value), 1);

		serverController.close();
		assert.equal((await r1.read()).done, true);
		assert.equal((await r2.read()).done, true);
		assert.equal(split.ended, true);
	});
});

describe('src/transport/ports', () => {
	test('exchanges data and transferred ports over privateChannel', async () => {
		const [a, b] = privateChannel();
		const [x, y] = privateChannel();
		const received = new Promise((resolve) => {
			onPort(a, 'message', (data, ports) => resolve({ data, ports }));
		});
		b.postMessage({ hello: 'world' }, [x]);
		const msg = await received;
		assert.deepEqual(msg.data, { hello: 'world' });
		assert.equal(msg.ports.length, 1);

		const ev = new MessageEvent('message', { data: 'ok' });
		assert.equal(messageOf(ev)?.data, 'ok');

		closePort(msg.ports[0]);
		closePort(y);
		closePort(a);
		closePort(b);
	});
});
