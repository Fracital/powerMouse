import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					WIRE_MAGIC_0,
					WIRE_MAGIC_1,
					WIRE_VERSION,
					WIRE_HEADER_BYTES,
					WIRE_OP,
					encodeWireFrame,
					decodeWireFrame,
					isWireFrame,
				} from './src/vdom/WireProtocol.ts';
				export {
					VDOM_TOK_START_TAG,
					VDOM_TOK_COMMENT,
					forEachVdomHtmlToken,
					decodeVdomHtmlTokens,
				} from './src/vdom/vdomCoreWasm.ts';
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
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('WireProtocol round-trips values and rejects bad magic, version, and truncated frames', async () => {
	const {
		WIRE_MAGIC_0,
		WIRE_MAGIC_1,
		WIRE_VERSION,
		WIRE_HEADER_BYTES,
		WIRE_OP,
		encodeWireFrame,
		decodeWireFrame,
		isWireFrame,
	} = await loadModules();

	const payload = {
		ok: true,
		num: 42,
		big: 1234567890123456789n,
		arr: [1, 'two', null],
		bytes: new Uint8Array([5, 6, 7]),
		map: new Map([['k', 'v']]),
		set: new Set([1, 2]),
		re: /abc/gi,
	};
	const encoded = encodeWireFrame(WIRE_OP.EVAL, payload);
	assert.equal(isWireFrame(encoded), true);

	const decoded = decodeWireFrame(encoded);
	assert.equal(decoded.opcode, WIRE_OP.EVAL);
	assert.equal(decoded.payload.ok, true);
	assert.equal(decoded.payload.num, 42);
	assert.equal(decoded.payload.big, 1234567890123456789n);
	assert.deepEqual(Array.from(decoded.payload.bytes), [5, 6, 7]);
	assert.equal(decoded.payload.map.get('k'), 'v');
	assert.equal(decoded.payload.set.has(2), true);
	assert.equal(decoded.payload.re.source, 'abc');

	assert.equal(isWireFrame(null), false);
	assert.equal(isWireFrame(new Uint8Array(WIRE_HEADER_BYTES - 1)), false);

	const badMagic = new Uint8Array(encoded.slice(0));
	badMagic[0] = WIRE_MAGIC_0 ^ 0xff;
	assert.equal(isWireFrame(badMagic), false);
	assert.throws(() => decodeWireFrame(badMagic));

	const badVersion = new Uint8Array(encoded.slice(0));
	badVersion[2] = WIRE_VERSION + 1;
	assert.equal(isWireFrame(badVersion), false);
	assert.throws(() => decodeWireFrame(badVersion));

	// Truncated header & body.
	assert.throws(() =>
		decodeWireFrame(new Uint8Array([WIRE_MAGIC_0, WIRE_MAGIC_1])),
	);
	const truncBody = new Uint8Array(encoded.slice(0, WIRE_HEADER_BYTES + 2));
	assert.throws(() => decodeWireFrame(truncBody));
});

test('vdomCoreWasm token decoders handle empty, oversized, and truncated buffers safely', async () => {
	const {
		VDOM_TOK_START_TAG,
		VDOM_TOK_COMMENT,
		forEachVdomHtmlToken,
		decodeVdomHtmlTokens,
	} = await loadModules();

	assert.equal(
		forEachVdomHtmlToken(new Uint8Array(0), () => {}),
		0,
	);
	assert.equal(
		forEachVdomHtmlToken(new Uint8Array([1, 2]), () => {}),
		0,
	);

	// Oversized count on small buffer yields 0 tokens without throwing.
	const badCount = new Uint8Array(8);
	new DataView(badCount.buffer).setUint32(0, 0x7fffffff, true);
	assert.deepEqual(decodeVdomHtmlTokens(badCount), []);

	// Comment with truncated length field stops safely.
	const truncComment = new Uint8Array([
		1,
		0,
		0,
		0,
		VDOM_TOK_COMMENT,
		0xff,
		0xff,
		0xff,
		0x00,
	]);
	assert.deepEqual(decodeVdomHtmlTokens(truncComment), []);

	// START_TAG with truncated attribute key length yields empty attrs.
	const truncAttr = new Uint8Array([
		1,
		0,
		0,
		0,
		VDOM_TOK_START_TAG,
		1,
		0,
		0x61, // 'a'
		0, // selfClosing
		1,
		0, // attrCount = 1
		0x10,
		0x00, // keyLen = 16 (truncated)
	]);
	const out = decodeVdomHtmlTokens(truncAttr);
	assert.deepEqual(out, []);
});
