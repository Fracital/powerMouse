import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadStun() {
	const result = await esbuild.build({
		entryPoints: ['src/rtc/stun.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const {
	ATTR_NONCE,
	ATTR_REALM,
	ATTR_USERNAME,
	BINDING_REQUEST,
	isAnswerTo,
	parseStun,
	stunMessage,
} = await loadStun();

describe('rtc/stun stunMessage direct big-endian encoding', () => {
	test('encodes header, magic cookie, transaction id, and 4-byte padded attributes', () => {
		const id = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
		const attrs = [
			[ATTR_USERNAME, new Uint8Array([0x61, 0x62, 0x63])],
			[ATTR_REALM, new Uint8Array([0x72])],
			[ATTR_NONCE, new Uint8Array([0x30, 0x31, 0x32, 0x33, 0x34])],
		];
		const msg = stunMessage(BINDING_REQUEST, id, attrs);
		// 20 header + (4+4) + (4+4) + (4+8) = 48
		assert.equal(msg.length, 48);
		assert.deepEqual(
			Array.from(msg.subarray(0, 8)),
			[0x00, 0x01, 0x00, 0x1c, 0x21, 0x12, 0xa4, 0x42],
		);
		assert.deepEqual(Array.from(msg.subarray(8, 20)), Array.from(id));
		assert.equal(isAnswerTo(msg, id), false);
		const resp = msg.slice();
		resp[0] = 0x01;
		assert.equal(isAnswerTo(resp, id), true);

		const parsed = parseStun(msg);
		assert.ok(parsed);
		assert.equal(parsed.type, BINDING_REQUEST);
		assert.deepEqual(Array.from(parsed.id), Array.from(id));
		assert.deepEqual(parsed.offsets, [20, 28, 36]);
		assert.equal(parsed.attributes.length, 3);
		assert.deepEqual(Array.from(parsed.attributes[0][1]), [0x61, 0x62, 0x63]);
		assert.deepEqual(Array.from(parsed.attributes[1][1]), [0x72]);
		assert.deepEqual(
			Array.from(parsed.attributes[2][1]),
			[0x30, 0x31, 0x32, 0x33, 0x34],
		);
		// padding bytes remain zero
		assert.equal(msg[27], 0);
		assert.deepEqual(Array.from(msg.subarray(33, 36)), [0, 0, 0]);
		assert.deepEqual(Array.from(msg.subarray(45, 48)), [0, 0, 0]);
	});
});
