import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const bundle = await esbuild.build({
	entryPoints: ['src/vdom/VirtualDOM.ts'],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	logLevel: 'silent',
});
const { VirtualDocument } = await import(
	`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

test('setAttributeNode throws InUseAttributeError, detaches replaced Attr, and returns self when already attached', () => {
	const doc = new VirtualDocument();
	const el1 = doc.createElement('div');
	const el2 = doc.createElement('span');

	const a1 = doc.createAttribute('data-shared');
	a1.value = 'first';
	assert.equal(el1.setAttributeNode(a1), null);
	assert.equal(a1.ownerElement, el1);

	// Owned by another element -> InUseAttributeError.
	assert.throws(
		() => el2.setAttributeNode(a1),
		(err) => err.name === 'InUseAttributeError',
	);

	// Replacing with a different Attr returns and detaches old Attr.
	const a2 = doc.createAttribute('data-shared');
	a2.value = 'second';
	const replaced = el1.setAttributeNode(a2);
	assert.equal(replaced, a1);
	assert.equal(a1.ownerElement, null);
	assert.equal(a1.value, 'first');
	assert.equal(a2.ownerElement, el1);
	assert.equal(el1.getAttribute('data-shared'), 'second');

	// Setting the exact same Attr returns itself.
	assert.equal(el1.setAttributeNode(a2), a2);

	// removeAttribute detaches cached Attr and preserves its last value.
	el1.removeAttribute('data-shared');
	assert.equal(a2.ownerElement, null);
	assert.equal(a2.value, 'second');
	assert.equal(el1.getAttributeNode('data-shared'), null);
});
