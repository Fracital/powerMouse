import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w603-beh-'));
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

test('VirtualConsole handles timers, counts, groups, assert formatting, and trace', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		let tick = 100;
		const entries = [];
		const c = new mod.VirtualConsole({
			onEntry: (e) => entries.push(e),
			now: () => tick,
		});

		// timers
		c.timeLog('t1');
		c.timeEnd('t1');
		c.time('t1');
		c.time('t1'); // duplicate warns
		tick = 145;
		c.timeLog('t1', 'mid');
		tick = 200;
		c.timeEnd('t1');
		assert.deepEqual(
			entries.map((e) => [e.method, e.durationMs]),
			[
				['warn', undefined],
				['warn', undefined],
				['time', undefined],
				['warn', undefined],
				['timeLog', 45],
				['timeEnd', 100],
			],
		);

		// counts
		entries.length = 0;
		c.countReset('hits'); // warns when missing
		c.count('hits');
		c.count('hits');
		c.countReset('hits');
		c.count('hits');
		assert.deepEqual(
			entries.map((e) => [e.method, e.count]),
			[
				['warn', undefined],
				['count', 1],
				['count', 2],
				['countReset', 0],
				['count', 1],
			],
		);

		// groups
		entries.length = 0;
		c.groupEnd(); // clamps at 0
		c.group('outer');
		c.groupCollapsed('inner');
		c.log('inside');
		c.groupEnd();
		c.groupEnd();
		assert.deepEqual(
			entries.map((e) => [e.method, e.groupDepth]),
			[
				['groupEnd', 0],
				['group', 0],
				['groupCollapsed', 1],
				['log', 2],
				['groupEnd', 1],
				['groupEnd', 0],
			],
		);

		// assert & trace
		entries.length = 0;
		c.assert(true, 'ignored');
		c.assert(false);
		c.assert(false, 'bad %s', 1);
		c.assert(false, 42);
		c.trace('here');
		assert.deepEqual(entries[0].args, ['Assertion failed']);
		assert.deepEqual(entries[1].args, ['Assertion failed: bad %s', 1]);
		assert.deepEqual(entries[2].args, ['Assertion failed:', 42]);
		assert.equal(typeof entries[3].stack, 'string');
	} finally {
		await cleanup();
	}
});
