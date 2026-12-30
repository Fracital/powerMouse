import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = fileURLToPath(new URL('../../', import.meta.url));
const outDir = `${root}test/out/`;
mkdirSync(outDir, { recursive: true });
const entry = `${outDir}turn-allocation-entry.mjs`;
const bundle = `${outDir}turn-allocation.mjs`;

writeFileSync(
	entry,
	`export { TurnAllocation } from ${JSON.stringify(`${root}src/rtc/turn.ts`)};
export {
	ATTR_DATA,
	ATTR_ERROR_CODE,
	ATTR_LIFETIME,
	ATTR_MESSAGE_INTEGRITY,
	ATTR_NONCE,
	ATTR_REALM,
	ATTR_USERNAME,
	ATTR_XOR_MAPPED_ADDRESS,
	ATTR_XOR_PEER_ADDRESS,
	ATTR_XOR_RELAYED_ADDRESS,
	attributeOf,
	encodeAddress,
	parseStun,
	stunMessage,
} from ${JSON.stringify(`${root}src/rtc/stun.ts`)};
`,
);

await esbuild.build({
	entryPoints: [entry],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	outfile: bundle,
	logLevel: 'silent',
});

const {
	TurnAllocation,
	ATTR_DATA,
	ATTR_ERROR_CODE,
	ATTR_LIFETIME,
	ATTR_MESSAGE_INTEGRITY,
	ATTR_NONCE,
	ATTR_REALM,
	ATTR_USERNAME,
	ATTR_XOR_MAPPED_ADDRESS,
	ATTR_XOR_PEER_ADDRESS,
	ATTR_XOR_RELAYED_ADDRESS,
	attributeOf,
	encodeAddress,
	parseStun,
	stunMessage,
} = await import(pathToFileURL(bundle).href);

const enc = new TextEncoder();
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

/** wait until `sent` holds `count` messages */
async function sentCount(sent, count) {
	for (let i = 0; i < 200 && sent.length < count; i++) await tick();
	assert.ok(
		sent.length >= count,
		`expected ${count} sends, got ${sent.length}`,
	);
}

function makeStream() {
	const sent = [];
	let closed = 0;
	return {
		sent,
		get closed() {
			return closed;
		},
		stream: {
			send: (bytes) => sent.push(bytes.slice()),
			close: () => closed++,
		},
	};
}

const errorCode = (code) => {
	const value = new Uint8Array(4);
	value[2] = Math.floor(code / 100);
	value[3] = code % 100;
	return value;
};

test('TurnAllocation runs the 401 long-term credential flow and signs the retry', async () => {
	const wire = makeStream();
	let allocated = null;
	let failed = null;
	const turn = new TurnAllocation({
		username: 'user',
		credential: 'secret',
		stream: wire.stream,
		onAllocated: (relayed, mapped) => (allocated = { relayed, mapped }),
		onFailed: (reason) => (failed = reason),
		onData: () => {},
	});
	try {
		await sentCount(wire.sent, 1);
		const first = parseStun(wire.sent[0]);
		assert.equal(first.type, 0x0003);
		// the first request has no credentials
		assert.equal(attributeOf(first, ATTR_USERNAME), null);

		const realm = enc.encode('example.test');
		const nonce = enc.encode('abc123nonce');
		turn.receive(
			stunMessage(0x0113, first.id, [
				[ATTR_ERROR_CODE, errorCode(401)],
				[ATTR_REALM, realm],
				[ATTR_NONCE, nonce],
			]),
		);

		await sentCount(wire.sent, 2);
		const second = parseStun(wire.sent[1]);
		assert.equal(second.type, 0x0003);
		assert.deepEqual(
			Array.from(attributeOf(second, ATTR_USERNAME)),
			Array.from(enc.encode('user')),
		);
		assert.deepEqual(
			Array.from(attributeOf(second, ATTR_REALM)),
			Array.from(realm),
		);
		assert.deepEqual(
			Array.from(attributeOf(second, ATTR_NONCE)),
			Array.from(nonce),
		);

		// the integrity is HMAC-SHA1 keyed with MD5(user:realm:pass) over the
		// message up to its own attribute
		const key = createHash('md5').update('user:example.test:secret').digest();
		const expected = createHmac('sha1', key)
			.update(wire.sent[1].subarray(0, wire.sent[1].length - 24))
			.digest();
		assert.deepEqual(
			Array.from(attributeOf(second, ATTR_MESSAGE_INTEGRITY)),
			Array.from(expected),
		);

		const lifetime = new Uint8Array(4);
		new DataView(lifetime.buffer).setUint32(0, 900);
		turn.receive(
			stunMessage(0x0103, second.id, [
				[
					ATTR_XOR_RELAYED_ADDRESS,
					encodeAddress('198.51.100.9', 49152, second.id),
				],
				[
					ATTR_XOR_MAPPED_ADDRESS,
					encodeAddress('203.0.113.5', 40000, second.id),
				],
				[ATTR_LIFETIME, lifetime],
			]),
		);
		await tick(20);
		assert.equal(failed, null);
		assert.deepEqual(allocated, {
			relayed: { address: '198.51.100.9', port: 49152 },
			mapped: { address: '203.0.113.5', port: 40000 },
		});
	} finally {
		turn.close();
	}
	await tick(20);
	assert.equal(wire.closed, 1);
});

test('TurnAllocation reports refused for an error answer without credentials to retry', async () => {
	const wire = makeStream();
	let failed = null;
	const turn = new TurnAllocation({
		username: 'user',
		credential: 'secret',
		stream: wire.stream,
		onAllocated: () => assert.fail('must not allocate'),
		onFailed: (reason) => (failed = reason),
		onData: () => {},
	});
	try {
		await sentCount(wire.sent, 1);
		const first = parseStun(wire.sent[0]);
		// a 403 with no nonce is no 401/438 to retry
		turn.receive(
			stunMessage(0x0113, first.id, [[ATTR_ERROR_CODE, errorCode(403)]]),
		);
		await tick(20);
		assert.equal(failed, 'refused');
	} finally {
		turn.close();
	}
});

test('TurnAllocation framed receive reassembles split messages and ignores garbage', async () => {
	const wire = makeStream();
	const data = [];
	const turn = new TurnAllocation({
		username: 'u',
		credential: 'p',
		stream: wire.stream,
		framed: true,
		onAllocated: () => {},
		onFailed: () => {},
		onData: (peer, bytes) => data.push([peer, Array.from(bytes)]),
	});
	try {
		const id = new Uint8Array(12).fill(7);
		const message = stunMessage(0x0017, id, [
			[ATTR_XOR_PEER_ADDRESS, encodeAddress('192.0.2.33', 5000, id)],
			[ATTR_DATA, new Uint8Array([1, 2, 3])],
		]);
		// split mid-header, then mid-attribute, then the rest plus a second copy
		turn.receive(message.subarray(0, 3));
		turn.receive(message.subarray(3, 30));
		turn.receive(message.subarray(30));
		assert.deepEqual(data, [['192.0.2.33:5000', [1, 2, 3]]]);

		turn.receive(message);
		assert.equal(data.length, 2);

		// a first byte that is neither STUN (00) nor ChannelData (01): dropped
		turn.receive(new Uint8Array([0x80, 0, 0, 4, 1, 2, 3, 4]));
		assert.equal(data.length, 2);

		// ChannelData for a channel nobody bound is ignored
		turn.receive(new Uint8Array([0x40, 0x00, 0, 4, 9, 9, 9, 9]));
		assert.equal(data.length, 2);
	} finally {
		turn.close();
	}
});
