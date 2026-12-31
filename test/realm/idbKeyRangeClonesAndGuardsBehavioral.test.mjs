import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

async function loadMod() {
	const dir = await mkdtemp(path.join(os.tmpdir(), 'stomp-w562-beh-'));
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

test('VirtualIDBKeyRange validates keys, clones array bounds, and enforces open/closed checks', async () => {
	const { mod, cleanup } = await loadMod();
	try {
		const KR = mod.VirtualIDBKeyRange;

		for (const bad of [Number.NaN, {}, null, undefined]) {
			assert.throws(
				() => KR.only(bad),
				(e) => e.name === 'DataError',
			);
			assert.throws(
				() => KR.lowerBound(bad),
				(e) => e.name === 'DataError',
			);
			assert.throws(
				() => KR.upperBound(bad),
				(e) => e.name === 'DataError',
			);
		}

		// Defensive clone on array key.
		const key = [1, 2];
		const only = KR.only(key);
		key[0] = 99;
		assert.deepEqual(only.lower, [1, 2]);
		assert.deepEqual(only.upper, [1, 2]);
		assert.equal(only.includes([1, 2]), true);
		assert.equal(only.includes([1, 3]), false);
		assert.throws(
			() => only.includes(Number.NaN),
			(e) => e.name === 'DataError',
		);

		const lbClosed = KR.lowerBound(5);
		assert.equal(lbClosed.lowerOpen, false);
		assert.equal(lbClosed.upperOpen, true);
		assert.equal(lbClosed.includes(5), true);
		assert.equal(lbClosed.includes(4), false);

		const lbOpen = KR.lowerBound(5, true);
		assert.equal(lbOpen.includes(5), false);
		assert.equal(lbOpen.includes(6), true);

		const ubClosed = KR.upperBound(10);
		assert.equal(ubClosed.includes(10), true);
		assert.equal(ubClosed.includes(11), false);

		const ubOpen = KR.upperBound(10, true);
		assert.equal(ubOpen.includes(10), false);
		assert.equal(ubOpen.includes(9), true);

		assert.throws(
			() => KR.bound(10, 5),
			(e) => e.name === 'DataError',
		);
		assert.throws(
			() => KR.bound(5, 5, true, false),
			(e) => e.name === 'DataError',
		);
		assert.throws(
			() => KR.bound(5, 5, false, true),
			(e) => e.name === 'DataError',
		);

		const eqClosed = KR.bound(5, 5, false, false);
		assert.equal(eqClosed.includes(5), true);
		assert.equal(eqClosed.includes(6), false);
	} finally {
		await cleanup();
	}
});
