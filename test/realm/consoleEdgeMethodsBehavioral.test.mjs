import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w525-beh-'));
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

test('VirtualConsole covers dir/table/trace/dirxml, timer/count warnings, group floor, and assert formatting', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const entries = [];
		let tick = 10;
		const con = new mod.VirtualConsole({
			onEntry: (entry) => entries.push(entry),
			now: () => tick,
		});

		con.dir({ a: 1 });
		con.dir({ a: 1 }, { depth: 2 });
		con.dirxml('<div/>');
		con.table([1, 2]);
		con.table([{ k: 1 }], ['k']);
		con.trace('here');

		assert.deepEqual(entries[0].args, [{ a: 1 }]);
		assert.deepEqual(entries[1].args, [{ a: 1 }, { depth: 2 }]);
		assert.equal(entries[2].method, 'dirxml');
		assert.deepEqual(entries[3].args, [[1, 2]]);
		assert.deepEqual(entries[4].args, [[{ k: 1 }], ['k']]);
		assert.equal(entries[5].method, 'trace');
		assert.equal(typeof entries[5].stack, 'string');

		// Group depth floors at 0.
		con.groupEnd();
		assert.equal(entries[entries.length - 1].groupDepth, 0);
		con.group('outer');
		con.groupCollapsed('inner');
		assert.equal(entries[entries.length - 1].groupDepth, 1);
		con.groupEnd();
		assert.equal(entries[entries.length - 1].groupDepth, 1);
		con.groupEnd();
		assert.equal(entries[entries.length - 1].groupDepth, 0);

		// Timer duplicate / missing warnings and duration tracking.
		con.time('t1');
		con.time('t1');
		assert.equal(entries[entries.length - 1].method, 'warn');
		assert.match(entries[entries.length - 1].args[0], /already exists/);

		tick = 35;
		con.timeLog('t1', 'mid');
		assert.equal(entries[entries.length - 1].durationMs, 25);
		assert.deepEqual(entries[entries.length - 1].args, ['mid']);

		con.timeLog('nope');
		assert.match(entries[entries.length - 1].args[0], /does not exist/);

		tick = 60;
		con.timeEnd('t1');
		assert.equal(entries[entries.length - 1].durationMs, 50);

		con.timeEnd('t1');
		assert.match(entries[entries.length - 1].args[0], /does not exist/);

		// Count reset missing warning and valid reset.
		con.countReset('c1');
		assert.match(entries[entries.length - 1].args[0], /does not exist/);
		con.count('c1');
		con.count('c1');
		assert.equal(entries[entries.length - 1].count, 2);
		con.countReset('c1');
		assert.equal(entries[entries.length - 1].count, 0);

		// Assert formatting branches.
		const beforeAssert = entries.length;
		con.assert(true, 'silent');
		assert.equal(entries.length, beforeAssert);

		con.assert(false);
		assert.deepEqual(entries[entries.length - 1].args, ['Assertion failed']);

		con.assert(false, 'bad', 123);
		assert.deepEqual(entries[entries.length - 1].args, [
			'Assertion failed: bad',
			123,
		]);

		const obj = { why: 'x' };
		con.assert(false, obj);
		assert.deepEqual(entries[entries.length - 1].args, [
			'Assertion failed:',
			obj,
		]);
	} finally {
		await cleanup();
	}
});
