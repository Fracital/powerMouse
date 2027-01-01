import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualPerformance } from './src/realm/mdnWebPlatform.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

test('VirtualPerformance getEntriesByName/Type sort by startTime and filter cleanly (P128)', async () => {
	const { VirtualPerformance } = await loadModules();
	const perf = new VirtualPerformance({ now: () => 500 });

	perf.mark('late', { startTime: 300 });
	perf.mark('early', { startTime: 50 });
	perf.mark('dup', { startTime: 100 });
	perf.mark('dup', { startTime: 250 });
	perf.measure('dup', { start: 100, end: 250, detail: { ok: true } });

	assert.deepEqual(
		perf.getEntries().map((e) => [e.entryType, e.name, e.startTime]),
		[
			['mark', 'early', 50],
			['mark', 'dup', 100],
			['measure', 'dup', 100],
			['mark', 'dup', 250],
			['mark', 'late', 300],
		],
	);

	assert.deepEqual(
		perf.getEntriesByType('mark').map((e) => e.name),
		['early', 'dup', 'dup', 'late'],
	);
	assert.deepEqual(
		perf.getEntriesByType('measure').map((e) => [e.name, e.duration]),
		[['dup', 150]],
	);
	assert.deepEqual(
		perf.getEntriesByName('dup').map((e) => [e.entryType, e.startTime]),
		[
			['mark', 100],
			['measure', 100],
			['mark', 250],
		],
	);
	assert.deepEqual(
		perf.getEntriesByName('dup', 'mark').map((e) => e.startTime),
		[100, 250],
	);
	assert.deepEqual(perf.getEntriesByName('missing'), []);
	assert.deepEqual(perf.getEntriesByType('resource'), []);
});

test('VirtualPerformance clearMarks/clearMeasures and error guards work accurately (P128)', async () => {
	const { VirtualPerformance } = await loadModules();
	const perf = new VirtualPerformance({ now: () => 100 });

	perf.mark('a', { startTime: 10 });
	perf.mark('b', { startTime: 20 });
	perf.measure('m1', { start: 'a', end: 'b' });
	perf.measure('m2', { start: 0, duration: 40 });

	// Named clear only removes matching type and name.
	perf.clearMarks('a');
	assert.deepEqual(
		perf.getEntriesByType('mark').map((e) => e.name),
		['b'],
	);
	assert.equal(perf.getEntriesByType('measure').length, 2);

	perf.clearMeasures('m1');
	assert.deepEqual(
		perf.getEntriesByType('measure').map((e) => e.name),
		['m2'],
	);

	// Clearing all marks leaves measures intact and vice versa.
	perf.clearMarks();
	assert.equal(perf.getEntriesByType('mark').length, 0);
	assert.equal(perf.getEntriesByType('measure').length, 1);

	perf.clearMeasures();
	assert.equal(perf.getEntries().length, 0);

	// Edge guards on mark and measure.
	assert.throws(() => perf.mark('neg', { startTime: -1 }), TypeError);
	assert.throws(() => perf.measure('none', {}), TypeError);
	assert.throws(
		() => perf.measure('all3', { start: 0, duration: 5, end: 5 }),
		TypeError,
	);
	assert.throws(() => perf.measure('bad', 'missing-mark'), {
		name: 'SyntaxError',
	});
});
