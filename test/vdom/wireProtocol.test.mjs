import assert from 'node:assert/strict';
import test from 'node:test';
import {
	decodeWireFrame,
	encodeWireFrame,
	isWireFrame,
	sendWireFrame,
	WIRE_FLAG_HAS_PORTS,
	WIRE_FLAG_LZ4,
	WIRE_HEADER_BYTES,
	WIRE_OP,
} from '../../dist/vdom.mjs';

test('WireProtocol: round-trips all JS types without JSON', () => {
	const rawBytes = new Uint8Array([0, 1, 2, 127, 128, 255]);
	const payload = {
		undef: undefined,
		nil: null,
		t: true,
		f: false,
		zero: 0,
		negZero: -0,
		posInt: 42,
		negInt: -123456,
		maxInt32: 2147483647,
		minInt32: -2147483648,
		float: 3.141592653589793,
		inf: Infinity,
		negInf: -Infinity,
		nan: NaN,
		str: 'https://example.com/path?a=1&b=2',
		repeatedStr: 'https://example.com/path?a=1&b=2',
		unicode: 'hello world \u2603 \u{1f680}',
		bytes: rawBytes,
		arr: [1, 'two', { three: 3 }, [4, 5]],
		big: 9007199254740993123456n,
		negBig: -12345678901234567890n,
		date: new Date('2026-12-15T05:30:00.000Z'),
		regex: /hello\s+world/gi,
		err: new TypeError('bad origin'),
		map: new Map([
			['k1', 100],
			['k2', 200],
		]),
		set: new Set(['alpha', 'beta', 'alpha']),
	};

	const buf = encodeWireFrame(WIRE_OP.POST_MESSAGE, payload, { seq: 77 });
	assert.equal(isWireFrame(buf), true);
	assert.equal(buf instanceof ArrayBuffer, true);

	const decoded = decodeWireFrame(buf);
	assert.equal(decoded.opcode, WIRE_OP.POST_MESSAGE);
	assert.equal(decoded.seq, 77);
	const out = decoded.payload;
	assert.equal(out.undef, undefined);
	assert.equal(out.nil, null);
	assert.equal(out.t, true);
	assert.equal(out.f, false);
	assert.equal(out.zero, 0);
	assert.equal(Object.is(out.negZero, -0), true);
	assert.equal(out.posInt, 42);
	assert.equal(out.negInt, -123456);
	assert.equal(out.maxInt32, 2147483647);
	assert.equal(out.minInt32, -2147483648);
	assert.equal(out.float, 3.141592653589793);
	assert.equal(out.inf, Infinity);
	assert.equal(out.negInf, -Infinity);
	assert.equal(Number.isNaN(out.nan), true);
	assert.equal(out.str, payload.str);
	assert.equal(out.repeatedStr, payload.repeatedStr);
	assert.equal(out.unicode, payload.unicode);
	assert.deepEqual(Array.from(out.bytes), Array.from(rawBytes));
	assert.deepEqual(out.arr, payload.arr);
	assert.equal(out.big, payload.big);
	assert.equal(out.negBig, payload.negBig);
	assert.equal(out.date.getTime(), payload.date.getTime());
	assert.equal(out.regex.source, payload.regex.source);
	assert.equal(out.regex.flags, payload.regex.flags);
	assert.equal(out.err instanceof Error, true);
	assert.equal(out.err.name, 'TypeError');
	assert.equal(out.err.message, 'bad origin');
	assert.deepEqual(Array.from(out.map.entries()), [
		['k1', 100],
		['k2', 200],
	]);
	assert.deepEqual(Array.from(out.set.values()), ['alpha', 'beta']);
});

test('WireProtocol: MUTATIONS fast path LZ4-compresses compressible batches and stores incompressible/raw batches directly', () => {
	// 1. Compressible 1024-byte batch: LZ4-compressed with explicit WIRE_FLAG_LZ4 flag.
	const batch = new Uint8Array(1024);
	for (let i = 0; i < batch.length; i++) {
		batch[i] = i & 0xff;
	}
	const buf = encodeWireFrame(WIRE_OP.MUTATIONS, batch, { seq: 9 });
	const header = new DataView(buf, 0, WIRE_HEADER_BYTES);
	const compressedBodyLen = buf.byteLength - WIRE_HEADER_BYTES;
	assert.equal((header.getUint8(3) & WIRE_FLAG_LZ4) !== 0, true);
	assert.equal(header.getUint32(8, true), batch.byteLength);
	assert.equal(buf.byteLength, WIRE_HEADER_BYTES + compressedBodyLen);
	assert.ok(
		buf.byteLength < WIRE_HEADER_BYTES + batch.byteLength,
		'expected compressible MUTATIONS batch to compress smaller than raw',
	);
	const decoded = decodeWireFrame(buf);
	assert.equal(decoded.opcode, WIRE_OP.MUTATIONS);
	assert.equal((decoded.flags & WIRE_FLAG_LZ4) !== 0, true);
	assert.equal(decoded.wireBytes, buf.byteLength);
	assert.equal(decoded.rawBytes, batch.byteLength);
	assert.deepEqual(Array.from(decoded.payload), Array.from(batch));

	// 2. Incompressible 1024-byte batch (deterministic xorshift32): stored raw with exact header overhead.
	const incompressible = new Uint8Array(1024);
	let state = 0x12345678;
	for (let i = 0; i < incompressible.length; i++) {
		state ^= state << 13;
		state ^= state >>> 17;
		state ^= state << 5;
		incompressible[i] = state & 0xff;
	}
	const rawBuf = encodeWireFrame(WIRE_OP.MUTATIONS, incompressible, {
		seq: 10,
	});
	const rawDecoded = decodeWireFrame(rawBuf);
	assert.equal((rawDecoded.flags & WIRE_FLAG_LZ4) === 0, true);
	assert.equal(
		rawBuf.byteLength,
		WIRE_HEADER_BYTES + incompressible.byteLength,
	);
	assert.equal(rawDecoded.rawBytes, incompressible.byteLength);
	assert.deepEqual(Array.from(rawDecoded.payload), Array.from(incompressible));

	// 3. Explicit compress: false stores compressible batch raw with exact header overhead.
	const optOutBuf = encodeWireFrame(WIRE_OP.MUTATIONS, batch, {
		seq: 11,
		compress: false,
	});
	const optOutDecoded = decodeWireFrame(optOutBuf);
	assert.equal((optOutDecoded.flags & WIRE_FLAG_LZ4) === 0, true);
	assert.equal(optOutBuf.byteLength, WIRE_HEADER_BYTES + batch.byteLength);
	assert.equal(optOutDecoded.rawBytes, batch.byteLength);
	assert.deepEqual(Array.from(optOutDecoded.payload), Array.from(batch));
});

test('WireProtocol: blocks prototype pollution keys during decode', () => {
	const payload = JSON.parse('{"__proto__":{"polluted":true},"safe":1}');
	const buf = encodeWireFrame(WIRE_OP.EVENT, payload);
	const decoded = decodeWireFrame(buf);
	assert.equal({}.polluted, undefined);
	assert.equal(decoded.payload.safe, 1);
	assert.equal(
		Object.prototype.hasOwnProperty.call(decoded.payload, '__proto__'),
		true,
	);
});

test('WireProtocol: sendWireFrame transfers ArrayBuffer + MessagePorts zero-copy', () => {
	const sent = [];
	const mockTarget = {
		postMessage(message, transfer) {
			sent.push({ message, transfer });
		},
	};
	const fakePort = { id: 'port-1' };
	const byteLen = sendWireFrame(
		mockTarget,
		WIRE_OP.PORT_CONNECT,
		{ channelId: 'ch-1', peerId: 'tab-2' },
		[fakePort],
		{ seq: 5 },
	);
	assert.equal(sent.length, 1);
	assert.equal(sent[0].message instanceof ArrayBuffer, true);
	assert.equal(sent[0].message.byteLength, byteLen);
	assert.equal(sent[0].transfer.length, 2);
	assert.equal(sent[0].transfer[0], sent[0].message);
	assert.equal(sent[0].transfer[1], fakePort);

	const decoded = decodeWireFrame(sent[0].message);
	assert.equal((decoded.flags & WIRE_FLAG_HAS_PORTS) !== 0, true);
	assert.deepEqual(decoded.payload, { channelId: 'ch-1', peerId: 'tab-2' });
});

test('WireProtocol: rejects invalid magic, version, and truncated frames', () => {
	assert.equal(isWireFrame(null), false);
	assert.equal(isWireFrame({ type: 'plain' }), false);
	assert.equal(isWireFrame(new ArrayBuffer(4)), false);
	assert.throws(() => decodeWireFrame(new Uint8Array(12)), RangeError);
});
