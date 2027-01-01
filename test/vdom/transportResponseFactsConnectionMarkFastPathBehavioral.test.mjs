import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/transport/responseFacts.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('readConnectionMark fast path parses reused, full, partial, long, and invalid marks', async () => {
	const { readConnectionMark, connectionMark } = await loadModule();

	assert.deepEqual(readConnectionMark('r_12.3'), {
		reused: true,
		requestStart: 12.3,
	});
	assert.deepEqual(readConnectionMark('r_x'), { reused: true });
	assert.deepEqual(readConnectionMark('r_'), { reused: true });
	assert.deepEqual(readConnectionMark('r_1.2.3'), { reused: true });
	assert.equal(readConnectionMark('r_1_2'), null);

	assert.deepEqual(readConnectionMark('1.2_3.4_5.6_7.8_9.0_11.2'), {
		reused: false,
		dnsStart: 1.2,
		dnsEnd: 3.4,
		connectStart: 5.6,
		secureStart: 7.8,
		connectEnd: 9,
		requestStart: 11.2,
	});

	assert.deepEqual(readConnectionMark('x_x_5.6_x_9.0_11.2'), {
		reused: false,
		connectStart: 5.6,
		connectEnd: 9,
		requestStart: 11.2,
	});

	assert.deepEqual(readConnectionMark('x_x_x_x_x_x'), { reused: false });

	// Long decimal falls back to Number(slice) for exact float rounding
	assert.deepEqual(readConnectionMark('1234567890.123456_x_x_x_x_x'), {
		reused: false,
		dnsStart: Number('1234567890.123456'),
	});

	// Leading/trailing dot or invalid chars ignored per step
	assert.deepEqual(readConnectionMark('.5_5._a1_x_x_0'), {
		reused: false,
		requestStart: 0,
	});

	// Wrong segment counts return null
	assert.equal(readConnectionMark(''), null);
	assert.equal(readConnectionMark('1_2_3_4_5'), null);
	assert.equal(readConnectionMark('1_2_3_4_5_6_7'), null);

	// Round-trip with connectionMark
	const sample = {
		reused: false,
		dnsStart: 1.5,
		dnsEnd: 3.2,
		connectStart: 3.2,
		secureStart: 8.7,
		connectEnd: 14.1,
		requestStart: 14.2,
	};
	assert.deepEqual(readConnectionMark(connectionMark(sample)), sample);
});
