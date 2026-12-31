import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w431-beh-'));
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

test('virtualStructuredClone clones built-in types, circular refs, and rejects non-cloneables', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const date = new Date(1700000000000);
		const regex = /abc/gi;
		const map = new Map([['k', { nested: 1 }]]);
		const set = new Set([1, 2, 3]);
		const arr = new Uint16Array([10, 20, 30]);
		const obj = { date, regex, map, set, arr };
		obj.self = obj;

		const copy = mod.virtualStructuredClone(obj);
		assert.notEqual(copy, obj);
		assert.equal(copy.self, copy);
		assert.ok(copy.date instanceof Date);
		assert.notEqual(copy.date, date);
		assert.equal(copy.date.getTime(), 1700000000000);
		assert.ok(copy.regex instanceof RegExp);
		assert.notEqual(copy.regex, regex);
		assert.equal(copy.regex.source, 'abc');
		assert.equal(copy.regex.flags, 'gi');
		assert.equal(copy.map.get('k').nested, 1);
		assert.notEqual(copy.map.get('k'), map.get('k'));
		assert.deepEqual(Array.from(copy.set), [1, 2, 3]);
		assert.deepEqual(Array.from(copy.arr), [10, 20, 30]);

		assert.throws(
			() => mod.virtualStructuredClone(() => {}),
			(err) => err.name === 'DataCloneError',
		);
		assert.throws(
			() => mod.virtualStructuredClone(Symbol('x')),
			(err) => err.name === 'DataCloneError',
		);
	} finally {
		await cleanup();
	}
});
