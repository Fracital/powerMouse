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
	ATTR_ERROR_CODE,
	BINDING_ERROR,
	bindingRequest,
	decodeAddress,
	encodeAddress,
	errorOf,
	isAnswerTo,
	joinAddress,
	parseStun,
	splitAddress,
	stunMessage,
} = await loadStun();

describe('src/rtc/stun request, address XOR, error, and host formatting', () => {
	test('round-trips bindingRequest, XOR IPv4/IPv6 addresses, ERROR-CODE, and [::1] join/split', () => {
		const { bytes, id } = bindingRequest();
		assert.equal(isAnswerTo(bytes, id), false);
		assert.equal(isAnswerTo(stunMessage(BINDING_ERROR, id), id), true);
		const parsed = parseStun(bytes);
		assert.ok(parsed);
		assert.deepEqual(Array.from(parsed.id), Array.from(id));

		const encV4 = encodeAddress('198.51.100.7', 54321, id);
		assert.ok(encV4);
		assert.deepEqual(decodeAddress(encV4, id), {
			address: '198.51.100.7',
			port: 54321,
		});

		const encV6 = encodeAddress('2001:db8::1', 3478, id);
		assert.ok(encV6);
		assert.deepEqual(decodeAddress(encV6, id), {
			address: '2001:db8:0:0:0:0:0:1',
			port: 3478,
		});

		const errMsg = stunMessage(BINDING_ERROR, id, [
			[ATTR_ERROR_CODE, new Uint8Array([0, 0, 4, 38])],
		]);
		const parsedErr = parseStun(errMsg);
		assert.ok(parsedErr);
		assert.equal(errorOf(parsedErr), 438);

		assert.equal(joinAddress('::1', 8080), '[::1]:8080');
		assert.deepEqual(splitAddress('[::1]:8080'), { host: '::1', port: 8080 });
	});
});
