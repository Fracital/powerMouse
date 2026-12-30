import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

test('dom/ancestorOriginsList: builds cached DOMStringList views and preserves native lists', async () => {
	const { ancestorOriginsList } = await bundleAndImport(
		'src/inject/dom/ancestorOriginsList.ts',
	);

	class FakeDOMStringList {
		constructor(items) {
			this._items = items;
		}
		get length() {
			return this._items.length;
		}
		item(i) {
			return this._items[i] ?? null;
		}
		contains(value) {
			return this._items.includes(value);
		}
	}
	const ownList = new FakeDOMStringList(['https://native.test']);
	let current = ['https://child.test', 'https://top.test'];
	const getList = ancestorOriginsList({
		origins: () => current,
		listPrototype: () => FakeDOMStringList.prototype,
		ownList: () => ownList,
		wrapFunction: (native, hook) =>
			function (...args) {
				return hook(native, this, args);
			},
	});

	const list1 = getList();
	assert.equal(Object.getPrototypeOf(list1), FakeDOMStringList.prototype);
	assert.equal(list1[0], 'https://child.test');
	assert.equal(list1[1], 'https://top.test');
	const d0 = Object.getOwnPropertyDescriptor(list1, '0');
	assert.equal(d0.enumerable, true);
	assert.equal(d0.configurable, true);
	assert.equal(d0.writable, false);

	assert.equal(list1.length, 2);
	assert.equal(list1.item(0), 'https://child.test');
	assert.equal(list1.item(1), 'https://top.test');
	assert.equal(list1.item(5), null);
	assert.equal(list1.contains('https://top.test'), true);
	assert.equal(list1.contains('https://other.test'), false);

	// Same origins return the exact same object reference.
	assert.equal(getList(), list1);

	// Changed origins yield a fresh list.
	current = ['https://only.test'];
	const list2 = getList();
	assert.notEqual(list2, list1);
	assert.equal(list2.length, 1);
	assert.equal(list2.item(0), 'https://only.test');

	// Native list behavior is untouched.
	assert.equal(ownList.length, 1);
	assert.equal(ownList.item(0), 'https://native.test');
	assert.equal(ownList.contains('https://native.test'), true);
	assert.equal(ownList.contains('https://top.test'), false);

	// Missing arg delegates to ownList.item() instead of coercing undefined -> 0 on list2.
	assert.equal(list2.item(), null);
});
