import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w436-beh-'));
	const out = path.join(dir, 'web.mjs');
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

test('VirtualConsole tracks group depth and measures time/timeEnd durations', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		let now = 100;
		const entries = [];
		const con = new mod.VirtualConsole({
			onEntry: (e) => entries.push(e),
			now: () => now,
		});

		con.group('outer');
		con.log('inside-outer');
		con.groupCollapsed('inner');
		con.log('inside-inner');
		con.groupEnd();
		con.groupEnd();
		con.groupEnd();
		con.log('after-all');

		assert.deepEqual(
			entries.filter((e) => e.method === 'log').map((e) => e.groupDepth),
			[1, 2, 0],
		);

		con.time('job');
		now = 142;
		con.timeLog('job', 'halfway');
		now = 175;
		con.timeEnd('job');

		const timeLogEntry = entries.find((e) => e.method === 'timeLog');
		const timeEndEntry = entries.find((e) => e.method === 'timeEnd');
		assert.equal(timeLogEntry.label, 'job');
		assert.equal(timeLogEntry.durationMs, 42);
		assert.equal(timeEndEntry.label, 'job');
		assert.equal(timeEndEntry.durationMs, 75);
	} finally {
		await cleanup();
	}
});
