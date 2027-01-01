import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import esbuild from 'esbuild';

async function loadWireProtocol() {
	const entry = path.resolve('src/vdom/WireProtocol.ts');
	const res = await esbuild.build({
		stdin: {
			contents: `export { WIRE_OP, WIRE_MAGIC_0, WIRE_MAGIC_1, WIRE_VERSION, encodeWireFrame, decodeWireFrame, isWireFrame } from ${JSON.stringify(entry)};`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = res.outputFiles[0].text;
	const b64 = Buffer.from(code, 'utf8').toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/vdom/WireProtocol.ts tag roundtrip, header checks, and cyclic guard', () => {
	it('roundtrips all encoded value tags along with opcode and seq', async () => {
		const { WIRE_OP, encodeWireFrame, decodeWireFrame, isWireFrame } =
			await loadWireProtocol();

		const sampleDate = new Date('2026-12-31T12:34:56.789Z');
		const sampleErr = new TypeError('bad input');
		const sampleBytes = new Uint8Array([0, 1, 127, 255]);
		const payload = {
			undef: undefined,
			nil: null,
			t: true,
			f: false,
			iMin: -2147483648,
			iMax: 2147483647,
			flt: 3.141592653589793,
			negZero: -0,
			nan: Number.NaN,
			posInf: Number.POSITIVE_INFINITY,
			negInf: Number.NEGATIVE_INFINITY,
			strA: 'hello',
			strB: 'hello',
			uni: 'caf\u00e9 \u2603 \u{1f600}',
			bytes: sampleBytes,
			bigZero: 0n,
			bigPos: 123456789012345678901234567890n,
			bigNeg: -98765432109876543210n,
			date: sampleDate,
			err: sampleErr,
			map: new Map([['k', 1]]),
			set: new Set(['a', 'b']),
			re: /abc+\d*/gi,
		};

		const buf = encodeWireFrame(WIRE_OP.POST_MESSAGE, payload, { seq: 0x1234 });
		assert.equal(isWireFrame(buf), true);
		const decoded = decodeWireFrame(buf);
		assert.equal(decoded.opcode, WIRE_OP.POST_MESSAGE);
		assert.equal(decoded.seq, 0x1234);

		const out = decoded.payload;
		assert.equal(out.undef, undefined);
		assert.equal(out.nil, null);
		assert.equal(out.t, true);
		assert.equal(out.f, false);
		assert.equal(out.iMin, -2147483648);
		assert.equal(out.iMax, 2147483647);
		assert.equal(out.flt, 3.141592653589793);
		assert.equal(Object.is(out.negZero, -0), true);
		assert.equal(Number.isNaN(out.nan), true);
		assert.equal(out.posInf, Number.POSITIVE_INFINITY);
		assert.equal(out.negInf, Number.NEGATIVE_INFINITY);
		assert.equal(out.strA, 'hello');
		assert.equal(out.strB, 'hello');
		assert.equal(out.uni, 'caf\u00e9 \u2603 \u{1f600}');
		assert.deepEqual(Array.from(out.bytes), [0, 1, 127, 255]);
		assert.equal(out.bigZero, 0n);
		assert.equal(out.bigPos, 123456789012345678901234567890n);
		assert.equal(out.bigNeg, -98765432109876543210n);
		assert.ok(out.date instanceof Date);
		assert.equal(out.date.getTime(), sampleDate.getTime());
		assert.ok(out.err instanceof Error);
		assert.equal(out.err.name, 'TypeError');
		assert.equal(out.err.message, 'bad input');
		assert.ok(out.map instanceof Map);
		assert.equal(out.map.get('k'), 1);
		assert.ok(out.set instanceof Set);
		assert.deepEqual(Array.from(out.set), ['a', 'b']);
		assert.ok(out.re instanceof RegExp);
		assert.equal(out.re.source, 'abc+\\d*');
		assert.equal(out.re.flags, 'gi');
	});

	it('rejects too-short, bad-magic, bad-version, and truncated frames and guards cyclic objects', async () => {
		const {
			WIRE_OP,
			WIRE_MAGIC_0,
			WIRE_MAGIC_1,
			WIRE_VERSION,
			encodeWireFrame,
			decodeWireFrame,
			isWireFrame,
		} = await loadWireProtocol();

		assert.equal(isWireFrame(new Uint8Array(4)), false);
		assert.throws(() => decodeWireFrame(new Uint8Array(4)), RangeError);

		const badMagic = new Uint8Array(12);
		badMagic[0] = 0x00;
		badMagic[1] = WIRE_MAGIC_1;
		badMagic[2] = WIRE_VERSION;
		assert.equal(isWireFrame(badMagic), false);
		assert.throws(() => decodeWireFrame(badMagic), RangeError);

		const badVer = new Uint8Array(12);
		badVer[0] = WIRE_MAGIC_0;
		badVer[1] = WIRE_MAGIC_1;
		badVer[2] = 99;
		assert.throws(() => decodeWireFrame(badVer), RangeError);

		const full = new Uint8Array(encodeWireFrame(WIRE_OP.EVAL, 'abcdef'));
		const truncated = full.slice(0, full.length - 2);
		assert.throws(() => decodeWireFrame(truncated), RangeError);

		const cyclic = { name: 'node' };
		cyclic.self = cyclic;
		const cycBuf = encodeWireFrame(WIRE_OP.CUSTOM, cyclic);
		const cycDecoded = decodeWireFrame(cycBuf);
		assert.equal(cycDecoded.opcode, WIRE_OP.CUSTOM);
		assert.equal(cycDecoded.payload.name, 'node');
	});
});
