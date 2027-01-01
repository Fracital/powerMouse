import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSriDigest() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/sriDigest.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('dataURLBytes preserves base64 whitespace, fragment, percent-decoding, invalid, and non-base64 parity', async () => {
	const { dataURLBytes } = await loadSriDigest();

	assert.equal(dataURLBytes('https://example.test/'), null);
	assert.equal(dataURLBytes('data:text/plain'), null);

	// Fast path: base64 without '%', with ASCII whitespace and trailing fragment.
	const payload = new Uint8Array([0, 1, 2, 253, 254, 255, 65, 66]);
	const b64 = Buffer.from(payload).toString('base64');
	const spaced = `${b64.slice(0, 4)} \t\n\r\f${b64.slice(4)}#ignored`;
	assert.deepEqual(
		dataURLBytes(`data:application/octet-stream;base64,${spaced}`),
		payload,
	);

	// Fast path rejects invalid base64 and non-ASCII characters.
	assert.equal(dataURLBytes('data:text/plain;base64,!!!'), null);
	assert.equal(dataURLBytes('data:text/plain;base64,aGVsbG\u00e9'), null);

	// Slow path: percent-encoded base64 (e.g. %2B for '+').
	const rawWithPlus = new Uint8Array([0xfb, 0xef, 0xbe]);
	const b64WithPlus = Buffer.from(rawWithPlus).toString('base64');
	assert.ok(b64WithPlus.includes('+'));
	assert.deepEqual(
		dataURLBytes(
			`data:application/octet-stream;base64,${b64WithPlus.replaceAll('+', '%2B')}`,
		),
		rawWithPlus,
	);

	// Large 16KB base64 payload roundtrip.
	const large = new Uint8Array(16384);
	for (let i = 0; i < large.length; i++) large[i] = i & 0xff;
	const largeUrl = `data:application/javascript;base64,${Buffer.from(large).toString('base64')}`;
	assert.deepEqual(dataURLBytes(largeUrl), large);

	// Non-base64 with percent escapes and invalid '%' sequences.
	assert.deepEqual(
		dataURLBytes('data:text/plain,hi%20%zz#frag'),
		new TextEncoder().encode('hi %zz'),
	);
});
