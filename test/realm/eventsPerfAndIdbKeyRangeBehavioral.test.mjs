import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadModules() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w337-beh-'));
	const wpOut = path.join(dir, 'wp.mjs');
	const idbOut = path.join(dir, 'idb.mjs');
	await Promise.all([
		build({
			entryPoints: ['src/realm/mdnWebPlatform.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: wpOut,
			logLevel: 'silent',
		}),
		build({
			entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
			bundle: true,
			format: 'esm',
			platform: 'node',
			outfile: idbOut,
			logLevel: 'silent',
		}),
	]);
	const [wp, idb] = await Promise.all([
		import(pathToFileURL(wpOut).href),
		import(pathToFileURL(idbOut).href),
	]);
	return {
		wp,
		idb,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualIDBKeyRange only/lowerBound/upperBound/bound/includes and DataError guards', async () => {
	const { idb, cleanup } = await loadModules();
	try {
		const { VirtualIDBKeyRange } = idb;

		// only() clones input and matches only equal key
		const srcDate = new Date(1000);
		const onlyDate = VirtualIDBKeyRange.only(srcDate);
		srcDate.setTime(9999);
		assert.equal(onlyDate.lowerOpen, false);
		assert.equal(onlyDate.upperOpen, false);
		assert.equal(onlyDate.includes(new Date(1000)), true);
		assert.equal(onlyDate.includes(new Date(9999)), false);

		// lowerBound() open vs closed
		const lbClosed = VirtualIDBKeyRange.lowerBound(10);
		assert.equal(lbClosed.upper, undefined);
		assert.equal(lbClosed.lowerOpen, false);
		assert.equal(lbClosed.upperOpen, true);
		assert.equal(lbClosed.includes(9), false);
		assert.equal(lbClosed.includes(10), true);
		assert.equal(lbClosed.includes(100), true);

		const lbOpen = VirtualIDBKeyRange.lowerBound(10, true);
		assert.equal(lbOpen.includes(10), false);
		assert.equal(lbOpen.includes(11), true);

		// upperBound() open vs closed
		const ubClosed = VirtualIDBKeyRange.upperBound('m');
		assert.equal(ubClosed.lower, undefined);
		assert.equal(ubClosed.lowerOpen, true);
		assert.equal(ubClosed.upperOpen, false);
		assert.equal(ubClosed.includes('a'), true);
		assert.equal(ubClosed.includes('m'), true);
		assert.equal(ubClosed.includes('n'), false);

		const ubOpen = VirtualIDBKeyRange.upperBound('m', true);
		assert.equal(ubOpen.includes('m'), false);
		assert.equal(ubOpen.includes('l'), true);

		// bound() open/closed semantics and cloning of array keys
		const lo = [1, 'a'];
		const hi = [1, 'z'];
		const bRange = VirtualIDBKeyRange.bound(lo, hi, false, true);
		lo.push('mutated');
		hi[1] = 'changed';
		assert.equal(bRange.includes([1, 'a']), true);
		assert.equal(bRange.includes([1, 'm']), true);
		assert.equal(bRange.includes([1, 'z']), false);

		// equal closed bound is valid; equal open bound throws DataError
		const eqClosed = VirtualIDBKeyRange.bound(5, 5, false, false);
		assert.equal(eqClosed.includes(5), true);
		assert.equal(eqClosed.includes(4), false);

		assert.throws(
			() => VirtualIDBKeyRange.bound(5, 5, true, false),
			(err) => err.name === 'DataError',
		);
		assert.throws(
			() => VirtualIDBKeyRange.bound(5, 5, false, true),
			(err) => err.name === 'DataError',
		);
		assert.throws(
			() => VirtualIDBKeyRange.bound(10, 5),
			(err) => err.name === 'DataError',
		);

		// invalid keys throw DataError
		assert.throws(
			() => VirtualIDBKeyRange.only(Number.NaN),
			(err) => err.name === 'DataError',
		);
		assert.throws(
			() => VirtualIDBKeyRange.lowerBound(null),
			(err) => err.name === 'DataError',
		);
		assert.throws(
			() => VirtualIDBKeyRange.upperBound(new Date(Number.NaN)),
			(err) => err.name === 'DataError',
		);
		assert.throws(
			() => bRange.includes({}),
			(err) => err.name === 'DataError',
		);

		// IDB key ordering: number < Date < string < binary < array
		const crossType = VirtualIDBKeyRange.bound(
			new Date(0),
			new Uint8Array([1]),
		);
		assert.equal(crossType.includes(999999), false);
		assert.equal(crossType.includes(new Date(0)), true);
		assert.equal(crossType.includes('hello'), true);
		assert.equal(crossType.includes(new Uint8Array([1])), true);
		assert.equal(crossType.includes([0]), false);
	} finally {
		await cleanup();
	}
});

test('VirtualMessageEvent and VirtualErrorEvent defaults, fields, and frozen ports copy', async () => {
	const { idb, cleanup } = await loadModules();
	try {
		const { VirtualMessageEvent, VirtualErrorEvent, VirtualMessagePort } = idb;

		const defaultMsg = new VirtualMessageEvent('message');
		assert.equal(defaultMsg.type, 'message');
		assert.equal(defaultMsg.data, undefined);
		assert.equal(defaultMsg.origin, '');
		assert.equal(defaultMsg.source, null);
		assert.equal(defaultMsg.lastEventId, '');
		assert.deepEqual(defaultMsg.ports, []);
		assert.equal(Object.isFrozen(defaultMsg.ports), true);

		const port = new VirtualMessagePort();
		const callerPorts = [port];
		const fullMsg = new VirtualMessageEvent('message', {
			data: { ok: true },
			origin: 'https://app.example',
			source: { id: 'src' },
			lastEventId: 'evt-42',
			ports: callerPorts,
		});
		callerPorts.push(new VirtualMessagePort());
		assert.deepEqual(fullMsg.data, { ok: true });
		assert.equal(fullMsg.origin, 'https://app.example');
		assert.deepEqual(fullMsg.source, { id: 'src' });
		assert.equal(fullMsg.lastEventId, 'evt-42');
		assert.equal(fullMsg.ports.length, 1);
		assert.equal(fullMsg.ports[0], port);

		const defaultErr = new VirtualErrorEvent('error');
		assert.equal(defaultErr.type, 'error');
		assert.equal(defaultErr.message, '');
		assert.equal(defaultErr.filename, '');
		assert.equal(defaultErr.error, null);

		const cause = new RangeError('boom');
		const fullErr = new VirtualErrorEvent('error', {
			message: 'boom',
			filename: 'worker.js',
			error: cause,
		});
		assert.equal(fullErr.message, 'boom');
		assert.equal(fullErr.filename, 'worker.js');
		assert.equal(fullErr.error, cause);
	} finally {
		await cleanup();
	}
});

test('VirtualPerformance mark, measure, entry sorting/filtering, clearing, and guards', async () => {
	const { wp, cleanup } = await loadModules();
	try {
		let tick = 10;
		const perf = new wp.VirtualPerformance({
			timeOrigin: 1700000000000,
			now: () => tick,
		});
		assert.equal(perf.now(), 10);
		assert.deepEqual(perf.toJSON(), { timeOrigin: 1700000000000 });

		const mStart = perf.mark('start', { detail: { step: 1 } });
		assert.equal(mStart.entryType, 'mark');
		assert.equal(mStart.startTime, 10);
		assert.deepEqual(mStart.detail, { step: 1 });

		tick = 35;
		perf.mark('end');

		const byNames = perf.measure('span', 'start', 'end');
		assert.equal(byNames.entryType, 'measure');
		assert.equal(byNames.startTime, 10);
		assert.equal(byNames.duration, 25);

		const byOptsDur = perf.measure('fixed', {
			start: 'start',
			duration: 15,
			detail: 'ok',
		});
		assert.equal(byOptsDur.startTime, 10);
		assert.equal(byOptsDur.duration, 15);
		assert.equal(byOptsDur.detail, 'ok');

		const byEndDur = perf.measure('fromEnd', { end: 50, duration: 20 });
		assert.equal(byEndDur.startTime, 30);
		assert.equal(byEndDur.duration, 20);

		assert.deepEqual(
			perf.getEntries().map((e) => e.name),
			['start', 'span', 'fixed', 'fromEnd', 'end'],
		);
		assert.equal(perf.getEntriesByType('mark').length, 2);
		assert.equal(perf.getEntriesByName('start', 'mark').length, 1);
		assert.equal(perf.getEntriesByName('start', 'measure').length, 0);

		// validation errors
		assert.throws(() => perf.mark('bad', { startTime: -1 }), TypeError);
		assert.throws(() => perf.mark('bad', { startTime: Number.NaN }), TypeError);
		assert.throws(() => perf.measure('both', { start: 0 }, 'end'), TypeError);
		assert.throws(() => perf.measure('empty', {}), TypeError);
		assert.throws(
			() => perf.measure('tri', { start: 0, duration: 5, end: 5 }),
			TypeError,
		);
		assert.throws(
			() => perf.measure('missing', 'no-such-mark'),
			(err) => err.name === 'SyntaxError',
		);

		perf.clearMarks('start');
		assert.equal(perf.getEntriesByType('mark').length, 1);
		perf.clearMarks();
		assert.equal(perf.getEntriesByType('mark').length, 0);
		perf.clearMeasures('span');
		assert.equal(perf.getEntriesByType('measure').length, 2);
		perf.clearMeasures();
		assert.equal(perf.getEntries().length, 0);
	} finally {
		await cleanup();
	}
});
