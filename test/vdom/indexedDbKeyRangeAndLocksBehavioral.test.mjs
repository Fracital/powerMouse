import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadIndexedDb() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					compareIDBKeys,
					VirtualIDBKeyRange,
					LockOriginRegistry,
					VirtualLockManager,
				} from './src/realm/mdnIndexedDbAndWorkers.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const idb = await loadIndexedDb();

describe('mdnIndexedDbAndWorkers key comparison, key ranges, and lock manager', () => {
	test('compareIDBKeys follows spec type ordering, binary bytes, and nested array keys', () => {
		const num = 10;
		const date = new Date(0);
		const str = 'a';
		const binShort = new Uint8Array([1, 2]);
		const binLong = new Uint8Array([1, 2, 0]);
		const arr1 = [1, 'a'];
		const arr2 = [1, 'b'];

		assert.equal(idb.compareIDBKeys(num, date), -1);
		assert.equal(idb.compareIDBKeys(date, str), -1);
		assert.equal(idb.compareIDBKeys(str, binShort), -1);
		assert.equal(idb.compareIDBKeys(binShort, arr1), -1);
		assert.equal(idb.compareIDBKeys(binShort, binLong), -1);
		assert.equal(idb.compareIDBKeys(binLong, binShort), 1);
		assert.equal(idb.compareIDBKeys(arr1, arr2), -1);
		assert.equal(idb.compareIDBKeys(arr1, [1, 'a']), 0);
	});

	test('VirtualIDBKeyRange enforces open/closed bounds and throws DataError on invalid bounds', () => {
		const only = idb.VirtualIDBKeyRange.only(5);
		assert.equal(only.includes(5), true);
		assert.equal(only.includes(4), false);

		const lowerOpen = idb.VirtualIDBKeyRange.lowerBound(5, true);
		assert.equal(lowerOpen.includes(5), false);
		assert.equal(lowerOpen.includes(6), true);

		const upperClosed = idb.VirtualIDBKeyRange.upperBound(5, false);
		assert.equal(upperClosed.includes(5), true);
		assert.equal(upperClosed.includes(6), false);

		const bounded = idb.VirtualIDBKeyRange.bound(2, 8, true, false);
		assert.equal(bounded.includes(2), false);
		assert.equal(bounded.includes(8), true);

		assert.throws(
			() => idb.VirtualIDBKeyRange.bound(5, 3),
			(err) => err.name === 'DataError',
		);
		assert.throws(
			() => idb.VirtualIDBKeyRange.bound(5, 5, true, false),
			(err) => err.name === 'DataError',
		);
		assert.throws(
			() => bounded.includes(NaN),
			(err) => err.name === 'DataError',
		);
	});

	test('VirtualLockManager enforces FIFO ordering, ifAvailable, shared concurrency, and AbortSignal', async () => {
		const registry = new idb.LockOriginRegistry();
		const m1 = new idb.VirtualLockManager('https://app.test', { registry });
		const m2 = new idb.VirtualLockManager('https://app.test', { registry });

		const order = [];
		let releaseFirst;
		const firstHeld = new Promise((r) => {
			releaseFirst = r;
		});

		const p1 = m1.request('res', { mode: 'shared' }, async () => {
			order.push('s1');
			await firstHeld;
		});

		// Shared lock runs immediately alongside held shared lock
		await m2.request('res', { mode: 'shared' }, () => {
			order.push('s2');
		});
		assert.deepEqual(order, ['s1', 's2']);

		// ifAvailable exclusive returns null while shared lock is held
		const avail = await m2.request(
			'res',
			{ mode: 'exclusive', ifAvailable: true },
			(lock) => lock,
		);
		assert.equal(avail, null);

		// Queued exclusive blocks a later shared lock (FIFO)
		const pEx = m2.request('res', { mode: 'exclusive' }, () => {
			order.push('ex');
		});
		const ac = new AbortController();
		const pAborted = m2.request(
			'res',
			{ mode: 'shared', signal: ac.signal },
			() => {
				order.push('aborted');
			},
		);
		ac.abort();
		await assert.rejects(pAborted);

		const pS3 = m2.request('res', { mode: 'shared' }, () => {
			order.push('s3');
		});

		releaseFirst();
		await Promise.all([p1, pEx, pS3]);
		assert.deepEqual(order, ['s1', 's2', 'ex', 's3']);
	});
});
