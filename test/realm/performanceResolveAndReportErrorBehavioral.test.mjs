import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w587-beh-'));
	const out = path.join(dir, 'wp.mjs');
	await build({
		entryPoints: ['src/realm/mdnWebPlatform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		outfile: out,
		logLevel: 'silent',
	});
	const mod = await import(pathToFileURL(out).href);
	return {
		mod,
		cleanup: () => rm(dir, { recursive: true, force: true }),
	};
}

test('VirtualPerformanceMark/Measure clone detail, serialize toJSON, and resolve latest marks', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const raw = { a: 1, nested: { ok: true } };
		const mk = new mod.VirtualPerformanceMark('m', {
			startTime: 12,
			detail: raw,
		});
		raw.nested.ok = false;
		assert.deepEqual(mk.toJSON(), {
			name: 'm',
			entryType: 'mark',
			startTime: 12,
			duration: 0,
			detail: { a: 1, nested: { ok: true } },
		});
		assert.throws(
			() => new mod.VirtualPerformanceMark('bad', { startTime: -1 }),
			TypeError,
		);
		assert.equal(new mod.VirtualPerformanceMark('nullOpts', null).startTime, 0);

		const ms = new mod.VirtualPerformanceMeasure('dur', 5, 20, { k: 'v' });
		assert.deepEqual(ms.toJSON(), {
			name: 'dur',
			entryType: 'measure',
			startTime: 5,
			duration: 20,
			detail: { k: 'v' },
		});

		const perf = new mod.VirtualPerformance({
			timeOrigin: 12345,
			now: () => 200,
		});
		assert.deepEqual(perf.toJSON(), { timeOrigin: 12345 });

		perf.mark('x', { startTime: 10 });
		perf.mark('x', { startTime: 40 });
		const latest = perf.measure('fromLatest', { start: 'x', duration: 15 });
		assert.equal(latest.startTime, 40);
		assert.equal(latest.duration, 15);

		assert.throws(
			() => perf.measure('missing', 'no-such-mark'),
			(err) => err.name === 'SyntaxError',
		);
		for (const bad of [-5, NaN, Infinity]) {
			assert.throws(() => perf.measure('badNum', { start: bad }), TypeError);
		}
	} finally {
		await cleanup();
	}
});

test('virtualReportError and createVirtualReportError forward errors safely', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		// undefined sink is a safe no-op
		mod.virtualReportError(new Error('ignored'));

		const seen = [];
		const report = mod.createVirtualReportError((err) => seen.push(err));
		const err = new Error('boom');
		report(err);
		assert.deepEqual(seen, [err]);
	} finally {
		await cleanup();
	}
});
