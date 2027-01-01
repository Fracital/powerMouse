import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/rtc/stun.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('stun encodeAddress and decodeAddress round-trip IPv4, IPv6, and reject invalid IPv6', async () => {
	const { encodeAddress, decodeAddress } = await loadModule();
	const id = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);

	const v4 = encodeAddress('203.0.113.42', 54321, id);
	assert.ok(v4);
	assert.deepEqual(decodeAddress(v4, id, true), {
		address: '203.0.113.42',
		port: 54321,
	});

	const plainV4 = new Uint8Array([0, 1, 0x0d, 0x96, 192, 0, 2, 9]);
	assert.deepEqual(decodeAddress(plainV4, id, false), {
		address: '192.0.2.9',
		port: 3478,
	});

	const v6Cases = [
		['::', '0:0:0:0:0:0:0:0'],
		['::1', '0:0:0:0:0:0:0:1'],
		['fe80::', 'fe80:0:0:0:0:0:0:0'],
		['2001:db8::1:2:3', '2001:db8:0:0:0:1:2:3'],
		['2001:0DB8:0000:0001:0002:0003:0004:0005', '2001:db8:0:1:2:3:4:5'],
	];
	for (const [input, expected] of v6Cases) {
		const encoded = encodeAddress(input, 49152, id);
		assert.ok(encoded, `expected valid IPv6: ${input}`);
		assert.deepEqual(decodeAddress(encoded, id, true), {
			address: expected,
			port: 49152,
		});
	}

	const invalidV6 = [
		':',
		':::',
		'1::2::3',
		'1:2:3:4:5:6:7',
		'1:2:3:4:5:6:7:8:9',
		'1:2::3:4:5:6:7:8',
		':1:2:3:4:5:6:7:8',
		'1:2:3:4:5:6:7:8:',
		'1:2::3:',
		'::1:2:',
		'12345::1',
		'zzzz::1',
	];
	for (const bad of invalidV6) {
		assert.equal(encodeAddress(bad, 3478, id), null, `expected null: ${bad}`);
	}
});
