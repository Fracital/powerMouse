import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadVirtualDOM() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualDocument, VirtualMutationObserver } from './src/vdom/VirtualDOM.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(
			result.outputFiles[0].text,
		).toString('base64')}`
	);
}

test('VirtualMutationObserver handles records, takeRecords, disconnect, and option validation', async () => {
	const { VirtualDocument, VirtualMutationObserver } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const root = doc.createElement('div');
	const child = doc.createElement('span');
	const text = doc.createTextNode('init');
	child.appendChild(text);
	root.appendChild(child);

	const delivered = [];
	const observer = new VirtualMutationObserver((records) => {
		delivered.push(...records);
	});

	// Empty observe options and conflicting flags throw TypeError.
	assert.throws(() => observer.observe(root, {}), TypeError);
	assert.throws(
		() =>
			observer.observe(root, { attributes: false, attributeOldValue: true }),
		TypeError,
	);
	assert.throws(
		() =>
			observer.observe(root, {
				characterData: false,
				characterDataOldValue: true,
			}),
		TypeError,
	);
	assert.throws(
		() =>
			observer.observe(root, { attributes: false, attributeFilter: ['id'] }),
		TypeError,
	);

	// attributeOldValue implies attributes; subtree captures childList and characterData.
	observer.observe(root, {
		childList: true,
		attributeOldValue: true,
		characterData: true,
		characterDataOldValue: true,
		subtree: true,
	});

	child.setAttribute('data-k', 'v1');
	child.setAttribute('data-k', 'v2');
	text.data = 'next';
	const extra = doc.createElement('b');
	root.appendChild(extra);

	const taken = observer.takeRecords();
	assert.equal(taken.length, 4);
	assert.equal(taken[0].type, 'attributes');
	assert.equal(taken[0].oldValue, null);
	assert.equal(taken[1].type, 'attributes');
	assert.equal(taken[1].oldValue, 'v1');
	assert.equal(taken[2].type, 'characterData');
	assert.equal(taken[2].oldValue, 'init');
	assert.equal(taken[3].type, 'childList');
	assert.equal(taken[3].addedNodes[0], extra);

	// Microtask delivery sees no duplicate records after takeRecords().
	await Promise.resolve();
	assert.equal(delivered.length, 0);

	// disconnect() stops further observation.
	observer.disconnect();
	child.setAttribute('data-k', 'v3');
	assert.equal(observer.takeRecords().length, 0);

	// attributeFilter with subtree: false ignores descendants and unfiltered attrs.
	observer.observe(root, {
		attributeFilter: ['id'],
		subtree: false,
	});
	child.setAttribute('id', 'ignored');
	root.setAttribute('class', 'ignored');
	root.setAttribute('id', 'ok');
	const filtered = observer.takeRecords();
	assert.equal(filtered.length, 1);
	assert.equal(filtered[0].attributeName, 'id');
});
