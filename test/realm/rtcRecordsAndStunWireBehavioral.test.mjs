import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

function loadTs(relPath) {
	const result = esbuild.buildSync({
		entryPoints: [path.join(root, relPath)],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('require', 'module', 'exports', result.outputFiles[0].text)(
		require,
		mod,
		mod.exports,
	);
	return mod.exports;
}

test('rtc/records round-trips text, ASCII/UTF-8 datagrams, and channel records', () => {
	const {
		decodeChannelData,
		decodeText,
		decodeTransmit,
		encodeChannelSend,
		encodeDatagram,
		encodeText,
	} = loadTs('src/rtc/records.ts');

	const encodedText = encodeText({ kind: 'offer', sdp: 'v=0', seq: 3 });
	const decodedText = decodeText(encodedText);
	assert.equal(Object.getPrototypeOf(decodedText), null);
	assert.deepEqual(
		{ ...decodedText },
		{
			kind: 'offer',
			sdp: 'v=0',
			seq: '3',
		},
	);

	const payload = new Uint8Array([1, 2, 3, 4]);
	const udp = decodeTransmit(
		encodeDatagram('udp', '127.0.0.1:5000', '[::1]:6000', payload),
	);
	assert.equal(udp.proto, 'udp');
	assert.equal(udp.source, '127.0.0.1:5000');
	assert.equal(udp.destination, '[::1]:6000');
	assert.deepEqual(Array.from(udp.payload), [1, 2, 3, 4]);

	const tcp = decodeTransmit(
		encodeDatagram('tcp', 'héllo:1', 'wörld:2', payload),
	);
	assert.equal(tcp.proto, 'tcp');
	assert.equal(tcp.source, 'héllo:1');
	assert.equal(tcp.destination, 'wörld:2');
	assert.throws(() => decodeTransmit(new Uint8Array(2)), RangeError);

	const ch = decodeChannelData(encodeChannelSend(513, true, payload));
	assert.equal(ch.channel, 513);
	assert.equal(ch.binary, true);
	assert.deepEqual(Array.from(ch.payload), [1, 2, 3, 4]);
	assert.throws(() => decodeChannelData(new Uint8Array(2)), RangeError);
});

test('rtc/stun handles address formatting, bindingRequest/parseStun, errorOf, and XOR address decoding', () => {
	const {
		ATTR_ERROR_CODE,
		BINDING_ERROR,
		bindingRequest,
		decodeAddress,
		errorOf,
		isAnswerTo,
		joinAddress,
		parseStun,
		splitAddress,
		stunMessage,
	} = loadTs('src/rtc/stun.ts');

	assert.equal(joinAddress('127.0.0.1', 3478), '127.0.0.1:3478');
	assert.equal(joinAddress('::1', 3478), '[::1]:3478');
	assert.deepEqual(splitAddress('[::1]:3478'), { host: '::1', port: 3478 });

	const req = bindingRequest();
	assert.equal(req.id.length, 12);
	assert.equal(isAnswerTo(req.bytes, req.id), false);
	assert.equal(isAnswerTo(req.bytes, new Uint8Array(12)), false);
	const parsed = parseStun(req.bytes);
	assert.equal(parsed?.type, 0x0001);
	assert.equal(parseStun(new Uint8Array(10)), null);

	const errBytes = stunMessage(BINDING_ERROR, req.id, [
		[ATTR_ERROR_CODE, Uint8Array.of(0, 0, 4, 38)],
	]);
	assert.equal(isAnswerTo(errBytes, req.id), true);
	const errMsg = parseStun(errBytes);
	assert.equal(errorOf(errMsg), 438);

	// XOR-MAPPED-ADDRESS for 192.0.2.1:3478
	const xorVal = Uint8Array.of(
		0,
		0x01,
		((3478 >> 8) & 0xff) ^ 0x21,
		(3478 & 0xff) ^ 0x12,
		192 ^ 0x21,
		0 ^ 0x12,
		2 ^ 0xa4,
		1 ^ 0x42,
	);
	assert.deepEqual(decodeAddress(xorVal, req.id, true), {
		address: '192.0.2.1',
		port: 3478,
	});
});
