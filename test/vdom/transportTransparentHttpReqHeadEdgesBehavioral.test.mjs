import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTransparentHttp() {
	const result = await esbuild.build({
		stdin: {
			contents: `export { encodeReqHead, parseRespHead, encodeTlvFrame } from './src/transport/transparentHttp.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

function decodeReqHead(frame) {
	const dv = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
	const dec = new TextDecoder();
	const type = frame[0];
	const payloadLen = dv.getUint32(1, true);
	assert.equal(payloadLen, frame.byteLength - 5);
	let off = 5;
	const flags = frame[off++];
	const methodLen = frame[off++];
	const method = dec.decode(frame.subarray(off, off + methodLen));
	off += methodLen;
	const pathLen = dv.getUint16(off, true);
	off += 2;
	const path = dec.decode(frame.subarray(off, off + pathLen));
	off += pathLen;
	const count = dv.getUint16(off, true);
	off += 2;
	const headers = [];
	for (let i = 0; i < count; i++) {
		const nLen = dv.getUint16(off, true);
		off += 2;
		const name = dec.decode(frame.subarray(off, off + nLen));
		off += nLen;
		const vLen = dv.getUint16(off, true);
		off += 2;
		const value = dec.decode(frame.subarray(off, off + vLen));
		off += vLen;
		headers.push([name, value]);
	}
	assert.equal(off, frame.byteLength);
	return { type, flags, method, path, headers };
}

test('encodeReqHead encodes TLV frame, skips empty/CRLF/NUL headers, and caps at 128 headers', async () => {
	const { encodeReqHead } = await loadTransparentHttp();

	const headers = [
		['host', 'example.com'],
		['', 'dropped-empty-name'],
		['x-cr', 'bad\rvalue'],
		['x-lf', 'bad\nvalue'],
		['x-nul', 'bad\0value'],
		['bad\nname', 'dropped'],
		['x-utf8', 'café🚀'],
		['x-after-utf8-bad', 'café\n'],
	];
	const decoded = decodeReqHead(encodeReqHead('POST', '/a?b=1', headers, 0x03));
	assert.equal(decoded.type, 0x01);
	assert.equal(decoded.flags, 0x03);
	assert.equal(decoded.method, 'POST');
	assert.equal(decoded.path, '/a?b=1');
	assert.deepEqual(decoded.headers, [
		['host', 'example.com'],
		['x-utf8', 'café🚀'],
	]);

	// Method length bounds
	assert.throws(() => encodeReqHead('', '/', [], 0), RangeError);
	assert.throws(() => encodeReqHead('M'.repeat(256), '/', [], 0), RangeError);

	// Header cap at MAX_HEADERS = 128
	const many = Array.from({ length: 140 }, (_, i) => [`x-h-${i}`, String(i)]);
	const capped = decodeReqHead(encodeReqHead('GET', '/', many, 0x01));
	assert.equal(capped.headers.length, 128);
	assert.deepEqual(capped.headers[0], ['x-h-0', '0']);
	assert.deepEqual(capped.headers[127], ['x-h-127', '127']);
});

test('encodeTlvFrame and parseRespHead handle valid and truncated frames', async () => {
	const { encodeTlvFrame, parseRespHead } = await loadTransparentHttp();

	const frame = encodeTlvFrame(0x02, new Uint8Array([1, 2, 3]));
	assert.equal(frame[0], 0x02);
	assert.equal(
		new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(
			1,
			true,
		),
		3,
	);
	assert.deepEqual([...frame.subarray(5)], [1, 2, 3]);

	assert.throws(
		() => parseRespHead(new Uint8Array(5)),
		/truncated transparent HTTP RESP_HEAD/,
	);
	assert.throws(
		() => parseRespHead(new Uint8Array([1, 200, 0, 20, 0, 0])),
		/proto/,
	);
});
