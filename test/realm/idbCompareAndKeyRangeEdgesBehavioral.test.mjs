import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w451-beh-'));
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

test('compareIDBKeys enforces IndexedDB type ordering and VirtualIDBKeyRange bounds', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const num = 100;
		const date = new Date(1);
		const str = 'a';
		const bin = new Uint8Array([1, 2]);
		const arr = [1];

		assert.equal(mod.compareIDBKeys(num, date), -1);
		assert.equal(mod.compareIDBKeys(date, str), -1);
		assert.equal(mod.compareIDBKeys(str, bin), -1);
		assert.equal(mod.compareIDBKeys(bin, arr), -1);
		assert.equal(mod.compareIDBKeys([1, 2], [1, 3]), -1);
		assert.equal(mod.compareIDBKeys([1, 2], [1, 2]), 0);
		assert.throws(
			() => mod.compareIDBKeys(Number.NaN, 1),
			(err) => err.name === 'DataError',
		);

		assert.throws(
			() => mod.VirtualIDBKeyRange.bound(5, 2),
			(err) => err.name === 'DataError',
		);
		assert.throws(
			() => mod.VirtualIDBKeyRange.bound(5, 5, true, false),
			(err) => err.name === 'DataError',
		);

		const r = mod.VirtualIDBKeyRange.bound(1, 5, true, false);
		assert.equal(r.includes(1), false);
		assert.equal(r.includes(3), true);
		assert.equal(r.includes(5), true);
		assert.equal(r.includes(6), false);

		const only = mod.VirtualIDBKeyRange.only('k');
		assert.equal(only.includes('k'), true);
		assert.equal(only.includes('m'), false);
	} finally {
		await cleanup();
	}
});
