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
		logLevel: 'silent',
	});
	const code = Buffer.from(result.outputFiles[0].contents).toString('base64');
	return import(`data:text/javascript;base64,${code}`);
}

test('VirtualElement.removeAttributeNode validates ownership, removes attr, and clears ownerElement', async () => {
	const { VirtualDocument } = await loadVirtualDOM();
	const doc = new VirtualDocument();
	const a = doc.createElement('div');
	const b = doc.createElement('span');
	a.setAttribute('data-x', '42');
	b.setAttribute('data-x', 'other');

	const attrB = b.getAttributeNode('data-x');
	assert.throws(
		() => a.removeAttributeNode(attrB),
		(err) => err?.name === 'NotFoundError',
	);
	assert.equal(a.getAttribute('data-x'), '42');

	const attrA = a.getAttributeNode('data-x');
	const removed = a.removeAttributeNode(attrA);
	assert.equal(removed, attrA);
	assert.equal(removed.ownerElement, null);
	assert.equal(removed.value, '42');
	assert.equal(a.hasAttribute('data-x'), false);

	assert.throws(
		() => a.removeAttributeNode(removed),
		(err) => err?.name === 'NotFoundError',
	);
});
