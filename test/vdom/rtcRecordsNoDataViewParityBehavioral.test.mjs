import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadRecords() {
	const built = await esbuild.build({
		entryPoints: ['src/rtc/records.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('encodeChannelSend and decodeChannelData preserve BE u16 channel, binary flag, and subarray payload', async () => {
	const { encodeChannelSend, decodeChannelData } = await loadRecords();

	for (const [channel, binary] of [
		[0, false],
		[1, true],
		[0x1234, false],
		[0xffff, true],
	]) {
		const payload = new Uint8Array([10, 20, 30, 40]);
		const encoded = encodeChannelSend(channel, binary, payload);
		assert.equal(encoded[0], (channel >>> 8) & 0xff);
		assert.equal(encoded[1], channel & 0xff);
		assert.equal(encoded[2], binary ? 1 : 0);

		// Also verify non-zero byteOffset subarray decoding.
		const padded = new Uint8Array(encoded.length + 5);
		padded.set(encoded, 3);
		const view = padded.subarray(3, 3 + encoded.length);
		const decoded = decodeChannelData(view);
		assert.equal(decoded.channel, channel);
		assert.equal(decoded.binary, binary);
		assert.deepEqual([...decoded.payload], [10, 20, 30, 40]);
	}
});

test('encodeDatagram and decodeTransmit preserve proto, addresses, and payload with byteOffset', async () => {
	const { encodeDatagram, decodeTransmit } = await loadRecords();

	const payload = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
	for (const proto of ['udp', 'tcp']) {
		const src = '192.0.2.1:5000';
		const dst = '[2001:db8::1]:3478';
		const raw = encodeDatagram(proto, src, dst, payload);
		const padded = new Uint8Array(raw.length + 4);
		padded.set(raw, 2);
		const decoded = decodeTransmit(padded.subarray(2, 2 + raw.length));
		assert.equal(decoded.proto, proto);
		assert.equal(decoded.source, src);
		assert.equal(decoded.destination, dst);
		assert.deepEqual([...decoded.payload], [0xde, 0xad, 0xbe, 0xef]);
	}
});
