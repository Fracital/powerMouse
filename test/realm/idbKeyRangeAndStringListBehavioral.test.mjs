import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadIdb() {
	const result = await esbuild.build({
		stdin: {
			contents: `export {
				VirtualDOMStringList,
				compareIDBKeys,
				VirtualIDBKeyRange,
				VirtualIDBVersionChangeEvent,
			} from './src/realm/mdnIndexedDbAndWorkers.ts';`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/mdnIndexedDbAndWorkers.ts key range and string list behavioral', () => {
	test('VirtualDOMStringList sorts items, bounds item(), checks contains(), and iterates', async () => {
		const { VirtualDOMStringList } = await loadIdb();
		const list = new VirtualDOMStringList(['c', 'a', 'b']);

		assert.equal(list.length, 3);
		assert.equal(list.item(-1), null);
		assert.equal(list.item(0), 'a');
		assert.equal(list.item(2), 'c');
		assert.equal(list.item(3), null);
		assert.equal(list.contains('b'), true);
		assert.equal(list.contains('z'), false);
		assert.deepEqual([...list], ['a', 'b', 'c']);
	});

	test('compareIDBKeys, VirtualIDBKeyRange, and VirtualIDBVersionChangeEvent follow IDB ordering and bounds', async () => {
		const { compareIDBKeys, VirtualIDBKeyRange, VirtualIDBVersionChangeEvent } =
			await loadIdb();

		const date = new Date(1000);
		const bin = new Uint8Array([1, 2]);
		assert.equal(compareIDBKeys(1, 2), -1);
		assert.equal(compareIDBKeys(1, date), -1);
		assert.equal(compareIDBKeys(date, 'a'), -1);
		assert.equal(compareIDBKeys('a', bin), -1);
		assert.equal(compareIDBKeys(bin, [1]), -1);
		assert.equal(compareIDBKeys([1, 2], [1, 2]), 0);
		assert.equal(compareIDBKeys([1, 3], [1, 2]), 1);

		assert.throws(
			() => VirtualIDBKeyRange.bound(5, 3),
			(err) => err.name === 'DataError',
		);
		assert.throws(
			() => VirtualIDBKeyRange.bound(5, 5, true, false),
			(err) => err.name === 'DataError',
		);

		const only = VirtualIDBKeyRange.only(4);
		assert.equal(only.includes(4), true);
		assert.equal(only.includes(5), false);

		const lb = VirtualIDBKeyRange.lowerBound(10, true);
		assert.equal(lb.includes(10), false);
		assert.equal(lb.includes(11), true);

		const ub = VirtualIDBKeyRange.upperBound(10, false);
		assert.equal(ub.includes(10), true);
		assert.equal(ub.includes(11), false);

		const bounded = VirtualIDBKeyRange.bound(2, 6, false, true);
		assert.equal(bounded.includes(2), true);
		assert.equal(bounded.includes(5), true);
		assert.equal(bounded.includes(6), false);

		const ev = new VirtualIDBVersionChangeEvent('upgradeneeded', {
			oldVersion: 1,
			newVersion: 2,
		});
		assert.equal(ev.type, 'upgradeneeded');
		assert.equal(ev.oldVersion, 1);
		assert.equal(ev.newVersion, 2);

		const delEv = new VirtualIDBVersionChangeEvent('versionchange', {
			oldVersion: 2,
		});
		assert.equal(delEv.newVersion, null);
	});
});
