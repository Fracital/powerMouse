import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

test('VirtualPerformance mark and measure guard null options and non-finite timestamps', async () => {
	const out = await esbuild.build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const mod = await import(
		`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`
	);
	const perf = new mod.VirtualPerformance();
	const entry = perf.mark('null-opts', null);
	assert.equal(entry.name, 'null-opts');
	assert.throws(() => perf.mark('nan', { startTime: NaN }), TypeError);
	assert.throws(() => perf.mark('inf', { startTime: Infinity }), TypeError);
	assert.throws(() => perf.mark('neg', { startTime: -1 }), TypeError);
	assert.throws(() => perf.measure('m-nan', { start: NaN }), TypeError);
	assert.throws(() => perf.measure('m-inf', { start: Infinity }), TypeError);
});
