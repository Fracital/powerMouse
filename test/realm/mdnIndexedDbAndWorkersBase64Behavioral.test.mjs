import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

function loadCodecSource() {
	const src = fs.readFileSync('src/realm/mdnIndexedDbAndWorkers.ts', 'utf8');
	const marker = 'const STRUCTURED_MSG_CODEC_SOURCE = `';
	const start = src.indexOf(marker);
	assert.ok(start >= 0, 'STRUCTURED_MSG_CODEC_SOURCE not found');
	const bodyStart = start + marker.length;
	const end = src.indexOf('`;', bodyStart);
	assert.ok(end > bodyStart, 'STRUCTURED_MSG_CODEC_SOURCE end not found');
	return src.slice(bodyStart, end);
}

test('STRUCTURED_MSG_CODEC_SOURCE encodes and decodes Uint8Array byte-for-byte with and without TextDecoder', () => {
	const codecSrc = loadCodecSource();
	const codecWithDecoder = new Function(`return (${codecSrc});`)();
	const savedDecoder = globalThis.TextDecoder;
	let codecFallback;
	try {
		globalThis.TextDecoder = undefined;
		codecFallback = new Function(`return (${codecSrc});`)();
	} finally {
		globalThis.TextDecoder = savedDecoder;
	}

	const sizes = [0, 1, 2, 3, 4, 17, 1024, 8191, 8192, 8193, 16384];
	for (const len of sizes) {
		const bytes = new Uint8Array(len);
		for (let i = 0; i < len; i++) {
			bytes[i] = (i * 53 + 7) & 0xff;
		}
		const enc1 = codecWithDecoder.encode(bytes);
		const enc2 = codecFallback.encode(bytes);
		assert.equal(enc1, enc2, `encoded mismatch for length ${len}`);

		const dec1 = codecWithDecoder.decode(enc1);
		const dec2 = codecFallback.decode(enc2);
		assert.deepEqual(dec1, bytes, `decoded mismatch (decoder) for ${len}`);
		assert.deepEqual(dec2, bytes, `decoded mismatch (fallback) for ${len}`);
	}
});
