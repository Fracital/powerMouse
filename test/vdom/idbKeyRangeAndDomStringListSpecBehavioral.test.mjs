import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

let harnessId = 0;

async function loadIdb() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					VirtualIDBKeyRange,
					VirtualDOMStringList,
				} from './src/realm/mdnIndexedDbAndWorkers.ts';
			`,
			resolveDir: path.resolve('.'),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const encoded = Buffer.from(result.outputFiles[0].text, 'utf8').toString(
		'base64',
	);
	return import(`data:text/javascript;base64,${encoded}#${++harnessId}`);
}

test('VirtualIDBKeyRange covers only, bound, lowerBound, upperBound, includes, and invalid bounds', async () => {
	const { VirtualIDBKeyRange } = await loadIdb();

	const only = VirtualIDBKeyRange.only(10);
	assert.equal(only.lower, 10);
	assert.equal(only.upper, 10);
	assert.equal(only.lowerOpen, false);
	assert.equal(only.upperOpen, false);
	assert.equal(only.includes(10), true);
	assert.equal(only.includes(9), false);

	const bClosed = VirtualIDBKeyRange.bound(1, 5);
	assert.equal(bClosed.includes(1), true);
	assert.equal(bClosed.includes(3), true);
	assert.equal(bClosed.includes(5), true);
	assert.equal(bClosed.includes(0), false);
	assert.equal(bClosed.includes(6), false);

	const bOpen = VirtualIDBKeyRange.bound(1, 5, true, true);
	assert.equal(bOpen.includes(1), false);
	assert.equal(bOpen.includes(3), true);
	assert.equal(bOpen.includes(5), false);

	const lower = VirtualIDBKeyRange.lowerBound('b', true);
	assert.equal(lower.includes('b'), false);
	assert.equal(lower.includes('c'), true);
	assert.equal(lower.includes('a'), false);

	const upper = VirtualIDBKeyRange.upperBound('m', false);
	assert.equal(upper.includes('m'), true);
	assert.equal(upper.includes('a'), true);
	assert.equal(upper.includes('z'), false);

	// Inverted or equal-open bound throws DataError.
	assert.throws(
		() => VirtualIDBKeyRange.bound(5, 1),
		(err) => err.name === 'DataError',
	);
	assert.throws(
		() => VirtualIDBKeyRange.bound(5, 5, true, false),
		(err) => err.name === 'DataError',
	);
});

test('VirtualDOMStringList covers length, item, contains, iteration, and index properties', async () => {
	const { VirtualDOMStringList } = await loadIdb();
	const list = new VirtualDOMStringList(['users', 'sessions', 'cache']);

	assert.equal(list.length, 3);
	// IndexedDB DOMStringList is sorted in UTF-16 code unit order.
	assert.equal(list.item(0), 'cache');
	assert.equal(list.item(1), 'sessions');
	assert.equal(list.item(2), 'users');
	assert.equal(list.item(9), null);
	assert.equal(list.item(-1), null);
	assert.equal(list.contains('sessions'), true);
	assert.equal(list.contains('missing'), false);
	assert.deepEqual([...list], ['cache', 'sessions', 'users']);
});
