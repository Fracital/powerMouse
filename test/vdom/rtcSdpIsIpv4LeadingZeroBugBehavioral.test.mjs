import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadSdp() {
	const result = await esbuild.build({
		entryPoints: ['src/rtc/sdp.ts'],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('isIPv4 rejects leading zeroes in multi-digit octets while accepting single zero', async () => {
	const { isIPv4 } = await loadSdp();

	assert.equal(isIPv4('0.0.0.0'), true);
	assert.equal(isIPv4('127.0.0.1'), true);
	assert.equal(isIPv4('255.255.255.255'), true);
	assert.equal(isIPv4('192.168.1.0'), true);

	assert.equal(isIPv4('01.2.3.4'), false);
	assert.equal(isIPv4('1.02.3.4'), false);
	assert.equal(isIPv4('1.2.00.4'), false);
	assert.equal(isIPv4('1.2.3.010'), false);
	assert.equal(isIPv4('000.0.0.0'), false);
	assert.equal(isIPv4('256.0.0.1'), false);
	assert.equal(isIPv4('1.2.3'), false);
	assert.equal(isIPv4('1.2.3.4.5'), false);
});
