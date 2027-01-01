import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWireProtocol() {
	const built = await esbuild.build({
		stdin: {
			contents: `export {
				WIRE_MAGIC_0,
				WIRE_MAGIC_1,
				WIRE_OP,
				WIRE_VERSION,
				decodeWireFrame,
				encodeWireFrame,
			} from './src/vdom/WireProtocol.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('encodeWireFrame and decodeWireFrame roundtrip all 14 value categories with seq intact', async () => {
	const { WIRE_OP, decodeWireFrame, encodeWireFrame } =
		await loadWireProtocol();

	const payload = {
		u: undefined,
		n: null,
		t: true,
		f: false,
		iMin: -2147483648,
		iMax: 2147483647,
		fl: 3.14159,
		nan: Number.NaN,
		negZero: -0,
		str: 'interned-key',
		str2: 'interned-key',
		emoji: 'hi \u{1f600}',
		bytes: new Uint8Array([1, 2, 3, 255]),
		big: 123456789012345678901234567890n,
		date: new Date('2027-01-01T00:00:00.000Z'),
		err: new TypeError('bad arg'),
		map: new Map([['k', 42]]),
		set: new Set(['a', 'b']),
		re: /abc\d+/gi,
	};

	const encoded = encodeWireFrame(WIRE_OP.EVENT, payload, { seq: 7 });
	const frame = decodeWireFrame(encoded);
	assert.equal(frame.opcode, WIRE_OP.EVENT);
	assert.equal(frame.seq, 7);

	const out = frame.payload;
	assert.equal(out.u, undefined);
	assert.equal(out.n, null);
	assert.equal(out.t, true);
	assert.equal(out.f, false);
	assert.equal(out.iMin, -2147483648);
	assert.equal(out.iMax, 2147483647);
	assert.equal(out.fl, 3.14159);
	assert.ok(Number.isNaN(out.nan));
	assert.ok(Object.is(out.negZero, -0));
	assert.equal(out.str, 'interned-key');
	assert.equal(out.str2, 'interned-key');
	assert.equal(out.emoji, 'hi \u{1f600}');
	assert.deepEqual(out.bytes, new Uint8Array([1, 2, 3, 255]));
	assert.equal(out.big, 123456789012345678901234567890n);
	assert.equal(out.date.toISOString(), '2027-01-01T00:00:00.000Z');
	assert.equal(out.err.name, 'TypeError');
	assert.equal(out.err.message, 'bad arg');
	assert.deepEqual(out.map, new Map([['k', 42]]));
	assert.deepEqual(out.set, new Set(['a', 'b']));
	assert.equal(out.re.source, 'abc\\d+');
	assert.equal(out.re.flags, 'gi');
});

test('decodeWireFrame rejects short header, bad magic, unsupported version, and truncated payload with RangeError', async () => {
	const {
		WIRE_MAGIC_0,
		WIRE_MAGIC_1,
		WIRE_OP,
		WIRE_VERSION,
		decodeWireFrame,
		encodeWireFrame,
	} = await loadWireProtocol();

	// Short header (< 12 bytes)
	assert.throws(() => decodeWireFrame(new Uint8Array(4)), RangeError);

	// Bad magic
	const badMagic = new Uint8Array(12);
	badMagic[0] = 0x00;
	badMagic[1] = 0x00;
	badMagic[2] = WIRE_VERSION;
	assert.throws(() => decodeWireFrame(badMagic), RangeError);

	// Unsupported version
	const badVer = new Uint8Array(12);
	badVer[0] = WIRE_MAGIC_0;
	badVer[1] = WIRE_MAGIC_1;
	badVer[2] = 99;
	assert.throws(() => decodeWireFrame(badVer), RangeError);

	// Truncated payload
	const valid = new Uint8Array(encodeWireFrame(WIRE_OP.EVENT, 'hello'));
	assert.throws(
		() => decodeWireFrame(valid.subarray(0, valid.byteLength - 2)),
		RangeError,
	);
});
