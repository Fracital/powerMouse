import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTransparentHttp() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/transport/transparentHttp.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

function encodeResp(flags, status, proto, headers) {
	const enc = new TextEncoder();
	const pb = enc.encode(proto);
	const pairs = headers.map(([k, v]) => [enc.encode(k), enc.encode(v)]);
	let len = 6 + pb.byteLength;
	for (const [kb, vb] of pairs) len += 4 + kb.byteLength + vb.byteLength;
	const out = new Uint8Array(len);
	let off = 0;
	out[off++] = flags;
	out[off++] = status & 0xff;
	out[off++] = (status >> 8) & 0xff;
	out[off++] = pb.byteLength;
	out.set(pb, off);
	off += pb.byteLength;
	out[off++] = headers.length & 0xff;
	out[off++] = (headers.length >> 8) & 0xff;
	for (const [kb, vb] of pairs) {
		out[off++] = kb.byteLength & 0xff;
		out[off++] = (kb.byteLength >> 8) & 0xff;
		out.set(kb, off);
		off += kb.byteLength;
		out[off++] = vb.byteLength & 0xff;
		out[off++] = (vb.byteLength >> 8) & 0xff;
		out.set(vb, off);
		off += vb.byteLength;
	}
	return out;
}

test('parseRespHead decodes short ASCII names, long names, UTF-8 names/values, and rejects truncated payloads', async () => {
	const { parseRespHead } = await loadTransparentHttp();

	const headers = [
		['content-type', 'text/html; charset=utf-8'],
		['x-very-long-custom-header-name-over-24-bytes', 'value-long'],
		['x-utf8-\u00e9', 'caf\u00e9'],
		['set-cookie', 'a=1; Path=/'],
		['set-cookie', 'b=2; Path=/'],
	];
	const payload = encodeResp(3, 206, 'h2', headers);
	const parsed = parseRespHead(payload);
	assert.equal(parsed.flags, 3);
	assert.equal(parsed.status, 206);
	assert.equal(parsed.proto, 'h2');
	assert.deepEqual(parsed.headers, headers);

	// Truncation guards
	assert.throws(() => parseRespHead(new Uint8Array(5)), /truncated/);
	assert.throws(() => parseRespHead(payload.subarray(0, 7)), /truncated/);
	assert.throws(
		() => parseRespHead(payload.subarray(0, payload.byteLength - 1)),
		/truncated/,
	);

	// Zero headers
	const empty = parseRespHead(encodeResp(0, 204, 'http/1.1', []));
	assert.equal(empty.status, 204);
	assert.equal(empty.proto, 'http/1.1');
	assert.deepEqual(empty.headers, []);
});
