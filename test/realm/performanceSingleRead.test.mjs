import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('VirtualPerformance reads options.now and markOptions.startTime only once', async () => {
	const { VirtualPerformance } = await loadWebPlatform();
	let nowReads = 0;
	let startTimeReads = 0;
	const perf = new VirtualPerformance({
		get now() {
			nowReads++;
			return () => 42;
		},
	});
	assert.equal(nowReads, 1);
	assert.equal(perf.now(), 42);

	const mark = perf.mark('m1', {
		get startTime() {
			startTimeReads++;
			return 12;
		},
	});
	assert.equal(startTimeReads, 1);
	assert.equal(mark.startTime, 12);
});
