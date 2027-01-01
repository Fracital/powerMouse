import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTransparentHttp() {
	const entry = path.resolve('src/transport/transparentHttp.ts');
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = built.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

const enc = new TextEncoder();

function refWriteU16LE(b, off, v) {
	b[off] = v & 0xff;
	b[off + 1] = (v >>> 8) & 0xff;
}

function refWriteU32LE(b, off, v) {
	b[off] = v & 0xff;
	b[off + 1] = (v >>> 8) & 0xff;
	b[off + 2] = (v >>> 16) & 0xff;
	b[off + 3] = (v >>> 24) & 0xff;
}

function refHasForbidden(s) {
	for (let i = 0; i < s.length; i++) {
		const c = s.charCodeAt(i);
		if (c === 0 || c === 10 || c === 13) return true;
	}
	return false;
}

function refEncodeReqHead(method, reqPath, headers, flags) {
	const methodBytes = enc.encode(method);
	if (methodBytes.byteLength === 0 || methodBytes.byteLength > 255) {
		throw new RangeError('transparent HTTP method length out of range');
	}
	const pathBytes = enc.encode(reqPath);
	if (pathBytes.byteLength > 0xffff) {
		throw new RangeError('transparent HTTP path length out of range');
	}
	const encoded = [];
	let totalLen = 1 + 1 + methodBytes.byteLength + 2 + pathBytes.byteLength + 2;
	for (const [name, value] of headers) {
		if (encoded.length >= 128) break;
		if (!name || refHasForbidden(name) || refHasForbidden(value)) continue;
		const nb = enc.encode(name);
		const vb = enc.encode(value);
		if (nb.byteLength > 0xffff || vb.byteLength > 0xffff) continue;
		encoded.push([nb, vb]);
		totalLen += 2 + nb.byteLength + 2 + vb.byteLength;
	}
	const out = new Uint8Array(5 + totalLen);
	out[0] = 0x01;
	refWriteU32LE(out, 1, totalLen);
	let off = 5;
	out[off++] = flags;
	out[off++] = methodBytes.byteLength;
	out.set(methodBytes, off);
	off += methodBytes.byteLength;
	refWriteU16LE(out, off, pathBytes.byteLength);
	off += 2;
	out.set(pathBytes, off);
	off += pathBytes.byteLength;
	refWriteU16LE(out, off, encoded.length);
	off += 2;
	for (const [nb, vb] of encoded) {
		refWriteU16LE(out, off, nb.byteLength);
		off += 2;
		out.set(nb, off);
		off += nb.byteLength;
		refWriteU16LE(out, off, vb.byteLength);
		off += 2;
		out.set(vb, off);
		off += vb.byteLength;
	}
	return out;
}

test('encodeReqHead matches reference bytes across ASCII, UTF-8, guards, and growth', async () => {
	const { encodeReqHead } = await loadTransparentHttp();

	const stdHeaders = [
		['host', 'example.com'],
		['user-agent', 'Mozilla/5.0 (Test)'],
		['accept', 'text/html,application/xhtml+xml'],
		['accept-encoding', 'gzip, deflate, br'],
	];
	const first = encodeReqHead('GET', '/index.html?a=1&b=2', stdHeaders, 0x03);
	const firstCopy = first.slice();
	assert.deepEqual(
		first,
		refEncodeReqHead('GET', '/index.html?a=1&b=2', stdHeaders, 0x03),
	);

	// Empty headers
	assert.deepEqual(
		encodeReqHead('HEAD', '/', [], 0x01),
		refEncodeReqHead('HEAD', '/', [], 0x01),
	);

	// Earlier returned buffer must stay isolated from subsequent encodes
	assert.deepEqual(first, firstCopy);

	// Non-ASCII UTF-8 (2-byte, 3-byte, 4-byte) and forbidden char filtering
	const trickyHeaders = [
		['', 'skip-empty-name'],
		['x-nul', 'bad\0value'],
		['x-lf', 'bad\nvalue'],
		['x-cr', 'bad\rvalue'],
		['x-utf8-bad', 'caf\u00e9\nbad'],
		['x-utf8-bad-name\r', 'ok'],
		['x-utf8', 'caf\u00e9 \u4e2d\u6587 \ud83d\ude80'],
		['x-ok', 'after-skipped'],
	];
	assert.deepEqual(
		encodeReqHead('POST', '/caf\u00e9/\ud83d\ude80', trickyHeaders, 0x01),
		refEncodeReqHead('POST', '/caf\u00e9/\ud83d\ude80', trickyHeaders, 0x01),
	);

	// MAX_HEADERS (128) cap
	const manyHeaders = Array.from({ length: 140 }, (_, i) => [
		`x-h-${i}`,
		`val-${i}`,
	]);
	assert.deepEqual(
		encodeReqHead('GET', '/many', manyHeaders, 0x03),
		refEncodeReqHead('GET', '/many', manyHeaders, 0x03),
	);

	// Scratch growth (> 4096 bytes)
	const longPath = '/' + 'a'.repeat(5000);
	const longVal = 'v'.repeat(4500);
	assert.deepEqual(
		encodeReqHead('GET', longPath, [['x-long', longVal]], 0x03),
		refEncodeReqHead('GET', longPath, [['x-long', longVal]], 0x03),
	);

	// Validation errors
	assert.throws(() => encodeReqHead('', '/', [], 0), RangeError);
	assert.throws(() => encodeReqHead('A'.repeat(256), '/', [], 0), RangeError);
	assert.throws(
		() => encodeReqHead('GET', 'x'.repeat(0x10000), [], 0),
		RangeError,
	);
});
