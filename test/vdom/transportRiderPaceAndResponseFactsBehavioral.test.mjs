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

const { paceRider } = await loadModule('src/transport/riderPace.ts');
const {
	chromeProtocol,
	connectionTimes,
	laterConnection,
	encodedBytesOf,
	withoutEncodedBytes,
	changedResponse,
	noteFacts,
	factsOf,
} = await loadModule('src/transport/responseFacts.ts');

const packet = (type, id, payloadLen = 4) => {
	const buf = new ArrayBuffer(5 + payloadLen);
	const view = new Uint8Array(buf);
	view[0] = type;
	view[1] = id & 0xff;
	return buf;
};

describe('src/transport/riderPace', () => {
	test('delivers packets, posts took acks, and bypasses pacing for UDP streams', async () => {
		const { port1, port2 } = new MessageChannel();
		const tooks = [];
		port1.onmessage = ({ data }) => {
			if (data?.took) tooks.push(data.took);
		};
		port1.start();

		const delivered = [];
		const pace = paceRider(port2, (buf) => {
			const v = new Uint8Array(buf);
			delivered.push(`${v[0]}:${v[1]}:${buf.byteLength}`);
		});

		try {
			const connectUdp = new Uint8Array(6);
			connectUdp[0] = 0x01;
			connectUdp[1] = 5;
			connectUdp[5] = 0x02;
			pace.sent(connectUdp);

			pace.take([packet(0x02, 5, 3), packet(0x02, 2, 4), packet(0x04, 5, 0)]);
			await new Promise((resolve) => setTimeout(resolve, 15));

			assert.deepEqual(delivered, ['2:5:8', '4:5:5', '2:2:9']);
			assert.equal(
				tooks.reduce((a, b) => a + b, 0),
				8 + 5 + 9,
			);
			pace.end(true);
		} finally {
			port1.close();
			port2.close();
		}
	});
});

describe('src/transport/responseFacts', () => {
	test('normalizes protocols, validates/shifts connection times, and preserves encodedBytes', () => {
		assert.equal(chromeProtocol('3'), 'h3');
		assert.equal(chromeProtocol('h2'), 'h2');
		assert.equal(chromeProtocol('HTTP/2.0'), 'h2');
		assert.equal(chromeProtocol('1.1'), 'http/1.1');
		assert.equal(chromeProtocol('http/1.0'), 'http/1.0');
		assert.equal(chromeProtocol('0.9'), 'http/0.9');
		assert.equal(chromeProtocol('4'), null);
		assert.equal(chromeProtocol(2), null);

		assert.equal(connectionTimes(null), null);
		assert.equal(connectionTimes({ reused: 'yes' }), null);
		const times = connectionTimes({
			reused: false,
			dnsStart: 1,
			dnsEnd: -2,
			connectStart: Number.NaN,
			requestStart: 10,
		});
		assert.deepEqual(times, { reused: false, dnsStart: 1, requestStart: 10 });
		assert.deepEqual(laterConnection(times, 5), {
			reused: false,
			dnsStart: 6,
			requestStart: 15,
		});

		const headers = [['content-type', 'text/plain']];
		const counter = () => 123;
		const resp = {
			headers,
			status: 200,
			httpVersion: '2',
			connection: { reused: true, requestStart: 4 },
		};
		Object.defineProperty(resp, 'encodedBytes', {
			value: counter,
			enumerable: false,
			configurable: true,
		});

		assert.equal(encodedBytesOf(resp), counter);
		const [stripped, extracted] = withoutEncodedBytes(resp);
		assert.equal(extracted, counter);
		assert.equal(encodedBytesOf(stripped), null);

		const changed = changedResponse(resp, { status: 206 });
		assert.equal(changed.status, 206);
		assert.equal(encodedBytesOf(changed), counter);
		assert.equal(
			Object.getOwnPropertyDescriptor(changed, 'encodedBytes')?.enumerable,
			false,
		);

		noteFacts(resp);
		const facts = factsOf(headers);
		assert.equal(facts?.protocol, 'h2');
		assert.deepEqual(facts?.connection, { reused: true, requestStart: 4 });
		assert.equal(facts?.encodedBytes, counter);
		assert.equal(factsOf(null), undefined);
	});
});
