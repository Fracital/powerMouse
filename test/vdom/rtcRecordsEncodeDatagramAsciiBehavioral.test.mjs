import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRecords() {
	const built = await esbuild.build({
		stdin: {
			contents: `export { decodeTransmit, encodeDatagram } from './src/rtc/records.ts';`,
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

test('encodeDatagram ASCII fast path and non-ASCII fallback roundtrip through decodeTransmit', async () => {
	const { decodeTransmit, encodeDatagram } = await loadRecords();
	const payload = new Uint8Array([10, 20, 30, 40, 50]);

	const asciiBytes = encodeDatagram(
		'udp',
		'192.0.2.1:50000',
		'198.51.100.7:443',
		payload,
	);
	const asciiDecoded = decodeTransmit(asciiBytes);
	assert.equal(asciiDecoded.proto, 'udp');
	assert.equal(asciiDecoded.source, '192.0.2.1:50000');
	assert.equal(asciiDecoded.destination, '198.51.100.7:443');
	assert.deepEqual(asciiDecoded.payload, payload);

	// Non-ASCII triggers UTF-8 fallback with identical wire format.
	const utf8Bytes = encodeDatagram(
		'tcp',
		'h\u00f4te:1234',
		'dest-\u4e2d:443',
		payload,
	);
	const utf8Decoded = decodeTransmit(utf8Bytes);
	assert.equal(utf8Decoded.proto, 'tcp');
	assert.equal(utf8Decoded.source, 'h\u00f4te:1234');
	assert.equal(utf8Decoded.destination, 'dest-\u4e2d:443');
	assert.deepEqual(utf8Decoded.payload, payload);

	// Empty endpoints edge case.
	const emptyDecoded = decodeTransmit(encodeDatagram('udp', '', '', payload));
	assert.equal(emptyDecoded.source, '');
	assert.equal(emptyDecoded.destination, '');
	assert.deepEqual(emptyDecoded.payload, payload);
});
