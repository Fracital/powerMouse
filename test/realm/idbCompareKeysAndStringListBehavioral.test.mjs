import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w561-beh-'));
	const out = path.join(dir, 'idb.mjs');
	await build({
		entryPoints: ['src/realm/mdnIndexedDbAndWorkers.ts'],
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

test('compareIDBKeys orders number < Date < string < binary < array and compares nested values', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const cmp = mod.compareIDBKeys;
		const num = 100;
		const date = new Date(0);
		const str = 'a';
		const bin = new Uint8Array([1, 2]);
		const arr = [1];

		assert.equal(cmp(num, date), -1);
		assert.equal(cmp(date, str), -1);
		assert.equal(cmp(str, bin), -1);
		assert.equal(cmp(bin, arr), -1);
		assert.equal(cmp(arr, num), 1);

		assert.equal(cmp(-0, 0), 0);
		assert.equal(cmp(new Date(50), new Date(100)), -1);
		assert.equal(cmp(new Date(50), new Date(50)), 0);
		assert.equal(cmp('ab', 'ac'), -1);

		// Binary comparison across ArrayBuffer, Uint8Array, and DataView.
		const ab = new Uint8Array([1, 2]).buffer;
		const dv = new DataView(new Uint8Array([1, 2, 0]).buffer);
		assert.equal(cmp(bin, ab), 0);
		assert.equal(cmp(bin, dv), -1);
		assert.equal(cmp(new Uint8Array([1, 3]), dv), 1);

		// Nested array comparison and prefix ordering.
		assert.equal(cmp([1, 'a'], [1, 'b']), -1);
		assert.equal(cmp([1], [1, 0]), -1);
		assert.equal(cmp([1, [2]], [1, [2]]), 0);
		assert.equal(cmp([1, [3]], [1, [2, 9]]), 1);
	} finally {
		await cleanup();
	}
});

test('VirtualDOMStringList supports length, item bounds, contains, and iteration', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const list = new mod.VirtualDOMStringList(['b', 'a']);
		assert.equal(list.length, 2);
		assert.equal(list.item(0), 'a');
		assert.equal(list.item(1), 'b');
		assert.equal(list.item(-1), null);
		assert.equal(list.item(2), null);
		assert.equal(list.contains('a'), true);
		assert.equal(list.contains('z'), false);
		assert.deepEqual(Array.from(list), ['a', 'b']);
	} finally {
		await cleanup();
	}
});
