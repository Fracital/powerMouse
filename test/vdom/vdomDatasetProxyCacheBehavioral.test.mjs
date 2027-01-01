import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
		entryPoints: ['src/vdom/VirtualDOM.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('createDatasetProxy caches valid keys across get/set/has/delete/descriptor and preserves ownKeys', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');
	const ds = el.dataset;

	ds.testId = '123';
	ds.multiWordKey = 'abc';
	ds.simple = 'ok';
	ds.valueNum = 42;

	assert.equal(el.getAttribute('data-test-id'), '123');
	assert.equal(el.getAttribute('data-multi-word-key'), 'abc');
	assert.equal(el.getAttribute('data-simple'), 'ok');
	assert.equal(el.getAttribute('data-value-num'), '42');

	assert.equal(ds.testId, '123');
	assert.equal(ds.multiWordKey, 'abc');
	assert.equal('testId' in ds, true);
	assert.equal('missingKey' in ds, false);

	const desc = Object.getOwnPropertyDescriptor(ds, 'testId');
	assert.deepEqual(desc, {
		enumerable: true,
		configurable: true,
		writable: true,
		value: '123',
	});
	assert.equal(Object.getOwnPropertyDescriptor(ds, 'missingKey'), undefined);

	assert.deepEqual(Object.keys(ds).sort(), [
		'multiWordKey',
		'simple',
		'testId',
		'valueNum',
	]);

	// Repeat writes/reads hit datasetAttrCache and update values accurately.
	ds.testId = '456';
	assert.equal(ds.testId, '456');
	assert.equal(el.getAttribute('data-test-id'), '456');

	delete ds.testId;
	assert.equal(el.hasAttribute('data-test-id'), false);
	assert.equal('testId' in ds, false);
	assert.equal(ds.testId, undefined);
});

test('createDatasetProxy preserves SyntaxError and InvalidCharacterError and does not cache invalid keys', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');
	const ds = el.dataset;

	// Touch invalid keys via get/has/delete/descriptor first to ensure they are not poisoned into cache.
	for (const badProp of ['foo-bar', 'a-z']) {
		assert.equal(ds[badProp], undefined);
		assert.equal(badProp in ds, false);
		assert.equal(Object.getOwnPropertyDescriptor(ds, badProp), undefined);
		delete ds[badProp];

		assert.throws(
			() => {
				ds[badProp] = 'nope';
			},
			(err) => err && err.name === 'SyntaxError',
		);
	}

	for (const badAttrProp of ['foo bar', 'a"b', 'a=b', 'a/b', 'a>b']) {
		assert.equal(ds[badAttrProp], undefined);
		assert.equal(badAttrProp in ds, false);
		assert.equal(Object.getOwnPropertyDescriptor(ds, badAttrProp), undefined);
		delete ds[badAttrProp];

		assert.throws(
			() => {
				ds[badAttrProp] = 'nope';
			},
			(err) => err && err.name === 'InvalidCharacterError',
		);
	}
});

test('createDatasetProxy stays bounded above 256 distinct keys and handles symbols', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const el = doc.createElement('div');
	const ds = el.dataset;

	for (let i = 0; i < 320; i++) {
		const k = `itemKey${i}`;
		ds[k] = String(i);
	}
	assert.equal(ds.itemKey0, '0');
	assert.equal(ds.itemKey255, '255');
	assert.equal(ds.itemKey319, '319');
	assert.equal(el.getAttribute('data-item-key319'), '319');

	delete ds.itemKey319;
	assert.equal('itemKey319' in ds, false);

	const sym = Symbol('custom');
	assert.equal(ds[sym], undefined);
	assert.equal(sym in ds, false);
	assert.equal(Object.getOwnPropertyDescriptor(ds, sym), undefined);
	assert.equal(Reflect.set(ds, sym, 'x'), false);
	assert.equal(Reflect.deleteProperty(ds, sym), false);
});
