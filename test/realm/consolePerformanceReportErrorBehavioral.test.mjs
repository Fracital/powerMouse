import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualConsole,
				VirtualPerformance,
				virtualReportError,
				createVirtualReportError,
			} from './src/realm/mdnWebPlatform.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/mdnWebPlatform.ts console, performance, and reportError behavioral', () => {
	test('VirtualConsole tracks group depth, timers, counts, assertions, and traces', async () => {
		const { VirtualConsole } = await loadWebPlatform();
		let tick = 100;
		const entries = [];
		const con = new VirtualConsole({
			now: () => tick,
			onEntry: (entry) => entries.push(entry),
		});

		con.group('outer');
		con.log('inside');
		con.groupEnd();
		con.groupEnd(); // clamps at 0
		assert.equal(entries[0].groupDepth, 0);
		assert.equal(entries[1].groupDepth, 1);
		assert.equal(entries[2].groupDepth, 0);
		assert.equal(entries[3].groupDepth, 0);

		con.time('t');
		con.time('t'); // warns duplicate
		tick = 150;
		con.timeLog('t', 'mid');
		tick = 225;
		con.timeEnd('t');
		con.timeEnd('t'); // warns missing

		const timeLog = entries.find((e) => e.method === 'timeLog');
		const timeEnd = entries.find((e) => e.method === 'timeEnd');
		assert.equal(timeLog.durationMs, 50);
		assert.equal(timeEnd.durationMs, 125);
		assert.equal(entries.filter((e) => e.method === 'warn').length, 2);

		con.count('hits');
		con.count('hits');
		con.countReset('hits');
		con.countReset('hits'); // warns missing
		assert.equal(entries.find((e) => e.method === 'count').args[0], 'hits: 1');
		assert.equal(entries.filter((e) => e.method === 'count')[1].count, 2);

		con.assert(true, 'ignored');
		con.assert(false, 'boom', 7);
		con.trace('where');
		const assertEntry = entries.find((e) => e.method === 'assert');
		assert.deepEqual(assertEntry.args, ['Assertion failed: boom', 7]);
		assert.equal(
			typeof entries.find((e) => e.method === 'trace').stack,
			'string',
		);
	});

	test('VirtualPerformance marks, measures, filters, clears, and reportError forwards to sinks', async () => {
		const { VirtualPerformance, virtualReportError, createVirtualReportError } =
			await loadWebPlatform();
		let tick = 10;
		const perf = new VirtualPerformance({ timeOrigin: 1000, now: () => tick });

		assert.deepEqual(perf.toJSON(), { timeOrigin: 1000 });
		assert.throws(
			() => perf.mark('bad', { startTime: -1 }),
			(err) => err instanceof TypeError && /startTime/.test(err.message),
		);

		perf.mark('start', { detail: { phase: 1 } });
		tick = 60;
		perf.mark('end');

		const m1 = perf.measure('total', 'start', 'end');
		assert.equal(m1.startTime, 10);
		assert.equal(m1.duration, 50);

		const m2 = perf.measure('opt', {
			start: 'start',
			duration: 25,
			detail: 'd',
		});
		assert.equal(m2.startTime, 10);
		assert.equal(m2.duration, 25);
		assert.equal(m2.detail, 'd');

		assert.throws(
			() => perf.measure('bad', { start: 0, duration: 1, end: 2 }),
			/simultaneously/,
		);
		assert.throws(
			() => perf.measure('missing', 'nope'),
			(err) => err.name === 'SyntaxError',
		);

		assert.equal(perf.getEntriesByType('mark').length, 2);
		assert.equal(perf.getEntriesByName('total', 'measure').length, 1);

		perf.clearMarks('start');
		assert.equal(perf.getEntriesByType('mark').length, 1);
		perf.clearMeasures();
		assert.equal(perf.getEntriesByType('measure').length, 0);

		const reported = [];
		virtualReportError('no-sink');
		virtualReportError('e1', (err) => reported.push(err));
		const report = createVirtualReportError((err) => reported.push(err));
		report(new Error('e2'));
		assert.equal(reported[0], 'e1');
		assert.equal(reported[1].message, 'e2');
	});
});
