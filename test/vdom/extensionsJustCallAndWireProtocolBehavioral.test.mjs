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

test('extensions watchedList batches mutations and codedError/extensionErrorOf round-trip errors', async () => {
	const { watchedList, codedError, extensionErrorOf } = await loadModule(
		'src/controller/extensions.ts',
	);

	let notifications = 0;
	const list = watchedList([], () => {
		notifications++;
	});
	list.push('a');
	list.push('b');
	list[0] = 'c';
	delete list[1];
	assert.equal(notifications, 0);
	await Promise.resolve();
	assert.equal(notifications, 1);

	const decoded = extensionErrorOf(new Error('[ext:not-found] tab missing'));
	assert.equal(decoded.code, 'not-found');
	assert.equal(decoded.message, 'tab missing');
	// Round-tripping through codedError preserves the code prefix
	const reencoded = codedError(decoded);
	assert.ok(reencoded instanceof Error);
	assert.equal(reencoded.message, '[ext:not-found] tab missing');

	const plain = new Error('plain');
	assert.equal(codedError(plain), plain);
	assert.equal(extensionErrorOf(plain), plain);
	assert.equal(extensionErrorOf('raw text').message, 'raw text');
});

test('justCallStomp toldOf enforces finite scroll and safe-integer delta bounds and callAnswerOf validates URLs', async () => {
	const { toldOf, callAnswerOf } = await loadModule(
		'src/controller/justCallStomp.ts',
	);

	// Valid scroll and step
	assert.deepEqual(toldOf({ op: 'scroll', scroll: [10.5, -2] }), {
		op: 'scroll',
		scroll: [10.5, -2],
	});
	assert.deepEqual(toldOf({ op: 'step', delta: -1 }), {
		op: 'step',
		delta: -1,
	});

	// Invalid scroll bounds
	assert.equal(toldOf({ op: 'scroll', scroll: [Number.NaN, 0] }), null);
	assert.equal(
		toldOf({ op: 'scroll', scroll: [0, Number.POSITIVE_INFINITY] }),
		null,
	);
	assert.equal(toldOf({ op: 'scroll', scroll: [1] }), null);
	assert.equal(toldOf({ op: 'scroll' }), null);

	// Invalid delta bounds
	assert.equal(toldOf({ op: 'step', delta: 1.5 }), null);
	assert.equal(toldOf({ op: 'step', delta: Number.NaN }), null);
	assert.equal(toldOf({ op: 'step', delta: Number.POSITIVE_INFINITY }), null);
	assert.equal(
		toldOf({ op: 'step', delta: Number.MAX_SAFE_INTEGER + 1 }),
		null,
	);
	assert.equal(toldOf({ op: 'step' }), null);

	// Unknown op and non-object
	assert.equal(toldOf(null), null);
	assert.equal(toldOf([]), null);
	assert.equal(toldOf({ op: 'bogus' }), null);

	// callAnswerOf
	assert.deepEqual(callAnswerOf({ failed: 'boom' }), { failed: 'boom' });
	assert.deepEqual(callAnswerOf({ moved: 'https://other.example/x' }), {
		moved: 'https://other.example/x',
	});
	assert.equal(callAnswerOf({ moved: 'not-a-url' }), null);
	assert.deepEqual(
		callAnswerOf({
			answered: {
				url: 'https://example.com/',
				routed: '/r/',
				status: 200,
				type: 'text/html',
				disposition: null,
			},
		}),
		{
			answered: {
				url: 'https://example.com/',
				routed: '/r/',
				status: 200,
				type: 'text/html',
				disposition: null,
			},
		},
	);
	assert.equal(
		callAnswerOf({
			answered: {
				url: 'https://example.com/',
				routed: '/r/',
				status: 200.5,
			},
		}),
		null,
	);
});

test('WireProtocol round-trips structured payloads and rejects truncated or oversized container frames', async () => {
	const {
		WIRE_OP,
		WIRE_HEADER_BYTES,
		WIRE_MAGIC_0,
		WIRE_MAGIC_1,
		WIRE_VERSION,
		encodeWireFrame,
		decodeWireFrame,
		isWireFrame,
	} = await loadModule('src/vdom/WireProtocol.ts');

	const payload = {
		num: 42,
		big: 12345678901234567890n,
		map: new Map([['k', 'v']]),
		set: new Set([1, 2, 3]),
		bytes: new Uint8Array([9, 8, 7]),
		re: /abc/gi,
	};
	Object.defineProperty(payload, '__proto__', {
		value: { polluted: true },
		writable: true,
		enumerable: true,
		configurable: true,
	});

	const frame = encodeWireFrame(WIRE_OP.EVAL, payload, { seq: 7 });
	assert.equal(isWireFrame(frame), true);
	const decoded = decodeWireFrame(frame);
	assert.equal(decoded.opcode, WIRE_OP.EVAL);
	assert.equal(decoded.seq, 7);
	assert.equal(decoded.payload.num, 42);
	assert.equal(decoded.payload.big, 12345678901234567890n);
	assert.deepEqual(Array.from(decoded.payload.map.entries()), [['k', 'v']]);
	assert.deepEqual(Array.from(decoded.payload.set.values()), [1, 2, 3]);
	assert.deepEqual(Array.from(decoded.payload.bytes), [9, 8, 7]);
	assert.equal(decoded.payload.re.source, 'abc');
	assert.equal(decoded.payload.re.flags, 'gi');
	assert.equal(
		Object.prototype.hasOwnProperty.call(decoded.payload, '__proto__'),
		true,
	);
	assert.equal({}.polluted, undefined);

	// Truncated header / invalid magic / wrong version / length mismatch
	assert.equal(isWireFrame(new ArrayBuffer(4)), false);
	assert.throws(
		() => decodeWireFrame(new Uint8Array(4)),
		/shorter than header/,
	);
	const badMagic = new Uint8Array(WIRE_HEADER_BYTES);
	assert.throws(() => decodeWireFrame(badMagic), /invalid frame magic/);
	const badVer = new Uint8Array([
		WIRE_MAGIC_0,
		WIRE_MAGIC_1,
		99,
		0,
		0,
		0,
		0,
		0,
		0,
		0,
		0,
		0,
	]);
	assert.throws(() => decodeWireFrame(badVer), /unsupported version/);
	const badLen = new Uint8Array([
		WIRE_MAGIC_0,
		WIRE_MAGIC_1,
		WIRE_VERSION,
		0,
		WIRE_OP.EVAL,
		0,
		0,
		0,
		5,
		0,
		0,
		0,
	]);
	assert.throws(() => decodeWireFrame(badLen), /length mismatch/);

	// Helper to build a frame with a single tag + huge varuint count
	function makeHugeTagFrame(tag) {
		const body = new Uint8Array([tag, 0xff, 0xff, 0xff, 0x07]);
		const buf = new Uint8Array(WIRE_HEADER_BYTES + body.length);
		buf[0] = WIRE_MAGIC_0;
		buf[1] = WIRE_MAGIC_1;
		buf[2] = WIRE_VERSION;
		buf[4] = WIRE_OP.EVAL;
		new DataView(buf.buffer).setUint32(8, body.length, true);
		buf.set(body, WIRE_HEADER_BYTES);
		return buf;
	}

	// Oversized ARRAY / OBJECT / MAP / SET counts fail fast with RangeError
	assert.throws(
		() => decodeWireFrame(makeHugeTagFrame(0x09)),
		/truncated array/,
	);
	assert.throws(
		() => decodeWireFrame(makeHugeTagFrame(0x0a)),
		/truncated object/,
	);
	assert.throws(() => decodeWireFrame(makeHugeTagFrame(0x0e)), /truncated map/);
	assert.throws(() => decodeWireFrame(makeHugeTagFrame(0x0f)), /truncated set/);
});
