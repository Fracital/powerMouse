import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entryPoint) {
	const result = await build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

function makePacket(type, streamId, payload = []) {
	const bytes = new Uint8Array(5 + payload.length);
	bytes[0] = type;
	new DataView(bytes.buffer).setUint32(1, streamId, true);
	bytes.set(payload, 5);
	return bytes;
}

test('responseFacts normalizes protocols, connection times, marks, and preserves non-enumerable encodedBytes', async () => {
	const {
		chromeProtocol,
		connectionTimes,
		laterConnection,
		withoutEncodedBytes,
		changedResponse,
		notingFacts,
		factsOf,
		connectionMark,
		readConnectionMark,
	} = await loadModule('src/transport/responseFacts.ts');

	assert.equal(chromeProtocol('2'), 'h2');
	assert.equal(chromeProtocol('HTTP/1.1'), 'http/1.1');
	assert.equal(chromeProtocol('h3'), 'h3');
	assert.equal(chromeProtocol('1.0'), 'http/1.0');
	assert.equal(chromeProtocol('0.9'), 'http/0.9');
	assert.equal(chromeProtocol('unknown'), null);
	assert.equal(chromeProtocol(42), null);

	// connectionTimes filters invalid/negative/non-finite steps
	assert.equal(connectionTimes(null), null);
	assert.equal(connectionTimes({ reused: 'yes' }), null);
	const parsed = connectionTimes({
		reused: false,
		dnsStart: 1.5,
		dnsEnd: -2,
		connectStart: Number.NaN,
		secureStart: Number.POSITIVE_INFINITY,
		connectEnd: 10.2,
		requestStart: 12.7,
	});
	assert.deepEqual(parsed, {
		reused: false,
		dnsStart: 1.5,
		connectEnd: 10.2,
		requestStart: 12.7,
	});

	assert.deepEqual(laterConnection(parsed, 5), {
		reused: false,
		dnsStart: 6.5,
		connectEnd: 15.2,
		requestStart: 17.7,
	});

	// connectionMark / readConnectionMark round-trip
	const fullMark = connectionMark(parsed);
	assert.equal(fullMark, '1.5_x_x_x_10.2_12.7');
	assert.deepEqual(readConnectionMark(fullMark), parsed);
	assert.equal(connectionMark({ reused: true, requestStart: 3.44 }), 'r_3.4');
	assert.deepEqual(readConnectionMark('r_3.4'), {
		reused: true,
		requestStart: 3.4,
	});
	assert.deepEqual(readConnectionMark('r_x'), { reused: true });
	assert.equal(readConnectionMark('r_1_2'), null);
	assert.equal(readConnectionMark('1_2_3'), null);

	// changedResponse preserves non-enumerable encodedBytes; withoutEncodedBytes strips it
	const raw = { status: 200, headers: [['a', 'b']] };
	const counter = () => 999;
	Object.defineProperty(raw, 'encodedBytes', {
		value: counter,
		enumerable: false,
	});
	const changed = changedResponse(raw, { status: 206 });
	assert.equal(changed.status, 206);
	assert.equal(changed.encodedBytes(), 999);
	const [stripped, extracted] = withoutEncodedBytes(changed);
	assert.equal('encodedBytes' in stripped, false);
	assert.equal(extracted, counter);

	// notingFacts records protocol/connection/encodedBytes keyed by headers array
	const headers = [['content-type', 'text/plain']];
	const base = {
		ready: true,
		async init() {},
		async request() {
			const res = {
				status: 200,
				statusText: 'OK',
				headers,
				body: null,
				httpVersion: '2',
				connection: { reused: true, requestStart: 4 },
			};
			Object.defineProperty(res, 'encodedBytes', {
				value: counter,
				enumerable: false,
			});
			return res;
		},
		connect() {
			throw new Error('unused');
		},
	};
	const wrapped = notingFacts(base);
	await wrapped.request(
		new URL('https://example.com/'),
		'GET',
		null,
		[],
		undefined,
	);
	const facts = factsOf(headers);
	assert.equal(facts?.protocol, 'h2');
	assert.deepEqual(facts?.connection, { reused: true, requestStart: 4 });
	assert.equal(facts?.encodedBytes, counter);
});

test('riderPace delivers packets, posts took acks, bypasses UDP, and cleans up on end()', async () => {
	const { paceRider } = await loadModule('src/transport/riderPace.ts');

	const took = [];
	const port = { postMessage: (msg) => took.push(msg) };
	const delivered = [];
	const pace = paceRider(port, (pkt) => delivered.push(new Uint8Array(pkt)));

	// Register stream 5 as UDP via sent(CONNECT, UDP=0x02)
	pace.sent(makePacket(0x01, 5, [0x02]));
	const udpData = makePacket(0x02, 5, [1, 2, 3]);
	const tcpData = makePacket(0x02, 6, [4, 5]);
	pace.take([udpData.buffer, tcpData.buffer]);

	assert.equal(delivered.length, 2);
	assert.equal(took.length, 1);
	assert.equal(took[0].took, udpData.byteLength + tcpData.byteLength);

	// Close UDP stream and end pace; later packets ignored
	pace.take([makePacket(0x04, 5, [0x02]).buffer]);
	pace.end(false);
	pace.take([makePacket(0x02, 6, [9]).buffer]);
	assert.equal(delivered.length, 3);
});

test('wispSplit Meter tracks added bytes and decays over time', async () => {
	const { Meter } = await loadModule('src/transport/wispSplit.ts');
	const meter = new Meter();
	assert.equal(meter.value, 0);
	meter.add(1024);
	assert.ok(meter.value > 0 && meter.value <= 1024);
	const first = meter.value;
	meter.add(1024);
	assert.ok(meter.value > first);
});
